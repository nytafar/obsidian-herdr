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
	emptyConversation,
	mergeSessionInfo,
	type ConversationState,
	type TurnPage,
	type ImageBytes,
	type ImageEntry,
	type SessionInfo,
} from './conversation';
import type { Conversation, ConversationChange, ConversationSource } from './conversationSource';
import type { TranscriptSource } from './transcriptSource';
import { TranscriptConversation, transcriptPathOf, type TranscriptPane } from './transcriptConversation';
import type { BlockKind, PaneSnapshot, SessionWatcher, Unsubscribe } from './sessionWatcher';
import type { PendingRequest } from './pendingRequest';
import type { SubagentTimers, SubagentTranscript } from './subagents';
import type { BackgroundJob, CommandOutput } from './backgroundJobs';
import { agentFormat, type AgentFormat, type AgentVocabulary } from '../agents/format';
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
	 * The vocabulary the session is shown with: the pane's agent's format
	 * (ADR-0010), or the thread's vocabulary while a managed agent's thread
	 * is followed (spec 0.12.0, §6.1). Null while the pane has none the model
	 * can read; optional so a fake need not say it, and a view without one
	 * words what it shows for any agent.
	 */
	readonly format?: AgentVocabulary | null;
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
	 * The thread source says the agent waits on the user without a request
	 * it knows (spec 0.12.0, §9.3, §11.3): `approval` or `input`; null, or
	 * absent, otherwise.
	 */
	readonly sourceWaiting?: 'approval' | 'input' | null;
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
	 * The subagents and background commands at work now, where the runtime
	 * names them. Optional: a model without them shows no list.
	 */
	readonly jobs?: readonly BackgroundJob[];
	/** What the background command started by a call has printed, followed while it is held; null when it cannot be read. */
	commandOutput?(callId: string): CommandOutput | null;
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
	 * How much of a session one page holds (#152): `DEFAULT_PAGE` when
	 * left out. A model holds one page, and one more per {@link
	 * SessionModel.loadEarlier}.
	 */
	page?: TurnPage;
	/**
	 * The source for managed threads on this runtime (spec 0.12.0, §6.1), or
	 * null where there is none, re-read on every follow. A pane whose snapshot
	 * names a thread (`PaneSnapshot.thread`) is read from it; every other pane
	 * from its transcript, as before.
	 */
	threads?: () => ConversationSource | null;
}

/** How long subagents stay followed once no view shows them. */
const SUBAGENT_GRACE_MS = 10_000;

/** One pane's session, reduced, kept current. */
export class SessionModel implements SessionModelView {
	readonly endpointId: string;
	readonly paneId: string;
	private readonly options: SessionModelOptions;
	/**
	 * The format of the session being shown: the pane's agent's (ADR-0010).
	 * Undefined until a pane has been read; null for a pane whose agent has
	 * no format (ADR-0010).
	 */
	private currentFormat: AgentFormat | null | undefined = undefined;
	/** The vocabulary of the thread followed, while one is (spec 0.12.0, §6.1). */
	private threadVocabulary: AgentVocabulary | null = null;
	/**
	 * What the runtime itself said of the session when the model last read the
	 * pane (a follow or a status transition), put over the format's reading.
	 */
	private infoOverlay: SessionInfo | undefined = undefined;
	/**
	 * The session's content: its transcript, read from the file, from the
	 * first follow on, and a new one for every file the pane moves to. Null
	 * until a pane has been read, when the state is {@link initial}.
	 */
	private conversation: TranscriptConversation | null = null;
	/**
	 * A managed agent's thread, read from the runtime's thread source (spec
	 * 0.12.0, §6.1), while the pane names one; null otherwise. At most one of
	 * this and {@link conversation} is open.
	 */
	private thread: Conversation | null = null;
	/** The open thread's target key: what "the same conversation" compares (§6.1). */
	private threadKey: string | null = null;
	/** The thread source the open thread came from. */
	private threadSource: ConversationSource | null = null;
	/** The state before any pane has been read. */
	private readonly initial: ConversationState = emptyConversation();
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
	/**
	 * The dangling `tool_use` this pane's block has been claimed for, or null
	 * while it is unclaimed. Per pane rather than per view, which is the whole
	 * point of it living here; see {@link SessionModelView.claimBlock}.
	 */
	private blockClaim: string | null = null;
	/** Unsubscribes from the watcher currently bound; replaced by `rebind`. */
	private bound: Unsubscribe[] = [];
	/** Whether the runtime says the agent stopped while its session stays (#135). */
	private stopped = false;
	/** Views that show the session now (#147). */
	private viewers = 0;
	/** Whether subagents are followed: a view shows them, or did a moment ago. */
	private showingSubagents = false;
	/** The wait before subagents stop being followed, once no view shows them. */
	private subagentGrace: unknown = null;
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
	 * The reduced session as the view should show it, the line still being
	 * written previewed over it (#138). Folded in place, so read it when a
	 * change is emitted rather than keeping it.
	 */
	get state(): ConversationState {
		return this.thread?.state ?? this.conversation?.state ?? this.initial;
	}

	/**
	 * The vocabulary the session is shown with: the thread's while a managed
	 * agent's thread is followed (spec 0.12.0, §6.1), else the format its
	 * transcript is read with. Undefined while no pane has been read (the
	 * agent is not known yet), null for an agent with no format.
	 */
	get format(): AgentVocabulary | null | undefined {
		return this.thread ? this.threadVocabulary : this.currentFormat;
	}

	/** What the records read so far say of the session, the runtime's own word put over it per field. */
	get sessionInfo(): SessionInfo {
		const read = this.thread ? this.thread.facts().sessionInfo : (this.conversation?.sessionInfo ?? {});
		return mergeSessionInfo(read, this.infoOverlay);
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
		if (this.thread) return this.thread.facts().loaded;
		return this.conversation?.loaded ?? false;
	}

	get readProblem(): string | null {
		if (this.thread) return this.thread.facts().problem;
		return this.conversation?.problem ?? null;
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

	/** The runtime's request, else the first the thread source holds (spec 0.12.0, §6.1). */
	get request(): PendingRequest | null {
		return this.pending ?? this.thread?.facts().requests[0] ?? null;
	}

	/**
	 * The requests the thread source holds, and whether it says the agent
	 * waits on the user without one it knows (spec 0.12.0, §9.3); empty and
	 * null for a transcript.
	 */
	get sourceRequests(): readonly PendingRequest[] {
		return this.thread?.facts().requests ?? [];
	}

	get sourceWaiting(): 'approval' | 'input' | null {
		return this.thread?.facts().waiting ?? null;
	}

	get answeredByProtocol(): boolean {
		return this.protocolOnly;
	}

	get plan(): string | null {
		return this.conversation?.plan ?? null;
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

	/** The bytes of an image a prompt carried (#144); see `TranscriptConversation.readImage`. */
	readImage(image: ImageEntry): Promise<ImageBytes | null> {
		return this.conversation ? this.conversation.readImage(image) : Promise.resolve(null);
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
		return this.conversation?.subagentTranscript(callId) ?? null;
	}

	get loadingEarlier(): boolean {
		if (this.thread) return this.thread.facts().earlier === 'loading';
		return this.conversation?.loadingEarlier ?? false;
	}

	/** Holds one more page of the session (#152); see `TranscriptConversation.loadEarlier`. */
	loadEarlier(): void {
		if (this.thread) this.thread.loadEarlier();
		else this.conversation?.loadEarlier();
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
		if (this.thread) {
			// The thread source retries on its own; this cuts its wait short.
			this.thread.retry();
			return;
		}
		const hadProblem = this.readProblem !== null;
		this.conversation?.closeStream();
		this.rebind();
		// A source that is gone reopens nothing and says nothing; the problem
		// line it cleared is still news to the view.
		if (hadProblem && !this.conversation?.streaming) this.emit({ changedTurnIds: [], reset: false });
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
		this.conversation?.setLive(live);
		this.thread?.setLive(live);
	}

	/** Somebody looks again: the tail reads once now, unless it is paused (resuming reads anyway). */
	look(): void {
		if (this.live) this.conversation?.look();
	}

	/** Closes the tail and drops every subscriber, here and in the runtime. */
	dispose(): void {
		this.unbind();
		this.closeThread();
		this.conversation?.close();
		this.clearSubagentGrace();
		this.listeners.clear();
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

	/**
	 * The runtime is not connected: another one is active, or none is. Nothing
	 * is known about the pane now, so the status is `unknown` and no block is
	 * held; what was read stays on screen, because it is still what the session
	 * said. A tail whose source went with the connection is closed, and one
	 * that is still readable (a local file) keeps following it.
	 */
	private disconnected(): void {
		const conversation = this.conversation;
		if (conversation?.streaming && conversation.streamSource !== this.source) conversation.closeStream();
		// A thread read through a connection that is gone has nothing to read through.
		if (this.thread && this.threadSource !== (this.options.threads?.() ?? null)) this.closeThread();
		this.status = 'unknown';
		this.block = null;
		this.pending = null;
		this.blockClaim = null;
		conversation?.paneChanged(this.paneFacts());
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
		this.conversation?.paneChanged(this.paneFacts());
		if (this.setStopped(stopped)) return;
		// No turn changed; the view redraws what it shows between blocks.
		this.emit({ changedTurnIds: [], reset: false });
	}

	/** What of the pane's status the session's content reads (#148). */
	private paneFacts(): TranscriptPane {
		return { status: this.status, block: this.block, request: this.pending };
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
		// A managed agent's pane reads its thread, by key (spec 0.12.0, §6.1).
		const threads = pane?.thread ? (this.options.threads?.() ?? null) : null;
		if (pane?.thread && threads) {
			this.followThread(pane.thread, threads, statusMoved);
			return;
		}
		if (this.thread) {
			// The pane names no thread any more: what follows reads it as any pane.
			this.closeThread();
			this.currentFormat = undefined;
			this.emit({ changedTurnIds: [], reset: true });
		}
		// Before the file changes too: a plan wanted for this file is read now,
		// and one that no longer is goes with the status that ended it.
		this.conversation?.paneChanged(this.paneFacts());
		// The pane's agent picks the format its session is read with; a runtime
		// that does not say runs the catalog's default agent, as it always did.
		// An agent with no format has nothing here to read (ADR-0010).
		const format = pane ? this.formatOf(pane.agent || DEFAULT_AGENT_KIND) : this.currentFormat;
		const path = transcriptPathOf(pane, format, this.options.home);
		const source = this.source;
		const streamSource = this.conversation?.streamSource ?? null;
		// `streamSource` is set exactly while a tail is open, so this is "no
		// session then and now", or "the same file on a tail from the same
		// source" — including no tail at all while there is no source to read.
		// This is the target's key (`t:<path>`, `./conversationSource.ts`)
		// compared, with the format and the source beside it.
		if (
			path === this.currentPath &&
			format === this.currentFormat &&
			(path === null || streamSource === source)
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
		if (pane && this.currentPath && path !== this.currentPath) this.conversation?.markEnded();
		this.conversation?.close();
		this.currentPath = path;
		this.currentFormat = format;
		// Another file is another block, whatever the status still says.
		this.blockClaim = null;
		this.stopped = pane?.stopped === true;
		const conversation = new TranscriptConversation(
			{
				format: format ?? null,
				path,
				source,
				current: () => this.source,
				...(this.options.ended ? { ended: this.options.ended } : {}),
				...(this.options.page ? { page: this.options.page } : {}),
				...(this.options.subagentTimers ? { subagentTimers: this.options.subagentTimers } : {}),
				live: this.live,
				showingSubagents: this.showingSubagents,
				stopped: this.stopped,
				pane: this.paneFacts(),
			},
			(change) => this.onConversation(conversation, change),
		);
		this.conversation = conversation;
		// Says the state is new at once, not when the file's first lines land,
		// then opens the tail.
		conversation.start();
	}

	/**
	 * Follows the pane's thread: the same key from the same source is left
	 * alone; another one closes what was read and opens the thread (spec
	 * 0.12.0, §6.1). A pane's transcript, if it had one, goes with it.
	 */
	private followThread(
		target: NonNullable<PaneSnapshot['thread']>,
		source: ConversationSource,
		statusMoved: boolean,
	): void {
		if (this.thread && this.threadKey === target.key && this.threadSource === source) {
			if (statusMoved) this.emit({ changedTurnIds: [], reset: false });
			return;
		}
		this.closeThread();
		this.conversation?.close();
		this.conversation = null;
		this.currentPath = null;
		this.currentFormat = null;
		this.blockClaim = null;
		this.stopped = false;
		this.threadKey = target.key;
		this.threadSource = source;
		this.threadVocabulary = target.vocabulary;
		let opened: Conversation | null = null;
		const conversation = source.open(
			{ via: 'thread', key: target.key, vocabulary: target.vocabulary, session: target.session },
			(change) => {
				// A source may speak while it opens: `opened` is still null then, and that is this thread.
				if (opened === null || opened === this.thread) this.onConversationChange(change);
			},
		);
		opened = conversation;
		this.thread = conversation;
		conversation.setLive(this.live);
		// Says the state is new at once, as a transcript's start does.
		this.emit({ changedTurnIds: [], reset: true });
	}

	private closeThread(): void {
		const thread = this.thread;
		this.thread = null;
		this.threadKey = null;
		this.threadSource = null;
		this.threadVocabulary = null;
		thread?.close();
	}

	/** What the session's content says, told to the views as a {@link SessionChange}. */
	private onConversation(conversation: TranscriptConversation, change: ConversationChange): void {
		if (conversation !== this.conversation) return;
		this.onConversationChange(change);
	}

	private onConversationChange(change: ConversationChange): void {
		switch (change.type) {
			case 'replaced':
				if (change.earlier) {
					this.emit({ changedTurnIds: [], reset: true, earlier: true });
					return;
				}
				// The same file replaced is another block, whatever the status still says.
				this.blockClaim = null;
				this.emit({ changedTurnIds: [], reset: true });
				return;
			case 'turns':
				if (change.removed.length) {
					this.emit({ changedTurnIds: [...change.changed], removedTurnIds: [...change.removed], reset: false });
				} else this.emit({ changedTurnIds: [...change.changed], reset: false });
				return;
			case 'facts':
				this.emit({ changedTurnIds: [], reset: false });
				return;
		}
	}

	/**
	 * Takes the runtime's word on whether the agent stopped (#135). A stop
	 * marks lost what it left running, and says so as a change; true when it
	 * emitted one.
	 */
	private setStopped(stopped: boolean): boolean {
		if (stopped === this.stopped) return false;
		this.stopped = stopped;
		const conversation = this.conversation;
		if (conversation) conversation.setStopped(stopped);
		// Nothing read yet: nothing to mark, but the stop is still a change.
		else if (stopped) this.emit({ changedTurnIds: [], reset: false });
		return stopped;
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
		this.conversation?.showSubagents(showing);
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
	/** The thread source of the runtime `endpointId` names, or null (spec 0.12.0, §6.1). */
	threads?(endpointId: string): ConversationSource | null;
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
					...(this.options.threads ? { threads: () => this.options.threads?.(endpointId) ?? null } : {}),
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
