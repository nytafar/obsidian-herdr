/**
 * The WebSocket client under the Codex App Server link (spec 0.12.0, §6.3,
 * phase B-2), against an in-memory duplex: the upgrade and its accept check,
 * masked client frames, fragments, ping and pong, close both ways, and a
 * stream that ends early.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { encodeClientFrame, openWebSocket, webSocketAccept, type ChannelEnd } from '../src/codex/wsClient';
import { acceptFor, FakeWebSocketServer, FrameReader, memoryDuplex, serverFrame } from './fixtures/codexServer';

/** Deterministic randomness: every call returns the next bytes of a counter. */
function counterRandom(): (length: number) => Uint8Array {
	let next = 1;
	return (length) => {
		const out = new Uint8Array(length);
		for (let at = 0; at < length; at++) out[at] = next++ & 0xff;
		return out;
	};
}

async function connected(options: Parameters<typeof openWebSocket>[1] = {}) {
	const { duplex, peer } = memoryDuplex();
	const server = new FakeWebSocketServer(peer);
	const channel = await openWebSocket(duplex, { random: counterRandom(), ...options });
	const received: string[] = [];
	const ends: ChannelEnd[] = [];
	channel.onMessage((text) => received.push(text));
	channel.onEnd((end) => ends.push(end));
	return { duplex, peer, server, channel, received, ends };
}

afterEach(() => {
	vi.useRealTimers();
});

describe('WebSocket upgrade', () => {
	it('sends a version 13 upgrade with a fresh key, and accepts the right answer', async () => {
		const { server } = await connected({ path: '/', host: 'localhost' });
		expect(server.request).toMatch(/^GET \/ HTTP\/1\.1\r\n/);
		expect(server.request).toContain('Upgrade: websocket');
		expect(server.request).toContain('Connection: Upgrade');
		expect(server.request).toContain('Sec-WebSocket-Version: 13');
		expect(Buffer.from(server.key, 'base64')).toHaveLength(16);
	});

	it('computes the accept value of RFC 6455 section 1.3', () => {
		expect(webSocketAccept('dGhlIHNhbXBsZSBub25jZQ==')).toBe('s3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
		expect(webSocketAccept('abc')).toBe(acceptFor('abc'));
	});

	it('refuses a wrong Sec-WebSocket-Accept and closes the duplex', async () => {
		const { duplex, peer } = memoryDuplex();
		const server = new FakeWebSocketServer(peer, 'hold');
		const opening = openWebSocket(duplex, { random: counterRandom() });
		peer.push(server.upgradeResponse('d3Jvbmc='));
		await expect(opening).rejects.toThrow(/Sec-WebSocket-Accept/);
		expect(peer.closedByClient).toBe(true);
	});

	it('refuses an answer that is not 101', async () => {
		const { duplex, peer } = memoryDuplex();
		new FakeWebSocketServer(peer, 'hold');
		const opening = openWebSocket(duplex, { random: counterRandom() });
		peer.push('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n');
		await expect(opening).rejects.toThrow(/HTTP status 404/);
	});

	it('refuses a 101 without the upgrade headers', async () => {
		const { duplex, peer } = memoryDuplex();
		const server = new FakeWebSocketServer(peer, 'hold');
		const opening = openWebSocket(duplex, { random: counterRandom() });
		peer.push(`HTTP/1.1 101 Switching Protocols\r\nSec-WebSocket-Accept: ${acceptFor(server.key)}\r\n\r\n`);
		await expect(opening).rejects.toThrow(/Upgrade: websocket/);
	});

	it('reads headers case-insensitively, and an answer split across chunks with a frame behind it', async () => {
		const { duplex, peer } = memoryDuplex();
		const server = new FakeWebSocketServer(peer, 'hold');
		const opening = openWebSocket(duplex, { random: counterRandom() });
		const head = `HTTP/1.1 101 Switching Protocols\r\nupgrade: WebSocket\r\nconnection: keep-alive, Upgrade\r\nsec-websocket-accept: ${acceptFor(server.key)}\r\n\r\n`;
		const whole = Buffer.concat([Buffer.from(head, 'latin1'), Buffer.from(serverFrame(0x1, '{"a":1}'))]);
		const received: string[] = [];
		peer.push(whole.subarray(0, 20));
		peer.push(whole.subarray(20, head.length + 3));
		const channel = await Promise.race([opening, Promise.resolve(null)]);
		expect(channel).not.toBeNull();
		channel?.onMessage((text) => received.push(text));
		peer.push(whole.subarray(head.length + 3));
		expect(received).toEqual(['{"a":1}']);
	});

	it('fails when the stream ends before the upgrade, with the transport stderr', async () => {
		const { duplex, peer } = memoryDuplex();
		new FakeWebSocketServer(peer, 'hold');
		const opening = openWebSocket(duplex, { random: counterRandom() });
		peer.push('HTTP/1.1 101 Swi');
		peer.end('ssh exited with code 255');
		await expect(opening).rejects.toThrow(/ended before the WebSocket upgrade: ssh exited with code 255/);
	});

	it('times out an upgrade that never comes', async () => {
		vi.useFakeTimers();
		const { duplex, peer } = memoryDuplex();
		new FakeWebSocketServer(peer, 'hold');
		const opening = openWebSocket(duplex, { random: counterRandom(), upgradeTimeoutMs: 500 });
		const settled = expect(opening).rejects.toThrow(/timed out/);
		vi.advanceTimersByTime(500);
		await settled;
		expect(peer.closedByClient).toBe(true);
	});
});

describe('WebSocket frames', () => {
	it('masks every client frame, with a fresh mask each time', async () => {
		const { channel, server } = await connected();
		channel.send('{"id":1}');
		channel.send('{"id":2}');
		const [first, second] = server.reader.frames;
		expect(first?.masked).toBe(true);
		expect(second?.masked).toBe(true);
		expect(first?.mask).not.toEqual(second?.mask);
		expect(server.messages).toEqual(['{"id":1}', '{"id":2}']);
		const raw = server.peer.written.at(-1) ?? new Uint8Array();
		expect(Buffer.from(raw).includes(Buffer.from('{"id":2}'))).toBe(false);
	});

	it('encodes 7-bit, 16-bit and 64-bit lengths', () => {
		const reader = new FrameReader();
		const mask = new Uint8Array([1, 2, 3, 4]);
		for (const size of [0, 125, 126, 65535, 65536, 70000]) {
			const payload = new Uint8Array(size).fill(0x61);
			const [frame] = reader.push(encodeClientFrame(0x1, payload, mask));
			expect(frame?.payload.length).toBe(size);
			expect(frame?.text).toBe('a'.repeat(size));
		}
	});

	it('delivers a large message that arrives in many small chunks', async () => {
		const { peer, received } = await connected();
		const text = JSON.stringify({ data: 'x'.repeat(200_000) });
		const frame = serverFrame(0x1, text);
		for (let at = 0; at < frame.length; at += 1000) peer.push(frame.subarray(at, at + 1000));
		expect(received).toEqual([text]);
	});

	it('delivers several frames from one chunk, and UTF-8 split across chunks', async () => {
		const { peer, received } = await connected();
		const both = Buffer.concat([Buffer.from(serverFrame(0x1, 'første')), Buffer.from(serverFrame(0x1, 'andre'))]);
		peer.push(both.subarray(0, 5));
		peer.push(both.subarray(5));
		expect(received).toEqual(['første', 'andre']);
	});

	it('joins fragments, with a ping between them answered at once', async () => {
		const { peer, server, received } = await connected();
		peer.push(serverFrame(0x1, '{"method":', { fin: false }));
		peer.push(serverFrame(0x9, 'are you there'));
		peer.push(serverFrame(0x0, '"thread/', { fin: false }));
		expect(received).toEqual([]);
		peer.push(serverFrame(0x0, 'started"}'));
		expect(received).toEqual(['{"method":"thread/started"}']);
		const pong = server.reader.frames.find((frame) => frame.opcode === 0xa);
		expect(pong?.masked).toBe(true);
		expect(pong?.text).toBe('are you there');
	});

	it('ignores a pong, and reads a binary message as text', async () => {
		const { peer, received } = await connected();
		peer.push(serverFrame(0xa, ''));
		peer.push(serverFrame(0x2, '{"b":2}'));
		expect(received).toEqual(['{"b":2}']);
	});

	it.each([
		['a masked server frame', () => serverFrame(0x1, 'x', { mask: new Uint8Array([9, 9, 9, 9]) }), 1002],
		['a continuation without a message', () => serverFrame(0x0, 'x'), 1002],
		['reserved bits', () => serverFrame(0x1, 'x', { rsv: 0x40 }), 1002],
		['an unknown opcode', () => serverFrame(0x3, 'x'), 1002],
		['a fragmented ping', () => serverFrame(0x9, 'x', { fin: false }), 1002],
	])('ends the channel with a close frame on %s', async (_name, frame, code) => {
		const { peer, server, ends, received } = await connected();
		peer.push(frame());
		expect(received).toEqual([]);
		expect(ends).toHaveLength(1);
		expect(ends[0]?.clean).toBe(false);
		expect(ends[0]?.reason).toMatch(/protocol error/);
		const close = server.reader.frames.find((f) => f.opcode === 0x8);
		expect(close && ((close.payload[0] ?? 0) << 8) | (close.payload[1] ?? 0)).toBe(code);
		expect(peer.closedByClient).toBe(true);
	});

	it('refuses a message larger than the limit before it has arrived', async () => {
		const { peer, ends } = await connected({ maxMessageBytes: 1000 });
		const frame = serverFrame(0x1, 'y'.repeat(5000));
		peer.push(frame.subarray(0, 10));
		expect(ends[0]?.reason).toMatch(/too big/);
	});

	it('a new message inside a fragmented one is a protocol error', async () => {
		const { peer, ends, received } = await connected();
		peer.push(serverFrame(0x1, 'a', { fin: false }));
		peer.push(serverFrame(0x1, 'b'));
		expect(received).toEqual([]);
		expect(ends[0]?.reason).toMatch(/inside a fragmented/);
	});
});

describe('WebSocket close', () => {
	it('answers the server close frame with its code, then ends cleanly', async () => {
		const { peer, server, ends, channel } = await connected();
		peer.push(serverFrame(0x8, Buffer.concat([Buffer.from([0x03, 0xe9]), Buffer.from('going away')])));
		expect(ends).toEqual([{ reason: 'going away', clean: true, code: 1001 }]);
		const reply = server.reader.frames.find((f) => f.opcode === 0x8);
		expect(reply?.masked).toBe(true);
		expect(Array.from(reply?.payload.subarray(0, 2) ?? [])).toEqual([0x03, 0xe9]);
		expect(peer.closedByClient).toBe(true);
		channel.send('late');
		expect(server.messages).toEqual([]);
	});

	it('a close frame with no code ends cleanly and is answered with 1000', async () => {
		const { peer, server, ends } = await connected();
		peer.push(serverFrame(0x8, ''));
		expect(ends[0]).toMatchObject({ clean: true, code: undefined });
		const reply = server.reader.frames.find((f) => f.opcode === 0x8);
		expect(Array.from(reply?.payload.subarray(0, 2) ?? [])).toEqual([0x03, 0xe8]);
	});

	it('close() sends 1000, tells its listeners once, and delivers nothing more', async () => {
		vi.useFakeTimers();
		const { peer, server, ends, received, channel } = await connected({ closeTimeoutMs: 1000 });
		channel.close();
		expect(ends).toEqual([{ reason: 'closed', clean: true }]);
		const close = server.reader.frames.find((f) => f.opcode === 0x8);
		expect(Array.from(close?.payload ?? [])).toEqual([0x03, 0xe8]);
		peer.push(serverFrame(0x1, 'after close'));
		expect(received).toEqual([]);
		expect(peer.closedByClient).toBe(false);
		vi.advanceTimersByTime(1000);
		expect(peer.closedByClient).toBe(true);
		channel.close();
		expect(ends).toHaveLength(1);
		const late: ChannelEnd[] = [];
		channel.onEnd((end) => late.push(end));
		expect(late).toEqual([{ reason: 'closed', clean: true }]);
	});

	it("after close(), the server's close frame ends the duplex at once", async () => {
		const { peer, channel, ends } = await connected();
		channel.close();
		peer.push(serverFrame(0x8, Buffer.from([0x03, 0xe8])));
		expect(peer.closedByClient).toBe(true);
		expect(ends).toHaveLength(1);
	});

	it('a stream that ends inside a frame ends the channel as truncated, the partial message unread', async () => {
		const { peer, ends, received } = await connected();
		const frame = serverFrame(0x1, '{"method":"turn/completed"}');
		peer.push(frame.subarray(0, 8));
		peer.end('socket closed');
		expect(received).toEqual([]);
		expect(ends).toHaveLength(1);
		expect(ends[0]).toMatchObject({ clean: false });
		expect(ends[0]?.reason).toMatch(/inside a WebSocket frame: socket closed/);
	});

	it('a stream that ends inside a fragmented message drops the fragments', async () => {
		const { peer, ends, received } = await connected();
		peer.push(serverFrame(0x1, '{"a":', { fin: false }));
		peer.end('socket closed');
		expect(received).toEqual([]);
		expect(ends[0]?.reason).toMatch(/inside a WebSocket frame/);
	});

	it('a stream that ends between frames ends the channel, not clean', async () => {
		const { peer, ends } = await connected();
		peer.end('socket closed');
		expect(ends).toEqual([{ reason: 'socket closed', clean: false, error: undefined, stderr: undefined }]);
	});
});
