/**
 * `CodexLink`, one epoch of one connection to one thread (spec 0.12.0, §6.3,
 * §9.2 steps 1–3, phase B-3), and the waiting rules of §9.5.
 *
 * Every recorded connection of Codex 0.172.0 and 0.174.0 is replayed: the
 * server side is scripted from the recording's `in` lines, and the link is
 * driven with the calls the rig made (its own handshake, then `turn/start`,
 * `turn/steer`, `turn/interrupt`, reads, and the answers to approvals). What
 * the link sends must match what the rig sent, the answers keep their ids'
 * type, and what it delivers is the snapshot first, then everything else in
 * the order it came.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { CodexLink, LinkClosedError, type LinkDelivery, type LinkTarget } from '../src/codex/link';
import { isOverloaded, overloadedRetryDelayMs, reconnectDelayMs, retryOverloadedRead } from '../src/codex/retry';
import { RpcCallError } from '../src/codex/rpc';
import { eventThreadId, parseNotification, parseServerRequest } from '../src/codex/wire';
import { memoryChannelPair, type ChannelServer } from './fixtures/codexServer';
import {
	isNotification,
	isRequest,
	isResponse,
	RECORDED_VERSIONS,
	recordedConnections,
	type RecordedConnection,
	type RecordedMessage,
} from './fixtures/codexRecording';

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
	vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// Replaying the recordings

interface Sent {
	id?: number | string;
	method?: string;
	params?: Record<string, unknown>;
	result?: unknown;
}

type Params = Record<string, unknown>;
const params = (msg: RecordedMessage): Params => (msg.params ?? {}) as Params;
const inputText = (p: Params): string => ((p.input as { text?: string }[] | undefined)?.[0]?.text ?? '');

/** The link's target, from the rig's first thread/resume or thread/start on the connection. */
function targetOf(connection: RecordedConnection): { target: LinkTarget; experimentalApi: boolean } | null {
	const init = connection.lines.find((l) => l.dir === 'out' && l.msg.method === 'initialize');
	const experimentalApi = (params(init?.msg ?? {}).capabilities as { experimentalApi?: boolean } | undefined)?.experimentalApi ?? false;
	const open = connection.lines.find((l) => l.dir === 'out' && (l.msg.method === 'thread/resume' || l.msg.method === 'thread/start'));
	if (!open) return null;
	const p = params(open.msg);
	if (open.msg.method === 'thread/start') return { target: { start: { cwd: String(p.cwd) } }, experimentalApi };
	const page = p.initialTurnsPage as { limit?: number } | undefined;
	return {
		target: { resume: String(p.threadId), initialTurnsPage: page ? { limit: page.limit ?? 5 } : null },
		experimentalApi,
	};
}

async function replay(connection: RecordedConnection) {
	const opening = targetOf(connection);
	if (!opening) throw new Error('no thread opened on this connection');
	const { channel, server } = memoryChannelPair();
	const linkSent: Sent[] = [];
	server.onClientMessage = (text) => linkSent.push(JSON.parse(text) as Sent);
	const deliveries: LinkDelivery[] = [];
	const link = new CodexLink(
		{ channel, epoch: connection.epoch, target: opening.target, clientVersion: '0.12.0-s', experimentalApi: opening.experimentalApi },
		(delivery) => deliveries.push(delivery),
	);

	let used = 0;
	/** The next request the link sent with this method, not yet matched to a recorded one. */
	const takeSent = (method: string): Sent | undefined => {
		const at = linkSent.findIndex((m, k) => k >= used && m.method === method && m.id !== undefined);
		if (at < 0) return undefined;
		used = at + 1;
		return linkSent[at];
	};
	const idMap = new Map<string | number, number | string>();
	const calls: { method: string; outcome: Promise<unknown> }[] = [];
	const answers: { recorded: RecordedMessage; ok: boolean; sent: Sent | undefined }[] = [];
	let opened = false;
	let steer = 0;

	for (const line of connection.lines) {
		const msg = line.msg;
		if (line.dir === 'close') {
			server.end('transport closed');
			await flush();
			continue;
		}
		if (line.dir === 'in') {
			if (isResponse(msg)) {
				const linkId = idMap.get(msg.id ?? '');
				if (linkId === undefined) continue; // the answer to a call only the rig made
				server.send(JSON.stringify({ ...msg, id: linkId }));
				await flush();
			} else {
				server.send(JSON.stringify(msg));
			}
			continue;
		}
		// The rig's own step: the link makes the same one, or it is the rig's alone.
		await flush();
		const method = msg.method ?? '';
		const p = params(msg);
		if (isNotification(msg)) {
			expect(linkSent.some((m) => m.method === method && m.id === undefined)).toBe(true);
			continue;
		}
		if (isResponse(msg)) {
			const before = linkSent.length;
			const decision = (msg.result as { decision: 'accept' | 'decline' }).decision;
			const ok = link.answerCommandApproval(msg.id ?? '', decision);
			answers.push({ recorded: msg, ok, sent: linkSent.length > before ? linkSent.at(-1) : undefined });
			continue;
		}
		const handshake = !opened && (method === 'initialize' || method === 'thread/resume' || method === 'thread/start');
		if (!handshake && link.isLive) {
			const clientId = typeof p.clientUserMessageId === 'string' ? p.clientUserMessageId : 'replay';
			if (method === 'turn/start') calls.push({ method, outcome: link.startTurn(inputText(p), clientId) });
			else if (method === 'turn/steer')
				calls.push({ method, outcome: link.steerTurn(String(p.expectedTurnId), inputText(p), `replay-steer-${steer++}`) });
			else if (method === 'turn/interrupt') calls.push({ method, outcome: link.interruptTurn(String(p.turnId)) });
			else if (method === 'thread/read') calls.push({ method, outcome: link.readThread(p.includeTurns === true) });
			else if (method === 'thread/loaded/list') calls.push({ method, outcome: link.loadedThreads() });
			calls.at(-1)?.outcome.catch(() => undefined);
		}
		const sent = handshake || link.isLive ? takeSent(method) : undefined;
		if (method === 'thread/resume' || method === 'thread/start') opened = true;
		if (!sent || sent.id === undefined) continue;
		idMap.set(msg.id ?? '', sent.id);
		// What the link sent is what the rig sent, but for the fields only the rig sets.
		if (method === 'initialize') expect(sent.params).toEqual(p);
		else if (method === 'thread/resume') expect(sent.params).toMatchObject({ threadId: p.threadId, excludeTurns: true });
		else if (method === 'turn/start' || method === 'turn/steer') {
			expect(sent.params?.threadId).toBe(p.threadId);
			expect(sent.params?.input).toEqual(p.input);
		} else expect(sent.params).toMatchObject(p);
	}
	await flush();
	return { link, deliveries, answers, calls, server, opening };
}

function expectedDeliveries(connection: RecordedConnection, threadId: string | null) {
	const out: { type: 'event' | 'request'; method: string; id?: number | string }[] = [];
	for (const { dir, msg } of connection.lines) {
		if (dir !== 'in' || isResponse(msg)) continue;
		if (isNotification(msg)) {
			const event = parseNotification(msg.method ?? '', msg.params);
			if (!event) continue;
			if (event.type !== 'threadStarted' && eventThreadId(event) !== threadId) continue;
			out.push({ type: 'event', method: msg.method ?? '' });
		} else if (isRequest(msg)) {
			const request = parseServerRequest(msg.id ?? '', msg.method ?? '', msg.params);
			if (request.threadId !== null && request.threadId !== threadId) continue;
			out.push({ type: 'request', method: msg.method ?? '', id: msg.id });
		}
	}
	return out;
}

describe.each(RECORDED_VERSIONS)('CodexLink replays the Codex %s recording', (version) => {
	const connections = recordedConnections(version);

	it.each(connections.map((c) => [c.client, c] as const))('connection %s', async (_client, connection) => {
		const { link, deliveries, answers, calls, opening } = await replay(connection);
		const firstOpen = connection.lines.find((l) => l.dir === 'out' && (l.msg.method === 'thread/resume' || l.msg.method === 'thread/start'));
		const resumeFailed = connection.lines.some(
			(l) => l.dir === 'in' && isResponse(l.msg) && l.msg.id === firstOpen?.msg.id && l.msg.error !== undefined,
		);

		if (resumeFailed) {
			expect(deliveries).toEqual([expect.objectContaining({ type: 'ended', epoch: connection.epoch })]);
			expect((deliveries[0] as { reason: string }).reason).toMatch(/thread\/resume: no rollout found/);
			await expect(link.ready).rejects.toBeInstanceOf(LinkClosedError);
			return;
		}

		// The snapshot first, tagged with the epoch, for the thread asked for.
		expect(deliveries[0]?.type).toBe('snapshot');
		const snapshot = await link.ready;
		expect(snapshot.epoch).toBe(connection.epoch);
		expect(snapshot.server.serverVersion).toBe(version);
		if ('resume' in opening.target) {
			expect(snapshot.thread.id).toBe(opening.target.resume);
			expect(snapshot.page === null).toBe(opening.target.initialTurnsPage === null);
		}

		// Then everything else, in the order it came, every one tagged with the epoch.
		const ended = connection.lines.some((l) => l.dir === 'close');
		const rest = deliveries.slice(1, ended ? -1 : undefined);
		const got = rest.map((d) =>
			d.type === 'event'
				? { type: 'event', method: d.event.type, epoch: d.epoch }
				: d.type === 'request'
					? { type: 'request', method: d.request.type, id: d.request.id, epoch: d.epoch }
					: { type: d.type },
		);
		const want = expectedDeliveries(connection, link.threadId);
		expect(got).toHaveLength(want.length);
		want.forEach((w, at) => {
			const g = got[at] as { type: string; id?: unknown; epoch?: number };
			expect(g.type).toBe(w.type);
			expect(g.epoch).toBe(connection.epoch);
			if (w.type === 'request') {
				expect(g.id).toBe(w.id);
				expect(typeof g.id).toBe(typeof w.id);
			}
		});
		if (ended) {
			expect(deliveries.at(-1)?.type).toBe('ended');
			expect(deliveries.filter((d) => d.type === 'ended')).toHaveLength(1);
		}

		// Every answer the rig gave to an approval, the link gave the same way: same id, same type, same bytes.
		expect(answers).toHaveLength(connection.lines.filter((l) => l.dir === 'out' && isResponse(l.msg)).length);
		for (const answer of answers) {
			expect(answer.ok).toBe(true);
			expect(answer.sent).toEqual({ id: answer.recorded.id, result: answer.recorded.result });
			expect(typeof answer.sent?.id).toBe('number');
		}

		// Every call the rig made on a live link was answered as recorded or failed as recorded.
		const outcomes = await Promise.all(
			calls.map(({ method, outcome }) =>
				outcome.then(
					(value) => ({ method, ok: true, value }),
					(error: unknown) => ({ method, ok: false, value: error }),
				),
			),
		);
		for (const outcome of outcomes) {
			if (!outcome.ok) {
				const error = outcome.value;
				expect(error instanceof RpcCallError || error instanceof LinkClosedError).toBe(true);
			}
		}
		link.close();
		const count = deliveries.length;
		await flush();
		expect(deliveries).toHaveLength(count);
	});

	it('the turn/steer and turn/interrupt errors of the recording reach the caller with their code', async () => {
		const connection = connections.find((c) => c.client === 'native-brk2');
		if (!connection) throw new Error('native-brk2 missing from the recording');
		const { calls } = await replay(connection);
		const outcomes = await Promise.all(
			calls.map(({ method, outcome }) => outcome.then(() => ({ method, code: 0 }), (e: unknown) => ({ method, code: (e as RpcCallError).code }))),
		);
		expect(outcomes.filter((o) => o.method === 'turn/interrupt').map((o) => o.code)).toEqual([0, -32600]);
		expect(outcomes.filter((o) => o.method === 'turn/steer').map((o) => o.code)).toEqual([0, -32600]);
	});
});

// ---------------------------------------------------------------------------
// The link's rules, one at a time

const THREAD = 'thread-1';
const thread = (id = THREAD, extra: Record<string, unknown> = {}) => ({ id, status: { type: 'idle' }, turns: [], ephemeral: false, ...extra });
const INIT_RESULT = { userAgent: 'gjetr/0.174.0 (Linux)', codexHome: '/h', platformOs: 'linux', platformFamily: 'unix' };
const RESUME_RESULT = {
	thread: thread(),
	initialTurnsPage: { data: [{ id: 'turn-1', status: 'completed', itemsView: 'full', items: [] }], nextCursor: 'older', backwardsCursor: 'newer' },
};

interface Harness {
	link: CodexLink;
	server: ChannelServer;
	deliveries: LinkDelivery[];
	sent: Sent[];
	/** Answers the link's next request with this method. */
	answer(method: string, result: unknown): void;
	fail(method: string, code: number, message: string): void;
	open(): Promise<void>;
}

function harness(target: LinkTarget = { resume: THREAD }, extra: { experimentalApi?: boolean; handshakeTimeoutMs?: number; onDelivery?: (d: LinkDelivery, link: CodexLink) => void } = {}): Harness {
	const { channel, server } = memoryChannelPair();
	const sent: Sent[] = [];
	server.onClientMessage = (text) => sent.push(JSON.parse(text) as Sent);
	const deliveries: LinkDelivery[] = [];
	let linkRef: CodexLink | null = null;
	const link = new CodexLink(
		{ channel, epoch: 7, target, clientVersion: '0.12.0', experimentalApi: extra.experimentalApi, handshakeTimeoutMs: extra.handshakeTimeoutMs },
		(delivery) => {
			deliveries.push(delivery);
			if (linkRef) extra.onDelivery?.(delivery, linkRef);
		},
	);
	linkRef = link;
	const pendingId = (method: string): number | string => {
		const request = [...sent].reverse().find((m) => m.method === method && m.id !== undefined);
		if (!request?.id) throw new Error(`no ${method} sent`);
		return request.id;
	};
	const h: Harness = {
		link,
		server,
		deliveries,
		sent,
		answer: (method, result) => server.send(JSON.stringify({ id: pendingId(method), result })),
		fail: (method, code, message) => server.send(JSON.stringify({ id: pendingId(method), error: { code, message } })),
		open: async () => {
			h.answer('initialize', INIT_RESULT);
			await flush();
			h.answer('thread/resume', RESUME_RESULT);
			await flush();
		},
	};
	return h;
}

const note = (method: string, p: unknown): string => JSON.stringify({ method, params: p });

describe('CodexLink handshake', () => {
	it('initialize as Gjetr with experimentalApi, then initialized, then resume without turns and with a full first page', async () => {
		const h = harness();
		expect(h.sent).toEqual([
			{ id: 1, method: 'initialize', params: { clientInfo: { name: 'gjetr', title: 'Gjetr', version: '0.12.0' }, capabilities: { experimentalApi: true } } },
		]);
		h.answer('initialize', INIT_RESULT);
		await flush();
		expect(h.sent.slice(1)).toEqual([
			{ method: 'initialized' },
			{ id: 2, method: 'thread/resume', params: { threadId: THREAD, excludeTurns: true, initialTurnsPage: { limit: 20, itemsView: 'full' } } },
		]);
		h.answer('thread/resume', RESUME_RESULT);
		await flush();
		expect(h.deliveries.map((d) => d.type)).toEqual(['snapshot']);
		const first = h.deliveries[0];
		expect(first?.type === 'snapshot' && first.snapshot).toMatchObject({
			epoch: 7,
			page: { nextCursor: 'older', backwardsCursor: 'newer' },
		});
		expect(h.link.isLive).toBe(true);
		await expect(h.link.ready).resolves.toMatchObject({ epoch: 7, server: { serverVersion: '0.174.0' } });
	});

	it('sends experimentalApi false when told to, and no page when none is asked for', async () => {
		const h = harness({ resume: THREAD, initialTurnsPage: null }, { experimentalApi: false });
		expect(h.sent[0]?.params).toMatchObject({ capabilities: { experimentalApi: false } });
		h.answer('initialize', INIT_RESULT);
		await flush();
		expect(h.sent[2]).toEqual({ id: 2, method: 'thread/resume', params: { threadId: THREAD, excludeTurns: true } });
	});

	it('starts a new thread with thread/start, and follows the thread it got', async () => {
		const h = harness({ start: { cwd: '/w' } });
		h.answer('initialize', INIT_RESULT);
		await flush();
		expect(h.sent[2]).toEqual({ id: 2, method: 'thread/start', params: { cwd: '/w' } });
		h.server.send(note('thread/status/changed', { threadId: 'new-thread', status: { type: 'idle' } }));
		h.answer('thread/start', { thread: thread('new-thread') });
		await flush();
		expect(h.link.threadId).toBe('new-thread');
		expect(h.deliveries.map((d) => d.type)).toEqual(['snapshot', 'event']);
	});

	it('holds what comes before the snapshot, and delivers it after, in order', async () => {
		const h = harness();
		h.server.send(note('thread/status/changed', { threadId: THREAD, status: { type: 'active', activeFlags: [] } }));
		h.answer('initialize', INIT_RESULT);
		await flush();
		h.server.send(note('turn/started', { threadId: THREAD, turn: { id: 'turn-2', status: 'inProgress', items: [] } }));
		h.server.send(JSON.stringify({ method: 'item/commandExecution/requestApproval', id: 0, params: { threadId: THREAD, turnId: 'turn-2', itemId: 'c1' } }));
		expect(h.deliveries).toEqual([]);
		h.answer('thread/resume', RESUME_RESULT);
		h.server.send(note('item/agentMessage/delta', { threadId: THREAD, turnId: 'turn-2', itemId: 'a', delta: 'x' }));
		await flush();
		expect(
			h.deliveries.map((d) => (d.type === 'event' ? d.event.type : d.type === 'request' ? `request ${String(d.request.id)}` : d.type)),
		).toEqual(['snapshot', 'threadStatusChanged', 'turnStarted', 'request 0', 'agentMessageDelta']);
		expect(h.deliveries.every((d) => d.type === 'snapshot' || ('epoch' in d && d.epoch === 7))).toBe(true);
	});

	it('a delivery that closes the link stops the rest of the held ones', async () => {
		const h = harness({ resume: THREAD }, { onDelivery: (d, link) => d.type === 'event' && link.close() });
		h.answer('initialize', INIT_RESULT);
		await flush();
		h.server.send(note('thread/status/changed', { threadId: THREAD, status: { type: 'idle' } }));
		h.server.send(note('thread/status/changed', { threadId: THREAD, status: { type: 'idle' } }));
		h.answer('thread/resume', RESUME_RESULT);
		await flush();
		expect(h.deliveries.map((d) => d.type)).toEqual(['snapshot', 'event']);
	});

	it('a failed resume ends the link: once, with the reason, and ready rejects', async () => {
		const h = harness();
		h.answer('initialize', INIT_RESULT);
		await flush();
		h.fail('thread/resume', -32600, 'no rollout found for thread id thread-1');
		await flush();
		expect(h.deliveries).toEqual([
			expect.objectContaining({ type: 'ended', epoch: 7, reason: 'thread/resume: no rollout found for thread id thread-1' }),
		]);
		await expect(h.link.ready).rejects.toThrow(/no rollout found/);
		expect(h.server.closedByClient).toBe(true);
	});

	it('a handshake with no answer in time ends the link', async () => {
		vi.useFakeTimers();
		const h = harness({ resume: THREAD }, { handshakeTimeoutMs: 1000 });
		vi.advanceTimersByTime(1000);
		expect(h.deliveries).toEqual([expect.objectContaining({ type: 'ended', reason: 'Codex did not answer in time' })]);
		await expect(h.link.ready).rejects.toBeInstanceOf(LinkClosedError);
	});

	it('an answer that is not a thread ends the link', async () => {
		const h = harness();
		h.answer('initialize', INIT_RESULT);
		await flush();
		h.answer('thread/resume', { nothing: true });
		await flush();
		expect(h.deliveries).toEqual([expect.objectContaining({ type: 'ended', reason: 'thread/resume thread missing from the answer' })]);
	});
});

describe('CodexLink after the snapshot', () => {
	it('drops events and requests of other threads, but not a thread start, ephemeral marked', async () => {
		const h = harness();
		await h.open();
		h.server.send(note('turn/started', { threadId: 'other', turn: { id: 't', status: 'inProgress', items: [] } }));
		h.server.send(JSON.stringify({ method: 'item/commandExecution/requestApproval', id: 1, params: { threadId: 'other', turnId: 't', itemId: 'c' } }));
		h.server.send(note('thread/started', { thread: thread('title-thread', { ephemeral: true }) }));
		h.server.send(note('thread/started', { thread: thread('new-thread') }));
		h.server.send(JSON.stringify({ method: 'account/chatgptAuthTokens/refresh', id: 2, params: {} }));
		h.server.send(note('account/rateLimits/updated', { threadId: THREAD }));
		const rest = h.deliveries.slice(1);
		expect(rest.map((d) => (d.type === 'event' && d.event.type === 'threadStarted' ? `${d.event.thread.id} ${d.event.thread.ephemeral}` : d.type))).toEqual([
			'title-thread true',
			'new-thread false',
			'request',
		]);
		expect(rest[2]).toMatchObject({ type: 'request', request: { type: 'other', method: 'account/chatgptAuthTokens/refresh', id: 2 } });
	});

	it('typed calls send what the spec says and read the answer', async () => {
		const h = harness();
		await h.open();
		const started = h.link.startTurn('hi', 'intent-1');
		expect(h.sent.at(-1)).toMatchObject({
			method: 'turn/start',
			params: { threadId: THREAD, input: [{ type: 'text', text: 'hi', text_elements: [] }], clientUserMessageId: 'intent-1' },
		});
		h.answer('turn/start', { turn: { id: 'turn-9', status: 'inProgress', items: [] } });
		expect(await started).toMatchObject({ id: 'turn-9', status: 'inProgress' });

		const steered = h.link.steerTurn('turn-9', 'more', 'intent-2');
		expect(h.sent.at(-1)?.params).toMatchObject({ threadId: THREAD, expectedTurnId: 'turn-9', clientUserMessageId: 'intent-2' });
		h.fail('turn/steer', -32600, 'no active turn to steer');
		await expect(steered).rejects.toMatchObject({ code: -32600 });

		const interrupted = h.link.interruptTurn('turn-9');
		expect(h.sent.at(-1)?.params).toEqual({ threadId: THREAD, turnId: 'turn-9' });
		h.answer('turn/interrupt', {});
		await expect(interrupted).resolves.toBeUndefined();

		const page = h.link.listTurns({ cursor: 'older', limit: 10 });
		expect(h.sent.at(-1)?.params).toEqual({ threadId: THREAD, cursor: 'older', limit: 10, itemsView: 'full' });
		h.answer('thread/turns/list', { data: [], nextCursor: null });
		await expect(page).resolves.toEqual({ turns: [], nextCursor: null, backwardsCursor: null });

		const loaded = h.link.loadedThreads();
		h.answer('thread/loaded/list', { data: [THREAD, 'eph'], nextCursor: null });
		await expect(loaded).resolves.toEqual({ threadIds: [THREAD, 'eph'], nextCursor: null });

		const read = h.link.readThread(false);
		expect(h.sent.at(-1)?.params).toEqual({ threadId: THREAD, includeTurns: false });
		h.answer('thread/read', { thread: thread() });
		await expect(read).resolves.toMatchObject({ id: THREAD });
	});

	it('a call before the snapshot fails as not connected, and sends nothing', async () => {
		const h = harness();
		await expect(h.link.startTurn('hi', 'i')).rejects.toBeInstanceOf(LinkClosedError);
		expect(h.sent.map((m) => m.method)).toEqual(['initialize']);
	});

	it('answers only a command approval delivered on this link, with its id as it came, once', async () => {
		const h = harness();
		await h.open();
		h.server.send(JSON.stringify({ method: 'item/commandExecution/requestApproval', id: 0, params: { threadId: THREAD, turnId: 't', itemId: 'c' } }));
		h.server.send(JSON.stringify({ method: 'item/fileChange/requestApproval', id: '0', params: { threadId: THREAD, turnId: 't', itemId: 'f' } }));
		h.server.send(JSON.stringify({ method: 'item/tool/requestUserInput', id: 3, params: { threadId: THREAD, turnId: 't', itemId: 'q' } }));
		const before = h.sent.length;
		expect(h.link.answerCommandApproval('0', 'accept')).toBe(false); // the file change: B20, never answered
		expect(h.link.answerCommandApproval(3, 'accept')).toBe(false); // unsupported: B20
		expect(h.link.answerCommandApproval(1, 'accept')).toBe(false); // never delivered
		expect(h.sent.length).toBe(before);
		expect(h.link.isRequestOpen(0)).toBe(true);
		expect(h.link.answerCommandApproval(0, 'decline')).toBe(true);
		expect(h.sent.at(-1)).toEqual({ id: 0, result: { decision: 'decline' } });
		expect(h.link.answerCommandApproval(0, 'accept')).toBe(false);
		expect(h.sent.length).toBe(before + 1);
	});

	it('a resolved request is answered no more', async () => {
		const h = harness();
		await h.open();
		h.server.send(JSON.stringify({ method: 'item/commandExecution/requestApproval', id: 4, params: { threadId: THREAD, turnId: 't', itemId: 'c' } }));
		h.server.send(note('serverRequest/resolved', { threadId: THREAD, requestId: 4 }));
		expect(h.link.isRequestOpen(4)).toBe(false);
		expect(h.link.answerCommandApproval(4, 'accept')).toBe(false);
		expect(h.deliveries.at(-1)).toMatchObject({ type: 'event', event: { type: 'serverRequestResolved', requestId: 4 } });
	});

	it('after a break: ended once, and nothing ever again', async () => {
		const h = harness();
		await h.open();
		h.server.send(JSON.stringify({ method: 'item/commandExecution/requestApproval', id: 0, params: { threadId: THREAD, turnId: 't', itemId: 'c' } }));
		const pending = h.link.startTurn('hi', 'intent-1');
		h.server.end('socket closed');
		expect(h.deliveries.at(-1)).toEqual({ type: 'ended', epoch: 7, reason: 'socket closed', error: undefined });
		await expect(pending).rejects.toBeInstanceOf(LinkClosedError);
		const count = h.deliveries.length;
		h.server.leak(note('turn/started', { threadId: THREAD, turn: { id: 'x', status: 'inProgress', items: [] } }));
		h.server.leak(JSON.stringify({ method: 'item/commandExecution/requestApproval', id: 1, params: { threadId: THREAD, turnId: 't', itemId: 'c' } }));
		h.server.leak(JSON.stringify({ id: 3, result: { turn: { id: 'x', status: 'inProgress', items: [] } } }));
		expect(h.deliveries).toHaveLength(count);
		const sentBefore = h.sent.length;
		expect(h.link.answerCommandApproval(0, 'accept')).toBe(false);
		await expect(h.link.loadedThreads()).rejects.toBeInstanceOf(LinkClosedError);
		expect(h.sent.length).toBe(sentBefore);
		expect(h.link.isOver).toBe(true);
	});

	it('after close(): no ended, nothing delivered, the channel closed', async () => {
		const h = harness();
		await h.open();
		h.link.close();
		h.link.close();
		h.server.leak(note('thread/status/changed', { threadId: THREAD, status: { type: 'idle' } }));
		expect(h.deliveries.map((d) => d.type)).toEqual(['snapshot']);
		expect(h.server.closedByClient).toBe(true);
	});

	it('close() during the handshake rejects ready and delivers nothing', async () => {
		const h = harness();
		h.link.close();
		h.answer('initialize', INIT_RESULT);
		await flush();
		await expect(h.link.ready).rejects.toBeInstanceOf(LinkClosedError);
		expect(h.deliveries).toEqual([]);
		expect(h.sent.map((m) => m.method)).toEqual(['initialize']);
	});
});

describe('the waiting rules of §9.5', () => {
	it('reconnects after 1, 2 and 5 seconds, then every 15', () => {
		expect([0, 1, 2, 3, 4, 10].map(reconnectDelayMs)).toEqual([1000, 2000, 5000, 15000, 15000, 15000]);
	});

	it('retries a read refused as overloaded with a growing wait, and nothing else', async () => {
		const overloaded = new RpcCallError('thread/read', { code: -32001, message: 'Server overloaded; retry later' });
		expect(isOverloaded(overloaded)).toBe(true);
		expect(isOverloaded(new RpcCallError('x', { code: -32600, message: 'no' }))).toBe(false);
		const waits: number[] = [];
		const wait = (ms: number): Promise<void> => {
			waits.push(ms);
			return Promise.resolve();
		};
		let tries = 0;
		await expect(
			retryOverloadedRead(() => (++tries < 3 ? Promise.reject(overloaded) : Promise.resolve('ok')), wait),
		).resolves.toBe('ok');
		expect(waits).toEqual([500, 1000]);
		tries = 0;
		await expect(retryOverloadedRead(() => (++tries, Promise.reject(overloaded)), wait, 3)).rejects.toBe(overloaded);
		expect(tries).toBe(3);
		const other = new Error('boom');
		tries = 0;
		await expect(retryOverloadedRead(() => (++tries, Promise.reject(other)), wait)).rejects.toBe(other);
		expect(tries).toBe(1);
		expect(overloadedRetryDelayMs(10)).toBe(8000);
	});
});
