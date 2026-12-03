/**
 * What a phone remembers of its session tabs across an app kill (0.11.0,
 * spec-relay-v2 section 7): for each tab's agent, the session it showed and
 * where that session's transcript is on the host, and where the reader was
 * in it. A few hundred bytes, in Obsidian's local storage for this vault on
 * this device (ADR-0015's machine scope), never in `data.json`.
 *
 * The session is what lets a tab paint its conversation before the relay
 * answers: the transcript's path is what the kept turns are found under
 * (`./tailStore.ts`). No transcript text is here, only paths and ids.
 * Keyed by host (`MobileConnection.hostId`) and pane; a forgotten relay
 * takes its runtime's entries with it. Nothing here needs Node.
 */
import type { ReadingPosition } from '../native/surface';
import type { LocalStore } from './relayStore';

export const TAB_SESSIONS_KEY = 'gjetr-tab-sessions';
export const READING_POSITIONS_KEY = 'gjetr-reading-positions';
/** Entries kept of each: tabs a phone has open, with room to spare. */
export const TAB_MEMORY_ENTRIES = 24;

/** The session a tab's agent had when the tab last saw it live. */
export interface TabSession {
	/** The agent's session id. */
	session: string;
	/** Its transcript on the host. */
	path: string;
	cwd: string;
}

function record(value: unknown): Record<string, unknown> {
	return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function parseSession(value: unknown): TabSession | null {
	const raw = record(value);
	if (typeof raw.session !== 'string' || typeof raw.path !== 'string' || !raw.path) return null;
	return { session: raw.session, path: raw.path, cwd: typeof raw.cwd === 'string' ? raw.cwd : '' };
}

function parseReading(value: unknown): ReadingPosition | null {
	const raw = record(value);
	if (typeof raw.turnId !== 'string' || !raw.turnId) return null;
	if (typeof raw.offset !== 'number' || !Number.isFinite(raw.offset)) return null;
	return { turnId: raw.turnId, offset: raw.offset };
}

/** One kind of entry, by host and pane, newest last, bounded. */
class Entries<T> {
	private entries: Map<string, T> | null = null;

	constructor(
		private readonly store: LocalStore,
		private readonly key: string,
		private readonly parse: (value: unknown) => T | null,
	) {}

	get(id: string): T | null {
		return this.loaded().get(id) ?? null;
	}

	ids(): string[] {
		return [...this.loaded().keys()];
	}

	set(id: string, value: T | null): void {
		const entries = this.loaded();
		const before = entries.get(id);
		if (value === null) {
			if (before === undefined) return;
			entries.delete(id);
		} else {
			if (before !== undefined && JSON.stringify(before) === JSON.stringify(value)) return;
			entries.delete(id);
			entries.set(id, value);
			for (const old of [...entries.keys()]) {
				if (entries.size <= TAB_MEMORY_ENTRIES) break;
				entries.delete(old);
			}
		}
		this.save();
	}

	dropWhere(test: (id: string) => boolean): void {
		const entries = this.loaded();
		const before = entries.size;
		for (const id of [...entries.keys()]) if (test(id)) entries.delete(id);
		if (entries.size !== before) this.save();
	}

	private save(): void {
		const entries = this.loaded();
		this.store.saveLocalStorage(this.key, entries.size ? Object.fromEntries(entries) : null);
	}

	private loaded(): Map<string, T> {
		if (!this.entries) {
			this.entries = new Map();
			for (const [id, value] of Object.entries(record(this.store.loadLocalStorage(this.key)))) {
				const parsed = this.parse(value);
				if (parsed) this.entries.set(id, parsed);
			}
		}
		return this.entries;
	}
}

function tabId(host: string, paneId: string): string {
	return `${host}\n${paneId}`;
}

export class TabMemory {
	private readonly sessions: Entries<TabSession>;
	private readonly readings: Entries<ReadingPosition>;

	constructor(store: LocalStore) {
		this.sessions = new Entries(store, TAB_SESSIONS_KEY, parseSession);
		this.readings = new Entries(store, READING_POSITIONS_KEY, parseReading);
	}

	/** The session the pane's tab last saw live on `host`, or null. */
	session(host: string, paneId: string): TabSession | null {
		return this.sessions.get(tabId(host, paneId));
	}

	/** The panes on `host` whose session is remembered. */
	panes(host: string): string[] {
		const prefix = `${host}\n`;
		return this.sessions
			.ids()
			.filter((id) => id.startsWith(prefix))
			.map((id) => id.slice(prefix.length));
	}

	rememberSession(host: string, paneId: string, session: TabSession): void {
		this.sessions.set(tabId(host, paneId), session);
	}

	/** Where the reader was in the pane's conversation; null when it followed the end. */
	reading(host: string, paneId: string): ReadingPosition | null {
		return this.readings.get(tabId(host, paneId));
	}

	rememberReading(host: string, paneId: string, position: ReadingPosition | null): void {
		this.readings.set(tabId(host, paneId), position);
	}

	/** Drops every host of a runtime: its relay was forgotten or revoked this phone. */
	forget(runtimeId: string): void {
		const test = (id: string): boolean => id.startsWith(`${runtimeId}#`);
		this.sessions.dropWhere(test);
		this.readings.dropWhere(test);
	}
}
