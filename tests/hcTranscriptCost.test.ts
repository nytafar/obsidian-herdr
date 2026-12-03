/**
 * What the remote transcript path costs, in round trips and characters
 * over the connection: first paint, a poll with and without new lines, an
 * image's bytes, "Load earlier turns", and a view opened again. Read
 * through `fileReadRig` (`./fixtures/fakeHc.ts`), which counts what goes
 * out together as one round trip, so a regression shows up as a number.
 */
import { describe, expect, it } from 'vitest';
import type { HcTimers } from '../src/hc/client';
import type { HcTerminal } from '../src/hc/model';
import { HcTranscriptSource, type HcTranscriptOptions } from '../src/hc/transcriptSource';
import { SESSION_LABEL_KEY } from '../src/sessionHook/label';
import { fileReadRig } from './fixtures/fakeHc';

const PATH = '/root/.claude/projects/-root-vault/s-1.jsonl';

function manualTimers() {
	const pending = new Map<number, { callback: () => void; ms: number }>();
	let next = 1;
	const timers: HcTimers = {
		set: (callback, ms) => {
			const id = next++;
			pending.set(id, { callback, ms });
			return id;
		},
		clear: (handle) => {
			pending.delete(handle as number);
		},
	};
	const fire = (ms: number): number => {
		let fired = 0;
		for (const [id, entry] of [...pending]) {
			if (entry.ms !== ms) continue;
			pending.delete(id);
			entry.callback();
			fired++;
		}
		return fired;
	};
	const delays = (): number[] => [...pending.values()].map((entry) => entry.ms).sort((a, b) => a - b);
	return { timers, fire, delays };
}

/** The terminal whose label names {@link PATH}, in the state `state`. */
function scopeOf(state: string) {
	const terminal = {
		address: 't1',
		labels: { [SESSION_LABEL_KEY]: JSON.stringify({ v: 1, session: 's-1', pid: 4242, transcript: PATH }) },
		status: { state, app: 'claude-code' },
		reported: true,
	} as unknown as HcTerminal;
	return {
		terminal,
		scope: { terminals: () => [terminal], onIngested: () => () => {} },
	};
}

/**
 * A session of `count` lines of 500 to 4000 characters (2250 on average,
 * about what a real one's tail runs to: 125 lines make 256 KB), with
 * `last` as its last line when given.
 */
function session(count: number, last?: string): string {
	const lines: string[] = [];
	for (let n = 1; n <= count; n++) {
		const size = 500 + ((n * 7919) % 3500);
		lines.push(`{"type":"progress","n":${n},"pad":"${'x'.repeat(size)}"}`);
	}
	if (last !== undefined) lines[count - 1] = last;
	return `${lines.join('\n')}\n`;
}

function tailOn(files: Map<string, string>, state = 'idle', options: HcTranscriptOptions = {}) {
	const rig = fileReadRig(files);
	const { timers, fire, delays } = manualTimers();
	const { scope, terminal } = scopeOf(state);
	const source = new HcTranscriptSource(rig.reader, scope, { timers, ...options });
	const batches: { lines: string[]; skipped: number; restart: boolean; round: number }[] = [];
	const stream = source.open(
		PATH,
		(lines, restart, _tail, skipped) =>
			batches.push({ lines, skipped: skipped ?? 0, restart: restart === true, round: rig.rounds() }),
		{ startNearEnd: true },
	);
	return { rig, fire, delays, batches, stream, source, terminal };
}

describe('the remote transcript path, counted', () => {
	it('paints a session’s tail in two round trips: line 1, then one page back from the end', async () => {
		const files = new Map([[PATH, session(1000)]]);
		const tail = tailOn(files);
		await tail.rig.idle();
		// Before: line 1, then pages of 32 lines until 256 KB, then the anchor
		// read again: 6 round trips, 293,097 characters.
		expect(tail.rig.calls.map(({ offset, limit }) => [offset, limit])).toEqual([
			[1, 1],
			[841, 160],
		]);
		expect(tail.rig.rounds()).toBe(2);
		expect(tail.rig.chars()).toBe(365_695);
		expect(tail.batches).toHaveLength(1);
		expect(tail.batches[0]).toMatchObject({ skipped: 840, round: 2 });
		expect(tail.batches[0]?.lines).toHaveLength(160);
		tail.stream.close();
	});

	it('sizes the page after a short first one from its characters per line', async () => {
		// Lines of about 600 characters: 160 hold 96 KB, and the next page is
		// sized to reach 256 KB with a margin, so three round trips, not more.
		const lines = Array.from({ length: 1000 }, (_, i) => `{"type":"progress","n":${i + 1},"pad":"${'x'.repeat(580)}"}`);
		const files = new Map([[PATH, `${lines.join('\n')}\n`]]);
		const tail = tailOn(files);
		await tail.rig.idle();
		expect(tail.rig.calls.map(({ offset, limit }) => [offset, limit])).toEqual([
			[1, 1],
			[841, 160],
			[521, 320],
		]);
		expect(tail.rig.rounds()).toBe(3);
		expect(tail.batches[0]?.lines).toHaveLength(480);
		tail.stream.close();
	});

	it('reads no more than the first page’s lines when they are large, whatever they cost', async () => {
		// The last 200 lines are 100 KB each, so the first page of 160 is 16
		// MB: hc's 8 MB cap cuts it, the older half is painted first and the
		// newer half follows in one more read. Nothing before the page is
		// read; this is the price of a first page sized for usual lines (32
		// lines a page read 3.2 MB here), bounded by the page's line count.
		const big = (n: number): string => `{"type":"user","n":${n},"toolUseResult":"${'y'.repeat(100_000)}"}`;
		const lines = Array.from({ length: 400 }, (_, i) => (i < 200 ? `{"n":${i + 1}}` : big(i + 1)));
		const files = new Map([[PATH, `${lines.join('\n')}\n`]]);
		const tail = tailOn(files);
		await tail.rig.idle();
		expect(tail.rig.calls.slice(0, 2).map(({ offset, limit }) => [offset, limit])).toEqual([
			[1, 1],
			[241, 160],
		]);
		expect(tail.rig.calls.every((call) => call.offset === 1 || call.offset >= 241)).toBe(true);
		// The follow-on read, and line 1 again to compare the head.
		expect(tail.rig.rounds()).toBe(4);
		expect(tail.batches[0]?.round).toBe(2);
		expect(tail.batches.flatMap((batch) => batch.lines)).toEqual(lines.slice(240));
		const page = lines.slice(240).reduce((sum, line) => sum + line.length + 1, 0);
		// The page, line 1 twice, and the line the follow-on read is anchored on.
		expect(tail.rig.chars()).toBe(page + 2 * ((lines[0] as string).length + 1) + (lines[321] as string).length + 1);
		tail.stream.close();
	});
});
