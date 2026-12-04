/**
 * The agent list's last-known rows, per runtime, on this device (0.11.0).
 *
 * Every Obsidian start used to open an empty list for as long as the
 * connection took: SSH setup and three round trips on a remote herdr-core.
 * The list now paints what it showed last time at once, drawn as not yet live,
 * and replaces it with the first resolved scope; a row that is gone by then
 * simply is not in the scope's rows and disappears with the repaint.
 *
 * The rows are a fact about this device's last look, so they sit in Obsidian's
 * per-vault local storage, never in `data.json` (ADR-0015's machine scope): a
 * synced vault must not carry one desktop's rows to another.
 *
 * Kept small on purpose: what moves by the second (the cache countdown tokens,
 * focus, the status stamp) is left out, since a cached row is a placeholder
 * until the live one arrives. Pure apart from the injected store and timers,
 * and nothing here needs Node, so the mobile half could read it too.
 */

import type { PaneState } from '../herdr/scope';
import type { AgentStatus } from '../herdr/types.gen';
import type { RuntimeConfig } from '../runtimes';

export const ROW_CACHE_KEY = 'gjetr-agent-rows';
/** Writes are coalesced: a burst of status changes is one write. */
export const ROW_CACHE_SAVE_MS = 1000;
/** Rows kept per runtime; a list is tens of rows, this only bounds a runaway. */
export const ROW_CACHE_MAX_ROWS = 200;

/** Obsidian's per-vault, per-device storage: `App` in the plugin, a map in a test. */
export interface RowCacheStore {
	loadLocalStorage(key: string): unknown;
	saveLocalStorage(key: string, value: unknown): void;
}

export interface RowCacheTimers {
	set(callback: () => void, ms: number): unknown;
	clear(handle: unknown): void;
}

/** What one runtime's list showed when it was last live. */
export interface CachedList {
	rows: PaneState[];
	/** Tab id to label, for grouping by tab. */
	tabLabels: Record<string, string>;
	/** What the runtime connected to then ({@link runtimeConnectionKey}); absent where the id says it (a phone's host). */
	connection?: string;
}

/**
 * What a runtime connects to and scopes its list by: its kind, target, host,
 * binary, socket, remote vault path and workspace. Rows kept under a runtime
 * id are another machine's once one of these is edited, and would open the
 * wrong pane there.
 */
export function runtimeConnectionKey(
	runtime: Pick<RuntimeConfig, 'kind' | 'target' | 'host' | 'binary' | 'socketPath' | 'remoteVaultPath' | 'workspace'>,
): string {
	return JSON.stringify([
		runtime.kind,
		runtime.target,
		runtime.host.trim(),
		runtime.binary.trim(),
		runtime.socketPath.trim(),
		runtime.remoteVaultPath.trim(),
		runtime.workspace.trim(),
	]);
}

const STATUSES: ReadonlySet<string> = new Set(['idle', 'working', 'blocked', 'done', 'unknown']);

/** A live row as it is kept: the parts a placeholder needs, nothing that ticks. */
export function cachedRow(pane: PaneState): PaneState {
	const row: PaneState = {
		paneId: pane.paneId,
		workspaceId: pane.workspaceId,
		tabId: pane.tabId,
		agent: pane.agent,
		name: pane.name,
		agentStatus: pane.agentStatus,
		title: pane.title,
		label: pane.label,
		cwd: pane.cwd,
		focused: false,
		tokens: {},
		statusChangedSeq: 0,
	};
	if (pane.pinned) row.pinned = true;
	if (pane.stopped) row.stopped = true;
	if (pane.started) row.started = true;
	return row;
}

function text(value: unknown): string | null {
	return typeof value === 'string' ? value : null;
}

/** One stored row, or null when it is not one (an older or damaged entry). */
function parseRow(value: unknown): PaneState | null {
	if (!value || typeof value !== 'object') return null;
	const raw = value as Record<string, unknown>;
	const paneId = text(raw.paneId);
	const status = text(raw.agentStatus);
	if (!paneId || !status || !STATUSES.has(status)) return null;
	return cachedRow({
		paneId,
		workspaceId: text(raw.workspaceId) ?? '',
		tabId: text(raw.tabId) ?? '',
		agent: text(raw.agent) ?? '',
		name: text(raw.name) ?? '',
		agentStatus: status as AgentStatus,
		title: text(raw.title) ?? '',
		label: text(raw.label) ?? '',
		cwd: text(raw.cwd) ?? '',
		focused: false,
		tokens: {},
		statusChangedSeq: 0,
		pinned: raw.pinned === true,
		stopped: raw.stopped === true,
		started: raw.started === true,
	});
}

function parseList(value: unknown): CachedList | null {
	if (!value || typeof value !== 'object') return null;
	const raw = value as { rows?: unknown; tabLabels?: unknown; connection?: unknown };
	if (!Array.isArray(raw.rows)) return null;
	const rows = raw.rows.map(parseRow).filter((row): row is PaneState => row !== null);
	const tabLabels: Record<string, string> = {};
	if (raw.tabLabels && typeof raw.tabLabels === 'object' && !Array.isArray(raw.tabLabels)) {
		for (const [id, label] of Object.entries(raw.tabLabels as Record<string, unknown>)) {
			if (typeof label === 'string') tabLabels[id] = label;
		}
	}
	const list: CachedList = { rows: rows.slice(0, ROW_CACHE_MAX_ROWS), tabLabels };
	if (typeof raw.connection === 'string') list.connection = raw.connection;
	return list;
}

/** The stored lists by runtime id; anything unreadable is dropped. */
export function parseCachedLists(value: unknown): Map<string, CachedList> {
	const lists = new Map<string, CachedList>();
	if (!value || typeof value !== 'object' || Array.isArray(value)) return lists;
	for (const [id, entry] of Object.entries(value as Record<string, unknown>)) {
		const list = parseList(entry);
		if (list) lists.set(id, list);
	}
	return lists;
}

export class AgentRowCache {
	/** Loaded on first use, so a plugin that never draws a list never reads it. */
	private lists: Map<string, CachedList> | null = null;
	/** What is stored, serialised, by runtime id: a write that changes nothing is skipped. */
	private readonly written = new Map<string, string>();
	private timer: unknown = null;

	constructor(
		private readonly store: RowCacheStore,
		private readonly timers: RowCacheTimers,
		private readonly delayMs = ROW_CACHE_SAVE_MS,
	) {}

	/**
	 * What the runtime's list showed last time it was live, or null. With
	 * `connection`, rows kept while the runtime connected elsewhere are
	 * dropped and read as none.
	 */
	read(runtimeId: string, connection?: string): CachedList | null {
		const list = this.loaded().get(runtimeId) ?? null;
		if (!list || connection === undefined || list.connection === connection) return list;
		this.dropWhere((id) => id === runtimeId);
		return null;
	}

	/**
	 * The runtime's live rows as they are now, and what it connects to
	 * (`connection`, for {@link read}). Kept in memory at once and written a
	 * moment later, once per burst.
	 */
	remember(runtimeId: string, rows: readonly PaneState[], tabLabels: ReadonlyMap<string, string>, connection?: string): void {
		const list: CachedList = {
			rows: rows.slice(0, ROW_CACHE_MAX_ROWS).map(cachedRow),
			tabLabels: Object.fromEntries(tabLabels),
		};
		if (connection !== undefined) list.connection = connection;
		const lists = this.loaded();
		const serial = JSON.stringify(list);
		if (this.written.get(runtimeId) === serial) return;
		this.written.set(runtimeId, serial);
		lists.set(runtimeId, list);
		this.schedule();
	}

	/** Drops the rows of runtimes no longer in the registry. */
	retain(runtimeIds: readonly string[]): void {
		const keep = new Set(runtimeIds);
		const lists = this.loaded();
		let changed = false;
		for (const id of [...lists.keys()]) {
			if (keep.has(id)) continue;
			lists.delete(id);
			this.written.delete(id);
			changed = true;
		}
		if (changed) this.schedule();
	}

	/** Drops the rows of every list whose id passes `test` (a phone's forgotten relay). */
	dropWhere(test: (id: string) => boolean): void {
		const lists = this.loaded();
		this.retain([...lists.keys()].filter((id) => !test(id)));
	}

	/** Writes now whatever is waiting; unload calls it. */
	flush(): void {
		if (this.timer === null) return;
		this.timers.clear(this.timer);
		this.timer = null;
		this.write();
	}

	private schedule(): void {
		if (this.timer !== null) return;
		this.timer = this.timers.set(() => {
			this.timer = null;
			this.write();
		}, this.delayMs);
	}

	private write(): void {
		const lists = this.loaded();
		this.store.saveLocalStorage(ROW_CACHE_KEY, lists.size > 0 ? Object.fromEntries(lists) : null);
	}

	private loaded(): Map<string, CachedList> {
		if (!this.lists) {
			this.lists = parseCachedLists(this.store.loadLocalStorage(ROW_CACHE_KEY));
			for (const [id, list] of this.lists) this.written.set(id, JSON.stringify(list));
		}
		return this.lists;
	}
}

/** What {@link openWhenLive} needs: the wait, the scope's answer and the open. */
export interface OpenWhenLiveDeps {
	/** Resolves true once the endpoint's scope is resolved, false on the timeout. */
	ready(endpointId: string): Promise<boolean>;
	/** The endpoint the list shows now. */
	currentEndpoint(): string;
	/** Whether the live scope has the pane. */
	has(paneId: string): boolean;
	open(paneId: string): void;
	notice(message: string): void;
}

export const OPEN_GONE_NOTICE = 'Gjetr: that agent is no longer running.';
export const OPEN_TIMEOUT_NOTICE = 'Gjetr: still not connected, so the agent was not opened.';

/**
 * Opens a row painted from the cache: waits for the connection rather than
 * failing on it, then opens the pane if the live scope still has it. Nothing
 * happens when the list has moved to another runtime meanwhile. True when it
 * opened.
 */
export async function openWhenLive(
	ref: { endpointId: string; paneId: string },
	deps: OpenWhenLiveDeps,
): Promise<boolean> {
	const ready = await deps.ready(ref.endpointId);
	if (deps.currentEndpoint() !== ref.endpointId) return false;
	if (!ready) {
		deps.notice(OPEN_TIMEOUT_NOTICE);
		return false;
	}
	if (!deps.has(ref.paneId)) {
		deps.notice(OPEN_GONE_NOTICE);
		return false;
	}
	deps.open(ref.paneId);
	return true;
}
