/**
 * Read aloud's pipeline (#206, ADR-0017): the next piece fetched only once
 * the one before plays, pieces back to back, pause on the clock, stop
 * stopping the requests, the cache, the pinned chain; and the follower's
 * mapping from time to text. A fake speaker answers when the test says, and
 * a fake output keeps a clock the test moves.
 */

import { describe, expect, it } from 'vitest';
import { Reading, type AudioOutput, type ReadingHooks } from '../src/readAloud/reading';
import { PinnedChain, type SpeechVoice } from '../src/readAloud/synthesis';
import { AudioCache } from '../src/readAloud/cache';
import { alignRanges, offsetIn, positionAt, progressAt, wordAt } from '../src/readAloud/timeline';
import { VoiceError } from '../src/voice/types';

/** Audio whose duration, in seconds, is its byte length. */
function audioOf(seconds: number): ArrayBuffer {
	return new ArrayBuffer(seconds);
}

class FakeOutput implements AudioOutput<number> {
	time = 0;
	suspended = false;
	played: { duration: number; when: number; stopped: boolean }[] = [];

	now(): number {
		return this.time;
	}
	decode(data: ArrayBuffer): Promise<number> {
		return Promise.resolve(data.byteLength);
	}
	duration(buffer: number): number {
		return buffer;
	}
	play(buffer: number, when: number): { stop(): void } {
		const sound = { duration: buffer, when, stopped: false };
		this.played.push(sound);
		return {
			stop: () => {
				sound.stopped = true;
			},
		};
	}
	suspend(): void {
		this.suspended = true;
	}
	resume(): void {
		this.suspended = false;
	}
	/** Moves the clock, unless it is suspended. */
	advance(seconds: number): void {
		if (!this.suspended) this.time += seconds;
	}
}

/** A speaker whose answers the test gives, one per request. */
class FakeSpeaker {
	requests: string[] = [];
	private waiting: { resolve: (data: ArrayBuffer) => void; reject: (error: unknown) => void }[] = [];

	speak = (text: string): Promise<ArrayBuffer> => {
		this.requests.push(text);
		return new Promise((resolve, reject) => this.waiting.push({ resolve, reject }));
	};

	answer(seconds: number): void {
		this.waiting.shift()?.resolve(audioOf(seconds));
	}

	refuse(error: unknown): void {
		this.waiting.shift()?.reject(error);
	}
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function setup(texts = ['One.', 'Two.', 'Three.'], store = new Map<string, ArrayBuffer>()) {
	const output = new FakeOutput();
	const speaker = new FakeSpeaker();
	const failures: unknown[] = [];
	const hooks: ReadingHooks = { changed: () => undefined, failed: (error) => failures.push(error) };
	const reading = new Reading(texts, speaker.speak, output, store, hooks);
	return { output, speaker, reading, failures, store };
}

describe('Reading', () => {
	it('asks for the next piece only once the one before it plays', async () => {
		const { output, speaker, reading } = setup();
		reading.start();
		expect(speaker.requests).toEqual(['One.']);
		expect(reading.state).toBe('loading');
		speaker.answer(2);
		await settle();
		expect(reading.state).toBe('playing');
		expect(speaker.requests).toEqual(['One.', 'Two.']);
		speaker.answer(3);
		await settle();
		// Two is scheduled after One, but not heard yet: Three waits.
		expect(output.played.map((sound) => sound.when)).toEqual([0, 2]);
		expect(speaker.requests).toEqual(['One.', 'Two.']);
		output.advance(2.1);
		reading.tick();
		expect(speaker.requests).toEqual(['One.', 'Two.', 'Three.']);
	});

	it('plays a piece that came late from now, and ends after the last', async () => {
		const { output, speaker, reading } = setup(['One.', 'Two.']);
		reading.start();
		speaker.answer(1);
		await settle();
		output.advance(5);
		speaker.answer(1);
		await settle();
		expect(output.played.map((sound) => sound.when)).toEqual([0, 5]);
		output.advance(0.5);
		reading.tick();
		expect(reading.state).toBe('playing');
		output.advance(0.6);
		reading.tick();
		expect(reading.state).toBe('ended');
	});

	it('keeps the position through a pause', async () => {
		const { output, speaker, reading } = setup(['One.']);
		reading.start();
		speaker.answer(4);
		await settle();
		output.advance(1);
		reading.pause();
		expect(reading.state).toBe('paused');
		expect(output.suspended).toBe(true);
		output.advance(10);
		reading.tick();
		expect(reading.position()).toEqual({ piece: 0, fraction: 0.25 });
		reading.resume();
		expect(reading.state).toBe('playing');
		output.advance(3.5);
		reading.tick();
		expect(reading.state).toBe('ended');
	});

	it('asks for nothing after a stop, and keeps what was already asked for', async () => {
		const { output, speaker, reading, store } = setup();
		reading.start();
		speaker.answer(2);
		await settle();
		expect(speaker.requests).toEqual(['One.', 'Two.']);
		reading.stop();
		expect(reading.state).toBe('stopped');
		expect(output.played[0]?.stopped).toBe(true);
		speaker.answer(2);
		await settle();
		output.advance(5);
		reading.tick();
		expect(speaker.requests).toEqual(['One.', 'Two.']);
		expect(output.played).toHaveLength(1);
		expect([...store.keys()]).toEqual(['One.', 'Two.']);
	});

	it('plays again from the store without a request', async () => {
		const store = new Map<string, ArrayBuffer>([
			['One.', audioOf(1)],
			['Two.', audioOf(1)],
		]);
		const { output, speaker, reading } = setup(['One.', 'Two.'], store);
		reading.start();
		await settle();
		await settle();
		expect(output.played.map((sound) => sound.when)).toEqual([0, 1]);
		output.advance(2);
		reading.tick();
		expect(reading.state).toBe('ended');
		expect(speaker.requests).toEqual([]);
	});

	it('plays out what came before a failure, then ends, and asks for nothing more', async () => {
		const { output, speaker, reading, failures } = setup();
		reading.start();
		speaker.answer(2);
		await settle();
		speaker.refuse(new Error('boom'));
		await settle();
		expect(failures).toHaveLength(1);
		expect(reading.state).toBe('playing');
		output.advance(2);
		reading.tick();
		expect(reading.state).toBe('ended');
		expect(speaker.requests).toEqual(['One.', 'Two.']);
	});

	it('ends at once when the first piece fails', async () => {
		const { speaker, reading, failures } = setup();
		reading.start();
		speaker.refuse(new Error('boom'));
		await settle();
		expect(failures).toHaveLength(1);
		expect(reading.state).toBe('ended');
	});
});

function voice(id: string, outcomes: (number | Error)[]): SpeechVoice & { calls: number } {
	const result = {
		id,
		name: id,
		calls: 0,
		speak: (): Promise<ArrayBuffer> => {
			const outcome = outcomes[Math.min(result.calls, outcomes.length - 1)];
			result.calls += 1;
			return outcome instanceof Error ? Promise.reject(outcome) : Promise.resolve(audioOf(outcome ?? 1));
		},
	};
	return result;
}

describe('PinnedChain', () => {
	it('falls back before the first piece, then stays on the profile that answered', async () => {
		const first = voice('a', [new VoiceError('down', true)]);
		const second = voice('b', [1, new VoiceError('later', true)]);
		const chain = new PinnedChain([first, second]);
		await chain.speak('One.');
		expect(chain.pinned?.id).toBe('b');
		await expect(chain.speak('Two.')).rejects.toThrow('later');
		// The first profile is not tried again once the reading is on the second.
		expect(first.calls).toBe(1);
	});

	it('tries a transient failure once more on the same profile', async () => {
		const only = voice('a', [new VoiceError('5xx', true, true), 1]);
		const chain = new PinnedChain([only], 'a');
		await chain.speak('One.');
		expect(only.calls).toBe(2);
	});

	it('starts pinned to the profile a cached reading was spoken with', () => {
		expect(new PinnedChain([voice('a', [1]), voice('b', [1])], 'b').pinned?.id).toBe('b');
	});
});

describe('AudioCache', () => {
	it('drops the least recently used entry past its limit', () => {
		const cache = new AudioCache(2);
		cache.entry('a');
		cache.entry('b');
		cache.entry('a');
		cache.entry('c');
		expect(cache.has('a')).toBe(true);
		expect(cache.has('b')).toBe(false);
		expect(cache.has('c')).toBe(true);
	});
});

describe('the follower’s timeline', () => {
	const schedule = [
		{ when: 0, duration: 2 },
		{ when: 2, duration: 4 },
	];

	it('maps the clock to a piece and how far through it', () => {
		expect(positionAt([], 1)).toBeNull();
		expect(positionAt(schedule, 1)).toEqual({ piece: 0, fraction: 0.5 });
		expect(positionAt(schedule, 3)).toEqual({ piece: 1, fraction: 0.25 });
		// Past the last piece scheduled: its end, waiting for the next.
		expect(positionAt(schedule, 9)).toEqual({ piece: 1, fraction: 1 });
	});

	it('gives the progress by the share of characters', () => {
		const pieces = [
			{ text: 'aaaa', range: null },
			{ text: 'bbbbbbbbbbbb', range: null },
		];
		expect(progressAt(pieces, { piece: 0, fraction: 0.5 })).toBe(2 / 16);
		expect(progressAt(pieces, { piece: 1, fraction: 0.5 })).toBe(10 / 16);
		expect(progressAt(pieces, null)).toBe(0);
	});

	it('estimates the word by character share within the sentence', () => {
		const text = 'Hello brave new world.';
		const range = { start: 0, end: text.length };
		const word = wordAt(text, offsetIn(range, 0.5), range);
		expect(word && text.slice(word.start, word.end)).toBe('new');
		const last = wordAt(text, offsetIn(range, 1), range);
		expect(last && text.slice(last.start, last.end)).toBe('world.');
	});

	it('lines up the shown sentences with the rendered text, whitespace aside', () => {
		const shown = 'First sentence.\nSecond one here.\nFirst sentence.';
		const ranges = [
			{ start: 0, end: 15 },
			null,
			{ start: 16, end: 32 },
			{ start: 33, end: 48 },
		];
		const rendered = 'First  sentence.Second one\nhere.const x = 1;First sentence.';
		const aligned = alignRanges(shown, ranges, rendered);
		expect(aligned.map((range) => (range ? rendered.slice(range.start, range.end) : null))).toEqual([
			'First  sentence.',
			null,
			'Second one\nhere.',
			'First sentence.',
		]);
	});

	it('finds a sentence the renderer showed differently by its start, and leaves one it cannot find', () => {
		const shown = 'See Design#Goals for more detail on this. Missing.';
		const rendered = 'See Design > Goals for more detail on this.';
		const aligned = alignRanges(shown, [{ start: 0, end: 41 }, { start: 42, end: 50 }], rendered);
		expect(aligned[0] && rendered.slice(aligned[0].start, aligned[0].end)).toBe(rendered);
		expect(aligned[1]).toBeNull();
	});
});
