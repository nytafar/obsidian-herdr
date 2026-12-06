/**
 * Test doubles for the Codex App Server transport (spec 0.12.0, §6.3):
 *
 * - {@link memoryDuplex}: a {@link ByteDuplex} whose other end the test
 *   holds, byte for byte;
 * - {@link FakeWebSocketServer}: the server side of a WebSocket on that end,
 *   which answers the upgrade, unmasks the client's frames and sends frames
 *   of its own, whole, split, or broken on purpose;
 * - {@link memoryChannelPair}: a {@link MessageChannel} and the server's end
 *   of it, for the layers above the WebSocket.
 */

import { createHash } from 'node:crypto';
import type { ByteDuplex, DuplexEnd } from '../../src/codex/duplex';
import type { ChannelEnd, MessageChannel } from '../../src/codex/wsClient';

/** The server's end of a {@link memoryDuplex}. */
export interface DuplexPeer {
	/** Everything the client wrote, in order. */
	written: Uint8Array[];
	onWrite: ((bytes: Uint8Array) => void) | null;
	/** Delivers bytes to the client. */
	push(bytes: Uint8Array | string): void;
	/** Ends the duplex from the server side. */
	end(reason?: string): void;
	closedByClient: boolean;
}

export function memoryDuplex(): { duplex: ByteDuplex; peer: DuplexPeer } {
	const dataHandlers: ((bytes: Uint8Array) => void)[] = [];
	const endHandlers: ((end: DuplexEnd) => void)[] = [];
	let ended: DuplexEnd | null = null;
	const fire = (end: DuplexEnd): void => {
		if (ended) return;
		ended = end;
		for (const handler of endHandlers.splice(0)) handler(end);
	};
	const peer: DuplexPeer = {
		written: [],
		onWrite: null,
		push: (bytes) => {
			if (ended) return;
			const data = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes;
			for (const handler of dataHandlers) handler(data);
		},
		end: (reason = 'server went away') => fire({ reason }),
		closedByClient: false,
	};
	const duplex: ByteDuplex = {
		write: (bytes) => {
			if (ended) return;
			peer.written.push(bytes);
			peer.onWrite?.(bytes);
		},
		onData: (handler) => dataHandlers.push(handler),
		onEnd: (handler) => {
			if (ended) handler(ended);
			else endHandlers.push(handler);
		},
		close: () => {
			peer.closedByClient = true;
			fire({ reason: 'closed' });
		},
	};
	return { duplex, peer };
}

export interface ClientFrame {
	fin: boolean;
	opcode: number;
	masked: boolean;
	mask: Uint8Array;
	payload: Uint8Array;
	text: string;
}

/** Builds a server frame: unmasked unless told otherwise. */
export function serverFrame(
	opcode: number,
	payload: Uint8Array | string,
	{ fin = true, mask, rsv = 0 }: { fin?: boolean; mask?: Uint8Array; rsv?: number } = {},
): Uint8Array {
	const body = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : Buffer.from(payload);
	const length = body.length;
	let header: Buffer;
	if (length < 126) {
		header = Buffer.from([(fin ? 0x80 : 0) | rsv | opcode, (mask ? 0x80 : 0) | length]);
	} else if (length < 0x10000) {
		header = Buffer.alloc(4);
		header[0] = (fin ? 0x80 : 0) | rsv | opcode;
		header[1] = (mask ? 0x80 : 0) | 126;
		header.writeUInt16BE(length, 2);
	} else {
		header = Buffer.alloc(10);
		header[0] = (fin ? 0x80 : 0) | rsv | opcode;
		header[1] = (mask ? 0x80 : 0) | 127;
		header.writeBigUInt64BE(BigInt(length), 2);
	}
	if (!mask) return new Uint8Array(Buffer.concat([header, body]));
	const masked = Buffer.from(body.map((byte, at) => byte ^ (mask[at % 4] ?? 0)));
	return new Uint8Array(Buffer.concat([header, Buffer.from(mask), masked]));
}

/** Reads client frames off a byte stream, as a server must: masked, any size. */
export class FrameReader {
	private buffer = Buffer.alloc(0);
	readonly frames: ClientFrame[] = [];

	push(bytes: Uint8Array): ClientFrame[] {
		this.buffer = Buffer.concat([this.buffer, Buffer.from(bytes)]);
		const out: ClientFrame[] = [];
		for (;;) {
			if (this.buffer.length < 2) break;
			const b0 = this.buffer[0] ?? 0;
			const b1 = this.buffer[1] ?? 0;
			let length = b1 & 0x7f;
			let at = 2;
			if (length === 126) {
				if (this.buffer.length < 4) break;
				length = this.buffer.readUInt16BE(2);
				at = 4;
			} else if (length === 127) {
				if (this.buffer.length < 10) break;
				length = Number(this.buffer.readBigUInt64BE(2));
				at = 10;
			}
			const masked = (b1 & 0x80) !== 0;
			const mask = masked ? this.buffer.subarray(at, at + 4) : Buffer.alloc(4);
			if (masked) at += 4;
			if (this.buffer.length < at + length) break;
			const payload = Buffer.from(this.buffer.subarray(at, at + length).map((byte, k) => byte ^ (mask[k % 4] ?? 0)));
			out.push({
				fin: (b0 & 0x80) !== 0,
				opcode: b0 & 0x0f,
				masked,
				mask: new Uint8Array(mask),
				payload: new Uint8Array(payload),
				text: payload.toString('utf8'),
			});
			this.buffer = this.buffer.subarray(at + length);
		}
		this.frames.push(...out);
		return out;
	}
}

export function acceptFor(key: string): string {
	return createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
}

/**
 * The server side of one WebSocket over a {@link memoryDuplex}: reads the
 * upgrade request, and (unless told to hold) answers it correctly.
 */
export class FakeWebSocketServer {
	readonly reader = new FrameReader();
	request = '';
	key = '';
	private headDone = false;
	private pendingHead = '';
	/** Text messages the client sent, from whole text frames. */
	readonly messages: string[] = [];
	onMessage: ((text: string) => void) | null = null;

	constructor(
		readonly peer: DuplexPeer,
		private readonly answer: 'auto' | 'hold' = 'auto',
	) {
		peer.onWrite = (bytes) => this.receive(bytes);
	}

	private receive(bytes: Uint8Array): void {
		if (!this.headDone) {
			this.pendingHead += Buffer.from(bytes).toString('latin1');
			const end = this.pendingHead.indexOf('\r\n\r\n');
			if (end < 0) return;
			this.request = this.pendingHead.slice(0, end);
			this.key = /Sec-WebSocket-Key: (\S+)/i.exec(this.request)?.[1] ?? '';
			this.headDone = true;
			const rest = Buffer.from(this.pendingHead.slice(end + 4), 'latin1');
			if (this.answer === 'auto') this.acceptUpgrade();
			if (rest.length) this.frames(rest);
			return;
		}
		this.frames(bytes);
	}

	private frames(bytes: Uint8Array): void {
		for (const frame of this.reader.push(bytes)) {
			if (frame.opcode === 0x1) {
				this.messages.push(frame.text);
				this.onMessage?.(frame.text);
			}
		}
	}

	upgradeResponse(accept = acceptFor(this.key), extra = ''): string {
		return `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n${extra}\r\n`;
	}

	acceptUpgrade(): void {
		this.peer.push(this.upgradeResponse());
	}

	sendText(text: string): void {
		this.peer.push(serverFrame(0x1, text));
	}
}

/** A {@link MessageChannel} for the client, and the server's end of it, in memory, synchronous. */
export interface ChannelServer {
	/** Messages the client sent, as text. */
	sent: string[];
	onClientMessage: ((text: string) => void) | null;
	/** Delivers a message to the client. */
	send(text: string): void;
	/** Delivers a message even after the end, as a misbehaving transport might. */
	leak(text: string): void;
	/** Ends the channel from the server side. */
	end(reason?: string): void;
	closedByClient: boolean;
}

export function memoryChannelPair(): { channel: MessageChannel; server: ChannelServer } {
	const messageHandlers: ((text: string) => void)[] = [];
	const endHandlers: ((end: ChannelEnd) => void)[] = [];
	let ended: ChannelEnd | null = null;
	const fire = (end: ChannelEnd): void => {
		if (ended) return;
		ended = end;
		for (const handler of endHandlers.splice(0)) handler(end);
	};
	const server: ChannelServer = {
		sent: [],
		onClientMessage: null,
		send: (text) => {
			if (ended) return;
			for (const handler of messageHandlers) handler(text);
		},
		leak: (text) => {
			for (const handler of messageHandlers) handler(text);
		},
		end: (reason = 'server went away') => fire({ reason, clean: false }),
		closedByClient: false,
	};
	const channel: MessageChannel = {
		send: (text) => {
			if (ended) return;
			server.sent.push(text);
			server.onClientMessage?.(text);
		},
		onMessage: (handler) => messageHandlers.push(handler),
		onEnd: (handler) => {
			if (ended) handler(ended);
			else endHandlers.push(handler);
		},
		close: () => {
			server.closedByClient = true;
			fire({ reason: 'closed', clean: true });
		},
	};
	return { channel, server };
}
