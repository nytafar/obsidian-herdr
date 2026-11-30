/**
 * The mobile transport under an {@link HcConnection} (ADR-0012): one binary
 * WebSocket to a relay on the hc host, which runs `hc connect` and passes its
 * bytes through untouched. Every message received is a chunk of hc's stdout,
 * every message sent a chunk of its stdin, and the socket closing is the
 * process exiting. There is no stderr.
 *
 * Always paired (`gjetr-relay`, spec-relay-daemon sections 1 and 8): the
 * socket offers the `gjetr-relay.1` subprotocol, runs the `Noise_IK`
 * handshake with the device's keys first, and every message after it is one
 * Noise transport message carrying at most {@link NOISE_MAX_PLAINTEXT} bytes
 * of hc's stream, never an empty one. Writes made before the handshake is
 * done wait, so hc's `hello` goes out the moment it completes (the relay
 * starts `hc connect` only on that first message). A message that does not
 * decrypt, an empty one or a text one ends the session with 4400. There is
 * no unpaired mode: a device without keys does not dial (section 6).
 *
 * The dial has {@link RELAY_OPEN_TIMEOUT_MS} to get through the Noise
 * handshake. After an iOS resume a new WebSocket can sit in CONNECTING with
 * no open, error or close event ever coming (WebKit bug 308073), and a relay
 * can open the socket and never answer message 1; either way the socket is
 * closed and the process exits at once as a dial that could not connect
 * (`network`), which the connection above redials with its backoff.
 *
 * How the socket closed is reported through `onClose` before the exit, with
 * the relay's close code read as a {@link RelayCloseKind}, so the connection
 * above can decide whether to redial.
 *
 * No Node and no `Buffer`; the WebSocket constructor is injectable, the
 * global `WebSocket` by default.
 */

import { NOISE_MAX_PLAINTEXT, openTransport, sealTransport, type NoiseKeyPair, type TransportPair } from '../relay/noise';
import {
	ClientHandshake,
	RELAY_CLOSE,
	RELAY_SUBPROTOCOL,
	relayCloseKind,
	type RelayCloseKind,
	type RelayHello,
} from '../relay/protocol';
import { clearTimer, setTimer, type HostTimer } from '../hostTimers';
import type { HcProcess } from './connection';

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
	send(data: Uint8Array): void;
	close(code?: number, reason?: string): void;
	addEventListener(type: 'open' | 'message' | 'error' | 'close', listener: (event: HcWebSocketEvent) => void): void;
}

export type HcWebSocketConstructor = new (url: string, protocols?: string | string[]) => HcWebSocketLike;

type HcExit = { code: number | null; signal: string | null; error?: Error };

/** What a paired session dials with (stored on the phone, spec section 3). */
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

/** How one socket ended, said once and before the exit. */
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
	/** We closed it (`end` or `kill`): nothing for the caller to act on. */
	byUs: boolean;
}

export interface WebSocketHcOptions {
	WebSocketImpl?: HcWebSocketConstructor;
	/** The keys the session runs the handshake with. */
	keys: RelaySessionKeys;
	/** How the socket ended; called once, before the exit handlers. */
	onClose?: (close: RelayClose) => void;
	/** The relay's answer to the handshake. */
	onHello?: (hello: RelayHello) => void;
	/** {@link RELAY_OPEN_TIMEOUT_MS} by default. */
	openTimeoutMs?: number;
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

/** Opens `url` and stands in for an `hc connect` child process. */
export function webSocketHcProcess(url: string, options: WebSocketHcOptions): HcProcess {
	const WebSocketImpl = options.WebSocketImpl ?? WebSocket;
	const keys = options.keys;
	const stdoutHandlers: ((chunk: Uint8Array) => void)[] = [];
	const exitHandlers: ((exit: HcExit) => void)[] = [];
	/** Writes held until the handshake is done. */
	const queue: Uint8Array[] = [];
	let exit: HcExit | null = null;
	let opened = false;
	/** `end` or `kill` was called: the close is ours, not a failure. */
	let closing = false;
	let socket: HcWebSocketLike | null = null;
	let handshake: ClientHandshake | null = null;
	let transport: TransportPair | null = null;
	let openTimer: HostTimer | null = null;
	const stopOpenTimer = (): void => {
		clearTimer(openTimer);
		openTimer = null;
	};

	const finish = (result: HcExit, close: Omit<RelayClose, 'opened' | 'handshaken' | 'byUs'>): void => {
		if (exit) return;
		stopOpenTimer();
		exit = result;
		queue.length = 0;
		try {
			options.onClose?.({ ...close, opened, handshaken: transport !== null, byUs: closing });
		} catch {
			// A listener's failure must not keep the exit from being said.
		}
		for (const handler of exitHandlers) handler(result);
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
	const sendSealed = (live: HcWebSocketLike, sending: TransportPair, data: Uint8Array): void => {
		for (const chunk of relayChunks(data)) live.send(sealTransport(sending.send, chunk));
	};

	try {
		socket = new WebSocketImpl(url, [RELAY_SUBPROTOCOL]);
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
				handshake = new ClientHandshake({
					mode: 'session',
					relayKey: keys.relayKey,
					device: keys.device,
					deviceName: keys.deviceName,
					client: keys.client,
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
				if (!handshake) {
					protocolError('the relay spoke before the handshake');
					return;
				}
				try {
					const reply = handshake.readReply(data);
					transport = reply.transport;
					handshake = null;
					stopOpenTimer();
					options.onHello?.(reply.hello);
				} catch (error) {
					protocolError(`the relay's answer did not verify (${error instanceof Error ? error.message : String(error)})`);
					return;
				}
				const sending = transport;
				if (closing || !sending) return;
				for (const chunk of queue.splice(0)) sendSealed(live, sending, chunk);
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
			for (const handler of stdoutHandlers) handler(plain);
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
		write: (data) => {
			if (closing || exit || !socket) return;
			// Never an empty message: the relay ends a session over one.
			if (data.length === 0) return;
			if (transport) {
				if (opened && socket.readyState === OPEN) sendSealed(socket, transport, data);
			}
			// A copy: the caller may reuse its array before the handshake is done.
			else queue.push(new Uint8Array(data));
		},
		end: close,
		kill: close,
		onStdout: (handler) => {
			stdoutHandlers.push(handler);
		},
		onStderr: () => undefined,
		onExit: (handler) => {
			exitHandlers.push(handler);
		},
	};
}

