/**
 * The phone's transcript source over the relay's tails (spec-relay-v2,
 * sections 4.4 and 7): the relay follows the file on its own disk and pushes
 * what is appended, from a byte cursor the phone keeps, so a session opens
 * with what lies after the cursor (nothing, most often) and a line written on
 * the host arrives without a poll or a whole-file read on the core.
 *
 * It stands in front of herdr-core's `file.read` source
 * (`../hc/transcriptSource.ts`) and picks per path:
 *
 * - **The relay's tail**, when the socket speaks protocol 2 and the relay
 *   serves transcript roots (the `tail` capability).
 * - **hc's source**, as before, for a relay that speaks protocol 1 or has no
 *   roots, for a file the relay refuses (`forbidden`: outside its roots, or
 *   not a `.jsonl`), and for a tail past the relay's limit of eight. A tail
 *   opened before the phone knows what the relay speaks starts on hc and
 *   moves to the relay when the handshake says it can, as a restart.
 *
 * How a tail reads:
 *
 * - **The cursor** is `(epoch, offset)`: which file, and the byte just past
 *   the last whole line this phone holds, with the count of lines before it.
 *   The transcript cache (`../hc/transcriptCache.ts`) keeps it as the entry's
 *   identity and position, so the phone's kept turns carry it across an app
 *   kill.
 * - **A session's own tail** (`startNearEnd`) paints what the cache holds at
 *   once, then asks the relay from the cursor. A continuation appends; a
 *   `restart` (no cursor, another file, or a cursor more than a window
 *   behind) replaces the lot with the newest window and says how many lines
 *   lie before it. A model fed the kept lines and then the continuation
 *   holds what one fed from the file holds.
 * - **Message 1's tail.** A dial names the open sessions' cursors in its
 *   first message, so the answer comes with the handshake; the tail takes
 *   that one over instead of asking again. A continuation that does not
 *   start where this phone's lines end is not used: the tail asks again from
 *   its own cursor.
 * - **A read from the start** (earlier turns, a subagent's transcript) opens
 *   the tail first, which says where the newest window begins, reads the
 *   bytes before it with `file.read` in pieces, and then follows on with the
 *   window and what is appended. With the session's lines in the cache, only
 *   the bytes before them are read.
 * - **A new socket** (the phone came back, the relay restarted) opens every
 *   tail again from its cursor. Nothing is read twice.
 * - **A file that is not there yet**, or an I/O error, is asked for again
 *   after a second, then more slowly, and at once when the core says
 *   something happened.
 *
 * No Node and no DOM.
 */

import { clearTimer, setTimer } from '../hostTimers';
import type { HcTimers } from '../hc/client';
import type { HcTranscriptCache } from '../hc/transcriptCache';
import type { TailOptions, TranscriptLines, TranscriptSource, TranscriptStream } from '../native/transcriptSource';
import { RelayRequestError, type RelayMux, type RelayTail, type RelayTailData } from './mux';
import { RELAY_CAP, type RelayProtocol, type RelayTailRequest } from './protocol';

/** What a session's tail opens with: the newest whole lines in this many bytes (the relay's own default). */
export const RELAY_TAIL_WINDOW = 256 * 1024;
/** The tails message 1 may name (spec 4.1). */
export const EARLY_TAILS_MAX = 3;
/** One `file.read` of a read from the start. */
const HEAD_PIECE = 512 * 1024;
/** One `file.read` of a file wanted whole. */
const READ_PIECE = 4 * 1024 * 1024;
/** The first wait before a file that was not there, or would not be read, is asked for again. */
const RETRY_MS = 1000;
const RETRY_MAX_MS = 8000;
/** A kick asks again no sooner than this after the last try. */
const KICK_MIN_MS = 250;
/** A line this long is remembered by its place in the file, for when the cache has let it go. */
const LONG_LINE_BYTES = 8 * 1024;
const LONG_LINES_MAX = 2000;
const REFUSED_MAX = 256;

const defaultTimers: HcTimers = {
	set: (callback, ms) => setTimer(callback, ms),
	clear: (handle) => clearTimer(handle as ReturnType<typeof setTimer>),
};

/** Where a relay tail reads on from, as the transcript cache keeps it. */
export interface RelayPosition {
	/** The byte just past the last whole line held. */
	offset: number;
	/** The count of lines before that byte. */
	line: number;
}

/** A cache entry's position, when a relay tail wrote it. */
export function relayPosition(value: unknown): RelayPosition | null {
	if (!value || typeof value !== 'object') return null;
	const { offset, line } = value as Record<string, unknown>;
	if (typeof offset !== 'number' || typeof line !== 'number') return null;
	if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(line) || offset < 0 || line < 0) return null;
	return { offset, line };
}

/** A session's place in its transcript, for message 1: the path, and the cursor when this phone holds lines. */
export interface RelayTailCursor {
	path: string;
	epoch?: string;
	offset?: number;
}

/**
 * The tails message 1 names: the sessions open now first, then the ones
 * this phone kept (`kept`, newest first), each path once, at most
 * {@link EARLY_TAILS_MAX}. Asked as a session's own tail asks, so the tail
 * can take the answer over.
 */
export function earlyTails(
	open: readonly RelayTailCursor[],
	kept: readonly RelayTailCursor[] = [],
	window: number = RELAY_TAIL_WINDOW,
): RelayTailRequest[] {
	const out: RelayTailRequest[] = [];
	const seen = new Set<string>();
	for (const cursor of [...open, ...kept]) {
		if (out.length >= EARLY_TAILS_MAX) break;
		if (!cursor.path || seen.has(cursor.path)) continue;
		seen.add(cursor.path);
		out.push({
			id: out.length + 1,
			path: cursor.path,
			window,
			partial: true,
			...(cursor.epoch !== undefined && cursor.offset !== undefined ? { epoch: cursor.epoch, offset: cursor.offset } : {}),
		});
	}
	return out;
}

/** The part of the phone's relay session the source reads (`./session.ts`). */
export interface RelayTailSession {
	/** The mux of the protocol 2 socket that is up; null otherwise. */
	readonly mux: RelayMux | null;
	/** What the relay spoke last, or is expected to; null when unknown. */
	readonly protocol: RelayProtocol | null;
	onMux(listener: (mux: RelayMux) => void): () => void;
	onLegacy(listener: () => void): () => void;
}

/** The source behind this one: herdr-core's, with what it says of unconfirmed tails. */
export interface FallbackTranscriptSource extends TranscriptSource {
	unconfirmed?(path: string): boolean;
	onConfirmed?(listener: (path: string) => void): () => void;
}

export interface RelayTranscriptOptions {
	session: RelayTailSession;
	fallback: FallbackTranscriptSource;
	/** Shared with the fallback and across connections, so a reconnect keeps what was read. */
	cache: HcTranscriptCache;
	/** What tells this runtime's files from another's in {@link cache}: its id. */
	cacheKey: string;
	timers?: HcTimers;
	/** The newest bytes a session's tail opens with. */
	window?: number;
	/** The core's events, as a hint that a file not there yet may be now. */
	scope?: { onIngested(listener: (address: string | null, type: string) => void): () => void };
	now?: () => number;
}

const decoder = new TextDecoder();

function kindOf(error: unknown): string {
	return error instanceof RelayRequestError ? error.kind : 'io';
}

function concat(chunks: readonly Uint8Array[]): Uint8Array {
	if (chunks.length === 1) return chunks[0] as Uint8Array;
	let total = 0;
	for (const chunk of chunks) total += chunk.length;
	const out = new Uint8Array(total);
	let at = 0;
	for (const chunk of chunks) {
		out.set(chunk, at);
		at += chunk.length;
	}
	return out;
}

/** Whole lines, newline and all; `text` ends in one. */
function splitLines(text: string): string[] {
	const out: string[] = [];
	let start = 0;
	for (;;) {
		const end = text.indexOf('\n', start);
		if (end === -1) break;
		out.push(text.slice(start, end + 1));
		start = end + 1;
	}
	return out;
}

/** The bytes `lines` take in the file, as UTF-8. */
function byteLength(lines: readonly string[]): number {
	const encoder = new TextEncoder();
	let bytes = 0;
	for (const line of lines) bytes += encoder.encode(line).length;
	return bytes;
}

/** Where the long lines of one file are: line (from 1) to byte offset and length, newline included. */
interface LongLines {
	epoch: string;
	at: Map<number, [number, number]>;
}

export class RelayTranscriptSource implements TranscriptSource {
	readonly cache: HcTranscriptCache;
	readonly timers: HcTimers;
	readonly window: number;
	readonly fallback: FallbackTranscriptSource;
	readonly now: () => number;
	private readonly session: RelayTailSession;
	private readonly cachePrefix: string;
	private readonly tails = new Set<RelayFrontTail>();
	/** Paths the relay will not serve: hc reads them. */
	private readonly refused = new Set<string>();
	/** Paths whose tail painted what memory held and has had no answer from the relay since, by that tail. */
	private readonly unchecked = new Map<string, object>();
	private readonly confirmListeners = new Set<(path: string) => void>();
	private readonly longLines = new Map<string, LongLines>();
	private readonly offs: (() => void)[] = [];

	constructor(options: RelayTranscriptOptions) {
		this.session = options.session;
		this.fallback = options.fallback;
		this.cache = options.cache;
		this.cachePrefix = options.cacheKey;
		this.timers = options.timers ?? defaultTimers;
		this.window = Math.max(4096, options.window ?? RELAY_TAIL_WINDOW);
		this.now = options.now ?? (() => Date.now());
		this.offs.push(
			options.session.onMux((mux) => {
				for (const tail of [...this.tails]) tail.muxUp(mux);
			}),
			options.session.onLegacy(() => {
				for (const tail of [...this.tails]) tail.legacy();
			}),
		);
		const confirmed = options.fallback.onConfirmed?.((path) => this.emitConfirmed(path));
		if (confirmed) this.offs.push(confirmed);
		const kicks = options.scope?.onIngested(() => {
			for (const tail of [...this.tails]) tail.kick();
		});
		if (kicks) this.offs.push(kicks);
	}

	/** Stops listening to the session and the core. Tails are closed by whoever opened them. */
	dispose(): void {
		for (const off of this.offs.splice(0)) off();
	}

	/** The cache key of `path` on this source's runtime, as hc's source makes it. */
	cacheKeyOf(path: string): string {
		return `${this.cachePrefix}\n${path}`;
	}

	/** The mux that is up, when the relay serves transcripts. */
	relay(): RelayMux | null {
		const mux = this.session.mux;
		return mux && mux.has(RELAY_CAP.tail) ? mux : null;
	}

	/**
	 * Where `path` is read: the relay's tails; hc's `file.read`; or the
	 * relay's once its socket is up (`wait`), for a relay known to speak
	 * protocol 2.
	 */
	route(path: string): 'relay' | 'fallback' | 'wait' {
		if (this.refused.has(path)) return 'fallback';
		const mux = this.session.mux;
		if (mux) return mux.has(RELAY_CAP.tail) ? 'relay' : 'fallback';
		return this.session.protocol === 2 ? 'wait' : 'fallback';
	}

	/** The relay answered `forbidden` for `path`: hc reads it from now on. */
	refuse(path: string): void {
		if (this.refused.size >= REFUSED_MAX) this.refused.clear();
		this.refused.add(path);
	}

	/** Whether `path` was refused by the relay. */
	isRefused(path: string): boolean {
		return this.refused.has(path);
	}

	/**
	 * Whether `path`'s tail shows what memory held of the file and has not
	 * yet had an answer that confirms or replaces it.
	 */
	unconfirmed(path: string): boolean {
		return this.unchecked.has(path) || this.fallback.unconfirmed?.(path) === true;
	}

	/** Calls `listener` with a path once its tail's first answer came; returns the release. */
	onConfirmed(listener: (path: string) => void): () => void {
		this.confirmListeners.add(listener);
		return () => this.confirmListeners.delete(listener);
	}

	markUnchecked(path: string, tail: object): void {
		this.unchecked.set(path, tail);
	}

	confirmed(path: string, tail: object): void {
		if (this.unchecked.get(path) !== tail) return;
		this.unchecked.delete(path);
		this.emitConfirmed(path);
	}

	private emitConfirmed(path: string): void {
		for (const listener of [...this.confirmListeners]) listener(path);
	}

	/**
	 * Where the session tails open now stand, the ones being looked at first
	 * and the newest of those first: what message 1 of the next dial asks for
	 * ({@link earlyTails}).
	 */
	cursors(): RelayTailCursor[] {
		const open = [...this.tails].reverse().filter((tail) => tail.early);
		return [...open.filter((tail) => !tail.isPaused), ...open.filter((tail) => tail.isPaused)].map((tail) => tail.cursor());
	}

	/** The whole file, or null when it is not there or cannot be read. */
	async read(path: string): Promise<string | null> {
		const mux = this.refused.has(path) ? null : this.relay();
		if (!mux) return this.fallback.read(path);
		try {
			const stream = new TextDecoder();
			let text = '';
			for (let offset = 0; ; ) {
				const piece = await mux.fileRead(path, offset, READ_PIECE);
				text += stream.decode(piece, { stream: true });
				offset += piece.length;
				if (piece.length < READ_PIECE) return text + stream.decode();
			}
		} catch (error) {
			const kind = kindOf(error);
			if (kind === 'not_found') return null;
			if (kind === 'forbidden') this.refuse(path);
			// Outside the relay's roots, not a transcript, or the relay would not: hc decides.
			return this.fallback.read(path);
		}
	}

	/**
	 * The names in a folder. There only while something can list: the relay,
	 * or a fallback that can (`TranscriptSource.list` is optional, and a
	 * caller asks whether it is there).
	 */
	get list(): ((folder: string) => Promise<string[] | null>) | undefined {
		if (!this.relay() && !this.fallback.list) return undefined;
		return (folder) => this.listFolder(folder);
	}

	private async listFolder(folder: string): Promise<string[] | null> {
		const mux = this.refused.has(folder) ? null : this.relay();
		if (mux) {
			try {
				const entries = JSON.parse(decoder.decode((await mux.fileList(folder)).body)) as unknown;
				if (!Array.isArray(entries)) return null;
				return entries
					.map((entry) => (entry && typeof entry === 'object' ? (entry as { name?: unknown }).name : undefined))
					.filter((name): name is string => typeof name === 'string');
			} catch (error) {
				const kind = kindOf(error);
				if (kind === 'not_found') return null;
				if (kind === 'forbidden') this.refuse(folder);
			}
		}
		return (await this.fallback.list?.(folder)) ?? null;
	}

	/** One line: from the cache, else by its place in the file when the tail noted it, else as hc reads it. */
	async readLine(path: string, line: number): Promise<string | null> {
		const held = this.cache.line(this.cacheKeyOf(path), line);
		if (held !== undefined) return held.slice(0, -1);
		const at = this.longLines.get(path)?.at.get(line);
		const mux = at && !this.refused.has(path) ? this.relay() : null;
		if (at && mux) {
			try {
				const bytes = await mux.fileRead(path, at[0], at[1]);
				if (bytes.length === at[1] && bytes[bytes.length - 1] === 0x0a) return decoder.decode(bytes.subarray(0, bytes.length - 1));
			} catch {
				// hc reads it, below.
			}
		}
		return (await this.fallback.readLine?.(path, line)) ?? null;
	}

	open(path: string, onLines: TranscriptLines, options: TailOptions = {}): TranscriptStream {
		const tail = new RelayFrontTail(this, path, onLines, options);
		this.tails.add(tail);
		tail.start();
		return tail;
	}

	/** A tail closed: what was noted of its file goes when no other tail reads it. */
	closed(tail: RelayFrontTail): void {
		this.tails.delete(tail);
		for (const other of this.tails) if (other.path === tail.path) return;
		this.longLines.delete(tail.path);
	}

	/** Notes where the long lines among `whole` are: lines `first..` of the file `epoch`, from byte `offset`. */
	noteLines(path: string, epoch: string, first: number, whole: Uint8Array, offset: number): void {
		let entry = this.longLines.get(path);
		if (!entry || entry.epoch !== epoch) {
			entry = { epoch, at: new Map() };
			this.longLines.set(path, entry);
		}
		let start = 0;
		let line = first;
		for (let end = whole.indexOf(0x0a); end !== -1; end = whole.indexOf(0x0a, start)) {
			const length = end + 1 - start;
			if (length >= LONG_LINE_BYTES) {
				if (entry.at.size >= LONG_LINES_MAX) {
					const oldest = entry.at.keys().next();
					if (!oldest.done) entry.at.delete(oldest.value);
				}
				entry.at.set(line, [offset + start, length]);
			}
			start = end + 1;
			line++;
		}
	}

	/** The file at `path` is another one now: what was noted of it is void. */
	forgetLines(path: string): void {
		this.longLines.delete(path);
	}
}

/** The bytes of a file before the window a read from the start opened with. */
interface Head {
	/** Where the window (or the cache's lines) begins; -1 until the relay has said. */
	goal: number;
	/** The lines the file has before {@link goal}. */
	expect: number;
	/** Bytes read so far. */
	next: number;
	/** Where the next line to deliver starts. */
	lineStart: number;
	/** Lines delivered so far. */
	lines: number;
	/** A line cut by the end of a piece. */
	carry: Uint8Array[];
	running: boolean;
	done: boolean;
}

function newHead(): Head {
	return { goal: -1, expect: 0, next: 0, lineStart: 0, lines: 0, carry: [], running: false, done: false };
}

/**
 * One followed file: on the relay's tail, or handed to hc's source. See the
 * module comment for the reading rules.
 */
class RelayFrontTail implements TranscriptStream {
	private mode: 'relay' | 'fallback' = 'relay';
	/** Why hc reads it. `refused` and `limit` stay; `other` ends when a socket offers tails. */
	private why: 'refused' | 'limit' | 'other' | null = null;
	/** hc's tail, while it reads the file. */
	private stream: TranscriptStream | null = null;
	private mux: RelayMux | null = null;
	private handle: RelayTail | null = null;
	/** Counts the tails opened on the relay: an answer for an earlier one is dropped. */
	private generation = 0;

	/** Which file the lines held are of. */
	private epoch = '';
	/** Whether `(epoch, offset)` says where the lines this phone holds end. */
	private have = false;
	/** The byte past the last whole line taken. */
	private offset = 0;
	/** The count of lines before {@link offset}. */
	private line = 0;
	/** The byte past the last message taken, a cut line's first pieces included. */
	private sent = 0;
	/** The first pieces of a line longer than a message (`cont`). */
	private carry: Uint8Array[] = [];

	/** A read from the start: the bytes before the window. Null for a session's own tail. */
	private head: Head | null = null;
	/** The cache's lines, from the head's goal to the cursor, delivered once the head is read. */
	private middle: readonly string[] | null = null;
	/** What the tail sent while the head was still being read. */
	private queue: { data: RelayTailData; bytes: Uint8Array }[] = [];

	private restartPending = false;
	private skippedPending = 0;
	private deliveredAny = false;
	/** The unended last line as last said. */
	private shownPartial = '';
	private paused = false;
	private closedFlag = false;
	private retry: unknown = null;
	private retryMs = RETRY_MS;
	/** Whether the wait is for a file that was not there, which a kick may end. */
	private waitingForFile = false;
	private lastTry = 0;
	/** Continuations in a row that did not start where this phone's lines end. */
	private mismatches = 0;
	private readonly key: string;
	private readonly caching: boolean;
	private readonly fromStart: boolean;

	constructor(
		private readonly source: RelayTranscriptSource,
		readonly path: string,
		private readonly onLines: TranscriptLines,
		private readonly options: TailOptions,
	) {
		this.key = source.cacheKeyOf(path);
		this.fromStart = options.startNearEnd !== true;
		// The session's own tail keeps the cache, and any tail of a file it holds (a read of earlier turns).
		this.caching = !this.fromStart || source.cache.has(this.key);
	}

	/** Whether message 1 of a dial may ask for this tail: a session's own, read by the relay. */
	get early(): boolean {
		return !this.closedFlag && this.mode === 'relay' && this.head === null;
	}

	get isPaused(): boolean {
		return this.paused;
	}

	cursor(): RelayTailCursor {
		return { path: this.path, ...(this.have ? { epoch: this.epoch, offset: this.offset } : {}) };
	}

	start(): void {
		if (this.source.route(this.path) === 'fallback') {
			this.toFallback(this.source.isRefused(this.path) ? 'refused' : 'other');
			return;
		}
		this.begin();
		const mux = this.source.relay();
		if (mux) this.attach(mux);
	}

	/** What the cache holds of the file: painted at once by a session's tail, held back by a read from the start. */
	private begin(): void {
		this.head = this.fromStart ? newHead() : null;
		const held = this.caching ? this.source.cache.get(this.key) : undefined;
		if (!held) return;
		const at = relayPosition(held.position);
		const cursor = at && at.line === held.first - 1 + held.lines.length ? at : null;
		if (this.head) {
			if (!cursor) return;
			const start = cursor.offset - byteLength(held.lines);
			if (start < 0) return;
			this.setCursor(held.identity, cursor.offset, cursor.line);
			this.middle = held.lines;
			this.head.goal = start;
			this.head.expect = held.first - 1;
			return;
		}
		// Lines hc's source read are the file's too, and are painted; they carry no cursor.
		if (cursor) this.setCursor(held.identity, cursor.offset, cursor.line);
		this.skippedPending += held.first - 1;
		this.source.markUnchecked(this.path, this);
		this.deliverWhole(held.lines);
	}

	private setCursor(epoch: string, offset: number, line: number): void {
		this.epoch = epoch;
		this.offset = offset;
		this.sent = offset;
		this.line = line;
		this.have = true;
	}

	// ------------------------------------------------------------- the relay

	/** A socket came up. */
	muxUp(mux: RelayMux): void {
		if (this.closedFlag) return;
		const serves = mux.has(RELAY_CAP.tail);
		if (this.mode === 'fallback') {
			if (this.why === 'other' && serves) this.toRelay(mux);
			return;
		}
		if (serves) this.attach(mux);
		else this.toFallback('other');
	}

	/** The relay speaks protocol 1. */
	legacy(): void {
		if (!this.closedFlag && this.mode === 'relay') this.toFallback('other');
	}

	/** Something happened on the core: a file that was not there may be now. */
	kick(): void {
		if (this.retry === null || !this.waitingForFile || this.source.now() - this.lastTry < KICK_MIN_MS) return;
		this.clearRetry();
		this.reopen();
	}

	/** Opens the tail on `mux` from the cursor, or takes over the one message 1 opened. */
	private attach(mux: RelayMux): void {
		if (this.closedFlag || this.mode !== 'relay') return;
		this.clearRetry();
		this.lastTry = this.source.now();
		const generation = ++this.generation;
		const old = this.handle;
		this.handle = null;
		if (old && this.mux && !this.mux.ended) old.close();
		this.mux = mux;
		// Asked again from the last whole line: a cut line's first pieces, and what waited for the head, come again.
		this.carry = [];
		this.queue = [];
		this.sent = this.offset;
		const handlers = {
			onData: (data: RelayTailData, bytes: Uint8Array): void => {
				if (generation === this.generation) this.onData(data, bytes);
			},
			onError: (kind: string): void => {
				if (generation === this.generation) this.onError(kind);
			},
		};
		const early = this.head ? undefined : mux.earlyTails().find((asked) => asked.path === this.path);
		const handle =
			(early ? mux.adoptTail(early.id, handlers) : null) ??
			mux.openTail(
				{
					path: this.path,
					window: this.source.window,
					...(this.caching ? { partial: true } : {}),
					...(this.have ? { epoch: this.epoch, offset: this.offset } : {}),
				},
				handlers,
			);
		// What the taken-over tail had waiting may have made this one ask again already.
		if (generation !== this.generation) {
			handle.close();
			return;
		}
		this.handle = handle;
		if (this.paused) handle.pause();
		void this.runHead();
	}

	private reopen(): void {
		const mux = this.source.relay();
		if (mux && this.mode === 'relay') this.attach(mux);
	}

	private onData(data: RelayTailData, bytes: Uint8Array): void {
		if (this.closedFlag) return;
		this.retryMs = RETRY_MS;
		if (data.partial) {
			// The line being written, for a preview: only over the lines it follows.
			if (!this.have || data.epoch !== this.epoch || data.start !== this.sent) return;
		} else if (data.restart) {
			this.restarted(data);
			this.sent = data.end;
		} else if (!this.have || data.epoch !== this.epoch || data.start !== this.sent) {
			this.mismatch();
			return;
		} else {
			this.sent = data.end;
		}
		if (this.head && !this.head.done) {
			this.queue.push({ data, bytes });
			void this.runHead();
			return;
		}
		this.apply(data, bytes);
	}

	/**
	 * The relay answered with the newest window: there was no cursor, the
	 * file is another one, or the cursor lay too far behind. What this phone
	 * held of the file is void.
	 */
	private restarted(data: RelayTailData): void {
		const same = this.have && data.epoch === this.epoch;
		this.carry = [];
		this.queue = [];
		this.middle = null;
		this.shownPartial = '';
		if (this.caching) this.source.cache.drop(this.key);
		if (!same) this.source.forgetLines(this.path);
		const head = this.head;
		if (head) {
			// The same file, and the window begins at or past where the head was going: what it read stands.
			const keep = same && !head.done && head.goal >= 0 && data.start >= head.goal;
			if (!keep) {
				this.head = newHead();
				this.restartPending = this.deliveredAny;
				this.skippedPending = 0;
			}
			(this.head as Head).goal = data.start;
			(this.head as Head).expect = data.line;
		} else {
			this.restartPending = this.deliveredAny;
			this.skippedPending = data.line;
		}
		this.setCursor(data.epoch, data.start, data.line);
	}

	/**
	 * A continuation from somewhere this phone's lines do not end (message
	 * 1's cursor was older or newer than the kept turns, or a message went
	 * missing): asked again from its own cursor, and after that for the
	 * newest window.
	 */
	private mismatch(): void {
		this.mismatches++;
		if (this.mismatches > 3) {
			this.startOver();
			return;
		}
		if (this.mismatches > 1) this.have = false;
		this.reopen();
	}

	private apply(data: RelayTailData, bytes: Uint8Array): void {
		if (data.partial) {
			const text = decoder.decode(bytes);
			if (text !== this.shownPartial) {
				this.shownPartial = text;
				this.deliver([], text);
			}
			this.source.confirmed(this.path, this);
			return;
		}
		if (data.cont) {
			if (bytes.length) this.carry.push(bytes);
			return;
		}
		const whole = this.carry.length ? concat([...this.carry, bytes]) : bytes;
		this.carry = [];
		if (whole.length > 0 && whole[whole.length - 1] !== 0x0a) {
			// Not whole lines: nothing of it is taken.
			this.mismatch();
			return;
		}
		const lines = splitLines(decoder.decode(whole));
		if (lines.length) {
			if (this.caching) {
				this.source.cache.record(this.key, this.line + 1, lines, this.epoch, {
					offset: data.end,
					line: this.line + lines.length,
				} satisfies RelayPosition);
			}
			this.source.noteLines(this.path, this.epoch, this.line + 1, whole, this.offset);
			this.shownPartial = '';
		}
		this.line += lines.length;
		this.offset = data.end;
		this.mismatches = 0;
		this.deliverWhole(lines);
		this.source.confirmed(this.path, this);
	}

	private onError(kind: string): void {
		this.handle = null;
		if (kind === 'closed') {
			// The socket went: the next one opens the tail again from the cursor.
			this.mux = null;
			return;
		}
		if (kind === 'forbidden') {
			this.source.refuse(this.path);
			this.toFallback('refused');
		} else if (kind === 'unsupported') this.toFallback('other');
		else if (kind === 'limit') this.toFallback('limit');
		// Not there yet, or it would not be read: asked for again.
		else this.later(kind === 'not_found');
	}

	private later(forFile: boolean): void {
		if (this.closedFlag || this.retry !== null) return;
		this.waitingForFile = forFile;
		const ms = this.retryMs;
		this.retryMs = Math.min(this.retryMs * 2, RETRY_MAX_MS);
		this.retry = this.source.timers.set(() => {
			this.retry = null;
			this.reopen();
		}, ms);
	}

	private clearRetry(): void {
		if (this.retry !== null) this.source.timers.clear(this.retry);
		this.retry = null;
	}

	/** What was read no longer says what the file says: from nothing, a moment later, as a restart. */
	private startOver(): void {
		this.generation++;
		if (this.handle && this.mux && !this.mux.ended) this.handle.close();
		this.handle = null;
		if (this.caching) this.source.cache.drop(this.key);
		this.source.forgetLines(this.path);
		this.have = false;
		this.mismatches = 0;
		this.carry = [];
		this.queue = [];
		this.middle = null;
		if (this.head) this.head = newHead();
		this.later(false);
	}

	// ---------------------------------------------------- a read from the start

	/** Reads the bytes before the window, a piece at a time, then lets the window and the tail follow. */
	private async runHead(): Promise<void> {
		const head = this.head;
		const mux = this.mux;
		if (!head || head.done || head.running || head.goal < 0 || !mux || mux.ended || this.closedFlag) return;
		head.running = true;
		try {
			while (head.next < head.goal) {
				const want = Math.min(HEAD_PIECE, head.goal - head.next);
				const piece = await mux.fileRead(this.path, head.next, want);
				if (this.head !== head || this.closedFlag) return;
				// Shorter than the relay said it was a moment ago.
				if (piece.length !== want) throw new RelayRequestError('gone');
				head.next += piece.length;
				const end = piece.lastIndexOf(0x0a);
				if (end === -1) {
					head.carry.push(piece);
					continue;
				}
				const whole = concat([...head.carry, piece.subarray(0, end + 1)]);
				head.carry = end + 1 < piece.length ? [piece.subarray(end + 1)] : [];
				const lines = splitLines(decoder.decode(whole));
				this.source.noteLines(this.path, this.epoch, head.lines + 1, whole, head.lineStart);
				head.lineStart += whole.length;
				head.lines += lines.length;
				this.deliverWhole(lines);
			}
		} catch (error) {
			head.running = false;
			if (this.head !== head || this.closedFlag) return;
			const kind = kindOf(error);
			// The socket went: the next one reads on from where this stopped.
			if (kind === 'closed') return;
			if (kind === 'forbidden') {
				this.source.refuse(this.path);
				this.toFallback('refused');
			} else if (kind === 'unsupported') this.toFallback('other');
			else this.startOver();
			return;
		}
		head.running = false;
		if (this.head !== head || this.closedFlag) return;
		// The goal moved while a piece was on its way.
		if (head.next < head.goal) return void this.runHead();
		if (head.carry.length > 0 || head.lines !== head.expect) {
			// Not the bytes the window follows on from.
			this.startOver();
			return;
		}
		head.done = true;
		const middle = this.middle;
		this.middle = null;
		if (middle) this.deliverWhole(middle);
		for (const item of this.queue.splice(0)) this.apply(item.data, item.bytes);
		// A file that is all window, and empty: the restart is still news.
		this.deliver([]);
		this.source.confirmed(this.path, this);
	}

	// ------------------------------------------------------------ hc's source

	private toFallback(why: 'refused' | 'limit' | 'other'): void {
		if (this.closedFlag) return;
		this.generation++;
		this.clearRetry();
		if (this.handle && this.mux && !this.mux.ended) this.handle.close();
		this.handle = null;
		this.mux = null;
		this.head = null;
		this.middle = null;
		this.queue = [];
		this.carry = [];
		this.have = false;
		this.mode = 'fallback';
		this.why = why;
		// hc's source names a file by its first line and reads on by line count:
		// lines kept under the relay's cursor are not ones it can check.
		if (this.caching && relayPosition(this.source.cache.peek(this.key)?.position)) this.source.cache.drop(this.key);
		this.source.confirmed(this.path, this);
		// What this tail delivered is void when hc's begins.
		let first = this.deliveredAny;
		const stream = this.source.fallback.open(
			this.path,
			(lines, restart, tail, skipped) => {
				const again = first;
				first = false;
				this.deliveredAny = true;
				this.onLines(lines, restart === true || again, tail, skipped);
			},
			this.options,
		);
		if (this.closedFlag) {
			stream.close();
			return;
		}
		this.stream = stream;
		if (this.paused) stream.pause?.();
	}

	private toRelay(mux: RelayMux): void {
		this.stream?.close();
		this.stream = null;
		this.mode = 'relay';
		this.why = null;
		this.options.onProblem?.(null);
		// hc's lines carry no cursor: the relay answers with the newest window, as a restart.
		this.have = false;
		this.head = this.fromStart ? newHead() : null;
		this.attach(mux);
	}

	// ---------------------------------------------------------------- delivery

	/** Whole lines, newline and all: a blank one is not delivered, and counted as skipped. */
	private deliverWhole(whole: readonly string[]): void {
		const kept = whole.map((line) => line.slice(0, -1)).filter((line) => line !== '');
		this.skippedPending += whole.length - kept.length;
		this.deliver(kept);
	}

	private deliver(lines: string[], tail?: string): void {
		if (this.closedFlag || (!lines.length && !this.restartPending && !this.skippedPending && tail === undefined)) return;
		const restart = this.restartPending;
		const skipped = this.skippedPending;
		this.restartPending = false;
		this.skippedPending = 0;
		this.deliveredAny = true;
		if (skipped > 0) this.onLines(lines, restart, tail, skipped);
		else if (tail !== undefined) this.onLines(lines, restart, tail);
		else this.onLines(lines, restart);
	}

	// ------------------------------------------------------------- the stream

	pause(): void {
		if (this.closedFlag || this.paused) return;
		this.paused = true;
		if (this.mode === 'fallback') this.stream?.pause?.();
		else this.handle?.pause();
	}

	resume(): void {
		if (this.closedFlag || !this.paused) return;
		this.paused = false;
		if (this.mode === 'fallback') this.stream?.resume?.();
		else this.handle?.resume();
	}

	close(): void {
		if (this.closedFlag) return;
		this.closedFlag = true;
		this.generation++;
		this.clearRetry();
		if (this.handle && this.mux && !this.mux.ended) this.handle.close();
		this.handle = null;
		this.stream?.close();
		this.stream = null;
		this.queue = [];
		this.carry = [];
		this.middle = null;
		this.source.confirmed(this.path, this);
		this.source.closed(this);
	}
}
