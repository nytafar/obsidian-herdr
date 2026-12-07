/**
 * The herdr-core scope (ADR-0005): the vault's agent terminals on one core,
 * as the same rows and the same `added` / `changed` / `removed` /
 * `workspaceResolved` events the herdr workspace scope gives, so the list,
 * the notifier and the status bar read either the same way.
 *
 * Fed by the client's subscription in wire order: {@link reset} with the
 * subscribe snapshot (and every `missed`), {@link ingest} with each event,
 * and {@link setSpaces} with the `herdr-app` document's spaces. Until the
 * spaces have been read once the scope is unresolved, so a vault matched by
 * space name never flashes its cwd fallback first.
 *
 * Rows are recomputed from the store on every change and diffed, so only a
 * renderable difference emits (PRD N4): `foreground` polls arrive about twice
 * a second and almost never move a row.
 *
 * No I/O, no Obsidian.
 */

import {
	relevantDiff,
	type PaneState,
	type ResolutionMethod,
	type ScopeEventMap,
	type Unsubscribe,
} from '../herdr/scope';
import type { ConnectionScope } from '../connection';
import { isManagedServer, LABEL_CODEX_NAME } from '../codex/managed';
import {
	controlledOf,
	cwdOf,
	isPinned,
	inHcScope,
	nameHcRow,
	resolveHcScope,
	spaceTabLabels,
	tabPlacements,
	TerminalStore,
	toHcPaneState,
	type HcScopeResolution,
	type TabPlacement,
	type HcSpace,
	type HcTerminal,
} from './model';
import type { HcEvent } from './streams';

/** See {@link HcScope.onIngested}. */
export type IngestListener = (address: string | null, type: string) => void;

export interface HcScopeOptions {
	/** The runtime's space override (id or name); empty resolves. */
	space: string;
	/** This vault's path on this machine. */
	vaultPath: string;
	/** Compared against space names. */
	vaultName: string;
	/** The vault's path on the remote host, preferred for the cwd rule on `ssh`. */
	remoteVaultPath?: string;
}

/**
 * A managed Codex binding's row where the scope's own rule does not make it
 * (spec 0.12.0, §7 rule 2): its App Server alone while its TUI is gone, or a
 * state the row says over its TUI's.
 */
export interface ManagedRow {
	/** The row's address: the TUI's, else the App Server's. */
	address: string;
	/** What the row says it is: "Terminal closed", "App Server stopped". */
	title: string;
	/** The status the row shows where hc's says nothing of the thread. */
	agentStatus: PaneState['agentStatus'];
	/** The App Server stopped: the row offers "Restart" (§8.3). */
	serverStopped?: boolean;
	/** Codex was updated under a running App Server: the row offers "Restart" for the new version (§8.3). */
	canRestart?: boolean;
	/** The agent's terminal name, where the row's own terminal has another (the App Server's). */
	terminalName?: string;
	/** The thread's name as the App Server's label last heard it, where the row's title does not say one. */
	sessionName?: string;
	/**
	 * How the row is laid: `state` (the default) puts the title and flags
	 * over the row; `keep` is a binding's TUI, a row as the scope's own rule
	 * would make it, kept here where the binding started when that rule
	 * leaves it out (moved to another Herdr space, §7 rule 1); `drop` is a
	 * TUI of a binding started in another scope, which is never a row here,
	 * least of all a plain Codex one whose close stops only the TUI.
	 */
	lay?: 'state' | 'keep' | 'drop';
}

export class HcScope implements ConnectionScope {
	private readonly store = new TerminalStore();
	/** Whether a snapshot has listed the core's terminals: before it, a record missing says nothing. */
	private listed = false;
	private rows = new Map<string, PaneState>();
	private spaces: HcSpace[] | null = null;
	/** Each terminal's tab in the `herdr-app` layout, from {@link spaces}. */
	private placements = new Map<string, TabPlacement>();
	/** Why the `herdr-app` document could not be read, while no read has succeeded since. */
	private spacesError: string | null = null;
	private resolution: HcScopeResolution = { kind: 'none', method: 'none' };
	private statusSeq = 0;
	private readonly handlers = new Map<string, Set<(...args: never) => void>>();
	private readonly docListeners = new Set<() => void>();
	private readonly tabListeners = new Set<() => void>();
	private readonly ingestListeners = new Set<IngestListener>();
	private readonly resolvedListeners = new Set<() => void>();

	/**
	 * The core's version from its last `hello`, null until the kind has said:
	 * what a controlled agent's start reads to decide on `keep` and the resume
	 * report (ADR-0021).
	 */
	coreVersion: string | null = null;

	/**
	 * The managed Codex rows of this scope (spec 0.12.0, §7 rule 2), asked on
	 * every reconcile; set by the kind once the connection's agents exist.
	 */
	managedRows: (() => readonly ManagedRow[]) | null = null;

	constructor(private readonly options: HcScopeOptions) {}

	/** The space id, or the vault root in cwd mode; null while unresolved. */
	get workspaceId(): string | null {
		if (this.resolution.kind === 'space') return this.resolution.id;
		if (this.resolution.kind === 'cwd') return this.resolution.root;
		return null;
	}

	get workspaceLabel(): string | null {
		if (this.resolution.kind === 'space') return this.resolution.name;
		if (this.resolution.kind === 'cwd') return `terminals under ${this.resolution.root}`;
		return null;
	}

	get method(): ResolutionMethod {
		return this.resolution.method;
	}

	/** The resolved space, for labelling terminals the plugin starts; null in cwd mode. */
	get space(): { id: string; name: string | null } | null {
		return this.resolution.kind === 'space'
			? { id: this.resolution.id, name: this.resolution.name }
			: null;
	}

	/** Whether the `herdr-app` document has been read (or found missing) once. */
	get spacesLoaded(): boolean {
		return this.spaces !== null;
	}

	/**
	 * The runtime's space setting when the document has no such space, by id
	 * or by name; null otherwise. The scope shows nothing then, and starts
	 * nothing, rather than taking the setting for an id (G1).
	 */
	get missingBinding(): string | null {
		return this.resolution.kind === 'missing' ? this.resolution.binding : null;
	}

	/** The last failed read of the `herdr-app` document, until one succeeds. */
	get spacesReadError(): string | null {
		return this.spacesError;
	}

	get size(): number {
		return this.rows.size;
	}

	list(): PaneState[] {
		return [...this.rows.values()];
	}

	get(paneId: string): PaneState | undefined {
		return this.rows.get(paneId);
	}

	/**
	 * Which face of a controlled agent the terminal runs, off its record:
	 * null for one that is none or that the core does not have, undefined
	 * before the first snapshot.
	 */
	controlledFace(paneId: string): 'stream' | 'tui' | null | undefined {
		const record = this.store.get(paneId);
		if (!record) return this.listed ? null : undefined;
		return controlledOf(record)?.view ?? null;
	}

	/** The raw record behind a row, or any terminal on the core. */
	terminal(address: string): HcTerminal | undefined {
		return this.store.get(address);
	}

	/** Every terminal on the core, in scope or not, as last reported. */
	terminals(): HcTerminal[] {
		return this.store.all();
	}

	/**
	 * Names of every live terminal on the core, and the terminal names managed
	 * Codex agents keep on their App Servers for a TUI that is closed now: a
	 * new agent must not reuse any.
	 */
	agentNames(): Set<string> {
		const names = new Set<string>();
		for (const terminal of this.store.all()) {
			if (terminal.state === 'finished') continue;
			if (terminal.name) names.add(terminal.name);
			const kept = isManagedServer(terminal.labels) ? terminal.labels[LABEL_CODEX_NAME] : undefined;
			if (kept) names.add(kept);
		}
		return names;
	}

	/** Pinned rows, via the shared `herdr.pinned` label, in list order. */
	pinnedPaneIds(): string[] {
		return this.list()
			.filter((row) => row.pinned === true)
			.map((row) => row.paneId);
	}

	/** Tab id to label for the resolved space (herdr-app tabs). */
	tabLabels(): Map<string, string> {
		if (this.resolution.kind !== 'space' || !this.spaces) return new Map();
		const id = this.resolution.id;
		return spaceTabLabels(this.spaces.find((space) => space.id === id) ?? null);
	}

	/** Snapshot (subscribe reply or `missed`): replaces every terminal. */
	reset(seq: number, terminals: readonly unknown[]): void {
		this.listed = true;
		this.store.reset(seq, terminals);
		this.reconcile();
		this.emitIngested(null, 'snapshot');
	}

	/** One event from the stream, in order. */
	ingest(event: HcEvent): void {
		if (event.type === 'doc') {
			const name = (event.data as { name?: unknown } | null)?.name;
			if (name === 'herdr-app') for (const listener of [...this.docListeners]) listener();
			return;
		}
		if (!this.store.apply(event)) return;
		this.reconcile();
		if (event.terminal) this.emitIngested(event.terminal, event.type);
	}

	/**
	 * Every change to a terminal's record, once the store holds it and the
	 * rows have been reconciled: the event's terminal and type, or a null
	 * address and `snapshot` when every terminal was replaced at once. For
	 * readers of what the rows leave out — the session label and the
	 * foreground pid (`./sessionWatcher.ts`), and what kicks a transcript read
	 * (`./transcriptSource.ts`) — which must see the record as the event left
	 * it.
	 */
	onIngested(listener: IngestListener): Unsubscribe {
		this.ingestListeners.add(listener);
		return () => this.ingestListeners.delete(listener);
	}

	private emitIngested(address: string | null, type: string): void {
		for (const listener of [...this.ingestListeners]) {
			try {
				listener(address, type);
			} catch {
				// One bad subscriber must not stop the others or the event stream.
			}
		}
	}

	/**
	 * Called once a reconcile moved the scope's resolution, after its rows
	 * and events: what reads the terminals by this client's scope key (the
	 * managed bindings, spec 0.12.0, §7 rule 1) reads them again. On a cold
	 * start the terminals' snapshot comes before the `herdr-app` document,
	 * and no terminal event need follow.
	 */
	onResolved(listener: () => void): Unsubscribe {
		this.resolvedListeners.add(listener);
		return () => this.resolvedListeners.delete(listener);
	}

	/** Called when the `herdr-app` document changed and should be read again. */
	onDocChanged(listener: () => void): Unsubscribe {
		this.docListeners.add(listener);
		return () => this.docListeners.delete(listener);
	}

	/** The `herdr-app` spaces, or an empty list when the core has none. */
	setSpaces(spaces: readonly HcSpace[]): void {
		this.spaces = [...spaces];
		this.placements = tabPlacements(this.spaces);
		this.spacesError = null;
		this.reconcile();
		// Tab names may have moved without the resolution moving.
		this.emitTabLabelsChanged();
	}

	/**
	 * The `herdr-app` document could not be read. Not the same as no spaces:
	 * spaces read before are kept, and a scope that has none stays unresolved
	 * rather than falling back to the cwd rule, which would show other rows and
	 * start agents outside every space (G2).
	 */
	setSpacesError(message: string): void {
		this.spacesError = message;
	}

	/** Takes a terminal out at once, for an answer that says it is gone. */
	forget(paneId: string): void {
		this.store.delete(paneId);
		this.reconcile();
		this.emitIngested(paneId, 'removed');
	}

	/** The managed rows moved without a terminal event (a flag the registry holds): lays them anew. */
	managedRowsChanged(): void {
		this.reconcile();
	}

	/** herdr-core announces every change, so there is nothing to poll. */
	refresh(): Promise<void> {
		return Promise.resolve();
	}

	on<K extends keyof ScopeEventMap>(type: K, handler: (...args: ScopeEventMap[K]) => void): Unsubscribe {
		let set = this.handlers.get(type);
		if (!set) {
			set = new Set();
			this.handlers.set(type, set);
		}
		const stored = handler as unknown as (...args: never) => void;
		set.add(stored);
		return () => {
			this.handlers.get(type)?.delete(stored);
		};
	}

	/** Tab names may have moved: `HcTabLabels` subscribes here. */
	onTabLabelsChanged(listener: () => void): Unsubscribe {
		this.tabListeners.add(listener);
		return () => this.tabListeners.delete(listener);
	}

	private emitTabLabelsChanged(): void {
		for (const listener of [...this.tabListeners]) {
			try {
				listener();
			} catch {
				// One bad subscriber must not stop the others.
			}
		}
	}

	private reconcile(): void {
		const previous = this.resolution;
		this.resolution = this.spaces
			? resolveHcScope(this.spaces, {
					space: this.options.space,
					vaultName: this.options.vaultName,
					root: this.options.remoteVaultPath?.trim() || this.options.vaultPath,
					terminalCwd: (address) => {
						const terminal = this.store.get(address);
						return terminal ? cwdOf(terminal) : undefined;
					},
				})
			: { kind: 'none', method: 'none' };
		const resolved = !sameResolution(previous, this.resolution);
		const scopeId = this.workspaceId ?? '';

		const next = new Map<string, PaneState>();
		for (const terminal of this.store.all()) {
			if (!inHcScope(terminal, this.resolution)) continue;
			const old = this.rows.get(terminal.address);
			const row = toHcPaneState(terminal, scopeId, old?.statusChangedSeq ?? 0, this.placements.get(terminal.address));
			if (!row) continue;
			if (old && old.agentStatus !== row.agentStatus) row.statusChangedSeq = ++this.statusSeq;
			next.set(row.paneId, row);
		}
		this.addManagedRows(next, scopeId);
		const before = this.rows;
		this.rows = next;
		if (resolved) this.emit('workspaceResolved', this.workspaceId, this.method);
		for (const [paneId, row] of before) {
			if (!next.has(paneId)) this.emit('removed', row);
		}
		for (const [paneId, row] of next) {
			const old = before.get(paneId);
			if (!old) this.emit('added', row);
			else if (
				relevantDiff(old, row).length > 0 ||
				old.pinned !== row.pinned ||
				old.controlled?.sessionId !== row.controlled?.sessionId ||
				old.controlled?.view !== row.controlled?.view ||
				old.serverStopped !== row.serverStopped ||
				old.canRestart !== row.canRestart
			) {
				this.emit('changed', paneId, old, row);
			}
		}
		if (resolved) {
			for (const listener of [...this.resolvedListeners]) {
				try {
					listener();
				} catch {
					// One bad subscriber must not stop the others.
				}
			}
		}
	}

	/** Lays the managed rows over `next`: an App Server standing for its row, a state over a TUI's (§7 rule 2). */
	private addManagedRows(next: Map<string, PaneState>, scopeId: string): void {
		let managed: readonly ManagedRow[];
		try {
			managed = this.managedRows?.() ?? [];
		} catch {
			return;
		}
		for (const managedRow of managed) {
			if (managedRow.lay === 'drop') {
				next.delete(managedRow.address);
				continue;
			}
			const terminal = this.store.get(managedRow.address);
			if (!terminal) continue;
			const old = this.rows.get(managedRow.address);
			if (managedRow.lay === 'keep') {
				const shown = next.get(managedRow.address);
				if (shown) {
					managedNames(shown, managedRow, this.placements.get(managedRow.address));
					continue;
				}
				const kept = toHcPaneState(terminal, scopeId, old?.statusChangedSeq ?? 0, this.placements.get(terminal.address));
				if (!kept) continue;
				managedNames(kept, managedRow, this.placements.get(managedRow.address));
				if (old && old.agentStatus !== kept.agentStatus) kept.statusChangedSeq = ++this.statusSeq;
				next.set(kept.paneId, kept);
				continue;
			}
			const row: PaneState = next.get(managedRow.address) ?? {
				paneId: terminal.address,
				workspaceId: scopeId,
				tabId: '',
				agent: 'codex',
				name: terminal.name ?? '',
				terminalName: terminal.name ?? '',
				agentStatus: managedRow.agentStatus,
				title: '',
				label: '',
				cwd: cwdOf(terminal),
				focused: false,
				tokens: {},
				statusChangedSeq: old?.statusChangedSeq ?? 0,
				pinned: isPinned(terminal),
			};
			row.title = managedRow.title;
			row.renamable = true;
			managedNames(row, managedRow, this.placements.get(managedRow.address));
			if (managedRow.serverStopped) row.serverStopped = true;
			if (managedRow.canRestart) row.canRestart = true;
			if (!next.has(row.paneId) && old && old.agentStatus !== row.agentStatus) row.statusChangedSeq = ++this.statusSeq;
			next.set(row.paneId, row);
		}
	}

	private emit<K extends keyof ScopeEventMap>(type: K, ...args: ScopeEventMap[K]): void {
		const set = this.handlers.get(type);
		if (!set) return;
		for (const handler of [...set]) {
			try {
				(handler as unknown as (...rest: ScopeEventMap[K]) => void)(...args);
			} catch {
				// One bad subscriber must not stop the others or the event stream.
			}
		}
	}
}

/**
 * A managed row's names: the TUI's title names the thread when it runs; the
 * server's label does where it does not (the App Server alone, a TUI not
 * titled yet), and the binding's terminal name stands for the App Server's.
 */
function managedNames(row: PaneState, managed: ManagedRow, tab: TabPlacement | undefined): void {
	nameHcRow(row, {
		tabName: tab?.alone ? tab.name : '',
		sessionName: row.sessionName ?? managed.sessionName ?? null,
		terminalName: managed.terminalName ?? row.terminalName ?? null,
	});
}

function sameResolution(a: HcScopeResolution, b: HcScopeResolution): boolean {
	if (a.kind !== b.kind || a.method !== b.method) return false;
	if (a.kind === 'space' && b.kind === 'space') return a.id === b.id && a.name === b.name;
	if (a.kind === 'cwd' && b.kind === 'cwd') return a.root === b.root;
	if (a.kind === 'missing' && b.kind === 'missing') return a.binding === b.binding;
	return true;
}
