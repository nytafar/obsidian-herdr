/**
 * The session model (issues #93 and #94, ADR-0003, ADR-0006).
 *
 * The plugin-held, per-pane reduced state of a transcript (CONTEXT.md). One
 * model per **runtime and pane**, reference counted, so two native tabs on the
 * same pane — and the table of contents — follow one file once and see the
 * same turns, while the same pane id on two runtimes is two models that never
 * meet.
 *
 * What it knows and nobody else does: which file is the pane's *current*
 * transcript, and when that stops being true. Its inputs are kind-neutral: a
 * {@link SessionWatcher} the runtime's kind supplies (session, transcript path,
 * cwd, status and block kind) and a {@link TranscriptSource} for the runtime's
 * transcripts. **Following is strict**: on a rotation the old session is
 * dropped whole and the new file is read from its beginning.
 *
 * **Bound to its own runtime.** A model asks for the watcher of the runtime it
 * belongs to, never for whatever is published: while another runtime is the
 * connected one (one at a time, ADR-0004) it holds no watcher at all, keeps
 * the content it has, reports {@link SessionModelView.connected} false and its
 * status as `unknown`, which is also what disables the prompt box. It follows
 * again when its own runtime comes back.
 *
 * Content comes from the transcript source, meaning from the parser, and
 * status from the watcher's transitions; none of those three knows a pane
 * exists.
 *
 * **Read with the pane's agent's format** (ADR-0010): the watcher names the
 * agent, and its `AgentFormat` (`../agents/format.ts`) is the parser, the
 * transcript's location when the runtime names no path, the images, the
 * background reports and the plan file. Nothing here knows which agent it
 * is; a pane whose agent changes is a new session, read from the start.
 *
 * **A page at a time** (#152): the state holds the session's newest turns,
 * within a page of turns and transcript bytes (`TurnWindow`), and names the
 * earlier ones; what a session costs is a page, not its length. "Load
 * earlier turns" ({@link SessionModel.loadEarlier}) reads the file again
 * beside the tail with one more page and takes the tail's place once it has
 * caught up, so nothing is shown twice or lost between the two. The tail
 * opens the file near its end (`startNearEnd`), over a connection
 * (`../hc/transcriptSource.ts`) and on this machine alike
 * (`./transcriptSource.ts`): the model then holds the newest turns of the
 * lines read, the first of them perhaps begun before them, and the window
 * says earlier turns are unread (`TurnWindow.unread`); the first load reads
 * the file from its start into the one page.
 *
 * No Obsidian here: the view layer subscribes, and `src/main.ts` holds the
 * registry and hands it each runtime's watcher and source through its kind.
 */

import {
	attachSubagentProgress,
	attachSubagentReport,
	DEFAULT_PAGE,
	earlierUnread,
	emptyConversation,
	hasEarlierTurns,
	markLost,
	mergeSessionInfo,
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
import type { TranscriptSource, TranscriptStream } from './transcriptSource';
import type { BlockKind, SessionWatcher, Unsubscribe } from './sessionWatcher';
import type { PendingRequest } from './pendingRequest';
import { SubagentFollower, type SubagentTimers, type SubagentTranscript } from './subagents';
import { agentFormat, type AgentFormat, type PlanReader } from '../agents/format';
import { DEFAULT_AGENT_KIND } from '../agents/catalog';
import { clearTimer, setTimer } from '../hostTimers';
import type { AgentStatus } from '../herdr/types.gen';

export type { BlockKind, PaneSnapshot, SessionWatcher, Unsubscribe } from './sessionWatcher';

/** What a subscriber is told when a model's state moved. */
export interface SessionChange {
	/** Turns created or changed, in order. Empty when only the status moved. */
	changedTurnIds: string[];
	/**
	 * Turns that are gone without a reset: what a rewind or a re-sent prompt
	 * left behind (#131). Absent when none are.
	 */
	removedTurnIds?: string[];
	/** The whole view is stale: reloaded, replaced, or the session rotated. */
	reset: boolean;
	/**
	 * With `reset`: the same session, with earlier turns loaded (#152). The
	 * reader is somewhere in it, so the view keeps their place rather than
	 * going to the end.
	 */
	earlier?: boolean;
}

/**
 * What a view may read from a model. The narrow half of {@link SessionModel},
 * so a surface test can drive a fake through the same interface the real one
 * satisfies.
 */
export interface SessionModelView {
	readonly state: ConversationState;
	/**
	 * The format the session is read with: the pane's agent's (ADR-0010).
	 * Null while the pane has none the model can read; optional so a fake need
	 * not say it, and a view without one words what it shows for any agent.
	 */
	readonly format?: AgentFormat | null;
	/**
	 * What the session is running with (#110, #111): the format's reading of the
	 * records, with the runtime's own word put over it per field. Model,
	 * effort, usage. Optional so a fake need not say it.
	 */
	readonly sessionInfo?: SessionInfo;
	/** The transcript being shown, or null while the pane has no session yet. */
	readonly path: string | null;
	/**
	 * Whether the transcript's lines have been delivered, which a known path
	 * does **not** say: the model has the path the moment the runtime names the
	 * agent session, and the tail reads the file afterwards. Until then the
	 * state is empty for want of reading, not because the session is empty, and
	 * anything that would act on what the state does not hold must wait for this.
	 */
	readonly loaded: boolean;
	/**
	 * Why the transcript cannot be read although the session names it, in
	 * words for the view (herdr-core's `file.read` limits), or null. Optional
	 * so a fake need not say it; a missing value is no problem.
	 */
	readonly readProblem?: string | null;
	/**
	 * Reads the transcript again from its start, on a fresh tail, which is what
	 * the read-problem line's "Try again" does (#146). Optional so a fake need
	 * not have it; a model without one offers no retry.
	 */
	retryRead?(): void;
	/**
	 * The bytes of an image a prompt carried, read from the transcript when a
	 * view shows it (#144), or null. Optional so a fake need not read any; a
	 * view without it shows the image's label alone.
	 */
	readImage?(image: ImageEntry): Promise<ImageBytes | null>;
	readonly agentSession: string;
	readonly agentStatus: AgentStatus;
	/**
	 * The kind of block the runtime reported, while `blocked`; null when it is
	 * not blocked or the runtime does not say (herdr never does).
	 */
	readonly blockKind: BlockKind | null;
	/**
	 * The dialog the runtime is waiting on, while `blocked`, for a kind that
	 * reports one (ADR-0007); null otherwise. Optional so a fake need not say it.
	 */
	readonly request?: PendingRequest | null;
	/**
	 * The pane's dialogs come only as {@link request}s, never off its screen
	 * (`PaneSnapshot.answeredByProtocol`, herdr-core's controlled agents).
	 * Optional so a fake need not say it.
	 */
	readonly answeredByProtocol?: boolean;
	/**
	 * The plan Claude is waiting to have approved, read from its plan file
	 * (#148), while the pane is blocked in plan mode on no request of the
	 * runtime's own; null otherwise, and until the file has been read. Claude
	 * writes `ExitPlanMode` to the transcript only with its answer, so this is
	 * where a herdr or herdr-core pane's plan comes from. Optional so a fake
	 * need not say it.
	 */
	readonly plan?: string | null;
	/**
	 * Whether the model's own runtime is the connected one. False while another
	 * runtime is active or none is: the content stays as it was, the status is
	 * `unknown`, and the view says the runtime is not connected.
	 */
	readonly connected: boolean;
	/**
	 * Claims the block the pane is sitting in for whatever answers it without
	 * being asked, and says whether this caller got it (#99).
	 *
	 * Per pane, not per view. Two tabs on one pane share this model (ADR-0003)
	 * and each of them draws the same waiting card, so a guard held by a view
	 * sends one answer per view — and the second lands on whatever Claude showed
	 * after the first. True for the first caller of a block, false for every one
	 * after it, until the pane leaves `blocked` or the session rotates.
	 * `toolUseId` is the dangling `tool_use` the claim was made for, empty when
	 * no call dangles — as it always is at the workspace trust prompt, the one
	 * block the view answers by itself.
	 */
	claimBlock(toolUseId: string): boolean;
	/**
	 * Says a visible view shows the session, until the returned function is
	 * called (#147): only then are its subagents' transcripts followed, and
	 * their progress written onto the calls they hang under
	 * (`ToolEntry.subagent`). Optional so a fake need not follow any.
	 */
	showSubagents?(): Unsubscribe;
	/**
	 * The transcript of the subagent shown under a call, followed while it is
	 * held, or null when there is none to follow (#147). Optional so a fake
	 * need not have any.
	 */
	subagentTranscript?(callId: string): SubagentTranscript | null;
	/**
	 * Holds one more page of the session's turns (#152): the transcript is
	 * read again from its start beside the tail, and once it has caught up the
	 * state is swapped for one with the earlier turns, as a `reset` change with
	 * `earlier` set. What is not held is `earlierTurnCount(state)`. Optional so
	 * a fake need not load any.
	 */
	loadEarlier?(): void;
	/** Whether a {@link loadEarlier} is reading. Optional, like it. */
	readonly loadingEarlier?: boolean;
	on(listener: (change: SessionChange) => void): Unsubscribe;
}

/** One subscriber's hold on a model of type `T`. */
export interface SessionHandleOf<T> {
	model: T;
	release(): void;
	/**
	 * Says this holder does not look at the session for now (a tab hidden a
	 * while), until {@link resume}: once every holder of the model has, its
	 * tail stops polling. Optional so a fake need not have it; a holder that
	 * never calls it keeps the tail live, as every desktop one does.
	 */
	pause?(): void;
	/** Looks again: the tail reads at once if it was paused. */
	resume?(): void;
	/**
	 * The holder looks at the session again after looking away briefly (not
	 * long enough to {@link pause}): the tail reads once at once.
	 */
	look?(): void;
}

/** What a view asks for a model: the registry, narrowed to what it uses. */
export interface SessionModels {
	/** The model of `paneId` on the runtime `endpointId` names. */
	acquire(endpointId: string, paneId: string): SessionHandleOf<SessionModelView>;
}

export interface SessionModelOptions {
	/** The runtime this pane lives on; the model never reads another's. */
	endpointId: string;
	paneId: string;
	/**
	 * This runtime's watcher, re-read on every bind, or null while the runtime
	 * is not the connected one: watchers are replaced on every reconnect.
	 */
	watcher: () => SessionWatcher | null;
	/** This runtime's transcript source, re-read on every bind, or null while unreadable. */
	source: () => TranscriptSource | null;
	/**
	 * Home directory of the transcript's host, for a path derived from cwd and
	 * session (a runtime that names the path needs none). Defaults to this
	 * machine's.
	 */
	home?: string;
	/**
	 * Transcripts a model stopped following, with how many lines it had read
	 * of each (#135), shared by the registry's models. The agent that wrote
	 * them went away, or the session moved on, so if one is followed again —
	 * Claude resumed on it — what was running in its first lines is lost.
	 */
	ended?: Map<string, number>;
	/**
	 * The format an agent's sessions are read with, or null for an agent this
	 * build reads none of. The agent seam's registry when not given
	 * (`../agents/format.ts`); a test gives its own.
	 */
	formats?: (agent: string) => AgentFormat | null;
	/**
	 * How long subagents stay followed after the last view showing them went
	 * (#147), so a tab switched away and back does not read them again.
	 */
	subagentGraceMs?: number;
	/** The timers subagents are followed with; the real ones when left out. */
	subagentTimers?: SubagentTimers;
	/**
	 * How much of a session one page holds (#152): {@link DEFAULT_PAGE} when
	 * left out. A model holds one page, and one more per {@link
	 * SessionModel.loadEarlier}.
	 */
	page?: TurnPage;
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

/** How long subagents stay followed once no view shows them. */
const SUBAGENT_GRACE_MS = 10_000;

/** One pane's transcript, reduced, kept current. */
export class SessionModel implements SessionModelView {
	readonly endpointId: string;
	readonly paneId: string;
	private readonly options: SessionModelOptions;
	/** The format of the session being shown: the pane's agent's (ADR-0010). */
	/**
	 * Undefined until a pane has been read; null for a pane whose agent has
	 * no format (ADR-0010).
	 */
	private currentFormat: AgentFormat | null | undefined = undefined;
	/**
	 * What the runtime itself said of the session when the model last read the
	 * pane (a follow or a status transition), put over the format's reading.
	 */
	private infoOverlay: SessionInfo | undefined = undefined;
	/**
	 * The transcript as its ended lines say, folded in place (#138). Everything
	 * the model decides — reports, subagents, what is lost, the plan — reads
	 * this; only the view reads {@link state}, which may preview over it.
	 */
	private transcript: ConversationState = emptyConversation();
	/**
	 * The last line of the file being shown as the tail last saw it, written
	 * but not yet ended by its newline; '' when the file ends in one (#138).
	 */
	private tailLine = '';
	/** {@link tailLine} folded over a fork of {@link transcript}, or null while it shows nothing new. */
	private preview: ReduceResult | null = null;
	private readonly listeners = new Set<(change: SessionChange) => void>();
	private currentPath: string | null = null;
	private session = '';
	/** The transcript path the runtime last reported, '' when it reports none. */
	private reportedPath = '';
	private status: AgentStatus = 'unknown';
	private block: BlockKind | null = null;
	private pending: PendingRequest | null = null;
	/** {@link SessionModelView.answeredByProtocol}, as the pane's snapshot last said. */
	private protocolOnly = false;
	/** The runtime's watcher while it is connected, else null. */
	private watcher: SessionWatcher | null = null;
	/** The runtime's transcript source as of the last bind. */
	private source: TranscriptSource | null = null;
	/** The tail of the file being shown, closed on rotation and on release. */
	private stream: TranscriptStream | null = null;
	/** The source {@link stream} came from, so a source that changed reopens it. */
	private streamSource: TranscriptSource | null = null;
	/** Whether the current tail has delivered anything; see {@link loaded}. */
	private delivered = false;
	/** What the tail last said it cannot read, for the file being shown. */
	private problem: string | null = null;
	/**
	 * The dangling `tool_use` this pane's block has been claimed for, or null
	 * while it is unclaimed. Per pane rather than per view, which is the whole
	 * point of it living here; see {@link SessionModelView.claimBlock}.
	 */
	private blockClaim: string | null = null;
	/** Unsubscribes from the watcher currently bound; replaced by `rebind`. */
	private bound: Unsubscribe[] = [];
	/**
	 * Which file contents the model is on. Bumped by every `follow` that
	 * changes file and by every restart of the tail, so a read that was in
	 * flight across either can tell that its answer is stale.
	 */
	private generation = 0;
	/** Calls whose report is being read, so a second batch does not read it twice. */
	private readingReports = new Set<string>();
	/** Lines of the current file reduced so far (#135). */
	private linesRead = 0;
	/**
	 * The line of the current file each image's record was folded from, by
	 * record id, so a source that reads by line reads that one record for
	 * its bytes rather than the file. Cleared with the file.
	 */
	private imageLines = new Map<string, number>();
	/** The one read of the transcript in flight for images (#144); null between reads. */
	private imageRead: { path: string; generation: number; text: Promise<string | null> } | null = null;
	/**
	 * Lines at the start of the current file that an agent now gone wrote, 0
	 * when none are known to be (#135): what was running in them is lost.
	 */
	private lostBefore = 0;
	/** Whether the runtime says the agent stopped while its session stays (#135). */
	private stopped = false;
	/**
	 * Where the session keeps its plan, from the lines read so far (#148), for
	 * an agent whose format has a plan file; null for any other.
	 */
	private planReader: PlanReader | null = null;
	/** The plan file's text while it is wanted and has been read, else null. */
	private planText: string | null = null;
	/**
	 * Which plan file read is current: the file generation and the plan file's
	 * path, or empty while no plan is wanted. A read whose key is no longer
	 * this one is dropped, and a block that ends empties it, so the next block
	 * reads the file again (a rejected plan comes back revised).
	 */
	private planKey = '';
	/** The subagents of the file being shown, while any are followed (#147). */
	private follower: SubagentFollower | null = null;
	/** Views that show the session now (#147). */
	private viewers = 0;
	/** Whether subagents are followed: a view shows them, or did a moment ago. */
	private showingSubagents = false;
	/** The wait before subagents stop being followed, once no view shows them. */
	private subagentGrace: unknown = null;
	/** How many pages of the session are held (#152); back to one for every new file. */
	private pages = 1;
	/** The read that loads earlier turns, while one runs (#152). */
	private earlierLoad: EarlierLoad | null = null;
	/** Whether the tail looks at the file; false while every holder has paused it. */
	private live = true;

	constructor(options: SessionModelOptions) {
		this.options = options;
		this.endpointId = options.endpointId;
		this.paneId = options.paneId;
	}

	/**
	 * Subscribes to the runtime and starts following the pane's session. The
	 * registry calls it once, when the first subscriber arrives.
	 */
	start(): void {
		this.rebind();
	}

	/**
	 * Takes the watcher of this model's runtime as it is *now*: a new one after
	 * a reconnect, none while another runtime is connected. A model that kept
	 * the old subscription would quietly stop following (#94); one that took
	 * the published runtime's would show another runtime's pane (ADR-0006).
	 */
	rebind(): void {
		this.bind();
		if (this.watcher) {
			this.follow();
			return;
		}
		this.disconnected();
	}

	/**
	 * The reduced transcript as the view should show it: what the ended lines
	 * say, with the line still being written previewed over it when that line
	 * is a whole record (#138). Folded in place, so read it when a change is
	 * emitted rather than keeping it.
	 */
	get state(): ConversationState {
		return this.preview?.state ?? this.transcript;
	}

	/**
	 * The format the session is read with: undefined while no pane has been
	 * read (the agent is not known yet), null for an agent with no format.
	 */
	get format(): AgentFormat | null | undefined {
		return this.currentFormat;
	}

	/** What the records read so far say of the session, the runtime's own word put over it per field. */
	get sessionInfo(): SessionInfo {
		return mergeSessionInfo(this.currentFormat?.sessionInfo(this.transcript) ?? {}, this.infoOverlay);
	}

	/** The file being shown, or null while the pane has no session yet. */
	get path(): string | null {
		return this.currentPath;
	}

	/**
	 * Whether the tail has delivered a line of the file being shown. False for a
	 * pane with no session, and false again from a rotation until the new file's
	 * first lines land.
	 */
	get loaded(): boolean {
		return this.delivered;
	}

	get readProblem(): string | null {
		return this.problem;
	}

	/** The runtime's agent session for the pane, empty when there is none yet. */
	get agentSession(): string {
		return this.session;
	}

	/** The runtime's view of the agent: what the view shows between blocks. */
	get agentStatus(): AgentStatus {
		return this.status;
	}

	get blockKind(): BlockKind | null {
		return this.block;
	}

	get request(): PendingRequest | null {
		return this.pending;
	}

	get answeredByProtocol(): boolean {
		return this.protocolOnly;
	}

	get plan(): string | null {
		return this.planText;
	}

	get connected(): boolean {
		return this.watcher !== null;
	}

	/**
	 * The one automatic answer this block gets, for the first caller (#99).
	 *
	 * The block is the call that is dangling, which is what the claim stores:
	 * Claude can move from one dialog to the next without the status leaving
	 * `blocked`, and a claim that only asked whether *some* claim was held would
	 * have let the first swallow every one after it. Two tabs on one pane still
	 * get one answer between them, which is the claim's job (ADR-0003), because
	 * they ask about the same block.
	 */
	claimBlock(toolUseId: string): boolean {
		if (this.blockClaim === toolUseId) return false;
		this.blockClaim = toolUseId;
		return true;
	}

	/**
	 * The bytes of an image a prompt carried (#144), read from the transcript
	 * when a view shows it, never kept here: the state holds where each image
	 * is, not what it is. The reads a draw starts at once share one read of
	 * the file, which is dropped as soon as they have their images. Null when
	 * the session moved on meanwhile or the image is not there.
	 */
	async readImage(image: ImageEntry): Promise<ImageBytes | null> {
		const path = this.currentPath;
		const source = this.streamSource ?? this.source;
		if (!image.record || !path || !source) return null;
		const generation = this.generation;
		// The record's own line, where the source reads by line: checked by
		// its id, and the whole file read as before when it is not that one.
		const line = this.imageLines.get(image.record);
		if (line !== undefined && source.readLine) {
			const text = await source.readLine(path, line);
			if (generation !== this.generation) return null;
			const bytes = text ? (this.currentFormat?.readImage(text, image) ?? null) : null;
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
		return this.currentFormat?.readImage(text, image) ?? null;
	}

	showSubagents(): Unsubscribe {
		this.viewers++;
		this.setShowingSubagents(true);
		let live = true;
		return () => {
			if (!live) return;
			live = false;
			this.viewers--;
			if (this.viewers > 0) return;
			const grace = this.options.subagentGraceMs ?? SUBAGENT_GRACE_MS;
			if (grace <= 0) {
				this.setShowingSubagents(false);
				return;
			}
			this.clearSubagentGrace();
			this.subagentGrace = this.subagentTimers().set(() => {
				this.subagentGrace = null;
				if (this.viewers === 0) this.setShowingSubagents(false);
			}, grace);
		};
	}

	subagentTranscript(callId: string): SubagentTranscript | null {
		return this.subagentFollower()?.open(callId) ?? null;
	}

	get loadingEarlier(): boolean {
		return this.earlierLoad !== null;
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
		if (this.earlierLoad || !this.stream || !this.streamSource || !this.currentPath) return;
		if (!hasEarlierTurns(this.transcript)) return;
		// A session opened at its tail holds less than a page: the first load
		// reads the file from its start into the one page it already counts.
		if (!earlierUnread(this.transcript)) this.pages++;
		this.startEarlier();
		// Said once, however the read went: loading, or loaded at once.
		if (this.earlierLoad) this.emit({ changedTurnIds: [], reset: false });
	}

	/** Opens the read that holds {@link pages} pages, beside the tail (#152). */
	private startEarlier(): void {
		const source = this.streamSource;
		const path = this.currentPath;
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

	/** Subscribes to state changes. Safe to call twice; unsubscribe is idempotent. */
	on(listener: (change: SessionChange) => void): Unsubscribe {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/**
	 * Drops the tail and its problem and follows the pane again from scratch:
	 * the source and the watcher as they are now, the file from its start
	 * (#146). A tail with limits of its own (herdr-core) also looks again on
	 * its own poll; this is the reader not wanting to wait for it.
	 */
	retryRead(): void {
		// Not connected: nothing would reopen it, and a local tail that still
		// follows would be lost for nothing.
		if (!this.watcher) return;
		const hadProblem = this.problem !== null;
		this.closeStream();
		this.rebind();
		// A source that is gone reopens nothing and says nothing; the problem
		// line it cleared is still news to the view.
		if (hadProblem && !this.stream) this.emit({ changedTurnIds: [], reset: false });
	}

	/**
	 * Pauses the tail (false) or resumes it (true), for holders that all look
	 * away (the registry's {@link SessionHandleOf.pause}). Paused, a source
	 * that can pause neither polls nor reads, and the state stays as it was;
	 * resumed, it reads at once. Status still comes from the runtime.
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

	/** Closes the tail and drops every subscriber, here and in the runtime. */
	dispose(): void {
		this.unbind();
		this.closeStream();
		this.clearSubagentGrace();
		this.listeners.clear();
		this.planKey = '';
	}

	/** Subscribes to this runtime's watcher as it is now, dropping any older one. */
	private bind(): void {
		this.unbind();
		this.source = this.options.source();
		const watcher = this.options.watcher();
		this.watcher = watcher;
		if (!watcher) return;
		this.bound.push(
			watcher.onSession((paneId, session, path) => this.onSession(paneId, session, path)),
			watcher.onStatus((paneId, status, kind) => this.onStatusChanged(paneId, status, kind)),
			watcher.onMembership((paneId) => this.onPaneMembership(paneId)),
		);
		const offInfo = watcher.onSessionInfo?.((paneId) => this.onSessionInfo(paneId));
		if (offInfo) this.bound.push(offInfo);
		// Last, so what following sets off reaches the handlers above.
		const offFollow = watcher.follow?.(this.paneId);
		if (offFollow) this.bound.push(offFollow);
	}

	/**
	 * The runtime's own word on the session moved with nothing else (#160):
	 * the views read {@link sessionInfo} again on the emit.
	 */
	private onSessionInfo(paneId: string): void {
		if (paneId !== this.paneId) return;
		const overlay = this.watcher?.snapshot(paneId)?.sessionInfo;
		if (overlay === this.infoOverlay) return;
		this.infoOverlay = overlay;
		this.emit({ changedTurnIds: [], reset: false });
	}

	private unbind(): void {
		for (const off of this.bound.splice(0)) off();
		this.watcher = null;
	}

	private closeStream(): void {
		this.cancelEarlier(false);
		// The subagents were read through the same source.
		this.dropSubagents();
		this.stream?.close();
		this.stream = null;
		this.streamSource = null;
		this.problem = null;
	}

	/**
	 * The runtime is not connected: another one is active, or none is. Nothing
	 * is known about the pane now, so the status is `unknown` and no block is
	 * held; what was read stays on screen, because it is still what the session
	 * said. A tail whose source went with the connection is closed, and one
	 * that is still readable (a local file) keeps following it.
	 */
	private disconnected(): void {
		if (this.stream && this.streamSource !== this.source) this.closeStream();
		this.status = 'unknown';
		this.block = null;
		this.pending = null;
		this.blockClaim = null;
		this.refreshPlan();
		// Said every time, cheaply: the view's status line reads `connected`.
		this.emit({ changedTurnIds: [], reset: false });
	}

	/**
	 * The session the runtime reports for a pane. Compared with the one being
	 * shown, and nothing else happens when they match, which is most of the
	 * time: herdr emits a pane update about ten times a second.
	 */
	private onSession(paneId: string, session: string, path: string | undefined): void {
		if (paneId !== this.paneId) return;
		if (session === this.session && (path ?? '') === this.reportedPath) return;
		this.follow();
	}

	/**
	 * The pane joined or left the runtime's scope. Left, this model has nothing
	 * to follow: `follow` finds no pane, closes the tail, empties the state and
	 * falls back to `unknown`, which is also what disables the prompt box (#94,
	 * #97). Not a special path — a pane out of scope and a pane with no agent
	 * look the same from here, and both are "nothing of this vault's to show".
	 * Joined, `follow` finds it and starts on its session.
	 */
	private onPaneMembership(paneId: string): void {
		if (paneId !== this.paneId) return;
		this.follow();
	}

	private onStatusChanged(paneId: string, status: AgentStatus, kind?: BlockKind): void {
		if (paneId !== this.paneId) return;
		const block = status === 'blocked' ? (kind ?? null) : null;
		const snapshot = this.watcher?.snapshot(paneId);
		const request = status === 'blocked' ? (snapshot?.request ?? null) : null;
		const stopped = snapshot?.stopped === true;
		this.infoOverlay = snapshot?.sessionInfo;
		this.protocolOnly = snapshot?.answeredByProtocol === true;
		if (status === this.status && block === this.block && request === this.pending && stopped === this.stopped) {
			return;
		}
		this.status = status;
		this.block = block;
		this.pending = request;
		// The block is over, so the next one is a block of its own to answer.
		if (status !== 'blocked') this.blockClaim = null;
		this.refreshPlan();
		if (this.setStopped(stopped)) return;
		// No turn changed; the view redraws what it shows between blocks.
		this.emit({ changedTurnIds: [], reset: false });
	}

	/**
	 * Re-reads the pane's identity and follows whatever transcript it names now.
	 * A path that has not changed, on a tail from the same source, is left
	 * alone, tail and state and all; a new one starts from empty, because the
	 * session before it is simply gone.
	 */
	private follow(): void {
		const watcher = this.watcher;
		if (!watcher) return;
		const pane = watcher.snapshot(this.paneId);
		const status = pane?.agentStatus ?? 'unknown';
		const block = status === 'blocked' ? (pane?.blockKind ?? null) : null;
		const request = status === 'blocked' ? (pane?.request ?? null) : null;
		const statusMoved = status !== this.status || block !== this.block || request !== this.pending;
		this.pending = request;
		this.protocolOnly = pane?.answeredByProtocol === true;
		this.session = pane?.agentSession ?? '';
		this.reportedPath = pane?.transcriptPath ?? '';
		this.infoOverlay = pane?.sessionInfo;
		this.status = status;
		this.block = block;
		if (status !== 'blocked') this.blockClaim = null;
		// Before the file changes too: a plan wanted for this file is read now,
		// and one that no longer is goes with the status that ended it.
		this.refreshPlan();
		// The pane's agent picks the format its session is read with; a runtime
		// that does not say runs the catalog's default agent, as it always did.
		// An agent with no format has nothing here to read (ADR-0010).
		const format = pane ? this.formatOf(pane.agent || DEFAULT_AGENT_KIND) : this.currentFormat;
		const path =
			pane?.agentSession && format
				? pane.transcriptPath ||
					format.transcriptPath({ cwd: pane.cwd, agentSession: pane.agentSession, home: this.options.home })
				: null;
		const source = this.source;
		// `streamSource` is set exactly while a tail is open, so this is "no
		// session then and now", or "the same file on a tail from the same
		// source" — including no tail at all while there is no source to read.
		if (
			path === this.currentPath &&
			format === this.currentFormat &&
			(path === null || this.streamSource === source)
		) {
			// The same session, so nothing to reload. A status read here rather
			// than off a transition, as after a rebind, is still news to the view.
			if (this.setStopped(pane?.stopped === true)) return;
			if (statusMoved) this.emit({ changedTurnIds: [], reset: false });
			return;
		}
		// The session shown is over for this pane: its agent went away or moved
		// to another file. If Claude comes back to it, what ran here is lost (#135).
		// Only the pane itself says so. A pane the scope does not hold — a
		// reconnect's scope before it has primed, or a pane that left and will
		// rejoin — says nothing about its agent, and its work is not lost.
		if (pane && this.currentPath && path !== this.currentPath && this.linesRead > 0) {
			this.options.ended?.set(this.currentPath, this.linesRead);
		}
		this.closeStream();
		this.currentPath = path;
		if (format !== this.currentFormat) {
			this.currentFormat = format;
			this.planReader = format?.plan?.() ?? null;
		}
		this.restart();
		this.stopped = pane?.stopped === true;
		if (path) {
			this.lostBefore = this.options.ended?.get(path) ?? 0;
			this.options.ended?.delete(path);
		}
		// Said now, not when the new file's first lines land: a tail delivers
		// those asynchronously, and the session that is gone must not still be on
		// screen in between.
		this.emit({ changedTurnIds: [], reset: true });
		if (!path || !source) return;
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
		this.streamSource = source;
		if (!this.live) this.stream.pause?.();
	}

	/** The tail says it cannot read the file, or can again: news to the view. */
	private onProblem(problem: string | null): void {
		if (problem === this.problem) return;
		this.problem = problem;
		this.emit({ changedTurnIds: [], reset: false });
	}

	/** Empties everything read so far, for another file or the same one replaced. */
	private restart(): void {
		// Another file, or the same one replaced, is read from one page again.
		this.cancelEarlier(false);
		this.pages = 1;
		this.transcript = this.emptyState();
		this.tailLine = '';
		this.preview = null;
		// Nothing of the new file has been read, whatever was read of the old one.
		this.delivered = false;
		// Another file is another block, whatever the status still says.
		this.blockClaim = null;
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
			this.emit({ changedTurnIds: [], reset: true });
		} else this.emitTurns(changedTurnIds, removedTurnIds);
		this.readReports(changedTurnIds);
		this.syncSubagents();
	}

	/**
	 * Says which turns moved, after previewing the unended line again over
	 * what the transcript says now (#138): the turns the old preview showed
	 * are drawn again from the transcript, or from the new preview, and a turn
	 * only the old preview held is removed. A preview is never what the model
	 * decides on, so nothing here reads reports or follows subagents.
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
		if (removed.length) this.emit({ changedTurnIds: changed, removedTurnIds: removed, reset: false });
		else this.emit({ changedTurnIds: changed, reset: false });
	}

	/**
	 * Folds the unended line over a fork of the transcript as it stands now,
	 * and returns the ids of the turns the old preview and the new one touched:
	 * what the view must draw again to stay true to both.
	 */
	private repreview(): string[] {
		const before = this.preview?.changedTurnIds ?? [];
		const parser = this.currentFormat?.parser;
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
		const parser = this.currentFormat?.parser;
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
		const state = this.currentFormat?.parser.empty() ?? emptyConversation();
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
	 * tail, and its state the session's. What the model wrote onto the calls
	 * it held, reports read and subagents followed, is carried over; the
	 * turns it did not hold have their reports read now.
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
		this.emit({ changedTurnIds: [], reset: true, earlier: true });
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
		this.emit({ changedTurnIds: [], reset: false });
	}

	/**
	 * Takes the runtime's word on whether the agent stopped (#135). A stop
	 * marks lost what it left running, and says so as a change; true when it
	 * emitted one.
	 */
	private setStopped(stopped: boolean): boolean {
		if (stopped === this.stopped) return false;
		this.stopped = stopped;
		if (!stopped) return false;
		const { state, changedTurnIds } = markLost(this.transcript);
		this.transcript = state;
		this.emitTurns(changedTurnIds);
		return true;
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
		const reports = this.currentFormat?.reports;
		const transcript = this.currentPath;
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

	private subagentTimers(): SubagentTimers {
		return (
			this.options.subagentTimers ?? {
				set: (callback, ms) => setTimer(callback, ms),
				clear: (handle) => clearTimer(handle as ReturnType<typeof setTimer>),
			}
		);
	}

	private clearSubagentGrace(): void {
		if (this.subagentGrace !== null) this.subagentTimers().clear(this.subagentGrace);
		this.subagentGrace = null;
	}

	/** Starts or stops following the subagents a view shows (#147). */
	private setShowingSubagents(showing: boolean): void {
		if (showing) this.clearSubagentGrace();
		if (showing === this.showingSubagents) return;
		this.showingSubagents = showing;
		this.syncSubagents();
	}

	/**
	 * The follower of the file being shown, made on first need: a format that
	 * names subagents, a file and the source its tail reads.
	 */
	private subagentFollower(): SubagentFollower | null {
		if (this.follower) return this.follower;
		const format = this.currentFormat;
		const source = this.streamSource;
		if (!format?.reports?.subagents || !this.currentPath || !source) return null;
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
		const reports = this.currentFormat?.reports;
		const path = this.currentPath;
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

	/** Reads one report and feeds it back, unless the session moved on meanwhile. */
	private async readReport(call: ToolEntry, paths: readonly string[]): Promise<void> {
		const toolUseId = call.id;
		const generation = this.generation;
		const report = await this.subagentReport(paths);
		// The session rotated while the file was being read: that transcript is
		// gone and so is the turn this belonged to (ADR-0003).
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
		const source = this.streamSource ?? this.source;
		const reports = this.currentFormat?.reports;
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
		if (!plan?.planMode || !this.currentPath || !(this.streamSource ?? this.source)) return '';
		const path = plan.file(this.currentPath);
		return path ? `${this.generation}\n${path}` : '';
	}

	/**
	 * Starts reading the plan file when the block wants one it has not asked
	 * for, and drops the plan it held when it no longer wants that one. Says
	 * nothing itself: a plan that went goes with a change the caller emits, and
	 * one that was read is emitted when it lands.
	 */
	private refreshPlan(): void {
		const key = this.wantedPlan();
		if (key === this.planKey) return;
		this.planKey = key;
		this.planText = null;
		if (key) void this.readPlan(key);
	}

	private async readPlan(key: string): Promise<void> {
		const source = this.streamSource ?? this.source;
		const path = key.slice(key.indexOf('\n') + 1);
		const text = source ? await source.read(path).catch(() => null) : null;
		// The block ended, the slug changed or the file did, meanwhile.
		if (key !== this.planKey) return;
		const plan = text?.trim() ? text : null;
		if (plan === this.planText) return;
		this.planText = plan;
		this.emit({ changedTurnIds: [], reset: false });
	}

	/** The format for `agent`, from the registry unless the options gave another. */
	private formatOf(agent: string): AgentFormat | null {
		return (this.options.formats ?? agentFormat)(agent);
	}

	private emit(change: SessionChange): void {
		for (const listener of [...this.listeners]) listener(change);
	}
}

/** One subscriber's hold on a model. Releasing twice is the same as once. */
export type SessionHandle = SessionHandleOf<SessionModel>;

export interface SessionModelRegistryOptions {
	/**
	 * The watcher of the runtime `endpointId` names, or null while that runtime
	 * is not the connected one. Never the published runtime's on behalf of
	 * another: that is how one pane id on two runtimes would alias.
	 */
	watcher(endpointId: string): SessionWatcher | null;
	/** Where that runtime's transcripts are read, or null while they cannot be. */
	source(endpointId: string): TranscriptSource | null;
	home?: string;
	/** The formats agents are read with; the registry in `../agents/format.ts` when not given. */
	formats?: (agent: string) => AgentFormat | null;
	/** See {@link SessionModelOptions.subagentGraceMs}. */
	subagentGraceMs?: number;
	/** See {@link SessionModelOptions.subagentTimers}. */
	subagentTimers?: SubagentTimers;
	/** See {@link SessionModelOptions.page}. */
	page?: TurnPage;
	/**
	 * How long a model nobody holds is kept, tail and all, before it is
	 * disposed: a tab switched to the terminal and back, or closed and opened
	 * again, finds it as it was instead of reading the transcript again.
	 * {@link DEFAULT_RELEASE_GRACE_MS} when left out; 0 disposes at once.
	 */
	releaseGraceMs?: number;
	/** The timers the grace waits on; the host's when left out. */
	timers?: SubagentTimers;
}

/**
 * How long a released model is kept (as the terminal keeps its session for
 * a tab switched away, `../mobile/terminalSurface.ts`): long enough for a
 * switch between the native view and the terminal, a look at another tab or
 * a note and back.
 */
export const DEFAULT_RELEASE_GRACE_MS = 30_000;

/** The registry key of a pane on a runtime; a newline is in neither id. */
function modelKey(endpointId: string, paneId: string): string {
	return `${endpointId}\n${paneId}`;
}

/**
 * The plugin's session models, one per runtime and pane while anything is
 * watching it.
 *
 * Reference counted rather than cached: a model that nobody watches is a file
 * being tailed and a subscription nobody reads, and this is also what makes
 * "two tabs on one pane" a single tail (ADR-0003). A hidden tab keeps its hold,
 * so it catches up the moment it is revealed; a holder may say it looks away
 * ({@link SessionHandleOf.pause}), and once every holder has, the tail stops
 * polling. The last release keeps the model for a grace
 * ({@link DEFAULT_RELEASE_GRACE_MS}) before disposing it, so a switch to the
 * terminal and back, or a tab closed and opened again, reads nothing again.
 */
export class SessionModelRegistry implements SessionModels {
	private readonly models = new Map<string, RegistryEntry>();
	/** What every model stopped following, and how far it had read (#135). */
	private readonly ended = new Map<string, number>();

	constructor(private readonly options: SessionModelRegistryOptions) {}

	/** Whether a model for `paneId` on `endpointId` is currently held. */
	has(endpointId: string, paneId: string): boolean {
		return this.models.has(modelKey(endpointId, paneId));
	}

	/**
	 * The model for a pane on a runtime, built and started on the first hold.
	 * The caller must release exactly once; a released handle can be released
	 * again harmlessly.
	 */
	acquire(endpointId: string, paneId: string): SessionHandle {
		const key = modelKey(endpointId, paneId);
		let entry = this.models.get(key);
		if (entry?.grace !== undefined && entry.grace !== null) {
			// Held again within the grace: as it was, nothing read again.
			this.timers().clear(entry.grace);
			entry.grace = null;
		}
		if (!entry) {
			entry = {
				model: new SessionModel({
					endpointId,
					paneId,
					watcher: () => this.options.watcher(endpointId),
					source: () => this.options.source(endpointId),
					home: this.options.home,
					ended: this.ended,
					...(this.options.formats ? { formats: this.options.formats } : {}),
					subagentGraceMs: this.options.subagentGraceMs,
					subagentTimers: this.options.subagentTimers,
					...(this.options.page ? { page: this.options.page } : {}),
				}),
				holders: 0,
				paused: 0,
				grace: null,
			};
			this.models.set(key, entry);
			// The first hold pays for the tail; the second one just subscribes.
			entry.model.start();
		}
		entry.holders++;
		const held = entry;
		let live = true;
		let paused = false;
		const sync = (): void => held.model.setLive(held.holders === 0 || held.paused < held.holders);
		sync();
		return {
			model: held.model,
			release: () => {
				if (!live) return;
				live = false;
				if (paused) held.paused--;
				held.holders--;
				if (held.holders > 0) {
					sync();
					return;
				}
				this.releaseLast(key, held);
			},
			pause: () => {
				if (!live || paused) return;
				paused = true;
				held.paused++;
				sync();
			},
			resume: () => {
				if (!live || !paused) return;
				paused = false;
				held.paused--;
				sync();
			},
			look: () => {
				if (live && !paused) held.model.look();
			},
		};
	}

	/**
	 * The last holder let go: the model is kept, live, for the grace, and
	 * disposed after it unless someone holds it again meanwhile.
	 */
	private releaseLast(key: string, entry: RegistryEntry): void {
		const grace = this.options.releaseGraceMs ?? DEFAULT_RELEASE_GRACE_MS;
		if (grace <= 0) {
			this.drop(key, entry);
			return;
		}
		// Nobody pauses it now: a model in its grace is one about to be looked at.
		entry.model.setLive(true);
		entry.grace = this.timers().set(() => {
			entry.grace = null;
			if (entry.holders === 0) this.drop(key, entry);
		}, grace);
	}

	private drop(key: string, entry: RegistryEntry): void {
		if (this.models.get(key) === entry) this.models.delete(key);
		entry.model.dispose();
	}

	private timers(): SubagentTimers {
		return (
			this.options.timers ?? {
				set: (callback, ms) => setTimer(callback, ms),
				clear: (handle) => clearTimer(handle as ReturnType<typeof setTimer>),
			}
		);
	}

	/**
	 * Every model takes its own runtime's watcher as it is now
	 * (`onScopeReplaced`): a fresh one for the runtime that just connected,
	 * none for every other.
	 */
	rebind(): void {
		for (const entry of this.models.values()) entry.model.rebind();
	}

	/** Drops every model and closes every tail. `onunload` only. */
	dispose(): void {
		for (const entry of this.models.values()) {
			if (entry.grace !== null) this.timers().clear(entry.grace);
			entry.grace = null;
			entry.model.dispose();
		}
		this.models.clear();
	}
}

/** A model the registry keeps, and who holds it. */
interface RegistryEntry {
	model: SessionModel;
	holders: number;
	/** Holders that said they look away ({@link SessionHandleOf.pause}). */
	paused: number;
	/** The wait before a model nobody holds is disposed, or null while it is held. */
	grace: unknown;
}
