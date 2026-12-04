/**
 * The agent list's last-known rows on a phone (0.11.0, spec-relay-v2
 * section 7, "Rows"): what the sheet, the sidebar list and a session tab's
 * title draw while the relay is not live yet, after Obsidian was killed in
 * the background or on any cold start. The desktop's row cache
 * (`../views/rowCache.ts`), kept per host (`MobileConnection.hostId`, the
 * runtime and the relay's key), so a phone paired anew with another relay
 * never shows the old host's agents.
 *
 * Nothing here reaches the network: the rows are in Obsidian's local storage
 * for this vault on this device, read on first use. Nothing needs Node.
 */
import type { PaneState } from '../herdr/scope';
import { base64urlEncode } from '../relay/protocol';
import { AgentRowCache, type CachedList, type RowCacheStore, type RowCacheTimers } from '../views/rowCache';

/**
 * Which host a runtime's relay is, as `MobileConnection.hostId` says it:
 * the runtime's id and the relay's public key. Computed here too, so the
 * rows can be found before the connection exists.
 */
export function relayHostId(runtimeId: string, relayKey: Uint8Array): string {
	return `${runtimeId}#${base64urlEncode(relayKey)}`;
}

/** The parts of a connection whose rows are kept. */
export interface LiveRows {
	hostId: string;
	state: string;
	scope: {
		readonly workspaceId: string | null;
		list(): PaneState[];
		tabLabels(): ReadonlyMap<string, string>;
	};
}

/** Whether a connection's list is live: connected, with its scope resolved. */
export function rowsLive(connection: LiveRows | null): boolean {
	return connection !== null && connection.state === 'connected' && connection.scope.workspaceId !== null;
}

export class PhoneRows {
	private readonly cache: AgentRowCache;

	constructor(store: RowCacheStore, timers: RowCacheTimers) {
		this.cache = new AgentRowCache(store, timers);
	}

	/** Keeps a live list's rows for the next start; a list not live yet is left alone. */
	remember(connection: LiveRows | null): void {
		if (!connection || !rowsLive(connection)) return;
		this.cache.remember(connection.hostId, connection.scope.list(), connection.scope.tabLabels());
	}

	/** What the host's list showed when it was last live, or null. */
	read(hostId: string | null): CachedList | null {
		return hostId ? this.cache.read(hostId) : null;
	}

	/** One row of it, for a tab's title before the connection names the agent. */
	row(hostId: string | null, paneId: string): PaneState | undefined {
		return this.read(hostId)?.rows.find((row) => row.paneId === paneId);
	}

	/** Drops every host of a runtime: its relay was forgotten or revoked this phone. */
	forget(runtimeId: string): void {
		const prefix = `${runtimeId}#`;
		this.cache.dropWhere((id) => id.startsWith(prefix));
	}

	/** Writes now whatever waits; the app going to the background and unload call it. */
	flush(): void {
		this.cache.flush();
	}
}

/** Timers for {@link waitUntil}. */
export interface WaitTimers {
	set(callback: () => void, ms: number): unknown;
	clear(handle: unknown): void;
}

/**
 * Resolves true as soon as `check` holds, checked now and on every change
 * `subscribe` reports, or false after `timeoutMs`.
 */
export function waitUntil(
	check: () => boolean,
	subscribe: (listener: () => void) => () => void,
	timers: WaitTimers,
	timeoutMs: number,
): Promise<boolean> {
	if (check()) return Promise.resolve(true);
	return new Promise((resolve) => {
		let done = false;
		const finish = (value: boolean): void => {
			if (done) return;
			done = true;
			off();
			timers.clear(timer);
			resolve(value);
		};
		const off = subscribe(() => {
			if (check()) finish(true);
		});
		const timer = timers.set(() => finish(false), timeoutMs);
	});
}
