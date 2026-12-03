/**
 * What the remote transcript path costs, in round trips and characters
 * over the connection: first paint, a poll with and without new lines, an
 * image's bytes, "Load earlier turns", and a view opened again. Read
 * through `fileReadRig` (`./fixtures/fakeHc.ts`), which counts what goes
 * out together as one round trip, so a regression shows up as a number.
 */
import { describe, expect, it, vi } from 'vitest';
import type { HcTimers } from '../src/hc/client';
import type { HcTerminal } from '../src/hc/model';
import { HcTranscriptSource, type HcTranscriptOptions } from '../src/hc/transcriptSource';
import { SessionModelRegistry, type PaneSnapshot, type SessionWatcher } from '../src/native/sessionModel';
import type { ImageEntry } from '../src/native/conversation';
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
		// The follow-on read, with line 1 beside it: its anchor is too long
		// to send again.
		expect(tail.rig.rounds()).toBe(3);
		expect(tail.batches[0]?.round).toBe(2);
		expect(tail.batches.flatMap((batch) => batch.lines)).toEqual(lines.slice(240));
		const page = lines.slice(240).reduce((sum, line) => sum + line.length + 1, 0);
		// The page and line 1 twice; never the anchor again.
		expect(tail.rig.chars()).toBe(page + 2 * ((lines[0] as string).length + 1));
		tail.stream.close();
	});

	it('polls while working in one round trip and one read on the core, sending nothing old', async () => {
		const files = new Map([[PATH, session(1000)]]);
		const tail = tailOn(files, 'working', { now: () => 0 });
		await tail.rig.idle();
		// Before: every 2 s.
		expect(tail.delays()).toEqual([500]);
		// Nothing new: the short anchor alone. Before: the same, 1 round trip, 2,538 characters.
		let look = tail.rig.mark();
		tail.fire(500);
		await tail.rig.idle();
		expect(look.calls().map(({ offset, limit }) => [offset, limit])).toEqual([[1000, 4000]]);
		expect([look.rounds(), look.chars()]).toEqual([1, 2538]);
		// Two new lines. Before: the anchor and them, then line 1: 2 round trips, 4,050.
		files.set(PATH, `${files.get(PATH)}{"type":"progress","n":1001}\n{"type":"progress","n":1002}\n`);
		look = tail.rig.mark();
		tail.fire(500);
		await tail.rig.idle();
		expect(look.calls().map(({ offset, limit }) => [offset, limit])).toEqual([[1000, 4000]]);
		expect([look.rounds(), look.chars()]).toEqual([1, 2538 + 58]);
		expect(tail.batches.at(-1)?.lines).toEqual(['{"type":"progress","n":1001}', '{"type":"progress","n":1002}']);
		tail.stream.close();
	});

	it('does not send a long last line again on every poll, and still checks it now and then', async () => {
		const big = `{"type":"user","toolUseResult":"${'y'.repeat(1 << 20)}"}`;
		const files = new Map([[PATH, session(1000, big)]]);
		const tail = tailOn(files, 'working', { now: () => 0 });
		await tail.rig.idle();
		const head = (files.get(PATH) as string).indexOf('\n') + 1;
		// Sixteen looks with nothing new. Before: 16 round trips, 16.8 MB.
		const looks = tail.rig.mark();
		for (let i = 0; i < 16; i++) {
			tail.fire(500);
			await tail.rig.idle();
		}
		expect(looks.rounds()).toBe(16);
		// Line 1 and nothing past the end on fifteen, the anchor on the sixteenth.
		expect(looks.calls().filter((call) => call.offset === 1001)).toHaveLength(15);
		expect(looks.chars()).toBe(15 * head + big.length + 1);
		tail.stream.close();
	});

	it('backs the working poll off as looks get slower, up to 2 s', async () => {
		const files = new Map([[PATH, session(100)]]);
		let clock = 0;
		const rig = fileReadRig(files);
		const { scope } = scopeOf('working');
		const paced = async (msPerRead: number): Promise<number[]> => {
			const { timers, fire, delays } = manualTimers();
			const source = new HcTranscriptSource(
				{
					request: <T,>(method: string, params: unknown): Promise<T> => {
						clock += msPerRead;
						return rig.reader.request<T>(method, params);
					},
				},
				scope,
				{ timers, now: () => clock },
			);
			const stream = source.open(PATH, () => {}, { startNearEnd: true });
			await rig.idle();
			fire(500);
			await rig.idle();
			const after = delays();
			stream.close();
			return after;
		};
		// The first look reads twice (line 1, then the page): 30 ms, paced to 25
		// times that, 750 (a 4 % share of the core); 60 ms to 1500.
		expect(await paced(15)).toEqual([750]);
		expect(await paced(30)).toEqual([1500]);
		expect(await paced(40)).toEqual([2000]);
		expect(await paced(400)).toEqual([2000]);
		expect(await paced(1)).toEqual([500]);
	});
});

const PANE: PaneSnapshot = {
	paneId: 't1',
	cwd: '/root/vault',
	agentSession: 's-1',
	agentStatus: 'idle',
	transcriptPath: PATH,
};

function watcher(): SessionWatcher {
	return {
		snapshot: (paneId) => (paneId === PANE.paneId ? PANE : null),
		onSession: () => () => {},
		onStatus: () => () => {},
		onMembership: () => () => {},
	};
}

const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

/** A Claude session of `count` turns of about 6 KB each; turn `imageAt` sends a picture. */
function claudeSession(count: number, imageAt = 0): string {
	const lines: string[] = [];
	for (let n = 1; n <= count; n++) {
		const parent = n === 1 ? 'null' : `"a${n - 1}-3"`;
		if (n === imageAt) {
			lines.push(
				`{"type":"user","message":{"role":"user","content":[{"type":"text","text":"What is this? [Image #1]"},{"type":"image","source":{"type":"base64","media_type":"image/png","data":"${PIXEL}"}}]},"uuid":"u${n}","parentUuid":${parent}}`,
			);
		} else {
			lines.push(`{"type":"user","message":{"role":"user","content":"Question ${n}"},"uuid":"u${n}","parentUuid":${parent}}`);
		}
		for (let k = 1; k <= 3; k++) {
			const text = `Answer ${n}.${k} ${'z'.repeat(2000)}`;
			lines.push(
				`{"type":"assistant","message":{"id":"m${n}-${k}","role":"assistant","content":[{"type":"text","text":"${text}"}]},"uuid":"a${n}-${k}","parentUuid":"u${n}"}`,
			);
		}
	}
	return `${lines.join('\n')}\n`;
}

function modelOn(files: Map<string, string>, releaseGraceMs = 30_000) {
	const rig = fileReadRig(files);
	const { timers, fire } = manualTimers();
	const { scope } = scopeOf('idle');
	const source = new HcTranscriptSource(rig.reader, scope, { timers });
	const registry = new SessionModelRegistry({
		watcher: () => watcher(),
		source: () => source,
		home: '',
		timers,
		subagentTimers: timers,
		releaseGraceMs,
	});
	return { rig, registry, fire, source };
}

const imagesOf = (model: { state: { turns: { entries: { kind: string }[] }[] } }): ImageEntry[] =>
	model.state.turns.flatMap((turn) => turn.entries.filter((entry): entry is ImageEntry => entry.kind === 'image'));

describe('the session model over the remote path, counted', () => {
	it('paints a view opened again from memory, with no round trip, then checks it in one', async () => {
		const files = new Map([[PATH, claudeSession(200)]]);
		const { rig, registry } = modelOn(files, 0);
		let handle = registry.acquire('asher', 't1');
		await rig.idle();
		const turns = handle.model.state.turns.map((turn) => turn.id);
		expect(turns.length).toBeGreaterThan(0);
		handle.release();
		const look = rig.mark();
		handle = registry.acquire('asher', 't1');
		// Before: nothing until a fresh first look, 7 round trips and 264,728 characters.
		expect(handle.model.loaded).toBe(true);
		expect(handle.model.state.turns.map((turn) => turn.id)).toEqual(turns);
		expect(look.calls()).toEqual([]);
		await rig.idle();
		// The short anchor, read again: the file still says it, and nothing is new.
		expect(look.calls().map(({ offset, limit }) => [offset, limit])).toEqual([[800, 4000]]);
		expect(look.rounds()).toBe(1);
		expect(look.chars()).toBeLessThan(2500);
		expect(handle.model.state.turns.map((turn) => turn.id)).toEqual(turns);
		handle.release();
	});

	it('starts over at the end when the file is not what it remembered', async () => {
		const files = new Map([[PATH, claudeSession(200)]]);
		const { rig, registry } = modelOn(files, 0);
		let handle = registry.acquire('asher', 't1');
		await rig.idle();
		handle.release();
		// Another session under the same path, shorter than what was read.
		files.set(PATH, claudeSession(3).replace(/Question/g, 'Other'));
		handle = registry.acquire('asher', 't1');
		await rig.idle();
		expect(handle.model.state.turns).toHaveLength(3);
		expect(JSON.stringify(handle.model.state.turns)).toContain('Other 1');
		handle.release();
		// And the next view remembers the new one.
		const look = rig.mark();
		handle = registry.acquire('asher', 't1');
		expect(handle.model.state.turns).toHaveLength(3);
		await rig.idle();
		expect(look.rounds()).toBe(1);
		handle.release();
	});

	it('loads earlier turns by reading only the lines it skipped, folding the rest from memory', async () => {
		const files = new Map([[PATH, claudeSession(200)]]);
		const { rig, registry, fire } = modelOn(files);
		const handle = registry.acquire('asher', 't1');
		await rig.idle();
		const skipped = rig.calls[1]?.offset as number;
		expect(skipped).toBeGreaterThan(1);
		const look = rig.mark();
		handle.model.loadEarlier();
		await rig.idle();
		await vi.waitFor(() => expect(handle.model.loadingEarlier).toBe(false));
		// Before: the whole file again, 1,310,778 characters.
		expect(look.calls().map(({ offset, limit }) => [offset, limit])).toEqual([[1, skipped - 1]]);
		const text = files.get(PATH) as string;
		const before = text.split('\n').slice(0, skipped - 1).join('\n').length + 1;
		expect(look.chars()).toBe(before);
		expect(look.rounds()).toBe(1);
		// What it holds is the page a read of the whole file holds.
		const ids = handle.model.state.turns.map((turn) => turn.id);
		expect(ids).toEqual(Array.from({ length: 100 }, (_, i) => `u${101 + i}`));
		// And it follows on as the tail.
		files.set(PATH, `${text}{"type":"user","message":{"role":"user","content":"Question 201"},"uuid":"u201","parentUuid":"a200-3"}\n`);
		fire(15_000);
		await rig.idle();
		expect(handle.model.state.turns.at(-1)?.id).toBe('u201');
		handle.release();
	});

	it('reads an image from the one record that holds it: from memory in the tail, one line before it', async () => {
		const files = new Map([[PATH, claudeSession(200, 195)]]);
		const { rig, registry } = modelOn(files);
		const handle = registry.acquire('asher', 't1');
		await rig.idle();
		let image = imagesOf(handle.model)[0] as ImageEntry;
		let look = rig.mark();
		// Before: the whole file, in one round trip.
		await expect(handle.model.readImage(image)).resolves.toEqual({ mediaType: 'image/png', data: PIXEL });
		expect(look.calls()).toEqual([]);
		handle.release();

		const early = modelOn(new Map([[PATH, claudeSession(100, 3)]]));
		const other = early.registry.acquire('asher', 't1');
		await early.rig.idle();
		other.model.loadEarlier();
		await early.rig.idle();
		await vi.waitFor(() => expect(imagesOf(other.model)).toHaveLength(1));
		image = imagesOf(other.model)[0] as ImageEntry;
		look = early.rig.mark();
		await expect(other.model.readImage(image)).resolves.toEqual({ mediaType: 'image/png', data: PIXEL });
		const text = claudeSession(100, 3);
		const record = text.split('\n')[8] as string;
		expect(record).toContain('"uuid":"u3"');
		expect(look.calls().map(({ offset, limit }) => [offset, limit])).toEqual([[9, 1]]);
		expect([look.rounds(), look.chars()]).toEqual([1, record.length + 1]);
		other.release();
	});

	it('reads the whole file for an image whose line it placed wrong', async () => {
		// A blank line after the record, in the same batch, is counted before
		// it, so the line noted is one past the record's.
		const text = claudeSession(20, 18).replace('"uuid":"u18","parentUuid":"a17-3"}\n', '"uuid":"u18","parentUuid":"a17-3"}\n\n');
		expect(text).toContain('}\n\n');
		const files = new Map([[PATH, text]]);
		const { rig, registry } = modelOn(files);
		const handle = registry.acquire('asher', 't1');
		await rig.idle();
		const image = imagesOf(handle.model)[0] as ImageEntry;
		const look = rig.mark();
		await expect(handle.model.readImage(image)).resolves.toEqual({ mediaType: 'image/png', data: PIXEL });
		expect(look.calls().map(({ offset }) => offset)).toEqual([1]);
		expect(look.chars()).toBe(text.length);
		handle.release();
	});
});
