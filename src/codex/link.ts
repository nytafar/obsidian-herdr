/**
 * One connection to one Codex App Server for one thread, for exactly one
 * epoch (spec 0.12.0, §6.3, §9.2). The next epoch is a new object.
 *
 * Opening it runs §9.2 steps 1–3 on a channel that is already a WebSocket:
 *
 * 1. `initialize` (`clientInfo` `{ name: 'gjetr', title: 'Gjetr', version }`,
 *    `experimentalApi` as tested, §8.4), then `initialized`;
 * 2. `thread/resume { threadId, excludeTurns: true, initialTurnsPage }`, whose
 *    answer both subscribes the connection and carries the newest turns: the
 *    snapshot. (Or `thread/start`, for a thread that does not exist yet:
 *    §8.2's first step, as the finding `codex-app-server` found it must go.)
 * 3. Everything that arrives before that answer is held, and delivered after
 *    the snapshot, in the order it came.
 *
 * Step 4, `replaced` with `resync`, is the conversation's, above this.
 *
 * Events and server requests go out through one sink, each tagged with the
 * epoch. Events about another thread are dropped, except `threadStarted`,
 * which is how a thread switch (`/new` in the TUI, B25) is seen; an
 * ephemeral one (the title call's own thread) is marked as such.
 *
 * After `close()` or a break, the link delivers nothing ever again: no event,
 * no request, no late answer. On a break the sink hears `ended` once; on
 * `close()` it hears nothing.
 *
 * It knows nothing about hc or bindings: the agent above decides
 * which socket and which thread, and when to open the next epoch.
 */

import { wireIdKey, type WireId } from '../agentSession/ref';
import { clearTimer, setTimer, type HostTimer } from '../hostTimers';
import { JsonRpcPeer, type RequestOptions } from './rpc';
import {
	commandApprovalResult,
	eventThreadId,
	initializeParams,
	parseInitializeResult,
	parseLoadedThreadsResult,
	parseModelListResult,
	parseConfigReadResult,
	parseReviewStartResult,
	parseSkillsListResult,
	parseNotification,
	parseServerRequest,
	parseThreadResult,
	parseThreadResumeResult,
	parseTurnsPageResult,
	parseTurnStartResult,
	parseTurnSteerResult,
	modelListParams,
	configReadParams,
	reviewStartParams,
	skillsListParams,
	threadCompactStartParams,
	threadNameSetParams,
	threadLoadedListParams,
	threadReadParams,
	threadResumeParams,
	threadSettingsUpdateParams,
	threadStartParams,
	threadTurnsListParams,
	turnInterruptParams,
	turnStartParams,
	turnSteerParams,
	type CodexEvent,
	type CodexServerRequest,
	type CommandDecision,
	type InitializeResult,
	type LoadedThreadsResult,
	type ModelListResult,
	type WireStartConfig,
	type ReviewTarget,
	type ThreadSettingsChange,
	type TurnsListRequest,
	type TurnsPageRequest,
	type WireModel,
	type WireSkill,
	type WireSkillInput,
	type WireThread,
	type WireThreadSettings,
	type WireTurn,
	type WireTurnsPage,
} from './wire';
import { CODEX_METHOD } from './wireContract';
import type { ChannelEnd, MessageChannel } from './wsClient';

/** What the link opens on the thread. */
export type LinkTarget =
	/** An existing thread: resume it, with its newest turns. */
	| { resume: string; initialTurnsPage?: TurnsPageRequest | null }
	/** A new thread in `cwd`: start it. It has no turns, and cannot be resumed until it has one. */
	| { start: { cwd: string } }
	/**
	 * A thread this client started whose first turn has not been sent: it
	 * cannot be resumed yet (finding `codex-app-server`), so the link only
	 * initializes and takes calls on it, and hears none of its events (§21.1).
	 */
	| { bare: string };

export interface CodexLinkOptions {
	/** A WebSocket to the App Server, already upgraded. The link owns it from here. */
	channel: MessageChannel;
	/** Which epoch this is; every delivery carries it. */
	epoch: number;
	target: LinkTarget;
	/** Gjetr's version, for `clientInfo`. */
	clientVersion: string;
	/** Sent as tested (§8.4) until phase S says the stable surface is enough. */
	experimentalApi?: boolean;
	/** How long `initialize` and the snapshot may take together. */
	handshakeTimeoutMs?: number;
}

/** The snapshot: the first delivery of every epoch. */
export interface LinkSnapshot {
	epoch: number;
	server: InitializeResult;
	thread: WireThread;
	/** The newest turns (resume with `initialTurnsPage`); null otherwise. */
	page: WireTurnsPage | null;
	/** What the thread runs with, from the resume answer; null for a start or a bare link. */
	settings?: WireThreadSettings | null;
}

export type LinkDelivery =
	| { type: 'snapshot'; snapshot: LinkSnapshot }
	| { type: 'event'; epoch: number; event: CodexEvent }
	/** A server request, delivered on this link. Only this link can answer it, with its id as it came. */
	| { type: 'request'; epoch: number; request: CodexServerRequest }
	/** The connection broke (not `close()`); once, and last. */
	| { type: 'ended'; epoch: number; reason: string; error?: Error };

/** The link was closed or broke before the call could be made or answered. */
export class LinkClosedError extends Error {
	constructor(reason: string) {
		super(`Not connected to Codex: ${reason}`);
		this.name = 'LinkClosedError';
	}
}

export const DEFAULT_INITIAL_TURNS = 20;
/** How many pages of `model/list` are read: one has held every model so far. */
const MAX_MODEL_PAGES = 5;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 20_000;

export class CodexLink {
	readonly epoch: number;
	/** The thread this link follows: the resumed one, or the one `thread/start` made. */
	threadId: string | null;
	/** Resolves with the snapshot once it is delivered; rejects if the link ends first. */
	readonly ready: Promise<LinkSnapshot>;

	private readonly peer: JsonRpcPeer;
	private readonly sink: (delivery: LinkDelivery) => void;
	private live = false;
	private over = false;
	private overReason = '';
	private held: LinkDelivery[] = [];
	/** The command approvals delivered on this link, by typed id: the only requests it answers. */
	private readonly commandApprovals = new Set<string>();
	private handshakeTimer: HostTimer | null = null;
	private settleReady: { resolve(snapshot: LinkSnapshot): void; reject(error: Error): void } | null = null;

	constructor(options: CodexLinkOptions, sink: (delivery: LinkDelivery) => void) {
		this.epoch = options.epoch;
		this.sink = sink;
		this.threadId = 'resume' in options.target ? options.target.resume : 'bare' in options.target ? options.target.bare : null;
		this.ready = new Promise<LinkSnapshot>((resolve, reject) => {
			this.settleReady = { resolve, reject };
		});
		// Nobody need wait on `ready`; its failure is also an `ended` delivery.
		this.ready.catch(() => undefined);
		this.peer = new JsonRpcPeer(options.channel, {
			notification: (note) => this.onNotification(note.method, note.params),
			request: (request) => this.onRequest(parseServerRequest(request.id, request.method, request.params)),
			end: (end) => this.onEnd(end),
		});
		this.handshakeTimer = setTimer(
			() => this.fail(new Error('Codex did not answer in time')),
			options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS,
		);
		void this.handshake(options);
	}

	/** Whether the link is over: closed or broken. */
	get isOver(): boolean {
		return this.over;
	}

	/** Whether the snapshot is delivered and the link is live. */
	get isLive(): boolean {
		return this.live && !this.over;
	}

	private async handshake(options: CodexLinkOptions): Promise<void> {
		try {
			const server = parseInitializeResult(
				await this.peer.request(
					CODEX_METHOD.initialize,
					initializeParams(
						{ name: 'gjetr', title: 'Gjetr', version: options.clientVersion },
						options.experimentalApi ?? true,
					),
				),
			);
			if (this.over) return;
			this.peer.notify(CODEX_METHOD.initialized);
			let thread: WireThread;
			let page: WireTurnsPage | null = null;
			let settings: WireThreadSettings | null = null;
			if ('resume' in options.target) {
				const pageRequest =
					options.target.initialTurnsPage === undefined
						? { limit: DEFAULT_INITIAL_TURNS }
						: options.target.initialTurnsPage;
				const result = parseThreadResumeResult(
					await this.peer.request(CODEX_METHOD.threadResume, threadResumeParams(options.target.resume, pageRequest)),
				);
				thread = result.thread;
				page = result.page;
				settings = result.settings;
			} else if ('bare' in options.target) {
				thread = {
					id: options.target.bare,
					ephemeral: false,
					name: null,
					status: { type: 'idle', waitingOnApproval: false, waitingOnUserInput: false },
					turns: [],
					parentThreadId: null,
					agentRole: null,
				};
			} else {
				thread = parseThreadResult(
					await this.peer.request(CODEX_METHOD.threadStart, threadStartParams(options.target.start.cwd)),
					CODEX_METHOD.threadStart,
				);
				this.threadId = thread.id;
			}
			if (this.over) return;
			clearTimer(this.handshakeTimer);
			this.handshakeTimer = null;
			const snapshot: LinkSnapshot = { epoch: this.epoch, server, thread, page, settings };
			this.sink({ type: 'snapshot', snapshot });
			this.live = true;
			this.settleReady?.resolve(snapshot);
			this.settleReady = null;
			// What came before the snapshot, in the order it came. A delivery may close the link.
			const held = this.held;
			this.held = [];
			for (const delivery of held) {
				if (this.over) return;
				this.send(delivery);
			}
		} catch (error) {
			this.fail(error instanceof Error ? error : new Error(String(error)));
		}
	}

	private deliver(delivery: LinkDelivery): void {
		if (this.over) return;
		if (this.live) this.send(delivery);
		else this.held.push(delivery);
	}

	/** Hands a live delivery to the sink, unless it is about another thread. */
	private send(delivery: LinkDelivery): void {
		if (delivery.type === 'event') {
			const { event } = delivery;
			if (event.type !== 'threadStarted' && eventThreadId(event) !== this.threadId) return;
			// A resolved request is gone: nothing answers it from here on.
			if (event.type === 'serverRequestResolved') {
				this.peer.forget(event.requestId);
				this.commandApprovals.delete(wireIdKey(event.requestId));
			}
		} else if (delivery.type === 'request') {
			const { request } = delivery;
			if (request.threadId !== null && request.threadId !== this.threadId) return;
			if (request.type === 'commandApproval') this.commandApprovals.add(wireIdKey(request.id));
		}
		this.sink(delivery);
	}

	private onNotification(method: string, params: unknown): void {
		const event = parseNotification(method, params);
		if (event) this.deliver({ type: 'event', epoch: this.epoch, event });
	}

	private onRequest(request: CodexServerRequest): void {
		this.deliver({ type: 'request', epoch: this.epoch, request });
	}

	/** The connection broke, or the handshake failed: tell the sink once, then nothing. */
	private fail(error: Error): void {
		if (this.over) return;
		this.end(error.message);
		this.sink({ type: 'ended', epoch: this.epoch, reason: error.message, error });
		this.peer.close();
	}

	private onEnd(end: ChannelEnd): void {
		if (this.over) return;
		this.end(end.reason);
		this.sink({ type: 'ended', epoch: this.epoch, reason: end.reason, error: end.error });
	}

	private end(reason: string): void {
		this.over = true;
		this.live = false;
		this.overReason = reason;
		this.held = [];
		clearTimer(this.handshakeTimer);
		this.handshakeTimer = null;
		this.settleReady?.reject(new LinkClosedError(reason));
		this.settleReady = null;
	}

	/** Ends the link from this side. The sink hears nothing more, not even `ended`. */
	close(): void {
		if (this.over) return;
		this.end('closed');
		this.peer.close();
	}

	// -------------------------------------------------------------------------
	// Typed calls. Each fails with LinkClosedError when the link is not live,
	// or when the link ends while the call is out: an epoch's late answer is
	// never delivered, and whether the server acted on the call is unknown.

	private async call<T>(method: string, params: unknown, parse: (result: unknown) => T, options?: RequestOptions): Promise<T> {
		if (!this.isLive) throw new LinkClosedError(this.over ? this.overReason : 'not connected yet');
		let result: unknown;
		try {
			result = await this.peer.request(method, params, options);
		} catch (error) {
			if (this.over) throw new LinkClosedError(this.overReason);
			throw error;
		}
		if (this.over) throw new LinkClosedError(this.overReason);
		return parse(result);
	}

	private get thread(): string {
		if (this.threadId === null) throw new LinkClosedError('no thread');
		return this.threadId;
	}

	/** `thread/read`; with turns only as the last resort (deprecated for paginated threads, §9.2). */
	readThread(includeTurns: boolean, options?: RequestOptions): Promise<WireThread> {
		return this.call(
			CODEX_METHOD.threadRead,
			threadReadParams(this.thread, includeTurns),
			(r) => parseThreadResult(r, CODEX_METHOD.threadRead),
			options,
		);
	}

	/** One page of turns: older ones with the previous page's `nextCursor` (the default direction). */
	listTurns(request: TurnsListRequest, options?: RequestOptions): Promise<WireTurnsPage> {
		return this.call(CODEX_METHOD.threadTurnsList, threadTurnsListParams(this.thread, request), parseTurnsPageResult, options);
	}

	/** The threads the server holds loaded, ephemeral ones included. */
	loadedThreads(options?: RequestOptions): Promise<LoadedThreadsResult> {
		return this.call(CODEX_METHOD.threadLoadedList, threadLoadedListParams(), parseLoadedThreadsResult, options);
	}

	/**
	 * `turn/start`. While a turn runs, the server answers with the running
	 * turn and folds the text into it as a steer (finding S2).
	 */
	startTurn(text: string, clientUserMessageId: string, skills: readonly WireSkillInput[] = [], options?: RequestOptions): Promise<WireTurn> {
		return this.call(CODEX_METHOD.turnStart, turnStartParams(this.thread, text, clientUserMessageId, skills), parseTurnStartResult, options);
	}

	/** `turn/steer`; fails with -32600 once `expectedTurnId` has ended (`stale-turn`). */
	steerTurn(expectedTurnId: string, text: string, clientUserMessageId: string, skills: readonly WireSkillInput[] = [], options?: RequestOptions): Promise<string> {
		return this.call(
			CODEX_METHOD.turnSteer,
			turnSteerParams(this.thread, expectedTurnId, text, clientUserMessageId, skills),
			parseTurnSteerResult,
			options,
		);
	}

	/** `skills/list` for `cwd` (null: the thread's own folder), every scope's skills in one list. */
	listSkills(cwd: string | null, options?: RequestOptions): Promise<WireSkill[]> {
		return this.call(CODEX_METHOD.skillsList, skillsListParams(cwd), parseSkillsListResult, options);
	}

	/** `thread/compact/start`: answered `{}`, then a turn of its own with a `contextCompaction` item (slash recordings). */
	compactThread(options?: RequestOptions): Promise<void> {
		return this.call(CODEX_METHOD.threadCompactStart, threadCompactStartParams(this.thread), () => undefined, options);
	}

	/**
	 * `thread/name/set` on `threadId` (the link's own thread when left out, a
	 * bare link needs it): answered `{}`, then `thread/name/updated` to every
	 * client. A local change, no turn (measured on 0.174.0).
	 */
	setThreadName(name: string, threadId?: string, options?: RequestOptions): Promise<void> {
		return this.call(CODEX_METHOD.threadNameSet, threadNameSetParams(threadId ?? this.thread, name), () => undefined, options);
	}

	/** `review/start`, inline: answers with the review's turn, whose items and outcome follow as events (slash recordings). */
	startReview(target: ReviewTarget, options?: RequestOptions): Promise<WireTurn> {
		return this.call(CODEX_METHOD.reviewStart, reviewStartParams(this.thread, target), parseReviewStartResult, options);
	}

	/** Every model `model/list` offers, page by page (a few pages at most). */
	async listModels(options?: RequestOptions): Promise<WireModel[]> {
		const models: WireModel[] = [];
		let cursor: string | null = null;
		for (let page = 0; page < MAX_MODEL_PAGES; page++) {
			const result: ModelListResult = await this.call(CODEX_METHOD.modelList, modelListParams(cursor), parseModelListResult, options);
			models.push(...result.models);
			cursor = result.nextCursor;
			if (cursor === null) break;
		}
		return models;
	}

	/** `config/read` for `cwd`: what the user's config says a new thread runs with (pickers recordings); needs no thread. */
	readConfig(cwd: string | null, options?: RequestOptions): Promise<WireStartConfig> {
		return this.call(CODEX_METHOD.configRead, configReadParams(cwd), parseConfigReadResult, options);
	}

	/**
	 * `thread/settings/update` (experimental, as the TUI changes them):
	 * applied at once for the next turns, answered `{}`, and said to every
	 * client by `thread/settings/updated` (parity recordings).
	 */
	updateSettings(change: ThreadSettingsChange, options?: RequestOptions): Promise<void> {
		return this.call(CODEX_METHOD.threadSettingsUpdate, threadSettingsUpdateParams(this.thread, change), () => undefined, options);
	}

	/** `turn/interrupt`: answered `{}`, then `turn/completed` with `interrupted`. */
	interruptTurn(turnId: string, options?: RequestOptions): Promise<void> {
		return this.call(CODEX_METHOD.turnInterrupt, turnInterruptParams(this.thread, turnId), () => undefined, options);
	}

	/**
	 * Answers a command approval delivered on this link, with its id as it
	 * came. False, and nothing sent, when no command approval with that id
	 * was delivered on this link, it is answered or resolved already, or the
	 * link is over. Nothing else is ever answered (B20).
	 */
	answerCommandApproval(id: WireId, decision: CommandDecision): boolean {
		if (!this.isLive) return false;
		const key = wireIdKey(id);
		if (!this.commandApprovals.has(key)) return false;
		this.commandApprovals.delete(key);
		return this.peer.respond(id, commandApprovalResult(decision));
	}

	/** Whether a server request with this id was delivered on this link and is not answered. */
	isRequestOpen(id: WireId): boolean {
		return this.isLive && this.peer.isOpen(id);
	}
}
