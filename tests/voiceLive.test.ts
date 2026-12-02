/**
 * Live transcription's parts (issue #201): the resampler, WAV and base64,
 * the pause segmenter, the pending span, and the context passed as a
 * prompt without the bare-word trap.
 */

import { describe, expect, it } from 'vitest';
import { PendingSpan } from '../src/voice/pendingSpan';
import { contextTail, promptWithContext } from '../src/voice/openai';
import { Resampler, floatToInt16, int16Base64, rms, wavBytes } from '../src/voice/pcm';
import { PauseSegmenter, worthSending, type Segment } from '../src/voice/segmenter';
import { hush, speech, tone } from './fixtures/audio';

/** Feeds `samples` in chunks of `size`, as the tap does. */
function feed(push: (chunk: Float32Array) => void, samples: Float32Array, size = 1024): void {
	for (let at = 0; at < samples.length; at += size) push(samples.subarray(at, at + size));
}

describe('the resampler', () => {
	it('takes 48 kHz to 16 kHz in chunks of any size, the length a third', () => {
		const resampler = new Resampler(48_000, 16_000);
		const input = tone(1000, 48_000);
		let total = 0;
		const parts: Float32Array[] = [];
		feed((chunk) => {
			const out = resampler.process(chunk);
			total += out.length;
			parts.push(out);
		}, input, 777);
		expect(Math.abs(total - 16_000)).toBeLessThanOrEqual(2);
		// The tone survives: its level is about the same.
		const joined = new Float32Array(total);
		let at = 0;
		for (const part of parts) {
			joined.set(part, at);
			at += part.length;
		}
		expect(rms(joined, 100, total - 100)).toBeCloseTo(rms(input), 1);
	});

	it('takes 44.1 kHz down and 16 kHz up to 24 kHz', () => {
		expect(Math.abs(new Resampler(44_100, 16_000).process(tone(500, 44_100)).length - 8000)).toBeLessThanOrEqual(2);
		expect(Math.abs(new Resampler(16_000, 24_000).process(tone(500)).length - 12_000)).toBeLessThanOrEqual(2);
	});

	it('passes the same rate through', () => {
		const input = tone(10);
		expect(new Resampler(16_000, 16_000).process(input)).toBe(input);
	});
});

describe('PCM as files and frames', () => {
	it('writes a 16 kHz mono WAV header', () => {
		const bytes = wavBytes(Int16Array.from([1, -1, 300]), 16_000);
		const view = new DataView(bytes);
		expect(bytes.byteLength).toBe(50);
		expect(String.fromCharCode(...new Uint8Array(bytes, 0, 4))).toBe('RIFF');
		expect(view.getUint32(24, true)).toBe(16_000);
		expect(view.getUint16(22, true)).toBe(1);
		expect(view.getInt16(48, true)).toBe(300);
	});

	it('clips floats to 16 bits and encodes them as little-endian base64', () => {
		expect(Array.from(floatToInt16(Float32Array.from([0, 1, -1, 2])))).toEqual([0, 32767, -32768, 32767]);
		expect(int16Base64(Int16Array.from([1, 256]))).toBe(btoa(String.fromCharCode(1, 0, 0, 1)));
	});
});

describe('the pause segmenter', () => {
	function run(...parts: Float32Array[]): Segment[] {
		const segments: Segment[] = [];
		const segmenter = new PauseSegmenter((segment) => segments.push(segment));
		for (const part of parts) feed((chunk) => segmenter.push(chunk), part);
		segmenter.flush();
		return segments;
	}

	it('cuts at a pause after speech, and the rest at the end', () => {
		const segments = run(hush(500), speech(2000), hush(1000), speech(1500), hush(200));
		expect(segments).toHaveLength(2);
		expect(segments.every((segment) => worthSending(segment))).toBe(true);
		expect(segments[0]!.speechMs).toBeGreaterThanOrEqual(1400);
		// Cut once the pause reached 700 ms.
		expect(segments[0]!.endMs - segments[0]!.lastSpeechMs).toBe(700);
	});

	it('does not cut at a short pause, or a short segment', () => {
		expect(run(speech(2000), hush(400), speech(2000))).toHaveLength(1);
		expect(run(speech(600), hush(800), speech(2000))).toHaveLength(1);
	});

	it('drops long silence before speech, keeping a short lead-in', () => {
		const [segment] = run(hush(5000), speech(2000), hush(800));
		expect(segment!.samples.length / 16).toBeLessThan(2000 + 300 + 800 + 40);
		expect(segment!.samples.length / 16).toBeGreaterThan(2000 + 250);
	});

	it('marks a segment with no speech as not worth sending', () => {
		const segments = run(speech(2000), hush(1000), hush(3000));
		expect(segments.filter((segment) => worthSending(segment))).toHaveLength(1);
	});

	it('cuts at 25 s whatever is happening', () => {
		const segments = run(speech(30_000));
		expect(segments).toHaveLength(2);
		expect(segments[0]!.samples.length).toBe(25 * 16_000);
	});

	it('follows a noisy room up, so steady noise is not speech', () => {
		const segments = run(tone(10_000, 16_000, 0.01, 60), speech(2000), tone(1000, 16_000, 0.01, 60)).filter((segment) => worthSending(segment));
		expect(segments).toHaveLength(1);
		expect(segments[0]!.speechMs).toBeLessThan(2000);
	});
});

describe('the context passed as a prompt', () => {
	it('passes the end of the text so far, starting on a whole word', () => {
		const text = `${'ord '.repeat(80)}og her slutter teksten nå.`;
		const tail = contextTail(text);
		expect(tail.length).toBeLessThanOrEqual(200);
		expect(tail.endsWith('og her slutter teksten nå.')).toBe(true);
		expect(tail.startsWith('ord ')).toBe(true);
	});

	it('passes nothing shorter than four words: a bare word makes Whisper drop the first word', () => {
		expect(contextTail('innloggingen')).toBe('');
		expect(contextTail('Hei, kan du')).toBe('');
		expect(contextTail('Hei, kan du se')).toBe('Hei, kan du se');
	});

	it('puts the profile’s prompt first', () => {
		expect(promptWithContext('Dette er en melding.', 'Hei, kan du se på feilen?')).toBe('Dette er en melding. Hei, kan du se på feilen?');
		expect(promptWithContext('', 'ja')).toBe('');
	});
});

describe('the pending span', () => {
	function box(initial: string) {
		const state = { value: initial };
		const span = new PendingSpan({ read: () => state.value, write: (value) => void (state.value = value) });
		return { state, span };
	}

	it('grows after the text, replaced in place, and stop finalises it', () => {
		const { state, span } = box('Fix this:');
		span.show('the login');
		expect(state.value).toBe('Fix this: the login');
		span.show('the login page fails');
		expect(state.value).toBe('Fix this: the login page fails');
		span.finish('The login page fails.');
		expect(state.value).toBe('Fix this: The login page fails.');
		expect(span.active).toBe(false);
		// Forgotten: a later span starts after it.
		span.show('more');
		expect(state.value).toBe('Fix this: The login page fails. more');
	});

	it('cancel removes only the span, with its space', () => {
		const { state, span } = box('Keep me');
		span.show('words');
		span.remove();
		expect(state.value).toBe('Keep me');
		const empty = box('');
		empty.span.show('words');
		expect(empty.state.value).toBe('words');
		empty.span.remove();
		expect(empty.state.value).toBe('');
	});

	it('follows text typed before it and leaves text typed after it', () => {
		const { state, span } = box('A');
		span.show('one two');
		// Each edit as the text area reports it.
		state.value = `Typed. ${state.value}`;
		span.sync();
		state.value = `${state.value} and after`;
		span.sync();
		span.show('one two three');
		expect(state.value).toBe('Typed. A one two three and after');
		span.remove();
		expect(state.value).toBe('Typed. A and after');
	});

	it('follows one edit it was not told of, before or after it', () => {
		const { state, span } = box('A');
		span.show('one two');
		state.value = `Typed. ${state.value}`;
		span.show('one two three');
		expect(state.value).toBe('Typed. A one two three');
		state.value = `${state.value} and after`;
		span.remove();
		expect(state.value).toBe('Typed. A and after');
	});

	it('leaves a span the user edited, and starts a new one at the end', () => {
		const { state, span } = box('A');
		span.show('one two');
		state.value = 'A one TWO';
		span.show('one two three');
		expect(state.value).toBe('A one TWO one two three');
	});

	it('never takes text the box held before for an edited span (cancel)', () => {
		const { state, span } = box('say hello');
		span.show('hello');
		expect(state.value).toBe('say hello hello');
		// The user corrects the live word, then cancels.
		state.value = 'say hello hallo';
		span.sync();
		span.remove();
		expect(state.value).toBe('say hello hallo');
	});

	it('never takes text the box held before for a deleted span (cancel and update)', () => {
		const { state, span } = box('Remember hello world');
		span.show('hello world');
		state.value = 'Remember hello world';
		span.remove();
		expect(state.value).toBe('Remember hello world');
		const again = box('Remember hello world');
		again.span.show('hello world');
		again.state.value = 'Remember hello world';
		again.span.show('hello world again');
		expect(again.state.value).toBe('Remember hello world hello world again');
	});

	it('leaves the box alone when edits on both sides of the span were not reported', () => {
		const { state, span } = box('hello');
		span.show('hello');
		state.value = `Typed. ${state.value} and after`;
		span.remove();
		expect(state.value).toBe('Typed. hello hello and after');
	});

	it('finishes with no span by adding at the end, and an empty result removes the span', () => {
		const { state, span } = box('Text');
		span.finish('final');
		expect(state.value).toBe('Text final');
		span.show('live');
		span.finish('  ');
		expect(state.value).toBe('Text final');
	});
});
