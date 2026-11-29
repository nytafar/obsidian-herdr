/**
 * The phone's side of the `gjetr-relay` wire protocol, version 1
 * (spec-relay-daemon, sections 1, 3 and 8): the subprotocol, the prologue,
 * the close codes, the pairing link, and the client half of both handshakes.
 * The Go relay in `relay/` is the other half; CI runs them against each other.
 *
 * Shared by both halves (ADR-0012): no `node:*`, no `Buffer`.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import {
	HandshakeState,
	NoiseError,
	type NoiseKeyPair,
	type TransportPair,
	openTransport,
	sealTransport,
} from './noise';

/** Offered in `new WebSocket(url, [RELAY_SUBPROTOCOL])`; the relay accepts only versions it speaks. */
export const RELAY_SUBPROTOCOL = 'gjetr-relay.1';
/** Protocol versions this client speaks, as `/status` lists them. */
export const RELAY_PROTOCOLS: readonly number[] = [1];

/** `gjetr-relay/1`, a space, the subprotocol: a downgrade fails the handshake. */
export const RELAY_PROLOGUE: Uint8Array = new TextEncoder().encode(`gjetr-relay/1 ${RELAY_SUBPROTOCOL}`);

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

export interface ClientHandshakeOptions {
	mode: RelayMode;
	relayKey: Uint8Array;
	device: NoiseKeyPair;
	deviceName: string;
	/** `gjetr <version>`. */
	client: string;
	/** Pairing only: the invite secret from the link, the PSK. */
	inviteSecret?: Uint8Array;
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

	constructor(options: ClientHandshakeOptions) {
		const pairing = options.mode === 'pair';
		if (pairing && !options.inviteSecret) throw new NoiseError('pairing needs the invite secret');
		this.state = new HandshakeState({
			pattern: pairing ? 'IKpsk2' : 'IK',
			initiator: true,
			prologue: RELAY_PROLOGUE,
			s: options.device,
			rs: options.relayKey,
			psk: pairing ? options.inviteSecret : undefined,
		});
		const payload: Record<string, string> = {
			device: options.deviceName,
			client: options.client,
			mode: options.mode,
		};
		if (pairing && options.inviteSecret) payload.invite = inviteId(options.inviteSecret);
		this.first = this.state.writeMessage(jsonBytes(payload));
	}

	/** Message 2: proves the relay holds the pinned key (and, pairing, the invite secret). */
	readReply(message: Uint8Array): { hello: RelayHello; transport: TransportPair } {
		const payload = parseJsonObject(this.state.readMessage(message));
		const relay = typeof payload.relay === 'string' ? payload.relay : '';
		const deviceId = typeof payload.device_id === 'string' ? payload.device_id : '';
		return { hello: { relay, deviceId }, transport: this.state.split() };
	}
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
