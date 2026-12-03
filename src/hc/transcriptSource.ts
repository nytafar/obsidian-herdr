/**
 * herdr-core's transcript source over the runtime's own connection
 * (ADR-0006): the transcripts of an SSH hc runtime live on the remote host,
 * so they are read with `file.read {path, offset, limit}`, by line, through
 * the same `hc connect` the agent list runs on. A local hc runtime reads its
 * files directly (`../native/transcriptSource.ts`).
 *
 * What `file.read` does, from hc's `files.rs` (0.1.18) and measured live
 * (`docs/architecture.md`, "herdr-core: the native view"):
 *
 * - It reads the whole file on the core, up to 64 MB, and answers lines
 *   `offset..` (1-based), at most `limit` of them and at most 8 MB of them
 *   as JSON, whole lines only: `{text, first, last, lines}`, `lines` being
 *   the file's count. A trailing line with no newline yet counts as a line
 *   and is in `text` as it stands.
 * - An `offset` past the end is an `invalid_params` error, not an empty
 *   answer, unless it is 1. So is a single line over the 8 MB.
 *
 * How the tail uses that:
 *
 * - **Delivered lines are whole lines.** The tail counts the complete lines
 *   it delivered and never delivers a partial one; the next read starts at
 *   the last complete line, which hc sends again, finished or not.
 * - **One read on the core, one round trip, per look.** A look whose last
 *   delivered line (the anchor) is short starts at it, which keeps the
 *   offset valid when nothing was appended and checks that the file still
 *   says what it said. A long anchor (a tool's result can be megabytes) is
 *   not sent again on every look: the look starts after it, and line 1 (the
 *   head, and the file's line count) goes out beside it, in the same round
 *   trip, so "nothing new" and "shorter" are still told apart. Each kind of
 *   look carries the other check once in {@link ANCHOR_CHECK_LOOKS} looks.
 *   With the line count, a file **replaced or truncated** under the tail is
 *   noticed and read again from the start with `restart: true`.
 * - **Pages** follow `last` until it reaches `lines`, so a file over 8 MB is
 *   read in pieces. A line hc cannot send at all is skipped and counted.
 *   When hc refuses even line 1 (the file over 64 MB, or line 1 over 8 MB)
 *   nothing can be read or told apart, and the tail says so to the view
 *   (`TailOptions.onProblem`) instead of staying empty.
 * - **Kicks, not watches.** There is nothing to watch on another machine. A
 *   `status` or `turn` event of the terminal whose session label names the
 *   file reads it (and once more a moment later, for what Claude writes just
 *   after reporting), a new snapshot reads every open file, and a poll runs
 *   while that agent is working, or never reported its status at all: every
 *   500 ms, backing off up to 2 s as looks at a long session get slower.
 *   A slow one runs otherwise, as a safety net.
 * - **The newest lines first**, for a tail opened with `startNearEnd` (the
 *   session model's own): every byte of a transcript crosses the connection,
 *   on a phone over mobile data, and a session runs to megabytes. The first
 *   look reads line 1 (the head, and the file's line count), then pages
 *   backwards from the end, {@link DEFAULT_TAIL_PAGE_LINES} lines first and
 *   then as many as the characters per line so far say are still wanted,
 *   until it holds {@link DEFAULT_TAIL_BYTES} or reaches line 2, and
 *   delivers that with the number of lines it skipped. From there it
 *   follows as any tail does. A file of one line, or one that will not be
 *   read this way, is read from line 1 as before.
 * - **Remembered** (`./transcriptCache.ts`): what a session's tail delivered
 *   is kept in memory, its newest lines up to a bound, so the next tail on
 *   the file (a view reopened, an agent switched back to) paints it at once
 *   with no round trip and then looks as any tail does, from its anchor; a
 *   file that no longer says it restarts the tail, which drops the entry.
 *   A tail from line 1 of a remembered file (the read of earlier turns)
 *   reads only the lines before what is held, and takes the rest from it.
 *   The cache's position for a file is the count of lines up to the end of
 *   what it holds, and its identity line 1. Until its first answered look,
 *   a tail that painted from memory is {@link HcTranscriptSource.unconfirmed},
 *   which a phone shows as not yet live.
 * - **Paused** while nobody looks (`pause`): no polls, kicks only noted, and
 *   one read at once on `resume`. Looked at again before it paused (a phone
 *   back in front after seconds, a tab shown again), `look` reads once at
 *   once and the poll counts from there: what was written meanwhile would
 *   otherwise wait for the next event or the idle poll.
 */

import { sessionLabelOf } from '../sessionHook/label';
import { clearTimer, setTimer } from '../hostTimers';
import type { HcTimers } from './client';
import { HcError } from './connection';
import { HcTranscriptCache } from './transcriptCache';
import type { HcTerminal } from './model';
import type { IngestListener } from './scope';
import type {
	TailOptions,
	TranscriptLines,
	TranscriptSource,
	TranscriptStream,
} from '../native/transcriptSource';

/**
 * What the view says when hc refuses the file itself: `file.read` answers
 * `invalid_params` for a file over 64 MB, and for line 1 over 8 MB the probe
 * that tells the other refusals apart is refused the same way.
 */
export const HC_TRANSCRIPT_UNREADABLE =
	'This transcript cannot be read over the connection: herdr-core’s file.read refuses a file over 64 MB and a first line over 8 MB. Open the terminal to follow the agent.';

/** `file.read`'s answer. */
export interface HcFileLines {
	text: string;
	first: number;
	last: number;
	lines: number;
}

/** The requester the source reads through: the runtime's `HcClient`. */
export interface HcFileReader {
	request<T>(method: string, params: unknown): Promise<T>;
}

/** The part of an `HcScope` the source reads: which terminal names which file. */
export interface HcTranscriptScope {
	terminals(): HcTerminal[];
	onIngested(listener: IngestListener): () => void;
}

export interface HcTranscriptOptions {
	timers?: HcTimers;
	/** Quiet period after a kick before reading, so a burst is one read. */
	debounceMs?: number;
	/** A second read this long after a kick. */
	settleMs?: number;
	/** How often to read while the agent works. */
	workingPollMs?: number;
	/** The clock a look is timed with, in ms; `Date.now` when left out. */
	now?: () => number;
	/** How often to read otherwise. */
	idlePollMs?: number;
	/** The most lines one `file.read` asks for; hc's 8 MB cap may stop it sooner. */
	pageLines?: number;
	/** How much of a file's end a `startNearEnd` tail reads first, in characters. */
	tailBytes?: number;
	/**
	 * The lines of the first page a `startNearEnd` tail reads back from the
	 * end; the pages after it are sized from what it held, at most twice this.
	 */
	tailPageLines?: number;
	/**
	 * Where the newest lines of files read lately are kept, shared by the
	 * sources of every connection to one runtime so a reconnect keeps them
	 * (`./transcriptCache.ts`); one of its own when left out.
	 */
	cache?: HcTranscriptCache;
	/** What tells this runtime's files from another's in a shared {@link cache}: its id. */
	cacheKey?: string;
}

const DEFAULT_DEBOUNCE_MS = 50;
const DEFAULT_SETTLE_MS = 1000;
/**
 * While the agent works, the fastest poll for what it writes between the
 * status events that kick a read: short enough that a turn reads as it is
 * written. Each look is one round trip and, in the common case, one
 * whole-file read on the core (`file.read` reads the whole file whatever
 * it is asked for), so the poll backs off from this as looks get slower.
 */
export const DEFAULT_WORKING_POLL_MS = 500;
/** The slowest working poll: what it was before it was paced. */
const MAX_WORKING_POLL_MS = 2000;
/**
 * The working poll is this many times the last look's duration (at least
 * the source's floor, at most {@link MAX_WORKING_POLL_MS}), so looks take
 * about 4 % of the core: measured on hc 0.1.22, a look at a 50 MB session
 * takes 70-140 ms on the core, so it polls every 2 s, and one at 1 MB, 4 ms,
 * twice a second. Ten times cost a 50 MB session about 10 %.
 */
const LOOK_DUTY = 25;
const DEFAULT_IDLE_POLL_MS = 15_000;
export const DEFAULT_PAGE_LINES = 4000;
/** An anchor this short (in characters) is read again on every look. */
const ANCHOR_INLINE_CHARS = 4096;
/**
 * A longer anchor is read again once in this many looks, and line 1 beside
 * a short one, so a file rewritten in place, or replaced by one that
 * happens to share the anchor, is still caught.
 */
const ANCHOR_CHECK_LOOKS = 16;
/**
 * What a session opened at its tail reads first: 256 KB of its newest lines.
 * Measured on 300 recent Claude sessions, that is a turn or two of agentic
 * work (median 1, often the current turn alone), which is what a phone wants
 * on screen first; the rest comes on "Load earlier turns".
 */
export const DEFAULT_TAIL_BYTES = 256 * 1024;
/**
 * The first page back from the end, in lines: sized so the usual tail is
 * one read after the probe of line 1, two round trips in all. Measured on
 * the 394 sessions over 256 KB on this machine (2026-12-03): 125 lines hold
 * 256 KB at the median and 175 at p90; a first page of 160 opens 82% of
 * them in two round trips (32-line pages took five at the median), for 333
 * KB at the median rather than 299. A count of lines, not bytes, because
 * hc only pages by line: one line of a real session can be over a megabyte,
 * and the page is capped by count so a few of those cannot make it more.
 */
export const DEFAULT_TAIL_PAGE_LINES = 160;
/**
 * How far past its estimate a page after the first reaches, so one more
 * read is rarely needed: the characters per line of the pages so far are
 * only a guess at the lines before them.
 */
const TAIL_PAGE_MARGIN = 1.25;

const defaultTimers: HcTimers = {
	set: (callback, ms) => setTimer(callback, ms),
	clear: (handle) => clearTimer(handle as ReturnType<typeof setTimer>),
};

/** Lines with their newlines, as hc counts them; a trailing partial line last. */
function splitLines(text: string): string[] {
	const out: string[] = [];
	let start = 0;
	for (;;) {
		const end = text.indexOf('\n', start);
		if (end === -1) break;
		out.push(text.slice(start, end + 1));
		start = end + 1;
	}
	if (start < text.length) out.push(text.slice(start));
	return out;
}

function isInvalidParams(error: unknown): boolean {
	return error instanceof HcError && error.kind === 'invalid_params';
}

/** The transcript source of one herdr-core connection. */
export class HcTranscriptSource implements TranscriptSource {
	private readonly tails = new Set<HcTranscriptTail>();
	private unsubscribe: (() => void) | null = null;
	readonly timers: HcTimers;
	readonly debounceMs: number;
	readonly settleMs: number;
	readonly workingPollMs: number;
	readonly now: () => number;
	readonly idlePollMs: number;
	readonly pageLines: number;
	readonly tailBytes: number;
	readonly tailPageLines: number;
	readonly cache: HcTranscriptCache;
	private readonly cachePrefix: string;
	/** Paths whose tail painted what memory held and has not looked at the file since, by that tail. */
	private readonly unchecked = new Map<string, object>();
	private readonly confirmListeners = new Set<(path: string) => void>();

	constructor(
		private readonly reader: HcFileReader,
		private readonly scope: HcTranscriptScope,
		options: HcTranscriptOptions = {},
	) {
		this.timers = options.timers ?? defaultTimers;
		this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
		this.settleMs = options.settleMs ?? DEFAULT_SETTLE_MS;
		this.workingPollMs = options.workingPollMs ?? DEFAULT_WORKING_POLL_MS;
		this.now = options.now ?? (() => Date.now());
		this.idlePollMs = options.idlePollMs ?? DEFAULT_IDLE_POLL_MS;
		this.pageLines = Math.max(1, options.pageLines ?? DEFAULT_PAGE_LINES);
		this.tailBytes = Math.max(1, options.tailBytes ?? DEFAULT_TAIL_BYTES);
		this.tailPageLines = Math.max(1, options.tailPageLines ?? DEFAULT_TAIL_PAGE_LINES);
		this.cache = options.cache ?? new HcTranscriptCache();
		this.cachePrefix = options.cacheKey ?? '';
	}

	/**
	 * Whether `path`'s tail shows what memory held of the file (after a
	 * reconnect, or the phone's own copy after an app kill) and has not yet
	 * had an answer from the file that confirms or replaces it.
	 */
	unconfirmed(path: string): boolean {
		return this.unchecked.has(path);
	}

	/** Calls `listener` with a path once its tail's first look answered; returns the release. */
	onConfirmed(listener: (path: string) => void): () => void {
		this.confirmListeners.add(listener);
		return () => this.confirmListeners.delete(listener);
	}

	/** A tail painted from memory: unconfirmed until {@link confirmed}. */
	markUnchecked(path: string, tail: object): void {
		this.unchecked.set(path, tail);
	}

	/** The tail's look answered, or it closed: what it shows is the file's now. */
	confirmed(path: string, tail: object): void {
		if (this.unchecked.get(path) !== tail) return;
		this.unchecked.delete(path);
		for (const listener of [...this.confirmListeners]) listener(path);
	}

	/** The cache key of `path` on this source's runtime; a newline is in neither. */
	cacheKeyOf(path: string): string {
		return `${this.cachePrefix}\n${path}`;
	}

	/** Lines `offset..` of a file on the runtime's machine. */
	readLines(path: string, offset: number, limit: number): Promise<HcFileLines> {
		return this.reader.request<HcFileLines>('file.read', { path, offset, limit });
	}

	/** One line, from what the cache holds of the file when it holds it, else one `file.read`. */
	async readLine(path: string, line: number): Promise<string | null> {
		const held = this.cache.line(this.cacheKeyOf(path), line);
		if (held !== undefined) return held.slice(0, -1);
		try {
			const page = await this.readLines(path, line, 1);
			const text = splitLines(page.text)[0] ?? '';
			return page.first === line && text.endsWith('\n') ? text.slice(0, -1) : null;
		} catch {
			return null;
		}
	}

	/** The whole file, page by page; null when it is not there or not text. */
	async read(path: string): Promise<string | null> {
		try {
			let text = '';
			let offset = 1;
			for (;;) {
				const page = await this.readLines(path, offset, this.pageLines);
				text += page.text;
				if (page.last >= page.lines || page.last < offset) return text;
				offset = page.last + 1;
			}
		} catch {
			// Missing, not text, over hc's limits, or the line went: the report
			// stays unread, as a missing local file leaves it.
			return null;
		}
	}

	open(path: string, onLines: TranscriptLines, options: TailOptions = {}): TranscriptStream {
		const tail = new HcTranscriptTail(this, path, onLines, () => this.closed(tail), options);
		this.tails.add(tail);
		this.unsubscribe ??= this.scope.onIngested((address, type) => this.onIngested(address, type));
		tail.start();
		return tail;
	}

	/** The terminals whose session label names `path`. */
	terminalsFor(path: string): HcTerminal[] {
		return this.scope
			.terminals()
			.filter((terminal) => sessionLabelOf(terminal.labels)?.transcriptPath === path);
	}

	private closed(tail: HcTranscriptTail): void {
		this.tails.delete(tail);
		if (this.tails.size === 0) {
			this.unsubscribe?.();
			this.unsubscribe = null;
		}
	}

	private onIngested(address: string | null, type: string): void {
		if (address === null) {
			// A fresh snapshot: the connection came back, or the stream fell
			// behind. Whatever happened meanwhile is in the files.
			for (const tail of [...this.tails]) tail.kick();
			return;
		}
		if (type !== 'status' && type !== 'turn') return;
		for (const tail of [...this.tails]) {
			const named = this.terminalsFor(tail.path);
			// A file no label names (a path derived from the cwd) is kicked by
			// any agent, since nothing says which one writes it.
			if (named.length === 0 || named.some((terminal) => terminal.address === address)) tail.kick();
		}
	}
}

/**
 * One followed file. See the module comment for the reading rules; the
 * state is the count of complete lines delivered, the last of them (the
 * anchor) and the first (the head).
 */
class HcTranscriptTail implements TranscriptStream {
	private complete = 0;
	/** Line `complete` as delivered, newline and all; null when there is none or hc cannot send it. */
	private anchor: string | null = null;
	/** Line 1 as delivered. */
	private head: string | null = null;
	private restartPending = false;
	/** Looks since the anchor was last read again and found as it was. */
	private looksSinceAnchor = 0;
	/** Looks since line 1 was last read again. */
	private looksSinceHead = 0;
	/** How long the last look took, in ms: what the working poll is paced on. */
	private lastLookMs = 0;
	/** This file's key in the source's cache. */
	private readonly cacheKey: string;
	/** Whether what this tail delivers is kept in the cache. */
	private readonly caching: boolean;
	/** Whether the first look is still to read the file's end first (`startNearEnd`). */
	private nearEnd: boolean;
	/** The lines the next delivery comes after, said once with it. */
	private skippedPending = 0;
	/** While paused: no polls, and a kick is only noted, for {@link resume}. */
	private paused = false;
	private closedFlag = false;
	private reading = false;
	private again = false;
	private debounce: unknown = null;
	private settle: unknown = null;
	private poll: unknown = null;

	constructor(
		private readonly source: HcTranscriptSource,
		readonly path: string,
		private readonly onLines: TranscriptLines,
		private readonly onClose: () => void,
		private readonly options: TailOptions = {},
	) {
		this.nearEnd = options.startNearEnd === true;
		this.cacheKey = source.cacheKeyOf(path);
		// The session's own tail keeps the cache, and any tail of a file it
		// holds, such as a read of earlier turns.
		this.caching = this.nearEnd || source.cache.has(this.cacheKey);
	}

	private onProblem(problem: string | null): void {
		this.options.onProblem?.(problem);
	}

	/** The problem said last, so each change is said once. */
	private problem: string | null = null;

	private sayProblem(problem: string | null): void {
		if (this.closedFlag || problem === this.problem) return;
		this.problem = problem;
		this.onProblem(problem);
	}

	start(): void {
		void this.pump();
		this.schedulePoll();
	}

	close(): void {
		if (this.closedFlag) return;
		this.closedFlag = true;
		const timers = this.source.timers;
		for (const handle of [this.debounce, this.settle, this.poll]) if (handle !== null) timers.clear(handle);
		this.debounce = this.settle = this.poll = null;
		this.source.confirmed(this.path, this);
		this.onClose();
	}

	/** Stops polling and reading until {@link resume}; a read in flight finishes. */
	pause(): void {
		if (this.closedFlag || this.paused) return;
		this.paused = true;
		const timers = this.source.timers;
		for (const handle of [this.debounce, this.settle, this.poll]) if (handle !== null) timers.clear(handle);
		this.debounce = this.settle = this.poll = null;
	}

	/** Reads at once, then polls as before. */
	resume(): void {
		if (this.closedFlag || !this.paused) return;
		this.paused = false;
		void this.pump();
		this.schedulePoll();
	}

	/**
	 * Somebody looks again: one read now, and the poll counts from it. A
	 * paused tail waits for {@link resume}, which reads anyway.
	 */
	look(): void {
		if (this.closedFlag || this.paused) return;
		if (this.poll !== null) this.source.timers.clear(this.poll);
		this.poll = null;
		void this.pump();
		this.schedulePoll();
	}

	/** Something may have been written: read soon, and once more a moment later. */
	kick(): void {
		// Paused, there is nothing to note: resuming reads anyway.
		if (this.closedFlag || this.paused) return;
		const timers = this.source.timers;
		if (this.debounce === null) {
			this.debounce = timers.set(() => {
				this.debounce = null;
				void this.pump();
			}, this.source.debounceMs);
		}
		if (this.settle !== null) timers.clear(this.settle);
		this.settle = timers.set(() => {
			this.settle = null;
			void this.pump();
		}, this.source.settleMs);
	}

	/** Working, or never reported: the agent may be writing with nothing said. */
	private working(): boolean {
		return this.source
			.terminalsFor(this.path)
			.some((terminal) => terminal.status?.state === 'working' || (!terminal.reported && terminal.status === null));
	}

	private schedulePoll(): void {
		if (this.closedFlag || this.paused) return;
		// A file followed on the side (#147) names its own pace: no terminal's
		// label names a subagent's transcript, so no status says it is written.
		const ms = this.options.pollMs ?? (this.working() ? this.workingPoll() : this.source.idlePollMs);
		this.poll = this.source.timers.set(() => {
			this.poll = null;
			if (this.paused) return;
			void this.pump();
			this.schedulePoll();
		}, ms);
	}

	/**
	 * The working poll, paced on what a look costs: `file.read` reads the
	 * whole file on the core, so a look at a long session takes longer, and
	 * the poll backs off to keep the core's share at about one part in
	 * {@link LOOK_DUTY}, from the source's `workingPollMs` up to
	 * {@link MAX_WORKING_POLL_MS}.
	 */
	private workingPoll(): number {
		const floor = this.source.workingPollMs;
		return Math.max(floor, Math.min(MAX_WORKING_POLL_MS, Math.round(this.lastLookMs * LOOK_DUTY)));
	}

	private async pump(): Promise<void> {
		if (this.closedFlag) return;
		if (this.reading) {
			this.again = true;
			return;
		}
		this.reading = true;
		const started = this.source.now();
		try {
			await this.readNew();
			this.lastLookMs = Math.max(0, this.source.now() - started);
		} catch {
			// Not connected, the line dropped, or the core said no: the next
			// kick or poll looks again.
		} finally {
			this.reading = false;
		}
		if (this.again && !this.closedFlag) {
			this.again = false;
			await this.pump();
		}
	}

	private async readNew(): Promise<void> {
		if (this.nearEnd && this.complete === 0 && this.anchor === null) {
			// What this connection read of the file lately paints at once, with
			// no round trip; the look below checks it still holds.
			if (!this.restore()) {
				const read = await this.readNearEnd();
				// Read to the file's end as its last answer counted it: nothing to follow on with yet.
				if (read !== 'done' || this.closedFlag) return;
			}
		}
		// Only this look's first read may check the anchor; the pages after it
		// continue from what it verified.
		let verified = false;
		// Line 1 goes out beside a first read that does not start at the
		// anchor, for the head and the line count: the same round trip says
		// what is new and whether it is still the same file, where only the
		// line count tells "nothing new" from "shorter" when the read past the
		// end is refused. A read from the anchor proves both by itself, and
		// line 1 goes with it only now and then.
		let probed = false;
		if (this.anchor !== null) this.looksSinceAnchor++;
		if (this.head !== null) this.looksSinceHead++;
		// What this pump may still deliver (#147); a page that crosses it is the
		// last, and the rest waits for the next kick or poll.
		let budget = this.options.budgetBytes ? Math.max(1, this.options.budgetBytes) : Infinity;
		// A tail from line 1 of a file the cache holds the end of (a read of
		// earlier turns beside the session's own tail) reads up to what it
		// holds and takes the rest from memory.
		const held = this.complete === 0 && !this.nearEnd && this.caching ? this.source.cache.get(this.cacheKey) : undefined;
		const heldFrom = held && held.first > 1 ? held.first : 0;
		// The file's line count as the newest answer gave it.
		let count = 0;
		let heldTaken = false;
		while (!this.closedFlag && budget > 0) {
			if (heldFrom && !heldTaken && verified && this.complete >= heldFrom - 1) {
				heldTaken = true;
				if (this.takeHeld(count) === 'end') break;
			}
			const anchored: boolean = !verified && this.anchorDue();
			const offset = anchored ? this.complete : this.complete + 1;
			const probing: boolean =
				!verified &&
				!probed &&
				this.complete > 0 &&
				this.head !== null &&
				(!anchored || this.looksSinceHead >= ANCHOR_CHECK_LOOKS);
			probed ||= probing;
			if (probing) this.looksSinceHead = 0;
			const [probeAnswer, readAnswer] = await Promise.allSettled([
				probing ? this.source.readLines(this.path, 1, 1) : Promise.resolve(null),
				this.source.readLines(
					this.path,
					offset,
					// Up to what memory holds, as one answer as far as hc's cap allows.
					heldFrom > offset ? heldFrom - offset : this.source.pageLines,
				),
			]);
			if (this.closedFlag) return;
			// A refusal of line 1 is left to the read's own diagnosis; no
			// answer at all is the connection: look again later.
			let probe: HcFileLines | null = null;
			if (probeAnswer.status === 'fulfilled') probe = probeAnswer.value;
			else if (!(probeAnswer.reason instanceof HcError)) break;
			if (probe && this.verdict(probe, offset) === 'restart') {
				if (this.startOver()) break;
				continue;
			}
			if (readAnswer.status === 'rejected') {
				// `not_found` (no file yet), or no connection: look again later.
				if (!isInvalidParams(readAnswer.reason)) break;
				const verdict = probe ? this.verdict(probe, offset) : await this.diagnose(offset);
				if (verdict === 'refused') {
					// Nothing to read and nothing to tell apart: say so, and look
					// again on the next kick or poll, in case the file changed.
					this.sayProblem(HC_TRANSCRIPT_UNREADABLE);
					// Nothing can confirm it: what is shown stands as the last word.
					this.source.confirmed(this.path, this);
					break;
				}
				if (verdict === 'restart') {
					if (this.startOver()) break;
					continue;
				}
				if (verdict === 'skip') {
					// Line `offset` cannot be sent: past it, without it, and
					// counted, so the lines delivered and skipped add up to the
					// file's as for a tail opened near the end.
					if (offset > this.complete) {
						this.skippedPending += offset - this.complete;
						this.complete = offset;
					}
					this.anchor = null;
					verified = true;
					continue;
				}
				// Nothing past the last line: the file as it was.
				if (verdict === 'idle') {
					this.sayProblem(null);
					this.source.confirmed(this.path, this);
				}
				break;
			}
			const page = readAnswer.value;
			count = page.lines;
			this.sayProblem(null);
			if (page.lines < this.complete) {
				if (this.startOver()) break;
				continue;
			}
			const lines = splitLines(page.text);
			if (anchored) {
				if (lines[0] !== this.anchor) {
					if (this.startOver()) break;
					continue;
				}
				lines.shift();
				this.looksSinceAnchor = 0;
			}
			// What this read returned is the file as it is; the next page
			// starts right after it, at a line `page.last < page.lines` says exists.
			verified = true;
			this.source.confirmed(this.path, this);
			const whole = lines.filter((line) => line.endsWith('\n'));
			if (whole.length === 0) {
				// Only the anchor fitted beside a line too big for one answer, or
				// nothing new: the next read starts past the anchor, or stops.
				if (anchored && page.last < page.lines && lines.length === 0) continue;
				break;
			}
			if (this.complete === 0) this.head = whole[0] ?? null;
			this.remember(this.complete + 1, whole);
			this.complete += whole.length;
			this.anchor = whole[whole.length - 1] ?? null;
			this.deliverWhole(whole);
			for (const line of whole) budget -= line.length;
			if (page.last >= page.lines) break;
		}
		// Started over at the end: as a first look, newest lines first.
		if (this.restartPending && this.nearEnd && !this.closedFlag) return this.readNew();
		if (this.restartPending && !this.closedFlag) this.deliver([]);
	}

	/**
	 * The first look of a `startNearEnd` tail: line 1 for the head and the
	 * line count, then pages back from the end until they hold the source's
	 * `tailBytes` or reach line 2, delivered with the lines before them as
	 * skipped. `done` leaves the rest to the ordinary read, which follows on
	 * from what this delivered, or reads from line 1 when this delivered
	 * nothing (a short file, or one that would not be read this way); `read`
	 * is the file read to the end its newest answer counted, so the look is
	 * over; `later` is no answer at all (no connection), to try again on the
	 * next kick or poll.
	 */
	private async readNearEnd(): Promise<'done' | 'read' | 'later'> {
		const path = this.path;
		let probe: HcFileLines;
		try {
			probe = await this.source.readLines(path, 1, 1);
		} catch (error) {
			// The core answered: no file yet, or one the ordinary read diagnoses.
			if (error instanceof HcError) this.nearEnd = false;
			return error instanceof HcError ? 'done' : 'later';
		}
		if (this.closedFlag) return 'later';
		this.nearEnd = false;
		const total = probe.lines;
		const head = splitLines(probe.text)[0] ?? '';
		// Not a whole line yet, or nothing but it: the ordinary read.
		if (!head.endsWith('\n') || total < 2) return 'done';
		let start = total + 1;
		let text = '';
		// The first page is sized to hold the usual tail at once; each one
		// after it from the characters per line the pages so far held.
		let size = this.source.tailPageLines;
		// The file's line count as the newest answer gave it.
		let latest = total;
		while (start > 2 && text.length < this.source.tailBytes) {
			const from = Math.max(2, start - size);
			let page: HcFileLines;
			try {
				page = await this.source.readLines(path, from, start - from);
			} catch (error) {
				if (error instanceof HcError) break;
				// No answer: start over on the next look.
				this.nearEnd = true;
				return 'later';
			}
			if (this.closedFlag) return 'later';
			// Shorter than it said a moment ago: replaced or truncated, so from line 1.
			if (page.lines < total) return 'done';
			latest = page.lines;
			if (page.last < start - 1) {
				// hc's 8 MB cap cut the page short: more than enough already,
				// and the lines after it are the ordinary read's.
				if (text === '') {
					text = page.text;
					start = from;
				}
				break;
			}
			text = page.text + text;
			start = from;
			const perLine = text.length / (total + 1 - start);
			size = Math.min(
				2 * this.source.tailPageLines,
				Math.max(1, Math.ceil(((this.source.tailBytes - text.length) / Math.max(1, perLine)) * TAIL_PAGE_MARGIN)),
			);
		}
		// Nothing read past line 1 (refused at once): the ordinary read, from line 1.
		if (start > total) return 'done';
		if (start <= 2) {
			text = head + text;
			start = 1;
		}
		const whole = splitLines(text).filter((line) => line.endsWith('\n'));
		this.head = head;
		this.complete = start - 1 + whole.length;
		this.anchor = whole[whole.length - 1] ?? null;
		this.skippedPending = start - 1;
		this.remember(start, whole);
		this.deliverWhole(whole);
		this.source.confirmed(this.path, this);
		return latest === this.complete ? 'read' : 'done';
	}

	/**
	 * Why a read at `offset` was refused: the file got shorter or another one
	 * took its place (`restart`), the line there cannot be sent (`skip`),
	 * there is nothing at `offset` yet (`idle`), hc refuses even line 1, which
	 * is the file over 64 MB or line 1 over 8 MB (`refused`), or no telling
	 * (`later`).
	 */
	private async diagnose(offset: number): Promise<'restart' | 'skip' | 'idle' | 'refused' | 'later'> {
		let probe: HcFileLines;
		try {
			probe = await this.source.readLines(this.path, 1, 1);
		} catch (error) {
			return isInvalidParams(error) ? 'refused' : 'later';
		}
		return this.verdict(probe, offset);
	}

	/**
	 * What line 1 and the line count say of a read at `offset`: another file
	 * or a shorter one (`restart`), nothing there yet (`idle`), or a line
	 * that is there, which a refused read could not send (`skip`).
	 */
	private verdict(probe: HcFileLines, offset: number): 'restart' | 'skip' | 'idle' {
		if (probe.lines < this.complete) return 'restart';
		if (this.complete > 0 && this.head !== null && probe.text !== this.head) return 'restart';
		if (offset > probe.lines) return 'idle';
		return 'skip';
	}

	/**
	 * Whether the look's first read starts at the anchor, sending it again to
	 * check the file still says it: always for a short one, and every
	 * {@link ANCHOR_CHECK_LOOKS} looks for a long one, which can run to
	 * megabytes (a tool's result) and would otherwise cross the connection
	 * on every poll while its agent works.
	 */
	private anchorDue(): boolean {
		if (this.anchor === null) return false;
		return this.anchor.length <= ANCHOR_INLINE_CHARS || this.looksSinceAnchor >= ANCHOR_CHECK_LOOKS;
	}

	/**
	 * Delivers what the cache holds past the lines read so far, when the file
	 * as read so far is the one it holds (the same line 1, and at least as
	 * many lines, `count`, as the newest answer gave). `end` when that was
	 * the file's end as that answer counted it, so the look is over; `read`
	 * to read on.
	 */
	private takeHeld(count: number): 'end' | 'read' {
		const held = this.source.cache.get(this.cacheKey);
		if (!held || held.identity !== this.head || held.first > this.complete + 1) return 'read';
		const end = held.first - 1 + held.lines.length;
		if (end <= this.complete || count < end) return 'read';
		const lines = held.lines.slice(this.complete + 1 - held.first);
		this.complete = end;
		this.anchor = lines[lines.length - 1] ?? null;
		this.looksSinceAnchor = 0;
		this.deliverWhole(lines);
		return count === end ? 'end' : 'read';
	}

	/**
	 * Starts over, and says whether at the file's end (a `startNearEnd`
	 * tail), which the look leaves its loop for.
	 */
	private startOver(): boolean {
		this.restart();
		return this.nearEnd;
	}

	/**
	 * Paints what the cache holds of the file, as a first look near the end
	 * would have: the lines before it skipped, the last of it the anchor.
	 * False when it holds nothing of the file.
	 */
	private restore(): boolean {
		const cached = this.source.cache.get(this.cacheKey);
		if (!cached) return false;
		this.nearEnd = false;
		this.head = cached.identity;
		// This source's position is the count of lines read; the cache only keeps it.
		this.complete = typeof cached.position === 'number' ? cached.position : cached.first - 1 + cached.lines.length;
		this.anchor = cached.lines[cached.lines.length - 1] ?? null;
		this.skippedPending += cached.first - 1;
		this.source.markUnchecked(this.path, this);
		this.deliverWhole(cached.lines);
		return true;
	}

	/** Lines `first..` as delivered, kept for the next view of the file (`./transcriptCache.ts`). */
	private remember(first: number, whole: readonly string[]): void {
		if (this.caching && this.head !== null) {
			this.source.cache.record(this.cacheKey, first, whole, this.head, first - 1 + whole.length);
		}
	}

	/** Starts over at line 1, or at the end for a `startNearEnd` tail; the next delivery says so. */
	private restart(): void {
		if (this.caching) this.source.cache.drop(this.cacheKey);
		this.nearEnd = this.options.startNearEnd === true;
		this.skippedPending = 0;
		this.complete = 0;
		this.anchor = null;
		this.head = null;
		this.restartPending = true;
	}

	/** Whole lines, newline and all: a blank one is not delivered, and counted as skipped. */
	private deliverWhole(whole: readonly string[]): void {
		const kept = whole.map((line) => line.slice(0, -1)).filter((line) => line !== '');
		this.skippedPending += whole.length - kept.length;
		this.deliver(kept);
	}

	private deliver(lines: string[]): void {
		if (this.closedFlag || (!lines.length && !this.restartPending && !this.skippedPending)) return;
		const restart = this.restartPending;
		const skipped = this.skippedPending;
		this.restartPending = false;
		this.skippedPending = 0;
		if (skipped > 0) this.onLines(lines, restart, undefined, skipped);
		else this.onLines(lines, restart);
	}
}
