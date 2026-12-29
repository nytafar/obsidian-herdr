/**
 * The transcript source (issue #93, ADR-0003, ADR-0006).
 *
 * Deliberately dumb: how to read a file whole and — from issue #94 — how to
 * follow it. Nothing here knows what a line means (that is the agent's parser,
 * `../agents/format.ts`), where an agent keeps its session (also the agent's
 * format) or which session is current (that is `./sessionModel.ts`). The
 * interface is "tail and read a path", which is the whole of what a runtime
 * kind supplies for a target whose transcripts are not on this machine
 * (herdr-core's `file.read` over its connection, ADR-0006).
 */

import { clearTimer, setTimer } from '../timers';
import { nodeFs, nodeFsPromises } from '../nodeOnDemand';

type FSWatcher = import('node:fs').FSWatcher;
type Stats = import('node:fs').Stats;
type FileHandle = import('node:fs/promises').FileHandle;

/**
 * Reading a transcript, on whatever host it lives. Two calls: `read` for a file
 * wanted once (a subagent's report), and `open` to follow one that is still
 * being written. Following is all this does — deciding *which* file to follow,
 * and what the lines mean, belongs to the session model and the parser.
 *
 * A runtime kind supplies one per target (`RuntimeKindAdapter.native`): herdr
 * and a local herdr-core read this machine's files ({@link
 * LocalTranscriptSource}); an SSH herdr-core will read over its connection.
 */
export interface TranscriptSource {
	/** The whole file, or null when it does not exist or cannot be read. */
	read(path: string): Promise<string | null>;
	/**
	 * The names in a folder, or null when it cannot be listed (#147): how a
	 * subagent whose records do not name it yet is found. Optional: a source
	 * that cannot list (herdr-core over SSH, whose `file.read` is all it has)
	 * leaves such a subagent unfollowed until its records name it.
	 */
	list?(folder: string): Promise<string[] | null>;
	/**
	 * Line `line` of the file (from 1, blank lines counted), without its
	 * newline, or null when it cannot be read. Optional: for a source whose
	 * every byte crosses a connection (herdr-core's `file.read`), so one
	 * record is read rather than the file; without it, `read` serves.
	 */
	readLine?(path: string, line: number): Promise<string | null>;
	/**
	 * Follows `path`, delivering whole lines: what the file already holds first,
	 * then every line appended to it, in order. A trailing partial line is held
	 * until its newline arrives. The file need not exist yet.
	 *
	 * `restart` is true when the file was replaced or truncated under the tail:
	 * every line delivered before is void, and the batch it comes with (which
	 * may be empty) is the file again from its start.
	 *
	 * `tail` is that held partial line as it stands at the end of the file
	 * (#138), for a preview and never as a line: it is delivered again, as a
	 * line, once its newline arrives. A source says it only when it changed, so
	 * a batch with no lines may come for the tail alone; '' or left out is the
	 * file ending in a newline. A source that cannot see the partial line (one
	 * that reads whole lines only) never says it.
	 *
	 * `skipped` is how many lines of the file before the batch's were not
	 * delivered: with a tail opened with {@link TailOptions.startNearEnd},
	 * its first batch (or the first after a restart) comes after the lines it
	 * did not read; after that, a source may skip a line it cannot send or a
	 * blank one. Lines delivered and skipped add up to the file's, blank ones
	 * included, so two reads of one file count the same.
	 */
	open(path: string, onLines: TranscriptLines, options?: TailOptions): TranscriptStream;
}

/** What a tail delivers to; see {@link TranscriptSource.open}. */
export type TranscriptLines = (lines: string[], restart?: boolean, tail?: string, skipped?: number) => void;

/** A tail in progress. Closing is idempotent and delivers nothing afterwards. */
export interface TranscriptStream {
	close(): void;
	/**
	 * Stops looking at the file until {@link resume}: no polls and no reads,
	 * for a tail nobody is looking at. Optional: a source whose looks cost
	 * nothing worth saving (a local file) need not pause.
	 */
	pause?(): void;
	/** Looks at the file at once, and follows it again as before {@link pause}. */
	resume?(): void;
	/**
	 * Somebody looks at the session again (an app back in front, a tab shown):
	 * reads the file once now. Optional: a source that is told of every write
	 * (a watched local file) need not. A paused stream waits for {@link resume}.
	 */
	look?(): void;
}

export interface TailOptions {
	/** Quiet period after a change before reading, so a burst is one read. */
	debounceMs?: number;
	/** Safety net: how often to look anyway, for the events `watch` misses. */
	pollMs?: number;
	/** The most bytes one read takes; a longer file is read in pieces this size. */
	chunkBytes?: number;
	/**
	 * The most bytes one look at the file reads (#147), for a file followed on
	 * the side (a subagent's transcript): what is left waits for the next look,
	 * a change or the poll, rather than being read in one go. No budget when
	 * left out: the session's own transcript is read to its end every time.
	 */
	budgetBytes?: number;
	/**
	 * Why the tail cannot read the file although it is there, in words for
	 * the view, or null once it can again: a source's own limits (herdr-core's
	 * `file.read`, `../hc/transcriptSource.ts`), or this machine's refusal (no
	 * permission). A file that is not there yet is not a problem.
	 */
	onProblem?: (problem: string | null) => void;
	/**
	 * Whether the tail may begin near the file's end rather than at its start,
	 * leaving the first lines unread and saying how many (`skipped`, {@link
	 * TranscriptLines}), so a long session shows its newest turns first. Over
	 * a connection (herdr-core's `file.read`) that keeps the whole file from
	 * coming over; on this machine's disk it keeps the view from drawing the
	 * whole file a piece at a time before it gets to the end.
	 */
	startNearEnd?: boolean;
}

/** A burst of writes inside this window is read once. */
const DEFAULT_DEBOUNCE_MS = 50;
/**
 * How often the tail looks without having been told to. `fs.watch` misses
 * changes on some filesystems and delivers nothing at all on others, and a view
 * that silently stops following is worse than a second of latency.
 */
const DEFAULT_POLL_MS = 2000;
/**
 * One read's worth. A session runs to tens of megabytes, and the first read of
 * one is the whole file: in pieces, nothing allocates the file at once and the
 * reducer takes it a batch at a time.
 */
export const DEFAULT_CHUNK_BYTES = 1024 * 1024;
/**
 * How much of the file's start the tail remembers, to tell the file it has
 * been reading from another one written over it in place. A transcript's first
 * line holds the session's own ids and a timestamp, so two files that agree on
 * this much are the same file.
 */
const HEAD_BYTES = 1024;
/**
 * How much of a file's end a tail opened near it reads first: whole lines
 * from the last line start at or before this many bytes from the end. The
 * same bound as herdr-core's source (`../hc/transcriptSource.ts`), which
 * reads 256 KB back; a few dozen lines of a real session.
 */
export const NEAR_END_BYTES = 256 * 1024;
/** How much one look back for a line start reads. */
const SCAN_BYTES = 64 * 1024;

/** The transcript source for a pane on this machine. */
export class LocalTranscriptSource implements TranscriptSource {
	async read(path: string): Promise<string | null> {
		try {
			return await nodeFsPromises().readFile(path, 'utf8');
		} catch {
			// A transcript that is not there yet is not an error: the session may
			// not have taken its first prompt (ADR-0003).
			return null;
		}
	}

	async list(folder: string): Promise<string[] | null> {
		try {
			return await nodeFsPromises().readdir(folder);
		} catch {
			// Not there yet: Claude makes the folder with its first subagent.
			return null;
		}
	}

	open(path: string, onLines: TranscriptLines, options: TailOptions = {}): TranscriptStream {
		return new LocalTranscriptTail(path, onLines, options);
	}
}

/** Which file a path names: device and inode, or null where the OS reports none. */
function fileIdentity(stats: Pick<Stats, 'dev' | 'ino'>): string | null {
	return stats.ino ? `${stats.dev}:${stats.ino}` : null;
}

/**
 * One followed file.
 *
 * A byte offset and a buffer, rather than re-reading the file: a session runs
 * to megabytes and grows by a line at a time. The buffer holds bytes, not a
 * string, because a read can end in the middle of a UTF-8 character as easily
 * as in the middle of a line.
 *
 * A transcript only ever grows, so anything else means the path names another
 * file than the one being read: **replaced** (a new inode, as a rename over it
 * leaves), **truncated** (shorter than the offset), or **rewritten in place**
 * (its first bytes differ from the ones read). Any of the three restarts the
 * tail at the beginning and tells the session model so, which drops what the
 * old file said rather than feeding the new one's middle into it.
 */
class LocalTranscriptTail implements TranscriptStream {
	private offset = 0;
	private pending = Buffer.alloc(0);
	/** The first bytes of the file as read, up to {@link HEAD_BYTES}. */
	private head = Buffer.alloc(0);
	/** Device and inode of the file being read, once it has been opened. */
	private identity: string | null = null;
	/** The next delivery is the file from its start again; see `TranscriptLines`. */
	private restartPending = false;
	/** The unended last line as last delivered, '' for none (#138). */
	private shownTail = '';
	/** Lines not delivered yet counted: those before a start near the end, and blank ones. */
	private skippedPending = 0;
	private watcher: FSWatcher | null = null;
	private debounce: ReturnType<typeof setTimer> | null = null;
	private poll: ReturnType<typeof setTimer> | null = null;
	private closed = false;
	/** True while a read is in flight, so two triggers do not interleave reads. */
	private reading = false;
	/** A change that arrived while a read was in flight. */
	private again = false;
	private readonly debounceMs: number;
	private readonly pollMs: number;
	private readonly chunkBytes: number;
	/** The most bytes one pump reads, or Infinity for no budget. */
	private readonly budgetBytes: number;
	private readonly nearEnd: boolean;
	private readonly onProblem: ((problem: string | null) => void) | undefined;
	/** Why the last look could not read the file, as last said. */
	private problem: string | null = null;

	constructor(
		private readonly path: string,
		private readonly onLines: TranscriptLines,
		options: TailOptions,
	) {
		this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
		this.pollMs = options.pollMs ?? DEFAULT_POLL_MS;
		this.chunkBytes = Math.max(1, options.chunkBytes ?? DEFAULT_CHUNK_BYTES);
		this.budgetBytes = options.budgetBytes ? Math.max(1, options.budgetBytes) : Infinity;
		this.nearEnd = options.startNearEnd === true;
		this.onProblem = options.onProblem;
		this.watch();
		this.schedulePoll();
		// The file as it stands, before anything is appended to it.
		void this.pump();
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.unwatch();
		if (this.debounce !== null) clearTimer(this.debounce);
		this.debounce = null;
		if (this.poll !== null) clearTimer(this.poll);
		this.poll = null;
	}

	/**
	 * Watches the file itself. It may not exist yet — Claude creates it when the
	 * first prompt lands — and watching its directory instead would fire on every
	 * other session in the same project folder, so a missing file is left to the
	 * poll, which picks it up and starts the watch then.
	 */
	private watch(): void {
		if (this.closed || this.watcher) return;
		try {
			this.watcher = nodeFs().watch(this.path, (event) => {
				// A rename is the path moving off the inode being watched — a
				// replace, or a delete — and on Linux the watch stays on the old
				// inode without a word, deaf to the file the path names now. Watch
				// the path again, and read: the replacement may already be there.
				if (event === 'rename') this.rewatch();
				this.trigger();
			});
			this.watcher.on('error', () => this.unwatch());
		} catch {
			this.watcher = null;
		}
	}

	private unwatch(): void {
		this.watcher?.close();
		this.watcher = null;
	}

	/** Drops the watch and puts one on whatever the path names now, if anything. */
	private rewatch(): void {
		this.unwatch();
		this.watch();
	}

	private schedulePoll(): void {
		if (this.closed) return;
		this.poll = setTimer(() => {
			this.watch();
			void this.pump();
			this.schedulePoll();
		}, this.pollMs);
	}

	/** A change: read once the writes have stopped for the debounce window. */
	private trigger(): void {
		if (this.closed || this.debounce !== null) return;
		this.debounce = setTimer(() => {
			this.debounce = null;
			void this.pump();
		}, this.debounceMs);
	}

	/** Reads from the offset to the end and delivers whatever whole lines that made. */
	private async pump(): Promise<void> {
		if (this.closed) return;
		if (this.reading) {
			this.again = true;
			return;
		}
		this.reading = true;
		try {
			await this.readFrom();
		} finally {
			this.reading = false;
		}
		if (this.again && !this.closed) {
			this.again = false;
			await this.pump();
		}
	}

	private async readFrom(): Promise<void> {
		let handle: FileHandle | null = null;
		try {
			handle = await nodeFsPromises().open(this.path, 'r');
			const stats = await handle.stat();
			if (await this.replaced(handle, stats)) this.restart();
			if (this.nearEnd && this.offset === 0 && stats.size > NEAR_END_BYTES) await this.skipToEnd(handle, stats.size);
			// What this look may still read: the rest waits for the next one.
			let budget = this.budgetBytes;
			while (!this.closed && this.offset < stats.size && budget > 0) {
				const chunk = Buffer.alloc(Math.min(this.chunkBytes, stats.size - this.offset, budget));
				const { bytesRead } = await handle.read(chunk, 0, chunk.length, this.offset);
				if (bytesRead === 0) break;
				const read = chunk.subarray(0, bytesRead);
				budget -= bytesRead;
				if (this.head.length < HEAD_BYTES && this.offset === this.head.length) {
					this.head = Buffer.concat([this.head, read.subarray(0, HEAD_BYTES - this.head.length)]);
				}
				this.offset += bytesRead;
				this.pending = this.pending.length ? Buffer.concat([this.pending, read]) : read;
				this.deliver(this.offset >= stats.size);
			}
			// A replacement with no whole line in it yet is still news: what the
			// old file said is gone either way.
			if (this.restartPending && !this.closed) {
				this.restartPending = false;
				this.onLines([], true);
			}
			this.sayProblem(null);
		} catch (error) {
			// The poll looks again, whatever it was. A file that is not there yet, or
			// went away, is no problem (ADR-0003); one that is there and cannot be
			// read (no permission, a failing disk) is, and an empty view would hide it.
			const code = (error as { code?: unknown } | null)?.code;
			if (code === 'ENOENT' || code === 'ENOTDIR') this.sayProblem(null);
			else if (typeof code === 'string' && error instanceof Error) this.sayProblem(error.message);
		} finally {
			await handle?.close().catch(() => {});
		}
	}

	private sayProblem(problem: string | null): void {
		if (this.closed || problem === this.problem) return;
		this.problem = problem;
		this.onProblem?.(problem);
	}

	/**
	 * Moves a fresh read to the last line start at or before {@link
	 * NEAR_END_BYTES} from the end, and counts the lines before it as skipped:
	 * every newline there, so blank lines count as the file's too. The head is
	 * taken as an ordinary read from the start would have, so a file rewritten
	 * in place is still told apart. A file with no line start that far back
	 * is read from its start.
	 */
	private async skipToEnd(handle: FileHandle, size: number): Promise<void> {
		let cut = -1;
		for (let end = size - NEAR_END_BYTES; end > 0 && cut === -1; end -= SCAN_BYTES) {
			const from = Math.max(0, end - SCAN_BYTES);
			const piece = Buffer.alloc(end - from);
			const { bytesRead } = await handle.read(piece, 0, piece.length, from);
			const at = piece.subarray(0, bytesRead).lastIndexOf(0x0a);
			if (at !== -1) cut = from + at + 1;
		}
		if (cut <= 0 || this.closed) return;
		let lines = 0;
		const piece = Buffer.alloc(Math.min(this.chunkBytes, cut));
		for (let at = 0; at < cut; ) {
			const { bytesRead } = await handle.read(piece, 0, Math.min(piece.length, cut - at), at);
			if (bytesRead === 0) return;
			if (at === 0) this.head = Buffer.from(piece.subarray(0, Math.min(HEAD_BYTES, bytesRead)));
			for (let i = piece.indexOf(0x0a); i !== -1 && i < bytesRead; i = piece.indexOf(0x0a, i + 1)) lines++;
			at += bytesRead;
		}
		this.offset = cut;
		this.skippedPending += lines;
	}

	/**
	 * Whether the path names another file than the one read so far: a new
	 * inode, a size below the offset, or a start that no longer matches. The
	 * first open only records which file it is.
	 */
	private async replaced(handle: FileHandle, stats: Stats): Promise<boolean> {
		const identity = fileIdentity(stats);
		const known = this.identity;
		this.identity = identity;
		if (known !== null && identity !== null && known !== identity) {
			// The watch is on the old inode, if it is on anything.
			this.rewatch();
			return true;
		}
		if (stats.size < this.offset) return true;
		if (!this.head.length) return false;
		const now = Buffer.alloc(this.head.length);
		const { bytesRead } = await handle.read(now, 0, now.length, 0);
		return bytesRead !== this.head.length || !now.equals(this.head);
	}

	/** Starts over at the beginning; the next delivery says so. */
	private restart(): void {
		this.offset = 0;
		this.pending = Buffer.alloc(0);
		this.head = Buffer.alloc(0);
		this.restartPending = true;
		this.shownTail = '';
		this.skippedPending = 0;
	}

	/**
	 * Splits off every complete line, keeping the unfinished tail for next time.
	 * `atEnd` is the read having reached the end of the file, where that tail
	 * is the file's last line and is said too, when it changed (#138). Short of
	 * the end it is the middle of the file, and nothing is previewed: a line
	 * delivered here may be the very one a preview showed.
	 */
	private deliver(atEnd: boolean): void {
		const lastNewline = this.pending.lastIndexOf(0x0a);
		let lines: string[] = [];
		if (lastNewline !== -1) {
			const complete = this.pending.subarray(0, lastNewline).toString('utf8');
			this.pending = this.pending.subarray(lastNewline + 1);
			const split = complete.split('\n');
			lines = split.filter((line) => line !== '');
			// A blank line is not delivered, and counted as skipped.
			this.skippedPending += split.length - lines.length;
		}
		// A partial character at the end decodes to a replacement, which no JSON
		// record ends in; the preview waits for the rest.
		const tail = atEnd ? this.pending.toString('utf8') : '';
		const tailMoved = tail !== this.shownTail;
		const skipped = this.skippedPending;
		if ((!lines.length && !this.restartPending && !tailMoved && !skipped) || this.closed) return;
		const restart = this.restartPending;
		this.restartPending = false;
		this.skippedPending = 0;
		this.shownTail = tail;
		if (skipped > 0) this.onLines(lines, restart, tail || tailMoved ? tail : undefined, skipped);
		else if (tail || tailMoved) this.onLines(lines, restart, tail);
		else this.onLines(lines, restart);
	}
}
