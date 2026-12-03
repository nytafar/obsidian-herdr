/**
 * The mobile transport under an {@link HcConnection} against a relay that
 * speaks protocol 1 (ADR-0012): one binary WebSocket to a relay on the hc
 * host, which runs `hc connect` and passes its bytes through untouched.
 * Every message received is a chunk of hc's stdout, every message sent a
 * chunk of its stdin, and the socket closing is the process exiting. There
 * is no stderr.
 *
 * The socket, the `Noise_IK` handshake and the close codes are the link's
 * (`../relay/socket.ts`); this is protocol 1's reading of it, where the whole
 * link is one process. It offers only `gjetr-relay.1`, so it behaves the same
 * against any relay. A phone that may get protocol 2 dials through
 * `../relay/session.ts`, which falls back to exactly this.
 *
 * Always paired (`gjetr-relay`, spec-relay-daemon sections 1 and 8): every
 * message after the handshake is one Noise transport message carrying at
 * most {@link NOISE_MAX_PLAINTEXT} bytes of hc's stream, never an empty one.
 * Writes made before the handshake is done wait, so hc's `hello` goes out
 * the moment it completes (the relay starts `hc connect` only on that first
 * message). There is no unpaired mode: a device without keys does not dial
 * (section 6).
 *
 * How the socket closed is reported through `onClose` before the exit, with
 * the relay's close code read as a {@link RelayCloseKind}, so the connection
 * above can decide whether to redial.
 *
 * No Node and no `Buffer`; the WebSocket constructor is injectable, the
 * global `WebSocket` by default.
 */

import type { RelayHello } from '../relay/protocol';
import {
	openRelayLink,
	relayChunks,
	type HcWebSocketConstructor,
	type RelayClose,
	type RelayExit,
	type RelayLink,
	type RelaySessionKeys,
} from '../relay/socket';
import type { HcProcess } from './connection';

export {
	RELAY_OPEN_TIMEOUT_MS,
	relayChunks,
	type HcWebSocketConstructor,
	type HcWebSocketEvent,
	type HcWebSocketLike,
	type RelayClose,
	type RelaySessionKeys,
} from '../relay/socket';

export interface WebSocketHcOptions {
	WebSocketImpl?: HcWebSocketConstructor;
	/** The keys the session runs the handshake with. */
	keys: RelaySessionKeys;
	/** How the socket ended; called once, before the exit handlers. */
	onClose?: (close: RelayClose) => void;
	/** The relay's answer to the handshake. */
	onHello?: (hello: RelayHello) => void;
	/** `RELAY_OPEN_TIMEOUT_MS` by default. */
	openTimeoutMs?: number;
}

/** A link under protocol 1 as the one `hc connect` it carries. */
export interface LinkProcess {
	process: HcProcess;
	/** A message from the relay: a chunk of stdout. */
	message: (plain: Uint8Array) => void;
	/** The link ended: the process exited. `onClose` is told first. */
	ended: (close: RelayClose, exit: RelayExit) => void;
}

/**
 * The process a protocol 1 link is: writes go out cut to what a transport
 * message carries, the link's messages are stdout, its end is the exit.
 * `link` is asked for on each use, so the process can exist before its link.
 */
export function linkProcess(link: () => RelayLink | null, onClose?: (close: RelayClose) => void): LinkProcess {
	const stdoutHandlers: ((chunk: Uint8Array) => void)[] = [];
	const exitHandlers: ((exit: RelayExit) => void)[] = [];
	return {
		process: {
			write: (data) => {
				const live = link();
				if (!live) return;
				for (const chunk of relayChunks(data)) live.send(chunk);
			},
			end: () => link()?.close(),
			kill: () => link()?.close(),
			onStdout: (handler) => {
				stdoutHandlers.push(handler);
			},
			onStderr: () => undefined,
			onExit: (handler) => {
				exitHandlers.push(handler);
			},
		},
		message: (plain) => {
			for (const handler of stdoutHandlers) handler(plain);
		},
		ended: (close, exit) => {
			try {
				onClose?.(close);
			} catch {
				// A listener's failure must not keep the exit from being said.
			}
			for (const handler of exitHandlers) handler(exit);
		},
	};
}

/** Opens `url` and stands in for an `hc connect` child process. */
export function webSocketHcProcess(url: string, options: WebSocketHcOptions): HcProcess {
	// Declared before the link: a constructor that throws reports it a tick later.
	let link: RelayLink | null = null;
	const riding = linkProcess(() => link, options.onClose);
	link = openRelayLink(url, {
		WebSocketImpl: options.WebSocketImpl,
		keys: options.keys,
		offer: [1],
		openTimeoutMs: options.openTimeoutMs,
		onReady: (ready) => options.onHello?.(ready.hello),
		onMessage: riding.message,
		onClose: riding.ended,
	});
	return riding.process;
}
