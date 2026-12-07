/**
 * The phone's side of the `gjetr-relay` wire protocol: the subprotocols, the
 * prologues, the close codes, the pairing link, and the client half of both
 * handshakes (spec-relay-daemon, sections 1, 3 and 8, for protocol 1).
 *
 * Protocol 2 (spec-relay-v2, sections 3 and 4) is at the end of this file:
 * what rides in message 1, the relay's answer, and the codec of a transport
 * message, which is either a control message or bytes of one hc pipe. The
 * socket that speaks it is `./socket.ts`, what runs on it `./mux.ts`.
 *
 * The Go relay in `relay/` is the other half; CI runs them against each other.
 *
 * Shared by both halves (ADR-0012): no `node:*`, no `Buffer`.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import {
	HandshakeState,
	NOISE_MAX_PLAINTEXT,
	NoiseError,
	type NoiseKeyPair,
	type TransportPair,
	openTransport,
	sealTransport,
} from './noise';

/** Offered in `new WebSocket(url, [RELAY_SUBPROTOCOL])`; the relay accepts only versions it speaks. */
export const RELAY_SUBPROTOCOL = 'gjetr-relay.1';
/** Protocol 2's subprotocol (spec-relay-v2, section 3), offered before {@link RELAY_SUBPROTOCOL}. */
export const RELAY_SUBPROTOCOL_2 = 'gjetr-relay.2';
/** Protocol versions this client speaks, as `/status` lists them. */
export const RELAY_PROTOCOLS: readonly number[] = [1, 2];
/** A protocol version of the relay's wire. */
export type RelayProtocol = 1 | 2;

/** `gjetr-relay/1`, a space, the subprotocol: a downgrade fails the handshake. */
export const RELAY_PROLOGUE: Uint8Array = new TextEncoder().encode(`gjetr-relay/1 ${RELAY_SUBPROTOCOL}`);
/** Protocol 2's prologue, built the same way. */
export const RELAY_PROLOGUE_2: Uint8Array = new TextEncoder().encode(`gjetr-relay/2 ${RELAY_SUBPROTOCOL_2}`);

/** The subprotocol name of a version. */
export function relaySubprotocol(protocol: RelayProtocol): string {
	return protocol === 2 ? RELAY_SUBPROTOCOL_2 : RELAY_SUBPROTOCOL;
}

/**
 * The version a socket's `protocol` names once it has opened. Anything but
 * protocol 2's name is protocol 1: a relay from before protocol 2 selects
 * `gjetr-relay.1`, and a socket that names none is treated the same.
 */
export function relayProtocolOf(selected: string | null | undefined): RelayProtocol {
	return selected === RELAY_SUBPROTOCOL_2 ? 2 : 1;
}

/** What the relay's close code means (spec section 1, "Close codes"). */
export const RELAY_CLOSE = {
	normal: 1000,
	notPaired: 4001,
	revoked: 4002,
	inviteInvalid: 4003,
	hcExited: 4010,
	hcMissing: 4011,
	shuttingDown: 4020,
	tooMany: 4029,
	/** Protocol 2: a newer socket from this device took this one's place. */
	replaced: 4030,
	/** In `pipe.closed` only: a Codex pipe's App Server closed the connection, or stopped reading. */
	codexEnded: 4012,
	/** In `pipe.closed` only: the relay could not verify what `codex.open` named; `kind` says why. */
	codexRefused: 4013,
	protocolError: 4400,
} as const;

/** How the phone reacts to a close (spec section 1's table). */
export type RelayCloseKind =
	| 'normal'
	| 'not-paired'
	| 'revoked'
	| 'invite-invalid'
	| 'hc-exited'
	| 'hc-missing'
	| 'shutting-down'
	| 'too-many'
	/** 4030 that this phone did not cause: another connection with its key took over. */
	| 'replaced'
	/**
	 * Never a close code of its own: the socket ended because this phone
	 * opened a newer one in its place (`./session.ts`), so whatever rode on
	 * it starts again at once, on the new one.
	 */
	| 'moved'
	| 'protocol-error'
	| 'network';

export function relayCloseKind(code: number | null | undefined): RelayCloseKind {
	switch (code) {
		case RELAY_CLOSE.normal:
			return 'normal';
		case RELAY_CLOSE.notPaired:
			return 'not-paired';
		case RELAY_CLOSE.revoked:
			return 'revoked';
		case RELAY_CLOSE.inviteInvalid:
			return 'invite-invalid';
		case RELAY_CLOSE.hcExited:
			return 'hc-exited';
		case RELAY_CLOSE.hcMissing:
			return 'hc-missing';
		case RELAY_CLOSE.shuttingDown:
			return 'shutting-down';
		case RELAY_CLOSE.tooMany:
			return 'too-many';
		case RELAY_CLOSE.replaced:
			return 'replaced';
		case RELAY_CLOSE.protocolError:
			return 'protocol-error';
		default:
			return 'network';
	}
}

/** Whether a redial can help: not for a key the relay refuses, nor for a spent invite. */
export function relayCloseRetries(kind: RelayCloseKind): boolean {
	return kind !== 'not-paired' && kind !== 'revoked' && kind !== 'invite-invalid';
}

// --- base64url, no padding, without `Buffer` ---

const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

export function base64urlEncode(bytes: Uint8Array): string {
	let out = '';
	let i = 0;
	for (; i + 2 < bytes.length; i += 3) {
		const n = ((bytes[i] as number) << 16) | ((bytes[i + 1] as number) << 8) | (bytes[i + 2] as number);
		out += B64URL[(n >> 18) & 63]! + B64URL[(n >> 12) & 63]! + B64URL[(n >> 6) & 63]! + B64URL[n & 63]!;
	}
	const rest = bytes.length - i;
	if (rest === 1) {
		const n = (bytes[i] as number) << 16;
		out += B64URL[(n >> 18) & 63]! + B64URL[(n >> 12) & 63]!;
	} else if (rest === 2) {
		const n = ((bytes[i] as number) << 16) | ((bytes[i + 1] as number) << 8);
		out += B64URL[(n >> 18) & 63]! + B64URL[(n >> 12) & 63]! + B64URL[(n >> 6) & 63]!;
	}
	return out;
}

/** Null when `text` is not canonical unpadded base64url. */
export function base64urlDecode(text: string): Uint8Array | null {
	if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) return null;
	const out = new Uint8Array(Math.floor((text.length * 3) / 4));
	let bits = 0;
	let value = 0;
	let index = 0;
	for (const char of text) {
		value = ((value << 6) | B64URL.indexOf(char)) & 0xffff;
		bits += 6;
		if (bits >= 8) {
			bits -= 8;
			out[index++] = (value >> bits) & 0xff;
		}
	}
	// Leftover bits must be zero, or two strings would decode to one key.
	if ((value & ((1 << bits) - 1)) !== 0) return null;
	return out;
}

/** A 32-byte key from base64url; null when it is anything else. */
export function decodeKey(text: string): Uint8Array | null {
	const bytes = base64urlDecode(text);
	return bytes && bytes.length === 32 ? bytes : null;
}

/** The invite's public id: base64url(SHA-256(secret)), first 22 characters (16 bytes). */
export function inviteId(secret: Uint8Array): string {
	return base64urlEncode(sha256(secret)).slice(0, 22);
}

// --- the pairing link ---

/** `obsidian://gjetr-pair?…`, as `registerObsidianProtocolHandler` hands it over. */
export const PAIR_ACTION = 'gjetr-pair';

export interface PairLink {
	/** The relay's WebSocket URL, `wss://…/`. */
	url: string;
	relayKey: Uint8Array;
	inviteSecret: Uint8Array;
	deviceName: string;
	/** The runtime the pairing belongs to; empty when the link names none. */
	runtimeId: string;
	hostLabel: string;
	/**
	 * The vault's folder on the host (ADR-0015), for a phone without the
	 * vault's synced settings; empty when the link names none.
	 */
	vaultPath: string;
	/** The herdr-core space of this vault on the host; empty when the link names none. */
	space: string;
}

/** A host fact from a link: trimmed, empty when too long or holding control characters. */
function hostFact(value: string | undefined, max: number): string {
	const text = (value ?? '').trim();
	// eslint-disable-next-line no-control-regex -- control characters are what this refuses
	return text.length > max || /[\u0000-\u001f\u007f]/.test(text) ? '' : text;
}

/**
 * The link with the host facts the desktop knows added (ADR-0015): `p`, the
 * vault's folder on the host, and `w`, the space. Added by the desktop rather
 * than passed to `gjetr-relay pair`, so a relay from before these flags
 * makes a link that carries them too. A field the link already has, or an
 * empty value, is left alone.
 */
export function withHostFacts(link: string, facts: { vaultPath: string; space: string }): string {
	const esc = (value: string): string => encodeURIComponent(value);
	let out = link;
	const has = (key: string): boolean => new RegExp(`[?&]${key}=`).test(out);
	if (facts.vaultPath.trim() && !has('p')) out += `&p=${esc(facts.vaultPath.trim())}`;
	if (facts.space.trim() && !has('w')) out += `&w=${esc(facts.space.trim())}`;
	return out;
}

/**
 * Reads a pairing link's parameters (the record Obsidian passes the protocol
 * handler, or a URL's query as an object). Null when anything is missing or
 * malformed; a link of another version is refused, never guessed at.
 */
export function parsePairLink(params: Readonly<Record<string, string | undefined>>): PairLink | null {
	if (params.v !== '1') return null;
	const url = params.u ?? '';
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return null;
	}
	// `wss://` only: the relay is reached through `tailscale serve`. Plain
	// `ws://` is for a relay on this machine (tests, development).
	if (parsed.protocol !== 'wss:' && !(parsed.protocol === 'ws:' && isLoopbackHost(parsed.hostname))) return null;
	const relayKey = decodeKey(params.k ?? '');
	const inviteSecret = decodeKey(params.s ?? '');
	const deviceName = (params.n ?? '').trim();
	if (!relayKey || !inviteSecret || deviceName.length === 0) return null;
	return {
		url: parsed.toString(),
		relayKey,
		inviteSecret,
		deviceName: deviceName.slice(0, 64),
		runtimeId: (params.r ?? '').trim(),
		hostLabel: (params.h ?? '').trim() || parsed.hostname,
		vaultPath: hostFact(params.p, 1024),
		space: hostFact(params.w, 128),
	};
}

function isLoopbackHost(host: string): boolean {
	return host === 'localhost' || host === '[::1]' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host);
}

/**
 * A short fingerprint of a relay's public key, shown on the desktop beside
 * the pairing code and on the phone before it pairs, so the two can be
 * compared: the first 8 hex digits of its SHA-256, as `1a2b 3c4d`.
 */
export function relayFingerprint(key: Uint8Array): string {
	const hex = Array.from(sha256(key).subarray(0, 4), (byte) => byte.toString(16).padStart(2, '0')).join('');
	return `${hex.slice(0, 4)} ${hex.slice(4)}`;
}

/** Reads a whole `obsidian://gjetr-pair?…` link, as text pasted by hand. */
export function parsePairLinkText(text: string): PairLink | null {
	let parsed: URL;
	try {
		parsed = new URL(text.trim());
	} catch {
		return null;
	}
	if (parsed.protocol !== 'obsidian:') return null;
	// `obsidian://gjetr-pair?…`: the action is the host, or the path on some parsers.
	const action = (parsed.hostname || parsed.pathname.replace(/^\/+/, '')).toLowerCase();
	if (action !== PAIR_ACTION) return null;
	const params: Record<string, string> = {};
	parsed.searchParams.forEach((value, key) => {
		params[key] = value;
	});
	return parsePairLink(params);
}

// --- the client's handshake ---

export type RelayMode = 'session' | 'pair';

/** What the relay's reply (message 2) says. */
export interface RelayHello {
	relay: string;
	deviceId: string;
}

/** A read-only core call that rides in message 1 (spec-relay-v2, 4.1). */
export interface RelayEarlyCall {
	id: string;
	method: 'terminal.list' | 'doc.get' | 'server.status';
	params?: Record<string, unknown>;
}

/** A transcript cursor: where the phone's copy of a file ends, or just the window it wants. */
export interface RelayTailRequest {
	/** The tail's number on this socket, the phone's choice; positive. */
	id: number;
	path: string;
	/** The fingerprint of the file the phone holds; absent when it holds none. */
	epoch?: string;
	/** The byte the phone's copy ends at; goes with {@link epoch}. */
	offset?: number;
	/** How many bytes of the newest lines to send when the cursor does not fit. */
	window: number;
	/** Also send the unterminated last line as it changes. */
	partial?: boolean;
}

/** What rides in the payload of message 1 under protocol 2: reads that are safe to repeat. */
export interface RelayEarly {
	calls?: readonly RelayEarlyCall[];
	tails?: readonly RelayTailRequest[];
	/**
	 * A hint to start that many `hc connect` children at once. The relay
	 * ignores it since the spawn was measured at under 2 ms; this build never
	 * sends it.
	 */
	pipes?: number;
}

/** Protocol 2's part of message 1. */
export interface RelayHelloRequest {
	/** The phone's clock in milliseconds, greater than any it sent before ({@link nextRelayTs}). */
	ts: number;
	caps: readonly string[];
	early?: RelayEarly;
}

/** What the relay did with the early block: ran it, refused it as a replay, or has it turned off. */
export type RelayEarlyStatus = 'ok' | 'stale' | 'off';

/** The relay's limits for one socket. */
export interface RelayLimits {
	pipes: number;
	tails: number;
	/** The most body bytes one message of a stream carries. */
	chunk: number;
}

/** Message 2 under protocol 2. A field the relay left out has its default. */
export interface RelayHello2 extends RelayHello {
	caps: readonly string[];
	early: RelayEarlyStatus;
	/** With `stale`: the greatest `ts` the relay has accepted from this device; 0 otherwise. */
	ts: number;
	limits: RelayLimits;
}

/** The limits of a relay that names none (spec-relay-v2, 4.1). */
export const RELAY_DEFAULT_LIMITS: RelayLimits = { pipes: 4, tails: 8, chunk: 32 * 1024 };

/** The capabilities of protocol 2 this client knows (section 3: everything inside it is by capability). */
export const RELAY_CAP = {
	pipes: 'pipes',
	/** `tail.*`, `file.read` and `file.list`. */
	tail: 'tail',
	early: 'early',
	/** A read-only core call outside message 1 (`call`). */
	call: 'call',
	deflate: 'z.deflate-raw',
	/** `codex.open`: a pipe to a managed Codex App Server the relay verified on its own core. */
	codex: 'codex',
} as const;

/**
 * The most JSON a message 1 payload may hold: a Noise message is 65,535
 * bytes, and message 1 spends 96 of them on the keys and the tags. An early
 * block that would not fit is left out, never cut.
 */
export const RELAY_HELLO_MAX = 60_000;

let lastTs = 0;

/**
 * The `ts` of the next message 1: this device's clock, and never a value it
 * gave before, so the relay can tell a replayed message 1 from a new one.
 * `previous` is the last value kept across restarts, when the caller keeps one.
 */
export function nextRelayTs(now: number = Date.now(), previous: number = 0): number {
	lastTs = Math.max(Math.floor(now), lastTs + 1, Math.floor(previous) + 1);
	return lastTs;
}

/**
 * The relay said where its counter is (a `stale` answer carries it): the
 * next `ts` is greater, so a phone whose clock went backwards, or whose
 * storage was wiped, is stale once and not for ever.
 */
export function noteRelayTs(accepted: number): void {
	if (Number.isFinite(accepted) && accepted > lastTs) lastTs = Math.floor(accepted);
}

export interface ClientHandshakeOptions {
	mode: RelayMode;
	relayKey: Uint8Array;
	device: NoiseKeyPair;
	deviceName: string;
	/** `gjetr <version>`. */
	client: string;
	/** Pairing only: the invite secret from the link, the PSK. */
	inviteSecret?: Uint8Array;
	/** The protocol the relay selected; 1 when left out. It picks the prologue. */
	protocol?: RelayProtocol;
	/** Protocol 2 sessions only: the clock, the capabilities and the early block. */
	hello?: RelayHelloRequest;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

function jsonBytes(value: unknown): Uint8Array {
	return encoder.encode(JSON.stringify(value));
}

function parseJsonObject(bytes: Uint8Array): Record<string, unknown> {
	let value: unknown;
	try {
		value = JSON.parse(decoder.decode(bytes));
	} catch {
		throw new NoiseError('the relay sent a payload that is not JSON');
	}
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		throw new NoiseError('the relay sent a payload that is not a JSON object');
	}
	return value as Record<string, unknown>;
}

/**
 * The client half of one handshake: {@link first} is message 1, then
 * {@link readReply} takes message 2 and returns the transport keys. A pairing
 * continues with {@link pairConfirmation} and {@link readPaired}.
 */
export class ClientHandshake {
	private readonly state: HandshakeState;
	readonly first: Uint8Array;
	/** Whether this handshake runs under protocol 2. */
	private readonly second: boolean;
	/** The early block message 1 carried; null when it carried none, or it would not fit. */
	readonly early: RelayEarly | null;

	constructor(options: ClientHandshakeOptions) {
		const pairing = options.mode === 'pair';
		if (pairing && !options.inviteSecret) throw new NoiseError('pairing needs the invite secret');
		this.second = options.protocol === 2;
		this.state = new HandshakeState({
			pattern: pairing ? 'IKpsk2' : 'IK',
			initiator: true,
			prologue: this.second ? RELAY_PROLOGUE_2 : RELAY_PROLOGUE,
			s: options.device,
			rs: options.relayKey,
			psk: pairing ? options.inviteSecret : undefined,
		});
		const payload: Record<string, unknown> = {
			device: options.deviceName,
			client: options.client,
			mode: options.mode,
		};
		if (pairing && options.inviteSecret) payload.invite = inviteId(options.inviteSecret);
		let bytes = jsonBytes(payload);
		let early: RelayEarly | null = null;
		// Protocol 1's payload, and a pairing's, stay exactly what they were.
		if (this.second && !pairing && options.hello) {
			const hello = options.hello;
			const base = { ...payload, ts: hello.ts, caps: [...hello.caps] };
			bytes = jsonBytes(base);
			if (hello.early) {
				const withEarly = jsonBytes({ ...base, early: hello.early });
				if (withEarly.length <= RELAY_HELLO_MAX) {
					bytes = withEarly;
					early = hello.early;
				}
			}
		}
		this.early = early;
		this.first = this.state.writeMessage(bytes);
	}

	/**
	 * Message 2: proves the relay holds the pinned key (and, pairing, the
	 * invite secret). `hello2` is its protocol 2 reading, null under protocol 1.
	 */
	readReply(message: Uint8Array): { hello: RelayHello; hello2: RelayHello2 | null; transport: TransportPair } {
		const payload = parseJsonObject(this.state.readMessage(message));
		const relay = typeof payload.relay === 'string' ? payload.relay : '';
		const deviceId = typeof payload.device_id === 'string' ? payload.device_id : '';
		const hello: RelayHello = { relay, deviceId };
		return { hello, hello2: this.second ? readHello2(hello, payload) : null, transport: this.state.split() };
	}
}

function positive(value: unknown, fallback: number): number {
	return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

/** Message 2's protocol 2 fields, each with its default when the relay left it out. */
function readHello2(hello: RelayHello, payload: Record<string, unknown>): RelayHello2 {
	const caps = Array.isArray(payload.caps) ? payload.caps.filter((cap): cap is string => typeof cap === 'string') : [];
	const early: RelayEarlyStatus = payload.early === 'ok' || payload.early === 'stale' ? payload.early : 'off';
	const raw = typeof payload.limits === 'object' && payload.limits !== null ? (payload.limits as Record<string, unknown>) : {};
	return {
		...hello,
		caps,
		early,
		ts: typeof payload.ts === 'number' && Number.isFinite(payload.ts) ? payload.ts : 0,
		limits: {
			pipes: Math.min(positive(raw.pipes, RELAY_DEFAULT_LIMITS.pipes), RELAY_PIPE_MAX),
			tails: positive(raw.tails, RELAY_DEFAULT_LIMITS.tails),
			chunk: Math.min(positive(raw.chunk, RELAY_DEFAULT_LIMITS.chunk), RELAY_BODY_MAX),
		},
	};
}

/** The one transport message that ends a pairing on the phone's side. */
export function pairConfirmation(transport: TransportPair): Uint8Array {
	return sealTransport(transport.send, jsonBytes({ confirm: 'pair' }));
}

/** The relay's answer to the confirmation; throws unless it says the device is paired. */
export function readPaired(transport: TransportPair, message: Uint8Array): { deviceId: string } {
	const payload = parseJsonObject(openTransport(transport.receive, message));
	if (payload.paired !== true || typeof payload.device_id !== 'string' || payload.device_id.length === 0) {
		throw new NoiseError('the relay did not confirm the pairing');
	}
	return { deviceId: payload.device_id };
}

// --- protocol 2: transport messages (spec-relay-v2, 4.2) ---

/** The type byte of a control message. */
export const RELAY_CONTROL = 0x00;
/** A pipe's data has the type byte `RELAY_PIPE_BASE + n`, for pipe 1 to {@link RELAY_PIPE_MAX}. */
export const RELAY_PIPE_BASE = 0x10;
export const RELAY_PIPE_MAX = 15;
/** Control flag: the body is `deflate-raw`. */
export const RELAY_FLAG_DEFLATE = 0x01;
/** Control flag: the body continues in the next control message of the same stream. */
export const RELAY_FLAG_MORE = 0x02;
/** The type byte, the flags and the header's length. */
const CONTROL_PREFIX = 4;
/** The most a control message's header and body may take together. */
export const RELAY_CONTROL_MAX = NOISE_MAX_PLAINTEXT - CONTROL_PREFIX;
/** The most bytes of a pipe one message carries. */
export const RELAY_PIPE_DATA_MAX = NOISE_MAX_PLAINTEXT - 1;
/** The most body one message carries whatever the relay's `chunk` says: it must fit beside a header. */
export const RELAY_BODY_MAX = 60 * 1024;

/** A control message's header: `t` names it, the rest are its fields. Unknown fields are ignored. */
export type RelayHeader = Record<string, unknown> & { t: string };

/** One transport message under protocol 2, read. */
export type RelayMessage =
	| { kind: 'control'; flags: number; header: RelayHeader; body: Uint8Array }
	| { kind: 'pipe'; pipe: number; data: Uint8Array };

/** A transport message that is not protocol 2: the session ends with 4400. */
export class RelayWireError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'RelayWireError';
	}
}

const EMPTY = new Uint8Array(0);

/** One control message as the plaintext of a transport message. */
export function encodeControl(header: RelayHeader, body: Uint8Array = EMPTY, flags = 0): Uint8Array {
	const head = jsonBytes(header);
	if (head.length > 0xffff || head.length + body.length > RELAY_CONTROL_MAX) {
		throw new RelayWireError(`a ${header.t} message of ${head.length + body.length} bytes does not fit one transport message`);
	}
	const out = new Uint8Array(CONTROL_PREFIX + head.length + body.length);
	out[0] = RELAY_CONTROL;
	out[1] = flags & 0xff;
	out[2] = head.length & 0xff;
	out[3] = head.length >> 8;
	out.set(head, CONTROL_PREFIX);
	out.set(body, CONTROL_PREFIX + head.length);
	return out;
}

/**
 * A control message whose body may be longer than one message carries: cut
 * into parts of at most `chunk` bytes, each with the whole header and `part`
 * counting from 0, every part but the last flagged {@link RELAY_FLAG_MORE}.
 * A body that fits is one message without `part`. `flags` (the deflate bit,
 * for a body compressed whole before the cut) is on every part.
 */
export function encodeControlParts(header: RelayHeader, body: Uint8Array, chunk: number, flags = 0): Uint8Array[] {
	const size = Math.max(1, Math.min(chunk, RELAY_BODY_MAX));
	if (body.length <= size) return [encodeControl(header, body, flags)];
	const parts: Uint8Array[] = [];
	for (let at = 0, part = 0; at < body.length; at += size, part++) {
		const last = at + size >= body.length;
		parts.push(
			encodeControl({ ...header, part }, body.subarray(at, Math.min(at + size, body.length)), last ? flags : flags | RELAY_FLAG_MORE),
		);
	}
	return parts;
}

/** Bytes of pipe `pipe` as the plaintext of a transport message; at most {@link RELAY_PIPE_DATA_MAX} of them. */
export function encodePipe(pipe: number, data: Uint8Array): Uint8Array {
	if (!Number.isInteger(pipe) || pipe < 1 || pipe > RELAY_PIPE_MAX) throw new RelayWireError(`there is no pipe ${pipe}`);
	if (data.length === 0 || data.length > RELAY_PIPE_DATA_MAX) {
		throw new RelayWireError(`${data.length} bytes of a pipe do not fit one transport message`);
	}
	const out = new Uint8Array(1 + data.length);
	out[0] = RELAY_PIPE_BASE + pipe;
	out.set(data, 1);
	return out;
}

/** Reads the plaintext of one transport message; throws {@link RelayWireError} on anything else. */
export function decodeRelayMessage(plain: Uint8Array): RelayMessage {
	if (plain.length === 0) throw new RelayWireError('an empty message');
	const type = plain[0] as number;
	if (type > RELAY_PIPE_BASE && type <= RELAY_PIPE_BASE + RELAY_PIPE_MAX) {
		if (plain.length === 1) throw new RelayWireError('a pipe message without data');
		return { kind: 'pipe', pipe: type - RELAY_PIPE_BASE, data: plain.subarray(1) };
	}
	if (type !== RELAY_CONTROL) throw new RelayWireError(`an unknown message type 0x${type.toString(16)}`);
	if (plain.length < CONTROL_PREFIX) throw new RelayWireError('a control message cut short');
	const flags = plain[1] as number;
	const hlen = (plain[2] as number) | ((plain[3] as number) << 8);
	if (CONTROL_PREFIX + hlen > plain.length) throw new RelayWireError('a control header longer than its message');
	let header: Record<string, unknown>;
	try {
		header = parseJsonObject(plain.subarray(CONTROL_PREFIX, CONTROL_PREFIX + hlen));
	} catch {
		throw new RelayWireError('a control header that is not a JSON object');
	}
	if (typeof header.t !== 'string' || header.t.length === 0) throw new RelayWireError('a control message without a name');
	return { kind: 'control', flags, header: header as RelayHeader, body: plain.subarray(CONTROL_PREFIX + hlen) };
}

// --- protocol 2: compression (4.2: `deflate-raw`, one message or one split body at a time) ---

type StreamCtor = new (format: string) => {
	readable: ReadableStream<Uint8Array>;
	writable: WritableStream<Uint8Array>;
};

/** The host's own stream, read when asked for: an older WebView has neither. */
function streamCtor(name: 'DecompressionStream' | 'CompressionStream'): StreamCtor | null {
	if (name === 'DecompressionStream') {
		return typeof DecompressionStream === 'function' ? (DecompressionStream as unknown as StreamCtor) : null;
	}
	return typeof CompressionStream === 'function' ? (CompressionStream as unknown as StreamCtor) : null;
}

/**
 * Whether this WebView inflates `deflate-raw` natively. The capability is
 * offered only then: a relay never compresses for a phone that cannot.
 */
export function canInflateRaw(): boolean {
	const ctor = streamCtor('DecompressionStream');
	if (!ctor) return false;
	try {
		new ctor('deflate-raw');
		return true;
	} catch {
		return false;
	}
}

async function throughStream(ctor: StreamCtor, data: Uint8Array, max: number): Promise<Uint8Array> {
	const stream = new ctor('deflate-raw');
	const writer = stream.writable.getWriter();
	// A write that fails shows on the read side; left unhandled here it would only be noise.
	void writer.write(data).catch(() => undefined);
	void writer.close().catch(() => undefined);
	const reader = stream.readable.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.length;
		if (total > max) {
			void reader.cancel().catch(() => undefined);
			throw new RelayWireError(`a body that inflates past ${max} bytes`);
		}
		chunks.push(value);
	}
	if (chunks.length === 1) return chunks[0] as Uint8Array;
	const out = new Uint8Array(total);
	let at = 0;
	for (const chunk of chunks) {
		out.set(chunk, at);
		at += chunk.length;
	}
	return out;
}

/** The most a body may be once inflated or put together: a `file.read` is at most 32 MiB. */
export const RELAY_BODY_LIMIT = 48 * 1024 * 1024;

/** Inflates a `deflate-raw` body. Rejects when the WebView cannot, or the body is not deflate. */
export async function inflateRaw(data: Uint8Array, max: number = RELAY_BODY_LIMIT): Promise<Uint8Array> {
	const ctor = streamCtor('DecompressionStream');
	if (!ctor) throw new RelayWireError('this device cannot inflate');
	try {
		return await throughStream(ctor, data, max);
	} catch (error) {
		if (error instanceof RelayWireError) throw error;
		throw new RelayWireError('a body that does not inflate');
	}
}

/** Deflates a body as the relay does. The phone sends no bodies; this is for tests and tools. */
export async function deflateRaw(data: Uint8Array): Promise<Uint8Array> {
	const ctor = streamCtor('CompressionStream');
	if (!ctor) throw new RelayWireError('this device cannot deflate');
	return throughStream(ctor, data, Number.MAX_SAFE_INTEGER);
}
