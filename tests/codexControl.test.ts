/**
 * Codex control (spec 0.12.0, §10.2–§10.4, phase B-4, as §21.2–§21.5 sharpen
 * them). Every row of §10.3, amended by §21.2, is a test here, and so are
 * the two rules under all of them: no byte without a permit, and no byte for
 * a request not delivered on the open epoch.
 *
 * The pieces are the real ones: `CodexLink` over an in-memory channel to a
 * scripted App Server (every byte the link writes is counted on the server),
 * `ThreadConversation` over those links, the lease protocol over an
 * in-memory versioned document, and the intent ledger.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { IntentLedger, type AgentIntent } from '../src/agentSession/intent';
import type { InputLease } from '../src/agentSession/inputLease';
import { takeOver } from '../src/agentSession/inputLease';
import { leasePort } from '../src/agentSession/leaseProtocol';
import { requestKeyId, type RequestKey } from '../src/agentSession/ref';
import { CODEX_VOCABULARY } from '../src/agents/codex/vocabulary';
import { CodexControl, commandDecision, offeredAnswers } from '../src/codex/control';
import { CodexLink } from '../src/codex/link';
import { threadConversations, threadKey, type ThreadConversation } from '../src/codex/threadConversation';
import type { CommandApprovalRequest } from '../src/codex/wire';
import { memoryChannelPair, type ChannelServer } from './fixtures/codexServer';
import { MemoryDoc } from './fixtures/versionedDoc';

const B = 'binding-1';
const T = 'thread-1';
const A = { clientId: 'client-a', session: 'proc-a' };
const OTHER = { clientId: 'client-b', session: 'proc-b' };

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
	doc: MemoryDoc;
	ledger: IntentLedger;
	thread: ThreadConversation<CodexLink>;
	control: CodexControl;
	/** The lease port control writes through; absent in the fake-timer rig. */
	port?: ReturnType<typeof leasePort>;
	lease(): InputLease | null;
	/** Breaks the link, opens the next epoch and waits for its snapshot. */
	reconnect(): Promise<void>;
}

const holderLease = (holder = A.clientId, generation = 1): InputLease => ({ owner: 'native', holder, term: 1, generation, pending: null });

async function rig(
	setup: (app: App, doc: MemoryDoc) => void = () => {},
	options: { capabilities?: { steer: boolean; interrupt: boolean }; client?: typeof A } = {},
): Promise<Rig> {
	const app = new App();
	app.turns.push(turnJson('t1', 'inProgress', [userJson('u1', 'run it'), commandJson('c1', 'inProgress')]));
	app.status = { type: 'active', activeFlags: [] };
	const doc = new MemoryDoc();
	doc.put(holderLease(), B);
	setup(app, doc);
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
	const port = leasePort(doc, B, client, () => 1000);
	const control = new CodexControl({
		clientId: client.clientId,
		bindingId: B,
		thread,
		lease: port,
		ledger,
		capabilities: options.capabilities ?? { steer: true, interrupt: true },
		answerConfirmMs: 5_000,
	});
	await flush();
	expect(thread.link()).not.toBeNull();
	return {
		app,
		doc,
		ledger,
		thread,
		control,
		port,
		lease: () => doc.lease(B),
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
	it('turn/start with clientUserMessageId gjetr:<client>:<intent>, accepted with its turn, pending settled', async () => {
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
		expect(r.lease()?.pending).toBeNull();
		expect(r.ledger.get('i1')).toMatchObject({ state: 'accepted', turnId: 't2', generation: 1, epoch: 1 });
	});

	it('merged into the running turn (§21.5): reported as merged, and nothing is sent again', async () => {
		const r = await rig();
		r.app.server.answer.set('turn/start', turnResult('t1'));
		expect(await r.control.send(prompt('i1'))).toEqual({ status: 'accepted', turnId: 't1', merged: true });
		expect(r.app.bytes).toHaveLength(1);
		expect(r.lease()?.pending).toBeNull();
	});

	it('refused as overloaded (-32001): rejected, agent-refused, pending settled', async () => {
		const r = await rig();
		r.app.server.answer.set('turn/start', () => ({ error: { code: -32001, message: 'Server overloaded; retry later' } }));
		expect(await r.control.send(prompt('i1'))).toMatchObject({ status: 'rejected', code: 'agent-refused' });
		expect(r.lease()?.pending).toBeNull();
	});
});

describe('§10.3 as §21.2 amends it', () => {
	it('turn/start sent, the connection broke before the answer: unconfirmed, and E4 holds every send', async () => {
		const r = await rig();
		const sending = r.control.send(prompt('i1'));
		await flush();
		r.app.drop();
		expect(await sending).toMatchObject({ status: 'unconfirmed', message: 'Not confirmed as sent. Check the conversation before sending again.' });
		expect(r.lease()?.pending).toMatchObject({ intentId: 'i1', state: 'unconfirmed' });
		await r.reconnect();
		const before = r.app.bytes.length;
		expect(await r.control.send(prompt('i2'))).toMatchObject({ status: 'rejected', code: 'send-pending' });
		r.app.ask(approvalJson(0));
		await flush();
		expect(await r.control.send(answer('a1', 0))).toMatchObject({ status: 'rejected', code: 'send-pending' });
		expect(r.app.bytes.length).toBe(before);
	});

	it('... the message in the next snapshot, carrying the intent id, accepts it and lifts the block', async () => {
		const r = await rig();
		const sending = r.control.send(prompt('i1'));
		await flush();
		r.app.drop();
		await sending;
		r.app.turns.push(turnJson('t2', 'inProgress', [userJson('u2', 'hello', 'gjetr:client-a:i1')]));
		await r.reconnect();
		await flush();
		expect(r.ledger.get('i1')).toMatchObject({ state: 'accepted', turnId: 't2' });
		expect(r.lease()?.pending).toBeNull();
	});

	it('... not in the snapshot: still unconfirmed; it shows up later in an event, and is accepted then', async () => {
		const r = await rig();
		const sending = r.control.send(prompt('i1'));
		await flush();
		r.app.drop();
		await sending;
		await r.reconnect();
		expect(r.ledger.get('i1')?.state).toBe('unconfirmed');
		expect(r.lease()?.pending).toMatchObject({ intentId: 'i1', state: 'unconfirmed' });
		r.app.note('item/started', { turnId: 't1', item: userJson('u9', 'hello', 'gjetr:client-a:i1') });
		await flush();
		expect(r.ledger.get('i1')?.state).toBe('accepted');
		expect(r.lease()?.pending).toBeNull();
	});

	it('no client id comes back: only the user decides; "Send anyway" sends again, knowingly', async () => {
		const r = await rig();
		const sending = r.control.send(prompt('i1'));
		await flush();
		r.app.drop();
		await sending;
		await r.reconnect();
		r.app.server.answer.set('turn/start', turnResult('t2'));
		const before = r.app.bytes.length;
		expect(await r.control.send(prompt('i2', 'hello'))).toMatchObject({ code: 'send-pending' });
		expect(r.app.bytes.length).toBe(before);
		expect(await r.control.send(prompt('i2', 'hello'), { sendAnyway: 'i1' })).toMatchObject({ status: 'accepted', turnId: 't2' });
		expect(r.app.bytes.length).toBe(before + 1);
		expect(r.lease()?.pending).toBeNull();
		// The first may still arrive: it is evidence then, and accepted.
		expect(r.ledger.get('i1')?.state).toBe('unconfirmed');
	});

	it('answer sent, serverRequest/resolved comes: settled, and the card goes', async () => {
		const r = await rig();
		r.app.ask(approvalJson(0));
		await flush();
		const answering = r.control.send(answer('a1', 0));
		await flush();
		expect(r.app.bytes).toEqual([{ id: 0, result: { decision: 'accept' } }]);
		expect(r.lease()?.pending).toMatchObject({ intentId: 'a1', type: 'answer', state: 'sent' });
		r.app.note('serverRequest/resolved', { requestId: 0 });
		expect(await answering).toEqual({ status: 'settled' });
		await flush();
		expect(r.thread.facts().requests).toEqual([]);
		expect(r.lease()?.pending).toBeNull();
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
		expect(r.lease()?.pending).toMatchObject({ intentId: 'a1', state: 'unconfirmed' });
		expect(r.app.bytes).toHaveLength(1);
		r.app.note('item/completed', { turnId: 't1', item: commandJson('c1', 'completed') });
		await flushFake();
		expect(r.ledger.get('a1')?.state).toBe('settled');
		expect(r.lease()?.pending).toBeNull();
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
		// Other keys and prompts stay blocked.
		r.app.ask(approvalJson(9, undefined, { itemId: 'c2' }));
		await flush();
		const before = r.app.bytes.length;
		expect(await r.control.send(answer('b1', 9))).toMatchObject({ code: 'send-pending' });
		expect(await r.control.send(prompt('p1'))).toMatchObject({ code: 'send-pending' });
		expect(r.app.bytes.length).toBe(before);
		// The same key goes past E4, on the new link, with the id as it came.
		const again = r.control.send(answer('a2', 8, 'deny'));
		await flush();
		expect(r.app.server.sent).toEqual([{ id: 8, result: { decision: 'decline' } }]);
		r.app.note('serverRequest/resolved', { requestId: 8 });
		expect(await again).toEqual({ status: 'settled' });
		await flush();
		expect(r.ledger.get('a1')?.state).toBe('settled');
		expect(r.lease()?.pending).toBeNull();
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
		expect(r.lease()?.pending).toBeNull();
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
		expect(r.lease()?.pending).toBeNull();
	});

	it('an answer to an old generation\'s request: stale-generation, nothing asked or sent', async () => {
		const r = await rig();
		r.app.ask(approvalJson(0));
		await flush();
		const sets = r.doc.sets;
		expect(await r.control.send(answer('a1', 0, 'allow', 0))).toMatchObject({ status: 'rejected', code: 'stale-generation' });
		expect(r.app.bytes).toEqual([]);
		expect(r.doc.sets).toBe(sets);
	});

	it('an answer to a request not delivered on the open epoch: stale-epoch, nothing sent', async () => {
		const r = await rig();
		r.app.ask(approvalJson(3));
		await flush();
		await r.reconnect();
		expect(await r.control.send(answer('a1', 3))).toMatchObject({ status: 'rejected', code: 'stale-epoch' });
		expect(r.app.bytes).toEqual([]);
		expect(r.lease()?.pending).toBeNull();
	});

	it('two tabs of one client answer at once: one answer goes out, the other sends nothing', async () => {
		const r = await rig();
		r.app.ask(approvalJson(0));
		await flush();
		const first = r.control.send(answer('a1', 0));
		const second = r.control.send(answer('a2', 0, 'deny'));
		await flush();
		expect(await second).toMatchObject({ status: 'rejected', code: 'send-pending' });
		expect(r.app.bytes).toEqual([{ id: 0, result: { decision: 'accept' } }]);
		r.app.note('serverRequest/resolved', { requestId: 0 });
		expect(await first).toEqual({ status: 'settled' });
	});

	it('two clients answer at once: only the holder\'s permit is written; the other gets not-owner and sends nothing', async () => {
		const holder = await rig();
		holder.app.ask(approvalJson(0));
		await flush();
		// Client B believes it holds input (a stale copy); the core says A does.
		const other = await rig((app, doc) => {
			doc.put(holderLease(A.clientId), B);
			void app;
		}, { client: OTHER });
		other.app.ask(approvalJson(0));
		await flush();
		expect(await other.control.send(answer('b1', 0))).toMatchObject({ status: 'rejected', code: 'not-owner' });
		expect(other.app.bytes).toEqual([]);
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
		expect(r.lease()?.pending).toMatchObject({ intentId: 'a1' });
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
		expect(r.lease()?.pending).toBeNull();
	});
});

describe('no byte without a permit', () => {
	it.each([
		['the terminal owns input', (doc: MemoryDoc) => doc.put(takeOver(doc.lease(B), { surface: 'terminal', clientId: A.clientId, generation: 1 }), B), 'not-owner'],
		['another client holds it', (doc: MemoryDoc) => doc.put(holderLease(OTHER.clientId), B), 'not-owner'],
		['the owner is unknown', (doc: MemoryDoc) => doc.put(null, B), 'owner-unknown'],
		['the lease is at another generation', (doc: MemoryDoc) => doc.put(holderLease(A.clientId, 2), B), 'stale-generation'],
	] as const)('%s: prompt, steer, answer and stop send nothing', async (_name, arrange, code) => {
		const r = await rig((_app, doc) => arrange(doc));
		r.app.ask(approvalJson(0));
		await flush();
		const intents: AgentIntent[] = [
			prompt('p1'),
			{ type: 'steer', intentId: 's1', turnId: 't1', text: 'x' },
			answer('a1', 0),
			{ type: 'interrupt', intentId: 'x1', turnId: 't1' },
		];
		for (const intent of intents) expect(await r.control.send(intent)).toMatchObject({ status: 'rejected', code });
		expect(r.app.bytes).toEqual([]);
	});

	it('the core unreachable: nothing is sent', async () => {
		const r = await rig();
		r.doc.failGet = true;
		expect(await r.control.send(prompt('p1'))).toMatchObject({ code: 'owner-unknown' });
		expect(await r.control.send({ type: 'interrupt', intentId: 'x1', turnId: 't1' })).toMatchObject({ code: 'owner-unknown' });
		expect(r.app.bytes).toEqual([]);
	});

	it('a lost doc.set reply gives no permit unless the lease shows ours (§21.2)', async () => {
		const r = await rig();
		r.doc.lose = 'dropped';
		expect(await r.control.send(prompt('p1'))).toMatchObject({ status: 'rejected', code: 'owner-unknown' });
		expect(r.app.bytes).toEqual([]);
		r.doc.lose = 'landed';
		r.app.server.answer.set('turn/start', turnResult('t2'));
		expect(await r.control.send(prompt('p2'))).toMatchObject({ status: 'accepted' });
		expect(r.app.bytes).toHaveLength(1);
	});

	it('not connected: nothing is asked of the core, nothing sent', async () => {
		const r = await rig();
		r.app.drop();
		await flush();
		const sets = r.doc.sets;
		expect(await r.control.send(prompt('p1'))).toMatchObject({ code: 'not-connected' });
		expect(r.doc.sets).toBe(sets);
	});

	it('capabilities off: steer and stop are unsupported, nothing asked or sent', async () => {
		const r = await rig(undefined, { capabilities: { steer: false, interrupt: false } });
		const sets = r.doc.sets;
		expect(await r.control.send({ type: 'steer', intentId: 's1', turnId: 't1', text: 'x' })).toMatchObject({ code: 'unsupported' });
		expect(await r.control.send({ type: 'interrupt', intentId: 'x1', turnId: 't1' })).toMatchObject({ code: 'unsupported' });
		expect(r.doc.sets).toBe(sets);
		expect(r.app.bytes).toEqual([]);
	});
});

describe('no byte for a request not delivered', () => {
	it('a request never delivered: request-gone, nothing asked or sent', async () => {
		const r = await rig();
		const sets = r.doc.sets;
		expect(await r.control.send(answer('a1', 5))).toMatchObject({ code: 'request-gone' });
		expect(r.doc.sets).toBe(sets);
		expect(r.app.bytes).toEqual([]);
	});

	it('the id type is kept: an answer to "0" is not an answer to 0', async () => {
		const r = await rig();
		r.app.ask(approvalJson(0));
		await flush();
		expect(await r.control.send(answer('a1', '0'))).toMatchObject({ code: 'request-gone' });
		expect(r.app.bytes).toEqual([]);
	});

	it('the epoch changes while E2 waits on the core: the permit is settled, nothing sent (§21.3)', async () => {
		const r = await rig();
		r.app.ask(approvalJson(0));
		await flush();
		let release = (): void => {};
		r.doc.holdSet = () => new Promise<void>((resolve) => (release = resolve));
		const answering = r.control.send(answer('a1', 0));
		await flush();
		// While the core has not answered: the link breaks, the next epoch replays the request.
		r.app.replay = [approvalJson(0)];
		await r.reconnect();
		expect(r.thread.delivered(key(0))?.epoch).toBe(2);
		release();
		expect(await answering).toMatchObject({ status: 'rejected', code: 'stale-epoch' });
		expect(r.app.bytes).toEqual([]);
		expect(r.lease()?.pending).toBeNull();
	});

	it('resolved while E2 waits on the core: the tombstone is seen right before sending, nothing sent (§21.3)', async () => {
		const r = await rig();
		r.app.ask(approvalJson(0));
		await flush();
		let release = (): void => {};
		r.doc.holdSet = () => new Promise<void>((resolve) => (release = resolve));
		const answering = r.control.send(answer('a1', 0));
		await flush();
		r.app.note('serverRequest/resolved', { requestId: 0 });
		await flush();
		release();
		expect(await answering).toMatchObject({ status: 'rejected', code: 'request-gone' });
		expect(r.app.bytes).toEqual([]);
		expect(r.lease()?.pending).toBeNull();
	});

	it('B20: a request this view cannot answer gets nothing back, not even an error', async () => {
		const r = await rig();
		r.app.ask({ id: 3, method: 'item/fileChange/requestApproval', params: { threadId: T, turnId: 't1', itemId: 'f1', reason: null, grantRoot: null } });
		r.app.ask({ id: 4, method: 'item/tool/requestUserInput', params: { threadId: T, turnId: 't1', itemId: 'q1', questions: [] } });
		r.app.ask(approvalJson(5, ['accept'], { networkApprovalContext: { host: 'example.invalid' } }));
		await flush();
		const sets = r.doc.sets;
		for (const id of [3, 4, 5]) expect(await r.control.send(answer(`a${id}`, id))).toMatchObject({ code: 'unsupported' });
		expect(r.doc.sets).toBe(sets);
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

	it('the last check comes after E2: a turn the TUI started while the permit was written holds the row back, nothing sent', async () => {
		const r = await rig(idle);
		r.app.server.answer.set('turn/start', turnResult('t9'));
		let release = (): void => {};
		r.doc.holdSet = () => new Promise<void>((resolve) => (release = resolve));
		const sending = r.control.send(prompt('q1', 'queued'), { held: true });
		await flush();
		r.app.note('turn/started', { turn: turnJson('t9', 'inProgress') });
		await flush();
		expect(r.thread.runningTurnId()).toBe('t9');
		release();
		expect(await sending).toMatchObject({ status: 'rejected', code: 'turn-running' });
		expect(r.app.bytes).toEqual([]);
		expect(r.lease()?.pending).toBeNull();
	});

	it('the thread active before turn/started, as the recording shows: the row is held back, nothing sent', async () => {
		const r = await rig(idle);
		r.app.server.answer.set('turn/start', turnResult('t9'));
		let release = (): void => {};
		r.doc.holdSet = () => new Promise<void>((resolve) => (release = resolve));
		const sending = r.control.send(prompt('q1', 'queued'), { held: true });
		await flush();
		// 0.174.0: thread/status/changed to active comes first, turn/started after it.
		r.app.note('thread/status/changed', { status: { type: 'active', activeFlags: [] } });
		await flush();
		expect(r.thread.runningTurnId()).toBeNull();
		release();
		expect(await sending).toMatchObject({ status: 'rejected', code: 'turn-running' });
		expect(r.app.bytes).toEqual([]);
		expect(r.lease()?.pending).toBeNull();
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
		let release = (): void => {};
		r.doc.holdSet = () => new Promise<void>((resolve) => (release = resolve));
		const sending = r.control.send(prompt('p1', 'now'));
		await flush();
		r.app.note('turn/started', { turn: turnJson('t9', 'inProgress') });
		await flush();
		release();
		expect(await sending).toEqual({ status: 'accepted', turnId: 't9', merged: true });
		expect(r.app.bytes).toHaveLength(1);
	});
});

describe('a permit that goes nowhere never lifts the block before it (§21.2)', () => {
	const unconfirmedPrompt = async (r: Rig): Promise<void> => {
		const sending = r.control.send(prompt('i1'));
		await flush();
		r.app.drop();
		expect(await sending).toMatchObject({ status: 'unconfirmed' });
		await r.reconnect();
	};

	it('a re-answer to the same request, its epoch changed while E2 waited: the earlier answer blocks again', async () => {
		const r = await rig();
		r.app.ask(approvalJson(8));
		await flush();
		const first = r.control.send(answer('a1', 8));
		await flush();
		r.app.drop();
		expect(await first).toMatchObject({ status: 'unconfirmed' });
		r.app.replay = [approvalJson(8)];
		await r.reconnect();
		let release = (): void => {};
		r.doc.holdSet = () => new Promise<void>((resolve) => (release = resolve));
		const again = r.control.send(answer('a2', 8, 'deny'));
		await flush();
		await r.reconnect();
		release();
		expect(await again).toMatchObject({ status: 'rejected', code: 'stale-epoch' });
		await flush();
		expect(r.lease()?.pending).toMatchObject({ intentId: 'a1', type: 'answer', state: 'unconfirmed' });
		const before = r.app.bytes.length;
		expect(await r.control.send(prompt('p1'))).toMatchObject({ code: 'send-pending' });
		expect(r.app.bytes.length).toBe(before);
	});

	it('"Send anyway" whose link went before the bytes: the unconfirmed prompt blocks again', async () => {
		const r = await rig();
		await unconfirmedPrompt(r);
		let release = (): void => {};
		r.doc.holdSet = () => new Promise<void>((resolve) => (release = resolve));
		const anyway = r.control.send(prompt('i2'), { sendAnyway: 'i1' });
		await flush();
		r.app.drop();
		await flush();
		release();
		expect(await anyway).toMatchObject({ status: 'rejected', code: 'not-connected' });
		expect(r.lease()?.pending).toMatchObject({ intentId: 'i1', state: 'unconfirmed' });
	});

	it('"Send anyway" refused after the first one showed up meanwhile: nothing settled comes back to block', async () => {
		const r = await rig();
		await unconfirmedPrompt(r);
		r.app.server.answer.set('turn/start', () => {
			r.app.note('item/started', { turnId: 't1', item: userJson('u9', 'hello', 'gjetr:client-a:i1') });
			return { error: { code: -32001, message: 'Server overloaded; retry later' } };
		});
		expect(await r.control.send(prompt('i2'), { sendAnyway: 'i1' })).toMatchObject({ code: 'agent-refused' });
		await flush();
		expect(r.ledger.get('i1')?.state).toBe('accepted');
		expect(r.lease()?.pending).toBeNull();
	});

	it('"Send anyway" refused, the first one showing up while the withdrawal waits on the core: it does not come back to block', async () => {
		const r = await rig();
		await unconfirmedPrompt(r);
		let release = (): void => {};
		r.app.server.answer.set('turn/start', () => {
			// The withdrawal's write is the next one: the core is slow to take it.
			r.doc.holdSet = () => new Promise<void>((resolve) => (release = resolve));
			return { error: { code: -32001, message: 'Server overloaded; retry later' } };
		});
		const anyway = r.control.send(prompt('i2'), { sendAnyway: 'i1' });
		await flush();
		expect(r.lease()?.pending?.intentId).toBe('i2');
		r.app.note('item/started', { turnId: 't1', item: userJson('u9', 'hello', 'gjetr:client-a:i1') });
		await flush();
		release();
		expect(await anyway).toMatchObject({ code: 'agent-refused' });
		await flush();
		expect(r.ledger.get('i1')?.state).toBe('accepted');
		expect(r.lease()?.pending).toBeNull();
	});

	it('"Send anyway" that Codex refused: the unconfirmed prompt blocks again', async () => {
		const r = await rig();
		await unconfirmedPrompt(r);
		r.app.server.answer.set('turn/start', () => ({ error: { code: -32001, message: 'Server overloaded; retry later' } }));
		expect(await r.control.send(prompt('i2'), { sendAnyway: 'i1' })).toMatchObject({ status: 'rejected', code: 'agent-refused' });
		expect(r.lease()?.pending).toMatchObject({ intentId: 'i1', state: 'unconfirmed' });
	});
});

describe('a lease write the core could not take is owed, not lost', () => {
	const idle = (app: App): void => {
		app.turns[1] = turnJson('t1', 'completed', [userJson('u1', 'run it')]);
	};

	it('a lost doc.set reply, and the re-read fails too: nothing is sent, and the permit is withdrawn once the core answers', async () => {
		const r = await rig(idle);
		r.doc.lose = 'landed';
		r.doc.beforeSet = () => {
			r.doc.failGet = true;
		};
		expect(await r.control.send(prompt('p1'))).toMatchObject({ status: 'rejected', code: 'owner-unknown' });
		expect(r.app.bytes).toEqual([]);
		r.doc.failGet = false;
		// The permit landed, for a prompt nothing was sent for.
		expect(r.lease()?.pending).toMatchObject({ intentId: 'p1', by: A.clientId, session: A.session, state: 'sent' });
		// The next fresh copy (a doc event) pays it.
		r.port?.observe(r.doc.value);
		await flush();
		expect(r.lease()?.pending).toBeNull();
		r.app.server.answer.set('turn/start', turnResult('t2'));
		expect(await r.control.send(prompt('p2'))).toMatchObject({ status: 'accepted' });
		expect(r.app.bytes).toHaveLength(1);
	});

	it('... and with no doc event, the next permit pays it first', async () => {
		const r = await rig(idle);
		r.doc.lose = 'landed';
		r.doc.beforeSet = () => {
			r.doc.failGet = true;
		};
		await r.control.send(prompt('p1'));
		r.doc.failGet = false;
		r.app.server.answer.set('turn/start', turnResult('t2'));
		expect(await r.control.send(prompt('p2'))).toMatchObject({ status: 'accepted' });
		expect(r.lease()?.pending).toBeNull();
	});

	it('a settle the core could not take is written once it answers', async () => {
		const r = await rig(idle);
		r.app.server.answer.set('turn/start', () => {
			r.doc.failGet = true;
			return turnResult('t2')();
		});
		expect(await r.control.send(prompt('p1'))).toMatchObject({ status: 'accepted' });
		r.doc.failGet = false;
		expect(r.lease()?.pending).toMatchObject({ intentId: 'p1', state: 'sent' });
		r.port?.observe(r.doc.value);
		await flush();
		expect(r.lease()?.pending).toBeNull();
	});
});

describe('an answer from before Obsidian closed (§9.3, §21.2)', () => {
	/** The lease as an earlier Obsidian process of this client left it: an answer to request 8 on t1/c1, its outcome never heard. */
	const leftBehind = (state: 'sent' | 'unconfirmed' = 'sent'): InputLease => ({
		...holderLease(),
		pending: { intentId: 'a0', type: 'answer', by: A.clientId, session: 'proc-before', generation: 1, at: 0, state, request: requestKeyId(key(8)), turn: 't1', item: 'c1' },
	});

	it('the permit stores the request\'s turn and item', async () => {
		const r = await rig();
		r.app.ask(approvalJson(0));
		await flush();
		void r.control.send(answer('a1', 0));
		await flush();
		expect(r.lease()?.pending).toMatchObject({ intentId: 'a1', type: 'answer', turn: 't1', item: 'c1' });
	});

	it('its item ended while Obsidian was closed: the snapshot settles it, though this client never held the request', async () => {
		const r = await rig((app, doc) => {
			app.turns[1] = turnJson('t1', 'completed', [userJson('u1', 'run it'), commandJson('c1', 'completed')]);
			app.status = { type: 'idle' };
			doc.put(leftBehind(), B);
		});
		await flush();
		expect(r.lease()?.pending).toBeNull();
	});

	it('its item still runs: the block stays (absence is not evidence), and it goes when the item ends live', async () => {
		const r = await rig((_app, doc) => {
			doc.put(leftBehind('unconfirmed'), B);
		});
		await flush();
		expect(r.lease()?.pending).toMatchObject({ intentId: 'a0' });
		r.port?.observe(r.doc.value);
		r.app.note('item/completed', { turnId: 't1', item: commandJson('c1', 'completed') });
		await flush();
		expect(r.lease()?.pending).toBeNull();
	});
});

describe('stop (E5)', () => {
	it('works while a prompt is unconfirmed, writes nothing, and a second stop is harmless', async () => {
		const r = await rig();
		const sending = r.control.send(prompt('i1'));
		await flush();
		r.app.drop();
		await sending;
		await r.reconnect();
		const sets = r.doc.sets;
		r.app.server.answer.set('turn/interrupt', () => ({ result: {} }));
		expect(await r.control.send({ type: 'interrupt', intentId: 'x1', turnId: 't1' })).toEqual({ status: 'accepted', turnId: 't1' });
		expect(r.doc.sets).toBe(sets);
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
	const doc = new MemoryDoc();
	doc.put(holderLease(), B);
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
		lease: leasePort(doc, B, A, () => 1000),
		ledger,
		capabilities: { steer: true, interrupt: true },
	});
	await flushFake();
	expect(thread.link()).not.toBeNull();
	return {
		app,
		doc,
		ledger,
		thread,
		control,
		lease: () => doc.lease(B),
		reconnect: () => Promise.reject(new Error('not with fake timers')),
	};
}
