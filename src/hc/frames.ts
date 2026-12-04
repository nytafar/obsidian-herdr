/**
 * herdr-core's framed wire format (ADR-0005; [[herdr-core-api]] §1, §3).
 *
 * `hello {framed: true}` is answered as one plain JSON line; after that line
 * both directions are frames: `[channel u32 LE][kind u8][len u32 LE][payload]`,
 * a 9-byte header and at most 16 MiB of payload. Channel 0 carries JSON-RPC,
 * one message per DATA frame; attach and event channels are numbered by the
 * core from 1 per connection.
 *
 * Pure: plain `Uint8Array`s, no `Buffer`, no Node, no Obsidian, so it runs
 * in a browser too (ADR-0012). The decoder is fed
 * whatever chunks the pipe delivers, and a frame split across chunks, or
 * several frames in one, come out the same.
 */

import { concatBytes, utf8Bytes, utf8Text } from '../bytes';

/** Frame kinds (herdr-core `wire.rs`). */
export const FrameKind = {
	/** Core to viewer: VT bytes, or event JSON lines. Viewer to core: input. */
	Data: 0,
	/** Viewer to core: u32 LE bytes consumed. Also on event channels. */
	Credit: 1,
	/** Both ways: viewer empty; core a JSON reason or empty. */
	Close: 2,
	/** u16 LE cols, u16 LE rows; exactly four bytes. */
	Resize: 3,
	/** Viewer to core: `1` gained, `0` lost. */
	Focus: 4,
	/** Viewer to core: JSON display facts. */
	Facts: 5,
	/** Viewer to core: terminal-emulator replies; only when both ends advertise it. */
	AutomaticInput: 6,
} as const;

export type FrameKindValue = (typeof FrameKind)[keyof typeof FrameKind];

export const FRAME_HEADER_BYTES = 9;
/** The core refuses larger payloads (`wire.rs`); so does this decoder. */
export const MAX_FRAME_PAYLOAD = 16 * 1024 * 1024;
/** The plain line before framing starts is a `hello` reply; bound it anyway. */
export const MAX_PLAIN_LINE = 1024 * 1024;

function view(bytes: Uint8Array): DataView {
	return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export interface Frame {
	channel: number;
	kind: number;
	payload: Uint8Array;
}

const EMPTY = new Uint8Array(0);

/** One frame as bytes. `payload` defaults to empty (CLOSE). */
export function encodeFrame(channel: number, kind: number, payload?: Uint8Array | string): Uint8Array {
	const body = payload === undefined ? EMPTY : typeof payload === 'string' ? utf8Bytes(payload) : payload;
	if (body.length > MAX_FRAME_PAYLOAD) {
		throw new RangeError(`frame payload of ${body.length} bytes exceeds ${MAX_FRAME_PAYLOAD}`);
	}
	const out = new Uint8Array(FRAME_HEADER_BYTES + body.length);
	const header = view(out);
	header.setUint32(0, channel >>> 0, true);
	header.setUint8(4, kind & 0xff);
	header.setUint32(5, body.length, true);
	out.set(body, FRAME_HEADER_BYTES);
	return out;
}

/** CREDIT: `bytes` more may be sent on `channel`. */
export function encodeCredit(channel: number, bytes: number): Uint8Array {
	const payload = new Uint8Array(4);
	view(payload).setUint32(0, Math.max(0, Math.min(bytes, 0xffffffff)) >>> 0, true);
	return encodeFrame(channel, FrameKind.Credit, payload);
}

/** RESIZE: the viewer's grid. */
export function encodeResize(channel: number, cols: number, rows: number): Uint8Array {
	const payload = new Uint8Array(4);
	const fields = view(payload);
	fields.setUint16(0, clampU16(cols), true);
	fields.setUint16(2, clampU16(rows), true);
	return encodeFrame(channel, FrameKind.Resize, payload);
}

/** A RESIZE payload read back, or null when it is not exactly four bytes. */
export function decodeResize(payload: Uint8Array): { cols: number; rows: number } | null {
	if (payload.length !== 4) return null;
	const fields = view(payload);
	return { cols: fields.getUint16(0, true), rows: fields.getUint16(2, true) };
}

/** A CREDIT payload read back, or null when it is not exactly four bytes. */
export function decodeCredit(payload: Uint8Array): number | null {
	return payload.length === 4 ? view(payload).getUint32(0, true) : null;
}

function clampU16(value: number): number {
	if (!Number.isFinite(value)) return 0;
	return Math.max(0, Math.min(Math.floor(value), 0xffff));
}

/** What {@link FrameDecoder.push} hands back, in wire order. */
export interface DecoderSink {
	/** A plain line, before framing started. The sink may call `startFrames()` here. */
	line(text: string): void;
	frame(frame: Frame): void;
	/** The stream is unusable from here on (an oversized frame or line). */
	error(error: Error): void;
}

/**
 * Splits a byte stream into the plain lines before framing and the frames
 * after it. The switch is the caller's: it calls {@link startFrames} from the
 * `line` callback that carried the framed `hello` reply, and the bytes after
 * that line in the same chunk are already read as frames.
 */
export class FrameDecoder {
	private buffer: Uint8Array = EMPTY;
	/**
	 * Chunks held back while the frame at the head of {@link buffer} is still
	 * incomplete: joined once, when there are enough bytes for it. Joining
	 * every chunk onto the pending bytes as it came would copy a large frame
	 * over and over (an 8 MB `file.read` reply in 64 KB chunks took 116 ms
	 * that way, against a few ms now; `scripts/bench/frame-decoder.ts`).
	 */
	private parked: Uint8Array[] = [];
	private parkedBytes = 0;
	/** Bytes {@link buffer} must hold before decoding can move on; 0 for any. */
	private need = 0;
	private framed = false;
	private failed = false;

	constructor(private readonly sink: DecoderSink) {}

	get isFramed(): boolean {
		return this.framed;
	}

	/** From the next byte on, the stream is frames. */
	startFrames(): void {
		this.framed = true;
	}

	push(chunk: Uint8Array): void {
		if (this.failed || chunk.length === 0) return;
		if (this.need > 0 && this.buffer.length + this.parkedBytes + chunk.length < this.need) {
			this.parked.push(chunk);
			this.parkedBytes += chunk.length;
			return;
		}
		if (this.parked.length > 0) {
			this.buffer = concatBytes([this.buffer, ...this.parked, chunk]);
			this.parked = [];
			this.parkedBytes = 0;
		} else {
			this.buffer = this.buffer.length === 0 ? chunk : concatBytes([this.buffer, chunk]);
		}
		this.need = 0;
		let offset = 0;
		for (;;) {
			if (!this.framed) {
				const newline = this.buffer.indexOf(0x0a, offset);
				if (newline === -1) {
					if (this.buffer.length - offset > MAX_PLAIN_LINE) {
						this.fail(new Error('herdr-core sent an oversized line before framing'));
						return;
					}
					break;
				}
				let text = utf8Text(this.buffer, offset, newline);
				if (text.endsWith('\r')) text = text.slice(0, -1);
				offset = newline + 1;
				if (text.trim().length > 0) this.sink.line(text);
				if (this.failed) return;
				continue;
			}
			if (this.buffer.length - offset < FRAME_HEADER_BYTES) {
				this.need = FRAME_HEADER_BYTES;
				break;
			}
			const header = view(this.buffer);
			const channel = header.getUint32(offset, true);
			const kind = header.getUint8(offset + 4);
			const length = header.getUint32(offset + 5, true);
			if (length > MAX_FRAME_PAYLOAD) {
				this.fail(new Error(`herdr-core sent a frame of ${length} bytes`));
				return;
			}
			const end = offset + FRAME_HEADER_BYTES + length;
			if (this.buffer.length < end) {
				this.need = FRAME_HEADER_BYTES + length;
				break;
			}
			// A copy: the shared buffer is sliced and dropped below.
			const payload = new Uint8Array(this.buffer.subarray(offset + FRAME_HEADER_BYTES, end));
			offset = end;
			this.sink.frame({ channel, kind, payload });
			if (this.failed) return;
		}
		this.buffer = offset >= this.buffer.length ? EMPTY : this.buffer.subarray(offset);
	}

	private fail(error: Error): void {
		this.failed = true;
		this.buffer = EMPTY;
		this.parked = [];
		this.parkedBytes = 0;
		this.sink.error(error);
	}
}
