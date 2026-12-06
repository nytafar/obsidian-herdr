/**
 * JSON-RPC as the Codex App Server speaks it (spec 0.12.0, §6.3, phase B-3):
 * no `jsonrpc` field, requests both ways, server request ids kept exactly as
 * they came, responses matched by id, the unknown tolerated, and never an
 * answer the client was not told to send (B20).
 *
 * The recorded connections of Codex 0.172.0 and 0.174.0 are replayed through
 * the peer: every `out` line is made by the peer itself and must come out
 * byte-equal, every `in` line is the server's.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	JsonRpcPeer,
	PeerClosedError,
	RpcCallError,
	RpcTimeoutError,
	type IncomingNotification,
	type IncomingRequest,
} from '../src/codex/rpc';
import type { ChannelEnd } from '../src/codex/wsClient';
import { memoryChannelPair } from './fixtures/codexServer';
import {
	isNotification,
	isRequest,
	isResponse,
	RECORDED_VERSIONS,
	recordedConnections,
	type RecordedMessage,
} from './fixtures/codexRecording';

function peerPair() {
	const { channel, server } = memoryChannelPair();
	const notes: IncomingNotification[] = [];
	const requests: IncomingRequest[] = [];
	const ends: ChannelEnd[] = [];
	const malformed: string[] = [];
	const peer = new JsonRpcPeer(channel, {
		notification: (note) => notes.push(note),
		request: (request) => requests.push(request),
		end: (end) => ends.push(end),
		malformed: (_text, why) => malformed.push(why),
	});
	return { peer, server, notes, requests, ends, malformed };
}

afterEach(() => {
	vi.useRealTimers();
});

describe('JsonRpcPeer', () => {
	it('sends requests without a jsonrpc field, and matches responses by id in any order', async () => {
		const { peer, server } = peerPair();
		const first = peer.request('thread/loaded/list', {});
		const second = peer.request('initialize');
		expect(server.sent.map((text) => JSON.parse(text) as unknown)).toEqual([
			{ id: 1, method: 'thread/loaded/list', params: {} },
			{ id: 2, method: 'initialize' },
		]);
		server.send('{"id":2,"result":{"userAgent":"x"}}');
		server.send('{"id":1,"result":{"data":[],"nextCursor":null}}');
		expect(await second).toEqual({ userAgent: 'x' });
		expect(await first).toEqual({ data: [], nextCursor: null });
	});

	it('rejects with the server error, code kept', async () => {
		const { peer, server } = peerPair();
		const call = peer.request('turn/steer', {});
		server.send('{"error":{"code":-32600,"message":"no active turn to steer"},"id":1}');
		const error = await call.catch((e: unknown) => e);
		expect(error).toBeInstanceOf(RpcCallError);
		expect(error).toMatchObject({ code: -32600, method: 'turn/steer', message: 'turn/steer: no active turn to steer' });
	});

	it('a response is matched by id with its type: "1" does not answer 1', async () => {
		const { peer, server, malformed } = peerPair();
		let settled = false;
		void peer.request('thread/read', {}).then(() => (settled = true));
		server.send('{"id":"1","result":{}}');
		await Promise.resolve();
		expect(settled).toBe(false);
		expect(malformed).toEqual(['response to an id this peer did not send']);
		server.send('{"id":1,"result":{}}');
		await Promise.resolve();
		expect(settled).toBe(true);
	});

	it('keeps server request ids as they came: 0 and "0" are two requests, each answered with its own', () => {
		const { peer, server, requests } = peerPair();
		server.send('{"method":"item/commandExecution/requestApproval","id":0,"params":{"itemId":"a"}}');
		server.send('{"method":"item/commandExecution/requestApproval","id":"0","params":{"itemId":"b"}}');
		expect(requests.map((r) => r.id)).toEqual([0, '0']);
		expect(typeof requests[0]?.id).toBe('number');
		expect(peer.respond('0', { decision: 'decline' })).toBe(true);
		expect(peer.respond(0, { decision: 'accept' })).toBe(true);
		expect(server.sent).toEqual(['{"id":"0","result":{"decision":"decline"}}', '{"id":0,"result":{"decision":"accept"}}']);
	});

	it('B20: a server request nobody answers gets no bytes back, not even an error', () => {
		const { server, requests } = peerPair();
		server.send('{"method":"item/fileChange/requestApproval","id":9,"params":{}}');
		server.send('{"method":"mcpServer/elicitation/request","id":10,"params":{}}');
		server.send('{"method":"some/futureRequest","id":11}');
		expect(requests.map((r) => r.method)).toEqual([
			'item/fileChange/requestApproval',
			'mcpServer/elicitation/request',
			'some/futureRequest',
		]);
		expect(server.sent).toEqual([]);
	});

	it('answers only a request that came on this peer and is open, once', () => {
		const { peer, server } = peerPair();
		expect(peer.respond(5, { decision: 'accept' })).toBe(false);
		server.send('{"method":"item/commandExecution/requestApproval","id":5,"params":{}}');
		expect(peer.isOpen(5)).toBe(true);
		expect(peer.isOpen('5')).toBe(false);
		expect(peer.respond('5', {})).toBe(false);
		expect(peer.respond(5, { decision: 'accept' })).toBe(true);
		expect(peer.respond(5, { decision: 'accept' })).toBe(false);
		server.send('{"method":"item/commandExecution/requestApproval","id":6,"params":{}}');
		peer.forget(6);
		expect(peer.respond(6, {})).toBe(false);
		expect(server.sent).toEqual(['{"id":5,"result":{"decision":"accept"}}']);
	});

	it('tolerates unknown fields, unknown methods, a jsonrpc field and junk', () => {
		const { server, notes, requests, malformed } = peerPair();
		server.send('{"jsonrpc":"2.0","method":"thread/status/changed","params":{"threadId":"t","status":{"type":"idle"},"future":1},"emittedAtMs":5}');
		server.send('{"method":"brand/new/notification"}');
		server.send('not json');
		server.send('[1,2]');
		server.send('{"id":{"x":1},"method":"bad/id"}');
		server.send('{"id":77,"result":{}}');
		server.send('{"something":"else"}');
		server.send('{"method":"item/started","id":null,"params":{}}');
		expect(notes.map((n) => n.method)).toEqual(['thread/status/changed', 'brand/new/notification', 'item/started']);
		expect(notes[1]?.params).toBeUndefined();
		expect(requests).toEqual([]);
		expect(malformed).toEqual([
			'not JSON',
			'not an object',
			'not an object',
			'request id is neither a string nor a number',
			'response to an id this peer did not send',
			'neither a request, a notification nor a response',
		]);
	});

	it('the end rejects pending requests, forgets open server requests, and delivers nothing after', async () => {
		const { peer, server, notes, ends } = peerPair();
		server.send('{"method":"item/commandExecution/requestApproval","id":0,"params":{}}');
		const call = peer.request('thread/resume', { threadId: 't' });
		server.end('socket closed');
		const error = await call.catch((e: unknown) => e);
		expect(error).toBeInstanceOf(PeerClosedError);
		expect(ends).toEqual([{ reason: 'socket closed', clean: false }]);
		server.leak('{"method":"turn/started","params":{}}');
		server.leak('{"id":1,"result":{}}');
		expect(notes).toEqual([]);
		expect(peer.respond(0, {})).toBe(false);
		await expect(peer.request('thread/read')).rejects.toBeInstanceOf(PeerClosedError);
		peer.notify('initialized');
		expect(server.sent).toHaveLength(1);
	});

	it('close() ends it once and closes the channel', async () => {
		const { peer, server, ends } = peerPair();
		const call = peer.request('thread/read');
		peer.close();
		peer.close();
		await expect(call).rejects.toBeInstanceOf(PeerClosedError);
		expect(server.closedByClient).toBe(true);
		expect(ends).toHaveLength(1);
	});

	it('times a request out when asked to, and ignores the late answer', async () => {
		vi.useFakeTimers();
		const { peer, server, malformed } = peerPair();
		const call = peer.request('thread/turns/list', {}, { timeoutMs: 100 });
		const settled = expect(call).rejects.toBeInstanceOf(RpcTimeoutError);
		vi.advanceTimersByTime(100);
		await settled;
		server.send('{"id":1,"result":{}}');
		expect(malformed).toEqual(['response to an id this peer did not send']);
	});
});

describe.each(RECORDED_VERSIONS)('JsonRpcPeer replays the Codex %s recording', (version) => {
	const connections = recordedConnections(version);

	it.each(connections.map((c) => [c.client, c] as const))('connection %s', async (_client, connection) => {
		const { peer, server, notes, requests, ends } = peerPair();
		const calls = new Map<string | number, { promise: Promise<unknown>; settled?: { ok: boolean; value: unknown } }>();
		const expectedIncoming: RecordedMessage[] = [];
		let outCount = 0;

		for (const line of connection.lines) {
			const msg = line.msg;
			if (line.dir === 'close') {
				const why = (msg as { why?: unknown }).why;
				server.end(typeof why === 'string' ? why : 'closed');
				continue;
			}
			if (line.dir === 'in') {
				if (!isResponse(msg)) expectedIncoming.push(msg);
				server.send(JSON.stringify(msg));
				continue;
			}
			outCount++;
			const before = server.sent.length;
			if (isRequest(msg)) {
				const call = { promise: peer.request(msg.method ?? '', msg.params) };
				call.promise.then(
					(value) => Object.assign(call, { settled: { ok: true, value } }),
					(value: unknown) => Object.assign(call, { settled: { ok: false, value } }),
				);
				calls.set(msg.id ?? '', call);
			} else if (isNotification(msg)) {
				peer.notify(msg.method ?? '', msg.params);
			} else {
				expect(peer.respond(msg.id ?? '', msg.result)).toBe(true);
			}
			expect(server.sent.length).toBe(before + 1);
			expect(JSON.parse(server.sent.at(-1) ?? 'null')).toEqual(msg);
		}
		await new Promise((resolve) => setTimeout(resolve, 0));

		// Every request the client sent was answered as recorded, or rejected by the end.
		for (const line of connection.lines.filter((l) => l.dir === 'out' && isRequest(l.msg))) {
			const call = calls.get(line.msg.id ?? '');
			const response = connection.lines.find((l) => l.dir === 'in' && isResponse(l.msg) && l.msg.id === line.msg.id);
			if (!response) {
				expect(call?.settled?.value).toBeInstanceOf(PeerClosedError);
			} else if (response.msg.error) {
				expect(call?.settled?.value).toBeInstanceOf(RpcCallError);
				expect((call?.settled?.value as RpcCallError).code).toBe((response.msg.error as { code: number }).code);
			} else {
				expect(call?.settled).toEqual({ ok: true, value: response.msg.result });
			}
		}

		// Notifications and server requests came through in order, ids with their type.
		const delivered = [...notes.map((n) => ({ ...n, kind: 'n' })), ...requests.map((r) => ({ ...r, kind: 'r' }))];
		expect(delivered).toHaveLength(expectedIncoming.length);
		const inOrder: unknown[] = [];
		let n = 0;
		let r = 0;
		for (const msg of expectedIncoming) {
			if (isRequest(msg)) {
				const request = requests[r++];
				expect(request?.id).toBe(msg.id);
				expect(typeof request?.id).toBe(typeof msg.id);
				inOrder.push(request?.method);
			} else {
				inOrder.push(notes[n++]?.method);
			}
		}
		expect(inOrder).toEqual(expectedIncoming.map((m) => m.method));
		expect(outCount).toBeGreaterThan(0);
		if (connection.lines.some((l) => l.dir === 'close')) expect(ends).toHaveLength(1);
		peer.close();
	});
});
