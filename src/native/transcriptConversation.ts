/**
 * The transcript conversation (spec 0.12.0, §6.1, adapter 1): one session's
 * transcript file, followed by its tail and reduced by its agent's format
 * (issues #93, #94, ADR-0003, ADR-0006, ADR-0010).
 *
 * Moved out of the session model as it was, field by field: the tail and its
 * restarts, the partial last line previewed (#138), what an agent now gone
 * left running (#135), images by line (#144), background reports (#96), the
 * plan file (#148), subagents (#147), earlier pages (#152) and read problems.
 * The session model (`./sessionModel.ts`) keeps which session is the pane's,
 * its status and its block, and holds one of these per file it shows,
 * telling it what of the pane's status the plan and lost work read.
 *
 * **A page at a time** (#152): the state holds the session's newest turns,
 * within a page of turns and transcript bytes (`TurnWindow`), and names the
 * earlier ones; what a session costs is a page, not its length. "Load
 * earlier turns" ({@link TranscriptConversation.loadEarlier}) reads the file
 * again beside the tail with one more page and takes the tail's place once
 * it has caught up, so nothing is shown twice or lost between the two. The
 * tail opens the file near its end (`startNearEnd`), over a connection
 * (`../hc/transcriptSource.ts`) and on this machine alike
 * (`./transcriptSource.ts`): the state then holds the newest turns of the
 * lines read, the first of them perhaps begun before them, and the window
 * says earlier turns are unread (`TurnWindow.unread`); the first load reads
 * the file from its start into the one page.
 *
 * No Obsidian here, and no `node:*`.
 */

import {
	attachSubagentProgress,
	attachSubagentReport,
	DEFAULT_PAGE,
	earlierUnread,
	emptyConversation,
	hasEarlierTurns,
	markLost,
	previewTail,
	turnWindow,
	type ConversationState,
	type TurnPage,
	type ImageBytes,
	type ImageEntry,
	type ReduceResult,
	type SessionInfo,
	type ToolEntry,
} from './conversation';
import type {
	Conversation,
	ConversationChange,
	ConversationFacts,
	ConversationSource,
	ConversationTarget,
} from './conversationSource';
import type { TranscriptSource, TranscriptStream } from './transcriptSource';
import type { BlockKind, PaneSnapshot } from './sessionWatcher';
import type { PendingRequest } from './pendingRequest';
import { SubagentFollower, type SubagentTimers, type SubagentTranscript } from './subagents';
import type { AgentFormat, PlanReader } from '../agents/format';
import type { AgentStatus } from '../herdr/types.gen';

/** What of the pane's status the transcript reads: its plan file is read while the pane is blocked on it (#148). */
export interface TranscriptPane {
	status: AgentStatus;
	block: BlockKind | null;
	request: PendingRequest | null;
}

export interface TranscriptConversationOptions {
	/** The format the file is read with, or null for an agent with none: nothing is folded. */
	format: AgentFormat | null;
	/** The transcript, or null while the pane has no session: nothing is read. */
	path: string | null;
	/** The source the tail is opened on, or null while there is none: nothing is read. */
	source: TranscriptSource | null;
	/**
	 * The runtime's transcript source as of the session model's last bind,
	 * which reads files once the tail has been closed (a report, an image,
	 * the plan).
	 */
	current: () => TranscriptSource | null;
	/** See `SessionModelOptions.ended` (#135). */
	ended?: Map<string, number>;
	/** See `SessionModelOptions.page` (#152). */
	page?: TurnPage;
	/** The timers subagents are followed with; the real ones when left out. */
	subagentTimers?: SubagentTimers;
	/** Whether the tail looks at the file from the start; false opens it paused. */
	live: boolean;
	/** Whether a view shows the subagents from the start (#147). */
	showingSubagents: boolean;
	/** Whether the runtime says the agent stopped while its session stays (#135). */
	stopped: boolean;
	/** The pane's status as the session model last read it. */
	pane: TranscriptPane;
}

/**
 * A read of the transcript from its start, beside the tail, holding one more
 * page (#152). It folds what the tail folds; once it has read as far, it
 * takes the tail's place.
 */
interface EarlierLoad {
	stream: TranscriptStream | null;
	state: ConversationState;
	/** Lines it has folded. */
	lines: number;
	/** The unended line after them, as it last said. */
	tail: string;
	/** Lines it folded that the tail had not yet when it caught up, for the plan reader. */
	ahead: string[];
	/** Whether it has read as far as the tail. */
	caughtUp: boolean;
	/** Whether it has taken the tail's place, and what it delivers is the tail's. */
	adopted: boolean;
}

/**
 * The transcript a pane's session is in: the path its runtime names, or the
 * one its format finds from cwd and session. Null while the pane has no
 * session or its agent no format.
 */
export function transcriptPathOf(
	pane: PaneSnapshot | null,
	format: AgentFormat | null | undefined,
	home: string | undefined,
): string | null {
	return pane?.agentSession && format
		? pane.transcriptPath || format.transcriptPath({ cwd: pane.cwd, agentSession: pane.agentSession, home })
		: null;
}

/** One transcript file, reduced, kept current. */
export class TranscriptConversation implements Conversation {
	readonly format: AgentFormat | null;
	readonly path: string | null;
	private readonly options: TranscriptConversationOptions;
	private readonly changed: (change: ConversationChange) => void;
	/** Whether {@link close} was called: nothing is said after it. */
	private closed = false;
	/**
	 * The transcript as its ended lines say, folded in place (#138). Everything
	 * decided here — reports, subagents, what is lost, the plan — reads this;
	 * only the view reads {@link state}, which may preview over it.
	 */
	private transcript: ConversationState;
	/**
	 * The last line of the file as the tail last saw it, written but not yet
	 * ended by its newline; '' when the file ends in one (#138).
	 */
	private tailLine = '';
	/** {@link tailLine} folded over a fork of {@link transcript}, or null while it shows nothing new. */
	private preview: ReduceResult | null = null;
	/** The tail of the file, closed on {@link closeStream}. */
	private stream: TranscriptStream | null = null;
	/** The source {@link stream} came from, so a source that changed reopens it. */
	private tailSource: TranscriptSource | null = null;
	/** Whether the current tail has delivered anything; see {@link loaded}. */
	private delivered = false;
	/** What the tail last said it cannot read. */
	private readProblem: string | null = null;
	/**
	 * Which file contents this is on. Bumped by every restart of the tail and
	 * by {@link close}, so a read that was in flight across either can tell
	 * that its answer is stale.
	 */
	private generation = 0;
	/** Calls whose report is being read, so a second batch does not read it twice. */
	private readingReports = new Set<string>();
	/** Lines of the file reduced so far (#135). */
	private linesRead = 0;
	/**
	 * The line of the file each image's record was folded from, by record id,
	 * so a source that reads by line reads that one record for its bytes
	 * rather than the file. Cleared with the file.
	 */
	private imageLines = new Map<string, number>();
	/** The one read of the transcript in flight for images (#144); null between reads. */
	private imageRead: { path: string; generation: number; text: Promise<string | null> } | null = null;
	/**
	 * Lines at the start of the file that an agent now gone wrote, 0 when
	 * none are known to be (#135): what was running in them is lost.
	 */
	private lostBefore = 0;
	/** Whether the runtime says the agent stopped while its session stays (#135). */
	private stopped: boolean;
	/** The pane's status, for the plan file (#148). */
	private status: AgentStatus;
	private block: BlockKind | null;
	private pending: PendingRequest | null;
	/**
	 * Where the session keeps its plan, from the lines read so far (#148), for
	 * an agent whose format has a plan file; null for any other.
	 */
	private planReader: PlanReader | null;
	/** The plan file's text while it is wanted and has been read, else null. */
	private planText: string | null = null;
	/**
	 * Which plan file read is current: the file generation and the plan file's
	 * path, or empty while no plan is wanted. A read whose key is no longer
	 * this one is dropped, and a block that ends empties it, so the next block
	 * reads the file again (a rejected plan comes back revised).
	 */
	private planKey = '';
	/** The subagents of the file, while any are followed (#147). */
	private follower: SubagentFollower | null = null;
	/** Whether subagents are followed: a view shows them, or did a moment ago. */
	private showingSubagents: boolean;
	/** How many pages of the session are held (#152); back to one when the file is replaced. */
	private pages = 1;
	/** The read that loads earlier turns, while one runs (#152). */
	private earlierLoad: EarlierLoad | null = null;
	/** Whether the tail looks at the file; false while every holder has paused it. */
	private live: boolean;

	constructor(options: TranscriptConversationOptions, changed: (change: ConversationChange) => void) {
		this.options = options;
		this.changed = changed;
		this.format = options.format;
		this.path = options.path;
		this.live = options.live;
		this.showingSubagents = options.showingSubagents;
		this.stopped = options.stopped;
		this.status = options.pane.status;
		this.block = options.pane.block;
		this.pending = options.pane.request;
		this.planReader = options.format?.plan?.() ?? null;
		this.transcript = this.emptyState();
		if (this.path) {
			this.lostBefore = options.ended?.get(this.path) ?? 0;
			options.ended?.delete(this.path);
		}
	}

	/**
	 * Says the state is new, then opens the tail. Said before the file's first
	 * lines land: a tail delivers those asynchronously, and the session that
	 * was shown before must not still be on screen in between.
	 */
	start(): void {
		this.say({ type: 'replaced' });
		this.openStream();
	}

	private openStream(): void {
		const path = this.path;
		const source = this.options.source;
		if (!path || !source || this.closed) return;
		// The tail delivers the file as it stands before anything is appended, so
		// there is no gap between reading the history and following it.
		// A closed tail delivers nothing (`TranscriptStream`), so whatever this
		// hears is the file being shown.
		// Its newest lines first, over a connection and on this machine alike: a
		// long session shows its latest turns without the whole file being read
		// first, and the earlier ones come on a load (#152).
		this.stream = source.open(
			path,
			(lines, restart, tail, skipped) => this.onLines(lines, restart === true, tail ?? '', skipped ?? 0),
			{ onProblem: (problem) => this.onProblem(problem), startNearEnd: true },
		);
		this.tailSource = source;
		if (!this.live) this.stream.pause?.();
	}

	/**
	 * The reduced transcript as the view should show it: what the ended lines
	 * say, with the line still being written previewed over it when that line
	 * is a whole record (#138). Folded in place, so read it when a change is
	 * said rather than keeping it.
	 */
	get state(): ConversationState {
		return this.preview?.state ?? this.transcript;
	}

	/** What the records read so far say of the session. */
	get sessionInfo(): SessionInfo {
		return this.format?.sessionInfo(this.transcript) ?? {};
	}

	/** Whether the tail has delivered a line of the file. */
	get loaded(): boolean {
		return this.delivered;
	}

	get problem(): string | null {
		return this.readProblem;
	}

	get plan(): string | null {
		return this.planText;
	}

	/** Whether a tail is open. */
	get streaming(): boolean {
		return this.stream !== null;
	}

	/** The source the open tail reads, or null while none is open. */
	get streamSource(): TranscriptSource | null {
		return this.tailSource;
	}

	get loadingEarlier(): boolean {
		return this.earlierLoad !== null;
	}

	facts(): ConversationFacts {
		return {
			loaded: this.delivered,
			problem: this.readProblem,
			sessionInfo: this.sessionInfo,
			earlier: this.earlierLoad ? 'loading' : hasEarlierTurns(this.transcript) ? 'more' : 'none',
			requests: [],
			waiting: null,
		};
	}

	/**
	 * The pane's status moved, or was read again: a plan wanted now is read,
	 * and one that no longer is goes (#148). Says nothing itself.
	 */
	paneChanged(pane: TranscriptPane): void {
		this.status = pane.status;
		this.block = pane.block;
		this.pending = pane.request;
		this.refreshPlan();
	}

	/**
	 * The session shown is over for the pane: how many lines of it were read
	 * is kept, so if it is followed again, what ran here is lost (#135).
	 */
	markEnded(): void {
		if (this.path && this.linesRead > 0) this.options.ended?.set(this.path, this.linesRead);
	}

	/**
	 * The bytes of an image a prompt carried (#144), read from the transcript
	 * when a view shows it, never kept here: the state holds where each image
	 * is, not what it is. The reads a draw starts at once share one read of
	 * the file, which is dropped as soon as they have their images. Null when
	 * the session moved on meanwhile or the image is not there.
	 */
	async readImage(image: ImageEntry): Promise<ImageBytes | null> {
		const path = this.path;
		const source = this.tailSource ?? this.options.current();
		if (!image.record || !path || !source) return null;
		const generation = this.generation;
		// The record's own line, where the source reads by line: checked by
		// its id, and the whole file read as before when it is not that one.
		const line = this.imageLines.get(image.record);
		if (line !== undefined && source.readLine) {
			const text = await source.readLine(path, line);
			if (generation !== this.generation) return null;
			const bytes = text ? (this.format?.readImage(text, image) ?? null) : null;
			if (bytes) return bytes;
		}
		let read = this.imageRead;
		if (!read || read.path !== path || read.generation !== generation) {
			const text = source.read(path).catch(() => null);
			read = { path, generation, text };
			this.imageRead = read;
			const started = read;
			void text.then(() => {
				if (this.imageRead === started) this.imageRead = null;
			});
		}
		const text = await read.text;
		if (generation !== this.generation || !text) return null;
		return this.format?.readImage(text, image) ?? null;
	}

	/** Starts or stops following the subagents a view shows (#147). */
	showSubagents(showing: boolean): void {
		this.showingSubagents = showing;
		this.syncSubagents();
	}

	subagentTranscript(callId: string): SubagentTranscript | null {
		return this.subagentFollower()?.open(callId) ?? null;
	}

	/**
	 * Holds one more page of the session (#152). Nothing the tail holds is
	 * thrown away meanwhile: the file is read again beside it, through the same
	 * source, in the source's own pieces, and the state is swapped once that
	 * read has folded as many lines as the tail has. Both read the same lines
	 * in the same order, and a window drops turns at the line that fills it,
	 * so the two agree on everything but how much is held.
	 */
	loadEarlier(): void {
		if (this.earlierLoad || !this.stream || !this.tailSource || !this.path) return;
		if (!hasEarlierTurns(this.transcript)) return;
		// A session opened at its tail holds less than a page: the first load
		// reads the file from its start into the one page it already counts.
		if (!earlierUnread(this.transcript)) this.pages++;
		this.startEarlier();
		// Said once, however the read went: loading, or loaded at once.
		if (this.earlierLoad) this.say({ type: 'facts' });
	}

	/** Opens the read that holds {@link pages} pages, beside the tail (#152). */
	private startEarlier(): void {
		const source = this.tailSource;
		const path = this.path;
		if (!source || !path) return;
		const load: EarlierLoad = {
			stream: null,
			state: this.emptyState(),
			lines: 0,
			tail: '',
			ahead: [],
			caughtUp: false,
			adopted: false,
		};
		this.earlierLoad = load;
		const stream = source.open(
			path,
			(lines, restart, tail, skipped) => {
				// Once it has caught up, it is the tail.
				if (load.adopted) this.onLines(lines, restart === true, tail ?? '', skipped ?? 0);
				else this.onEarlierLines(load, lines, restart === true, tail ?? '', skipped ?? 0);
			},
			{
				onProblem: (problem) => {
					if (load.adopted) this.onProblem(problem);
					else if (problem !== null && this.earlierLoad === load) this.cancelEarlier(true);
				},
			},
		);
		// A source may deliver while it opens, and a restart may have ended the read.
		if (this.earlierLoad !== load) {
			stream.close();
			return;
		}
		load.stream = stream;
		if (load.caughtUp) this.finishEarlier(load);
	}

	/**
	 * Pauses the tail (false) or resumes it (true), for holders that all look
	 * away. Paused, a source that can pause neither polls nor reads, and the
	 * state stays as it was; resumed, it reads at once.
	 */
	setLive(live: boolean): void {
		if (live === this.live) return;
		this.live = live;
		if (live) this.stream?.resume?.();
		else this.stream?.pause?.();
	}

	/** Somebody looks again: the tail reads once now, unless it is paused (resuming reads anyway). */
	look(): void {
		if (this.live) this.stream?.look?.();
	}

	/** Reads the file again from its start, on a fresh tail from the same source. */
	retry(): void {
		if (this.closed) return;
		this.closeStream();
		this.restart();
		this.say({ type: 'replaced' });
		this.openStream();
	}

	/**
	 * Stops reading: the earlier-turns read, the subagents and the tail, and
	 * the problem the tail had. What was read stays, as the state.
	 */
	closeStream(): void {
		this.cancelEarlier(false);
		// The subagents were read through the same source.
		this.dropSubagents();
		this.stream?.close();
		this.stream = null;
		this.tailSource = null;
		this.readProblem = null;
	}

	/** Stops reading for good: nothing is said afterwards, and reads in flight are dropped. */
	close(): void {
		if (this.closed) return;
		this.closeStream();
		this.closed = true;
		this.generation++;
		this.planKey = '';
	}

	/** The tail says it cannot read the file, or can again: news to the view. */
	private onProblem(problem: string | null): void {
		if (problem === this.readProblem) return;
		this.readProblem = problem;
		this.say({ type: 'facts' });
	}

	/** Empties everything read so far, for the same file replaced. */
	private restart(): void {
		// The same file replaced is read from one page again.
		this.cancelEarlier(false);
		this.pages = 1;
		this.transcript = this.emptyState();
		this.tailLine = '';
		this.preview = null;
		// Nothing of the new file has been read, whatever was read of the old one.
		this.delivered = false;
		this.generation++;
		this.readingReports.clear();
		this.imageLines.clear();
		this.linesRead = 0;
		this.lostBefore = 0;
		this.planReader?.reset();
		this.planText = null;
		this.planKey = '';
		this.dropSubagents();
	}

	/**
	 * A batch of whole lines from the tail. `restart` is the tail saying the
	 * file was replaced or truncated under it: what was read before is void, and
	 * these lines are the file again from its start. `tail` is the line after
	 * them, written but not ended yet, which the view previews (#138).
	 */
	private onLines(lines: string[], restart: boolean, tail: string, skipped = 0): void {
		if (restart) this.restart();
		if (skipped > 0) {
			// Opened at the tail: the file's first lines were not read. Or a line
			// the source could not send. Either way the count of lines read
			// stays the file's, for what is lost (#135) and for a load of
			// earlier turns to catch up with.
			if (this.linesRead === 0 && this.transcript.window) this.transcript.window.unread = true;
			this.linesRead += skipped;
		}
		this.delivered = true;
		this.tailLine = tail;
		const { state, changedTurnIds, removedTurnIds } = this.reduceLines(lines);
		this.transcript = state;
		this.planReader?.feed(lines);
		// The block may have come before the lines that say it is plan mode.
		this.refreshPlan();
		if (restart) {
			this.repreview();
			this.say({ type: 'replaced' });
		} else this.emitTurns(changedTurnIds, removedTurnIds);
		this.readReports(changedTurnIds);
		this.syncSubagents();
	}

	/**
	 * Says which turns moved, after previewing the unended line again over
	 * what the transcript says now (#138): the turns the old preview showed
	 * are drawn again from the transcript, or from the new preview, and a turn
	 * only the old preview held is removed. A preview is never what is decided
	 * on, so nothing here reads reports or follows subagents.
	 */
	private emitTurns(changedTurnIds: readonly string[], removedTurnIds: readonly string[] = []): void {
		const shown = this.repreview();
		const turns = this.state.turns;
		const holds = (id: string): boolean => {
			for (let i = turns.length - 1; i >= 0; i--) if (turns[i]?.id === id) return true;
			return false;
		};
		const changed = [...new Set([...changedTurnIds, ...shown])].filter(holds);
		const removed = [...new Set([...removedTurnIds, ...shown])].filter((id) => !holds(id));
		this.say({ type: 'turns', changed, removed });
	}

	/**
	 * Folds the unended line over a fork of the transcript as it stands now,
	 * and returns the ids of the turns the old preview and the new one touched:
	 * what the view must draw again to stay true to both.
	 */
	private repreview(): string[] {
		const before = this.preview?.changedTurnIds ?? [];
		const parser = this.format?.parser;
		this.preview = parser && this.tailLine ? previewTail(parser, this.transcript, this.tailLine) : null;
		return [...before, ...(this.preview?.changedTurnIds ?? [])];
	}

	/**
	 * Reduces a batch, marking lost what an agent now gone left running (#135):
	 * everything while the runtime says it stopped, and in a file Claude
	 * resumed, what was running when the lines its earlier run wrote ran out.
	 */
	private reduceLines(lines: string[]): ReduceResult {
		const before = this.linesRead;
		this.linesRead += lines.length;
		return this.foldLines(this.transcript, before, lines);
	}

	/**
	 * Folds a batch into `state`, which has folded `before` lines of the file
	 * so far: the tail's state, or a read loading earlier turns (#152). The
	 * same lines fold the same into either.
	 */
	private foldLines(state: ConversationState, before: number, lines: string[]): ReduceResult {
		const parser = this.format?.parser;
		// No format, no path, no tail: nothing reaches here, but nothing is read either.
		if (!parser) return { state, changedTurnIds: [], removedTurnIds: [] };
		const reduce = (into: ConversationState, batch: string[]): ReduceResult => parser.reduce(into, batch);
		// Kept for the file, not spent once crossed: a read from the start
		// crosses it again (#152), and past it the cut is never in a batch.
		const cut = this.lostBefore - before;
		let result: ReduceResult;
		if (cut > 0 && cut <= lines.length) {
			const earlier = reduce(state, lines.slice(0, cut));
			const lost = markLost(earlier.state);
			const later = reduce(lost.state, lines.slice(cut));
			const changed = new Set([...earlier.changedTurnIds, ...lost.changedTurnIds, ...later.changedTurnIds]);
			const kept = new Set(later.state.turns.map((turn) => turn.id));
			result = {
				state: later.state,
				changedTurnIds: [...changed].filter((id) => kept.has(id)),
				removedTurnIds: [...earlier.removedTurnIds, ...later.removedTurnIds].filter((id) => !kept.has(id)),
			};
		} else result = reduce(state, lines);
		this.placeImages(result, before, lines);
		if (!this.stopped) return result;
		const lost = markLost(result.state);
		const changed = new Set([...result.changedTurnIds, ...lost.changedTurnIds]);
		return { ...result, state: lost.state, changedTurnIds: [...changed] };
	}

	/**
	 * Notes the line each new image's record came from (#144), counted from
	 * `before`, the lines of the file folded before these: a batch's line
	 * numbers are the file's, blank lines aside. Only images not placed yet
	 * are looked for, so a batch with none costs a walk of its changed turns.
	 */
	private placeImages(result: ReduceResult, before: number, lines: readonly string[]): void {
		if (!lines.length || !result.changedTurnIds.length) return;
		const changed = new Set(result.changedTurnIds);
		for (const turn of result.state.turns) {
			if (!changed.has(turn.id)) continue;
			for (const entry of turn.entries) {
				if (entry.kind !== 'image' || !entry.record || this.imageLines.has(entry.record)) continue;
				// The record's own line, before any that names it as a parent.
				const needle = `"uuid":${JSON.stringify(entry.record)}`;
				const at = lines.findIndex((line) => line.includes(needle));
				if (at !== -1) this.imageLines.set(entry.record, before + at + 1);
			}
		}
	}

	/** An empty state of the session's format, holding {@link pages} pages (#152). */
	private emptyState(): ConversationState {
		const state = this.format?.parser.empty() ?? emptyConversation();
		state.window = turnWindow(this.pages, this.options.page ?? DEFAULT_PAGE);
		return state;
	}

	/**
	 * A batch of the read loading earlier turns (#152). It folds as the tail
	 * does, and has caught up once it has folded as many lines: the tail's
	 * place is then its own. A file replaced under it is the tail's to start
	 * again on, and with it this read.
	 */
	private onEarlierLines(load: EarlierLoad, lines: string[], restart: boolean, tail: string, skipped = 0): void {
		if (this.earlierLoad !== load) return;
		if (restart) {
			this.cancelEarlier(true);
			return;
		}
		// Lines the source skipped (one it cannot send) count, as the tail's do.
		const before = load.lines + skipped;
		load.lines = before + lines.length;
		load.tail = tail;
		load.state = this.foldLines(load.state, before, lines).state;
		if (load.caughtUp || load.lines < this.linesRead) return;
		load.caughtUp = true;
		load.ahead = lines.slice(Math.max(0, lines.length - (load.lines - this.linesRead)));
		if (load.stream) this.finishEarlier(load);
	}

	/**
	 * The read holding more has caught up with the tail (#152): it becomes the
	 * tail, and its state the session's. What was written onto the calls it
	 * held, reports read and subagents followed, is carried over; the turns
	 * it did not hold have their reports read now.
	 */
	private finishEarlier(load: EarlierLoad): void {
		if (this.earlierLoad !== load || !load.stream) return;
		this.earlierLoad = null;
		const old = this.transcript;
		const state = load.state;
		// A rewind past the turns held drops the earlier ones it went back over
		// for good, and only a read holding everything before it brings them
		// back (#131): one more page can hold no more than one did. A tail-first
		// state was never a page, so a read from the start is all it compares to.
		if (state.turns.length <= old.turns.length && Number.isFinite(this.pages) && !earlierUnread(old)) {
			load.stream.close();
			this.pages = Infinity;
			this.startEarlier();
			return;
		}
		load.adopted = true;
		const carried = new Map<string, ToolEntry>();
		for (const turn of old.turns) {
			for (const entry of turn.entries) if (entry.kind === 'tool') carried.set(entry.id, entry);
		}
		for (const turn of state.turns) {
			for (const entry of turn.entries) {
				const was = entry.kind === 'tool' ? carried.get(entry.id) : undefined;
				if (entry.kind !== 'tool' || !was) continue;
				if (was.report !== null && entry.report === null) entry.report = was.report;
				if (was.subagent) entry.subagent = was.subagent;
			}
		}
		// A report read for a call no longer held is read again if it comes back.
		for (const id of [...this.readingReports]) if (!carried.has(id)) this.readingReports.delete(id);
		this.stream?.close();
		this.stream = load.stream;
		if (!this.live) this.stream.pause?.();
		this.transcript = state;
		this.linesRead = load.lines;
		this.tailLine = load.tail;
		this.preview = null;
		this.planReader?.feed(load.ahead);
		this.refreshPlan();
		this.repreview();
		this.say({ type: 'replaced', earlier: true });
		this.readReports(state.turns.map((turn) => turn.id));
		this.syncSubagents();
	}

	/**
	 * Stops a read loading earlier turns, if one runs. `giveBack` is for one
	 * that failed: the page it was to hold is not held, and the view hears so.
	 */
	private cancelEarlier(giveBack: boolean): void {
		const load = this.earlierLoad;
		if (!load) return;
		this.earlierLoad = null;
		load.stream?.close();
		if (!giveBack) return;
		this.pages = Math.max(1, this.pages - 1);
		this.say({ type: 'facts' });
	}

	/**
	 * Takes the runtime's word on whether the agent stopped (#135). A stop
	 * marks lost what it left running, and says so as a change.
	 */
	setStopped(stopped: boolean): void {
		this.stopped = stopped;
		if (!stopped) return;
		const { state, changedTurnIds } = markLost(this.transcript);
		this.transcript = state;
		this.emitTurns(changedTurnIds);
	}

	/**
	 * Starts the read for every finished background subagent in the turns that
	 * just moved (#96).
	 *
	 * The parser does no I/O, so this is where the file is opened: a report is
	 * not in the transcript at all, only the notification that names the file it
	 * was written to. Each call is read once, and the answer comes back as an
	 * ordinary changed turn.
	 */
	private readReports(changedTurnIds: readonly string[]): void {
		const reports = this.format?.reports;
		const transcript = this.path;
		if (!changedTurnIds.length || !reports || !transcript) return;
		for (const turn of this.transcript.turns) {
			if (!changedTurnIds.includes(turn.id)) continue;
			for (const entry of turn.entries) {
				if (entry.kind !== 'tool' || entry.report !== null) continue;
				// The format says which calls have a report and where it is.
				const paths = reports.paths(entry, transcript);
				if (!paths.length || this.readingReports.has(entry.id)) continue;
				this.readingReports.add(entry.id);
				void this.readReport(entry, paths);
			}
		}
	}

	/**
	 * The follower of the file, made on first need: a format that names
	 * subagents, a file and the source its tail reads.
	 */
	private subagentFollower(): SubagentFollower | null {
		if (this.follower) return this.follower;
		const format = this.format;
		const source = this.tailSource;
		if (!format?.reports?.subagents || !this.path || !source) return null;
		this.follower = new SubagentFollower({
			source,
			format,
			onChange: () => this.applySubagents(),
			...(this.options.subagentTimers ? { timers: this.options.subagentTimers } : {}),
		});
		this.syncSubagents();
		return this.follower;
	}

	/**
	 * Tells the follower which subagents the records name now and whether a
	 * view shows them (#147). Nothing is made for a session no view shows.
	 */
	private syncSubagents(): void {
		const reports = this.format?.reports;
		const path = this.path;
		if (!this.follower && !this.showingSubagents) return;
		const follower = this.follower ?? this.subagentFollower();
		if (!follower || !reports?.subagents || !path) return;
		follower.sync(reports.subagents(this.transcript.turns, path), this.showingSubagents);
		this.applySubagents();
	}

	/** Stops following every subagent; their progress goes with the file it was read for. */
	private dropSubagents(): void {
		const follower = this.follower;
		if (!follower) return;
		this.follower = null;
		follower.dispose();
		this.applySubagents();
	}

	/**
	 * Writes each followed subagent's progress onto the call it hangs under,
	 * and takes it off a call none is followed under any more, as an ordinary
	 * changed turn (#147).
	 */
	private applySubagents(): void {
		const updates: [string, ReturnType<SubagentFollower['progress']>][] = [];
		for (const turn of this.transcript.turns) {
			for (const entry of turn.entries) {
				if (entry.kind !== 'tool') continue;
				const progress = this.follower?.progress(entry.id);
				if (progress !== entry.subagent) updates.push([entry.id, progress]);
			}
		}
		if (!updates.length) return;
		const changed = new Set<string>();
		for (const [callId, progress] of updates) {
			const result = attachSubagentProgress(this.transcript, callId, progress);
			this.transcript = result.state;
			for (const id of result.changedTurnIds) changed.add(id);
		}
		if (changed.size) this.emitTurns([...changed]);
	}

	/** Reads one report and feeds it back, unless the file moved on meanwhile. */
	private async readReport(call: ToolEntry, paths: readonly string[]): Promise<void> {
		const toolUseId = call.id;
		const generation = this.generation;
		const report = await this.subagentReport(paths);
		// The file was replaced while the report was being read: that
		// transcript is gone and so is the turn this belonged to (ADR-0003).
		if (generation !== this.generation || !report) return;
		const { state, changedTurnIds } = attachSubagentReport(this.transcript, toolUseId, report);
		if (!changedTurnIds.length) return;
		this.transcript = state;
		this.emitTurns(changedTurnIds);
	}

	/**
	 * A background call's report: the first of the files its format named
	 * that holds one, read the format's way (Claude's: the file its
	 * notification named, then its transcript beside the session's own,
	 * `docs/architecture.md`). Read through the source the tail came from,
	 * which is the transcript's own host.
	 */
	private async subagentReport(paths: readonly string[]): Promise<string> {
		const source = this.tailSource ?? this.options.current();
		const reports = this.format?.reports;
		if (!source || !reports) return '';
		for (const path of paths) {
			const text = await source.read(path);
			if (!text) continue;
			const report = reports.read(text.split('\n'));
			if (report) return report;
		}
		return '';
	}

	/**
	 * The plan file this pane's block wants read, as `<generation>\n<path>`, or
	 * empty when it wants none (#148): blocked in plan mode on no request of
	 * the runtime's own (the `claude` kind's carries its plan), and on no block
	 * the runtime named as something other than a permission. Read through the
	 * source the tail came from, so a remote runtime's plan is read on its own
	 * machine, and only where its transcript already is.
	 */
	private wantedPlan(): string {
		if (this.status !== 'blocked' || this.pending) return '';
		if (this.block !== null && this.block !== 'permission') return '';
		const plan = this.planReader;
		if (!plan?.planMode || !this.path || !(this.tailSource ?? this.options.current())) return '';
		const path = plan.file(this.path);
		return path ? `${this.generation}\n${path}` : '';
	}

	/**
	 * Starts reading the plan file when the block wants one it has not asked
	 * for, and drops the plan it held when it no longer wants that one. Says
	 * nothing itself: a plan that went goes with a change the caller says, and
	 * one that was read is said when it lands.
	 */
	private refreshPlan(): void {
		const key = this.wantedPlan();
		if (key === this.planKey) return;
		this.planKey = key;
		this.planText = null;
		if (key) void this.readPlan(key);
	}

	private async readPlan(key: string): Promise<void> {
		const source = this.tailSource ?? this.options.current();
		const path = key.slice(key.indexOf('\n') + 1);
		const text = source ? await source.read(path).catch(() => null) : null;
		// The block ended, the slug changed or the file did, meanwhile.
		if (key !== this.planKey) return;
		const plan = text?.trim() ? text : null;
		if (plan === this.planText) return;
		this.planText = plan;
		this.say({ type: 'facts' });
	}

	private say(change: ConversationChange): void {
		if (!this.closed) this.changed(change);
	}
}

/** What a {@link transcriptConversations} source reads with. */
export interface TranscriptConversationsOptions {
	/** Where the transcripts are read. */
	source: TranscriptSource;
	/** See `SessionModelOptions.ended` (#135). */
	ended?: Map<string, number>;
	/** See `SessionModelOptions.page` (#152). */
	page?: TurnPage;
	/** The timers subagents are followed with; the real ones when left out. */
	subagentTimers?: SubagentTimers;
}

/**
 * The transcript reader as a {@link ConversationSource}: each transcript
 * target opened on a tail of its own, from the start, live, with nothing of
 * a pane's status known. A thread target is not one it reads.
 */
export function transcriptConversations(options: TranscriptConversationsOptions): ConversationSource {
	return {
		open(target: ConversationTarget, changed: (change: ConversationChange) => void): TranscriptConversation {
			if (target.via !== 'transcript') throw new Error(`A transcript source does not read a ${target.via} target`);
			const conversation = new TranscriptConversation(
				{
					format: target.format,
					path: target.path,
					source: options.source,
					current: () => options.source,
					...(options.ended ? { ended: options.ended } : {}),
					...(options.page ? { page: options.page } : {}),
					...(options.subagentTimers ? { subagentTimers: options.subagentTimers } : {}),
					live: true,
					showingSubagents: false,
					stopped: false,
					pane: { status: 'unknown', block: null, request: null },
				},
				changed,
			);
			conversation.start();
			return conversation;
		},
	};
}
