/**
 * The recorder's start (the lost first word): `start` resolves only once
 * capture is live, the recorder's `start` event and then the first sample
 * that is not exact silence, and never later than the cap.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LIVE_TIMEOUT_MS, MediaVoiceRecorder, type MediaHost } from '../src/voice/recorder';

class FakeMediaRecorder extends EventTarget {
	static startDelayMs = 60;
	static fireStart = true;
	state: 'inactive' | 'recording' = 'inactive';
	mimeType = 'audio/webm;codecs=opus';
	static isTypeSupported(): boolean {
		return true;
	}
	start(): void {
		// Browsers set the state at once and fire `start` once the encoder runs.
		this.state = 'recording';
		if (FakeMediaRecorder.fireStart) setTimeout(() => this.dispatchEvent(new Event('start')), FakeMediaRecorder.startDelayMs);
	}
	stop(): void {
		this.state = 'inactive';
		this.dispatchEvent(new Event('stop'));
	}
}

/** A meter that reads exact zeros until `silentUntil` ms after it opened, then room noise. */
function fakeContext(silentUntil: number, state: string) {
	return class {
		readonly opened = Date.now();
		state = state;
		createAnalyser() {
			const opened = this.opened;
			return {
				fftSize: 1024,
				getFloatTimeDomainData(samples: Float32Array) {
					samples.fill(Date.now() - opened >= silentUntil ? 0.003 : 0);
				},
			};
		}
		createMediaStreamSource() {
			return { connect: () => undefined };
		}
		resume() {
			return Promise.resolve();
		}
		close() {
			return Promise.resolve();
		}
	};
}

function host(silentUntil: number, state = 'running'): MediaHost {
	const track = { stop: () => undefined, addEventListener: () => undefined };
	return {
		getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }) as unknown as MediaStream,
		MediaRecorder: FakeMediaRecorder as unknown as typeof MediaRecorder,
		AudioContext: fakeContext(silentUntil, state) as unknown as typeof AudioContext,
		now: () => Date.now(),
	};
}

/** Starts a recorder; the getter says when its start resolved, in ms after the call, or null. */
function startedAfter(recorder: MediaVoiceRecorder): () => number | null {
	const began = Date.now();
	let at: number | null = null;
	void recorder.start().then(() => {
		at = Date.now() - began;
	});
	return () => at;
}

describe('the recorder’s start', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		FakeMediaRecorder.startDelayMs = 60;
		FakeMediaRecorder.fireStart = true;
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it('waits for the recorder’s start event, not the call to start it', async () => {
		const resolved = startedAfter(new MediaVoiceRecorder(host(0)));
		await vi.advanceTimersByTimeAsync(50);
		expect(resolved()).toBeNull();
		await vi.advanceTimersByTimeAsync(40);
		expect(resolved()).toBeGreaterThanOrEqual(60);
	});

	it('then waits for the first sound: an input still opening gives exact zeros', async () => {
		const recorder = new MediaVoiceRecorder(host(400));
		const resolved = startedAfter(recorder);
		await vi.advanceTimersByTimeAsync(300);
		expect(resolved()).toBeNull();
		await vi.advanceTimersByTimeAsync(200);
		expect(resolved()).toBeGreaterThanOrEqual(400);
		// The time runs from when it is listening.
		expect(recorder.elapsedMs()).toBeLessThan(150);
	});

	it('never waits longer than the cap, for silence that does not end or a start event that never comes', async () => {
		const silent = startedAfter(new MediaVoiceRecorder(host(Number.POSITIVE_INFINITY)));
		await vi.advanceTimersByTimeAsync(LIVE_TIMEOUT_MS + 10);
		expect(silent()).not.toBeNull();
		FakeMediaRecorder.fireStart = false;
		const noEvent = startedAfter(new MediaVoiceRecorder(host(0)));
		await vi.advanceTimersByTimeAsync(LIVE_TIMEOUT_MS - 10);
		expect(noEvent()).toBeNull();
		await vi.advanceTimersByTimeAsync(20);
		expect(noEvent()).not.toBeNull();
	});

	it('takes the start event alone when the meter’s context is not running', async () => {
		const resolved = startedAfter(new MediaVoiceRecorder(host(Number.POSITIVE_INFINITY, 'suspended')));
		await vi.advanceTimersByTimeAsync(90);
		expect(resolved()).not.toBeNull();
	});
});

describe('a recorder that cannot start after the microphone opened', () => {
	/** A host whose stream counts its stopped tracks, with a `MediaRecorder` that throws where asked. */
	function failing(where: 'constructor' | 'start') {
		const stopped = { count: 0 };
		const track = { stop: () => void (stopped.count += 1), addEventListener: () => undefined };
		class Throwing extends FakeMediaRecorder {
			constructor() {
				super();
				if (where === 'constructor') throw new Error('NotSupportedError');
			}
			start(): void {
				throw new Error('InvalidStateError');
			}
		}
		const media: MediaHost = {
			getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }) as unknown as MediaStream,
			MediaRecorder: Throwing as unknown as typeof MediaRecorder,
			AudioContext: fakeContext(0, 'running') as unknown as typeof AudioContext,
			now: () => Date.now(),
		};
		return { media, stopped };
	}

	it('stops the microphone’s tracks before it rejects, whether the recorder could not be made or started', async () => {
		for (const where of ['constructor', 'start'] as const) {
			const { media, stopped } = failing(where);
			await expect(new MediaVoiceRecorder(media).start()).rejects.toThrow();
			expect(stopped.count).toBe(1);
		}
	});
});
