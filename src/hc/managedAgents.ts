/**
 * The managed Codex agents of one herdr-core connection (spec 0.12.0, §6.4,
 * §7, §8): which pane is which binding, one {@link ManagedAgent} per binding,
 * the thread source the session models read, and where a binding's row
 * moved.
 *
 * - **Bindings** are read off the core's terminals for this client's scope
 *   key (`collectManagedBindings`, §7 rules 1, 2, 7), again after every
 *   record the scope takes in. A binding's row is its TUI when it has one,
 *   else its App Server alone (rule 2). A start this client made and has not
 *   committed is known here only: its pane is its App Server (§21.1).
 * - **One agent per binding**, not per pane: a session model that opens the
 *   binding at a new address gets the same conversation, cards and ledger.
 *   Agents are made when a model follows a pane and kept for the
 *   connection's life; their links are let go 30 s after the last view.
 * - **Moves** (§7 rule 8): when a binding's row address changes, by its
 *   binding id and with no time window, {@link HcManagedAgents.onMoved}
 *   says so once, and the plugin points the tabs and the prompt queue there.
 *
 * No Node and no Obsidian: the channel to an App Server, the clock and the
 * scope are given.
 */

import type { InputLease } from '../agentSession/inputLease';
import { clearTimer, setTimer, type HostTimer } from '../hostTimers';
import {
	MANAGED_AGENT,
	MANAGED_UNAVAILABLE,
	readCodexLabels,
	TERMINAL_OPENS_LATER,
	tuiTerminalName,
	type CodexLabels,
	type ManagedBinding,
} from '../codex/managed';
import { ManagedAgent, MANAGED_VOCABULARY, probeFirstTurn, THREAD_SWITCHED, type ManagedAgentHost } from '../codex/managedAgent';
import { threadKey } from '../codex/threadConversation';
import type { MessageChannel } from '../codex/wsClient';
import type { Conversation, ConversationChange, ConversationSource, ConversationTarget } from '../native/conversationSource';
import type { PaneSnapshot } from '../native/sessionWatcher';
import type { HcLeaseStore } from './leaseStore';
import {
	collectManagedBindings,
	hcScopeKey,
	CODEX_UPDATED,
	type CollectedBinding,
	type CollectedBindings,
	type HcManagedCodex,
	type ManagedScopeView,
	type ManagedStart,
	type ManagedStartRequest,
	type TuiPlacement,
	type UnfinishedStart,
} from './managedCodex';
import { agentKindOf, type HcTerminal } from './model';
import type { IngestListener, ManagedRow } from './scope';
import type { InputState } from '../native/agentControls';
import { inputBlocked, inputStateOf, queuePausedBy, terminalInputOpen, INPUT_UNKNOWN } from './managedInput';

/** A binding's row while its TUI is gone and its App Server runs (§7 rule 2). */
export const TERMINAL_CLOSED = 'Terminal closed';

/** What the terminal view shows for a row that is the App Server alone (§7 rule 2), in place of its output. */
export const TERMINAL_CLOSED_PLACEHOLDER = 'The terminal is closed. Open in terminal starts it again on the same thread.';

/** A binding's row once its App Server ended (§8.3): no restart without the user. */
export const SERVER_STOPPED = 'App Server stopped';

/** Why "Open in terminal" starts no TUI while the App Server is down (§8.3). */
export const SERVER_STOPPED_PROBLEM = "The App Server has stopped. Restart it to open the terminal.";

/** Why "Codex (managed)" is not offered before the connection's preflight answered (§8.1, §11.1). */
export const PREFLIGHT_NOT_RUN = 'the check of Codex on the agent host has not run on this connection yet';

/**
 * How long an unfinished start rests before Codex is asked about its first
 * turn again (§21.1): after no answer, and after a first "no turn", which a
 * probe that came between the thread's mark and the first turn's request also
 * gets. Only a second "no turn", a rest later, leaves it for Remove.
 */
export const RECOVER_REST_MS = 30_000;

/** How soon a refused drop of an older generation's `pending` is tried again (§21.2). */
export const DROP_RETRY_MS = 5_000;

/**
 * How soon a thread label herdr-core did not take after a good first turn is
 * written again (§21.1): a quiet core may never give a read to write it from.
 */
export const COMMIT_RETRY_MS = 5_000;

/** Why "Open in terminal" starts no TUI while the input could not be recorded in herdr-core (§10.1, §21.2). */
export const TUI_NEEDS_INPUT = 'Gjetr could not record in herdr-core that the terminal has input, so the terminal was not started. Try again.';

/** The terminal strip while this window's native view has a managed agent's input (E9). */
export const TERMINAL_INPUT_NATIVE = "The native view in this window has input, so typing here does nothing. Take over here to type in the terminal.";

/** The terminal strip while another window's native view has a managed agent's input (E9). */
export const TERMINAL_INPUT_ELSEWHERE = "Another window's native view has input, so typing here does nothing. Take over here to type in the terminal.";

/** Said for a Codex terminal that is no managed agent (§6.1, §11.1). */
export const PLAIN_CODEX_REASON =
	'this pane runs Codex outside managed mode; start it as Codex (managed) for the native view';

/** What the registry reads of the connection's scope. */
export interface ManagedScopeSource extends ManagedScopeView {
	terminals(): HcTerminal[];
	terminal(address: string): HcTerminal | undefined;
	onIngested(listener: IngestListener): () => void;
	/** Calls back once the scope's resolution moved, which moves this client's scope key (`HcScope.onResolved`). */
	onResolved?(listener: () => void): () => void;
	/** Lays the managed rows anew after a flag held here moved ({@link HcManagedAgents.rows}). */
	managedRowsChanged?(): void;
}

export interface HcManagedAgentsOptions {
	scope: ManagedScopeSource;
	bootstrap: HcManagedCodex;
	leases: HcLeaseStore;
	endpointId: string;
	clientVersion: string;
	/** The platform rule's answer for this client (`managedPlatform`), asked again per read. */
	platformIssue(): string | null;
	/** A WebSocket to a binding's App Server, on its socket now. */
	channel(binding: ManagedBinding): Promise<MessageChannel>;
	/** The clock, for the unfinished starts' grace; `Date.now` otherwise. */
	now?(): number;
	/**
	 * The real wait before a read of the core due `ms` from now on the clock
	 * ({@link now}): a grace ending, a rest over, a drop to try again. The
	 * wait itself when left out; tests whose clock jumps shorten it.
	 */
	wakeDelay?(ms: number): number;
	/**
	 * Where the connection's preflight runs from (the vault's folder on the
	 * agents' host) when a read finds it not run while the connection is up
	 * ({@link HcManagedAgents.offer}). Without it only the connection's
	 * `connected` edge asks.
	 */
	preflightCwd?: string;
	/** Whether the connection is up now, so a preflight can be asked. */
	live?(): boolean;
	/** The connection's preflight answered: what offers "Codex (managed)" or says why not draws again. */
	offerChanged?(): void;
	/** The unfinished starts listed for Remove changed with a read: the settings' status lines draw again. */
	startsChanged?(): void;
	/** Overrides for the agents, in tests. */
	agentOptions?: Partial<Pick<ManagedAgentHost, 'lingerMs' | 'firstTurnWaitMs' | 'reconnectDelay' | 'checkingMs' | 'answerConfirmMs'>>;
}

/**
 * Whether "Codex (managed)" is on offer on a connection (§8.1, §11.1), and
 * why not: the platform rule refused it, the connection's preflight has not
 * run or is running, it failed, or it passed with the Codex a start runs.
 */
export type ManagedOffer =
	| { state: 'refused'; reason: string }
	| { state: 'unchecked' }
	| { state: 'checking' }
	| { state: 'failed'; reason: string }
	| { state: 'offered'; codex: string; version: string; note: string | null };

/** What a pane is, managed-wise. */
export interface ManagedPane {
	agent: ManagedAgent;
	/** The row is the TUI, the App Server alone (rule 2), or an uncommitted start's App Server. */
	role: 'tui' | 'server' | 'start';
	/** The binding as read off the core; null for an uncommitted start. */
	collected: CollectedBinding | null;
}

interface InFlight {
	binding: ManagedBinding;
	placement: TuiPlacement;
}

/** One connection's managed Codex agents. */
export class HcManagedAgents implements ConversationSource {
	private readonly agents = new Map<string, ManagedAgent>();
	private readonly inFlight = new Map<string, InFlight>();
	private collected: CollectedBindings = { bindings: [], unverified: [], unfinished: [] };
	/** Each binding's row address as last read. */
	private readonly rowAt = new Map<string, string>();
	private readonly changeListeners = new Set<(address: string) => void>();
	private readonly moveListeners = new Set<(from: string, to: string) => void>();
	private readonly offScope: () => void;
	private readonly offResolved: () => void;
	private readonly offLeases: () => void;
	/** Bindings being restarted here: their rows are kept while the old terminals go (§8.3). */
	private readonly restarting = new Set<string>();
	/** Bindings whose older generation's `pending` is being dropped (§21.2). */
	private readonly dropping = new Set<string>();
	/**
	 * Unfinished starts with a first message this client asked Codex about
	 * (§21.1): asking, found empty, or resting until then; `noTurn` when the
	 * last answer was that the thread has no turn yet.
	 */
	private readonly recovering = new Map<string, { state: 'asking' | 'empty' } | { state: 'rest'; until: number; noTurn: boolean }>();
	/** The one timer for a read of the core nothing on the core would prompt, and when it is due on the clock. */
	private wakeTimer: HostTimer | null = null;
	private wakeAt = Number.POSITIVE_INFINITY;
	/** Bindings whose TUI was refused for a Codex update (§8.3): their row offers Restart while the server runs. */
	private readonly updated = new Set<string>();
	private disposed = false;
	/** The connection's preflight while it runs; dropped with the connection ({@link forgetPreflight}). */
	private preflighting: Promise<void> | null = null;
	/** Moves when the connection goes, so a preflight asked on it is not kept for the next one. */
	private preflightGeneration = 0;

	constructor(private readonly options: HcManagedAgentsOptions) {
		this.offScope = options.scope.onIngested(() => this.sync());
		// A cold start reads the terminals before the scope (§7 rule 1): the bindings are read again once it moves.
		this.offResolved = options.scope.onResolved?.(() => this.sync()) ?? (() => undefined);
		this.offLeases = options.leases.on((bindingId) => {
			this.changedBinding(bindingId);
			// A lease that reached a new generation with an older `pending`, after its old server ended (§21.2).
			const binding = this.collected.bindings.find((each) => each.session.bindingId === bindingId);
			if (binding) this.dropOlderPending(binding);
		});
		this.sync();
	}

	get endpointId(): string {
		return this.options.endpointId;
	}

	get bootstrap(): HcManagedCodex {
		return this.options.bootstrap;
	}

	get leases(): HcLeaseStore {
		return this.options.leases;
	}

	/** The platform rule's answer for this client now (§8.1). */
	platformIssue(): string | null {
		return this.options.platformIssue();
	}

	/**
	 * The preflight of this connection (§8.1, §11.1): asked once it comes
	 * up, from the vault's folder on the agents' host, and again by every
	 * start of a server or a TUI. Nothing is asked where the platform rule
	 * says no.
	 */
	async checkPreflight(cwd: string): Promise<void> {
		if (this.disposed || this.platformIssue() !== null) return;
		if (this.preflighting) return this.preflighting;
		const generation = this.preflightGeneration;
		const current = (): boolean => !this.disposed && generation === this.preflightGeneration;
		const run = this.options.bootstrap.preflight(cwd, undefined, current).then(
			() => {
				if (current()) this.options.offerChanged?.();
			},
			() => undefined,
		);
		this.preflighting = run;
		void run.finally(() => {
			if (this.preflighting === run) this.preflighting = null;
		});
		return run;
	}

	/**
	 * What the platform rule reads moved (the hidden preview turned on or
	 * off while connected, §8.1): the bindings are read again under it now,
	 * not at the next terminal event, and whoever shows the offer is told.
	 */
	platformChanged(): void {
		if (this.disposed) return;
		this.sync();
		this.options.offerChanged?.();
	}

	/** The connection went: what its check found, or is still finding, is not the next one's. */
	forgetPreflight(): void {
		this.preflightGeneration++;
		this.preflighting = null;
		this.options.bootstrap.lastPreflight = null;
	}

	/**
	 * Whether "Codex (managed)" is on offer on this connection now (§8.1,
	 * §11.1). A read that finds the preflight not run while the connection
	 * is up asks it: the platform rule may have said no when the connection
	 * came up and yes since, as when the hidden preview is turned on in
	 * `data.json` while Obsidian runs. One check per connection; its answer
	 * calls `offerChanged`.
	 */
	offer(): ManagedOffer {
		const platform = this.platformIssue();
		if (platform !== null) return { state: 'refused', reason: platform };
		const checked = this.options.bootstrap.lastPreflight;
		if (checked) {
			return checked.ok
				? { state: 'offered', codex: checked.codex, version: checked.version, note: checked.note }
				: { state: 'failed', reason: checked.reason };
		}
		if (!this.preflighting && this.options.preflightCwd !== undefined && this.options.live?.() === true) {
			void this.checkPreflight(this.options.preflightCwd);
		}
		return this.preflighting ? { state: 'checking' } : { state: 'unchecked' };
	}

	/**
	 * Why "Codex (managed)" is not offered on this connection now (§11.1):
	 * the platform rule, then the connection's preflight, which must have
	 * passed; null when both hold.
	 */
	startIssue(): string | null {
		const offer = this.offer();
		switch (offer.state) {
			case 'offered':
				return null;
			case 'refused':
			case 'failed':
				return offer.reason;
			default:
				return PREFLIGHT_NOT_RUN;
		}
	}

	/** This client's scope key (§7 rule 1), or null: then no binding shows and nothing starts. */
	scopeKey(): string | null {
		return hcScopeKey(this.options.scope);
	}

	/** Hears a pane whose managed facts (status, owner, phase, availability) may have moved. */
	onChange(listener: (address: string) => void): () => void {
		this.changeListeners.add(listener);
		return () => this.changeListeners.delete(listener);
	}

	/** Hears a binding's row moving to a new address (§7 rule 8). */
	onMoved(listener: (from: string, to: string) => void): () => void {
		this.moveListeners.add(listener);
		return () => this.moveListeners.delete(listener);
	}

	/** This scope's bindings as last read. */
	bindings(): CollectedBindings {
		return this.collected;
	}

	/**
	 * The unfinished starts for Remove (§8.2), read off the terminals now
	 * rather than as the last read left them: a start whose grace ended
	 * since is listed even before the wake for it reads the core.
	 */
	unfinishedStarts(): CollectedBindings['unfinished'] {
		if (this.disposed) return [];
		return this.collect().unfinished;
	}

	private collect(): CollectedBindings {
		return collectManagedBindings(this.options.scope.terminals(), this.scopeKey(), this.options.endpointId, {
			platformIssue: this.platformIssue(),
			inFlight: new Set(this.inFlight.keys()),
			now: this.now(),
		});
	}

	/**
	 * The rows the scope's own rule does not make (§7 rule 2, §8.3), read off
	 * the terminals now: the App Server alone, "Terminal closed", while its
	 * TUI is gone; "App Server stopped" over whichever row is left once it
	 * ended. A binding's TUI stays a row where the binding started, also
	 * moved to another Herdr space, and a TUI started in another scope is
	 * never a row here (§7 rule 1).
	 */
	rows(): ManagedRow[] {
		const terminals = this.options.scope.terminals();
		const key = this.scopeKey();
		const collected = collectManagedBindings(terminals, key, this.options.endpointId, {
			platformIssue: this.platformIssue(),
		});
		const rows: ManagedRow[] = [];
		for (const terminal of terminals) {
			const codex = readCodexLabels(terminal.labels);
			if (codex?.role === 'tui' && codex.scope !== key) rows.push({ address: terminal.address, title: '', agentStatus: 'unknown', lay: 'drop' });
		}
		for (const binding of collected.bindings) {
			if (binding.serverRunning && binding.tui) rows.push({ address: binding.tui, title: '', agentStatus: 'unknown', lay: 'keep' });
			if (!binding.serverRunning) {
				rows.push({ address: binding.tui ?? binding.server, title: SERVER_STOPPED, agentStatus: 'unknown', serverStopped: true });
			} else if (!binding.tui) {
				rows.push({
					address: binding.server,
					title: TERMINAL_CLOSED,
					agentStatus: 'idle',
					...(this.updated.has(binding.session.bindingId) ? { canRestart: true } : {}),
				});
			}
		}
		return rows;
	}

	// ------------------------------------------------------------ starting ---

	/**
	 * Step 1 of a start (§21.1), with the platform rule first: the App
	 * Server, held here as an uncommitted start until the first message.
	 */
	async start(request: ManagedStartRequest, placement: TuiPlacement): Promise<ManagedStart> {
		const refused = this.platformIssue();
		if (refused) return { ok: false, reason: refused };
		const started = await this.options.bootstrap.start(request);
		if (started.ok) {
			this.inFlight.set(started.binding.session.bindingId, { binding: started.binding, placement });
			this.sync();
		}
		return started;
	}

	// ------------------------------------------------------------ panes ---

	/** The managed agent a pane is, or null for any other pane (and on a platform the rule refuses). */
	pane(address: string): ManagedPane | null {
		for (const [bindingId, flight] of this.inFlight) {
			if (flight.binding.server === address && !this.collected.bindings.some((b) => b.session.bindingId === bindingId)) {
				return { agent: this.agent(flight.binding), role: 'start', collected: null };
			}
		}
		const binding = this.collected.bindings.find((b) => (b.tui ?? b.server) === address);
		if (!binding) return null;
		return { agent: this.agent(binding), role: binding.tui ? 'tui' : 'server', collected: binding };
	}

	/**
	 * What the terminal view shows for this pane in place of a terminal, or
	 * null for one it attaches to. A row that is an App Server is never
	 * attached (§7 rule 2), whose output is no conversation: before the first
	 * message it says when the terminal opens (§21.1), alone while it runs
	 * that the terminal closed, and once it ended that Restart comes first.
	 */
	terminalPlaceholder(address: string): string | null {
		const pane = this.pane(address);
		if (pane?.role === 'start') return TERMINAL_OPENS_LATER;
		if (pane?.role !== 'server') return null;
		return pane.collected?.serverRunning === false ? SERVER_STOPPED_PROBLEM : TERMINAL_CLOSED_PLACEHOLDER;
	}

	/**
	 * Why a Codex terminal is no managed agent here (§6.1, §7 rule 7), or
	 * null when it is one, or runs no Codex. A terminal labelled with a
	 * binding that does not verify says why.
	 */
	unavailable(address: string): string | null {
		if (this.pane(address)) return null;
		const terminal = this.options.scope.terminal(address);
		if (!terminal) return null;
		const labelled = readCodexLabels(terminal.labels);
		if (labelled) {
			const platform = this.platformIssue();
			if (platform) return platform;
			const unverified = this.collected.unverified.find((entry) => entry.address === address);
			if (unverified) return `this pane runs managed Codex, but ${unverified.reason}`;
		}
		if (labelled || agentKindOf(terminal) === 'codex') return PLAIN_CODEX_REASON;
		return null;
	}

	/** What the session model reads of a managed pane: its thread, as `PaneSnapshot.thread` has it. */
	threadOf(address: string): PaneSnapshot['thread'] | null {
		const pane = this.pane(address);
		if (!pane) return null;
		const session = pane.agent.binding.session;
		return { key: threadKey(session.bindingId, session.sessionId), session: { ...session }, vocabulary: MANAGED_VOCABULARY };
	}

	/** The local copy of a pane's input lease, and whether the document has been read. */
	leaseOf(address: string): { lease: InputLease | null; read: boolean } | null {
		const pane = this.pane(address);
		if (!pane) return null;
		const lease = this.options.leases.lease(pane.agent.bindingId);
		return { lease: lease.lease(), read: lease.read() };
	}

	// ------------------------------------------------------------ input (§10.1) ---

	/** The pane's input state as the local copy has it; null for a pane that is no managed agent. */
	inputState(address: string): InputState | null {
		const pane = this.pane(address);
		if (!pane) return null;
		// An uncommitted start has no lease yet, and only this client knows it (§21.1).
		if (pane.role === 'start') return { owner: 'native', mine: true, pending: false, note: null };
		const lease = this.options.leases.lease(pane.agent.bindingId);
		return inputStateOf(lease.lease(), lease.read(), this.options.leases.client, pane.agent.inputNote);
	}

	/** Why the prompt box sends nothing now, or null (§10.1). */
	blockedReason(address: string): string | null {
		const pane = this.pane(address);
		if (!pane || pane.role === 'start') return null;
		if (pane.agent.switched) return THREAD_SWITCHED;
		const lease = this.options.leases.lease(pane.agent.bindingId);
		return inputBlocked(lease.lease(), lease.read(), this.options.leases.client);
	}

	/** Why the pane's queue waits (E7), or null. */
	queuePaused(address: string): string | null {
		const pane = this.pane(address);
		if (!pane || pane.role === 'start') return null;
		const lease = this.options.leases.lease(pane.agent.bindingId);
		return queuePausedBy(lease.lease(), lease.read(), this.options.leases.client);
	}

	/**
	 * E9: whether a Gjetr terminal tab's keystrokes reach `address`. A
	 * managed TUI's follow its binding's lease, read by its labels where the
	 * binding does not verify here, as where the platform rule hides it: the
	 * terminal surface respects the lease there too (§8.1). An App Server's
	 * never do (nothing is typed into it, §7 rule 2); any other terminal's
	 * always do.
	 */
	terminalInputOpen(address: string): boolean {
		const pane = this.pane(address);
		const labelled = pane ? null : this.labelled(address);
		if (!pane && !labelled) return true;
		if ((pane?.role ?? labelled?.role) !== 'tui') return false;
		const lease = this.options.leases.lease(pane?.agent.bindingId ?? labelled?.bindingId ?? '');
		return terminalInputOpen(lease.lease(), lease.read());
	}

	/** What the terminal strip says while {@link terminalInputOpen} keeps a managed TUI's keystrokes (E9), or null. */
	terminalInputClosed(address: string): string | null {
		if (this.terminalInputOpen(address)) return null;
		const bindingId = this.pane(address)?.agent.bindingId ?? this.labelled(address)?.bindingId;
		if (!bindingId || (this.pane(address)?.role ?? this.labelled(address)?.role) !== 'tui') return null;
		const lease = this.options.leases.lease(bindingId).lease();
		return lease?.holder === this.options.leases.client.clientId ? TERMINAL_INPUT_NATIVE : TERMINAL_INPUT_ELSEWHERE;
	}

	/** A terminal's managed labels, whether or not its binding verifies here. */
	private labelled(address: string): CodexLabels | null {
		return readCodexLabels(this.options.scope.terminal(address)?.labels);
	}

	/**
	 * E6: this client's explicit switch to `surface`, one versioned write;
	 * creates or repairs a missing entry (E8). Rejects with why the core did
	 * not take it.
	 */
	async take(address: string, surface: 'native' | 'terminal'): Promise<void> {
		const pane = this.pane(address);
		if (!pane) return;
		if (pane.role === 'start') {
			if (surface === 'terminal') throw new Error(TERMINAL_OPENS_LATER);
			return;
		}
		await this.takeFor(pane.agent, surface);
	}

	/** E6 for an agent at its generation now; resolves with the generation the core took it at, rejects as {@link take}. */
	private async takeFor(agent: ManagedAgent, surface: 'native' | 'terminal'): Promise<number> {
		const generation = agent.binding.session.generation;
		const write = await this.options.leases.lease(agent.bindingId).take(surface, generation, this.oldServersEnded(agent.bindingId, generation));
		if (write.status === 'rejected') throw new Error(INPUT_UNKNOWN);
		agent.clearInputNote();
		this.changedBinding(agent.bindingId);
		return generation;
	}

	/** Whether no server of the binding older than `generation` still runs, as the core last reported (§21.2). */
	private oldServersEnded(bindingId: string, generation: number): boolean {
		return !this.options.scope.terminals().some((terminal) => {
			const codex = readCodexLabels(terminal.labels);
			return codex?.bindingId === bindingId && codex.role === 'server' && (codex.generation ?? 0) < generation && terminal.state !== 'finished';
		});
	}

	/**
	 * "Open in terminal", steps 1 and 3 (§10.1): the input to the terminal,
	 * then the binding's TUI, started on the same thread when it is missing.
	 * Resolves with the TUI's address, or why there is none; null for a pane
	 * that is no managed agent, which opens as any other.
	 */
	async openTerminal(address: string): Promise<{ address: string } | { problem: string } | null> {
		const pane = this.pane(address);
		if (!pane) {
			// A managed TUI this client cannot show as one (§8.1): the input to the terminal is still one versioned write (E6).
			const labelled = this.labelled(address);
			if (labelled?.role !== 'tui') return null;
			await this.options.leases
				.lease(labelled.bindingId)
				.take('terminal', labelled.generation ?? 1)
				.catch(() => undefined);
			this.changedBinding(labelled.bindingId);
			return { address };
		}
		if (pane.role === 'start') return { problem: TERMINAL_OPENS_LATER };
		const binding = pane.agent.binding;
		// Step 1: an unreachable core still switches the tab to a TUI there is; E8 holds then. A restart seen while the
		// write was under way moved the binding past the generation it was written at: written again, once, at the new one.
		let taken: number | null = null;
		for (let tries = 0; tries < 2 && taken !== binding.session.generation; tries++) {
			taken = await this.takeFor(pane.agent, 'terminal').catch(() => null);
			if (taken === null) break;
		}
		if (binding.tui && this.options.scope.terminal(binding.tui)?.state !== 'finished') return { address: binding.tui };
		// No TUI is started past a lease the core did not move to its generation: the lease, the server and the TUI share one (§21.2).
		if (taken !== binding.session.generation) return { problem: TUI_NEEDS_INPUT };
		const collected = this.collected.bindings.find((each) => each.session.bindingId === pane.agent.bindingId);
		if (collected && !collected.serverRunning) return { problem: SERVER_STOPPED_PROBLEM };
		const started = await this.options.bootstrap.startTui(binding, this.placementOf(binding), taken);
		this.sync();
		if (!started.ok && started.reason === CODEX_UPDATED) this.markUpdated(binding.session.bindingId, true);
		return started.ok ? { address: started.address } : { problem: started.reason };
	}

	// ------------------------------------------------------------ recovery (§8.3) ---

	/**
	 * "Restart", once the App Server stopped: a new server generation on the
	 * same thread, and a new TUI (`HcManagedCodex.restart`). The agent then
	 * ends the old generation's intents and cards and reads the thread anew;
	 * the row moves to the new TUI (rule 8). Resolves with why it failed, or
	 * null.
	 */
	async restart(address: string): Promise<string | null> {
		const pane = this.pane(address);
		if (!pane || pane.role === 'start') return 'this pane is no managed agent with a thread';
		const agent = pane.agent;
		const bindingId = agent.bindingId;
		const before = agent.binding.session.generation;
		const placement = this.placementOf(agent.binding);
		this.restarting.add(bindingId);
		let result;
		try {
			result = await this.options.bootstrap.restart(agent.binding, placement);
		} finally {
			this.restarting.delete(bindingId);
		}
		// "Codex updated" is over once a new generation runs; a restart refused before it began leaves it on the row.
		if (agent.binding.session.generation !== before) {
			this.markUpdated(bindingId, false);
			agent.generationChanged(before);
		}
		this.sync();
		if (!result.ok) return result.reason;
		return result.tui.ok ? null : result.tui.reason;
	}

	/** Sets or clears a binding's "Codex updated" flag, and lays the rows anew when it moved. */
	private markUpdated(bindingId: string, updated: boolean): void {
		if (this.updated.has(bindingId) === updated) return;
		if (updated) this.updated.add(bindingId);
		else this.updated.delete(bindingId);
		this.options.scope.managedRowsChanged?.();
		this.changedBinding(bindingId);
	}

	/** {@link restart}, as the actions ask it. */
	restartAgent(address: string): Promise<string | null> {
		return this.restart(address);
	}

	/** {@link terminate}, as the actions ask it. */
	terminateAgent(address: string): Promise<boolean> {
		return this.terminate(address);
	}

	/**
	 * "Terminate agent" (§8.3): Stop of a running turn, then the TUI, the
	 * App Server and the binding's lease. The thread stays in Codex's
	 * history. False for a pane that is no managed agent.
	 */
	async terminate(address: string): Promise<boolean> {
		const pane = this.pane(address);
		if (!pane) return false;
		const agent = pane.agent;
		const bindingId = agent.bindingId;
		if (pane.role === 'start') {
			this.inFlight.delete(bindingId);
			await this.options.bootstrap.abort(agent.binding, agent.firstIntentId);
		} else {
			await this.options.bootstrap.terminate(agent.binding, agent.runningTurnId() ? async () => void (await agent.interrupt()) : undefined);
		}
		agent.dispose();
		this.agents.delete(bindingId);
		this.rowAt.delete(bindingId);
		this.updated.delete(bindingId);
		this.sync();
		return true;
	}

	// ------------------------------------------------------------ the thread source ---

	/** Opens a binding's conversation for a session model (§6.1): the binding's one agent. */
	open(target: ConversationTarget, changed: (change: ConversationChange) => void): Conversation {
		if (target.via !== 'thread') throw new Error('The managed agents read only thread targets');
		const bindingId = target.session.bindingId;
		const known =
			this.agents.get(bindingId)?.binding ??
			this.inFlight.get(bindingId)?.binding ??
			this.collected.bindings.find((b) => b.session.bindingId === bindingId);
		const agent = this.agent(known ?? { session: { ...target.session }, socket: '', codex: { path: '', version: '' }, server: null, tui: null });
		return agent.open(changed);
	}

	/** The binding's agent, made on first use. */
	agent(binding: ManagedBinding): ManagedAgent {
		const bindingId = binding.session.bindingId;
		const known = this.agents.get(bindingId);
		if (known) return known;
		const flight = this.inFlight.get(bindingId);
		const agent = new ManagedAgent(binding, {
			clientId: this.options.leases.client.clientId,
			clientVersion: this.options.clientVersion,
			channel: (current) => this.options.channel(current),
			lease: this.options.leases.lease(bindingId),
			...(flight
				? {
						cwd: flight.placement.cwd,
						firstTurn: {
							committed: async (committing, threadId) => {
								let ok = false;
								try {
									const result = await this.options.bootstrap.afterFirstTurn(committing, threadId, flight.placement);
									ok = result.commit.ok;
									if (ok) this.inFlight.delete(bindingId);
									this.sync();
									return ok ? null : (result.commit.reason ?? null);
								} finally {
									// Owed: written again by itself, since a quiet core may never give a read to write it from.
									if (!ok) this.wakeBy(this.now() + COMMIT_RETRY_MS);
								}
							},
							abort: async (aborting, intentId) => {
								this.inFlight.delete(bindingId);
								await this.options.bootstrap.abort(aborting, intentId);
								this.sync();
							},
							marked: (marking, threadId) => this.options.bootstrap.mark(marking, threadId),
						},
					}
				: {}),
			changed: () => this.changedBinding(bindingId),
			...this.options.agentOptions,
		});
		this.agents.set(bindingId, agent);
		return agent;
	}

	/** Where a binding's TUI goes: the App Server's folder, in this client's space. */
	placementOf(binding: ManagedBinding): TuiPlacement {
		const flight = this.inFlight.get(binding.session.bindingId);
		if (flight) return flight.placement;
		const server = binding.server ? this.options.scope.terminal(binding.server) : undefined;
		const space = this.options.scope.space;
		return { cwd: server?.cwd ?? '/', space: space ? { id: space.id } : null };
	}

	// ------------------------------------------------------------ keeping up ---

	/** Reads the bindings again, updates each agent's addresses, and says what moved. */
	sync(): void {
		if (this.disposed) return;
		const before = new Set(this.collected.bindings.map((binding) => binding.session.bindingId));
		const startsBefore = startsKey(this.collected);
		this.collected = this.collect();
		const changed = new Set<string>();
		// A binding that came or went with this read is news to whoever reads its panes, with or without an agent.
		const after = new Set(this.collected.bindings.map((binding) => binding.session.bindingId));
		for (const bindingId of before) if (!after.has(bindingId)) changed.add(bindingId);
		for (const bindingId of after) if (!before.has(bindingId)) changed.add(bindingId);
		const rows = new Map<string, string>();
		for (const [bindingId, flight] of [...this.inFlight]) {
			const agent = this.agents.get(bindingId);
			// Another window committed this start while this one could not tell whether its first turn started (§21.1).
			const published = this.collected.bindings.find((binding) => binding.session.bindingId === bindingId);
			if (published && agent?.committedElsewhere(published.session.sessionId)) {
				this.inFlight.delete(bindingId);
				changed.add(bindingId);
				continue;
			}
			if (flight.binding.server) rows.set(bindingId, flight.binding.server);
			// A first turn that ran while herdr-core did not take its thread label: written now, if it takes it (§21.1).
			void agent?.retryCommit();
		}
		for (const binding of this.collected.bindings) {
			const bindingId = binding.session.bindingId;
			rows.set(bindingId, binding.tui ?? binding.server);
			const agent = this.agents.get(bindingId);
			if (agent && !this.restarting.has(bindingId)) {
				if (this.adopt(agent, binding)) changed.add(bindingId);
				agent.setServerRunning(binding.serverRunning);
			}
		}
		// A binding being restarted keeps its row while its terminals change hands: one move, at the end.
		for (const bindingId of this.restarting) {
			const kept = this.rowAt.get(bindingId);
			if (kept !== undefined) rows.set(bindingId, kept);
		}
		for (const [bindingId, to] of rows) {
			const from = this.rowAt.get(bindingId);
			if (from !== undefined && from !== to) {
				for (const listener of [...this.moveListeners]) listener(from, to);
				changed.add(bindingId);
			}
			this.rowAt.set(bindingId, to);
		}
		// A binding missing from this read keeps its last address, with no time window (rule 8): a restart from
		// another window can empty the inventory for a moment, and the row it comes back at is a move from there.
		// Only a binding ended here, or the connection's end, forgets it.
		for (const bindingId of changed) this.changedBinding(bindingId);
		for (const start of this.collected.unfinished) this.recover(start);
		for (const binding of this.collected.bindings) this.dropOlderPending(binding);
		// Another window's start still in its grace is read again when the grace ends: a quiet core sends nothing then.
		if (this.collected.graceEnds !== undefined) this.wakeBy(this.collected.graceEnds);
		if (startsKey(this.collected) !== startsBefore) this.options.startsChanged?.();
	}

	/**
	 * A read of the core at `at` on the clock, for what nothing on the core
	 * would prompt: a grace ending, a rest over, a refused write to try
	 * again. One timer, kept for the earliest time asked; each read asks
	 * again for what it still waits on.
	 */
	private wakeBy(at: number): void {
		if (this.disposed || at >= this.wakeAt) return;
		clearTimer(this.wakeTimer);
		this.wakeAt = at;
		const due = Math.max(0, at - this.now());
		this.wakeTimer = setTimer(() => {
			this.wakeTimer = null;
			this.wakeAt = Number.POSITIVE_INFINITY;
			this.sync();
		}, this.options.wakeDelay?.(due) ?? due);
	}

	/**
	 * §21.2: a `pending` of an older generation goes once that generation's
	 * servers are confirmed ended in hc (finished, or removed), however the
	 * lease reached the new one: a restart whose old server was not yet
	 * confirmed ended, or a take-over on the new generation while it ran.
	 */
	private dropOlderPending(binding: CollectedBinding): void {
		const bindingId = binding.session.bindingId;
		const generation = binding.session.generation;
		const lease = this.options.leases.lease(bindingId).lease();
		if (!lease?.pending || lease.generation !== generation || lease.pending.generation >= generation) return;
		if (this.dropping.has(bindingId) || this.restarting.has(bindingId) || !this.oldServersEnded(bindingId, generation)) return;
		this.dropping.add(bindingId);
		void this.options.leases
			.lease(bindingId)
			.dropOlderPending(generation)
			.then(
				(write) => write.status === 'rejected',
				() => true,
			)
			.then((refused) => {
				this.dropping.delete(bindingId);
				// A core that did not take it now gets asked again by itself: no other event may come to ask from.
				if (refused) this.wakeBy(this.now() + DROP_RETRY_MS);
			});
	}

	/**
	 * An unfinished start whose first message went (§21.1): its thread is on
	 * its server (`gjetr.codex.first`), and the client that started it is
	 * gone with the commit it owed, or never learnt whether its turn started.
	 * Codex's word that the thread has a turn commits it here, as that client
	 * would have: the thread label, the lease where there is none, and the
	 * TUI. No answer is asked again after a rest, and so is a first "no
	 * turn": the probe may have come between the thread's mark and the first
	 * turn's request. A second "no turn", a rest later, leaves it for Remove.
	 * Nothing is ever started anew.
	 */
	private recover(start: UnfinishedStart): void {
		const threadId = start.first;
		const bindingId = start.bindingId;
		// Where the platform rule says no, nothing is published and no TUI started from here (§8.1).
		if (!threadId || this.inFlight.has(bindingId) || this.platformIssue() !== null) return;
		const known = this.recovering.get(bindingId);
		if (known?.state === 'rest' && known.until > this.now()) {
			this.wakeBy(known.until);
			return;
		}
		if (known && known.state !== 'rest') return;
		const saidNoTurn = known?.state === 'rest' && known.noTurn;
		const terminal = this.options.scope.terminal(start.address);
		const codex = readCodexLabels(terminal?.labels);
		if (!terminal || terminal.state === 'finished' || !codex?.scope || !codex.socket || !codex.bin || !codex.version || codex.generation === null) return;
		const binding: ManagedBinding = {
			session: { agent: MANAGED_AGENT, endpointId: this.options.endpointId, scope: codex.scope, bindingId, sessionId: '', generation: codex.generation },
			socket: codex.socket,
			codex: { path: codex.bin, version: codex.version },
			server: start.address,
			tui: null,
		};
		this.recovering.set(bindingId, { state: 'asking' });
		const rest = (noTurn = false): void => {
			const until = this.now() + RECOVER_REST_MS;
			this.recovering.set(bindingId, { state: 'rest', until, noTurn });
			this.wakeBy(until);
		};
		const delay = this.options.agentOptions?.reconnectDelay;
		void probeFirstTurn({
			channel: () => this.options.channel(binding),
			threadId,
			clientVersion: this.options.clientVersion,
			...(delay ? { delay } : {}),
			over: () => this.disposed,
		})
			.then(async (probed) => {
				if (this.disposed) return;
				// The rule moved while Codex was asked: this client publishes nothing (§8.1).
				if (this.platformIssue() !== null) return void this.recovering.delete(bindingId);
				if (probed === 'no') return saidNoTurn ? void this.recovering.set(bindingId, { state: 'empty' }) : rest(true);
				if (probed === 'unknown') return rest();
				const result = await this.options.bootstrap.afterFirstTurn(binding, threadId, this.placementOf(binding));
				if (result.commit.ok) this.recovering.delete(bindingId);
				else rest();
				this.sync();
			})
			.catch(() => rest());
	}

	private now(): number {
		return this.options.now?.() ?? Date.now();
	}

	/**
	 * Takes what the core says of a binding into the agent's copy; true when
	 * anything moved. A newer generation is another client's restart (§8.3):
	 * the agent goes over to it as after its own.
	 */
	private adopt(agent: ManagedAgent, from: CollectedBinding): boolean {
		const into = agent.binding;
		let moved = false;
		const before = into.session.generation;
		if (into.server !== from.server || into.tui !== from.tui) {
			into.server = from.server;
			into.tui = from.tui;
			moved = true;
		}
		if (!into.session.sessionId && from.session.sessionId) {
			into.session.sessionId = from.session.sessionId;
			moved = true;
		}
		if (into.socket !== from.socket || into.codex.path !== from.codex.path || into.codex.version !== from.codex.version) {
			into.socket = from.socket;
			into.codex = { ...from.codex };
			moved = true;
		}
		if (from.session.generation > before) {
			into.session.generation = from.session.generation;
			agent.generationChanged(before);
			this.markUpdated(agent.bindingId, false);
			moved = true;
		}
		return moved;
	}

	private changedBinding(bindingId: string): void {
		const addresses = new Set<string>();
		const row = this.rowAt.get(bindingId);
		if (row) addresses.add(row);
		const binding = this.agents.get(bindingId)?.binding;
		if (binding?.server) addresses.add(binding.server);
		if (binding?.tui) addresses.add(binding.tui);
		// Its terminals by their labels too: a TUI whose binding does not verify here still has its gate (E9).
		for (const terminal of this.options.scope.terminals()) {
			if (readCodexLabels(terminal.labels)?.bindingId === bindingId) addresses.add(terminal.address);
		}
		for (const address of addresses) for (const listener of [...this.changeListeners]) listener(address);
	}

	/** The name a binding's TUI has (§21.1). */
	tuiName(bindingId: string): string {
		return tuiTerminalName(bindingId);
	}

	/** Lets every agent go: the connection is retired. Nothing on the core is stopped. */
	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		clearTimer(this.wakeTimer);
		this.wakeTimer = null;
		this.offScope();
		this.offResolved();
		this.offLeases();
		for (const agent of this.agents.values()) agent.dispose();
		this.agents.clear();
		this.changeListeners.clear();
		this.moveListeners.clear();
	}
}

export { MANAGED_UNAVAILABLE };

/** What the settings list for Remove, as one value to compare reads by. */
function startsKey(collected: CollectedBindings): string {
	return collected.unfinished.map((start) => start.address).join('\n');
}

/** Each connection's managed agents, by its scope: what the kind and the plugin look up. */
const registries = new WeakMap<object, HcManagedAgents>();

export function registerManagedAgents(scope: object, agents: HcManagedAgents): void {
	registries.get(scope)?.dispose();
	registries.set(scope, agents);
}

/** The managed agents of the connection whose scope this is, or null for any other scope. */
export function managedAgentsOf(scope: object | null | undefined): HcManagedAgents | null {
	return scope ? (registries.get(scope) ?? null) : null;
}
