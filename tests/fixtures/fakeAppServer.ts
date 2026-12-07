/**
 * A fake Codex App Server on the wire (spec 0.12.0, §6.3): JSON-RPC over
 * in-memory channels, the methods managed mode calls and the notifications
 * the recordings hold (`tests/fixtures/codex-app-server/`), so the managed
 * agents, their links and their conversations run as they do against
 * `codex app-server`. One server per socket; several clients (Gjetr windows,
 * the TUI) may hold links to it at once, each hearing its thread's events.
 *
 * What the recordings show and this keeps: `turn/start` answers with the
 * turn, then `turn/started`, the prompt's `userMessage` with the client's id
 * as `clientId` (a steer's too, measured in `steer-echo/`), the reply, and
 * `turn/completed`; a steer with no turn running is `-32600`; a thread
 * resumes only once its first turn started.
 *
 * And from the slash recordings: `skills/list` answers the skills it is
 * given per folder; a prompt's skill items come back in its `userMessage`;
 * `thread/compact/start` runs a turn of its own with a `contextCompaction`
 * item; `review/start` answers with an outer turn that has no `turn/started`,
 * starts an inner turn whose `rootTurnId` is the outer one, sends every item
 * under the outer turn's id, completes the outer turn only, and keeps the
 * inner one `interrupted` before it.
 */

import type { MessageChannel } from '../../src/codex/wsClient';
import { memoryChannelPair, type ChannelServer } from './codexServer';

export type Json = Record<string, unknown>;

interface RawTurn {
	id: string;
	/** A review's inner turn: the outer turn it runs in. */
	rootTurnId?: string;
	items: Json[];
	status: 'inProgress' | 'completed' | 'interrupted';
}

export interface RawThread {
	id: string;
	cwd: string;
	turns: RawTurn[];
	ephemeral: boolean;
	/** What the thread runs with, as the parity recordings carry it; {@link DEFAULT_SETTINGS} until set. */
	settings?: RawSettings;
}

/** A thread's settings, in `thread/settings/updated`'s shape. */
export interface RawSettings {
	model: string;
	effort: string | null;
	approvalPolicy: string;
	approvalsReviewer: string;
	sandboxPolicy: Json;
}

export const DEFAULT_SETTINGS: RawSettings = {
	model: 'gpt-6.2-sol',
	effort: 'low',
	approvalPolicy: 'on-request',
	approvalsReviewer: 'user',
	sandboxPolicy: { type: 'workspaceWrite', writableRoots: [], networkAccess: false },
};

/** What the permissions profiles make of the sandbox (parity recordings). */
const PROFILE_SANDBOX: Record<string, Json> = {
	':read-only': { type: 'readOnly', networkAccess: false },
	':workspace': { type: 'workspaceWrite', writableRoots: [], networkAccess: false },
	':danger-full-access': { type: 'dangerFullAccess' },
};

/** `model/list`'s models, as the parity recordings have them (a few of them, and one hidden). */
export const MODELS: Json[] = [
	{ id: 'gpt-6.2-sol', model: 'gpt-6.2-sol', displayName: 'GPT-6.2-Sol', hidden: false, isDefault: true, defaultReasoningEffort: 'low', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
	{ id: 'gpt-6.1-terra', model: 'gpt-6.1-terra', displayName: 'GPT-6.1 Terra', hidden: false, isDefault: false, defaultReasoningEffort: 'low', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
	{ id: 'gpt-5.5', model: 'gpt-5.5', displayName: 'GPT-5.5', hidden: false, isDefault: false, defaultReasoningEffort: 'medium', efforts: ['low', 'medium', 'high', 'xhigh'] },
	{ id: 'codex-auto-review', model: 'codex-auto-review', displayName: 'Codex Auto Review', hidden: true, isDefault: false, defaultReasoningEffort: 'medium', efforts: ['medium'] },
].map(({ efforts, ...model }) => ({
	...model,
	description: '',
	supportedReasoningEfforts: efforts.map((reasoningEffort) => ({ reasoningEffort, description: '' })),
}));

interface Connection {
	server: ChannelServer;
	threads: Set<string>;
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

export class FakeAppServer {
	version = '0.174.0';
	readonly connections: Connection[] = [];
	/** Every request any client sent, in order. */
	readonly requests: { method: string; params: Json }[] = [];
	/** Whether a channel opens; false is the socket gone. */
	listening = true;
	/** Whether a turn finishes on its own right after its reply; false keeps it running. */
	autoComplete = true;
	/** An error the next request of a method answers with. */
	readonly failNext = new Map<string, { code: number; message: string }>();
	/** While true, requests are done but nothing reaches any client: no answer, no event. */
	mute = false;
	/** Methods whose requests are lost before the server reads them. */
	readonly lose = new Set<string>();
	/** Methods done as asked whose answers are never sent (a lost reply). */
	readonly swallow = new Set<string>();
	/** Methods after whose request the server goes mute: the request is done, and nothing reaches any client from then on. */
	readonly muteAfter = new Set<string>();
	/** How many of the next channels fail to open though the server listens (a connection refused once). */
	refuseChannels = 0;
	/** Called as each request arrives, before it is done. */
	onRequest: ((method: string, params: Json) => void) | null = null;
	/** Requests the server waits on, by id: replayed to a client that resumes their thread. */
	readonly asking = new Map<number, { threadId: string; method: string; params: Json }>();
	/** Every answer a client sent to a server request, in order. */
	readonly answers: { id: number | string; result: unknown }[] = [];
	/** What `model/list` answers. */
	models: Json[] = MODELS;
	/** What `config/read` answers as the user's config: silent on everything unless a test sets it (pickers recordings). */
	config: Json = { model: null, model_reasoning_effort: null, approval_policy: null, approvals_reviewer: null, sandbox_mode: null };
	/** What `skills/list` answers per folder, in its own shape; a folder not here has none. */
	skills = new Map<string, Json[]>();
	/** Whether an answer resolves its request at once; false keeps the server asking (an answer not taken). */
	resolveOnAnswer = true;
	private n = 0;
	/** The next server request's id: from 0, as a server counts after a restart too. */
	private requestId = 0;

	/** The threads on disk (`~/.codex`): shared by every server of one host, as a restarted server reads them. */
	constructor(
		readonly name = 'server',
		readonly threads = new Map<string, RawThread>(),
	) {}

	/** A client's channel to this server; rejects while it does not listen. */
	channel(): Promise<MessageChannel> {
		if (!this.listening) return Promise.reject(new Error(`ENOENT: ${this.name} is not listening`));
		if (this.refuseChannels > 0) {
			this.refuseChannels -= 1;
			return Promise.reject(new Error(`ECONNREFUSED: ${this.name} refused the connection`));
		}
		const { channel, server } = memoryChannelPair();
		const connection: Connection = { server, threads: new Set() };
		this.connections.push(connection);
		server.onClientMessage = (text) => {
			const message = JSON.parse(text) as { id?: number | string; method?: string; params?: Json; result?: unknown };
			if (message.id !== undefined && message.method === undefined && 'result' in message) {
				// An answer to one of the server's requests: the first one per id counts.
				this.answers.push({ id: message.id, result: message.result });
				if (this.resolveOnAnswer && typeof message.id === 'number' && this.asking.has(message.id)) this.resolve(message.id);
				return;
			}
			if (message.id === undefined || typeof message.method !== 'string') return;
			const id = message.id;
			const method = message.method;
			const params = message.params ?? {};
			this.requests.push({ method, params });
			this.onRequest?.(method, params);
			if (this.lose.has(method)) return;
			if (this.muteAfter.has(method)) this.mute = true;
			void Promise.resolve().then(() => this.answer(connection, id, method, params));
		};
		return Promise.resolve(channel);
	}

	/** Seeds a thread with finished turns, each a prompt and a reply. */
	seed(threadId: string, exchanges: readonly [prompt: string, reply: string][], cwd = '/w'): RawThread {
		const thread: RawThread = { id: threadId, cwd, turns: [], ephemeral: false };
		for (const [prompt, reply] of exchanges) {
			const turnId = this.id('turn');
			thread.turns.push({ id: turnId, status: 'completed', items: [this.userItem(prompt, null), this.agentItem(reply)] });
		}
		this.threads.set(threadId, thread);
		return thread;
	}

	/** The server ends: every channel closes and nothing listens. */
	stop(): void {
		this.listening = false;
		for (const connection of this.connections) connection.server.end('server went away');
	}

	/** Every client's connection breaks; the server goes on listening. */
	dropConnections(): void {
		for (const connection of this.connections) connection.server.end('connection reset');
	}

	/** Something typed in the TUI: a turn with a user message no Gjetr client sent (E10). */
	typedInTerminal(threadId: string, text: string, clientId: string | null = null): string {
		const thread = this.need(threadId);
		const running = this.running(thread);
		if (running) {
			this.addItem(thread, running, this.userItem(text, clientId));
			return running.id;
		}
		return this.beginTurn(thread, text, clientId).id;
	}

	/** The TUI moved to another thread (`/new`, `/resume`): a non-ephemeral `thread/started` (B25). */
	switchThread(threadId: string, extra: Json = {}): void {
		const thread: RawThread = { id: threadId, cwd: '/w', turns: [], ephemeral: false };
		this.threads.set(threadId, thread);
		for (const connection of this.connections) {
			connection.server.send(JSON.stringify({ method: 'thread/started', params: { thread: { ...this.threadJson(thread, false), ...extra } } }));
		}
	}

	/**
	 * A command approval in the running turn (`item/commandExecution/requestApproval`),
	 * to every client on the thread; returns its id.
	 */
	askApproval(threadId: string, command = 'rm -rf build', availableDecisions: unknown[] = ['accept', 'acceptForSession', 'cancel']): number {
		const thread = this.need(threadId);
		const turn = this.running(thread) ?? this.beginTurn(thread, 'go', null);
		const id = this.requestId++;
		const params: Json = { threadId, turnId: turn.id, itemId: this.id('cmd'), command, cwd: thread.cwd, availableDecisions };
		const method = 'item/commandExecution/requestApproval';
		this.asking.set(id, { threadId, method, params });
		for (const connection of this.connections) {
			if (connection.threads.has(threadId)) connection.server.send(JSON.stringify({ id, method, params }));
		}
		return id;
	}

	/** Any other server request, which Gjetr never answers (B20). */
	askOther(threadId: string, method: string, params: Json = {}): number {
		const id = this.requestId++;
		const full = { threadId, ...params };
		this.asking.set(id, { threadId, method, params: full });
		for (const connection of this.connections) {
			if (connection.threads.has(threadId)) connection.server.send(JSON.stringify({ id, method, params: full }));
		}
		return id;
	}

	/** The server stops waiting on request `id` and says so to every client on its thread. */
	resolve(id: number): void {
		const asked = this.asking.get(id);
		if (!asked) return;
		this.asking.delete(id);
		this.notify(asked.threadId, 'serverRequest/resolved', { threadId: asked.threadId, requestId: id });
	}

	/** Finishes the running turn of a thread with a reply. */
	finish(threadId: string, reply = 'done'): void {
		const thread = this.need(threadId);
		const turn = this.running(thread);
		if (!turn) return;
		this.addItem(thread, turn, this.agentItem(reply));
		this.complete(thread, turn, 'completed');
	}

	/**
	 * The thread's settings changed elsewhere (the TUI's `/model` or
	 * `/permissions`): set them and say so to every client, as the server does.
	 */
	changeSettings(threadId: string, change: Partial<RawSettings>): void {
		const thread = this.need(threadId);
		thread.settings = { ...(thread.settings ?? DEFAULT_SETTINGS), ...change };
		this.settingsChanged(threadId);
	}

	/** A model call's usage, as `thread/tokenUsage/updated` says it after each call. */
	usage(threadId: string, last: { input: number; cached?: number; output: number }, window: number | null = 258400): void {
		const breakdown = (input: number, cached: number, output: number) => ({
			totalTokens: input + output,
			inputTokens: input,
			cachedInputTokens: cached,
			cacheWriteInputTokens: 0,
			outputTokens: output,
			reasoningOutputTokens: 0,
		});
		const turnId = this.need(threadId).turns.at(-1)?.id ?? '';
		this.notify(threadId, 'thread/tokenUsage/updated', {
			threadId,
			turnId,
			tokenUsage: { total: breakdown(last.input * 2, 0, last.output * 2), last: breakdown(last.input, last.cached ?? 0, last.output), modelContextWindow: window },
		});
	}

	private settingsChanged(threadId: string): void {
		const thread = this.need(threadId);
		const settings = thread.settings ?? DEFAULT_SETTINGS;
		this.notify(threadId, 'thread/settings/updated', {
			threadId,
			threadSettings: { ...settings, cwd: thread.cwd, modelProvider: 'openai', activePermissionProfile: null, collaborationMode: { mode: 'default' } },
		});
	}

	/** Any notification, as the server sends it to every client on the thread (`turn/plan/updated`, ...). */
	announce(threadId: string, method: string, params: Json): void {
		this.notify(threadId, method, params);
	}

	/** Lets the answers and events under way arrive. */
	settle(): Promise<void> {
		return flush();
	}

	// ---------------------------------------------------------------- the wire ---

	private answer(connection: Connection, id: number | string, method: string, params: Json): void {
		const failure = this.failNext.get(method);
		if (failure) {
			this.failNext.delete(method);
			connection.server.send(JSON.stringify({ id, error: failure }));
			return;
		}
		const reply = (result: unknown): void => {
			if (!this.swallow.has(method) && !this.mute) connection.server.send(JSON.stringify({ id, result }));
		};
		const refuse = (code: number, message: string): void => connection.server.send(JSON.stringify({ id, error: { code, message } }));
		switch (method) {
			case 'initialize':
				return reply({ userAgent: `codex_cli_rs/${this.version} (Linux 6.0; x86_64)`, codexHome: '/home/user/.codex', platformOs: 'linux', platformFamily: 'unix' });
			case 'thread/start': {
				const thread: RawThread = { id: this.id('thread'), cwd: typeof params.cwd === 'string' ? params.cwd : '/', turns: [], ephemeral: false };
				this.threads.set(thread.id, thread);
				connection.threads.add(thread.id);
				reply({ thread: this.threadJson(thread, false) });
				connection.server.send(JSON.stringify({ method: 'thread/started', params: { thread: this.threadJson(thread, false) } }));
				return;
			}
			case 'thread/resume': {
				const thread = this.threads.get(String(params.threadId));
				// A thread without a turn is not on disk yet: it does not resume (finding codex-app-server).
				if (!thread || thread.turns.length === 0) return refuse(-32600, `no rollout found for thread id ${String(params.threadId)}`);
				connection.threads.add(thread.id);
				const page = params.initialTurnsPage as { limit?: number } | undefined;
				const settings = thread.settings ?? DEFAULT_SETTINGS;
				reply({
					thread: this.threadJson(thread, false),
					...(page ? { initialTurnsPage: this.page(thread, null, page.limit ?? 20) } : {}),
					model: settings.model,
					modelProvider: 'openai',
					reasoningEffort: settings.effort,
					approvalPolicy: settings.approvalPolicy,
					approvalsReviewer: settings.approvalsReviewer,
					sandbox: settings.sandboxPolicy,
					cwd: thread.cwd,
				});
				// The thread's pending requests, replayed to the client that resumed it, after the answer.
				for (const [askId, asked] of this.asking) {
					if (asked.threadId === thread.id) connection.server.send(JSON.stringify({ id: askId, method: asked.method, params: asked.params }));
				}
				return;
			}
			case 'thread/read': {
				const thread = this.threads.get(String(params.threadId));
				if (!thread) return refuse(-32600, 'thread not found');
				return reply({ thread: this.threadJson(thread, params.includeTurns === true) });
			}
			case 'thread/turns/list': {
				const thread = this.threads.get(String(params.threadId));
				if (!thread) return refuse(-32600, 'thread not found');
				return reply(this.page(thread, typeof params.cursor === 'string' ? params.cursor : null, Number(params.limit ?? 20)));
			}
			case 'thread/loaded/list':
				return reply({ data: [...this.threads.keys()], nextCursor: null });
			case 'turn/start': {
				const thread = this.threads.get(String(params.threadId));
				if (!thread) return refuse(-32600, 'thread not found');
				connection.threads.add(thread.id);
				const text = inputText(params);
				const clientId = typeof params.clientUserMessageId === 'string' ? params.clientUserMessageId : null;
				// The input as sent, skill items too, as the thread echoes it (slash recordings).
				const content = Array.isArray(params.input) ? (params.input as Json[]) : undefined;
				const running = this.running(thread);
				if (running) {
					// Merged into the running turn (finding S2): the answer is that turn.
					reply({ turn: this.turnJson(running, false) });
					this.addItem(thread, running, this.userItem(text, clientId, content));
					return;
				}
				const turn: RawTurn = { id: this.id('turn'), status: 'inProgress', items: [] };
				thread.turns.push(turn);
				reply({ turn: this.turnJson(turn, false) });
				this.started(thread, turn, text, clientId, content);
				return;
			}
			case 'turn/steer': {
				const thread = this.threads.get(String(params.threadId));
				const running = thread ? this.running(thread) : null;
				if (!thread || !running) return refuse(-32600, 'no active turn to steer');
				if (params.expectedTurnId !== running.id) return refuse(-32600, 'expected turn is not the active turn');
				reply({ turnId: running.id });
				this.addItem(thread, running, this.userItem(inputText(params), typeof params.clientUserMessageId === 'string' ? params.clientUserMessageId : null));
				return;
			}
			case 'model/list':
				return reply({ data: this.models, nextCursor: null });
			case 'config/read':
				return reply({ config: this.config, origins: {} });
			case 'skills/list': {
				const cwds = Array.isArray(params.cwds) ? params.cwds.map(String) : [[...connection.threads].map((id) => this.threads.get(id)?.cwd ?? '/')[0] ?? '/'];
				return reply({ data: cwds.map((cwd) => ({ cwd, errors: [], skills: this.skills.get(cwd) ?? [] })) });
			}
			case 'thread/compact/start': {
				const thread = this.threads.get(String(params.threadId));
				if (!thread) return refuse(-32600, 'thread not found');
				reply({});
				const turn: RawTurn = { id: this.id('turn'), status: 'inProgress', items: [] };
				thread.turns.push(turn);
				this.notify(thread.id, 'turn/started', { threadId: thread.id, turn: this.turnJson(turn, false) });
				this.addItem(thread, turn, { type: 'contextCompaction', id: this.id('compact') });
				this.complete(thread, turn, 'completed');
				return;
			}
			case 'thread/name/set': {
				// Measured on 0.174.0: `{}`, then the new name to every client, and no turn.
				const thread = this.threads.get(String(params.threadId));
				if (!thread) return refuse(-32600, 'thread not found');
				reply({});
				this.notify(thread.id, 'thread/name/updated', { threadId: thread.id, threadName: String(params.name) });
				return;
			}
			case 'review/start': {
				const thread = this.threads.get(String(params.threadId));
				if (!thread) return refuse(-32600, 'thread not found');
				const target = (params.target ?? {}) as Json;
				const custom = target.type === 'custom' && typeof target.instructions === 'string' ? target.instructions : null;
				const outer: RawTurn = { id: this.id('turn'), status: 'inProgress', items: [] };
				const inner: RawTurn = { id: this.id('turn'), rootTurnId: outer.id, status: 'inProgress', items: [] };
				thread.turns.push(inner, outer);
				const entered = { type: 'enteredReviewMode', id: this.id('review'), review: custom ?? 'current changes' };
				reply({ turn: { ...this.turnJson(outer, false), items: [entered] }, reviewThreadId: thread.id });
				const under = (item: Json): void => {
					outer.items.push(item);
					this.notify(thread.id, 'item/started', { threadId: thread.id, turnId: outer.id, item });
					this.notify(thread.id, 'item/completed', { threadId: thread.id, turnId: outer.id, item });
				};
				under(entered);
				this.notify(thread.id, 'turn/started', { threadId: thread.id, turn: this.turnJson(inner, false) });
				const prompt = this.userItem(custom ?? 'Review the current code changes (staged, unstaged, and untracked files) and provide prioritized findings.', null);
				// The prompt is the inner turn's on disk, and comes under the outer turn's id live.
				inner.items.push(prompt);
				this.notify(thread.id, 'item/started', { threadId: thread.id, turnId: outer.id, item: prompt });
				this.notify(thread.id, 'item/completed', { threadId: thread.id, turnId: outer.id, item: prompt });
				// The review model's own message: started, never completed, and not kept.
				this.notify(thread.id, 'item/started', { threadId: thread.id, turnId: outer.id, item: this.agentItem('No problems found.') });
				under({ type: 'exitedReviewMode', id: this.id('review'), review: 'No problems found.' });
				under(this.agentItem('No problems found.'));
				inner.status = 'interrupted';
				this.complete(thread, outer, 'completed');
				return;
			}
			case 'thread/settings/update': {
				const thread = this.threads.get(String(params.threadId));
				if (!thread) return refuse(-32600, 'thread not found');
				const settings = { ...(thread.settings ?? DEFAULT_SETTINGS) };
				if (typeof params.model === 'string') settings.model = params.model;
				if (typeof params.effort === 'string') settings.effort = params.effort;
				if (typeof params.approvalPolicy === 'string') settings.approvalPolicy = params.approvalPolicy;
				if (typeof params.approvalsReviewer === 'string') settings.approvalsReviewer = params.approvalsReviewer;
				if (typeof params.permissions === 'string') settings.sandboxPolicy = PROFILE_SANDBOX[params.permissions] ?? { type: 'externalSandbox' };
				thread.settings = settings;
				reply({});
				this.settingsChanged(thread.id);
				return;
			}
			case 'turn/interrupt': {
				const thread = this.threads.get(String(params.threadId));
				const running = thread ? this.running(thread) : null;
				if (!thread || !running || running.id !== params.turnId) return refuse(-32600, 'no active turn to interrupt');
				reply({});
				this.complete(thread, running, 'interrupted');
				return;
			}
			default:
				return refuse(-32601, `unknown method ${method}`);
		}
	}

	private beginTurn(thread: RawThread, text: string, clientId: string | null): RawTurn {
		const turn: RawTurn = { id: this.id('turn'), status: 'inProgress', items: [] };
		thread.turns.push(turn);
		this.started(thread, turn, text, clientId);
		return turn;
	}

	private started(thread: RawThread, turn: RawTurn, text: string, clientId: string | null, content?: Json[]): void {
		this.notify(thread.id, 'turn/started', { threadId: thread.id, turn: this.turnJson(turn, false) });
		this.addItem(thread, turn, this.userItem(text, clientId, content));
		if (this.autoComplete) {
			this.addItem(thread, turn, this.agentItem(`ok ${text}`));
			this.complete(thread, turn, 'completed');
		}
	}

	private addItem(thread: RawThread, turn: RawTurn, item: Json): void {
		turn.items.push(item);
		this.notify(thread.id, 'item/started', { threadId: thread.id, turnId: turn.id, item: { ...item, completedAtMs: null } });
		this.notify(thread.id, 'item/completed', { threadId: thread.id, turnId: turn.id, item });
	}

	private complete(thread: RawThread, turn: RawTurn, status: 'completed' | 'interrupted'): void {
		turn.status = status;
		this.notify(thread.id, 'turn/completed', { threadId: thread.id, turn: this.turnJson(turn, true) });
	}

	private notify(threadId: string, method: string, params: Json): void {
		if (this.mute) return;
		const text = JSON.stringify({ method, params });
		for (const connection of this.connections) if (connection.threads.has(threadId)) connection.server.send(text);
	}

	private running(thread: RawThread): RawTurn | null {
		return thread.turns.find((turn) => turn.status === 'inProgress' && turn.rootTurnId === undefined) ?? null;
	}

	private need(threadId: string): RawThread {
		const thread = this.threads.get(threadId);
		if (!thread) throw new Error(`no thread ${threadId}`);
		return thread;
	}

	private id(kind: string): string {
		this.n += 1;
		return `${kind}-${this.name}-${this.n}`;
	}

	private userItem(text: string, clientId: string | null, content?: Json[]): Json {
		return {
			type: 'userMessage',
			id: this.id('user'),
			clientId,
			content: content ?? [{ type: 'text', text, text_elements: [] }],
			startedAtMs: 1,
			completedAtMs: 1,
		};
	}

	private agentItem(text: string): Json {
		return { type: 'agentMessage', id: this.id('msg'), text, phase: null, startedAtMs: 1, completedAtMs: 1 };
	}

	private turnJson(turn: RawTurn, withItems: boolean): Json {
		return {
			id: turn.id,
			rootTurnId: turn.rootTurnId ?? turn.id,
			items: withItems ? turn.items : [],
			itemsView: withItems ? 'full' : 'notLoaded',
			status: turn.status === 'inProgress' ? 'inProgress' : turn.status,
			error: null,
		};
	}

	private threadJson(thread: RawThread, withTurns: boolean): Json {
		const running = this.running(thread);
		return {
			id: thread.id,
			ephemeral: thread.ephemeral,
			name: null,
			parentThreadId: null,
			agentRole: null,
			cwd: thread.cwd,
			status: running ? { type: 'active', activeFlags: [] } : { type: 'idle' },
			turns: withTurns ? thread.turns.map((turn) => this.turnJson(turn, true)) : [],
		};
	}

	/** One page, newest first; the cursor is the index to go on from. */
	private page(thread: RawThread, cursor: string | null, limit: number): Json {
		const end = cursor === null ? thread.turns.length : Number(cursor);
		const start = Math.max(0, end - limit);
		return {
			data: thread.turns.slice(start, end).reverse().map((turn) => this.turnJson(turn, true)),
			nextCursor: start > 0 ? String(start) : null,
			backwardsCursor: null,
		};
	}
}

function inputText(params: Json): string {
	const input = params.input as { text?: unknown }[] | undefined;
	const first = input?.[0]?.text;
	return typeof first === 'string' ? first : '';
}
