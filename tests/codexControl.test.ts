/**
 * Codex control (spec 0.12.0, §10.2–§10.4, as §21.2–§21.5 and ADR-0023 have
 * them). Every row of §10.3 is a test here, and so is the rule under the
 * answers: no byte for a request not delivered on the open epoch. Nobody
 * owns the input: nothing here waits on anyone else.
 *
 * The pieces are the real ones: `CodexLink` over an in-memory channel to a
 * scripted App Server (every byte the link writes is counted on the server),
 * `ThreadConversation` over those links, and the intent ledger.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { IntentLedger, type AgentIntent } from '../src/agentSession/intent';
import type { RequestKey } from '../src/agentSession/ref';
import { CODEX_VOCABULARY } from '../src/agents/codex/vocabulary';
import { CodexControl, commandDecision, offeredAnswers } from '../src/codex/control';
import { CodexLink } from '../src/codex/link';
import { threadConversations, threadKey, type ThreadConversation } from '../src/codex/threadConversation';
import type { CommandApprovalRequest } from '../src/codex/wire';
import { memoryChannelPair, type ChannelServer } from './fixtures/codexServer';

const B = 'binding-1';
const T = 'thread-1';
const A = { clientId: 'client-a' };

const flush = async (): Promise<void> => {
	for (let i = 0; i < 20; i++) await Promise.resolve();
	await new Promise((resolve) => setTimeout(resolve, 0));
};

type Json = Record<string, unknown>;

const turnJson = (id: string, status: string, items: Json[] = []): Json => ({ id, status, itemsView: 'full', items, error: null });
const userJson = (id: string, text: string, clientId: string | null = null): Json => ({
	type: 'userMessage',
	id,
	clientId,
	content: [{ type: 'text', text, text_elements: [] }],
});
const commandJson = (id: string, status: string): Json => ({
	type: 'commandExecution',
	id,
	command: 'rm -rf build',
	cwd: '/w',
	status,
	aggregatedOutput: status === 'inProgress' ? null : 'ok',
	exitCode: status === 'completed' ? 0 : null,
});

/** One connection's server end: answers the handshake, then whatever the test scripts. */
interface Server {
	end: ChannelServer;
	/** Client messages after the handshake, parsed. */
	sent: Json[];
	/** How the next client request of a method is answered; by default never. */
	answer: Map<string, (msg: Json) => Json | null>;
}

/** The thread on the scripted App Server: its turns, newest last. */
class App {
	turns: Json[] = [turnJson('t0', 'completed', [userJson('u0', 'before')])];
	status: Json = { type: 'idle' };
	version = '0.174.0';
	servers: Server[] = [];
	/** Requests to replay to a new connection right after its resume answer. */
	replay: Json[] = [];
	/** Notifications to send a new connection after its resume answer, before any replay. */
	afterResume: Json[] = [];

	get server(): Server {
		return this.servers[this.servers.length - 1] as Server;
	}

	/** Every message the client sent after its handshakes, on every connection. */
	get bytes(): Json[] {
		return this.servers.flatMap((server) => server.sent);
	}

	connect(epoch: number, sink: ConstructorParameters<typeof CodexLink>[1]): CodexLink {
		const { channel, server: end } = memoryChannelPair();
		const server: Server = { end, sent: [], answer: new Map() };
		this.servers.push(server);
		end.onClientMessage = (text) => {
			const msg = JSON.parse(text) as Json;
			const method = msg.method as string | undefined;
			if (method === 'initialize') {
				end.send(JSON.stringify({ id: msg.id, result: { userAgent: `gjetr/${this.version} (Linux)`, codexHome: '/h', platformOs: 'linux' } }));
				return;
			}
			if (method === 'initialized') return;
			if (method === 'thread/resume') {
				const page = { data: [...this.turns].reverse(), nextCursor: null, backwardsCursor: null };
				end.send(JSON.stringify({ id: msg.id, result: { thread: { id: T, ephemeral: false, status: this.status, turns: [] }, initialTurnsPage: page } }));
				for (const note of this.afterResume) end.send(JSON.stringify(note));
				for (const request of this.replay) end.send(JSON.stringify(request));
				return;
			}
			server.sent.push(msg);
			if (method !== undefined && msg.id !== undefined) {
				const respond = server.answer.get(method);
				const reply = respond?.(msg);
				if (reply) end.send(JSON.stringify({ id: msg.id, ...reply }));
			}
		};
		return new CodexLink({ channel, epoch, target: { resume: T }, clientVersion: '0.12.0' }, sink);
	}

	note(method: string, params: Json): void {
		this.server.end.send(JSON.stringify({ method, params: { threadId: T, ...params } }));
	}

	ask(request: Json): void {
		this.server.end.send(JSON.stringify(request));
	}

	/** The connection breaks. */
	drop(): void {
		this.server.end.end('socket closed');
	}
}

function approvalJson(id: number | string, decisions: unknown[] = ['accept', { acceptWithExecpolicyAmendment: {} }, 'cancel'], extra: Json = {}): Json {
	return {
		id,
		method: 'item/commandExecution/requestApproval',
		params: { threadId: T, turnId: 't1', itemId: 'c1', command: 'rm -rf build', cwd: '/w', availableDecisions: decisions, ...extra },
	};
}

const key = (requestId: number | string, generation = 1): RequestKey => ({ bindingId: B, generation, requestId });

interface Rig {
	app: App;
	ledger: IntentLedger;
	thread: ThreadConversation<CodexLink>;
	control: CodexControl;
	/** Breaks the link, opens the next epoch and waits for its snapshot. */
	reconnect(): Promise<void>;
}

async function rig(
	setup: (app: App) => void = () => {},
	options: { capabilities?: { steer: boolean; interrupt: boolean }; client?: typeof A } = {},
): Promise<Rig> {
	const app = new App();
	app.turns.push(turnJson('t1', 'inProgress', [userJson('u1', 'run it'), commandJson('c1', 'inProgress')]));
	app.status = { type: 'active', activeFlags: [] };
	setup(app);
	const thread = threadConversations<CodexLink>({
		connect: ({ epoch }, sink) => app.connect(epoch, sink),
		reconnectDelay: () => 60_000,
	}).open(
		{
			via: 'thread',
			key: threadKey(B, T),
			vocabulary: CODEX_VOCABULARY,
			session: { agent: 'codex', endpointId: 'local', scope: 'vault', bindingId: B, sessionId: T, generation: 1 },
		},
		() => {},
	);
	const client = options.client ?? A;
	const ledger = new IntentLedger();
	const control = new CodexControl({
		clientId: client.clientId,
		bindingId: B,
		thread,
		ledger,
		capabilities: options.capabilities ?? { steer: true, interrupt: true },
		answerConfirmMs: 5_000,
	});
	await flush();
	expect(thread.link()).not.toBeNull();
	return {
		app,
		ledger,
		thread,
		control,
		async reconnect() {
			app.drop();
			await flush();
			thread.retry();
			await flush();
		},
	};
}

const prompt = (intentId: string, text = 'hello'): AgentIntent => ({ type: 'prompt', intentId, text });
const answer = (intentId: string, requestId: number | string, type: 'allow' | 'deny' | 'allow-session' = 'allow', generation = 1): AgentIntent => ({
	type: 'answer',
	intentId,
	request: key(requestId, generation),
	answer: { type },
});
const turnResult = (id: string) => (): Json => ({ result: { turn: turnJson(id, 'inProgress') } });

afterEach(() => {
	vi.useRealTimers();
});

// ---------------------------------------------------------------------------

describe('prompt', () => {
	it('turn/start with clientUserMessageId gjetr:<client>:<intent>, accepted with its turn', async () => {
		const r = await rig((app) => {
			app.turns[1] = turnJson('t1', 'completed', [userJson('u1', 'run it')]);
		});
		r.app.server.answer.set('turn/start', turnResult('t2'));
		const receipt = await r.control.send(prompt('i1', 'hi there'));
		expect(receipt).toEqual({ status: 'accepted', turnId: 't2' });
		expect(r.app.bytes).toHaveLength(1);
		expect(r.app.bytes[0]).toMatchObject({
			method: 'turn/start',
			params: { threadId: T, clientUserMessageId: 'gjetr:client-a:i1', input: [{ type: 'text', text: 'hi there' }] },
		});
		expect(r.ledger.get('i1')).toMatchObject({ state: 'accepted', turnId: 't2', generation: 1, epoch: 1 });
	});

	it('merged into the running turn (§21.5): reported as merged, and nothing is sent again', async () => {
		const r = await rig();
		r.app.server.answer.set('turn/start', turnResult('t1'));
		expect(await r.control.send(prompt('i1'))).toEqual({ status: 'accepted', turnId: 't1', merged: true });
		expect(r.app.bytes).toHaveLength(1);
	});

	it('refused as overloaded (-32001): rejected, agent-refused', async () => {
		const r = await rig();
		r.app.server.answer.set('turn/start', () => ({ error: { code: -32001, message: 'Server overloaded; retry later' } }));
		expect(await r.control.send(prompt('i1'))).toMatchObject({ status: 'rejected', code: 'agent-refused' });
		expect(r.ledger.get('i1')?.state).toBe('rejected');
	});
});

describe('§10.3: what is known of a send', () => {
	it('turn/start sent, the connection broke before the answer: unconfirmed, this client\'s own, and it blocks nothing', async () => {
		const r = await rig();
		const sending = r.control.send(prompt('i1'));
		await flush();
		r.app.drop();
		expect(await sending).toMatchObject({ status: 'unconfirmed', message: 'Not confirmed as sent. Check the conversation before sending again.' });
		expect(r.ledger.get('i1')?.state).toBe('unconfirmed');
		await r.reconnect();
		r.app.server.answer.set('turn/start', turnResult('t2'));
		expect(await r.control.send(prompt('i2'))).toMatchObject({ status: 'accepted', turnId: 't2' });
		r.app.ask(approvalJson(0));
		await flush();
		void r.control.send(answer('a1', 0));
		await flush();
		expect(r.app.server.sent.map((m) => m.method ?? 'answer')).toEqual(['turn/start', 'answer']);
		// The first is still not known: only evidence settles it.
		expect(r.ledger.get('i1')?.state).toBe('unconfirmed');
	});

	it('... the message in the next snapshot, carrying the intent id, accepts it', async () => {
		const r = await rig();
		const sending = r.control.send(prompt('i1'));
		await flush();
		r.app.drop();
		await sending;
		r.app.turns.push(turnJson('t2', 'inProgress', [userJson('u2', 'hello', 'gjetr:client-a:i1')]));
		await r.reconnect();
		await flush();
		expect(r.ledger.get('i1')).toMatchObject({ state: 'accepted', turnId: 't2' });
	});

	it('... not in the snapshot: still unconfirmed; it shows up later in an event, and is accepted then', async () => {
		const r = await rig();
		const sending = r.control.send(prompt('i1'));
		await flush();
		r.app.drop();
		await sending;
		await r.reconnect();
		expect(r.ledger.get('i1')?.state).toBe('unconfirmed');
		r.app.note('item/started', { turnId: 't1', item: userJson('u9', 'hello', 'gjetr:client-a:i1') });
		await flush();
		expect(r.ledger.get('i1')?.state).toBe('accepted');
	});

	it('answer sent, serverRequest/resolved comes: settled, and the card goes', async () => {
		const r = await rig();
		r.app.ask(approvalJson(0));
		await flush();
		const answering = r.control.send(answer('a1', 0));
		await flush();
		expect(r.app.bytes).toEqual([{ id: 0, result: { decision: 'accept' } }]);
		expect(r.ledger.get('a1')?.state).toBe('sent');
		r.app.note('serverRequest/resolved', { requestId: 0 });
		expect(await answering).toEqual({ status: 'settled' });
		await flush();
		expect(r.thread.facts().requests).toEqual([]);
	});

	it('answer sent, no evidence within 5 s, the link alive: unconfirmed, nothing sent again; the item\'s outcome settles it later', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		const r = await rigFake();
		r.app.ask(approvalJson(0));
		await flushFake();
		const answering = r.control.send(answer('a1', 0));
		await flushFake();
		vi.advanceTimersByTime(5_000);
		expect(await answering).toEqual({ status: 'unconfirmed', message: 'Sent. Waiting for Codex to confirm.' });
		await flushFake();
		expect(r.ledger.get('a1')?.state).toBe('unconfirmed');
		expect(r.app.bytes).toHaveLength(1);
		r.app.note('item/completed', { turnId: 't1', item: commandJson('c1', 'completed') });
		await flushFake();
		expect(r.ledger.get('a1')?.state).toBe('settled');
	});

	it('answer sent, the connection broke, the request is delivered again: still unconfirmed (not "not registered"), and the same key may be answered again', async () => {
		const r = await rig();
		r.app.ask(approvalJson(8));
		await flush();
		const answering = r.control.send(answer('a1', 8));
		await flush();
		r.app.drop();
		expect(await answering).toEqual({ status: 'unconfirmed', message: 'Sent. Waiting for Codex to confirm.' });
		r.app.replay = [approvalJson(8)];
		await r.reconnect();
		expect(r.thread.delivered(key(8))).toMatchObject({ replayed: true });
		expect(r.ledger.get('a1')?.state).toBe('unconfirmed');
		expect(r.control.answerState(key(8))).toBe('unconfirmed');
		// The same key may be answered again, on the new link, with the id as it came.
		const again = r.control.send(answer('a2', 8, 'deny'));
		await flush();
		expect(r.app.server.sent).toEqual([{ id: 8, result: { decision: 'decline' } }]);
		r.app.note('serverRequest/resolved', { requestId: 8 });
		expect(await again).toEqual({ status: 'settled' });
		await flush();
		expect(r.ledger.get('a1')?.state).toBe('settled');
	});

	it('answer sent, the connection broke, not delivered again: carried until evidence, then settled', async () => {
		const r = await rig();
		r.app.ask(approvalJson(8));
		await flush();
		const answering = r.control.send(answer('a1', 8));
		await flush();
		r.app.drop();
		await answering;
		await r.reconnect();
		expect(r.thread.request(key(8))).toMatchObject({ state: 'checking', epoch: null });
		const before = r.app.bytes.length;
		expect(await r.control.send(answer('a2', 8))).toMatchObject({ code: 'stale-epoch' });
		expect(r.app.bytes.length).toBe(before);
		r.app.note('item/completed', { turnId: 't1', item: commandJson('c1', 'completed') });
		await flush();
		expect(r.thread.request(key(8))).toBeNull();
		expect(r.ledger.get('a1')?.state).toBe('settled');
	});

	it('delivered again, then resolved: the card goes, and an answer after it sends nothing', async () => {
		const r = await rig();
		r.app.replay = [approvalJson(4)];
		r.app.afterResume = [];
		await r.reconnect();
		r.app.note('serverRequest/resolved', { requestId: 4 });
		await flush();
		expect(r.thread.facts().requests).toEqual([]);
		expect(await r.control.send(answer('a1', 4))).toMatchObject({ status: 'rejected', code: 'request-gone' });
		expect(r.app.bytes).toEqual([]);
	});

	it('an answer to an old generation\'s request: stale-generation, nothing sent', async () => {
		const r = await rig();
		r.app.ask(approvalJson(0));
		await flush();
		expect(await r.control.send(answer('a1', 0, 'allow', 0))).toMatchObject({ status: 'rejected', code: 'stale-generation' });
		expect(r.app.bytes).toEqual([]);
	});

	it('an answer to a request not delivered on the open epoch: stale-epoch, nothing sent', async () => {
		const r = await rig();
		r.app.ask(approvalJson(3));
		await flush();
		await r.reconnect();
		expect(await r.control.send(answer('a1', 3))).toMatchObject({ status: 'rejected', code: 'stale-epoch' });
		expect(r.app.bytes).toEqual([]);
	});

	it('two tabs of one window answer at once: the link answers a request once, the other is request-gone', async () => {
		const r = await rig();
		r.app.ask(approvalJson(0));
		await flush();
		const first = r.control.send(answer('a1', 0));
		const second = r.control.send(answer('a2', 0, 'deny'));
		await flush();
		expect(await second).toMatchObject({ status: 'rejected', code: 'request-gone' });
		expect(r.app.bytes).toEqual([{ id: 0, result: { decision: 'accept' } }]);
		r.app.note('serverRequest/resolved', { requestId: 0 });
		expect(await first).toEqual({ status: 'settled' });
	});

	it('another client answered first: resolved closes this client\'s card, and its answer after that sends nothing', async () => {
		const r = await rig();
		r.app.ask(approvalJson(0));
		await flush();
		r.app.note('serverRequest/resolved', { requestId: 0 });
		await flush();
		expect(r.thread.facts().requests).toEqual([]);
		expect(await r.control.send(answer('a1', 0))).toMatchObject({ status: 'rejected', code: 'request-gone' });
		expect(r.app.bytes).toEqual([]);
	});

	it('serverRequest/resolved for a key Gjetr does not hold settles nothing else', async () => {
		const r = await rig();
		r.app.ask(approvalJson(0));
		await flush();
		const answering = r.control.send(answer('a1', 0));
		await flush();
		r.app.note('serverRequest/resolved', { requestId: '0' });
		await flush();
		expect(r.ledger.get('a1')?.state).toBe('sent');
		r.app.note('serverRequest/resolved', { requestId: 0 });
		expect(await answering).toEqual({ status: 'settled' });
	});

	it('steer against a turn that ended: stale-turn, and no turn/start of its own', async () => {
		const r = await rig();
		r.app.server.answer.set('turn/steer', () => ({ error: { code: -32600, message: 'no active turn to steer' } }));
		const receipt = await r.control.send({ type: 'steer', intentId: 's1', turnId: 't1', text: 'more' });
		expect(receipt).toMatchObject({ status: 'rejected', code: 'stale-turn' });
		expect(r.app.bytes.map((m) => m.method)).toEqual(['turn/steer']);
		expect(r.app.bytes[0]).toMatchObject({ params: { expectedTurnId: 't1', clientUserMessageId: 'gjetr:client-a:s1' } });
	});
});

describe('what is sent only on an open link', () => {
	it('not connected: nothing sent', async () => {
		const r = await rig();
		r.app.drop();
		await flush();
		expect(await r.control.send(prompt('p1'))).toMatchObject({ code: 'not-connected' });
		expect(await r.control.send({ type: 'interrupt', intentId: 'x1', turnId: 't1' })).toMatchObject({ code: 'not-connected' });
		expect(r.ledger.all()).toEqual([]);
	});

	it('capabilities off: steer and stop are unsupported, nothing sent', async () => {
		const r = await rig(undefined, { capabilities: { steer: false, interrupt: false } });
		expect(await r.control.send({ type: 'steer', intentId: 's1', turnId: 't1', text: 'x' })).toMatchObject({ code: 'unsupported' });
		expect(await r.control.send({ type: 'interrupt', intentId: 'x1', turnId: 't1' })).toMatchObject({ code: 'unsupported' });
		expect(r.app.bytes).toEqual([]);
	});
});

describe('no byte for a request not delivered', () => {
	it('a request never delivered: request-gone, nothing sent', async () => {
		const r = await rig();
		expect(await r.control.send(answer('a1', 5))).toMatchObject({ code: 'request-gone' });
		expect(r.app.bytes).toEqual([]);
	});

	it('the id type is kept: an answer to "0" is not an answer to 0', async () => {
		const r = await rig();
		r.app.ask(approvalJson(0));
		await flush();
		expect(await r.control.send(answer('a1', '0'))).toMatchObject({ code: 'request-gone' });
		expect(r.app.bytes).toEqual([]);
	});

	it('B20: a request this view cannot answer gets nothing back, not even an error', async () => {
		const r = await rig();
		r.app.ask({ id: 3, method: 'item/fileChange/requestApproval', params: { threadId: T, turnId: 't1', itemId: 'f1', reason: null, grantRoot: null } });
		r.app.ask({ id: 4, method: 'item/tool/requestUserInput', params: { threadId: T, turnId: 't1', itemId: 'q1', questions: [] } });
		r.app.ask(approvalJson(5, ['accept'], { networkApprovalContext: { host: 'example.invalid' } }));
		await flush();
		for (const id of [3, 4, 5]) expect(await r.control.send(answer(`a${id}`, id))).toMatchObject({ code: 'unsupported' });
		expect(r.app.bytes).toEqual([]);
	});

	it('a decision Codex neither offers nor is known to take is unsupported, and sends nothing', async () => {
		const r = await rig((app) => {
			app.version = '0.180.0';
		});
		r.app.ask(approvalJson(0, ['accept']));
		await flush();
		expect(await r.control.send(answer('a1', 0, 'deny'))).toMatchObject({ code: 'unsupported' });
		expect(await r.control.send(answer('a2', 0, 'allow-session'))).toMatchObject({ code: 'unsupported' });
		expect(r.app.bytes).toEqual([]);
	});
});

describe('a queued row is never folded into a running turn (§21.5, B16)', () => {
	const idle = (app: App): void => {
		app.turns[1] = turnJson('t1', 'completed', [userJson('u1', 'run it')]);
		app.status = { type: 'idle' };
	};

	it('a turn the TUI started holds the row back right before its bytes, nothing sent', async () => {
		const r = await rig(idle);
		r.app.server.answer.set('turn/start', turnResult('t9'));
		r.app.note('turn/started', { turn: turnJson('t9', 'inProgress') });
		await flush();
		expect(r.thread.runningTurnId()).toBe('t9');
		expect(await r.control.send(prompt('q1', 'queued'), { held: true })).toMatchObject({ status: 'rejected', code: 'turn-running' });
		expect(r.app.bytes).toEqual([]);
	});

	it('the thread active before turn/started, as the recording shows: the row is held back, nothing sent', async () => {
		const r = await rig(idle);
		r.app.server.answer.set('turn/start', turnResult('t9'));
		// 0.174.0: thread/status/changed to active comes first, turn/started after it.
		r.app.note('thread/status/changed', { status: { type: 'active', activeFlags: [] } });
		await flush();
		expect(r.thread.runningTurnId()).toBeNull();
		expect(await r.control.send(prompt('q1', 'queued'), { held: true })).toMatchObject({ status: 'rejected', code: 'turn-running' });
		expect(r.app.bytes).toEqual([]);
	});

	it('the turn still without its outcome after the thread went idle: the row waits for turn/completed', async () => {
		const r = await rig(idle);
		r.app.server.answer.set('turn/start', turnResult('t9'));
		r.app.note('turn/started', { turn: turnJson('t8', 'inProgress') });
		// 0.174.0: thread/status/changed to idle comes before turn/completed.
		r.app.note('thread/status/changed', { status: { type: 'idle' } });
		await flush();
		expect(await r.control.send(prompt('q1', 'queued'), { held: true })).toMatchObject({ status: 'rejected', code: 'turn-running' });
		expect(r.app.bytes).toEqual([]);
		r.app.note('turn/completed', { turn: turnJson('t8', 'completed') });
		await flush();
		expect(await r.control.send(prompt('q2', 'queued'), { held: true })).toMatchObject({ status: 'accepted', turnId: 't9' });
	});

	it('a prompt the user sends is not held: it joins the running turn, as §21.5 says', async () => {
		const r = await rig(idle);
		r.app.server.answer.set('turn/start', turnResult('t9'));
		r.app.note('turn/started', { turn: turnJson('t9', 'inProgress') });
		await flush();
		expect(await r.control.send(prompt('p1', 'now'))).toEqual({ status: 'accepted', turnId: 't9', merged: true });
		expect(r.app.bytes).toHaveLength(1);
	});
});

describe('stop', () => {
	it('works while a prompt is unconfirmed, and a second stop is harmless', async () => {
		const r = await rig();
		const sending = r.control.send(prompt('i1'));
		await flush();
		r.app.drop();
		await sending;
		await r.reconnect();
		r.app.server.answer.set('turn/interrupt', () => ({ result: {} }));
		expect(await r.control.send({ type: 'interrupt', intentId: 'x1', turnId: 't1' })).toEqual({ status: 'accepted', turnId: 't1' });
		r.app.server.answer.set('turn/interrupt', () => ({ error: { code: -32600, message: 'no active turn to interrupt' } }));
		expect(await r.control.send({ type: 'interrupt', intentId: 'x2', turnId: 't1' })).toMatchObject({ code: 'stale-turn' });
		expect(r.app.server.sent.map((m) => m.method)).toEqual(['turn/interrupt', 'turn/interrupt']);
		expect(r.app.server.sent[0]).toMatchObject({ params: { threadId: T, turnId: 't1' } });
	});
});

describe('decisions (§10.2, §21.5)', () => {
	const request = (decisions: string[] | null, network = false): CommandApprovalRequest => ({
		type: 'commandApproval',
		id: 0,
		threadId: T,
		turnId: 't1',
		itemId: 'c1',
		approvalId: null,
		command: 'ls',
		cwd: null,
		reason: null,
		network,
		availableDecisions: decisions,
	});

	it('allow is accept; deny is decline when announced or on a tested version; allow-session only when announced', () => {
		const measured = request(['accept', 'acceptWithExecpolicyAmendment', 'cancel']);
		expect(commandDecision({ type: 'allow' }, measured, '0.174.0')).toBe('accept');
		expect(commandDecision({ type: 'deny' }, measured, '0.174.0')).toBe('decline');
		expect(commandDecision({ type: 'deny' }, measured, '0.172.0')).toBe('decline');
		expect(commandDecision({ type: 'deny' }, measured, '0.175.0')).toBeNull();
		expect(commandDecision({ type: 'deny' }, request(['accept', 'decline']), '0.175.0')).toBe('decline');
		expect(commandDecision({ type: 'allow-session' }, measured, '0.174.0')).toBeNull();
		expect(commandDecision({ type: 'allow-session' }, request(['acceptForSession']), null)).toBe('acceptForSession');
		expect(commandDecision({ type: 'allow-project' }, measured, '0.174.0')).toBeNull();
		expect(commandDecision({ type: 'allow' }, request(['accept'], true), '0.174.0')).toBeNull();
		expect(offeredAnswers(measured, '0.174.0')).toEqual(['allow', 'deny']);
		expect(offeredAnswers({ type: 'other', id: 1, method: 'x', threadId: T, turnId: null, itemId: null }, '0.174.0')).toEqual([]);
	});

	it('the answer goes back with the id exactly as delivered: a string stays a string', async () => {
		const r = await rig();
		r.app.ask(approvalJson('req-7', ['accept', 'acceptForSession']));
		await flush();
		void r.control.send(answer('a1', 'req-7', 'allow-session'));
		await flush();
		expect(r.app.bytes).toEqual([{ id: 'req-7', result: { decision: 'acceptForSession' } }]);
	});
});

// ---------------------------------------------------------------------------
// With fake timers: the same rig, flushed without real timeouts.

async function flushFake(): Promise<void> {
	for (let i = 0; i < 50; i++) await Promise.resolve();
}

async function rigFake(): Promise<Rig> {
	const app = new App();
	app.turns.push(turnJson('t1', 'inProgress', [userJson('u1', 'run it'), commandJson('c1', 'inProgress')]));
	const thread = threadConversations<CodexLink>({ connect: ({ epoch }, sink) => app.connect(epoch, sink), reconnectDelay: () => 60_000 }).open(
		{
			via: 'thread',
			key: threadKey(B, T),
			vocabulary: CODEX_VOCABULARY,
			session: { agent: 'codex', endpointId: 'local', scope: 'vault', bindingId: B, sessionId: T, generation: 1 },
		},
		() => {},
	);
	const ledger = new IntentLedger();
	const control = new CodexControl({
		clientId: A.clientId,
		bindingId: B,
		thread,
		ledger,
		capabilities: { steer: true, interrupt: true },
	});
	await flushFake();
	expect(thread.link()).not.toBeNull();
	return {
		app,
		ledger,
		thread,
		control,
		reconnect: () => Promise.reject(new Error('not with fake timers')),
	};
}
