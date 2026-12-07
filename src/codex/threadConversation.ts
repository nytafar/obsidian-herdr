/**
 * Adapter 2 of the conversation seam (spec 0.12.0, §6.1, §9): a managed
 * Codex agent's thread, read over the App Server, as a {@link Conversation}.
 *
 * One {@link ThreadConversation} follows one binding's thread across
 * connections. Each connection is one epoch and one link, made by the
 * factory it is given; the conversation folds the link's snapshot and events
 * through `./threadReducer.ts`, and when the link breaks it says so, waits
 * (§9.5: 1, 2, 5, then every 15 s; `retry()` cuts the wait) and opens the
 * next epoch, whose snapshot is a `replaced` with `resync`. Turn ids are the
 * thread's own, so they stay through a resync, and the fold is monotone, so
 * nothing goes backwards.
 *
 * **Requests** (§9.3 as §21.3 replaces its list):
 *
 * - *delivered*: came on the link of the epoch open now, first time or as
 *   the server's replay after a resume, and not resolved. Only a delivered
 *   request can be answered, on its own link, with its id as it came.
 * - *carried*: known from an earlier epoch of the same generation and not
 *   delivered again. Never answered from here. It says "Checking…" for 5 s
 *   after the next snapshot; then, while the thread status has a waiting
 *   flag, "answer in the terminal", and without one it is hidden, not
 *   dropped: a late replay opens it again.
 * - *gone*: there is positive evidence it is resolved: `serverRequest/resolved`
 *   for its key, its turn has an outcome, or its item has ended; or a new
 *   generation. The thread status is not evidence (§21.3): it is shown, never
 *   acted on.
 *
 * A resolved key is remembered as a tombstone for the rest of the
 * generation, also when the resolution came before the request was delivered
 * or replayed: a later delivery of it opens nothing.
 *
 * What the conversation learns that is evidence for an intent (§10.3,
 * §21.2) — a user message with its client id, a request gone and why, a link
 * that broke — goes to its evidence listeners; `./control.ts` and the owner
 * above use it. The conversation never sends anything but its own reads.
 *
 * After `close()` it says nothing and opens nothing.
 */

import type { AgentSessionRef, RequestKey } from '../agentSession/ref';
import { findRequestKey, requestKeyId } from '../agentSession/ref';
import { CODEX_TOOL_NAMES, codexMode } from '../agents/codex/vocabulary';
import { clearTimer, setTimer, type HostTimer } from '../hostTimers';
import type { SessionInfo } from '../native/conversation';
import type {
	Conversation,
	ConversationChange,
	ConversationFacts,
	ConversationSource,
	ConversationTarget,
} from '../native/conversationSource';
import type { PendingRequest } from '../native/pendingRequest';
import type { LinkDelivery, LinkSnapshot } from './link';
import { reconnectDelayMs } from './retry';
import { emptyThread, reduceEarlier, reduceEvent, reduceSnapshot, type ThreadReduceResult, type ThreadState } from './threadReducer';
import type {
	CodexEvent,
	CodexServerRequest,
	TurnsListRequest,
	WireThread,
	WireThreadSettings,
	WireThreadStatus,
	WireTokenUsage,
	WireTurnsPage,
} from './wire';

/** What the conversation needs of one epoch's link; `CodexLink` is one. */
export interface ThreadLink {
	readonly epoch: number;
	readonly isLive: boolean;
	listTurns(request: TurnsListRequest): Promise<WireTurnsPage>;
	close(): void;
}

/** Which connection to open. */
export interface ThreadConnect {
	epoch: number;
	generation: number;
	threadId: string;
}

/**
 * Opens one epoch's link to the binding's server for `threadId`, delivering
 * to `sink`; null (or a rejection) when it cannot now, and the conversation
 * tries again later.
 */
export type ThreadLinkFactory<L extends ThreadLink = ThreadLink> = (
	connect: ThreadConnect,
	sink: (delivery: LinkDelivery) => void,
) => L | null | Promise<L | null>;

export interface ThreadConversationOptions<L extends ThreadLink = ThreadLink> {
	connect: ThreadLinkFactory<L>;
	/** The wait before reconnect attempt `attempt` (0 for the first after a break). */
	reconnectDelay?: (attempt: number) => number;
	/** How long a carried request says "Checking…" after a snapshot (§9.3). */
	checkingMs?: number;
	/** Turns per earlier page. */
	pageSize?: number;
	/**
	 * The next epoch's number; by default 1, 2, 3… per conversation. An owner
	 * that opens a new conversation on a thread it read before passes its own
	 * counter, so an epoch number is never used twice for one binding and an
	 * answer recorded on an old one never matches a new one (§10.4).
	 */
	nextEpoch?: () => number;
}

/** Where a request stands (§9.3, §10.4). */
export type ThreadRequestState =
	/** Delivered in the open epoch: answerable. */
	| 'open'
	/** Carried, and the next snapshot is less than 5 s old, or not there yet. */
	| 'checking'
	/** Carried, checked, and the thread says it waits: answer in the terminal. */
	| 'waiting'
	/** Carried, checked, and the thread says nothing of waiting: hidden, not dropped. */
	| 'hidden';

/** One request the conversation holds. */
export interface ThreadRequest {
	key: RequestKey;
	request: CodexServerRequest;
	/** The epoch it was delivered in and is answerable on; null while carried. */
	epoch: number | null;
	state: ThreadRequestState;
	/** Delivered in an epoch before this one too: a replay. */
	replayed: boolean;
}

/** Why a request is gone (§9.3 as §21.3 has it). */
export type GoneReason = 'resolved' | 'item' | 'turn' | 'generation';

/** What the conversation learned that may settle an intent (§10.3, §21.2). */
export type ThreadEvidence =
	| {
			type: 'userMessage';
			turnId: string;
			itemId: string;
			clientId: string | null;
			/** From an event of the open epoch (not a snapshot or a page). */
			live: boolean;
			epoch: number;
			generation: number;
	  }
	| { type: 'requestDelivered'; key: RequestKey; epoch: number; replayed: boolean }
	| { type: 'requestGone'; key: RequestKey; reason: GoneReason }
	/** Items that ended and turns that got an outcome, held as requests or not: evidence for an answer this client never held (§9.3). */
	| { type: 'ended'; items: string[]; turns: string[] }
	| { type: 'snapshot'; epoch: number; generation: number }
	| { type: 'linkEnded'; epoch: number; generation: number; reason: string }
	/** Another thread started on the server; the owner decides whether the TUI switched (B25, §21.5). */
	| { type: 'threadStarted'; thread: WireThread; epoch: number }
	/** A thread was named, by any client: its new name, which the owner keeps for the row (finding agent-names). */
	| { type: 'threadNamed'; threadId: string; name: string };

export const NOT_CONNECTED = 'Not connected to Codex. Reconnecting…';
const DEFAULT_CHECKING_MS = 5_000;
const DEFAULT_PAGE_SIZE = 20;

/** The thread's waiting flags, as the view's `waiting`. */
function waitingOf(status: WireThreadStatus | null): 'approval' | 'input' | null {
	if (status?.waitingOnApproval) return 'approval';
	if (status?.waitingOnUserInput) return 'input';
	return null;
}

/** The card's request, from what Codex asked (§11.3). */
export function pendingRequestOf(key: RequestKey, request: CodexServerRequest): PendingRequest {
	const base = {
		id: requestKeyId(key),
		kind: 'permission' as const,
		questions: [],
		plan: '',
		session: null,
		project: null,
	};
	if (request.type === 'commandApproval') {
		const input: Record<string, unknown> = {};
		if (request.command !== null) input.command = request.command;
		if (request.cwd !== null) input.cwd = request.cwd;
		return {
			...base,
			toolName: CODEX_TOOL_NAMES.command,
			toolUseId: request.itemId,
			input,
			reason: request.reason ?? '',
			session: request.availableDecisions?.includes('acceptForSession')
				? { lines: [`allow ${request.command ?? 'this command'}`] }
				: null,
		};
	}
	if (request.type === 'fileChangeApproval') {
		const input: Record<string, unknown> = {};
		if (request.grantRoot !== null) input.grantRoot = request.grantRoot;
		return { ...base, toolName: CODEX_TOOL_NAMES.fileChange, toolUseId: request.itemId, input, reason: request.reason ?? '' };
	}
	return { ...base, toolName: request.method, toolUseId: '', input: {}, reason: '' };
}

/** The turn and item a request is about, where it names them: one this view cannot answer too (§9.3). */
function requestScope(request: CodexServerRequest): { turnId: string | null; itemId: string | null } {
	return { turnId: request.turnId, itemId: request.itemId };
}

/**
 * The newest usage each thread reported, by thread id, for as long as the
 * plugin runs: no thread, turn or resume answer carries usage, only
 * `thread/tokenUsage/updated` after a model call (parity recordings), so a
 * tab reopened on a thread shows its readout from here at once rather than
 * after the next call. Never written to disk.
 */
const LAST_USAGE = new Map<string, WireTokenUsage>();

/** Forgets every thread's remembered usage (for tests). */
export function forgetThreadUsage(): void {
	LAST_USAGE.clear();
}

export class ThreadConversation<L extends ThreadLink = ThreadLink> implements Conversation {
	readonly state: ThreadState = emptyThread();
	/** The binding's current server generation. */
	generation: number;

	private readonly bindingId: string;
	private readonly threadId: string;
	private readonly options: ThreadConversationOptions<L>;
	private readonly changed: (change: ConversationChange) => void;
	private readonly evidenceListeners = new Set<(evidence: ThreadEvidence) => void>();

	private closed = false;
	private loaded = false;
	private problem: string | null = null;
	private epoch = 0;
	private snapshots = 0;
	private current: L | null = null;
	private live = false;
	private attempt = 0;
	private reconnectTimer: HostTimer | null = null;
	private checkingTimer: HostTimer | null = null;
	private status: WireThreadStatus | null = null;
	private serverVersion: string | null = null;
	/** What the thread runs with, as the resume answer and `thread/settings/updated` last said (§17). */
	private settingsNow: WireThreadSettings | null = null;
	/** The newest model call's usage: the context readout (§17). Kept across epochs: it is the thread's. */
	private usage: WireTokenUsage | null = null;
	private nextCursor: string | null = null;
	private loadedEarlier = false;
	private earlier: ConversationFacts['earlier'] = 'none';
	private readonly requests = new Map<string, ThreadRequest>();
	private readonly tombstones = new Set<string>();

	constructor(session: AgentSessionRef, changed: (change: ConversationChange) => void, options: ThreadConversationOptions<L>) {
		this.bindingId = session.bindingId;
		this.threadId = session.sessionId;
		this.generation = session.generation;
		this.usage = LAST_USAGE.get(session.sessionId) ?? null;
		this.changed = changed;
		this.options = options;
		this.connect();
	}

	// ---------------------------------------------------------------- Conversation ---

	facts(): ConversationFacts {
		const requests = [...this.requests.values()]
			.filter((held) => held.state !== 'hidden')
			.map((held) => pendingRequestOf(held.key, held.request));
		const delivered = [...this.requests.values()].some((held) => held.state === 'open');
		const info = sessionInfoOf(this.settingsNow, this.usage);
		if (this.serverVersion) info.agentVersion = this.serverVersion;
		return {
			loaded: this.loaded,
			problem: this.problem,
			sessionInfo: info,
			earlier: this.earlier,
			requests,
			waiting: delivered ? null : waitingOf(this.status),
		};
	}

	setLive(): void {
		// The link is held while the conversation is open; nothing reads cheaper unseen.
	}

	/** Cuts the wait before the next connection short (`wake()`, §9.5). */
	retry(): void {
		if (this.closed || this.live || !this.reconnectTimer) return;
		clearTimer(this.reconnectTimer);
		this.reconnectTimer = null;
		this.connect();
	}

	loadEarlier(): void {
		const link = this.current;
		if (this.closed || this.earlier !== 'more' || !link?.isLive || this.nextCursor === null) return;
		const epoch = this.epoch;
		this.earlier = 'loading';
		this.say({ type: 'facts' });
		link.listTurns({ cursor: this.nextCursor, limit: this.options.pageSize ?? DEFAULT_PAGE_SIZE }).then(
			(page) => {
				if (this.closed || epoch !== this.epoch) return;
				this.loadedEarlier = true;
				this.nextCursor = page.nextCursor;
				this.earlier = page.nextCursor ? 'more' : 'none';
				this.fold(reduceEarlier(this.state, [...page.turns].reverse()), false);
				this.say({ type: 'replaced', earlier: true });
				this.say({ type: 'facts' });
			},
			() => {
				if (this.closed || epoch !== this.epoch) return;
				this.earlier = 'more';
				this.say({ type: 'facts' });
			},
		);
	}

	close(): void {
		if (this.closed) return;
		// The open epoch ends with it (§9.5): what was sent on it is not known to have arrived.
		if (this.live) this.emit({ type: 'linkEnded', epoch: this.epoch, generation: this.generation, reason: 'closed' });
		this.closed = true;
		clearTimer(this.reconnectTimer);
		clearTimer(this.checkingTimer);
		this.reconnectTimer = null;
		this.checkingTimer = null;
		const link = this.current;
		this.current = null;
		this.live = false;
		link?.close();
		this.evidenceListeners.clear();
	}

	// ------------------------------------------------------- what control and the owner read ---

	/** The link of the open epoch, once its snapshot is in; null otherwise. */
	link(): L | null {
		return this.live && this.current?.isLive ? this.current : null;
	}

	/** The open epoch, or null while not connected. */
	openEpoch(): number | null {
		return this.link() ? this.epoch : null;
	}

	/** The thread's status as last heard: shown, never evidence (§21.3). */
	threadStatus(): WireThreadStatus | null {
		return this.status;
	}

	/** What the thread runs with, as Codex last said; null until it has. */
	settings(): WireThreadSettings | null {
		return this.settingsNow;
	}

	/** The server's Codex version, from the snapshot. */
	codexVersion(): string | null {
		return this.serverVersion;
	}

	/** The request behind a `PendingRequest.id`, or one by key. */
	request(id: string | RequestKey): ThreadRequest | null {
		if (typeof id !== 'string') return this.requests.get(requestKeyId(id)) ?? null;
		const key = findRequestKey(id, [...this.requests.values()].map((held) => held.key));
		return key ? (this.requests.get(requestKeyId(key)) ?? null) : null;
	}

	/**
	 * The request `key` if it is delivered on the epoch open now and not
	 * resolved: the only kind an answer may go to (§9.3, §21.3).
	 */
	delivered(key: RequestKey): ThreadRequest | null {
		const held = this.requests.get(requestKeyId(key));
		const epoch = this.openEpoch();
		if (!held || epoch === null || held.state !== 'open' || held.epoch !== epoch) return null;
		if (this.tombstoned(key)) return null;
		return held;
	}

	/** Whether `serverRequest/resolved` came for this key in this generation (§21.3). */
	tombstoned(key: RequestKey): boolean {
		return key.generation === this.generation && this.tombstones.has(requestKeyId(key));
	}

	/** Whether the fold shows the item ended or the turn with an outcome: evidence a request about them is gone (§9.3). */
	ended(scope: { turnId: string | null; itemId: string | null }): boolean {
		const { turnId, itemId } = scope;
		if (itemId && this.state.items.get(itemId)?.ended) return true;
		return !!turnId && this.state.turns.some((turn) => turn.id === turnId && turn.outcome);
	}

	/** The newest turn when it has no outcome: the turn running now, as far as the fold knows. */
	runningTurnId(): string | null {
		const last = this.state.turns[this.state.turns.length - 1];
		return last && !last.outcome ? last.id : null;
	}

	onEvidence(listener: (evidence: ThreadEvidence) => void): () => void {
		this.evidenceListeners.add(listener);
		return () => this.evidenceListeners.delete(listener);
	}

	/**
	 * The binding moved to server generation `generation`: every request of
	 * the old one goes, unconditionally, and its tombstones with it; the link
	 * is closed and the next epoch opens on the new server.
	 */
	setGeneration(generation: number): void {
		if (this.closed || generation === this.generation) return;
		this.generation = generation;
		for (const held of [...this.requests.values()]) this.drop(held, 'generation');
		this.tombstones.clear();
		const link = this.current;
		this.current = null;
		this.live = false;
		link?.close();
		clearTimer(this.reconnectTimer);
		this.reconnectTimer = null;
		this.problem = NOT_CONNECTED;
		this.attempt = 0;
		this.say({ type: 'facts' });
		this.connect();
	}

	// ---------------------------------------------------------------- the epochs ---

	private connect(): void {
		if (this.closed) return;
		const epoch = (this.epoch = this.options.nextEpoch ? this.options.nextEpoch() : this.epoch + 1);
		const connect: ThreadConnect = { epoch, generation: this.generation, threadId: this.threadId };
		let made: L | null | Promise<L | null>;
		try {
			made = this.options.connect(connect, (delivery) => this.deliver(epoch, delivery));
		} catch {
			this.later(epoch);
			return;
		}
		const take = (link: L | null): void => {
			if (this.closed || epoch !== this.epoch) {
				link?.close();
				return;
			}
			if (!link) {
				this.later(epoch);
				return;
			}
			// It broke while it was being made: the next epoch is already on its way.
			if (this.reconnectTimer) {
				link.close();
				return;
			}
			this.current = link;
		};
		if (made instanceof Promise) made.then(take, () => (this.closed || epoch !== this.epoch ? undefined : this.later(epoch)));
		else take(made);
	}

	/** Schedules the next connection after epoch `epoch` failed to open or broke. */
	private later(epoch: number): void {
		if (this.closed || epoch !== this.epoch || this.reconnectTimer) return;
		const wait = (this.options.reconnectDelay ?? reconnectDelayMs)(this.attempt++);
		this.reconnectTimer = setTimer(() => {
			this.reconnectTimer = null;
			this.connect();
		}, wait);
	}

	private deliver(epoch: number, delivery: LinkDelivery): void {
		const from = delivery.type === 'snapshot' ? delivery.snapshot.epoch : delivery.epoch;
		if (this.closed || epoch !== this.epoch || from !== epoch) return;
		switch (delivery.type) {
			case 'snapshot':
				this.onSnapshot(delivery.snapshot);
				return;
			case 'event':
				this.onEvent(epoch, delivery.event);
				return;
			case 'request':
				this.onRequest(epoch, delivery.request);
				return;
			case 'ended':
				this.onEnded(epoch, delivery.reason);
				return;
		}
	}

	private onSnapshot(snapshot: LinkSnapshot): void {
		const epoch = snapshot.epoch;
		this.live = true;
		this.attempt = 0;
		this.loaded = true;
		this.problem = null;
		this.status = snapshot.thread.status;
		this.serverVersion = snapshot.server.serverVersion ?? this.serverVersion;
		this.settingsNow = snapshot.settings ?? this.settingsNow;
		if (!this.loadedEarlier) {
			this.nextCursor = snapshot.page?.nextCursor ?? null;
			this.earlier = this.nextCursor ? 'more' : 'none';
		}
		const turns = snapshot.page ? [...snapshot.page.turns].reverse() : snapshot.thread.turns;
		const resync = ++this.snapshots > 1;
		this.fold(reduceSnapshot(this.state, epoch, turns), false, true);
		this.say(resync ? { type: 'replaced', resync: true } : { type: 'replaced' });
		this.emit({ type: 'snapshot', epoch, generation: this.generation });
		this.startChecking();
		this.say({ type: 'facts' });
	}

	private onEvent(epoch: number, event: CodexEvent): void {
		switch (event.type) {
			case 'threadStarted':
				if (event.thread.ephemeral) return;
				this.emit({ type: 'threadStarted', thread: event.thread, epoch });
				return;
			case 'threadStatusChanged':
				this.status = event.status;
				this.recheck();
				this.say({ type: 'facts' });
				return;
			case 'settingsUpdated':
				this.settingsNow = event.settings;
				this.say({ type: 'facts' });
				return;
			case 'threadNamed':
				this.emit({ type: 'threadNamed', threadId: event.threadId, name: event.name });
				return;
			case 'tokenUsage':
				this.usage = event.usage;
				LAST_USAGE.set(this.threadId, event.usage);
				this.say({ type: 'facts' });
				return;
			case 'serverRequestResolved': {
				const key: RequestKey = { bindingId: this.bindingId, generation: this.generation, requestId: event.requestId };
				this.tombstones.add(requestKeyId(key));
				const held = this.requests.get(requestKeyId(key));
				if (held) {
					this.drop(held, 'resolved');
					this.say({ type: 'facts' });
				} else {
					this.emit({ type: 'requestGone', key, reason: 'resolved' });
				}
				return;
			}
			default:
				this.fold(reduceEvent(this.state, epoch, event), true);
		}
	}

	private onRequest(epoch: number, request: CodexServerRequest): void {
		const key: RequestKey = { bindingId: this.bindingId, generation: this.generation, requestId: request.id };
		if (this.tombstoned(key) || this.goneByState(request)) return;
		const id = requestKeyId(key);
		const held = this.requests.get(id);
		if (held) {
			held.request = request;
			held.replayed = held.replayed || held.epoch !== epoch;
			held.epoch = epoch;
			held.state = 'open';
		} else {
			this.requests.set(id, { key, request, epoch, state: 'open', replayed: false });
		}
		this.emit({ type: 'requestDelivered', key, epoch, replayed: held !== undefined });
		this.say({ type: 'facts' });
	}

	private onEnded(epoch: number, reason: string): void {
		const link = this.current;
		this.current = null;
		this.live = false;
		link?.close();
		clearTimer(this.checkingTimer);
		this.checkingTimer = null;
		this.problem = NOT_CONNECTED;
		for (const held of this.requests.values()) {
			held.epoch = null;
			held.state = 'checking';
		}
		this.emit({ type: 'linkEnded', epoch, generation: this.generation, reason });
		this.say({ type: 'facts' });
		this.later(epoch);
	}

	// ---------------------------------------------------------------- requests ---

	/** Whether the fold already shows the request's turn with an outcome or its item ended. */
	private goneByState(request: CodexServerRequest): boolean {
		return this.ended(requestScope(request));
	}

	private drop(held: ThreadRequest, reason: GoneReason): void {
		this.requests.delete(requestKeyId(held.key));
		this.emit({ type: 'requestGone', key: held.key, reason });
	}

	/** After a snapshot: every carried request says "Checking…" until the wait is over. */
	private startChecking(): void {
		clearTimer(this.checkingTimer);
		this.checkingTimer = null;
		const carried = [...this.requests.values()].filter((held) => held.state === 'checking');
		if (!carried.length) return;
		const epoch = this.epoch;
		this.checkingTimer = setTimer(() => {
			this.checkingTimer = null;
			if (this.closed || epoch !== this.epoch) return;
			for (const held of this.requests.values()) if (held.state === 'checking') held.state = 'hidden';
			this.recheck();
			this.say({ type: 'facts' });
		}, this.options.checkingMs ?? DEFAULT_CHECKING_MS);
	}

	/** Carried requests past their check follow the thread's waiting flags. */
	private recheck(): void {
		const waiting = waitingOf(this.status) !== null;
		for (const held of this.requests.values()) {
			if (held.state === 'waiting' || held.state === 'hidden') held.state = waiting ? 'waiting' : 'hidden';
		}
	}

	// ---------------------------------------------------------------- folding ---

	private fold(result: ThreadReduceResult, live: boolean, quiet = false): void {
		for (const message of result.messages) {
			this.emit({
				type: 'userMessage',
				turnId: message.turnId,
				itemId: message.itemId,
				clientId: message.clientId,
				live: live && message.live,
				epoch: this.epoch,
				generation: this.generation,
			});
		}
		let gone = false;
		if (result.endedItems.length || result.endedTurns.length) {
			this.emit({ type: 'ended', items: [...result.endedItems], turns: [...result.endedTurns] });
			const items = new Set(result.endedItems);
			const turns = new Set(result.endedTurns);
			for (const held of [...this.requests.values()]) {
				const { turnId, itemId } = requestScope(held.request);
				if (itemId && items.has(itemId)) this.drop(held, 'item');
				else if (turnId && turns.has(turnId)) this.drop(held, 'turn');
				else continue;
				gone = true;
			}
		}
		if (!quiet && (result.changedTurnIds.length || result.removedTurnIds.length)) {
			this.say({ type: 'turns', changed: result.changedTurnIds, removed: result.removedTurnIds });
		}
		if (gone && !quiet) this.say({ type: 'facts' });
	}

	private say(change: ConversationChange): void {
		if (!this.closed) this.changed(change);
	}

	private emit(evidence: ThreadEvidence): void {
		if (this.closed) return;
		for (const listener of [...this.evidenceListeners]) listener(evidence);
	}
}

/**
 * The session bar's facts from the thread (§17): the model, effort and mode
 * it runs with, and the newest call's context. The model's label is its id
 * here; the agent puts `model/list`'s name over it.
 */
export function sessionInfoOf(settings: WireThreadSettings | null, usage: WireTokenUsage | null): SessionInfo {
	const info: SessionInfo = {};
	if (settings?.model) info.model = { id: settings.model, label: settings.model };
	if (settings?.effort) info.effort = settings.effort;
	const mode = codexMode(settings);
	if (mode) info.permissionMode = mode;
	if (usage) {
		info.contextUsed = usage.total;
		if (usage.contextWindow !== null && usage.contextWindow > 0) info.contextWindow = { tokens: usage.contextWindow, source: 'agent' };
		info.usage = { input: usage.input, output: usage.output, cached: usage.cachedInput };
	}
	return info;
}

/** A source of thread conversations: what it opens is a {@link ThreadConversation}. */
export interface ThreadConversationSource<L extends ThreadLink = ThreadLink> extends ConversationSource {
	open(target: ConversationTarget, changed: (change: ConversationChange) => void): ThreadConversation<L>;
}

/** The thread source: opens a {@link ThreadConversation} for a `thread` target. */
export function threadConversations<L extends ThreadLink>(options: ThreadConversationOptions<L>): ThreadConversationSource<L> {
	return {
		open(target, changed) {
			if (target.via !== 'thread') throw new Error('The thread source reads only thread targets');
			return new ThreadConversation(target.session, changed, options);
		},
	};
}

/** The key of a thread target: equal keys are the same conversation; the generation is not in it (§6.1). */
export function threadKey(bindingId: string, threadId: string): string {
	return `c:${bindingId}:${threadId}`;
}
