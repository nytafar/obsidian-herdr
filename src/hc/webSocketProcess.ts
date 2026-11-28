/**
 * The mobile transport under an {@link HcConnection} (ADR-0012): one binary
 * WebSocket to a relay on the hc host, which runs `hc connect` and passes its
 * bytes through untouched. Every binary message is a chunk of hc's stdout,
 * every message sent a chunk of its stdin, and the socket closing is the
 * process exiting. There is no stderr.
 *
 * No Node and no `Buffer`; the WebSocket constructor is injectable, the
 * global `WebSocket` by default.
 */

import type { HcProcess, HcSpawn } from './connection';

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

export type HcWebSocketConstructor = new (url: string) => HcWebSocketLike;

type HcExit = { code: number | null; signal: string | null; error?: Error };

/** `WebSocket.OPEN`, spelled out so a fake needs no static constants. */
const OPEN = 1;
/** A normal closure (RFC 6455 §7.4.1). */
const NORMAL_CLOSURE = 1000;

/** Opens `url` and stands in for an `hc connect` child process. */
export function webSocketHcProcess(
	url: string,
	WebSocketImpl: HcWebSocketConstructor = WebSocket,
): HcProcess {
	const stdoutHandlers: ((chunk: Uint8Array) => void)[] = [];
	const exitHandlers: ((exit: HcExit) => void)[] = [];
	const queue: Uint8Array[] = [];
	let exit: HcExit | null = null;
	let opened = false;
	/** `end` or `kill` was called: the close is ours, not a failure. */
	let closing = false;
	let socket: HcWebSocketLike | null = null;

	const finish = (result: HcExit): void => {
		if (exit) return;
		exit = result;
		queue.length = 0;
		for (const handler of exitHandlers) handler(result);
	};
	const close = (): void => {
		if (closing || exit) return;
		closing = true;
		queue.length = 0;
		try {
			socket?.close(NORMAL_CLOSURE);
		} catch {
			// Already closing; the close event reports the exit.
		}
	};

	try {
		socket = new WebSocketImpl(url);
		socket.binaryType = 'arraybuffer';
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		// After the caller has had the chance to listen, as a spawn failure is.
		void Promise.resolve().then(() =>
			finish({ code: null, signal: null, error: new Error(`could not open ${url}: ${reason}`) }),
		);
	}

	if (socket) {
		const live = socket;
		live.addEventListener('open', () => {
			opened = true;
			if (closing || exit) return;
			for (const chunk of queue.splice(0)) live.send(chunk);
		});
		live.addEventListener('message', (event) => {
			if (exit) return;
			const data = event.data;
			const chunk =
				data instanceof ArrayBuffer
					? new Uint8Array(data)
					: ArrayBuffer.isView(data)
						? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
						: null;
			if (!chunk || chunk.length === 0) return;
			for (const handler of stdoutHandlers) handler(chunk);
		});
		live.addEventListener('error', () => {
			if (opened || closing) return;
			finish({ code: null, signal: null, error: new Error(`could not connect to ${url}`) });
		});
		live.addEventListener('close', (event) => {
			const code = typeof event.code === 'number' ? event.code : null;
			if (closing || code === NORMAL_CLOSURE) {
				finish({ code: 0, signal: null });
			} else if (!opened) {
				finish({ code: null, signal: null, error: new Error(`could not connect to ${url}`) });
			} else {
				finish({ code, signal: null });
			}
		});
	}

	return {
		write: (data) => {
			if (closing || exit || !socket) return;
			if (opened && socket.readyState === OPEN) socket.send(data);
			// A copy: the caller may reuse its array before the socket opens.
			else if (!opened) queue.push(new Uint8Array(data));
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

/** An {@link HcSpawn} that ignores argv and env and dials `url` instead. */
export function webSocketHcSpawn(url: string, WebSocketImpl?: HcWebSocketConstructor): HcSpawn {
	return () => webSocketHcProcess(url, WebSocketImpl);
}
