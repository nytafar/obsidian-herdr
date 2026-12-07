/**
 * A relay in miniature for the phone's side of protocol 2 (spec-relay-v2,
 * section 4), built from the plugin's own Noise code in the responder role:
 * a WebSocket fake whose subprotocol the test chooses, and a relay that
 * answers message 1, reads what the phone sends as control and pipe
 * messages, and says what a test tells it to. It can also be the relay from
 * before protocol 2, which selects `gjetr-relay.1` and passes bytes through.
 *
 * Nothing here runs by itself: a test emits `open`, lets the relay
 * {@link FakeRelay.answer answer}, and reads {@link FakeRelay.read}.
 */
import { deflateRawSync } from 'node:zlib';
import { generateKeyPair, HandshakeState, openTransport, sealTransport, type NoiseKeyPair, type TransportPair } from '../../src/relay/noise';
import {
	decodeRelayMessage,
	encodeControl,
	encodeControlParts,
	encodePipe,
	RELAY_FLAG_DEFLATE,
	RELAY_PROLOGUE,
	RELAY_PROLOGUE_2,
	RELAY_SUBPROTOCOL,
	RELAY_SUBPROTOCOL_2,
	type RelayHeader,
	type RelayMessage,
} from '../../src/relay/protocol';
import type { HcWebSocketLike } from '../../src/relay/socket';

type Listener = (event: { data?: unknown; code?: number; reason?: string }) => void;

const buffer = (bytes: Uint8Array): ArrayBuffer =>
	bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;

export const utf8 = (value: string): Uint8Array => new TextEncoder().encode(value);
export const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

/** Every socket the code under test opened, in order. Cleared by {@link resetSockets}. */
export const sockets: FakeSocket[] = [];

/** What a relay of each kind selects from what the phone offered. */
let select: (offered: readonly string[]) => string = (offered) =>
	offered.includes(RELAY_SUBPROTOCOL_2) ? RELAY_SUBPROTOCOL_2 : RELAY_SUBPROTOCOL;

/** New test: no sockets, and a relay that speaks protocol 2 (`legacy`: one from before it). */
export function resetSockets(options: { legacy?: boolean } = {}): void {
	sockets.length = 0;
	select = options.legacy
		? () => RELAY_SUBPROTOCOL
		: (offered) => (offered.includes(RELAY_SUBPROTOCOL_2) ? RELAY_SUBPROTOCOL_2 : RELAY_SUBPROTOCOL);
}

export class FakeSocket implements HcWebSocketLike {
	readyState = 0;
	binaryType = 'blob';
	protocol = '';
	/** What the socket says it still holds unsent; a test sets it to make the writer wait. */
	bufferedAmount = 0;
	readonly offered: readonly string[];
	readonly sent: Uint8Array[] = [];
	readonly closes: { code?: number; reason?: string }[] = [];
	private readonly listeners = new Map<string, Listener[]>();

	constructor(
		readonly url: string,
		protocols?: string | string[],
	) {
		this.offered = protocols === undefined ? [] : typeof protocols === 'string' ? [protocols] : protocols;
		sockets.push(this);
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
		if (type === 'open') {
			this.readyState = 1;
			this.protocol = select(this.offered);
		}
		if (type === 'close') this.readyState = 3;
		for (const listener of this.listeners.get(type) ?? []) listener(event);
	}
}

export interface FakeRelayReply {
	caps?: string[];
	early?: 'ok' | 'stale' | 'off';
	ts?: number;
	limits?: { pipes?: number; tails?: number; chunk?: number };
}

/** The relay's half of one socket. */
export class FakeRelay {
	transport: TransportPair | null = null;
	/** Message 1's payload, as the phone sent it. */
	hello: Record<string, unknown> | null = null;
	/** How far {@link read} has got in the socket's sent messages. */
	private readTo = 1;

	constructor(
		readonly socket: FakeSocket,
		readonly key: NoiseKeyPair,
	) {}

	/** Opens the socket and answers message 1 as the protocol the socket selected says. */
	answer(reply: FakeRelayReply = {}): this {
		if (this.socket.readyState === 0) this.socket.emit('open');
		const second = this.socket.protocol === RELAY_SUBPROTOCOL_2;
		const responder = new HandshakeState({
			pattern: 'IK',
			initiator: false,
			prologue: second ? RELAY_PROLOGUE_2 : RELAY_PROLOGUE,
			s: this.key,
		});
		const m1 = this.socket.sent[0];
		if (!m1) throw new Error('no message 1');
		this.hello = JSON.parse(text(responder.readMessage(m1))) as Record<string, unknown>;
		const payload = second
			? {
					relay: '1.1.0',
					device_id: 'd_0123456789ab',
					caps: reply.caps ?? ['pipes', 'early', 'call', 'tail', 'z.deflate-raw'],
					early: reply.early ?? (this.hello.early ? 'ok' : 'off'),
					...(reply.ts === undefined ? {} : { ts: reply.ts }),
					limits: { pipes: 4, tails: 8, chunk: 32768, ...reply.limits },
				}
			: { relay: '1.0.0', device_id: 'd_0123456789ab' };
		const m2 = responder.writeMessage(utf8(JSON.stringify(payload)));
		this.transport = responder.split();
		this.socket.emit('message', { data: buffer(m2) });
		return this;
	}

	/** The plaintext of every transport message the phone sent since the last call. */
	plain(): Uint8Array[] {
		const transport = this.transport;
		if (!transport) throw new Error('no handshake');
		const out = this.socket.sent.slice(this.readTo).map((message) => openTransport(transport.receive, message));
		this.readTo = this.socket.sent.length;
		return out;
	}

	/** What the phone sent since the last call, read as protocol 2. */
	read(): RelayMessage[] {
		return this.plain().map(decodeRelayMessage);
	}

	/** The same, as short text: `pipe.open 1`, `pipe 1: hello`, `tail.open {…}`. */
	said(): string[] {
		return this.read().map((message) => {
			if (message.kind === 'pipe') return `pipe ${message.pipe}: ${text(message.data)}`;
			const { t, ...rest } = message.header;
			return Object.keys(rest).length === 0 ? t : `${t} ${JSON.stringify(rest)}`;
		});
	}

	/** One transport message to the phone, as it is. */
	say(plain: Uint8Array): void {
		if (!this.transport) throw new Error('no handshake');
		this.socket.emit('message', { data: buffer(sealTransport(this.transport.send, plain)) });
	}

	/** A control message; `deflate` compresses the body as the relay does, `chunk` splits it into parts. */
	control(header: RelayHeader, body: Uint8Array = new Uint8Array(0), options: { deflate?: boolean; chunk?: number } = {}): void {
		const sent = options.deflate ? new Uint8Array(deflateRawSync(body)) : body;
		const flags = options.deflate ? RELAY_FLAG_DEFLATE : 0;
		if (options.chunk === undefined) this.say(encodeControl(header, sent, flags));
		else for (const part of encodeControlParts(header, sent, options.chunk, flags)) this.say(part);
	}

	/** Bytes of a pipe, an `hc connect`'s stdout. */
	pipe(n: number, data: Uint8Array | string): void {
		this.say(encodePipe(n, typeof data === 'string' ? utf8(data) : data));
	}

	/** The relay closes the socket. */
	close(code: number, reason = ''): void {
		this.socket.emit('close', { code, reason });
	}
}

/** A relay key and a device key, and the session keys the phone dials with. */
export function pairedKeys(): { relayKey: NoiseKeyPair; keys: { relayKey: Uint8Array; device: NoiseKeyPair; deviceName: string; client: string } } {
	const relayKey = generateKeyPair();
	return { relayKey, keys: { relayKey: relayKey.publicKey, device: generateKeyPair(), deviceName: 'Pixel', client: 'gjetr test' } };
}

/** Lets promise callbacks and the inflate streams run. */
export async function settle(times = 6): Promise<void> {
	for (let i = 0; i < times; i++) await new Promise<void>((done) => setImmediate(done));
}
