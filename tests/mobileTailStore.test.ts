/**
 * The phone's kept turns (`src/mobile/tailStore.ts`, 0.11.0): the transcript
 * cache's entries written to IndexedDB and read back into a fresh cache after
 * an app kill, within 256 KiB a session and six sessions, the least recently
 * used first out; nothing kept with the setting off or with no IndexedDB,
 * and everything still working when IndexedDB throws.
 */
import { describe, expect, it } from 'vitest';
import { HcTranscriptCache } from '../src/hc/transcriptCache';
import {
	fitTail,
	indexedDbTails,
	KEPT_TAIL_BYTES,
	TAIL_DB_NAME,
	TailStore,
	utf8Length,
	type KeptTail,
	type TailBackend,
} from '../src/mobile/tailStore';
import { FakeIndexedDb } from './fixtures/fakeIndexedDb';

const lines = (from: number, to: number, size = 10): string[] =>
	Array.from({ length: to - from + 1 }, (_, i) => `${String(from + i).padStart(size - 1, '0')}\n`);

/** Timers fired by hand. */
function handTimers() {
	const pending = new Map<number, () => void>();
	let next = 1;
	return {
		set: (callback: () => void): unknown => {
			const id = next++;
			pending.set(id, callback);
			return id;
		},
		clear: (handle: unknown): void => {
			pending.delete(handle as number);
		},
		pending: () => pending.size,
		fire: (): void => {
			for (const [id, callback] of [...pending]) {
				pending.delete(id);
				callback();
			}
		},
	};
}

function store(idb: FakeIndexedDb | null, options: { enabled?: () => boolean; now?: () => number; limits?: { tailBytes?: number; tails?: number; totalBytes?: number }; cache?: HcTranscriptCache } = {}) {
	const cache = options.cache ?? new HcTranscriptCache();
	const timers = handTimers();
	const tails = new TailStore({
		cache,
		backend: () => indexedDbTails(idb?.asFactory()),
		enabled: options.enabled ?? (() => true),
		timers,
		now: options.now ?? (() => 1000),
		...(options.limits ? { limits: options.limits } : {}),
	});
	return { cache, timers, tails };
}

describe('the kept turns', () => {
	it('come back into a fresh cache after the app was ended, position and all', async () => {
		const idb = new FakeIndexedDb();
		const first = store(idb);
		await first.tails.load();
		first.cache.record('rt\n/s.jsonl', 3, lines(3, 5), 'head\n', 5);
		// Coalesced: nothing is written until the quiet time is over.
		expect(idb.rows(TAIL_DB_NAME, 'tails')).toHaveLength(0);
		first.cache.record('rt\n/s.jsonl', 6, lines(6, 6), 'head\n', 6);
		expect(first.timers.pending()).toBe(1);
		first.timers.fire();
		await first.tails.flush();
		expect(idb.rows(TAIL_DB_NAME, 'tails')).toHaveLength(1);

		// The app is ended; the next start has an empty cache.
		const second = store(idb);
		let ready = false;
		second.tails.onReady(() => (ready = true));
		await second.tails.load();
		expect(ready).toBe(true);
		expect(second.cache.peek('rt\n/s.jsonl')).toEqual({ first: 3, lines: lines(3, 6), identity: 'head\n', position: 6 });
	});

	it('writes at once when flushed, as the app goes to the background', async () => {
		const idb = new FakeIndexedDb();
		const { cache, tails, timers } = store(idb);
		cache.record('k', 1, lines(1, 2), 'h\n', 2);
		await tails.flush();
		expect(timers.pending()).toBe(0);
		expect(idb.rows(TAIL_DB_NAME, 'tails').map((row) => row.key)).toEqual(['k']);
	});

	it('keeps at most 256 KiB of a session, its newest whole lines', () => {
		const big = 'x'.repeat(1000);
		const many = Array.from({ length: 400 }, (_, i) => `${i} ${big}\n`);
		const fitted = fitTail({ first: 1, lines: many, identity: 'h\n', position: 400 }, KEPT_TAIL_BYTES);
		const bytes = fitted!.lines.reduce((sum, line) => sum + utf8Length(line), 0);
		expect(bytes).toBeLessThanOrEqual(KEPT_TAIL_BYTES);
		expect(fitted!.lines.at(-1)).toBe(many.at(-1));
		expect(fitted!.first).toBe(401 - fitted!.lines.length);
		// A last line over the limit alone: nothing to keep.
		expect(fitTail({ first: 1, lines: [`${'y'.repeat(KEPT_TAIL_BYTES)}\n`], identity: 'h\n', position: 1 }, KEPT_TAIL_BYTES)).toBeNull();
		expect(utf8Length('aé€😀')).toBe(1 + 2 + 3 + 4);
	});

	it('keeps six sessions and 2 MiB at most, the least recently used going first', async () => {
		const idb = new FakeIndexedDb();
		let now = 0;
		const { cache, tails } = store(idb, { now: () => now, limits: { tails: 3, totalBytes: 100 } });
		for (const key of ['a', 'b', 'c', 'd']) {
			now += 10;
			cache.record(key, 1, lines(1, 2), 'h\n', 2);
			await tails.flush();
		}
		expect(idb.rows(TAIL_DB_NAME, 'tails').map((row) => row.key).sort()).toEqual(['b', 'c', 'd']);
		// Using one makes it the most recent: the next to go is another.
		now += 10;
		cache.get('b');
		await tails.flush();
		now += 10;
		cache.record('e', 1, lines(1, 2), 'h\n', 2);
		await tails.flush();
		expect(idb.rows(TAIL_DB_NAME, 'tails').map((row) => row.key).sort()).toEqual(['b', 'd', 'e']);
		// The byte bound: 23 bytes a session here, so three do not fit in 60.
		const tightDb = new FakeIndexedDb();
		const tight = store(tightDb, { now: () => (now += 1), limits: { totalBytes: 60 } });
		for (const key of ['a', 'b', 'c']) {
			tight.cache.record(key, 1, lines(1, 2), 'h\n', 2);
			await tight.tails.flush();
		}
		expect(tightDb.rows(TAIL_DB_NAME, 'tails').map((row) => row.key).sort()).toEqual(['b', 'c']);
		const reread = store(idb);
		await reread.tails.load();
		// Least recently used first, as the cache orders them.
		expect(reread.cache.keys()).toEqual(['d', 'b', 'e']);
	});

	it('deletes a copy whose file was replaced, and keeps one only evicted from memory', async () => {
		const idb = new FakeIndexedDb();
		const { cache, tails } = store(idb, { cache: new HcTranscriptCache({ entries: 1 }) });
		cache.record('a', 1, lines(1, 2), 'h\n', 2);
		await tails.flush();
		cache.record('b', 1, lines(1, 2), 'h\n', 2);
		await tails.flush();
		expect(idb.rows(TAIL_DB_NAME, 'tails').map((row) => row.key).sort()).toEqual(['a', 'b']);
		cache.drop('b');
		await tails.flush();
		expect(idb.rows(TAIL_DB_NAME, 'tails').map((row) => row.key)).toEqual(['a']);
	});

	it('stores nothing with the setting off, and clears what is there', async () => {
		const idb = new FakeIndexedDb();
		let enabled = true;
		const { cache, tails } = store(idb, { enabled: () => enabled });
		cache.record('rt\n/a', 1, lines(1, 2), 'h\n', 2);
		cache.record('other\n/b', 1, lines(1, 2), 'h\n', 2);
		await tails.flush();
		expect(idb.rows(TAIL_DB_NAME, 'tails')).toHaveLength(2);
		// A forgotten relay: only its runtime's.
		await tails.clear((key) => key.startsWith('rt\n'));
		expect(idb.rows(TAIL_DB_NAME, 'tails').map((row) => row.key)).toEqual(['other\n/b']);
		enabled = false;
		await tails.clear();
		cache.record('rt\n/a', 3, lines(3, 3), 'h\n', 3);
		await tails.flush();
		expect(idb.rows(TAIL_DB_NAME, 'tails')).toHaveLength(0);
		// Off at the next start: nothing is read either.
		const off = store(idb, { enabled: () => false });
		await off.tails.load();
		expect(off.tails.ready).toBe(true);
		expect(off.cache.keys()).toEqual([]);
	});

	it('works as before with no IndexedDB, one that will not open, and one that fails', async () => {
		const none = store(null);
		none.cache.record('k', 1, lines(1, 1), 'h\n', 1);
		await none.tails.load();
		await none.tails.flush();
		expect(none.tails.ready).toBe(true);

		const throwing = new FakeIndexedDb();
		throwing.throwOnOpen = true;
		const a = store(throwing);
		a.cache.record('k', 1, lines(1, 1), 'h\n', 1);
		await a.tails.flush();
		await a.tails.load();
		expect(a.tails.ready).toBe(true);
		expect(a.cache.peek('k')?.lines).toEqual(lines(1, 1));

		const failing = new FakeIndexedDb();
		failing.failing = true;
		const b = store(failing);
		await b.tails.load();
		b.cache.record('k', 1, lines(1, 1), 'h\n', 1);
		await b.tails.flush();
		await b.tails.clear();
		expect(b.tails.ready).toBe(true);

		// A backend that throws on its own.
		const broken: TailBackend = {
			all: () => Promise.reject(new Error('gone')),
			write: () => Promise.reject(new Error('gone')),
			clear: () => Promise.reject(new Error('gone')),
		};
		const cache = new HcTranscriptCache();
		const c = new TailStore({ cache, backend: () => broken, enabled: () => true, timers: handTimers() });
		await c.load();
		cache.record('k', 1, lines(1, 1), 'h\n', 1);
		await c.flush();
		expect(cache.peek('k')).toBeDefined();
	});

	it('skips a stored record it cannot read', async () => {
		const idb = new FakeIndexedDb();
		const first = store(idb);
		first.cache.record('k', 1, lines(1, 1), 'h\n', 1);
		await first.tails.flush();
		const db = idb.databases.get(TAIL_DB_NAME)!;
		db.stores.get('tails')!.rows.set('bad', { key: 'bad', lines: ['no newline'], first: 1, identity: 'h\n' });
		const second = store(idb);
		await second.tails.load();
		expect(second.cache.keys()).toEqual(['k']);
	});
});

describe('a clear after a failure', () => {
	/** A backend over a map whose writes, reads or clears fail on demand. */
	function flaky() {
		const rows = new Map<string, KeptTail>();
		const fail = { write: false, all: false, clear: false };
		let dropped = 0;
		const backend: TailBackend = {
			all: () => (fail.all ? Promise.reject(new Error('UnknownError')) : Promise.resolve([...rows.values()])),
			write: (put, remove) => {
				if (fail.write) return Promise.reject(new Error('QuotaExceededError'));
				for (const tail of put) rows.set(tail.key, tail);
				for (const key of remove) rows.delete(key);
				return Promise.resolve();
			},
			clear: (keys) => {
				if (fail.clear) return Promise.reject(new Error('UnknownError'));
				if (!keys) rows.clear();
				else for (const key of keys) rows.delete(key);
				return Promise.resolve();
			},
			drop: () => {
				dropped++;
				rows.clear();
				return Promise.resolve();
			},
		};
		return { rows, fail, backend, dropped: () => dropped };
	}

	it('still deletes what was stored after a write failed (review reproduction)', async () => {
		const { rows, fail, backend } = flaky();
		const cache = new HcTranscriptCache();
		const tails = new TailStore({ cache, backend: () => backend, enabled: () => true, timers: handTimers(), now: () => 1000 });
		await tails.load();
		cache.record('rt\n/a.jsonl', 1, lines(1, 5), 'head\n', 5);
		await tails.flush();
		expect(rows.size).toBe(1);
		fail.write = true;
		cache.record('rt\n/b.jsonl', 1, lines(1, 5), 'head\n', 5);
		await tails.flush();
		// The relay is forgotten.
		await expect(tails.clear()).resolves.toBe(true);
		expect(rows.size).toBe(0);
	});

	it('by runtime, asks the database what it holds, after a failed read too', async () => {
		const { rows, fail, backend } = flaky();
		const first = new TailStore({ cache: new HcTranscriptCache(), backend: () => backend, enabled: () => true, timers: handTimers() });
		const cache = new HcTranscriptCache();
		const seed = new TailStore({ cache, backend: () => backend, enabled: () => true, timers: handTimers() });
		cache.record('rt\n/a', 1, lines(1, 2), 'h\n', 2);
		cache.record('other\n/b', 1, lines(1, 2), 'h\n', 2);
		await seed.flush();
		seed.dispose();
		// The next start's read fails: the store knows nothing of what is there.
		fail.all = true;
		await first.load();
		fail.all = false;
		await expect(first.clear((key) => key.startsWith('rt\n'))).resolves.toBe(true);
		expect([...rows.keys()]).toEqual(['other\n/b']);
	});

	it('deletes everything when the keys cannot be read, then the database when nothing else works, and says when not even that did', async () => {
		const { rows, fail, backend, dropped } = flaky();
		const cache = new HcTranscriptCache();
		const tails = new TailStore({ cache, backend: () => backend, enabled: () => true, timers: handTimers() });
		cache.record('rt\n/a', 1, lines(1, 2), 'h\n', 2);
		cache.record('other\n/b', 1, lines(1, 2), 'h\n', 2);
		await tails.flush();
		fail.all = true;
		await expect(tails.clear((key) => key.startsWith('rt\n'))).resolves.toBe(true);
		expect(rows.size).toBe(0);
		expect(dropped()).toBe(0);

		cache.record('rt\n/c', 1, lines(1, 2), 'h\n', 2);
		await tails.flush();
		fail.clear = true;
		await expect(tails.clear()).resolves.toBe(true);
		expect(dropped()).toBe(1);

		const stuck: TailBackend = { ...backend, drop: () => Promise.reject(new Error('blocked')) };
		const other = new TailStore({ cache: new HcTranscriptCache(), backend: () => stuck, enabled: () => true, timers: handTimers() });
		await expect(other.clear()).resolves.toBe(false);
	});

	it('in IndexedDB, opens again after a failed open, and deletes the database by name as the last resort', async () => {
		const idb = new FakeIndexedDb();
		const { cache, tails } = store(idb);
		cache.record('rt\n/a', 1, lines(1, 2), 'h\n', 2);
		await tails.flush();
		// Storage failing for a while: the write is lost, the clear still goes through once it opens.
		idb.failing = true;
		cache.record('rt\n/b', 1, lines(1, 2), 'h\n', 2);
		await tails.flush();
		idb.failing = false;
		await expect(tails.clear()).resolves.toBe(true);
		expect(idb.rows(TAIL_DB_NAME, 'tails')).toEqual([]);

		// One that never opens again: the database goes by name.
		const second = store(idb);
		second.cache.record('rt\n/c', 1, lines(1, 2), 'h\n', 2);
		await second.tails.flush();
		idb.throwOnOpen = true;
		const fresh = store(idb);
		await expect(fresh.tails.clear()).resolves.toBe(true);
		expect(idb.deleted).toEqual([TAIL_DB_NAME]);
		expect(idb.databases.has(TAIL_DB_NAME)).toBe(false);
		idb.failDelete = true;
		await expect(store(idb).tails.clear()).resolves.toBe(false);
	});
});
