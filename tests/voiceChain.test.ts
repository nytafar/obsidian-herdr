/**
 * The fallback chain (issue #200): which member takes the recording, the
 * chosen profile's language and prompt on a fallback with its own
 * connection, profiles hidden from the mic's menu, and stored profiles from
 * before the chain loading unchanged.
 */

import { describe, expect, it } from 'vitest';
import { voiceBackends } from '../src/voice/backends';
import { answeredBy, VoiceController } from '../src/voice/controller';
import type { VoiceHttp, VoiceHttpRequest, VoiceHttpResponse } from '../src/voice/openai';
import { blankProfile, chainOf, mergeProfiles, menuProfiles, normalizeProfile, normalizeProfiles } from '../src/voice/profiles';
import type { VoiceRecorder } from '../src/voice/recorder';
import { VoiceService, type DeviceStore } from '../src/voice/service';
import { VoiceError, type VoiceAudio, type VoiceProfile, type VoiceResult } from '../src/voice/types';

const MODAL = 'https://modal.example';
const OPPER = 'https://opper.example';
const MINI = 'https://mini.example';

const norsk: VoiceProfile = {
	...blankProfile('norsk'),
	label: 'Modal NB-Whisper',
	baseUrl: `${MODAL}/v1`,
	model: 'nb-whisper',
	language: 'no',
	prompt: 'Dette er en melding.',
	warmup: true,
	secretId: 'modal-key',
	fallbacks: ['opper-nb', 'opper-mini'],
};
const opperNb: VoiceProfile = {
	...blankProfile('opper-nb'),
	label: 'Opper NB-Whisper',
	baseUrl: `${OPPER}/v1`,
	model: 'opper-nb-whisper',
	language: 'en',
	prompt: 'Not this one.',
	extraFields: { hotwords: 'Gjetr' },
	secretId: 'opper-key',
	hidden: true,
};
const opperMini: VoiceProfile = {
	...blankProfile('opper-mini'),
	label: 'Opper mini',
	baseUrl: `${MINI}/v1`,
	model: 'gpt-4o-mini-transcribe',
	secretId: 'opper-key',
	hidden: true,
};

type Answer = VoiceHttpResponse | 'refused';

interface Sent {
	host: string;
	authorization: string | undefined;
	fields: Record<string, string>;
}

/**
 * An endpoint per host: warmups answer `warm[host]`, transcriptions take
 * the next answer queued for the host, else 200 with the host's name.
 */
function endpoints(warm: Record<string, number>, answers: Record<string, Answer[]> = {}) {
	const sent: Sent[] = [];
	const warmups: string[] = [];
	const http: VoiceHttp = async (request: VoiceHttpRequest) => {
		const host = new URL(request.url).origin;
		if (request.url.endsWith('/warmup')) {
			warmups.push(host);
			return { status: warm[host] ?? 200, text: '' };
		}
		const form = await new Response(request.body, { headers: { 'content-type': request.contentType ?? '' } }).formData();
		const fields: Record<string, string> = {};
		form.forEach((value, name) => {
			if (typeof value === 'string') fields[name] = value;
		});
		sent.push({ host, authorization: request.headers.Authorization, fields });
		const answer = answers[host]?.shift() ?? { status: 200, text: JSON.stringify({ text: `from ${host}` }) };
		if (answer === 'refused') throw new Error('ECONNREFUSED');
		return answer;
	};
	return { http, sent, warmups };
}

function memoryStore(): DeviceStore {
	const values = new Map<string, unknown>();
	return {
		loadLocalStorage: (key) => values.get(key) ?? null,
		saveLocalStorage: (key, value) => void (value === null ? values.delete(key) : values.set(key, value)),
	};
}

function service(http: VoiceHttp, profiles: VoiceProfile[] = [norsk, opperNb, opperMini]): VoiceService {
	const voice = new VoiceService({
		store: memoryStore(),
		secrets: { getSecret: (id) => `secret-${id}` },
		legacy: () => profiles,
		stopWhenHidden: false,
		backends: voiceBackends({ http, clock: { now: () => 0, sleep: async () => undefined } }),
	});
	voice.setActive('norsk');
	return voice;
}

function audio(): VoiceAudio {
	const blob = new Blob(['x'.repeat(4000)], { type: 'audio/webm' });
	return { blob, mimeType: 'audio/webm', extension: 'webm', durationMs: 3000, size: blob.size };
}

/** Lets the warmups that recording started answer. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** A take as the mic runs it: start with the recording, let the warmups answer, finish. */
async function take(voice: VoiceService): Promise<{ result: VoiceResult; readiness: string[] }> {
	const source = voice.usable();
	if (!source) throw new Error('no usable source');
	const readiness: string[] = [];
	const running = source.backend.start({
		takeId: 1,
		profile: source.profile,
		secret: source.secret,
		report: { readiness: (state) => readiness.push(state), partial: () => undefined },
	});
	await settle();
	const result = await running.finish(audio());
	return { result, readiness };
}

describe('choosing the member that takes the recording', () => {
	it('sends to the preferred profile once its warmup has answered 200', async () => {
		const { http, sent, warmups } = endpoints({ [MODAL]: 200 });
		const { result, readiness } = await take(service(http));
		expect(result).toEqual({ kind: 'text', text: `from ${MODAL}` });
		expect(sent.map((request) => request.host)).toEqual([MODAL]);
		// Only the preferred profile has warmup on.
		expect(warmups).toEqual([MODAL]);
		expect(readiness).toEqual(['warming', 'ready']);
	});

	it('sends to a fallback with warmup off while the preferred one is cold, and names it', async () => {
		const { http, sent } = endpoints({ [MODAL]: 503 });
		const { result } = await take(service(http));
		expect(result).toEqual({ kind: 'text', text: `from ${OPPER}`, via: 'Opper NB-Whisper' });
		expect(sent.map((request) => request.host)).toEqual([OPPER]);
	});

	it('takes a fallback with warmup on only once its warmup has answered', async () => {
		const warmOpper = { ...opperNb, warmup: true };
		const cold = endpoints({ [MODAL]: 503, [OPPER]: 503 });
		await take(service(cold.http, [norsk, warmOpper, opperMini]));
		expect(cold.sent.map((request) => request.host)).toEqual([MINI]);
		const warm = endpoints({ [MODAL]: 503, [OPPER]: 200 });
		await take(service(warm.http, [norsk, warmOpper, opperMini]));
		expect(warm.sent.map((request) => request.host)).toEqual([OPPER]);
	});

	it('moves on to the next ready member on a connection error or a 5xx', async () => {
		const { http, sent } = endpoints({ [MODAL]: 200 }, { [MODAL]: [{ status: 500, text: 'boom' }], [OPPER]: ['refused'] });
		const { result } = await take(service(http));
		expect(sent.map((request) => request.host)).toEqual([MODAL, OPPER, MINI]);
		expect(result).toEqual({ kind: 'text', text: `from ${MINI}`, via: 'Opper mini' });
	});

	it('does not move on from a refused key: the next member would not mend it', async () => {
		const { http, sent } = endpoints({ [MODAL]: 200 }, { [MODAL]: [{ status: 401, text: '' }] });
		await expect(take(service(http))).rejects.toThrow(/refused the key/);
		expect(sent.map((request) => request.host)).toEqual([MODAL]);
	});

	it('waits for the preferred one under the retry rule when no member is ready', async () => {
		const allWarm = [norsk, { ...opperNb, warmup: true }, { ...opperMini, warmup: true }];
		const { http, sent } = endpoints(
			{ [MODAL]: 503, [OPPER]: 503, [MINI]: 503 },
			{ [MODAL]: [{ status: 503, text: '' }, { status: 503, text: '' }] },
		);
		const { result } = await take(service(http, allWarm));
		expect(sent.map((request) => request.host)).toEqual([MODAL, MODAL, MODAL]);
		expect(result).toEqual({ kind: 'text', text: `from ${MODAL}` });
	});

	it('waits for the preferred one when every ready member failed', async () => {
		const { http, sent } = endpoints({ [MODAL]: 503 }, { [OPPER]: ['refused'], [MINI]: [{ status: 502, text: '' }] });
		const { result } = await take(service(http));
		expect(sent.map((request) => request.host)).toEqual([OPPER, MINI, MODAL]);
		expect(result).toEqual({ kind: 'text', text: `from ${MODAL}` });
	});

	it('keeps warming the preferred one while a fallback transcribes, and stops once it has answered', async () => {
		const warmups: string[] = [];
		let release: (() => void) | null = null;
		const http: VoiceHttp = async (request) => {
			const host = new URL(request.url).origin;
			if (request.url.endsWith('/warmup')) {
				warmups.push(host);
				return { status: 503, text: '' };
			}
			await new Promise<void>((resolve) => {
				release = resolve;
			});
			return { status: 200, text: '{"text":"ok"}' };
		};
		const voice = new VoiceService({
			store: memoryStore(),
			secrets: null,
			legacy: () => [norsk, opperNb],
			stopWhenHidden: false,
			backends: voiceBackends({ http, warmupEveryMs: 5 }),
		});
		voice.setActive('norsk');
		const source = voice.usable()!;
		const running = source.backend.start({
			takeId: 1,
			profile: source.profile,
			secret: null,
			report: { readiness: () => undefined, partial: () => undefined },
		});
		await settle();
		const finished = running.finish(audio());
		await new Promise((resolve) => setTimeout(resolve, 30));
		const during = warmups.length;
		expect(during).toBeGreaterThan(1);
		(release as unknown as () => void)();
		await finished;
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(warmups.length).toBe(during);
	});

	it('can be finished again after every member failed (Retry)', async () => {
		const { http, sent } = endpoints({ [MODAL]: 200 }, { [MODAL]: [{ status: 400, text: '{"error":"bad"}' }] });
		const voice = service(http);
		const source = voice.usable()!;
		const running = source.backend.start({
			takeId: 1,
			profile: source.profile,
			secret: source.secret,
			report: { readiness: () => undefined, partial: () => undefined },
		});
		await settle();
		const failed = await running.finish(audio()).catch((error: unknown) => error);
		expect(failed).toBeInstanceOf(VoiceError);
		expect((failed as VoiceError).retryable).toBe(true);
		// Modal answered 200 to its warmup, so it is still ready on Retry.
		const result = await running.finish(audio());
		expect(result).toEqual({ kind: 'text', text: `from ${MODAL}` });
		expect(sent.map((request) => request.host)).toEqual([MODAL, MODAL]);
	});

	it('names the fallback that answered in the bar', async () => {
		const { http } = endpoints({ [MODAL]: 503 });
		const voice = service(http);
		const recorder: VoiceRecorder = {
			start: async () => undefined,
			stop: async () => audio(),
			abort: () => undefined,
			level: () => 0,
			elapsedMs: () => 3000,
			onEnded: () => undefined,
		};
		const controller = new VoiceController({ source: () => voice.usable(), recorder: () => recorder });
		const results: VoiceResult[] = [];
		controller.onResult((result) => results.push(result));
		await controller.start();
		await settle();
		await controller.stop();
		expect(results).toEqual([{ kind: 'text', text: `from ${OPPER}`, via: 'Opper NB-Whisper' }]);
		expect(controller.state.phase).toBe('done');
		expect(controller.state.message).toBe(answeredBy('Opper NB-Whisper'));
		controller.dispose();
	});
});

describe('what a fallback is sent', () => {
	it('uses the chosen profile’s language and prompt with its own URL, key, model and extra fields', async () => {
		const { http, sent } = endpoints({ [MODAL]: 503 });
		await take(service(http));
		expect(sent).toHaveLength(1);
		const request = sent[0]!;
		expect(request.host).toBe(OPPER);
		expect(request.authorization).toBe('Bearer secret-opper-key');
		expect(request.fields).toMatchObject({
			model: 'opper-nb-whisper',
			language: 'no',
			prompt: 'Dette er en melding.',
			hotwords: 'Gjetr',
		});
	});

	it('resolves the chain in order, skipping missing ids, itself and repeats, and not following a fallback’s fallbacks', () => {
		const nested = { ...opperNb, fallbacks: ['opper-mini'] };
		const chosen = { ...norsk, fallbacks: ['gone', 'opper-nb', 'norsk', 'opper-nb'] };
		const chain = chainOf(chosen, mergeProfiles([chosen, nested, opperMini], []));
		expect(chain.map((member) => member.id)).toEqual(['norsk', 'opper-nb']);
		expect(chain[1]).toMatchObject({ language: 'no', prompt: 'Dette er en melding.', baseUrl: `${OPPER}/v1`, secretId: 'opper-key' });
	});

	it('leaves out a fallback that cannot be used now', () => {
		const relay = { ...opperNb, route: 'relay' as const };
		const { http } = endpoints({});
		const voice = service(http, [{ ...norsk, fallbacks: ['opper-nb'] }, relay]);
		// The chosen profile alone: no chain around it.
		expect(voice.usable()?.backend).toBe(voice.backends.openai);
	});
});

describe('profiles used only as fallbacks', () => {
	it('are left out of the mic’s menu unless one is the active profile', () => {
		const stored = mergeProfiles([norsk, opperNb, opperMini], []);
		expect(menuProfiles(stored, 'norsk').map((entry) => entry.profile.id)).toEqual(['norsk']);
		expect(menuProfiles(stored, 'opper-mini').map((entry) => entry.profile.id)).toEqual(['norsk', 'opper-mini']);
	});
});

describe('stored profiles', () => {
	it('load from 0.10.0-beta.1, without fallbacks or hidden, as before', () => {
		const beta1 = {
			id: 'voice-1',
			label: 'Cloud',
			backend: 'openai',
			route: 'direct',
			baseUrl: 'https://stt.example/v1',
			model: 'whisper-1',
			language: 'no',
			prompt: '',
			warmup: true,
			warmupUrl: '',
			extraFields: { beam_size: '5' },
			secretId: 'k',
		};
		expect(normalizeProfiles(JSON.stringify([beta1]))).toEqual([
			{ ...beta1, fallbacks: [], hidden: false, live: false, realtimeProtocol: 'openai' },
		]);
	});

	it('load from 0.10.0-beta.2, with fallbacks and hidden, as before and with live mode off', () => {
		const beta2 = {
			id: 'norsk',
			label: 'Modal',
			backend: 'openai',
			route: 'direct',
			baseUrl: 'https://stt.example/v1',
			model: 'nb',
			language: 'no',
			prompt: 'Dette er en melding.',
			warmup: true,
			warmupUrl: '',
			extraFields: {},
			secretId: 'k',
			fallbacks: ['opper'],
			hidden: false,
		};
		expect(normalizeProfiles([beta2])).toEqual([{ ...beta2, live: false, realtimeProtocol: 'openai' }]);
	});

	it('keep fallback ids that are strings, each once and never the profile’s own', () => {
		const profile = normalizeProfile({ id: 'a', fallbacks: [' b ', 'a', 'b', 3, '', 'c'], hidden: true });
		expect(profile?.fallbacks).toEqual(['b', 'c']);
		expect(profile?.hidden).toBe(true);
	});
});

describe('a kept take', () => {
	const fileRecorder = (): VoiceRecorder => ({
		start: async () => undefined,
		stop: async () => audio(),
		abort: () => undefined,
		level: () => 0,
		elapsedMs: () => 3000,
		onEnded: () => undefined,
	});

	/** A service over profiles and keys the test changes, as the user does in the settings. */
	function editable(http: VoiceHttp, profiles: VoiceProfile[], keys: Record<string, string>, warmupEveryMs?: number) {
		const voice = new VoiceService({
			store: memoryStore(),
			secrets: { getSecret: (id) => keys[id] ?? null },
			legacy: () => profiles,
			stopWhenHidden: false,
			backends: voiceBackends({ http, clock: { now: () => 0, sleep: async () => undefined }, ...(warmupEveryMs ? { warmupEveryMs } : {}) }),
		});
		voice.setActive(profiles[0]!.id);
		const controller = new VoiceController({ source: () => voice.usable(), recorder: fileRecorder, tickMs: 1_000_000 });
		const results: VoiceResult[] = [];
		controller.onResult((result) => results.push(result));
		return { controller, results };
	}

	it('retries with the key and base URL the user corrected after a refusal', async () => {
		const { http, sent } = endpoints({}, { [MODAL]: [{ status: 401, text: '' }] });
		const solo: VoiceProfile = { ...norsk, warmup: false, fallbacks: [] };
		const profiles = [solo];
		const keys: Record<string, string> = { 'modal-key': 'old-key' };
		const { controller, results } = editable(http, profiles, keys);
		await controller.start();
		await controller.stop();
		expect(controller.state).toMatchObject({ phase: 'failed', retryable: true });
		expect(sent[0]?.authorization).toBe('Bearer old-key');
		// Corrected in the settings: the key, and the base URL too.
		keys['modal-key'] = 'new-key';
		profiles[0] = { ...solo, baseUrl: `${MINI}/v1` };
		await controller.retry();
		expect(sent[1]).toMatchObject({ host: MINI, authorization: 'Bearer new-key' });
		expect(results).toEqual([{ kind: 'text', text: `from ${MINI}` }]);
		controller.dispose();
	});

	it('retries a fallback with its corrected key, and the chosen profile’s language', async () => {
		const { http, sent } = endpoints({ [MODAL]: 503 }, { [OPPER]: [{ status: 403, text: '' }] });
		const keys: Record<string, string> = { 'modal-key': 'modal', 'opper-key': 'wrong' };
		const { controller, results } = editable(http, [{ ...norsk, fallbacks: ['opper-nb'] }, opperNb], keys);
		await controller.start();
		await settle();
		await controller.stop();
		expect(controller.state.phase).toBe('failed');
		expect(sent[0]).toMatchObject({ host: OPPER, authorization: 'Bearer wrong' });
		keys['opper-key'] = 'right';
		await controller.retry();
		expect(sent[1]).toMatchObject({ host: OPPER, authorization: 'Bearer right' });
		expect(sent[1]?.fields.language).toBe('no');
		expect(results).toEqual([{ kind: 'text', text: `from ${OPPER}`, via: 'Opper NB-Whisper' }]);
		controller.dispose();
	});

	it('stops warming every member while the take is held', async () => {
		const { http, warmups } = endpoints({ [MODAL]: 503, [OPPER]: 503 });
		const { controller } = editable(http, [{ ...norsk, fallbacks: ['opper-nb'] }, { ...opperNb, warmup: true }], {}, 5);
		await controller.start();
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(warmups.filter((host) => host === MODAL).length).toBeGreaterThan(1);
		await controller.hold();
		expect(controller.state.phase).toBe('held');
		const count = warmups.length;
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(warmups.length).toBe(count);
		controller.dispose();
	});
});
