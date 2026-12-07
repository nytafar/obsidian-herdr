/**
 * A WebSocket client over a {@link ByteDuplex} (RFC 6455), as the Codex App
 * Server speaks it on its Unix socket and through `app-server proxy`
 * (spec 0.12.0, §6.3). What it gives is a {@link MessageChannel}: send a text
 * message, receive one, an end.
 *
 * - The HTTP Upgrade is checked: status 101, `Upgrade: websocket`, and the
 *   `Sec-WebSocket-Accept` the key asks for.
 * - Every frame this side sends is masked; a masked frame from the server is
 *   a protocol error.
 * - Fragmented messages are joined, with control frames between fragments.
 * - A ping is answered with a pong carrying its payload.
 * - A close frame is answered with one, and ends the channel.
 * - A stream that ends inside a frame or before the upgrade ends the channel
 *   as truncated; the partial message is never delivered.
 *
 * No Node here (import rule 4, §6.0): SHA-1 is @noble's, randomness the
 * host's `crypto.getRandomValues`, timers `src/hostTimers.ts`.
 */

import { sha1 } from '@noble/hashes/legacy.js';
import { concatBytes, utf8Bytes, utf8Text } from '../bytes';
import { clearTimer, setTimer, type HostTimer } from '../hostTimers';
import type { ByteDuplex } from './duplex';

/** How a channel ended. */
export interface ChannelEnd {
	/** Why, for a status line. */
	reason: string;
	/** Both sides closed in order with close frames (or this side closed it). */
	clean: boolean;
	/** The close code the other side sent, if it sent one. */
	code?: number;
	error?: Error;
	/** The transport's stderr tail, where it has one. */
	stderr?: string;
}

/**
 * Text messages both ways and one end. The relay's session layer has the same
 * shape (ADR-0019), which is where a relay adapter could slot in.
 */
export interface MessageChannel {
	/** Sends one message. After the end, does nothing. */
	send(text: string): void;
	/** Every message received, in order. */
	onMessage(handler: (text: string) => void): void;
	/** Called once when the channel ends; at once if it has ended already. */
	onEnd(handler: (end: ChannelEnd) => void): void;
	/** Ends it from this side. The end handlers are called, once, with a clean end. */
	close(): void;
}

export interface WebSocketOptions {
	/** The `Host` header. The App Server ignores it on a Unix socket. */
	host?: string;
	path?: string;
	/** How long the upgrade may take. */
	upgradeTimeoutMs?: number;
	/** How long to wait for the server's close frame after sending ours. */
	closeTimeoutMs?: number;
	/** The largest message accepted, joined fragments included. */
	maxMessageBytes?: number;
	/** Random bytes, for the key and the masks. The host's `crypto` by default. */
	random?: (length: number) => Uint8Array;
}

export const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const DEFAULT_UPGRADE_TIMEOUT_MS = 10_000;
const DEFAULT_CLOSE_TIMEOUT_MS = 1_000;
/** A thread snapshot with its turns is the largest message: generous, but bounded. */
const DEFAULT_MAX_MESSAGE_BYTES = 256 * 1024 * 1024;
const MAX_HEAD_BYTES = 16 * 1024;

const OP_CONTINUATION = 0x0;
const OP_TEXT = 0x1;
const OP_BINARY = 0x2;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;

/** The upgrade failed: refused, closed first, or too slow. */
export class WebSocketUpgradeError extends Error {
	constructor(
		message: string,
		readonly stderr?: string,
	) {
		super(message);
		this.name = 'WebSocketUpgradeError';
	}
}

function hostRandom(length: number): Uint8Array {
	const bytes = new Uint8Array(length);
	crypto.getRandomValues(bytes);
	return bytes;
}

function base64(bytes: Uint8Array): string {
	let binary = '';
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary);
}

/** The `Sec-WebSocket-Accept` a key asks for. */
export function webSocketAccept(key: string): string {
	return base64(sha1(utf8Bytes(key + WS_GUID)));
}

/** Received bytes, kept as chunks so a large frame is joined once, not per chunk. */
class ByteQueue {
	private chunks: Uint8Array[] = [];
	length = 0;

	push(chunk: Uint8Array): void {
		if (chunk.length === 0) return;
		this.chunks.push(chunk);
		this.length += chunk.length;
	}

	/** The first `n` bytes (n ≤ length), without taking them. */
	peek(n: number): Uint8Array {
		const first = this.chunks[0];
		if (first && first.length >= n) return first.subarray(0, n);
		const joined = concatBytes(this.chunks);
		this.chunks = [joined];
		return joined.subarray(0, n);
	}

	take(n: number): Uint8Array {
		const out = this.peek(n);
		let left = n;
		while (left > 0) {
			const first = this.chunks[0];
			if (!first) break;
			if (first.length <= left) {
				this.chunks.shift();
				left -= first.length;
			} else {
				this.chunks[0] = first.subarray(left);
				left = 0;
			}
		}
		this.length -= n;
		return out;
	}

	/** Where `pattern` starts in the first `limit` bytes, or -1. */
	indexOf(pattern: Uint8Array, limit: number): number {
		const bytes = this.peek(Math.min(this.length, limit));
		outer: for (let at = 0; at + pattern.length <= bytes.length; at++) {
			for (let k = 0; k < pattern.length; k++) if (bytes[at + k] !== pattern[k]) continue outer;
			return at;
		}
		return -1;
	}
}

const HEAD_END = utf8Bytes('\r\n\r\n');

/** Reads a response head: its status line and headers, names lowercased. */
function parseHead(text: string): { status: number; headers: Map<string, string> } {
	const lines = text.split('\r\n');
	const statusMatch = /^HTTP\/1\.[01] (\d{3})/.exec(lines[0] ?? '');
	const headers = new Map<string, string>();
	for (const line of lines.slice(1)) {
		const colon = line.indexOf(':');
		if (colon > 0) headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
	}
	return { status: statusMatch ? Number(statusMatch[1]) : 0, headers };
}

/** Builds one masked client frame. */
export function encodeClientFrame(opcode: number, payload: Uint8Array, mask: Uint8Array): Uint8Array {
	const length = payload.length;
	let header: Uint8Array;
	if (length < 126) {
		header = new Uint8Array([0x80 | opcode, 0x80 | length]);
	} else if (length < 0x10000) {
		header = new Uint8Array([0x80 | opcode, 0x80 | 126, length >>> 8, length & 0xff]);
	} else {
		header = new Uint8Array(10);
		header[0] = 0x80 | opcode;
		header[1] = 0x80 | 127;
		const high = Math.floor(length / 0x100000000);
		const low = length >>> 0;
		header.set([high >>> 24, (high >>> 16) & 0xff, (high >>> 8) & 0xff, high & 0xff], 2);
		header.set([low >>> 24, (low >>> 16) & 0xff, (low >>> 8) & 0xff, low & 0xff], 6);
	}
	const body = new Uint8Array(length);
	for (let at = 0; at < length; at++) body[at] = (payload[at] ?? 0) ^ (mask[at & 3] ?? 0);
	return concatBytes([header, mask.subarray(0, 4), body]);
}

/**
 * Opens a WebSocket over `duplex`: writes the upgrade request, checks the
 * answer, and resolves with the channel. Rejects with a
 * {@link WebSocketUpgradeError} if the upgrade fails, and closes the duplex.
 */
export function openWebSocket(duplex: ByteDuplex, options: WebSocketOptions = {}): Promise<MessageChannel> {
	const random = options.random ?? hostRandom;
	const maxMessage = options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES;
	const key = base64(random(16));
	const expectedAccept = webSocketAccept(key);

	const queue = new ByteQueue();
	let upgraded = false;
	let fragments: Uint8Array[] | null = null;
	let fragmentBytes = 0;
	let closeSent = false;
	let closeTimer: HostTimer | null = null;
	/** What the channel's user was told; set once. */
	let ended: ChannelEnd | null = null;
	/** The duplex is closed; nothing more is read or written. */
	let transportClosed = false;
	const messageHandlers: ((text: string) => void)[] = [];
	const endHandlers: ((end: ChannelEnd) => void)[] = [];

	let resolveUpgrade: (channel: MessageChannel) => void = () => undefined;
	let rejectUpgrade: (error: Error) => void = () => undefined;
	const upgrade = new Promise<MessageChannel>((resolve, reject) => {
		resolveUpgrade = resolve;
		rejectUpgrade = reject;
	});
	let upgradeTimer: HostTimer | null = setTimer(() => {
		fail(new WebSocketUpgradeError('WebSocket upgrade timed out'));
	}, options.upgradeTimeoutMs ?? DEFAULT_UPGRADE_TIMEOUT_MS);

	function closeTransport(): void {
		if (transportClosed) return;
		transportClosed = true;
		clearTimer(upgradeTimer);
		upgradeTimer = null;
		clearTimer(closeTimer);
		closeTimer = null;
		duplex.close();
	}

	function finish(end: ChannelEnd): void {
		closeTransport();
		if (ended) return;
		ended = end;
		if (!upgraded) {
			rejectUpgrade(new WebSocketUpgradeError(end.reason, end.stderr));
			return;
		}
		for (const handler of endHandlers.splice(0)) handler(end);
	}

	function fail(error: Error): void {
		finish({ reason: error.message, clean: false, error });
	}

	function writeFrame(opcode: number, payload: Uint8Array): void {
		duplex.write(encodeClientFrame(opcode, payload, random(4)));
	}

	function sendClose(code: number, reason = ''): void {
		if (closeSent) return;
		closeSent = true;
		const reasonBytes = utf8Bytes(reason).subarray(0, 123);
		writeFrame(OP_CLOSE, concatBytes([new Uint8Array([code >>> 8, code & 0xff]), reasonBytes]));
	}

	/** A protocol error: say so with a close frame, then end. */
	function protocolError(code: number, reason: string): void {
		sendClose(code, reason);
		fail(new Error(`WebSocket protocol error: ${reason}`));
	}

	function deliver(payload: Uint8Array): void {
		const text = utf8Text(payload);
		for (const handler of messageHandlers) {
			if (ended) return;
			handler(text);
		}
	}

	function readHead(): boolean {
		const at = queue.indexOf(HEAD_END, MAX_HEAD_BYTES + HEAD_END.length);
		if (at < 0) {
			if (queue.length > MAX_HEAD_BYTES) fail(new WebSocketUpgradeError('WebSocket upgrade answer too long'));
			return false;
		}
		const head = parseHead(utf8Text(queue.take(at + HEAD_END.length)));
		const refused = (why: string): false => {
			fail(new WebSocketUpgradeError(`WebSocket upgrade refused: ${why}`));
			return false;
		};
		if (head.status !== 101) return refused(`HTTP status ${head.status || 'missing'}`);
		if ((head.headers.get('upgrade') ?? '').toLowerCase() !== 'websocket') return refused('no Upgrade: websocket');
		const connection = (head.headers.get('connection') ?? '').toLowerCase().split(',').map((s) => s.trim());
		if (!connection.includes('upgrade')) return refused('no Connection: upgrade');
		if (head.headers.get('sec-websocket-accept') !== expectedAccept) return refused('wrong Sec-WebSocket-Accept');
		upgraded = true;
		clearTimer(upgradeTimer);
		upgradeTimer = null;
		resolveUpgrade(channel);
		return true;
	}

	/** Takes one whole frame off the queue and acts on it; false when no whole frame is there. */
	function readFrame(): boolean {
		if (queue.length < 2) return false;
		const start = queue.peek(2);
		const b0 = start[0] ?? 0;
		const b1 = start[1] ?? 0;
		let length = b1 & 0x7f;
		let headerLength = 2;
		if (length === 126) {
			if (queue.length < 4) return false;
			const ext = queue.peek(4);
			length = ((ext[2] ?? 0) << 8) | (ext[3] ?? 0);
			headerLength = 4;
		} else if (length === 127) {
			if (queue.length < 10) return false;
			const ext = queue.peek(10);
			const high = (((ext[2] ?? 0) << 24) | ((ext[3] ?? 0) << 16) | ((ext[4] ?? 0) << 8) | (ext[5] ?? 0)) >>> 0;
			const low = (((ext[6] ?? 0) << 24) | ((ext[7] ?? 0) << 16) | ((ext[8] ?? 0) << 8) | (ext[9] ?? 0)) >>> 0;
			length = high * 0x100000000 + low;
			headerLength = 10;
		}
		const fin = (b0 & 0x80) !== 0;
		const opcode = b0 & 0x0f;
		if ((b0 & 0x70) !== 0) {
			protocolError(1002, 'reserved bits set');
			return false;
		}
		if ((b1 & 0x80) !== 0) {
			protocolError(1002, 'masked frame from the server');
			return false;
		}
		const control = (opcode & 0x8) !== 0;
		if (control && (length > 125 || !fin)) {
			protocolError(1002, 'bad control frame');
			return false;
		}
		if (!control && length + fragmentBytes > maxMessage) {
			protocolError(1009, 'message too big');
			return false;
		}
		if (queue.length < headerLength + length) return false;
		queue.take(headerLength);
		const payload = queue.take(length);

		switch (opcode) {
			case OP_PING:
				if (!closeSent) writeFrame(OP_PONG, payload);
				return true;
			case OP_PONG:
				return true;
			case OP_CLOSE: {
				const code = payload.length >= 2 ? ((payload[0] ?? 0) << 8) | (payload[1] ?? 0) : undefined;
				const reason = payload.length > 2 ? utf8Text(payload, 2) : '';
				sendClose(code !== undefined && code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code) ? code : 1000);
				finish({
					reason: reason || (code === undefined ? 'closed by the server' : `closed by the server (${code})`),
					clean: true,
					code,
				});
				return false;
			}
			case OP_TEXT:
			case OP_BINARY:
				if (fragments) {
					protocolError(1002, 'new message inside a fragmented one');
					return false;
				}
				// A binary message is read as text too: JSON is what comes either way.
				if (fin) {
					deliver(payload);
				} else {
					fragments = [payload];
					fragmentBytes = payload.length;
				}
				return true;
			case OP_CONTINUATION:
				if (!fragments) {
					protocolError(1002, 'continuation without a message');
					return false;
				}
				fragments.push(payload);
				fragmentBytes += payload.length;
				if (fin) {
					const whole = concatBytes(fragments);
					fragments = null;
					fragmentBytes = 0;
					deliver(whole);
				}
				return true;
			default:
				protocolError(1002, `unknown opcode ${opcode}`);
				return false;
		}
	}

	duplex.onData((chunk) => {
		if (transportClosed) return;
		queue.push(chunk);
		if (!upgraded && !readHead()) return;
		while (!transportClosed && readFrame()) {
			// one frame at a time
		}
	});

	duplex.onEnd((end) => {
		if (transportClosed) return;
		const truncated = queue.length > 0 || fragments !== null;
		finish({
			reason: !upgraded
				? `connection ended before the WebSocket upgrade: ${end.reason}`
				: truncated
					? `connection ended inside a WebSocket frame: ${end.reason}`
					: end.reason,
			clean: false,
			error: end.error,
			stderr: end.stderr,
		});
	});

	const channel: MessageChannel = {
		send: (text) => {
			if (ended || closeSent) return;
			writeFrame(OP_TEXT, utf8Bytes(text));
		},
		onMessage: (handler) => {
			messageHandlers.push(handler);
		},
		onEnd: (handler) => {
			if (ended) handler(ended);
			else endHandlers.push(handler);
		},
		close: () => {
			if (ended) return;
			sendClose(1000);
			// The channel is over for its user now; the duplex waits briefly for
			// the server's close frame, as the RFC asks, then ends either way.
			ended = { reason: 'closed', clean: true };
			messageHandlers.length = 0;
			for (const handler of endHandlers.splice(0)) handler(ended);
			if (!transportClosed) closeTimer = setTimer(closeTransport, options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS);
		},
	};

	duplex.write(
		utf8Bytes(
			`GET ${options.path ?? '/'} HTTP/1.1\r\n` +
				`Host: ${options.host ?? 'localhost'}\r\n` +
				'Upgrade: websocket\r\n' +
				'Connection: Upgrade\r\n' +
				`Sec-WebSocket-Key: ${key}\r\n` +
				'Sec-WebSocket-Version: 13\r\n\r\n',
		),
	);
	return upgrade;
}
