/**
 * The last turns of recent sessions, kept on the phone across an app kill
 * (0.11.0, spec-relay-v2 section 7, "What is kept"). Obsidian on a phone is
 * suspended whenever it is not in front and often ended there; the
 * transcript cache (`../hc/transcriptCache.ts`) is memory only, so every
 * start used to paint an empty conversation and read it again over the relay.
 *
 * This copies the cache's entries into the WebView's IndexedDB and seeds the
 * cache from it on the next start, before any connection: the session tab's
 * tail then paints what it held at once (`HcTranscriptSource`'s restore) and
 * checks it with its first look as it checks any remembered tail, starting
 * over when the file no longer says it.
 *
 * What is kept, per session: the path (in the key, with the runtime's id),
 * the newest whole lines up to {@link KEPT_TAIL_BYTES}, the line number of the
 * first of them, and the source's identity and position for the file.
 * {@link KEPT_TAILS} sessions at most and {@link KEPT_TOTAL_BYTES} in all, the
 * least recently used dropped first. Written {@link KEPT_WRITE_MS} after a
 * change, and at once when the app is hidden.
 *
 * Never `data.json`, which a vault sync carries, and never the vault: the
 * app's own storage on this device, which the system may clear at will, so
 * nothing here is more than a cache. With no IndexedDB, or one that fails,
 * nothing is kept and everything works as before. Nothing needs Node, and
 * nothing is read until the first {@link TailStore.load}.
 */
import type { CachedTail, CacheChange, HcTranscriptCache } from '../hc/transcriptCache';

/** One session's kept lines, at most: what a tail reads first. */
export const KEPT_TAIL_BYTES = 256 * 1024;
/** Sessions kept. */
export const KEPT_TAILS = 6;
/** All sessions together. */
export const KEPT_TOTAL_BYTES = 2 * 1024 * 1024;
/** Quiet time after a change before it is written; a burst of lines is one write. */
export const KEPT_WRITE_MS = 2000;

export const TAIL_DB_NAME = 'gjetr-turns';
const TAIL_STORE = 'tails';
const TAIL_DB_VERSION = 1;

/** One kept session, as stored. */
export interface KeptTail extends CachedTail {
	/** The transcript cache's key: the runtime's id and the path. */
	readonly key: string;
	/** When it was last used or written, in ms; the least recent goes first. */
	readonly used: number;
}

/** Where the kept sessions are: IndexedDB in the app, a map in a test. */
export interface TailBackend {
	all(): Promise<KeptTail[]>;
	/** Writes `put` and deletes `remove` in one go. */
	write(put: readonly KeptTail[], remove: readonly string[]): Promise<void>;
	/** Deletes the keys given, or everything. */
	clear(keys?: readonly string[]): Promise<void>;
	/** Deletes the whole database by name: the last resort of a clear that could not be done otherwise. */
	drop?(): Promise<void>;
}

/** The bytes `text` takes as UTF-8, which is what a stored string costs. */
export function utf8Length(text: string): number {
	let bytes = 0;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code < 0x80) bytes += 1;
		else if (code < 0x800) bytes += 2;
		else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
			// A surrogate pair is one character of four bytes.
			bytes += 4;
			i++;
		} else bytes += 3;
	}
	return bytes;
}

/** What a kept session costs. */
function tailBytes(tail: CachedTail): number {
	let bytes = utf8Length(tail.identity) + utf8Length(JSON.stringify(tail.position) ?? '');
	for (const line of tail.lines) bytes += utf8Length(line);
	return bytes;
}

/**
 * The newest lines of `tail` that fit in `limit` bytes, whole lines only;
 * null when not even its last line does (that one is what the next read
 * anchors on, so a tail without it is no use).
 */
export function fitTail(tail: CachedTail, limit: number): CachedTail | null {
	let bytes = tailBytes(tail);
	let drop = 0;
	while (bytes > limit && drop < tail.lines.length - 1) {
		bytes -= utf8Length(tail.lines[drop] as string);
		drop++;
	}
	if (bytes > limit) return null;
	if (drop === 0) return tail;
	return { ...tail, first: tail.first + drop, lines: tail.lines.slice(drop) };
}

/** A stored record read back, or null when it is not one (an older or damaged record). */
function parseKept(value: unknown): KeptTail | null {
	if (!value || typeof value !== 'object') return null;
	const raw = value as Record<string, unknown>;
	if (typeof raw.key !== 'string' || typeof raw.identity !== 'string') return null;
	if (typeof raw.first !== 'number' || !Number.isInteger(raw.first) || raw.first < 1) return null;
	if (!Array.isArray(raw.lines) || raw.lines.length === 0) return null;
	if (!raw.lines.every((line) => typeof line === 'string' && line.endsWith('\n'))) return null;
	return {
		key: raw.key,
		used: typeof raw.used === 'number' ? raw.used : 0,
		first: raw.first,
		lines: raw.lines as string[],
		identity: raw.identity,
		position: raw.position,
	};
}

function requestDone<T>(request: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
	});
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
	return new Promise((resolve, reject) => {
		transaction.oncomplete = () => resolve();
		transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB transaction failed'));
		transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB transaction aborted'));
	});
}

/**
 * The kept sessions in IndexedDB, opened on first use; null where the
 * WebView has none. A failure to open is a rejected promise, which the
 * store takes as "keep nothing".
 */
export function indexedDbTails(factory: IDBFactory | null | undefined, name = TAIL_DB_NAME): TailBackend | null {
	if (!factory) return null;
	let opened: Promise<IDBDatabase> | null = null;
	const db = (): Promise<IDBDatabase> => {
		if (opened) return opened;
		const opening = new Promise<IDBDatabase>((resolve, reject) => {
			const request = factory.open(name, TAIL_DB_VERSION);
			request.onupgradeneeded = () => {
				const base = request.result;
				if (!base.objectStoreNames.contains(TAIL_STORE)) base.createObjectStore(TAIL_STORE, { keyPath: 'key' });
			};
			request.onsuccess = () => resolve(request.result);
			request.onerror = () => reject(request.error ?? new Error('IndexedDB did not open'));
			request.onblocked = () => reject(new Error('IndexedDB is blocked'));
		});
		// One that failed is tried again by the next call: a clear must still reach it.
		opening.catch(() => {
			if (opened === opening) opened = null;
		});
		opened = opening;
		return opening;
	};
	return {
		async all() {
			const base = await db();
			const values = await requestDone(base.transaction(TAIL_STORE, 'readonly').objectStore(TAIL_STORE).getAll());
			return (values as unknown[]).map(parseKept).filter((tail): tail is KeptTail => tail !== null);
		},
		async write(put, remove) {
			if (!put.length && !remove.length) return;
			const base = await db();
			const transaction = base.transaction(TAIL_STORE, 'readwrite');
			const store = transaction.objectStore(TAIL_STORE);
			for (const key of remove) store.delete(key);
			for (const tail of put) store.put({ ...tail, lines: [...tail.lines] });
			await transactionDone(transaction);
		},
		async clear(keys) {
			const base = await db();
			const transaction = base.transaction(TAIL_STORE, 'readwrite');
			const store = transaction.objectStore(TAIL_STORE);
			if (keys) for (const key of keys) store.delete(key);
			else store.clear();
			await transactionDone(transaction);
		},
		async drop() {
			const was = opened;
			opened = null;
			// Our own connection would block the delete.
			if (was) await was.then((base) => base.close()).catch(() => undefined);
			await new Promise<void>((resolve, reject) => {
				const request = factory.deleteDatabase(name);
				request.onsuccess = () => resolve();
				request.onerror = () => reject(request.error ?? new Error('IndexedDB was not deleted'));
				// Still queued behind another connection: not deleted yet, so not done.
				request.onblocked = () => reject(new Error('IndexedDB delete is blocked'));
			});
		},
	};
}

export interface TailStoreTimers {
	set(callback: () => void, ms: number): unknown;
	clear(handle: unknown): void;
}

export interface TailStoreOptions {
	cache: HcTranscriptCache;
	/** Where the sessions are kept; asked once, on first use. Null: nowhere. */
	backend: () => TailBackend | null;
	/** Whether this phone keeps them (its setting); asked at every change. */
	enabled: () => boolean;
	timers: TailStoreTimers;
	now?: () => number;
	delayMs?: number;
	limits?: { tailBytes?: number; tails?: number; totalBytes?: number };
	/** Asks the WebView to keep this origin's storage under pressure; left out, nothing is asked. */
	persist?: () => void;
}

/** What is stored now, per key, for the bounds. */
interface Stored {
	used: number;
	bytes: number;
}

export class TailStore {
	private backendValue: TailBackend | null | undefined = undefined;
	private loading: Promise<void> | null = null;
	private loadedFlag = false;
	/** The backend failed once: nothing more is tried this run, and nothing is lost but the copy. */
	private broken = false;
	private readonly stored = new Map<string, Stored>();
	private readonly dirty = new Set<string>();
	private readonly removed = new Set<string>();
	private readonly readyListeners = new Set<() => void>();
	private timer: unknown = null;
	private writing: Promise<void> = Promise.resolve();
	private readonly off: () => void;
	private readonly tailLimit: number;
	private readonly tailCount: number;
	private readonly totalLimit: number;

	constructor(private readonly options: TailStoreOptions) {
		this.tailLimit = options.limits?.tailBytes ?? KEPT_TAIL_BYTES;
		this.tailCount = options.limits?.tails ?? KEPT_TAILS;
		this.totalLimit = options.limits?.totalBytes ?? KEPT_TOTAL_BYTES;
		this.off = options.cache.onChange((key, change) => this.changed(key, change));
	}

	/** Whether what was kept is in the cache now (or there was nothing to read). */
	get ready(): boolean {
		return this.loadedFlag;
	}

	/** Calls `listener` once the kept sessions are in the cache; at once when they are. Returns the release. */
	onReady(listener: () => void): () => void {
		if (this.loadedFlag) {
			listener();
			return () => undefined;
		}
		this.readyListeners.add(listener);
		return () => this.readyListeners.delete(listener);
	}

	/**
	 * Reads what was kept into the cache, once; later calls wait for the
	 * first. Never fails: with nothing to read, or a read that fails, the
	 * cache is simply not seeded.
	 */
	load(): Promise<void> {
		this.loading ??= this.read().finally(() => {
			this.loadedFlag = true;
			for (const listener of [...this.readyListeners]) listener();
			this.readyListeners.clear();
		});
		return this.loading;
	}

	/** Writes whatever waits now: the app is going to the background. */
	flush(): Promise<void> {
		if (this.timer !== null) {
			this.options.timers.clear(this.timer);
			this.timer = null;
		}
		this.writing = this.writing.then(() => this.write());
		return this.writing;
	}

	/**
	 * Deletes the kept sessions whose key passes `test`, or all of them: the
	 * relay was forgotten, revoked this phone, or the setting was turned off.
	 * What waits to be written for them is dropped too.
	 *
	 * Always goes to the database, even after a write or read failed (what a
	 * failed write left is unknown, and a failed read knows nothing of what
	 * is there), and a filtered clear asks the database which keys it holds.
	 * When that cannot be done, everything is deleted, and when not even that,
	 * the database itself. Resolves false only when the copy may still be
	 * there, for the caller to say so; never rejects.
	 */
	clear(test?: (key: string) => boolean): Promise<boolean> {
		for (const key of [...this.dirty]) if (!test || test(key)) this.dirty.delete(key);
		for (const key of [...this.removed]) if (!test || test(key)) this.removed.delete(key);
		const done = this.writing.then(async () => {
			const backend = this.openBackend();
			const cleared = backend ? await this.clearIn(backend, test) : true;
			for (const key of [...this.stored.keys()]) {
				if (!test || test(key)) this.stored.delete(key);
			}
			return cleared;
		});
		this.writing = done.then(() => undefined);
		return done;
	}

	private async clearIn(backend: TailBackend, test: ((key: string) => boolean) | undefined): Promise<boolean> {
		if (test) {
			try {
				const keys = new Set([...this.stored.keys()].filter(test));
				for (const tail of await backend.all()) if (test(tail.key)) keys.add(tail.key);
				await backend.clear([...keys]);
				return true;
			} catch {
				// Which keys are there is not known: all of them go, the others being only a cache too.
				this.broken = true;
			}
		}
		try {
			await backend.clear();
			return true;
		} catch {
			this.broken = true;
		}
		if (!backend.drop) return false;
		try {
			await backend.drop();
			return true;
		} catch {
			return false;
		}
	}

	/** Stops listening to the cache; what waits is written first by {@link flush}, not here. */
	dispose(): void {
		this.off();
		if (this.timer !== null) this.options.timers.clear(this.timer);
		this.timer = null;
	}

	/** The backend for reads and writes: none once it failed. */
	private backend(): TailBackend | null {
		if (this.broken) return null;
		return this.openBackend();
	}

	/** The backend whatever happened before: a clear always goes there. */
	private openBackend(): TailBackend | null {
		if (this.backendValue === undefined) {
			try {
				this.backendValue = this.options.backend();
			} catch {
				this.backendValue = null;
			}
		}
		return this.backendValue;
	}

	private async read(): Promise<void> {
		if (!this.options.enabled()) return;
		const backend = this.backend();
		if (!backend) return;
		let kept: KeptTail[];
		try {
			kept = await backend.all();
		} catch {
			this.broken = true;
			return;
		}
		try {
			this.options.persist?.();
		} catch {
			// Only a request; the copy is a cache either way.
		}
		// Newest first, so the bounds keep the most recent; and seeded in
		// that order, since each seed goes in as the least recently used.
		kept.sort((a, b) => b.used - a.used);
		const keep: KeptTail[] = [];
		const extra: string[] = [];
		let total = 0;
		for (const tail of kept) {
			const fitted = fitTail(tail, this.tailLimit);
			const bytes = fitted ? tailBytes(fitted) : 0;
			if (!fitted || keep.length >= this.tailCount || total + bytes > this.totalLimit) {
				extra.push(tail.key);
				continue;
			}
			total += bytes;
			keep.push(tail);
			this.stored.set(tail.key, { used: tail.used, bytes });
		}
		for (const tail of keep) {
			const fitted = fitTail(tail, this.tailLimit);
			if (fitted) this.options.cache.seed(tail.key, fitted);
		}
		if (extra.length) {
			try {
				await backend.write([], extra);
			} catch {
				this.broken = true;
			}
		}
	}

	private changed(key: string, change: CacheChange): void {
		if (change === 'evict') return;
		if (!this.options.enabled() || this.broken) return;
		if (change === 'drop') {
			// The file was replaced or cut short: the copy is of another file now.
			this.dirty.delete(key);
			if (this.stored.has(key) || !this.loadedFlag) this.removed.add(key);
		} else {
			this.removed.delete(key);
			this.dirty.add(key);
		}
		this.schedule();
	}

	private schedule(): void {
		if (this.timer !== null) return;
		this.timer = this.options.timers.set(() => {
			this.timer = null;
			this.writing = this.writing.then(() => this.write());
		}, this.options.delayMs ?? KEPT_WRITE_MS);
	}

	private async write(): Promise<void> {
		if (!this.dirty.size && !this.removed.size) return;
		const backend = this.backend();
		if (!backend || !this.options.enabled()) {
			this.dirty.clear();
			this.removed.clear();
			return;
		}
		// What is there already counts for the bounds.
		await this.load();
		const now = this.options.now?.() ?? Date.now();
		const put = new Map<string, KeptTail>();
		const remove = new Set(this.removed);
		const next = new Map(this.stored);
		for (const key of remove) next.delete(key);
		for (const key of this.dirty) {
			const held = this.options.cache.peek(key);
			const fitted = held ? fitTail(held, this.tailLimit) : null;
			if (!fitted) {
				if (next.has(key)) remove.add(key);
				next.delete(key);
				continue;
			}
			const record: KeptTail = { key, used: now, ...fitted };
			put.set(key, record);
			next.set(key, { used: now, bytes: tailBytes(fitted) });
			remove.delete(key);
		}
		this.dirty.clear();
		this.removed.clear();
		// Newest first; past the bounds, the least recently used go.
		let total = 0;
		let count = 0;
		for (const [key, entry] of [...next].sort((a, b) => b[1].used - a[1].used)) {
			if (count < this.tailCount && total + entry.bytes <= this.totalLimit) {
				count++;
				total += entry.bytes;
				continue;
			}
			next.delete(key);
			put.delete(key);
			if (this.stored.has(key)) remove.add(key);
		}
		try {
			await backend.write([...put.values()], [...remove]);
		} catch {
			this.broken = true;
			return;
		}
		this.stored.clear();
		for (const [key, entry] of next) this.stored.set(key, entry);
	}
}
