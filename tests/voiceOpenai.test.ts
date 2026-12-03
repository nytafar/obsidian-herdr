/**
 * The OpenAI-compatible transcription backend (issue #193): the multipart
 * body, the retry and give-up rules, the warmup cadence.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	classifyResponse,
	encodeForm,
	openAiBackend,
	statusMessage,
	transcriptionForm,
	transcriptionUrl,
	transcriptText,
	WarmupPinger,
	withRetry,
	type AttemptOutcome,
	type RetryClock,
	type VoiceHttp,
	type VoiceHttpRequest,
} from '../src/voice/openai';
import { blankProfile, defaultWarmupUrl, warmupUrlOf } from '../src/voice/profiles';
import { VoiceError, type TakeContext, type VoiceAudio, type VoiceProfile } from '../src/voice/types';

function profile(patch: Partial<VoiceProfile> = {}): VoiceProfile {
	return { ...blankProfile('voice-1'), baseUrl: 'https://stt.example/v1/', model: 'nb-whisper', ...patch };
}

function audio(bytes = 'OggS-fake-audio', mimeType = 'audio/webm;codecs=opus', extension = 'webm'): VoiceAudio {
	const blob = new Blob([bytes], { type: mimeType });
	return { blob, mimeType, extension, durationMs: 2000, size: blob.size };
}

/** The multipart parts of a body, by field name. */
async function parts(body: ArrayBuffer, contentType: string): Promise<FormData> {
	return new Response(body, { headers: { 'content-type': contentType } }).formData();
}

/** A clock whose sleeps move its time on at once. */
function fakeClock(): RetryClock & { slept: number[] } {
	let now = 0;
	const slept: number[] = [];
	return {
		slept,
		now: () => now,
		sleep: async (ms) => {
			slept.push(ms);
			now += ms;
		},
	};
}

describe('the multipart body', () => {
	it('posts to the base URL’s /audio/transcriptions', () => {
		expect(transcriptionUrl('https://stt.example/v1/')).toBe('https://stt.example/v1/audio/transcriptions');
		expect(transcriptionUrl(' http://oma:8000/v1 ')).toBe('http://oma:8000/v1/audio/transcriptions');
	});

	it('carries the file under its real extension, the model, and only the fields that are set', async () => {
		const form = transcriptionForm(
			audio(),
			profile({ language: 'no', prompt: '', extraFields: { hotwords: 'Gjetr, herdr', beam_size: '', file: 'x' } }),
		);
		const encoded = await encodeForm(form);
		expect(encoded.contentType).toMatch(/^multipart\/form-data; boundary=/);
		const back = await parts(encoded.body, encoded.contentType);
		const file = back.get('file') as File;
		expect(file.name).toBe('recording.webm');
		expect(file.type).toBe('audio/webm;codecs=opus');
		expect(await file.text()).toBe('OggS-fake-audio');
		expect(back.get('model')).toBe('nb-whisper');
		expect(back.get('language')).toBe('no');
		expect(back.get('hotwords')).toBe('Gjetr, herdr');
		expect(back.has('prompt')).toBe(false);
		expect(back.has('beam_size')).toBe(false);
		// An extra field cannot replace the file.
		expect(back.getAll('file')).toHaveLength(1);
	});

	it('names a model where the profile has none', async () => {
		const encoded = await encodeForm(transcriptionForm(audio('x', 'audio/mp4', 'm4a'), profile({ model: '' })));
		const back = await parts(encoded.body, encoded.contentType);
		expect(back.get('model')).toBe('whisper-1');
		expect((back.get('file') as File).name).toBe('recording.m4a');
	});
});

describe('responses', () => {
	it('reads {text} JSON and a plain-text body', () => {
		expect(transcriptText('{"text":" Hei på deg "}')).toBe('Hei på deg');
		expect(transcriptText('Hei\n')).toBe('Hei');
		expect(transcriptText('{"text":"Hei?\\nNår du kan.\\r\\n\\nTakk."}')).toBe('Hei? Når du kan. Takk.');
		expect(transcriptText('Linje en\nlinje to\n')).toBe('Linje en linje to');
	});

	it('classifies a 503 as unreachable, another 5xx as a server error and 4xx as fatal', () => {
		expect(classifyResponse({ status: 200, text: '{"text":"a"}' })).toEqual({ kind: 'ok', text: 'a' });
		expect(classifyResponse({ status: 503, text: '{"error":"no upstreams available"}' })).toEqual({ kind: 'unreachable' });
		expect(classifyResponse({ status: 500, text: 'boom' }).kind).toBe('server');
		expect(classifyResponse({ status: 401, text: '' })).toEqual({ kind: 'fatal', message: statusMessage(401, '') });
	});

	it('says to check the key on 401 and 403', () => {
		expect(statusMessage(401, '')).toMatch(/key/);
		expect(statusMessage(403, '')).toMatch(/key/);
		expect(statusMessage(400, '{"error":{"message":"bad language"}}')).toBe('The endpoint answered 400: bad language');
	});

	it('names the base URL when the server read the multipart body as JSON', () => {
		// Opper's own /v3 route, measured 2026-12-02.
		const message = statusMessage(400, '{"error":"invalid request: invalid character \'-\' in numeric literal"}');
		expect(message).toMatch(/not an OpenAI-compatible one/);
		expect(message).toMatch(/v3\/compat/);
		expect(message).toMatch(/numeric literal/);
	});
});

describe('the retry rule', () => {
	it('retries a 503 after 0.5 s doubling to 4 s, then succeeds', async () => {
		const clock = fakeClock();
		const outcomes: AttemptOutcome[] = [
			{ kind: 'unreachable' },
			{ kind: 'unreachable' },
			{ kind: 'unreachable' },
			{ kind: 'unreachable' },
			{ kind: 'unreachable' },
			{ kind: 'ok', text: 'ferdig' },
		];
		const text = await withRetry(async () => outcomes.shift()!, clock);
		expect(text).toBe('ferdig');
		expect(clock.slept).toEqual([500, 1000, 2000, 4000, 4000]);
	});

	it('gives up on an endpoint that stays unreachable after about 60 s, keeping the take retryable', async () => {
		const clock = fakeClock();
		let attempts = 0;
		const error = await withRetry(async () => {
			attempts += 1;
			return { kind: 'unreachable' };
		}, clock).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(VoiceError);
		expect((error as VoiceError).retryable).toBe(true);
		const total = clock.slept.reduce((sum, ms) => sum + ms, 0);
		expect(total).toBeLessThanOrEqual(60_000);
		expect(total).toBeGreaterThan(55_000);
		expect(attempts).toBe(clock.slept.length + 1);
	});

	it('does not retry a 401', async () => {
		const clock = fakeClock();
		const attempt = vi.fn(async (): Promise<AttemptOutcome> => ({ kind: 'fatal', message: 'check the key' }));
		await expect(withRetry(attempt, clock)).rejects.toThrow('check the key');
		expect(attempt).toHaveBeenCalledTimes(1);
		expect(clock.slept).toEqual([]);
	});

	it('tries another 5xx once more', async () => {
		const clock = fakeClock();
		const attempt = vi.fn(async (): Promise<AttemptOutcome> => ({ kind: 'server', status: 500, message: 'boom' }));
		await expect(withRetry(attempt, clock)).rejects.toThrow('boom');
		expect(attempt).toHaveBeenCalledTimes(2);
	});

	it('stops between attempts once the take is cancelled', async () => {
		const clock = fakeClock();
		let stopped = false;
		const attempt = vi.fn(async (): Promise<AttemptOutcome> => {
			stopped = true;
			return { kind: 'unreachable' };
		});
		await expect(withRetry(attempt, clock, undefined, () => stopped)).rejects.toThrow('Cancelled');
		expect(attempt).toHaveBeenCalledTimes(1);
	});
});

describe('the backend', () => {
	function context(p: VoiceProfile, report: Partial<TakeContext['report']> = {}): TakeContext {
		return {
			takeId: 1,
			profile: p,
			secret: 'wk-secret',
			report: { readiness: report.readiness ?? (() => undefined), partial: report.partial ?? (() => undefined) },
		};
	}

	it('sends the key as a bearer token, retries a connection error and returns the text', async () => {
		const requests: VoiceHttpRequest[] = [];
		let calls = 0;
		const http: VoiceHttp = async (request) => {
			requests.push(request);
			calls += 1;
			if (calls === 1) throw new Error('net::ERR_CONNECTION_RESET');
			return { status: 200, text: '{"text":"Hei"}' };
		};
		const backend = openAiBackend({ http, clock: fakeClock() });
		const take = backend.start(context(profile()));
		await expect(take.finish(audio())).resolves.toEqual({ kind: 'text', text: 'Hei' });
		expect(requests).toHaveLength(2);
		expect(requests[0]!.url).toBe('https://stt.example/v1/audio/transcriptions');
		expect(requests[0]!.headers.Authorization).toBe('Bearer wk-secret');
		expect(requests[0]!.contentType).toMatch(/^multipart\/form-data; boundary=/);
	});

	it('can be finished again with the same audio after a failure (Retry)', async () => {
		let status = 401;
		const http: VoiceHttp = async () => ({ status, text: '{"text":"igjen"}' });
		const take = openAiBackend({ http, clock: fakeClock() }).start(context(profile()));
		const kept = audio();
		await expect(take.finish(kept)).rejects.toThrow(/key/);
		status = 200;
		await expect(take.finish(kept)).resolves.toEqual({ kind: 'text', text: 'igjen' });
	});

	it('is unavailable on the relay route and without a base URL', () => {
		const backend = openAiBackend({ http: async () => ({ status: 200, text: '' }) });
		expect(backend.unavailable(profile())).toBeNull();
		expect(backend.unavailable(profile({ route: 'relay' }))).toMatch(/relay/);
		expect(backend.unavailable(profile({ baseUrl: '' }))).toMatch(/base URL/);
	});
});

describe('the warmup URL', () => {
	it('is off unless the profile turns it on, then the base URL’s origin and /warmup, or the override', () => {
		expect(warmupUrlOf(profile())).toBe('');
		expect(warmupUrlOf(profile({ warmupUrl: 'https://elsewhere/warm' }))).toBe('');
		expect(warmupUrlOf(profile({ warmup: true }))).toBe('https://stt.example/warmup');
		expect(warmupUrlOf(profile({ warmup: true, warmupUrl: ' https://elsewhere/warm ' }))).toBe('https://elsewhere/warm');
		expect(defaultWarmupUrl('https://nytafar--nb-whisper-api-whisper.eu-west.modal.direct/v1')).toBe(
			'https://nytafar--nb-whisper-api-whisper.eu-west.modal.direct/warmup',
		);
		expect(defaultWarmupUrl('http://oma:8000/v1/')).toBe('http://oma:8000/warmup');
		expect(defaultWarmupUrl('')).toBe('');
	});
});

describe('warmup', () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it('posts at once and every 5 s while recording, and stops with the recording', async () => {
		const posted: number[] = [];
		const ready: boolean[] = [];
		const http: VoiceHttp = async (request) => {
			expect(request.method).toBe('POST');
			expect(request.headers.Authorization).toBe('Bearer k');
			posted.push(Date.now());
			return { status: posted.length < 3 ? 503 : 200, text: '' };
		};
		const pinger = new WarmupPinger(http, 'https://stt.example/warmup', 'k', (value) => ready.push(value));
		const start = Date.now();
		pinger.start();
		await vi.advanceTimersByTimeAsync(12_000);
		pinger.stop();
		await vi.advanceTimersByTimeAsync(20_000);
		expect(posted.map((at) => at - start)).toEqual([0, 5000, 10_000]);
		expect(ready).toEqual([false, false, true]);
	});

	it('sends nothing with the toggle off, and a take reports warming then ready with it on', async () => {
		const seen: string[] = [];
		const http: VoiceHttp = async (request) => {
			seen.push(request.url);
			return { status: request.url.endsWith('/warmup') ? 200 : 200, text: '{"text":"x"}' };
		};
		const backend = openAiBackend({ http, clock: fakeClock() });
		const quiet = backend.start({
			takeId: 1,
			// An override alone, with the toggle off, warms nothing.
			profile: profile({ warmupUrl: 'https://stt.example/warmup' }),
			secret: null,
			report: { readiness: () => undefined, partial: () => undefined },
		});
		quiet.cancel();
		expect(seen).toEqual([]);
		const states: string[] = [];
		const warm = backend.start({
			takeId: 2,
			profile: profile({ warmup: true }),
			secret: null,
			report: { readiness: (state) => states.push(state), partial: () => undefined },
		});
		await vi.advanceTimersByTimeAsync(0);
		await warm.finish(audio());
		await vi.advanceTimersByTimeAsync(30_000);
		expect(seen.filter((url) => url.endsWith('/warmup'))).toHaveLength(1);
		expect(states).toEqual(['warming', 'ready']);
	});
});
