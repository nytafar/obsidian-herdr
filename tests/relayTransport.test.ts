/**
 * The mobile transport's Noise layer (spec-relay-daemon, sections 1, 6 and
 * 8) against a relay in miniature built from the same Noise code in the
 * responder role: the handshake first, writes held until it finishes, hc's
 * stream in transport messages of at most 65,519 bytes and never an empty
 * one, and every close code read as what the phone does. Then the pairing
 * handshake, and the HcClient's retry hook the close codes drive.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HcClient } from '../src/hc/client';
import { RELAY_OPEN_TIMEOUT_MS, relayChunks, webSocketHcProcess, type HcWebSocketLike, type RelayClose } from '../src/hc/webSocketProcess';
import { generateKeyPair, HandshakeState, NOISE_MAX_PLAINTEXT, openTransport, sealTransport, type NoiseKeyPair, type TransportPair } from '../src/relay/noise';
import { pairWithRelay, PairError } from '../src/relay/pairing';
import { RELAY_PROLOGUE, RELAY_SUBPROTOCOL, type PairLink } from '../src/relay/protocol';
import { fakeSpawner, settle } from './fixtures/fakeHc';
import { needsPairing, relayRetryDelay } from '../src/mobile/relayState';

/** Timers the test fires by hand, in the `HcTimers` shape. */
function manualTimers() {
	const pending = new Map<number, { callback: () => void; ms: number }>();
	let next = 1;
	const timers = {
		set: (callback: () => void, ms: number): unknown => {
			const id = next++;
			pending.set(id, { callback, ms });
			return id;
		},
		clear: (handle: unknown): void => {
			pending.delete(handle as number);
		},
	};
	const fire = (ms?: number): void => {
		for (const [id, entry] of [...pending]) {
			if (ms !== undefined && entry.ms !== ms) continue;
			pending.delete(id);
			entry.callback();
		}
	};
	return { timers, fire, pending };
}

type Listener = (event: { data?: unknown; code?: number; reason?: string }) => void;

class FakeWebSocket implements HcWebSocketLike {
	static readonly instances: FakeWebSocket[] = [];
	readyState = 0;
	binaryType = 'blob';
	readonly sent: Uint8Array[] = [];
	readonly closes: { code?: number; reason?: string }[] = [];
	private readonly listeners = new Map<string, Listener[]>();

	constructor(
		readonly url: string,
		readonly protocols?: string | string[],
	) {
		FakeWebSocket.instances.push(this);
	}

	addEventListener(type: string, listener: Listener): void {
		this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
	}

	send(data: Uint8Array): void {
		if (this.readyState !== 1) throw new Error('not open');
		this.sent.push(new Uint8Array(data));
	}

	close(code?: number, reason?: string): void {
		this.closes.push({ code, reason });
		if (this.readyState < 2) this.readyState = 2;
	}

	emit(type: string, event: { data?: unknown; code?: number; reason?: string } = {}): void {
		if (type === 'open') this.readyState = 1;
		if (type === 'close') this.readyState = 3;
		for (const listener of this.listeners.get(type) ?? []) listener(event);
	}
}

const text = (value: string): Uint8Array => new TextEncoder().encode(value);
const buffer = (bytes: Uint8Array): ArrayBuffer =>
	bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;

/** The relay's half: reads message 1, answers, then speaks transport messages. */
class MiniRelay {
	readonly key: NoiseKeyPair = generateKeyPair();
	transport: TransportPair | null = null;
	payload: Record<string, string> | null = null;

	answer(socket: FakeWebSocket, psk?: Uint8Array): void {
		const responder = new HandshakeState({
			pattern: psk ? 'IKpsk2' : 'IK',
			initiator: false,
			prologue: RELAY_PROLOGUE,
			s: this.key,
			psk,
		});
		const m1 = socket.sent[0];
		if (!m1) throw new Error('no message 1');
		this.payload = JSON.parse(new TextDecoder().decode(responder.readMessage(m1))) as Record<string, string>;
		const m2 = responder.writeMessage(text(JSON.stringify({ relay: '1.0.0', device_id: 'd_0123456789ab' })));
		this.transport = responder.split();
		socket.emit('message', { data: buffer(m2) });
	}

	/** Every message the phone sent after message 1, decrypted. */
	read(socket: FakeWebSocket, from = 1): Uint8Array[] {
		const transport = this.transport;
		if (!transport) throw new Error('no handshake');
		return socket.sent.slice(from).map((message) => openTransport(transport.receive, message));
	}

	say(socket: FakeWebSocket, plain: Uint8Array): void {
		if (!this.transport) throw new Error('no handshake');
		socket.emit('message', { data: buffer(sealTransport(this.transport.send, plain)) });
	}
}

function paired() {
	FakeWebSocket.instances.length = 0;
	const relay = new MiniRelay();
	const device = generateKeyPair();
	const closes: RelayClose[] = [];
	const hellos: unknown[] = [];
	const process = webSocketHcProcess('wss://oma.example:18767/', {
		WebSocketImpl: FakeWebSocket,
		keys: { relayKey: relay.key.publicKey, device, deviceName: 'Pixel', client: 'gjetr 0.8.0' },
		onClose: (close) => closes.push(close),
		onHello: (hello) => hellos.push(hello),
	});
	const socket = FakeWebSocket.instances[0];
	if (!socket) throw new Error('no socket');
	const stdout: Uint8Array[] = [];
	const exits: { code: number | null; signal: string | null; error?: Error }[] = [];
	process.onStdout((chunk) => stdout.push(chunk));
	process.onExit((exit) => exits.push(exit));
	return { process, socket, relay, device, closes, hellos, stdout, exits };
}

describe('the paired relay transport', () => {
	it('offers the subprotocol and sends the IK message 1 with the session payload on open', () => {
		const { socket, relay } = paired();
		expect(socket.protocols).toEqual([RELAY_SUBPROTOCOL]);
		expect(socket.binaryType).toBe('arraybuffer');
		expect(socket.sent).toEqual([]);
		socket.emit('open');
		expect(socket.sent).toHaveLength(1);
		relay.answer(socket);
		expect(relay.payload).toEqual({ device: 'Pixel', client: 'gjetr 0.8.0', mode: 'session' });
	});

	it('holds writes until the handshake is done, then sends them encrypted, the hello first', () => {
		const { process, socket, relay, hellos } = paired();
		process.write(text('{"method":"hello"}\n'));
		socket.emit('open');
		process.write(text('second'));
		expect(socket.sent).toHaveLength(1);
		relay.answer(socket);
		expect(hellos).toEqual([{ relay: '1.0.0', deviceId: 'd_0123456789ab' }]);
		process.write(text('third'));
		expect(relay.read(socket).map((bytes) => new TextDecoder().decode(bytes))).toEqual([
			'{"method":"hello"}\n',
			'second',
			'third',
		]);
	});

	it('cuts a large write into messages of at most 65,519 bytes, in order', () => {
		const { process, socket, relay } = paired();
		socket.emit('open');
		relay.answer(socket);
		const big = Uint8Array.from({ length: NOISE_MAX_PLAINTEXT * 2 + 1 }, (_, i) => i & 0xff);
		process.write(big);
		const messages = socket.sent.slice(1);
		expect(messages.map((message) => message.length)).toEqual([65535, 65535, 17]);
		const plain = relay.read(socket);
		expect(plain.map((chunk) => chunk.length)).toEqual([NOISE_MAX_PLAINTEXT, NOISE_MAX_PLAINTEXT, 1]);
		const joined = new Uint8Array(big.length);
		let at = 0;
		for (const chunk of plain) {
			joined.set(chunk, at);
			at += chunk.length;
		}
		expect(joined).toEqual(big);
	});

	it('never sends an empty message', () => {
		const { process, socket, relay } = paired();
		process.write(new Uint8Array(0));
		socket.emit('open');
		relay.answer(socket);
		process.write(new Uint8Array(0));
		expect(socket.sent).toHaveLength(1);
		expect(relayChunks(new Uint8Array(0))).toEqual([]);
		expect(relayChunks(new Uint8Array(NOISE_MAX_PLAINTEXT)).map((c) => c.length)).toEqual([NOISE_MAX_PLAINTEXT]);
	});

	it('hands decrypted messages to stdout', () => {
		const { socket, relay, stdout } = paired();
		socket.emit('open');
		relay.answer(socket);
		relay.say(socket, text('frame one'));
		relay.say(socket, text('frame two'));
		expect(stdout.map((bytes) => new TextDecoder().decode(bytes))).toEqual(['frame one', 'frame two']);
	});

	it.each([
		['an empty transport message', (relay: MiniRelay, socket: FakeWebSocket) => relay.say(socket, new Uint8Array(0))],
		['a text message', (_relay: MiniRelay, socket: FakeWebSocket) => socket.emit('message', { data: 'hi' })],
		[
			'a message that does not decrypt',
			(_relay: MiniRelay, socket: FakeWebSocket) => socket.emit('message', { data: buffer(new Uint8Array(40)) }),
		],
	])('ends the session with 4400 on %s', (_name, send) => {
		const { socket, relay, closes, exits } = paired();
		socket.emit('open');
		relay.answer(socket);
		send(relay, socket);
		expect(socket.closes.at(-1)?.code).toBe(4400);
		expect(closes).toHaveLength(1);
		expect(closes[0]).toMatchObject({ code: 4400, kind: 'protocol-error', opened: true, handshaken: true, byUs: false });
		expect(exits).toHaveLength(1);
		expect(exits[0]?.code).toBe(4400);
		// The relay's own close afterwards changes nothing.
		socket.emit('close', { code: 4400 });
		expect(closes).toHaveLength(1);
	});

	it('refuses a reply that does not verify: not the relay the phone paired with', () => {
		const { socket, closes } = paired();
		socket.emit('open');
		const impostor = new MiniRelay();
		// Answers with a key the phone never pinned: it cannot read message 1 at all.
		expect(() => impostor.answer(socket)).toThrow();
		socket.emit('message', { data: buffer(new Uint8Array(48)) });
		expect(closes[0]?.kind).toBe('protocol-error');
		expect(closes[0]?.handshaken).toBe(false);
	});

	it.each([
		[4001, 'not-paired'],
		[4002, 'revoked'],
		[4003, 'invite-invalid'],
		[4010, 'hc-exited'],
		[4011, 'hc-missing'],
		[4020, 'shutting-down'],
		[4029, 'too-many'],
		[4400, 'protocol-error'],
		[1011, 'network'],
		[1006, 'network'],
	] as const)('reads close %i as %s and exits with the code', (code, kind) => {
		const { socket, closes, exits } = paired();
		socket.emit('open');
		socket.emit('close', { code, reason: 'why' });
		expect(closes).toEqual([{ code, kind, opened: true, handshaken: false, reason: 'why', byUs: false }]);
		expect(exits).toEqual([{ code, signal: null }]);
	});

	it('reads a close before the socket opened as the network, whatever its code', () => {
		const { socket, closes, exits } = paired();
		socket.emit('error');
		socket.emit('close', { code: 1006 });
		expect(closes).toEqual([{ code: null, kind: 'network', opened: false, handshaken: false, reason: 'could not connect', byUs: false }]);
		expect(exits[0]?.error?.message).toContain('could not connect');
	});

	it('a close of its own is a normal end, said as by us', () => {
		const { process, socket, relay, closes, exits } = paired();
		socket.emit('open');
		relay.answer(socket);
		process.end();
		expect(socket.closes).toEqual([{ code: 1000, reason: undefined }]);
		socket.emit('close', { code: 1000 });
		expect(closes[0]).toMatchObject({ kind: 'normal', byUs: true, handshaken: true });
		expect(exits).toEqual([{ code: 0, signal: null }]);
	});

	it('a kill before the handshake sends nothing, and the close is a normal exit', () => {
		const { process, socket, exits } = paired();
		process.write(text('hello'));
		process.kill();
		socket.emit('open');
		socket.emit('close', { code: 1005 });
		expect(socket.sent).toEqual([]);
		expect(exits).toEqual([{ code: 0, signal: null }]);
	});

	it('reports a constructor that throws as an exit with an error, after the caller listens', async () => {
		const exits: { error?: Error }[] = [];
		const process = webSocketHcProcess('not a url', {
			WebSocketImpl: class {
				constructor() {
					throw new SyntaxError('bad url');
				}
			} as unknown as typeof FakeWebSocket,
			keys: { relayKey: generateKeyPair().publicKey, device: generateKeyPair(), deviceName: 'Pixel', client: 'gjetr 0.8.0' },
		});
		process.onExit((exit) => exits.push(exit));
		expect(exits).toHaveLength(0);
		await Promise.resolve();
		expect(exits).toHaveLength(1);
		expect(exits[0]?.error?.message).toContain('bad url');
	});
});

describe('pairing with a relay', () => {
	function link(relay: MiniRelay, secret: Uint8Array): PairLink {
		return {
			url: 'wss://oma.example:18767/',
			relayKey: relay.key.publicKey,
			inviteSecret: secret,
			deviceName: 'Pixel',
			runtimeId: 'rt-1',
			hostLabel: 'oma',
			vaultPath: '',
			space: '',
		};
	}

	it('runs IKpsk2, confirms, and resolves with the device id the relay gave', async () => {
		FakeWebSocket.instances.length = 0;
		const relay = new MiniRelay();
		const secret = generateKeyPair().privateKey;
		const pairing = pairWithRelay(link(relay, secret), { client: 'gjetr 0.8.0', WebSocketImpl: FakeWebSocket });
		const socket = FakeWebSocket.instances[0]!;
		expect(socket.protocols).toEqual([RELAY_SUBPROTOCOL]);
		socket.emit('open');
		relay.answer(socket, secret);
		expect(relay.payload?.mode).toBe('pair');
		expect(relay.payload?.device).toBe('Pixel');
		const [confirm] = relay.read(socket);
		expect(JSON.parse(new TextDecoder().decode(confirm))).toEqual({ confirm: 'pair' });
		relay.say(socket, text(JSON.stringify({ paired: true, device_id: 'd_0123456789ab' })));
		socket.emit('close', { code: 1000 });
		const result = await pairing;
		expect(result.deviceId).toBe('d_0123456789ab');
		expect(result.relayVersion).toBe('1.0.0');
		expect(result.device.publicKey).toHaveLength(32);
	});

	it('a 4003 close is an expired link', async () => {
		FakeWebSocket.instances.length = 0;
		const relay = new MiniRelay();
		const pairing = pairWithRelay(link(relay, generateKeyPair().privateKey), {
			client: 'gjetr',
			WebSocketImpl: FakeWebSocket,
		});
		const socket = FakeWebSocket.instances[0]!;
		socket.emit('open');
		socket.emit('close', { code: 4003 });
		await expect(pairing).rejects.toMatchObject({ kind: 'invite-invalid', code: 4003 });
		await expect(pairing).rejects.toBeInstanceOf(PairError);
	});

	it('gives up after its timeout', async () => {
		FakeWebSocket.instances.length = 0;
		const { timers, fire } = manualTimers();
		const pairing = pairWithRelay(link(new MiniRelay(), generateKeyPair().privateKey), {
			client: 'gjetr',
			WebSocketImpl: FakeWebSocket,
			timers,
		});
		fire();
		await expect(pairing).rejects.toMatchObject({ kind: 'network' });
	});
});

describe('the hc client redial hook', () => {
	it('waits as the hook says, and stops on null until redial', async () => {
		const { spawn, cores } = fakeSpawner((core) => {
			core.handlers.set('events.subscribe', () => ({ seq: 1, channel: 1, terminals: [] }));
			core.handlers.set('doc.get', () => ({ value: { spaces: [] }, version: 1 }));
		});
		const { timers, fire, pending } = manualTimers();
		const answers: (number | null)[] = [10_000, null];
		const asked: number[] = [];
		const client = new HcClient({
			argv: ['relay'],
			spawn,
			timers,
			retryDelay: (backoff) => {
				asked.push(backoff);
				return answers.length > 0 ? (answers.shift() as number | null) : backoff;
			},
		});
		client.subscribe();
		await settle();
		expect(client.state).toBe('connected');
		cores[0]?.exit(4010);
		await settle();
		expect([...pending.values()].map((entry) => entry.ms)).toEqual([10_000]);
		fire(10_000);
		await settle();
		await settle();
		expect(client.state).toBe('connected');
		cores[1]?.exit(4002);
		await settle();
		expect(client.stopped).toBe(true);
		expect(pending.size).toBe(0);
		client.retryNow();
		expect(cores).toHaveLength(2);
		client.redial();
		await settle();
		await settle();
		expect(cores).toHaveLength(3);
		expect(client.state).toBe('connected');
		expect(client.stopped).toBe(false);
		expect(asked).toEqual([1000, 1000]);
		client.dispose();
	});
});

describe('the open timeout (WebKit bug 308073)', () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it('exits as a failed dial when the socket never opens, without waiting for a close event', () => {
		const { socket, closes, exits } = paired();
		vi.advanceTimersByTime(RELAY_OPEN_TIMEOUT_MS - 1);
		expect(exits).toEqual([]);
		vi.advanceTimersByTime(1);
		expect(socket.closes).toEqual([{ code: 1000, reason: undefined }]);
		expect(exits).toHaveLength(1);
		expect(exits[0]?.code).toBeNull();
		expect(exits[0]?.error?.message).toMatch(/could not connect .*timed out/);
		expect(closes).toEqual([
			expect.objectContaining({ code: null, kind: 'network', opened: false, handshaken: false, byUs: false }),
		]);
		// The close that may come late says nothing more.
		socket.emit('close', { code: 1006 });
		expect(exits).toHaveLength(1);
		expect(closes).toHaveLength(1);
		// A network close redials on the backoff; it does not ask to pair again.
		const kind = closes[0]?.kind ?? null;
		expect(needsPairing(kind)).toBe(false);
		expect(relayRetryDelay(kind, 1000, null)).toBe(1000);
	});

	it('exits the same way when the socket opens but the relay never answers the handshake', () => {
		const { socket, closes, exits } = paired();
		socket.emit('open');
		vi.advanceTimersByTime(RELAY_OPEN_TIMEOUT_MS);
		expect(exits).toHaveLength(1);
		expect(closes).toEqual([expect.objectContaining({ kind: 'network', opened: true, handshaken: false, byUs: false })]);
	});

	it('does not fire once the handshake is done', () => {
		const { socket, relay, closes, exits } = paired();
		socket.emit('open');
		relay.answer(socket);
		vi.advanceTimersByTime(RELAY_OPEN_TIMEOUT_MS * 3);
		expect(exits).toEqual([]);
		expect(closes).toEqual([]);
		expect(socket.closes).toEqual([]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('is cleared on kill and on a close', () => {
		const killed = paired();
		killed.process.kill();
		expect(vi.getTimerCount()).toBe(0);
		vi.advanceTimersByTime(RELAY_OPEN_TIMEOUT_MS);
		// A socket hung in CONNECTING sends no close event; the kill is the exit, once.
		expect(killed.exits).toEqual([{ code: 0, signal: null }]);
		expect(killed.closes).toEqual([
			{ code: null, kind: 'normal', opened: false, handshaken: false, reason: 'closed before it opened', byUs: true },
		]);
		expect(killed.socket.closes).toEqual([{ code: 1000, reason: undefined }]);
		killed.socket.emit('close', { code: 1006 });
		expect(killed.exits).toHaveLength(1);

		const refused = paired();
		refused.socket.emit('error');
		expect(refused.exits).toHaveLength(1);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('takes its length from the options', () => {
		const { exits } = (() => {
			FakeWebSocket.instances.length = 0;
			const device = generateKeyPair();
			const exits: unknown[] = [];
			const process = webSocketHcProcess('wss://oma.example:18767/', {
				WebSocketImpl: FakeWebSocket,
				keys: { relayKey: generateKeyPair().publicKey, device, deviceName: 'Pixel', client: 'gjetr 0.8.0' },
				openTimeoutMs: 500,
			});
			process.onExit((exit) => exits.push(exit));
			return { exits };
		})();
		vi.advanceTimersByTime(500);
		expect(exits).toHaveLength(1);
	});
});
