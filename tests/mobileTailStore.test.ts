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
