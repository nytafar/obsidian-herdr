/**
 * The voice controller and profiles (issue #193): late results dropped,
 * audio kept until its text has landed, the held take, profile resolution,
 * the extension from the recorded type.
 */

import { describe, expect, it } from 'vitest';
import { NOTHING_HEARD, VoiceController, type VoiceIntent, type VoiceSource } from '../src/voice/controller';
import { chooseMimeType, extensionForMime, type VoiceRecorder } from '../src/voice/recorder';
import {
	blankProfile,
	formatExtraFields,
	mergeProfiles,
	normalizeProfiles,
	parseExtraFields,
	profileName,
	resolveActive,
} from '../src/voice/profiles';
import { blankProvider, blankSpeechProfile } from '../src/voice/providers';
import { VoiceService, type DeviceStore } from '../src/voice/service';
import { voiceBackends } from '../src/voice/backends';
import { VoiceError, type BackendTake, type VoiceAudio, type VoiceBackend, type VoiceResult } from '../src/voice/types';

class FakeRecorder implements VoiceRecorder {
	started = false;
	aborted = false;
	stopped = false;
	/** Set, `start` waits for the test to call it before it resolves. */
	release: (() => void) | null = null;
	held = false;
	ended: (() => void) | null = null;
	constructor(
		private readonly durationMs = 3000,
		private readonly size = 20_000,
		private readonly fail: Error | null = null,
	) {}
	async start(): Promise<void> {
		if (this.held) await new Promise<void>((resolve) => (this.release = resolve));
		if (this.fail) throw this.fail;
		this.started = true;
	}
	async stop(): Promise<VoiceAudio> {
		this.stopped = true;
		const blob = new Blob(['x'.repeat(this.size)], { type: 'audio/webm' });
		return { blob, mimeType: 'audio/webm', extension: 'webm', durationMs: this.durationMs, size: this.size };
	}
	abort(): void {
		this.aborted = true;
	}
	level(): number {
		return 0.5;
	}
	elapsedMs(): number {
		return 1000;
	}
	onEnded(listener: () => void): void {
		this.ended = listener;
	}
}

/** A backend whose finishes the test settles by hand. */
function manualBackend(delivers: 'composer' | 'agent' = 'composer'): VoiceBackend & {
	finishes: { audio: VoiceAudio | null; resolve: (r: VoiceResult) => void; reject: (e: Error) => void }[];
	cancelled: number;
} {
	const backend = {
		id: 'openai' as const,
		label: 'fake',
		audio: delivers === 'agent' ? ('pcm-stream' as const) : ('file' as const),
		delivers,
		finishes: [] as { audio: VoiceAudio | null; resolve: (r: VoiceResult) => void; reject: (e: Error) => void }[],
		cancelled: 0,
		unavailable: () => null,
		start(): BackendTake {
			return {
				finish: (audio) =>
					new Promise<VoiceResult>((resolve, reject) => backend.finishes.push({ audio, resolve, reject })),
				cancel: () => {
					backend.cancelled += 1;
				},
			};
		},
	};
	return backend;
}

function setup(recorder: () => VoiceRecorder = () => new FakeRecorder(), delivers: 'composer' | 'agent' = 'composer') {
	const backend = manualBackend(delivers);
	const source: VoiceSource = { profile: blankProfile('voice-1'), backend, secret: null };
	const controller = new VoiceController({ source: () => source, recorder, tickMs: 1_000_000 });
	const results: { result: VoiceResult; intent: VoiceIntent }[] = [];
	controller.onResult((result, intent) => results.push({ result, intent }));
	return { controller, backend, results };
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe('the controller', () => {
	it('records, transcribes and hands the text over once', async () => {
		const { controller, backend, results } = setup();
		await controller.start();
		expect(controller.state.phase).toBe('recording');
		const stopped = controller.stop('send');
		await tick();
		expect(controller.state.phase).toBe('transcribing');
		backend.finishes[0]!.resolve({ kind: 'text', text: 'Hei' });
		await stopped;
		expect(results).toEqual([{ result: { kind: 'text', text: 'Hei' }, intent: 'send' }]);
		expect(controller.state.phase).toBe('done');
		expect(controller.keepsAudio).toBe(false);
	});

	it('drops a result that arrives after the take was cancelled', async () => {
		const { controller, backend, results } = setup();
		await controller.start();
		const stopped = controller.stop();
		await tick();
		controller.cancel();
		expect(controller.state.phase).toBe('idle');
		expect(backend.cancelled).toBe(1);
		backend.finishes[0]!.resolve({ kind: 'text', text: 'too late' });
		await stopped;
		expect(results).toEqual([]);
		expect(controller.state.phase).toBe('idle');
	});

	it('drops an old take’s late result once a new take runs', async () => {
		const { controller, backend, results } = setup();
		await controller.start();
		const first = controller.stop();
		await tick();
		controller.cancel();
		await controller.start();
		const second = controller.stop();
		await tick();
		backend.finishes[0]!.resolve({ kind: 'text', text: 'old' });
		backend.finishes[1]!.resolve({ kind: 'text', text: 'new' });
		await Promise.all([first, second]);
		expect(results.map((entry) => entry.result)).toEqual([{ kind: 'text', text: 'new' }]);
	});

	it('keeps the audio through a failure and sends the same audio on Retry', async () => {
		const { controller, backend, results } = setup();
		await controller.start();
		const stopped = controller.stop();
		await tick();
		backend.finishes[0]!.reject(new VoiceError('The endpoint refused the key.', true));
		await stopped;
		expect(controller.state).toMatchObject({ phase: 'failed', retryable: true, message: 'The endpoint refused the key.' });
		expect(controller.keepsAudio).toBe(true);
		// A new take cannot start over the kept one.
		await controller.start();
		expect(controller.state.phase).toBe('failed');
		const retried = controller.retry();
		await tick();
		expect(backend.finishes[1]!.audio).toBe(backend.finishes[0]!.audio);
		backend.finishes[1]!.resolve({ kind: 'text', text: 'Hei' });
		await retried;
		expect(results).toHaveLength(1);
		expect(controller.keepsAudio).toBe(false);
	});

	it('stops and keeps the take when the app is hidden, and transcribes it on request', async () => {
		const { controller, backend, results } = setup();
		await controller.start();
		await controller.hold();
		expect(controller.state.phase).toBe('held');
		expect(controller.keepsAudio).toBe(true);
		expect(backend.finishes).toHaveLength(0);
		const done = controller.stop('insert');
		await tick();
		backend.finishes[0]!.resolve({ kind: 'text', text: 'tilbake' });
		await done;
		expect(results).toEqual([{ result: { kind: 'text', text: 'tilbake' }, intent: 'insert' }]);
	});

	it('treats a recording that ends by itself as a stop', async () => {
		const recorder = new FakeRecorder();
		const { controller, backend } = setup(() => recorder);
		await controller.start();
		recorder.ended?.();
		await tick();
		expect(controller.state.phase).toBe('transcribing');
		expect(backend.finishes).toHaveLength(1);
	});

	it('makes no request for a take that is too short, and says nothing was heard', async () => {
		const { controller, backend, results } = setup(() => new FakeRecorder(200, 400));
		await controller.start();
		await controller.stop();
		expect(backend.finishes).toHaveLength(0);
		expect(results).toEqual([]);
		expect(controller.state).toMatchObject({ phase: 'done', message: NOTHING_HEARD });
	});

	it('says nothing was heard for an empty transcript, and hands nothing over', async () => {
		const { controller, backend, results } = setup();
		await controller.start();
		const stopped = controller.stop();
		await tick();
		backend.finishes[0]!.resolve({ kind: 'text', text: '  ' });
		await stopped;
		expect(results).toEqual([]);
		expect(controller.state.message).toBe(NOTHING_HEARD);
	});

	it('reports a refused microphone as a failure with nothing to retry', async () => {
		const denied = Object.assign(new Error('denied'), { name: 'NotAllowedError' });
		const { controller } = setup(() => new FakeRecorder(3000, 20000, denied));
		await controller.start();
		expect(controller.state).toMatchObject({ phase: 'failed', retryable: false });
		expect(controller.state.message).toMatch(/microphone/);
		controller.cancel();
		expect(controller.state.phase).toBe('idle');
	});

	it('lets go of a recorder whose start failed, so nothing it opened stays open', async () => {
		const recorder = new FakeRecorder(3000, 20000, new Error('MediaRecorder could not start'));
		const { controller } = setup(() => recorder);
		await controller.start();
		expect(controller.state.phase).toBe('failed');
		expect(recorder.aborted).toBe(true);
	});

	it('holds a take the app went to the background during, once the microphone has started', async () => {
		const recorder = new FakeRecorder();
		recorder.held = true;
		const { controller, backend, results } = setup(() => recorder);
		const starting = controller.start();
		await tick();
		expect(controller.state.phase).toBe('starting');
		await controller.hold();
		recorder.release?.();
		await starting;
		expect(recorder.stopped).toBe(true);
		expect(controller.state).toMatchObject({ phase: 'held' });
		expect(controller.keepsAudio).toBe(true);
		expect(backend.finishes).toHaveLength(0);
		const done = controller.stop('insert');
		await tick();
		backend.finishes[0]!.resolve({ kind: 'text', text: 'tilbake' });
		await done;
		expect(results).toEqual([{ result: { kind: 'text', text: 'tilbake' }, intent: 'insert' }]);
	});

	it('suspends the backend while a take is held, and finishes it on Transcribe', async () => {
		const { controller, backend } = setup();
		let suspended = 0;
		const start = backend.start.bind(backend);
		backend.start = (context) => ({ ...start(context), suspend: () => void (suspended += 1) });
		await controller.start();
		await controller.hold();
		expect(suspended).toBe(1);
		const done = controller.stop('insert');
		await tick();
		backend.finishes[0]!.resolve({ kind: 'text', text: 'x' });
		await done;
	});

	it('gives a backend that delivers to the agent the file recording too, and reports its partial text', async () => {
		const { controller, backend, results } = setup(undefined, 'agent');
		await controller.start();
		expect(controller.state.delivers).toBe('agent');
		const stopped = controller.stop();
		await tick();
		// Every take records the file beside any live audio (#201).
		expect(backend.finishes[0]!.audio?.mimeType).toBe('audio/webm');
		backend.finishes[0]!.resolve({ kind: 'delivered' });
		await stopped;
		expect(results).toEqual([{ result: { kind: 'delivered' }, intent: 'insert' }]);
	});
});

describe('the recorded type', () => {
	it('takes the extension from the type the recorder wrote', () => {
		expect(extensionForMime('audio/webm;codecs=opus')).toBe('webm');
		expect(extensionForMime('audio/mp4')).toBe('m4a');
		expect(extensionForMime('audio/mp4; codecs="mp4a.40.2"')).toBe('m4a');
		expect(extensionForMime('audio/ogg; codecs=opus')).toBe('ogg');
		expect(extensionForMime('audio/wav')).toBe('wav');
		expect(extensionForMime('')).toBe('webm');
	});

	it('prefers WebM/Opus and falls back to what the platform has', () => {
		expect(chooseMimeType(() => true)).toBe('audio/webm;codecs=opus');
		expect(chooseMimeType((type) => type === 'audio/mp4')).toBe('audio/mp4');
		expect(chooseMimeType(() => false)).toBe('');
	});
});

/** Local storage in a map. */
function memoryStore(): DeviceStore & { values: Map<string, unknown> } {
	const values = new Map<string, unknown>();
	return {
		values,
		loadLocalStorage: (key) => values.get(key) ?? null,
		saveLocalStorage: (key, value) => {
			if (value === null) values.delete(key);
			else values.set(key, value);
		},
	};
}

describe('profiles', () => {
	const cloud = { ...blankProfile('voice-cloud'), label: 'Cloud', baseUrl: 'https://stt.example/v1' };
	const local = { ...blankProfile('voice-local'), baseUrl: 'http://oma:8000/v1' };

	it('normalises what was stored, dropping what has no id and repeated ids', () => {
		const list = normalizeProfiles([cloud, { label: 'no id' }, { ...cloud, label: 'again' }, 'junk', { id: 'x', backend: 'nope', route: 'relay', extraFields: { beam_size: 5 } }]);
		expect(list.map((profile) => profile.id)).toEqual(['voice-cloud', 'x']);
		expect(list[1]).toMatchObject({ backend: 'openai', route: 'relay', extraFields: { beam_size: '5' } });
		expect(normalizeProfiles(JSON.stringify([local]))).toEqual([local]);
		expect(normalizeProfiles('not json')).toEqual([]);
	});

	it('offers the vault’s profiles, then the device’s, the vault’s winning an id', () => {
		const merged = mergeProfiles([cloud], [local, { ...cloud, label: 'shadow' }]);
		expect(merged.map((entry) => [entry.profile.id, entry.origin])).toEqual([
			['voice-cloud', 'vault'],
			['voice-local', 'device'],
		]);
		expect(resolveActive(merged, 'voice-local')?.profile).toEqual(local);
		expect(resolveActive(merged, 'gone')).toBeNull();
		expect(resolveActive(merged, null)).toBeNull();
	});

	it('names a profile by its label, else its host', () => {
		expect(profileName(cloud)).toBe('Cloud');
		expect(profileName(local)).toBe('oma:8000');
	});

	it('edits extra fields as name=value lines', () => {
		const fields = parseExtraFields('hotwords = Gjetr, herdr\nbeam_size=5\n=nothing\njunk');
		expect(fields).toEqual({ hotwords: 'Gjetr, herdr', beam_size: '5' });
		expect(parseExtraFields(formatExtraFields(fields))).toEqual(fields);
	});

	it('resolves the active profile per device, with its key and whether it can be used', async () => {
		let shared: unknown;
		const store = memoryStore();
		const service = new VoiceService({
			store,
			secrets: { getSecret: (id) => (id === 'nbw' ? 'wk-1' : null) },
			shared: () => shared,
			legacy: () => [cloud],
			saveShared: async (speech) => {
				shared = speech;
			},
			stopWhenHidden: false,
		});
		expect(service.active()).toBeNull();
		service.setActive('voice-cloud');
		expect(service.active()).toMatchObject({ origin: 'vault', secret: null, unavailable: null });
		// The key is the provider's now: set once, every profile on it has it.
		const provider = service.provider(service.speechProfiles('stt')[0]!.profile.providerId)!;
		await service.saveProvider({ ...provider, secretId: 'nbw' });
		expect(service.usable()?.secret).toBe('wk-1');
		await service.saveProvider({ ...blankProvider('claude'), dialect: 'claude-code' }, 'device');
		await service.saveProfile({ ...blankSpeechProfile('voice-local', 'stt'), providerId: 'claude' }, 'device');
		service.setActive('voice-local');
		expect(service.active()?.unavailable).toMatch(/herdr-core/);
		expect(service.usable()).toBeNull();
		await service.removeProfile('voice-local');
		expect(service.activeId()).toBeNull();
		expect(JSON.parse(store.values.get('gjetr-speech') as string)).toMatchObject({ profiles: [] });
	});

	it('keeps new profiles on the device where it never writes data.json', async () => {
		const store = memoryStore();
		const service = new VoiceService({ store, secrets: null, legacy: () => [cloud], stopWhenHidden: true });
		await service.saveProfile({ ...blankSpeechProfile('voice-local', 'stt'), providerId: service.providers()[0]!.provider.id });
		expect(service.profiles().map((entry) => entry.origin)).toEqual(['vault', 'device']);
		// A vault profile cannot be removed from here.
		await service.removeProfile('voice-cloud');
		expect(service.profiles()).toHaveLength(2);
	});

	it('needs a host for Claude voice, and declares the relay route as unavailable', () => {
		const backends = voiceBackends({ http: async () => ({ status: 200, text: '' }) });
		expect(backends['claude-voice']).toMatchObject({ audio: 'pcm-stream', delivers: 'composer' });
		expect(backends['claude-voice'].unavailable(blankProfile('x'))).toMatch(/herdr-core/);
		expect(backends.openai.unavailable({ ...local, route: 'relay' })).toMatch(/relay/);
	});
});
