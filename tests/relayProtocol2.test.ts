/**
 * The wire of relay protocol 2 as the phone writes and reads it
 * (spec-relay-v2, sections 3, 4.1 and 4.2): the prologue, what message 1
 * carries, how message 2 is read, the bytes of a control message and of a
 * pipe message, split bodies, and `deflate-raw`. The byte vectors here are
 * the ones the Go relay's `internal/wire` produces for the same input.
 */
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { generateKeyPair, HandshakeState, NOISE_MAX_PLAINTEXT } from '../src/relay/noise';
import {
	canInflateRaw,
	ClientHandshake,
	decodeRelayMessage,
	deflateRaw,
	encodeControl,
	encodeControlParts,
	encodePipe,
	inflateRaw,
	nextRelayTs,
	noteRelayTs,
	RELAY_BODY_MAX,
	RELAY_CLOSE,
	RELAY_DEFAULT_LIMITS,
	RELAY_FLAG_DEFLATE,
	RELAY_FLAG_MORE,
	RELAY_HELLO_MAX,
	RELAY_PIPE_DATA_MAX,
	RELAY_PROLOGUE,
	RELAY_PROLOGUE_2,
	RELAY_PROTOCOLS,
	relayCloseKind,
	relayProtocolOf,
	relaySubprotocol,
	RelayWireError,
	type RelayEarly,
} from '../src/relay/protocol';
import { relayProtocolExpected } from '../src/relay/version';

const utf8 = (value: string): Uint8Array => new TextEncoder().encode(value);
const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

describe('protocol 2: versions', () => {
	it('names its subprotocol and prologue the way protocol 1 does', () => {
		expect(relaySubprotocol(2)).toBe('gjetr-relay.2');
		expect(relaySubprotocol(1)).toBe('gjetr-relay.1');
		expect(text(RELAY_PROLOGUE_2)).toBe('gjetr-relay/2 gjetr-relay.2');
		expect(text(RELAY_PROLOGUE)).toBe('gjetr-relay/1 gjetr-relay.1');
		expect(RELAY_PROTOCOLS).toEqual([1, 2]);
	});

	it('reads the relay’s choice off the socket: anything but protocol 2’s name is protocol 1', () => {
		expect(relayProtocolOf('gjetr-relay.2')).toBe(2);
		expect(relayProtocolOf('gjetr-relay.1')).toBe(1);
		expect(relayProtocolOf('')).toBe(1);
		expect(relayProtocolOf(undefined)).toBe(1);
	});

	it('reads 4030 as replaced', () => {
		expect(RELAY_CLOSE.replaced).toBe(4030);
		expect(relayCloseKind(4030)).toBe('replaced');
	});

	it('expects protocol 2 of a relay from 1.1.0 on, its pre-releases included', () => {
		expect(relayProtocolExpected('1.1.0')).toBe(2);
		expect(relayProtocolExpected('1.1.0-beta.1')).toBe(2);
		expect(relayProtocolExpected('v1.2.3')).toBe(2);
		expect(relayProtocolExpected('1.0.4')).toBeNull();
		expect(relayProtocolExpected('dev')).toBeNull();
		expect(relayProtocolExpected('')).toBeNull();
	});
});

describe('protocol 2: the handshake payloads', () => {
	const relay = generateKeyPair();
	const device = generateKeyPair();
	const base = { mode: 'session' as const, relayKey: relay.publicKey, device, deviceName: 'Pixel', client: 'gjetr 0.11.0' };

	function readFirst(handshake: ClientHandshake, prologue: Uint8Array) {
		const responder = new HandshakeState({ pattern: 'IK', initiator: false, prologue, s: relay });
		const payload = JSON.parse(text(responder.readMessage(handshake.first))) as Record<string, unknown>;
		return { responder, payload };
	}

	it('sends the clock, the capabilities and the early block in message 1', () => {
		const early: RelayEarly = {
			calls: [
				{ id: 'l', method: 'terminal.list', params: { all: true } },
				{ id: 'd', method: 'doc.get', params: { name: 'herdr-app' } },
			],
			tails: [{ id: 1, path: '/home/me/.claude/projects/x/abc.jsonl', epoch: 'p3Kq', offset: 4812345, window: 262144 }],
		};
		const handshake = new ClientHandshake({ ...base, protocol: 2, hello: { ts: 1796341200123, caps: ['pipes', 'tail'], early } });
		const { payload } = readFirst(handshake, RELAY_PROLOGUE_2);
		expect(payload).toEqual({ device: 'Pixel', client: 'gjetr 0.11.0', mode: 'session', ts: 1796341200123, caps: ['pipes', 'tail'], early });
		expect(handshake.early).toEqual(early);
	});

	it('a protocol 1 handshake is what it always was, whatever hello it is handed', () => {
		const handshake = new ClientHandshake({ ...base, protocol: 1, hello: { ts: 5, caps: ['pipes'], early: { calls: [] } } });
		const { payload } = readFirst(handshake, RELAY_PROLOGUE);
		expect(payload).toEqual({ device: 'Pixel', client: 'gjetr 0.11.0', mode: 'session' });
		expect(handshake.early).toBeNull();
	});

	it('a protocol 2 message 1 does not verify under protocol 1’s prologue: a downgrade fails', () => {
		const handshake = new ClientHandshake({ ...base, protocol: 2, hello: { ts: 1, caps: [] } });
		expect(() => readFirst(handshake, RELAY_PROLOGUE)).toThrow();
	});

	it('leaves out an early block that would not fit a Noise message, and says so', () => {
		const tails = Array.from({ length: 3 }, (_, i) => ({ id: i + 1, path: `/${'x'.repeat(RELAY_HELLO_MAX / 2)}`, window: 1 }));
		const handshake = new ClientHandshake({ ...base, protocol: 2, hello: { ts: 9, caps: ['pipes'], early: { tails } } });
		expect(handshake.early).toBeNull();
		expect(handshake.first.length).toBeLessThan(1024);
		expect(readFirst(handshake, RELAY_PROLOGUE_2).payload).toEqual({ device: 'Pixel', client: 'gjetr 0.11.0', mode: 'session', ts: 9, caps: ['pipes'] });
	});

	it('reads message 2: capabilities, the early status, the stale counter and the limits', () => {
		const handshake = new ClientHandshake({ ...base, protocol: 2, hello: { ts: 1, caps: [] } });
		const { responder } = readFirst(handshake, RELAY_PROLOGUE_2);
		const m2 = responder.writeMessage(
			utf8(
				JSON.stringify({
					relay: '1.1.0',
					device_id: 'd_0123456789ab',
					caps: ['pipes', 'call', 7],
					early: 'stale',
					ts: 1796341200999,
					limits: { pipes: 4, tails: 8, chunk: 32768 },
					later: 'ignored',
				}),
			),
		);
		const reply = handshake.readReply(m2);
		expect(reply.hello).toEqual({ relay: '1.1.0', deviceId: 'd_0123456789ab' });
		expect(reply.hello2).toEqual({
			relay: '1.1.0',
			deviceId: 'd_0123456789ab',
			caps: ['pipes', 'call'],
			early: 'stale',
			ts: 1796341200999,
			limits: { pipes: 4, tails: 8, chunk: 32768 },
		});
	});

	it('gives a relay that names nothing the defaults, and holds a chunk to what fits a message', () => {
		for (const [limits, expected] of [
			[undefined, RELAY_DEFAULT_LIMITS],
			[{ pipes: 99, tails: 2, chunk: 1 << 20 }, { pipes: 15, tails: 2, chunk: RELAY_BODY_MAX }],
			[{ pipes: -1, tails: 'x', chunk: 0 }, RELAY_DEFAULT_LIMITS],
		] as const) {
			const handshake = new ClientHandshake({ ...base, protocol: 2, hello: { ts: 1, caps: [] } });
			const { responder } = readFirst(handshake, RELAY_PROLOGUE_2);
			const reply = handshake.readReply(responder.writeMessage(utf8(JSON.stringify({ relay: '1.1.0', device_id: 'd', limits }))));
			expect(reply.hello2).toMatchObject({ caps: [], early: 'off', ts: 0, limits: expected });
		}
	});

	it('under protocol 1 message 2 has no protocol 2 reading', () => {
		const handshake = new ClientHandshake({ ...base });
		const { responder } = readFirst(handshake, RELAY_PROLOGUE);
		const reply = handshake.readReply(responder.writeMessage(utf8(JSON.stringify({ relay: '1.0.0', device_id: 'd' }))));
		expect(reply.hello2).toBeNull();
	});

	it('never gives the same ts twice, whatever the clock does', () => {
		const a = nextRelayTs(1000);
		const b = nextRelayTs(1000);
		const c = nextRelayTs(500);
		expect(b).toBeGreaterThan(a);
		expect(c).toBeGreaterThan(b);
		// What was kept from before a restart counts too.
		expect(nextRelayTs(0, c + 100)).toBe(c + 101);
		// And so does where the relay says its counter is.
		noteRelayTs(c + 5000);
		expect(nextRelayTs(0)).toBe(c + 5001);
	});
});

describe('protocol 2: transport messages', () => {
	it('writes a control message as type 0, flags, the header’s length little-endian, header, body', () => {
		const message = encodeControl({ t: 'pipe.open', pipe: 1 });
		const header = '{"t":"pipe.open","pipe":1}';
		expect([...message.subarray(0, 4)]).toEqual([0x00, 0x00, header.length, 0x00]);
		expect(text(message.subarray(4))).toBe(header);

		const long = encodeControl({ t: 'x', pad: 'p'.repeat(300) }, utf8('body'), RELAY_FLAG_DEFLATE);
		const hlen = long[2]! | (long[3]! << 8);
		expect(long[1]).toBe(RELAY_FLAG_DEFLATE);
		expect(hlen).toBeGreaterThan(255);
		expect(text(long.subarray(4 + hlen))).toBe('body');
	});

	it('reads back what it wrote', () => {
		const body = Uint8Array.from({ length: 1000 }, (_, i) => i & 0xff);
		const read = decodeRelayMessage(encodeControl({ t: 'tail.data', id: 1, start: 10, end: 1010, eof: true }, body, RELAY_FLAG_MORE));
		expect(read).toEqual({ kind: 'control', flags: RELAY_FLAG_MORE, header: { t: 'tail.data', id: 1, start: 10, end: 1010, eof: true }, body });
	});

	it('writes pipe n’s bytes behind the type byte 0x10 + n', () => {
		const message = encodePipe(3, utf8('hello\n'));
		expect(message[0]).toBe(0x13);
		expect(decodeRelayMessage(message)).toEqual({ kind: 'pipe', pipe: 3, data: utf8('hello\n') });
		expect(decodeRelayMessage(encodePipe(15, utf8('x'))).kind).toBe('pipe');
		expect(encodePipe(1, new Uint8Array(RELAY_PIPE_DATA_MAX)).length).toBe(NOISE_MAX_PLAINTEXT);
	});

	it('refuses what cannot be sent', () => {
		expect(() => encodePipe(0, utf8('x'))).toThrow(RelayWireError);
		expect(() => encodePipe(16, utf8('x'))).toThrow(RelayWireError);
		expect(() => encodePipe(1, new Uint8Array(0))).toThrow(RelayWireError);
		expect(() => encodePipe(1, new Uint8Array(RELAY_PIPE_DATA_MAX + 1))).toThrow(RelayWireError);
		expect(() => encodeControl({ t: 'x' }, new Uint8Array(NOISE_MAX_PLAINTEXT))).toThrow(RelayWireError);
	});

	it.each([
		['an empty message', new Uint8Array(0)],
		['an unknown type byte', Uint8Array.of(0x10, 1, 2)],
		['a type byte past the pipes', Uint8Array.of(0x20, 1)],
		['a pipe message without data', Uint8Array.of(0x11)],
		['a control message cut short', Uint8Array.of(0x00, 0x00, 0x05)],
		['a header longer than the message', Uint8Array.of(0x00, 0x00, 0x09, 0x00, 0x7b, 0x7d)],
		['a header of no length', Uint8Array.of(0x00, 0x00, 0x00, 0x00)],
		['a header that is not an object', Uint8Array.of(0x00, 0x00, 0x02, 0x00, 0x5b, 0x5d)],
		['a header without a name', Uint8Array.of(0x00, 0x00, 0x02, 0x00, 0x7b, 0x7d)],
	])('refuses %s', (_name, plain) => {
		expect(() => decodeRelayMessage(plain)).toThrow(RelayWireError);
	});

	it('splits a long body into parts that each repeat the header and count from 0', () => {
		const body = Uint8Array.from({ length: 2500 }, (_, i) => (i * 7) & 0xff);
		const parts = encodeControlParts({ t: 'call.result', id: 'l' }, body, 1000, RELAY_FLAG_DEFLATE).map(decodeRelayMessage);
		expect(parts.map((part) => (part.kind === 'control' ? [part.header, part.flags, part.body.length] : null))).toEqual([
			[{ t: 'call.result', id: 'l', part: 0 }, RELAY_FLAG_DEFLATE | RELAY_FLAG_MORE, 1000],
			[{ t: 'call.result', id: 'l', part: 1 }, RELAY_FLAG_DEFLATE | RELAY_FLAG_MORE, 1000],
			[{ t: 'call.result', id: 'l', part: 2 }, RELAY_FLAG_DEFLATE, 500],
		]);
		// A body that fits is one message, with no `part`.
		const one = encodeControlParts({ t: 'call.result', id: 'l' }, body, 4096).map(decodeRelayMessage);
		expect(one).toHaveLength(1);
		expect(one[0]).toMatchObject({ header: { t: 'call.result', id: 'l' }, flags: 0 });
	});
});

describe('protocol 2: deflate-raw', () => {
	const sample = utf8(JSON.stringify({ type: 'assistant', message: { content: 'the quick brown fox '.repeat(400) } }));

	it('inflates what a raw deflate wrote, as the relay’s compress/flate does', async () => {
		expect(canInflateRaw()).toBe(true);
		const packed = new Uint8Array(deflateRawSync(sample, { level: 5 }));
		expect(packed.length).toBeLessThan(sample.length / 4);
		expect(await inflateRaw(packed)).toEqual(sample);
	});

	it('deflates to what a raw inflate reads', async () => {
		expect(new Uint8Array(inflateRawSync(await deflateRaw(sample)))).toEqual(sample);
	});

	it('refuses a body that is not deflate, and one that inflates past the limit', async () => {
		await expect(inflateRaw(utf8('this is not deflate at all, not even close'))).rejects.toBeInstanceOf(RelayWireError);
		const bomb = new Uint8Array(deflateRawSync(new Uint8Array(1 << 20)));
		await expect(inflateRaw(bomb, 64 * 1024)).rejects.toThrow(/past 65536 bytes/);
	});
});
