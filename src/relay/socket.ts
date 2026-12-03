/**
 * The link to a relay (spec-relay-v2, section 7): one binary WebSocket and
 * the Noise session on it, as "send a message, receive a message". What a
 * message means is the business of whoever holds the link: under protocol 1
 * it is a piece of one `hc connect` stream (`../hc/webSocketProcess.ts`),
 * under protocol 2 a control message or a piece of one pipe (`./mux.ts`).
 *
 * The socket offers the subprotocols it is told to, protocol 2 first, and
 * the relay selects one: a relay from before protocol 2 selects
 * `gjetr-relay.1`. The link reads the choice when the socket opens and
 * builds message 1 for that version, so the prologue always matches and a
 * downgrade fails the handshake. Under protocol 2 the payload of message 1
 * also carries the phone's clock, its capabilities and the early block
 * (section 4.1); under protocol 1 it is byte for byte what it was.
 *
 * After the handshake every message either way is one Noise transport
 * message of at most {@link NOISE_MAX_PLAINTEXT} bytes, never an empty one.
 * Messages sent before the handshake is done wait and go out the moment it
 * completes. A message that does not decrypt, an empty one or a text one
 * ends the session with 4400.
 *
 * The dial has {@link RELAY_OPEN_TIMEOUT_MS} to get through the handshake.
 * After an iOS resume a new WebSocket can sit in CONNECTING with no open,
 * error or close event ever coming (WebKit bug 308073), and a relay can open
 * the socket and never answer message 1; either way the socket is closed and
 * the link ends at once as a dial that could not connect (`network`).
 *
 * How the link ended is said once, through `onClose`, with the relay's close
 * code read as a {@link RelayCloseKind}.
 *
 * No Node and no `Buffer`; the WebSocket constructor is injectable, the
 * global `WebSocket` by default.
 */

import { NOISE_MAX_PLAINTEXT, openTransport, sealTransport, type NoiseKeyPair, type TransportPair } from './noise';
import {
	ClientHandshake,
	RELAY_CLOSE,
	relayCloseKind,
	relayProtocolOf,
	relaySubprotocol,
	type RelayCloseKind,
	type RelayEarly,
	type RelayHello,
	type RelayHello2,
	type RelayHelloRequest,
	type RelayProtocol,
} from './protocol';
import { clearTimer, setTimer, type HostTimer } from '../hostTimers';

/** The fields read off a `message` (`data`) or `close` (`code`, `reason`) event. */
export interface HcWebSocketEvent {
	data?: unknown;
	code?: number;
	reason?: string;
}

/** The part of the DOM `WebSocket` this needs. */
export interface HcWebSocketLike {
	binaryType: string;
	readonly readyState: number;
	/** The subprotocol the relay selected, once open. A socket that names none speaks protocol 1. */
	readonly protocol?: string;
	/** Bytes handed to `send` that have not left yet; a socket that does not say has none. */
	readonly bufferedAmount?: number;
	send(data: Uint8Array): void;
	close(code?: number, reason?: string): void;
	addEventListener(type: 'open' | 'message' | 'error' | 'close', listener: (event: HcWebSocketEvent) => void): void;
}

export type HcWebSocketConstructor = new (url: string, protocols?: string | string[]) => HcWebSocketLike;

/** What a paired session dials with (stored on the phone, spec-relay-daemon section 3). */
export interface RelaySessionKeys {
	/** The relay's static public key, pinned at pairing. */
	relayKey: Uint8Array;
	/** This device's key pair. */
	device: NoiseKeyPair;
	/** The name the device was paired under, sent in the payload. */
	deviceName: string;
	/** `gjetr <version>`. */
	client: string;
}

/** How one socket ended, said once. */
export interface RelayClose {
	/** The close code the socket ended with; null when it never opened or the code was missing. */
	code: number | null;
	kind: RelayCloseKind;
	/** Whether the socket ever opened (a refused upgrade or no route never does). */
	opened: boolean;
	/** Whether the Noise handshake finished. */
	handshaken: boolean;
	/** The close's reason string, or what failed on this side; for logs only. */
	reason: string;
	/** We closed it: nothing for the caller to act on. */
	byUs: boolean;
}

/** The end of a link as a process's exit: what `HcProcess.onExit` hands on. */
export interface RelayExit {
	code: number | null;
	signal: string | null;
	error?: Error;
}

/** What the handshake settled. */
export interface RelayReady {
	protocol: RelayProtocol;
	hello: RelayHello;
	/** Message 2's protocol 2 reading; null under protocol 1. */
	hello2: RelayHello2 | null;
	/** The early block message 1 carried; null when it carried none. */
	early: RelayEarly | null;
}

export interface RelayLinkOptions {
	WebSocketImpl?: HcWebSocketConstructor;
	/** The keys the session runs the handshake with. */
	keys: RelaySessionKeys;
	/** The protocols to offer, the preferred one first. Both, protocol 2 first, by default. */
	offer?: readonly RelayProtocol[];
	/**
	 * Protocol 2's part of message 1, asked for when the socket has opened as
	 * protocol 2 and message 1 is about to be built. Without it a protocol 2
	 * handshake names no capabilities and carries nothing early.
	 */
	hello?: () => RelayHelloRequest;
	/** The handshake is done: messages flow from here. */
	onReady?: (ready: RelayReady) => void;
	/** The plaintext of one transport message from the relay; never empty. */
	onMessage: (plain: Uint8Array) => void;
	/** How the link ended; called once. */
	onClose?: (close: RelayClose, exit: RelayExit) => void;
	/** {@link RELAY_OPEN_TIMEOUT_MS} by default. */
	openTimeoutMs?: number;
}

/** One socket to a relay with its Noise session. */
export interface RelayLink {
	readonly url: string;
	/** The protocol the relay selected; null until the socket has opened. */
	protocol(): RelayProtocol | null;
	/** Whether the handshake is done and the link has not ended. */
	ready(): boolean;
	/** Whether the link has ended, or is being closed by us. */
	ended(): boolean;
	/**
	 * Sends one transport message: at most {@link NOISE_MAX_PLAINTEXT} bytes,
	 * and an empty one is never sent. Before the handshake is done it waits
	 * (a copy is kept).
	 */
	send(plain: Uint8Array): void;
	/** Bytes sent that have not left the socket yet. */
	bufferedAmount(): number;
	/** A normal close of ours. */
	close(): void;
	/** Something the relay sent broke the protocol: end the session with 4400. */
	fail(why: string): void;
}

/**
 * How long a dial may take from the constructor until the relay's handshake
 * answer: a WebSocket hung in CONNECTING (WebKit bug 308073) or a relay that
 * never answers message 1 fails the dial after this.
 */
export const RELAY_OPEN_TIMEOUT_MS = 10_000;

/** `WebSocket.OPEN`, spelled out so a fake needs no static constants. */
const OPEN = 1;
/** A normal closure (RFC 6455 §7.4.1). */
const NORMAL_CLOSURE = 1000;

/** `data` of a message event as bytes; null for text. */
function bytesOf(data: unknown): Uint8Array | null {
	if (data instanceof ArrayBuffer) return new Uint8Array(data);
	if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
	return null;
}

/** `data` cut into pieces one transport message can carry; none for an empty write. */
export function relayChunks(data: Uint8Array, max: number = NOISE_MAX_PLAINTEXT): Uint8Array[] {
	const chunks: Uint8Array[] = [];
	for (let at = 0; at < data.length; at += max) chunks.push(data.subarray(at, Math.min(at + max, data.length)));
	return chunks;
}

/** Opens `url` and runs the handshake; messages flow once {@link RelayLinkOptions.onReady} was called. */
export function openRelayLink(url: string, options: RelayLinkOptions): RelayLink {
	const WebSocketImpl = options.WebSocketImpl ?? WebSocket;
	const keys = options.keys;
	const offer: readonly RelayProtocol[] = options.offer && options.offer.length > 0 ? options.offer : [2, 1];
	/** Messages held until the handshake is done. */
	const queue: Uint8Array[] = [];
	let exit: RelayExit | null = null;
	let opened = false;
	/** `close` was called: the close is ours, not a failure. */
	let closing = false;
	let socket: HcWebSocketLike | null = null;
	let handshake: ClientHandshake | null = null;
	let transport: TransportPair | null = null;
	let protocol: RelayProtocol | null = null;
	let openTimer: HostTimer | null = null;
	const stopOpenTimer = (): void => {
		clearTimer(openTimer);
		openTimer = null;
	};

	const finish = (result: RelayExit, close: Omit<RelayClose, 'opened' | 'handshaken' | 'byUs'>): void => {
		if (exit) return;
		stopOpenTimer();
		exit = result;
		queue.length = 0;
		options.onClose?.({ ...close, opened, handshaken: transport !== null, byUs: closing }, result);
	};
	const close = (): void => {
		if (closing || exit) return;
		closing = true;
		stopOpenTimer();
		queue.length = 0;
		try {
			socket?.close(NORMAL_CLOSURE);
		} catch {
			// Already closing; the close event reports the exit.
		}
		// A socket hung in CONNECTING (WebKit 308073) may never fire its close
		// event, so a close before it opened is reported here, as ours.
		if (!opened) finish({ code: 0, signal: null }, { code: null, kind: 'normal', reason: 'closed before it opened' });
	};
	/** Something on the wire broke the protocol: end the session as the relay would. */
	const protocolError = (why: string): void => {
		if (exit) return;
		try {
			socket?.close(RELAY_CLOSE.protocolError, why.slice(0, 120));
		} catch {
			// The socket is going anyway.
		}
		finish(
			{ code: RELAY_CLOSE.protocolError, signal: null, error: new Error(`relay protocol error: ${why}`) },
			{ code: RELAY_CLOSE.protocolError, kind: 'protocol-error', reason: why },
		);
	};

	try {
		socket = new WebSocketImpl(url, offer.map(relaySubprotocol));
		socket.binaryType = 'arraybuffer';
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		// After the caller has had the chance to listen, as a spawn failure is.
		void Promise.resolve().then(() =>
			finish(
				{ code: null, signal: null, error: new Error(`could not open ${url}: ${reason}`) },
				{ code: null, kind: 'network', reason },
			),
		);
	}

	if (socket) {
		const live = socket;
		const timeoutMs = options.openTimeoutMs ?? RELAY_OPEN_TIMEOUT_MS;
		openTimer = setTimer(() => {
			openTimer = null;
			if (exit || closing || transport) return;
			const reason = opened ? 'the relay did not answer the handshake' : 'the socket did not open';
			// The exit first: a socket hung in CONNECTING may never say `close`.
			finish(
				{ code: null, signal: null, error: new Error(`could not connect to ${url}: timed out after ${timeoutMs} ms`) },
				{ code: null, kind: 'network', reason: `${reason} in ${timeoutMs} ms` },
			);
			try {
				live.close(NORMAL_CLOSURE);
			} catch {
				// Nothing more to do with it.
			}
		}, timeoutMs);
		live.addEventListener('open', () => {
			opened = true;
			if (closing || exit) return;
			try {
				// Only a version that was offered: a socket cannot have selected another.
				const selected = relayProtocolOf(live.protocol);
				protocol = offer.includes(selected) ? selected : (offer[0] as RelayProtocol);
				handshake = new ClientHandshake({
					mode: 'session',
					relayKey: keys.relayKey,
					device: keys.device,
					deviceName: keys.deviceName,
					client: keys.client,
					protocol,
					...(protocol === 2 && options.hello ? { hello: options.hello() } : {}),
				});
				live.send(handshake.first);
			} catch (error) {
				protocolError(error instanceof Error ? error.message : String(error));
			}
		});
		live.addEventListener('message', (event) => {
			if (exit) return;
			const data = bytesOf(event.data);
			if (!data) {
				protocolError('the relay sent a text message');
				return;
			}
			if (!transport) {
				if (!handshake || !protocol) {
					protocolError('the relay spoke before the handshake');
					return;
				}
				try {
					const reply = handshake.readReply(data);
					const early = handshake.early;
					transport = reply.transport;
					handshake = null;
					stopOpenTimer();
					options.onReady?.({ protocol, hello: reply.hello, hello2: reply.hello2, early });
				} catch (error) {
					protocolError(`the relay's answer did not verify (${error instanceof Error ? error.message : String(error)})`);
					return;
				}
				const sending = transport;
				if (closing || exit || !sending) return;
				for (const plain of queue.splice(0)) live.send(sealTransport(sending.send, plain));
				return;
			}
			let plain: Uint8Array;
			try {
				plain = openTransport(transport.receive, data);
			} catch {
				protocolError('a message did not decrypt');
				return;
			}
			if (plain.length === 0) {
				protocolError('the relay sent an empty message');
				return;
			}
			options.onMessage(plain);
		});
		live.addEventListener('error', () => {
			if (opened || closing) return;
			finish(
				{ code: null, signal: null, error: new Error(`could not connect to ${url}`) },
				{ code: null, kind: 'network', reason: 'could not connect' },
			);
		});
		live.addEventListener('close', (event) => {
			const code = typeof event.code === 'number' ? event.code : null;
			const reason = typeof event.reason === 'string' ? event.reason : '';
			const kind = relayCloseKind(code);
			if (closing || code === NORMAL_CLOSURE) {
				finish({ code: 0, signal: null }, { code, kind: closing ? 'normal' : kind, reason });
			} else if (!opened) {
				finish(
					{ code: null, signal: null, error: new Error(`could not connect to ${url}`) },
					{ code, kind: 'network', reason },
				);
			} else {
				finish({ code, signal: null }, { code, kind, reason });
			}
		});
	}

	return {
		url,
		protocol: () => protocol,
		ready: () => transport !== null && !exit && !closing,
		ended: () => exit !== null || closing,
		send: (plain) => {
			if (closing || exit || !socket) return;
			// Never an empty message: the relay ends a session over one.
			if (plain.length === 0) return;
			if (plain.length > NOISE_MAX_PLAINTEXT) throw new Error(`a message of ${plain.length} bytes does not fit one transport message`);
			if (transport) {
				if (opened && socket.readyState === OPEN) socket.send(sealTransport(transport.send, plain));
			}
			// A copy: the caller may reuse its array before the handshake is done.
			else queue.push(new Uint8Array(plain));
		},
		bufferedAmount: () => {
			const amount = socket?.bufferedAmount;
			return typeof amount === 'number' ? amount : 0;
		},
		close,
		fail: protocolError,
	};
}
