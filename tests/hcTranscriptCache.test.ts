/**
 * The newest lines of transcripts read lately (`src/hc/transcriptCache.ts`):
 * joined on as a tail reads on, replaced when they come from elsewhere,
 * and bounded per entry, in entries and in characters.
 */
import { describe, expect, it } from 'vitest';
import { HcTranscriptCache } from '../src/hc/transcriptCache';

const lines = (from: number, to: number, size = 9): string[] =>
	Array.from({ length: to - from + 1 }, (_, i) => `${String(from + i).padStart(size - 1, '0')}\n`);

describe('the transcript cache', () => {
	it('joins lines that follow on or overlap, and takes the place of ones that do not', () => {
		const cache = new HcTranscriptCache();
		cache.record('k', 5, lines(5, 7), 'h\n', 7);
		cache.record('k', 7, lines(7, 9), 'h\n', 9);
		expect(cache.get('k')).toEqual({ first: 5, lines: lines(5, 9), identity: 'h\n', position: 9 });
		expect(cache.line('k', 6)).toBe(lines(6, 6)[0]);
		expect(cache.line('k', 4)).toBeUndefined();
		// A gap: what it held is no longer the newest lines.
		cache.record('k', 20, lines(20, 21), 'h\n', 21);
		expect(cache.get('k')?.first).toBe(20);
		// Another file under the same path.
		cache.record('k', 21, lines(21, 22), 'other\n', 22);
		expect(cache.get('k')).toEqual({ first: 21, lines: lines(21, 22), identity: 'other\n', position: 22 });
		cache.drop('k');
		expect(cache.get('k')).toBeUndefined();
		expect(cache.size).toBe(0);
	});

	it('drops lines from the front past its bound, never the last one', () => {
		const cache = new HcTranscriptCache({ entryChars: 30 });
		cache.record('k', 1, lines(1, 10), 'h\n', 10);
		expect(cache.get('k')).toMatchObject({ first: 8, lines: lines(8, 10) });
		cache.record('k', 11, [`${'x'.repeat(100)}\n`], 'h\n', 11);
		expect(cache.get('k')).toMatchObject({ first: 11 });
		expect(cache.size).toBe(101);
	});

	it('lets the least recently used entry go past its entries and characters', () => {
		const cache = new HcTranscriptCache({ entries: 2, chars: 40 });
		cache.record('a', 1, lines(1, 2), 'h\n', 2);
		cache.record('b', 1, lines(1, 2), 'h\n', 2);
		cache.get('a');
		cache.record('c', 1, lines(1, 2), 'h\n', 2);
		expect([cache.has('a'), cache.has('b'), cache.has('c')]).toEqual([true, false, true]);
		cache.record('a', 3, lines(3, 4), 'h\n', 4);
		// 36 + 18 is past 40: the older entry goes, the one written stays.
		expect([cache.has('a'), cache.has('c')]).toEqual([true, false]);
		expect(cache.size).toBe(36);
	});

	it('hands out a copy, which later lines do not change', () => {
		const cache = new HcTranscriptCache();
		cache.record('k', 1, lines(1, 2), 'h\n', 2);
		const held = cache.get('k');
		cache.record('k', 3, lines(3, 3), 'h\n', 3);
		expect(held?.lines).toHaveLength(2);
	});

	it('keeps the position the source gives as it is, whatever its shape, and moves it with each record', () => {
		const cache = new HcTranscriptCache();
		cache.record('k', 1, lines(1, 2), 'p3Kq', { epoch: 'p3Kq', offset: 18 });
		cache.record('k', 3, lines(3, 3), 'p3Kq', { epoch: 'p3Kq', offset: 27 });
		expect(cache.peek('k')).toEqual({ first: 1, lines: lines(1, 3), identity: 'p3Kq', position: { epoch: 'p3Kq', offset: 27 } });
		// Lines already held move nothing.
		cache.record('k', 2, lines(2, 3), 'p3Kq', { epoch: 'p3Kq', offset: 99 });
		expect(cache.peek('k')?.position).toEqual({ epoch: 'p3Kq', offset: 27 });
	});

	it('says which entry changed and why', () => {
		const cache = new HcTranscriptCache({ entries: 1 });
		const seen: string[] = [];
		const off = cache.onChange((key, change) => seen.push(`${key}:${change}`));
		cache.record('a', 1, lines(1, 1), 'h\n', 1);
		cache.get('a');
		cache.peek('a');
		cache.record('b', 1, lines(1, 1), 'h\n', 1);
		cache.drop('b');
		off();
		cache.record('c', 1, lines(1, 1), 'h\n', 1);
		expect(seen).toEqual(['a:record', 'a:use', 'b:record', 'a:evict', 'b:drop']);
	});

	it('takes back an entry kept elsewhere only where it holds none, as the least recently used', () => {
		const cache = new HcTranscriptCache({ entries: 2 });
		cache.record('a', 4, lines(4, 5), 'h\n', 5);
		cache.seed('a', { first: 1, lines: lines(1, 2), identity: 'h\n', position: 2 });
		expect(cache.peek('a')?.first).toBe(4);
		cache.seed('b', { first: 1, lines: lines(1, 2), identity: 'h\n', position: 2 });
		expect(cache.keys()).toEqual(['b', 'a']);
		// Full: a seed does not push out what memory holds.
		cache.seed('c', { first: 1, lines: lines(1, 2), identity: 'h\n', position: 2 });
		expect(cache.keys()).toEqual(['b', 'a']);
		cache.clear((key) => key === 'b');
		expect(cache.keys()).toEqual(['a']);
		cache.clear();
		expect(cache.size).toBe(0);
	});
});
