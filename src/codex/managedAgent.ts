/**
 * One managed Codex agent as one Gjetr client holds it (spec 0.12.0, §6.4,
 * §7, §8, §21.1): the binding, its conversation, its control and its
 * intents, kept per **binding**, not per pane. A session model that opens the
 * agent at a new address (the TUI started, or the row went from the TUI to
 * the server and back) gets the same conversation, the same cards and the
 * same ledger.
 *
 * - **Before the first message** the start is uncommitted (§21.1): the
 *   conversation is empty, and the first prompt sends the thread's start and
 *   its first turn on one link. The session bar shows what the first turn
 *   will run with (the user's Codex config and `model/list`, read on a link
 *   of their own) and takes picks, which this client holds until the first
 *   message and sends with `thread/settings/update` between the thread's
 *   start and its first turn (pickers recordings). Once
 *   the turn has started (its answer, a `turn/started`, or a resume that
 *   finds it), the bootstrap commits (the thread label, the TUI) and the
 *   agent reads its thread like any other; a label the core did not take is
 *   said and written again. A thread the core did not record
 *   before the first turn (`gjetr.codex.first`), a refused turn, or a thread
 *   Codex says has no turn aborts the start: the App Server goes, the draft
 *   stays, and nothing is left behind. A turn whose fate nothing can tell is
 *   unconfirmed, and the agent is kept: Codex is asked again on a timer and
 *   on Try again, and another window's commit of it ends the phase too.
 * - **The thread** is read by a {@link ThreadConversation} over one
 *   {@link CodexLink} per epoch, opened while a session model holds the agent
 *   and let go {@link LINGER_MS} after the last one did (§8.3).
 * - **Control** is {@link CodexControl}, with the capabilities read off the
 *   server's version. Nobody owns the input (ADR-0023): this client sends
 *   whenever it is connected, as the TUI and any other window do, and what
 *   it does not know of its own sends stays in its own ledger.
 *
 * No hc and no Obsidian here: the host opens channels and runs the
 * bootstrap's steps (`../hc/managedAgents.ts`). No Node either: a
 * channel is the host's to open.
 */

import { gjetrMessageId, IntentLedger, type IntentReceipt, type IntentSkill } from '../agentSession/intent';
import { CODEX_VOCABULARY } from '../agents/codex/vocabulary';
import type { AgentStatus } from '../herdr/types.gen';
import { clearTimer, setTimer, type HostTimer } from '../hostTimers';
import type { SessionInfo } from '../native/conversation';
import type { Conversation, ConversationChange, ConversationFacts } from '../native/conversationSource';
import type { WaitingAnswer } from '../native/pendingRequest';
import { CATALOG_TTL_MS, type CatalogEntry } from '../native/commandCatalog';
import { CODEX_BUILTIN_COMMANDS, codexCatalog, codexSlash, type CodexSlash } from './slashCommands';
import { CodexControl, rejectText, UNCONFIRMED_PROMPT } from './control';
import { managedRequestCard } from './requestCard';
import { CodexLink, type LinkDelivery } from './link';
import { compareVersions, MIN_CODEX_VERSION, NOT_CONFIRMED, type ManagedBinding } from './managed';
import { RpcCallError } from './rpc';
import { isOverloaded } from './retry';
import { emptyThread, type ThreadState } from './threadReducer';
import { ThreadConversation, threadKey, type ThreadConnect, type ThreadEvidence } from './threadConversation';
import { sessionInfoOf } from './threadConversation';
import {
	WireError,
	type ReviewTarget,
	type ThreadSettingsChange,
	type WireModel,
	type WireSkill,
	type WireStartConfig,
	type WireThreadSettings,
	type WireTurn,
} from './wire';
import { CODEX_METHOD } from './wireContract';
import type { MessageChannel } from './wsClient';

/** How long the link is kept after the last view let go of the agent (§8.3). */
export const LINGER_MS = 30_000;

/** How long the first turn's `turn/started` is waited for after `turn/start` answered (§21.1). */
export const FIRST_TURN_WAIT_MS = 5_000;

/** Why `/compact` and `/review` wait before the first message: there is no thread to run them on yet. */
export const SETTINGS_AFTER_FIRST = 'After the first message.';

/** Why the session bar's pickers wait while the first message is on its way: the picks it carries are already sent. */
export const FIRST_STILL_SENDING = 'The first message is still being sent.';

/** Said, with Codex's words, for a first message whose picked settings Codex refused: no turn went, and the draft stays. */
export const SETTINGS_REFUSED = 'Codex refused the settings';

/** How many times the settings before the first message are read before the next view that opens the agent tries again. */
const START_READ_TRIES = 5;

/** The sandbox a permissions profile makes, as the thread's settings name it (parity recordings). */
const PROFILE_SANDBOX: Readonly<Record<string, string>> = {
	':read-only': 'readOnly',
	':workspace': 'workspaceWrite',
	':danger-full-access': 'dangerFullAccess',
};

/** The sandbox a config's `sandbox_mode` makes, as the thread's settings name it (pickers recordings). */
const CONFIG_SANDBOX: Readonly<Record<string, string>> = {
	'read-only': 'readOnly',
	'workspace-write': 'workspaceWrite',
	'danger-full-access': 'dangerFullAccess',
};

/** The view while the App Server is down (§8.3): nothing restarts it but the user. */
export const SERVER_STOPPED_TEXT = "Codex's App Server has stopped. Restart it, or terminate the agent.";

/** The view once Codex refused to reopen the thread (§8.3, B24); never a new thread. */
export const RESUME_FAILED_PREFIX = 'Codex could not reopen this thread';

/** The view once the TUI moved to another thread (§8.3, B25). */
export const THREAD_SWITCHED = 'The terminal moved to another thread. This view shows the thread the agent was started with.';

/** How many times a lost first answer's resume probe is tried before its outcome is unknown (§21.1). */
export const FIRST_PROBE_TRIES = 3;
const FIRST_PROBE_DELAY_MS = 1_000;
/** How long an unknown first turn rests before the next read of the core probes it again (§21.1). */
const FIRST_PROBE_REST_MS = 15_000;

/** How many of the newest turns "Try again" reads for an unconfirmed prompt. */
const CHECK_TURNS = 5;

/** Said once herdr-core did not record the new thread beside the first turn (§21.1): the turn was not sent. */
export const FIRST_NOT_RECORDED =
	'Gjetr could not record the new thread in herdr-core, so the first message was not sent. Nothing was started.';

/** Said for a first message whose fate no probe could tell: the agent is kept, and the box keeps the text. */
export const FIRST_UNCONFIRMED = 'Not confirmed as sent. Check the conversation before sending again.';

/** Said while the first turn ran but its thread is not recorded in herdr-core yet (§21.1). */
export const NOT_RECORDED =
	'Your first message was sent, but this agent is not recorded in herdr-core yet: other windows do not see it, and it is lost if Obsidian closes. Gjetr tries again when herdr-core answers';

/** The bootstrap's steps around the first message (§21.1), which the host runs over hc. */
export interface ManagedFirstTurn {
	/**
	 * The first turn has started on `threadId`: the commit point and the
	 * TUI. Resolves with why the commit failed, or null.
	 */
	committed(binding: ManagedBinding, threadId: string): Promise<string | null>;
	/** No confirmation for the new thread: the App Server goes (§21.1). */
	abort(binding: ManagedBinding): Promise<void>;
	/**
	 * The thread the first message goes to, written before its first
	 * `turn/start` (`gjetr.codex.first`): never the commit point, but what
	 * another client commits from once this one is gone. Rejects when the
	 * core did not take it: then the first turn is not sent.
	 */
	marked(binding: ManagedBinding, threadId: string): Promise<void>;
}

export interface ManagedAgentHost {
	/** This Gjetr client: one vault on one device. */
	clientId: string;
	/** Gjetr's version, for `clientInfo`. */
	clientVersion: string;
	/** A WebSocket to the binding's App Server on its socket now; rejects while it cannot. */
	channel(binding: ManagedBinding): Promise<MessageChannel>;
	/** The bootstrap's steps; present for a start this client made and has not committed. */
	firstTurn?: ManagedFirstTurn;
	/** The agent's folder, for the first message's `thread/start`. */
	cwd?: string;
	/** Something a row or a view shows moved: status or phase. */
	changed?(): void;
	lingerMs?: number;
	firstTurnWaitMs?: number;
	reconnectDelay?: (attempt: number) => number;
	checkingMs?: number;
	answerConfirmMs?: number;
	/** The clock the `/` list's age is read by. */
	now?: () => number;
	/** The binding's thread was named, by any client: the row keeps the name (finding `agent-names`). */
	threadNamed?(name: string): void;
}

/** What a `/` list read stands at for one folder. */
interface SkillsRead {
	/** The skills, once a read has given them; null until one has. */
	skills: WireSkill[] | null;
	/** When they were read, by the host's clock. */
	at: number;
	/** The read under way, one per folder. */
	pending: Promise<WireSkill[] | null> | null;
}

/** Said for `/rename` with no name after it. */
export const RENAME_NEEDS_NAME = 'Type the name after /rename.';

/** Said for a rename before the first message: Codex has no thread to name yet. */
export const RENAME_AFTER_FIRST = 'Codex has no thread to name before the first message.';

/** Said when `/compact` or `/review` is sent while a turn runs. */
export const COMMAND_WHILE_RUNNING = 'Wait for the turn to finish.';

/** Where the agent is (§8.3, §21.1). */
export type ManagedPhase =
	/** No thread yet: the first message starts it. */
	| 'uncommitted'
	/** The first message is on its way. */
	| 'starting'
	/** The first message went, and no probe could tell whether its turn started: nothing is published until Codex says (§21.1). */
	| 'unconfirmed'
	/** The start was given up: nothing was started. */
	| 'aborted'
	/** The thread is read and answered. */
	| 'thread';

/**
 * What Codex may be sent on a server of `version` (§10.2): steer and
 * interrupt were measured on every version managed mode starts (finding
 * `codex-app-server`, S2), so they follow the version floor; a server not
 * heard from yet offers neither. A method a newer server lacks is an
 * ordinary error for that intent.
 */
export function codexCapabilities(version: string | null): { steer: boolean; interrupt: boolean } {
	const known = version !== null && compareVersions(version, MIN_CODEX_VERSION) >= 0;
	return { steer: known, interrupt: known };
}

/** A fresh intent id. */
export function newIntentId(): string {
	return crypto.randomUUID();
}

function rejected(message: string, code: 'not-connected' | 'send-pending' | 'agent-refused' = 'agent-refused'): IntentReceipt {
	return { status: 'rejected', code, message };
}

export class ManagedAgent {
	readonly ledger = new IntentLedger();
	readonly binding: ManagedBinding;
	private readonly host: ManagedAgentHost;
	private phaseNow: ManagedPhase;
	private problemText: string | null = null;
	/** The empty conversation before the thread exists. */
	private readonly startState: ThreadState = emptyThread();
	private thread: ThreadConversation<CodexLink> | null = null;
	private control: CodexControl | null = null;
	private readonly handles = new Set<AgentConversation>();
	private lingerTimer: HostTimer | null = null;
	private disposed = false;
	/** The App Server's terminal has ended (§8.3): no link is dialled until a restart. */
	private stopped = false;
	/** Why Codex refused `thread/resume`, until the user tries again (B24). */
	private resumeRefused: string | null = null;
	/** The TUI moved to another thread (B25): the view is paused on the binding's own. */
	private switchedAway = false;
	/** The first turn started, and its thread label is still to be written (§21.1). */
	private commitOwed = false;
	private committing = false;
	/** The first message's thread and intent while no probe could tell whether its turn started (§21.1). */
	private firstUnknown: { threadId: string; intentId: string } | null = null;
	/** Unconfirmed prompts the user sent again with "Send anyway": decided, so no longer offered (§10.3). */
	private readonly sentAgain = new Set<string>();
	private probing = false;
	/** Set while an unknown first turn rests between probes. */
	private probeRest: HostTimer | null = null;
	private readonly offLedger: () => void;
	/** The last epoch any of this agent's conversations opened: one counter, so a reopened tab never reuses a number the ledger holds. */
	private epochs = 0;
	/** The App Server's `model/list`, read once per agent after a snapshot (§17); null until it is. */
	private modelList: WireModel[] | null = null;
	private modelsAsked = false;
	/** What the user's Codex config says a new thread runs with, read before the first message; null until it is. */
	private startConfig: WireStartConfig | null = null;
	/** A read of the settings before the first message is under way, or rests between tries. */
	private startReading = false;
	private startRetry: HostTimer | null = null;
	/** This client's picks before the first message, held until it goes (§17); empty when none. */
	private picked: ThreadSettingsChange = {};
	/** The `/` list's skills per folder, as `skills/list` last gave them. */
	private readonly skillReads = new Map<string, SkillsRead>();
	/** The folder the `/` list was last asked for: what a prompt's `/name` is read against. */
	private skillsCwd = '';

	constructor(binding: ManagedBinding, host: ManagedAgentHost) {
		this.binding = binding;
		this.host = host;
		this.phaseNow = binding.session.sessionId ? 'thread' : 'uncommitted';
		// An answer sent, unconfirmed or settled moves its card (§10.4).
		this.offLedger = this.ledger.on((entry) => {
			if (entry.intent.type === 'answer') this.say({ type: 'facts' });
		});
	}

	get bindingId(): string {
		return this.binding.session.bindingId;
	}

	get phase(): ManagedPhase {
		return this.phaseNow;
	}

	/** The conversation's key (§6.1): the binding and its thread, without the generation. */
	get key(): string {
		return threadKey(this.bindingId, this.binding.session.sessionId);
	}

	/** The thread's conversation while it is open; null otherwise. */
	get conversation(): ThreadConversation<CodexLink> | null {
		return this.thread;
	}

	/** Why the view cannot show or send what it should, beside the thread's own problem. */
	get problem(): string | null {
		if (this.switchedAway) return THREAD_SWITCHED;
		if (this.stopped) return SERVER_STOPPED_TEXT;
		if (this.resumeRefused !== null) return this.resumeRefused;
		return this.problemText;
	}

	/** Whether the TUI moved to another thread (B25): nothing is sent from the view then. */
	get switched(): boolean {
		return this.switchedAway;
	}

	/** Whether the App Server's terminal has ended (§8.3). */
	get serverStopped(): boolean {
		return this.stopped;
	}

	/**
	 * What hc says of the App Server's terminal, after every record (§8.3,
	 * §9.5): an ended one stops the dialling, and the view says so.
	 */
	setServerRunning(running: boolean): void {
		if (this.stopped === !running) return;
		this.stopped = !running;
		this.say({ type: 'facts' });
		this.host.changed?.();
		if (running) this.thread?.retry();
	}

	/**
	 * The binding has a new server generation (a restart, here or by another
	 * client, §8.3): the old one's intents end, every card of it goes, and
	 * the thread is read anew on the new socket. A problem of the old server
	 * is over.
	 */
	generationChanged(oldGeneration: number): void {
		this.ledger.endGeneration(oldGeneration);
		this.stopped = false;
		this.resumeRefused = null;
		this.switchedAway = false;
		// A new server may be another Codex: its models are read again.
		this.modelsAsked = false;
		this.thread?.setGeneration(this.binding.session.generation);
		this.say({ type: 'facts' });
		this.host.changed?.();
	}

	// ------------------------------------------------------------ the conversation ---

	/** Opens the agent's conversation for one holder (a session model); `close()` lets go. */
	open(changed: (change: ConversationChange) => void): Conversation {
		const handle = new AgentConversation(this, changed);
		this.handles.add(handle);
		clearTimer(this.lingerTimer);
		this.lingerTimer = null;
		if (this.phaseNow === 'thread') this.ensureThread();
		else this.readStart();
		return handle;
	}

	/** @internal A holder let go. */
	release(handle: AgentConversation): void {
		if (!this.handles.delete(handle) || this.handles.size > 0 || this.disposed) return;
		clearTimer(this.lingerTimer);
		this.lingerTimer = setTimer(() => {
			this.lingerTimer = null;
			if (this.handles.size === 0) this.closeThread();
		}, this.host.lingerMs ?? LINGER_MS);
	}

	/** @internal The state a holder reads. */
	state(): ThreadState {
		return this.thread?.state ?? this.startState;
	}

	/** @internal What a holder reads beside the turns. */
	facts(): ConversationFacts {
		const problem = this.problem;
		if (this.thread) {
			const facts = this.named(this.cards(this.thread.facts()));
			return problem ? { ...facts, problem } : facts;
		}
		return {
			loaded: this.phaseNow !== 'thread',
			problem,
			// Before the first message: what its turn will run with, the picks over the config's.
			sessionInfo: this.phaseNow === 'uncommitted' || this.phaseNow === 'starting' ? this.namedInfo(sessionInfoOf(this.startSettings(), null)) : {},
			earlier: 'none',
			requests: [],
			waiting: null,
		};
	}

	private named(facts: ConversationFacts): ConversationFacts {
		const sessionInfo = this.namedInfo(facts.sessionInfo);
		return sessionInfo === facts.sessionInfo ? facts : { ...facts, sessionInfo };
	}

	/**
	 * The model under the name `model/list` gives it, as Codex's own pickers
	 * show it, and with no effort named, the model's own default, which is
	 * what Codex runs then (pickers recordings).
	 */
	private namedInfo(info: SessionInfo): SessionInfo {
		const model = info.model;
		const listed = model ? this.modelList?.find((entry) => entry.model === model.id) : undefined;
		if (!model || !listed) return info;
		const label = listed.displayName === model.label ? null : listed.displayName;
		const effort = info.effort ? null : listed.defaultEffort;
		if (label === null && effort === null) return info;
		return { ...info, ...(label !== null ? { model: { id: model.id, label } } : {}), ...(effort !== null ? { effort } : {}) };
	}

	/** Each request with where its card stands (§10.4), from the conversation and this client's ledger. */
	private cards(facts: ConversationFacts): ConversationFacts {
		const thread = this.thread;
		if (!thread || facts.requests.length === 0) return facts;
		const requests = facts.requests.map((request) => {
			const held = thread.request(request.id);
			if (!held) return request;
			const managed = managedRequestCard({
				key: held.key,
				held,
				answers: this.ledger.openAnswers(held.key),
				serverVersion: thread.codexVersion(),
			});
			return { ...request, managed };
		});
		return { ...facts, requests };
	}

	/**
	 * @internal "Try again": after a refused resume too, which is never
	 * retried by itself (B24); for a first message no probe could tell,
	 * Codex is asked now rather than after the rest; and an owed thread label
	 * is written now rather than on the next wake (§21.1).
	 */
	retry(): void {
		const first = this.firstUnknown;
		if (first && !this.disposed) {
			clearTimer(this.probeRest);
			this.probeRest = null;
			void this.probeFirst(first);
			return;
		}
		if (this.commitOwed && !this.committing && !this.disposed) void this.commit();
		if (this.resumeRefused !== null) {
			this.resumeRefused = null;
			this.say({ type: 'facts' });
		}
		this.thread?.retry();
	}

	/** @internal */
	loadEarlier(): void {
		this.thread?.loadEarlier();
	}

	private say(change: ConversationChange): void {
		for (const handle of [...this.handles]) handle.say(change);
	}

	private ensureThread(): void {
		if (this.thread || this.disposed || !this.binding.session.sessionId) return;
		const thread = new ThreadConversation<CodexLink>(
			this.binding.session,
			(change) => {
				if (this.thread === thread || this.thread === null) this.say(change);
				if (change.type === 'facts') this.host.changed?.();
			},
			{
				connect: (connect, sink) => this.connect(connect, sink),
				...(this.host.reconnectDelay ? { reconnectDelay: this.host.reconnectDelay } : {}),
				...(this.host.checkingMs !== undefined ? { checkingMs: this.host.checkingMs } : {}),
				nextEpoch: () => ++this.epochs,
			},
		);
		this.thread = thread;
		thread.onEvidence((evidence) => this.onEvidence(thread, evidence));
		const capabilities = (): { steer: boolean; interrupt: boolean } => codexCapabilities(thread.codexVersion());
		this.control = new CodexControl({
			clientId: this.host.clientId,
			bindingId: this.bindingId,
			thread,
			ledger: this.ledger,
			capabilities: {
				get steer() {
					return capabilities().steer;
				},
				get interrupt() {
					return capabilities().interrupt;
				},
			},
			...(this.host.answerConfirmMs !== undefined ? { answerConfirmMs: this.host.answerConfirmMs } : {}),
		});
		this.say({ type: 'replaced' });
	}

	private closeThread(): void {
		const thread = this.thread;
		const control = this.control;
		this.thread = null;
		this.control = null;
		// The thread first: its open epoch ends, and control hears it (what was sent on it is unconfirmed, §9.5).
		thread?.close();
		control?.dispose();
	}

	/** One epoch's link: a channel to the binding's socket now, resuming the thread. */
	private async connect(connect: ThreadConnect, sink: (delivery: LinkDelivery) => void): Promise<CodexLink | null> {
		// Nothing to dial: the server ended, or Codex refused the thread and only the user tries again.
		if (this.stopped || this.resumeRefused !== null) return null;
		let channel: MessageChannel;
		try {
			channel = await this.host.channel(this.binding);
		} catch {
			return null;
		}
		return new CodexLink(
			{ channel, epoch: connect.epoch, target: { resume: connect.threadId }, clientVersion: this.host.clientVersion },
			(delivery) => this.onDelivery(delivery, sink),
		);
	}

	/** What the thread learns that the agent acts on itself: the TUI moving to another thread (B25). */
	private onEvidence(thread: ThreadConversation<CodexLink>, evidence: ThreadEvidence): void {
		if (evidence.type === 'threadStarted') this.threadStarted(thread, evidence);
		if (evidence.type === 'threadNamed' && evidence.threadId === this.binding.session.sessionId) this.host.threadNamed?.(evidence.name);
	}

	/**
	 * Names the thread (`thread/name/set`), as Codex's own `/rename` does:
	 * a local change every client hears and the TUI titles itself with, no
	 * turn. On the open thread's link, else on a link of its own. Rejects
	 * with the reason in words; before the first message there is no thread
	 * to name.
	 */
	async rename(name: string): Promise<void> {
		const threadId = this.binding.session.sessionId;
		if (this.phaseNow === 'uncommitted' || !threadId) throw new Error(RENAME_AFTER_FIRST);
		const ask = (link: CodexLink): Promise<void> => link.setThreadName(name, threadId);
		try {
			const link = this.thread?.link();
			await (link ? ask(link) : this.ownLink(ask));
		} catch (error) {
			throw new Error(error instanceof RpcCallError ? rpcWords(error) : rejectText('not-connected'));
		}
		this.host.threadNamed?.(name);
	}

	/**
	 * B25 (§21.5): on the binding's private server only the TUI makes
	 * threads, so a lasting `thread/started` with no parent and no agent role,
	 * on the open epoch, after the commit, is the TUI moving to another
	 * thread. The view does not follow: it stays on the binding's thread,
	 * paused.
	 */
	private threadStarted(thread: ThreadConversation<CodexLink>, evidence: Extract<ThreadEvidence, { type: 'threadStarted' }>): void {
		const started = evidence.thread;
		if (this.phaseNow !== 'thread' || evidence.epoch !== thread.openEpoch()) return;
		if (started.ephemeral || started.parentThreadId !== null || started.agentRole !== null) return;
		if (started.id === this.binding.session.sessionId || this.switchedAway) return;
		this.switchedAway = true;
		this.say({ type: 'facts' });
		this.host.changed?.();
	}

	/** Every delivery of the thread's links passes here first: what the agent itself must know of. */
	private onDelivery(delivery: LinkDelivery, sink: (delivery: LinkDelivery) => void): void {
		// B24: Codex refused to reopen the thread. Stop here; never start another.
		if (delivery.type === 'ended' && delivery.error instanceof RpcCallError && delivery.error.method === CODEX_METHOD.threadResume && !isOverloaded(delivery.error)) {
			this.resumeRefused = `${RESUME_FAILED_PREFIX}: ${rpcWords(delivery.error)}`;
		}
		sink(delivery);
		if (delivery.type === 'snapshot' || delivery.type === 'ended') this.host.changed?.();
		// The link is live only once its snapshot has been handed over: the
		// status the row shows from then on (§9.4) is told again after that,
		// when the epoch no longer reads as closed.
		// The models, once the link is live too.
		if (delivery.type === 'snapshot')
			void Promise.resolve().then(() => {
				this.host.changed?.();
				this.loadModels();
			});
	}

	/** Reads the server's models once, for the pickers (§17); a failure is tried again on the next snapshot. */
	private loadModels(): void {
		const link = this.thread?.link();
		if (this.modelsAsked || !link) return;
		this.modelsAsked = true;
		link.listModels().then(
			(models) => {
				if (this.disposed) return;
				this.modelList = models;
				this.say({ type: 'facts' });
				this.host.changed?.();
			},
			() => {
				this.modelsAsked = false;
			},
		);
	}

	// ------------------------------------------------------------ the session bar's settings (§17) ---

	/** The models the server lists, as `model/list` gave them; null until it has. */
	models(): readonly WireModel[] | null {
		return this.modelList;
	}

	/** The model the thread runs with, as Codex last said; before the first message, the one its turn will run with. Null until known. */
	currentModel(): string | null {
		if (this.phaseNow === 'uncommitted' || this.phaseNow === 'starting') return this.startSettings().model;
		return this.thread?.settings()?.model ?? null;
	}

	/** Why the thread's settings cannot be changed from here now, or null. */
	settingsUnavailable(): string | null {
		const problem = this.problem;
		// Before the first message a pick is held here for the first turn: nothing to be connected for yet.
		if (this.phaseNow === 'uncommitted') return problem;
		if (this.phaseNow !== 'thread') return problem ?? FIRST_STILL_SENDING;
		if (problem) return problem;
		return this.thread?.link() ? null : rejectText('not-connected');
	}

	/**
	 * Changes what the thread's next turns run with, as Codex's own pickers
	 * do (`thread/settings/update`). Nothing is shown as changed here:
	 * `thread/settings/updated` says it is. Rejects with the reason in words.
	 * Before the first message the change is held, shown at once as what the
	 * first turn will run with, and sent with the first message.
	 */
	async updateSettings(change: ThreadSettingsChange): Promise<void> {
		const blocked = this.settingsUnavailable();
		if (blocked) throw new Error(blocked);
		if (this.phaseNow === 'uncommitted') {
			this.picked = { ...this.picked, ...change };
			this.say({ type: 'facts' });
			this.host.changed?.();
			return;
		}
		const link = this.thread?.link();
		if (!link) throw new Error(rejectText('not-connected'));
		try {
			await link.updateSettings(change);
		} catch (error) {
			throw new Error(error instanceof RpcCallError ? rpcWords(error) : rejectText('not-connected'));
		}
	}

	/**
	 * What the first turn will run with: this client's picks over the user's
	 * Codex config, over `model/list`'s default model (pickers recordings).
	 * An effort left null is the model's own default ({@link namedInfo}); a
	 * mode the config does not set is left unknown, since Codex's default for
	 * it follows the folder's trust, which `config/read` does not declare.
	 */
	private startSettings(): WireThreadSettings {
		const config = this.startConfig;
		const picked = this.picked;
		const model = picked.model ?? config?.model ?? this.modelList?.find((entry) => entry.isDefault)?.model ?? null;
		const effort = picked.effort ?? config?.effort ?? null;
		if (picked.approvalPolicy !== undefined || picked.permissions !== undefined) {
			return {
				model,
				effort,
				approvalPolicy: picked.approvalPolicy ?? null,
				approvalsReviewer: picked.approvalsReviewer ?? 'user',
				sandbox: picked.permissions !== undefined ? (PROFILE_SANDBOX[picked.permissions] ?? null) : null,
			};
		}
		const sandbox = config?.sandboxMode ? (CONFIG_SANDBOX[config.sandboxMode] ?? null) : null;
		return {
			model,
			effort,
			// Codex's own policy when the config names a sandbox and no policy: on request.
			approvalPolicy: config?.approvalPolicy ?? (sandbox ? 'on-request' : null),
			approvalsReviewer: config?.approvalsReviewer ?? 'user',
			sandbox,
		};
	}

	/**
	 * Reads, before the first message, what its turn will run with: the
	 * user's config for the agent's folder, and the models, on a link of its
	 * own (no thread is made). Tried again a few times while the App Server
	 * comes up, then by the next view that opens the agent.
	 */
	private readStart(attempt = 0): void {
		if (this.phaseNow !== 'uncommitted' || this.disposed || this.stopped || this.startReading) return;
		if (this.startConfig && this.modelList) return;
		this.startReading = true;
		const known = this.modelList;
		this.ownLink(async (link) => {
			const [models, config] = await Promise.all([known ? Promise.resolve(known) : link.listModels(), link.readConfig(this.host.cwd ?? null)]);
			return { models, config };
		}).then(
			({ models, config }) => {
				this.startReading = false;
				if (this.disposed) return;
				this.modelList = models;
				this.modelsAsked = true;
				this.startConfig = config;
				this.say({ type: 'facts' });
				this.host.changed?.();
			},
			() => {
				if (this.disposed || attempt + 1 >= START_READ_TRIES || this.handles.size === 0) {
					this.startReading = false;
					return;
				}
				clearTimer(this.startRetry);
				this.startRetry = setTimer(
					() => {
						this.startRetry = null;
						this.startReading = false;
						this.readStart(attempt + 1);
					},
					this.host.reconnectDelay?.(attempt + 1) ?? 1_000 * (attempt + 1),
				);
			},
		);
	}

	/** A link of its own on the binding's socket, for calls that need no thread: opened, asked, closed. */
	private async ownLink<T>(ask: (link: CodexLink) => Promise<T>): Promise<T> {
		const own = new CodexLink(
			{ channel: await this.host.channel(this.binding), epoch: 0, target: { bare: this.binding.session.sessionId }, clientVersion: this.host.clientVersion },
			() => {},
		);
		try {
			await own.ready;
			return await ask(own);
		} finally {
			own.close();
		}
	}

	// ------------------------------------------------------------ control ---

	/** The turn running now, as the conversation knows it. */
	runningTurnId(): string | null {
		return this.thread?.runningTurnId() ?? null;
	}

	/** Whether Stop reaches the agent: a thread open on a server that takes it. */
	canInterrupt(): boolean {
		return this.thread !== null && codexCapabilities(this.thread.codexVersion()).interrupt;
	}

	/**
	 * A prompt from the box or the queue. Before the first message this is
	 * the start (§21.1); after it, `turn/start`, or a steer of the running
	 * turn when `steer` is asked and one runs. `sendAnyway` names the
	 * unconfirmed prompt this one sends again: once this one is not refused,
	 * the earlier one's line goes, the user having decided.
	 */
	async prompt(text: string, options: { steer?: boolean; held?: boolean; sendAnyway?: string } = {}): Promise<IntentReceipt & { intentId?: string }> {
		const receipt = await this.promptNow(text, options);
		if (options.sendAnyway && receipt.status !== 'rejected') this.sentAgain.add(options.sendAnyway);
		return receipt;
	}

	private async promptNow(prompt: string, options: { steer?: boolean; held?: boolean }): Promise<IntentReceipt & { intentId?: string }> {
		if (this.disposed) return rejected('Not connected to Codex.', 'not-connected');
		const slash = await this.slash(prompt);
		if (slash && slash.type !== 'skill') return this.runCommand(slash, options);
		const text = slash ? slash.text : prompt;
		const skills = slash ? [slash.skill] : [];
		if (this.phaseNow === 'uncommitted') return this.first(text, skills);
		if (this.phaseNow === 'starting') return rejected('The first message is still being sent.', 'send-pending');
		if (this.phaseNow === 'unconfirmed') return rejected(FIRST_UNCONFIRMED, 'send-pending');
		if (this.phaseNow === 'aborted') return rejected(NOT_CONFIRMED, 'not-connected');
		if (this.switchedAway) return rejected(THREAD_SWITCHED);
		if (this.stopped) return rejected(SERVER_STOPPED_TEXT, 'not-connected');
		const control = this.control;
		if (!control) return rejected('Not connected to Codex.', 'not-connected');
		const intentId = newIntentId();
		const running = this.runningTurnId();
		const withSkills = skills.length ? { skills } : {};
		if (options.steer && running) return { ...(await control.send({ type: 'steer', intentId, turnId: running, text, ...withSkills })), intentId };
		const receipt = await control.send({ type: 'prompt', intentId, text, ...withSkills }, options.held ? { held: true } : {});
		return { ...receipt, intentId };
	}

	// ------------------------------------------------------------ the `/` list (slash recordings) ---

	/**
	 * The `/` list for the agent's folder `cwd`: its enabled skills from
	 * `skills/list` on this agent's own App Server, and `/compact` and
	 * `/review`. Given at once when this folder was read before, however old,
	 * and read again behind it once older than {@link CATALOG_TTL_MS}; the
	 * first read is waited for. A read that fails gives the two commands.
	 */
	commandCatalog(cwd: string): CatalogEntry[] | Promise<CatalogEntry[]> {
		this.skillsCwd = cwd;
		const read = this.skillReads.get(cwd);
		if (read?.skills) {
			if (!read.pending && this.now() - read.at >= CATALOG_TTL_MS) void this.readSkills(cwd);
			return codexCatalog(read.skills);
		}
		return this.readSkills(cwd).then((skills) => (skills ? codexCatalog(skills) : [...CODEX_BUILTIN_COMMANDS]));
	}

	/** Starts reading the `/` list for `cwd` before the first `/`. */
	prefetchCommands(cwd: string): void {
		this.skillsCwd = cwd;
		if (!this.skillReads.get(cwd)?.skills) void this.readSkills(cwd);
	}

	private now(): number {
		return this.host.now?.() ?? Date.now();
	}

	/** One `skills/list` for `cwd` per folder at a time: on the thread's link, else on a link of its own. */
	private readSkills(cwd: string): Promise<WireSkill[] | null> {
		const read = this.skillReads.get(cwd) ?? { skills: null, at: 0, pending: null };
		this.skillReads.set(cwd, read);
		if (read.pending) return read.pending;
		const pending = this.listSkills(cwd).then(
			(skills) => {
				read.skills = skills;
				read.at = this.now();
				read.pending = null;
				return skills;
			},
			() => {
				read.pending = null;
				return read.skills;
			},
		);
		read.pending = pending;
		return pending;
	}

	private async listSkills(cwd: string): Promise<WireSkill[]> {
		if (this.disposed || this.stopped) throw new Error('Not connected to Codex.');
		const link = this.thread?.link();
		if (link) return link.listSkills(cwd || null);
		// Before the first message, or between connections: a link that only asks, on the binding's socket.
		return this.ownLink((own) => own.listSkills(cwd || null));
	}

	/** What a prompt that starts with `/` is, against the list of the folder last asked for; null for text. */
	private async slash(prompt: string): Promise<CodexSlash | null> {
		if (!prompt.trimStart().startsWith('/')) return null;
		const known = this.skillReads.get(this.skillsCwd)?.skills;
		const skills = known ?? (await this.readSkills(this.skillsCwd)) ?? [];
		return codexSlash(prompt, codexCatalog(skills));
	}

	/**
	 * `/compact` or `/review`: their call instead of a message, once the
	 * thread is there and no turn runs (as Codex's own composer holds them
	 * while one does). What they do shows as Codex emits it on the thread.
	 */
	private async runCommand(command: Exclude<CodexSlash, { type: 'skill' }>, options: { held?: boolean }): Promise<IntentReceipt> {
		if (this.phaseNow !== 'thread') return rejected(SETTINGS_AFTER_FIRST, this.phaseNow === 'uncommitted' ? 'agent-refused' : 'send-pending');
		if (command.type === 'rename') {
			if (!command.name) return rejected(RENAME_NEEDS_NAME);
			try {
				await this.rename(command.name);
				return { status: 'accepted' };
			} catch (error) {
				return rejected(error instanceof Error ? error.message : String(error), 'agent-refused');
			}
		}
		const problem = this.problem;
		if (problem) return rejected(problem, 'not-connected');
		const link = this.thread?.link();
		if (!link) return rejected(rejectText('not-connected'), 'not-connected');
		if (this.runningTurnId() !== null || this.thread?.threadStatus()?.type === 'active') {
			return options.held ? { status: 'rejected', code: 'turn-running', message: COMMAND_WHILE_RUNNING } : rejected(COMMAND_WHILE_RUNNING);
		}
		try {
			if (command.type === 'compact') {
				await link.compactThread();
				return { status: 'accepted' };
			}
			const turn = await link.startReview(command.target satisfies ReviewTarget);
			return { status: 'accepted', turnId: turn.id };
		} catch (error) {
			return rejected(error instanceof RpcCallError ? rpcWords(error) : rejectText('not-connected'), error instanceof RpcCallError ? 'agent-refused' : 'not-connected');
		}
	}

	/**
	 * This client's newest prompt that is not confirmed as sent (§10.3), for
	 * the box's "Not confirmed" line with "Try again" and "Send anyway". Read
	 * off this client's own ledger: nothing of it is shared with another
	 * client (ADR-0023), and nothing is blocked by it. Null for none.
	 */
	unconfirmedPrompt(): { message: string; intentId: string; sendAnyway: boolean } | null {
		const generation = this.binding.session.generation;
		const entry = this.ledger
			.all()
			.reverse()
			.find((each) => each.intent.type === 'prompt' && each.state === 'unconfirmed' && each.generation === generation && !this.sentAgain.has(each.intent.intentId));
		if (!entry) return null;
		// The first message, which no probe could tell (§21.1): only Codex settles it, so no "Send anyway".
		if (this.phaseNow === 'unconfirmed' && this.firstUnknown?.intentId === entry.intent.intentId) {
			return { message: FIRST_UNCONFIRMED, intentId: entry.intent.intentId, sendAnyway: false };
		}
		return { message: UNCONFIRMED_PROMPT, intentId: entry.intent.intentId, sendAnyway: true };
	}

	/**
	 * "Try again" on a prompt not confirmed as sent: Codex is asked whether
	 * the thread has it. While not connected, the wait before the next
	 * connection is cut short, and its snapshot says; while connected, the
	 * newest turns are read for the prompt's `clientId`. A prompt found is
	 * delivered (its line clears); one not found stays as it is, since
	 * absence is no evidence. Resolves with whether it was found.
	 */
	async checkPrompt(intentId: string): Promise<boolean> {
		const entry = this.ledger.get(intentId);
		if (!entry || entry.intent.type !== 'prompt') return false;
		if (entry.state === 'accepted') return true;
		const link = this.thread?.link();
		if (this.firstUnknown?.intentId === intentId || !link) {
			this.retry();
			return false;
		}
		const messageId = gjetrMessageId(this.host.clientId, intentId);
		try {
			const page = await link.listTurns({ cursor: null, limit: CHECK_TURNS });
			for (const turn of page.turns) {
				if (turn.items.some((item) => item.type === 'userMessage' && item.clientId === messageId)) {
					this.ledger.delivered(intentId, turn.id);
					return true;
				}
			}
		} catch {
			// Not known: the line stays.
		}
		return false;
	}

	/**
	 * A prompt of this client's known to be delivered (§10.3), with its words,
	 * for the box to say so and clear an unchanged draft: one that was
	 * unconfirmed and that evidence or Codex's word has accepted since. Null
	 * for any other.
	 */
	deliveredPrompt(intentId: string): { text: string } | null {
		const entry = this.ledger.get(intentId);
		if (!entry || entry.intent.type !== 'prompt' || entry.state !== 'accepted') return null;
		return { text: entry.intent.text };
	}

	/** Stop: the running turn. */
	async interrupt(): Promise<IntentReceipt> {
		const control = this.control;
		const turnId = this.runningTurnId();
		if (!control || !turnId) return rejected('Nothing is running.', 'not-connected');
		return control.send({ type: 'interrupt', intentId: newIntentId(), turnId });
	}

	/** A card's answer to the request `requestId` names (`PendingRequest.id`). */
	async answer(requestId: string, answer: WaitingAnswer): Promise<IntentReceipt> {
		const control = this.control;
		const thread = this.thread;
		if (!control || !thread) return rejected('Not connected to Codex.', 'not-connected');
		const held = thread.request(requestId);
		if (!held) return { status: 'rejected', code: 'request-gone', message: 'Codex is no longer asking this.' };
		return control.send({ type: 'answer', intentId: newIntentId(), request: held.key, answer });
	}

	/**
	 * The status a row and a view show (§9.4): the thread's while a link is
	 * open, else hc's for the terminal (`fallback`). A request the thread
	 * still holds keeps it `blocked` while the link is down: a break is no
	 * evidence the request is gone (§21.3), so its card and "Open in
	 * terminal" stay.
	 */
	status(fallback: AgentStatus): AgentStatus {
		const thread = this.thread;
		if (this.phaseNow === 'starting') return 'working';
		if (this.stopped) return 'unknown';
		if (!thread) return fallback;
		if (thread.openEpoch() === null) return thread.facts().requests.length > 0 ? 'blocked' : fallback;
		const status = thread.threadStatus();
		const facts = thread.facts();
		if (facts.requests.length > 0 || facts.waiting) return 'blocked';
		switch (status?.type) {
			case 'active':
				return status.waitingOnApproval || status.waitingOnUserInput ? 'blocked' : 'working';
			case 'idle':
				return fallback === 'done' ? 'done' : 'idle';
			case 'notLoaded':
				return 'idle';
			case 'systemError':
				return 'unknown';
			default:
				return thread.runningTurnId() ? 'working' : fallback;
		}
	}

	// ------------------------------------------------------------ the first message (§21.1) ---

	private async first(text: string, skills: readonly IntentSkill[] = []): Promise<IntentReceipt & { intentId?: string }> {
		const firstTurn = this.host.firstTurn;
		const cwd = this.host.cwd;
		if (!firstTurn || cwd === undefined) return rejected('This agent was started elsewhere and has no thread yet.', 'not-connected');
		this.setPhase('starting');
		const intentId = newIntentId();
		const messageId = gjetrMessageId(this.host.clientId, intentId);
		const generation = this.binding.session.generation;
		const started = new Map<string, WireTurn>();
		const waiters = new Map<string, () => void>();
		const sink = (delivery: LinkDelivery): void => {
			if (delivery.type !== 'event' || delivery.event.type !== 'turnStarted') return;
			started.set(delivery.event.turn.id, delivery.event.turn);
			waiters.get(delivery.event.turn.id)?.();
		};
		let link: CodexLink;
		let threadId: string;
		try {
			link = new CodexLink({ channel: await this.host.channel(this.binding), epoch: 0, target: { start: { cwd } }, clientVersion: this.host.clientVersion }, sink);
			threadId = (await link.ready).thread.id;
		} catch {
			return this.abort(intentId);
		}
		// This client's picks, on the new thread before its first turn (pickers recordings). Refused, no turn goes: the
		// start is uncommitted again with the picks kept, and the draft stays; the unused thread has no rollout.
		if (Object.keys(this.picked).length > 0) {
			try {
				await link.updateSettings(this.picked);
			} catch (error) {
				link.close();
				this.setPhase('uncommitted', null);
				return error instanceof RpcCallError ? rejected(`${SETTINGS_REFUSED}: ${rpcWords(error)}`) : rejected(rejectText('not-connected'), 'not-connected');
			}
		}
		// The thread in herdr-core before its first turn, never the commit point: what a later read commits from once
		// this window is gone (§21.1). A core that did not take it gets no turn sent: a turn that ran while neither this
		// mark nor the thread label could be written would be lost to every window once Obsidian closed.
		try {
			await firstTurn.marked(this.binding, threadId);
		} catch {
			link.close();
			return this.abort(intentId, FIRST_NOT_RECORDED);
		}
		this.ledger.record({ type: 'prompt', intentId, text, ...(skills.length ? { skills } : {}) }, generation, 0);
		let turn: WireTurn | null = null;
		let known = true;
		try {
			if (link.isOver) {
				// It broke between the thread's answer and the first turn: a new link sends it, on the thread we got.
				link = new CodexLink({ channel: await this.host.channel(this.binding), epoch: 0, target: { bare: threadId }, clientVersion: this.host.clientVersion }, sink);
				await link.ready;
			}
			turn = await link.startTurn(text, messageId, skills);
		} catch (error) {
			link.close();
			if (error instanceof RpcCallError) {
				// Codex answered, so no turn started: refused, or too busy to take it.
				await firstTurn.abort(this.binding).catch(() => undefined);
				this.setPhase('aborted', NOT_CONFIRMED);
				const receipt: IntentReceipt = rejected(isOverloaded(error) ? NOT_CONFIRMED : `Codex refused the first message: ${rpcWords(error)}`);
				this.ledger.receipt(intentId, receipt);
				return receipt;
			}
			// A `turn/started` already seen is proof, and so is an answer in a shape we did not read.
			turn = started.values().next().value ?? null;
			if (turn === null && !(error instanceof WireError)) {
				// The answer was lost and nothing was heard: only the thread can say, once it has a turn.
				const probed = await this.threadHasTurn(threadId);
				if (probed === 'no') return this.abort(intentId);
				known = probed === 'yes';
			}
		}
		if (turn && !started.has(turn.id)) {
			const id = turn.id;
			await new Promise<void>((resolve) => {
				const timer = setTimer(resolve, this.host.firstTurnWaitMs ?? FIRST_TURN_WAIT_MS);
				waiters.set(id, () => {
					clearTimer(timer);
					resolve();
				});
			});
		}
		link.close();
		if (!known) {
			// No probe could tell (§21.1): kept, and published nowhere until Codex says the thread has its turn.
			const receipt: IntentReceipt = { status: 'unconfirmed', message: FIRST_UNCONFIRMED };
			this.ledger.receipt(intentId, receipt);
			const first = { threadId, intentId };
			this.firstUnknown = first;
			this.setPhase('unconfirmed', FIRST_UNCONFIRMED);
			if (!this.disposed) this.restThenProbe(first);
			return { ...receipt, intentId };
		}
		const receipt: IntentReceipt = { status: 'accepted', ...(turn ? { turnId: turn.id } : {}) };
		this.ledger.receipt(intentId, receipt);
		await this.confirmed(threadId);
		return { ...receipt, intentId };
	}

	/** The first turn is known to have started on `threadId`: the thread is the agent's, the commit point is written, and the view reads it. */
	private async confirmed(threadId: string): Promise<void> {
		this.binding.session.sessionId = threadId;
		// The thread says from here what it runs with.
		this.picked = {};
		this.setPhase('thread', null);
		await this.commit();
		if (this.handles.size > 0) this.ensureThread();
	}

	/**
	 * The commit point (§21.1), once the first turn is known to have started:
	 * the thread label, then the TUI. A label the core did not take is said in
	 * the view, never left silent, and written by {@link retryCommit} once
	 * herdr-core takes it: without it no other window, and no reopened
	 * Obsidian, finds this agent.
	 */
	private async commit(): Promise<void> {
		const firstTurn = this.host.firstTurn;
		const threadId = this.binding.session.sessionId;
		if (!firstTurn || !threadId || this.committing) return;
		this.committing = true;
		let problem: string | null;
		try {
			problem = await firstTurn.committed(this.binding, threadId);
		} catch (error) {
			problem = error instanceof Error ? error.message : String(error);
		} finally {
			this.committing = false;
		}
		this.commitOwed = problem !== null;
		this.problemText = problem === null ? null : `${NOT_RECORDED} (${problem}).`;
		this.say({ type: 'facts' });
		this.host.changed?.();
	}

	/** Whether the first turn started and its thread label is still to be written (§21.1). */
	get owesCommit(): boolean {
		return this.commitOwed;
	}

	/**
	 * What the host calls on every read of the core while the start is
	 * uncommitted: the commit point written again, for a first turn that
	 * started while herdr-core did not take its label; or, for a first turn
	 * no probe could tell, the thread asked now unless it rests between
	 * probes (which ask again by themselves when the rest is over). Codex's
	 * word that it has a turn commits it, that it has none ends the start:
	 * nothing was started.
	 */
	retryCommit(): Promise<void> {
		if (this.disposed) return Promise.resolve();
		if (this.firstUnknown) return this.probeFirst(this.firstUnknown);
		if (!this.commitOwed || this.committing) return Promise.resolve();
		return this.commit();
	}

	private async probeFirst(first: { threadId: string; intentId: string }): Promise<void> {
		if (this.probing || this.probeRest !== null) return;
		this.probing = true;
		let probed: 'yes' | 'no' | 'unknown';
		try {
			probed = await this.threadHasTurn(first.threadId);
		} finally {
			this.probing = false;
		}
		if (this.disposed || this.firstUnknown !== first) return;
		if (probed === 'unknown') {
			this.restThenProbe(first);
			return;
		}
		this.firstUnknown = null;
		if (probed === 'no') {
			await this.abort(first.intentId);
			return;
		}
		// Codex's word that the thread has its turn is the first message's delivery (§10.3).
		this.ledger.delivered(first.intentId);
		await this.confirmed(first.threadId);
	}

	/**
	 * A rest, then Codex asked again about the unknown first turn: on its own
	 * timer, since a quiet core may never give a read to ask it from (§21.1).
	 */
	private restThenProbe(first: { threadId: string; intentId: string }): void {
		clearTimer(this.probeRest);
		this.probeRest = setTimer(() => {
			this.probeRest = null;
			if (!this.disposed && this.firstUnknown === first) void this.probeFirst(first);
		}, this.host.reconnectDelay?.(FIRST_PROBE_TRIES) ?? FIRST_PROBE_REST_MS);
	}

	/**
	 * Another window committed this start (§21.1): the core's thread label
	 * names the thread this client's unconfirmed first message went to, which
	 * that window wrote only on Codex's word that the thread has its turn. So
	 * the first message was taken: its intent is delivered, the phase is over, and the view reads the thread. Nothing is
	 * written again; the commit is that window's. False for anything else.
	 */
	committedElsewhere(threadId: string): boolean {
		const first = this.firstUnknown;
		if (this.disposed || this.phaseNow !== 'unconfirmed' || !first || first.threadId !== threadId) return false;
		this.firstUnknown = null;
		clearTimer(this.probeRest);
		this.probeRest = null;
		this.ledger.delivered(first.intentId);
		this.binding.session.sessionId = threadId;
		this.setPhase('thread', null);
		if (this.handles.size > 0) this.ensureThread();
		return true;
	}

	/** Whether the thread has a turn, on Codex's word ({@link probeFirstTurn}). */
	private threadHasTurn(threadId: string): Promise<'yes' | 'no' | 'unknown'> {
		return probeFirstTurn({
			channel: () => this.host.channel(this.binding),
			threadId,
			clientVersion: this.host.clientVersion,
			...(this.host.reconnectDelay ? { delay: this.host.reconnectDelay } : {}),
			over: () => this.disposed,
		});
	}

	private async abort(intentId: string | null = null, problem: string = NOT_CONFIRMED): Promise<IntentReceipt> {
		await this.host.firstTurn?.abort(this.binding).catch(() => undefined);
		this.setPhase('aborted', problem);
		const receipt = rejected(problem, 'not-connected');
		if (intentId) this.ledger.receipt(intentId, receipt);
		return receipt;
	}

	private setPhase(phase: ManagedPhase, problem: string | null = this.problemText): void {
		this.phaseNow = phase;
		this.problemText = problem;
		this.say({ type: 'facts' });
		this.host.changed?.();
	}

	/** The agent is let go of: its connection's registry is retired, or the plugin unloads. */
	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.offLedger();
		clearTimer(this.lingerTimer);
		this.lingerTimer = null;
		clearTimer(this.probeRest);
		this.probeRest = null;
		clearTimer(this.startRetry);
		this.startRetry = null;
		this.closeThread();
		this.handles.clear();
	}
}

/** What Codex said, without the method the error names first. */
function rpcWords(error: RpcCallError): string {
	return error.message.startsWith(`${error.method}: `) ? error.message.slice(error.method.length + 2) : error.message;
}

/**
 * Codex's refusal of `thread/resume` for a thread with no turn, as measured
 * (finding `codex-app-server`, 0.172.0 and 0.174.0): `-32600`, "no rollout
 * found for thread id …". The only answer that says the first turn never
 * started; any other refusal says nothing of it.
 */
export function isNoRollout(error: unknown): boolean {
	return (
		error instanceof RpcCallError &&
		error.method === CODEX_METHOD.threadResume &&
		error.code === CODEX_NO_ROLLOUT_CODE &&
		/no rollout found/i.test(error.message)
	);
}

const CODEX_NO_ROLLOUT_CODE = -32600;

/**
 * Whether a thread has a turn, which it has once its first turn started
 * (§21.1, finding `codex-app-server`): a resume Codex answers says yes, one
 * it refuses with {@link isNoRollout} says no. Any other refusal, and no
 * answer at all, is tried again, up to {@link FIRST_PROBE_TRIES} times;
 * then the outcome is unknown.
 */
export async function probeFirstTurn(options: {
	channel(): Promise<MessageChannel>;
	threadId: string;
	clientVersion: string;
	delay?(attempt: number): number;
	/** True once the asker is gone: no further try. */
	over?(): boolean;
}): Promise<'yes' | 'no' | 'unknown'> {
	for (let attempt = 0; attempt < FIRST_PROBE_TRIES; attempt++) {
		if (attempt > 0) {
			const delay = options.delay?.(attempt) ?? FIRST_PROBE_DELAY_MS;
			await new Promise<void>((resolve) => setTimer(resolve, delay));
		}
		if (options.over?.()) return 'unknown';
		let probe: CodexLink | null = null;
		let refusal: unknown = null;
		try {
			probe = new CodexLink(
				{ channel: await options.channel(), epoch: 0, target: { resume: options.threadId }, clientVersion: options.clientVersion },
				(delivery) => {
					// The link's `ready` says only that it ended; what Codex answered comes here.
					if (delivery.type === 'ended') refusal = delivery.error ?? null;
				},
			);
			if ((await probe.ready).thread.id === options.threadId) return 'yes';
		} catch (error) {
			if (isNoRollout(refusal) || isNoRollout(error)) return 'no';
		} finally {
			probe?.close();
		}
	}
	return 'unknown';
}

/** One holder's view of a {@link ManagedAgent}'s conversation. */
class AgentConversation implements Conversation {
	private closed = false;

	constructor(
		private readonly agent: ManagedAgent,
		private readonly changed: (change: ConversationChange) => void,
	) {}

	get state(): ThreadState {
		return this.agent.state();
	}

	facts(): ConversationFacts {
		return this.agent.facts();
	}

	setLive(): void {
		// The link is held while anybody holds the agent; nothing reads cheaper unseen.
	}

	retry(): void {
		if (!this.closed) this.agent.retry();
	}

	loadEarlier(): void {
		if (!this.closed) this.agent.loadEarlier();
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.agent.release(this);
	}

	say(change: ConversationChange): void {
		if (!this.closed) this.changed(change);
	}
}

/** The vocabulary a managed Codex thread is shown with. */
export const MANAGED_VOCABULARY = CODEX_VOCABULARY;
