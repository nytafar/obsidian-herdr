/**
 * Cutting a take at pauses (issue #201), with a level check and nothing
 * more: no Silero (onnxruntime would not fit one `main.js`,
 * `findings/prior-art-voice-input-client.md`).
 *
 * The samples come in at 16 kHz ({@link PCM_RATE}) and are judged in 20 ms
 * windows. A window is speech when its RMS is over the louder of a fixed
 * floor and a multiple of the noise floor, which follows the quietest
 * windows down at once and drifts up slowly, so a fan or a room's hum
 * raises it and speech does not. A segment is cut once it has some speech,
 * is long enough, and the speech has paused for {@link PAUSE_MS}; or at
 * {@link MAX_SEGMENT_MS} whatever is happening, since Whisper reads 30 s at
 * a time. A stretch of silence with no speech is dropped as it goes, past a
 * short lead-in kept so a first syllable is not clipped.
 *
 * Each segment says how much speech it holds, so the caller can skip a
 * silent one: Whisper invents text from silence.
 *
 * The same cuts tell a realtime session when to commit (`./realtime.ts`).
 *
 * Shared by both halves (ADR-0012): arithmetic only.
 */

import { PCM_RATE, floatToInt16, joinInt16, rms } from './pcm';

/** One window, 20 ms. */
export const WINDOW_MS = 20;
/** Silence after speech that ends a segment. */
export const PAUSE_MS = 700;
/** Shorter segments are not cut, however long the pause. */
export const MIN_SEGMENT_MS = 1500;
/** A segment is cut here whatever is happening. */
export const MAX_SEGMENT_MS = 25_000;
/** Less speech than this in a segment, and it is not worth sending. */
export const MIN_SPEECH_MS = 250;
/** Silence kept before speech starts, so the first syllable is whole. */
export const LEAD_IN_MS = 300;
/** No window under this RMS is speech, however quiet the room. */
export const SPEECH_FLOOR_RMS = 0.006;
/** Speech is this many times the noise floor. */
export const SPEECH_OVER_NOISE = 3;

const WINDOW = (PCM_RATE * WINDOW_MS) / 1000;

/** A piece of the take, cut at a pause. */
export interface Segment {
	/** 16 kHz, 16-bit, mono. */
	samples: Int16Array;
	/** How much of it was speech. */
	speechMs: number;
	/** Where it ended, in ms of the take's live audio. */
	endMs: number;
	/** Where its last speech ended, in ms of the take's live audio. */
	lastSpeechMs: number;
}

export interface SegmenterOptions {
	pauseMs?: number;
	minSegmentMs?: number;
	maxSegmentMs?: number;
}

export class PauseSegmenter {
	private chunks: Int16Array[] = [];
	private samples = 0;
	private pending = new Float32Array(0);
	private speechMs = 0;
	private silenceMs = 0;
	private noise = -1;
	private totalMs = 0;
	private lastSpeechMs = 0;
	private readonly pauseMs: number;
	private readonly minSegmentMs: number;
	private readonly maxSegmentMs: number;

	constructor(
		private readonly onSegment: (segment: Segment) => void,
		options: SegmenterOptions = {},
	) {
		this.pauseMs = options.pauseMs ?? PAUSE_MS;
		this.minSegmentMs = options.minSegmentMs ?? MIN_SEGMENT_MS;
		this.maxSegmentMs = options.maxSegmentMs ?? MAX_SEGMENT_MS;
	}

	/** Samples at 16 kHz, in any chunk size. */
	push(input: Float32Array): void {
		let source = input;
		if (this.pending.length > 0) {
			source = new Float32Array(this.pending.length + input.length);
			source.set(this.pending, 0);
			source.set(input, this.pending.length);
		}
		let at = 0;
		for (; at + WINDOW <= source.length; at += WINDOW) this.window(source.subarray(at, at + WINDOW));
		this.pending = source.slice(at);
	}

	/** The rest as a last segment; at the end of the take. */
	flush(): void {
		if (this.pending.length > 0) {
			this.add(floatToInt16(this.pending));
			this.pending = new Float32Array(0);
		}
		this.cut();
	}

	private window(window: Float32Array): void {
		const level = rms(window);
		if (this.noise < 0) this.noise = level;
		else if (level < this.noise) this.noise = level;
		else this.noise += (level - this.noise) * 0.002;
		const speech = level > Math.max(SPEECH_FLOOR_RMS, this.noise * SPEECH_OVER_NOISE);
		this.totalMs += WINDOW_MS;
		this.add(floatToInt16(window));
		if (speech) {
			this.speechMs += WINDOW_MS;
			this.silenceMs = 0;
			this.lastSpeechMs = this.totalMs;
		} else {
			this.silenceMs += WINDOW_MS;
		}
		const lengthMs = (this.samples / PCM_RATE) * 1000;
		if (this.speechMs === 0) {
			// Silence alone: keep only the lead-in.
			this.trimTo(LEAD_IN_MS);
			return;
		}
		const paused = this.silenceMs >= this.pauseMs && lengthMs >= this.minSegmentMs;
		if (paused || lengthMs >= this.maxSegmentMs) this.cut();
	}

	private add(samples: Int16Array): void {
		this.chunks.push(samples);
		this.samples += samples.length;
	}

	private trimTo(ms: number): void {
		const keep = Math.round((PCM_RATE * ms) / 1000);
		if (this.samples <= keep + WINDOW) return;
		const all = joinInt16(this.chunks);
		const kept = all.slice(all.length - keep);
		this.chunks = [kept];
		this.samples = kept.length;
	}

	private cut(): void {
		if (this.samples === 0) return;
		const segment: Segment = {
			samples: joinInt16(this.chunks),
			speechMs: this.speechMs,
			endMs: this.totalMs,
			lastSpeechMs: this.lastSpeechMs,
		};
		this.chunks = [];
		this.samples = 0;
		this.speechMs = 0;
		this.silenceMs = 0;
		this.onSegment(segment);
	}
}

/** Whether a segment has enough speech to send. */
export function worthSending(segment: Segment, minSpeechMs = MIN_SPEECH_MS): boolean {
	return segment.speechMs >= minSpeechMs;
}
