/**
 * Live transcription end to end (issue #201): pause-split pieces in order
 * and through the chain, the file as the safety net, the realtime backend
 * and its fall-back to the file, the final text stage's seam, and the
 * pending span in the prompt box on stop, cancel, failure and retry.
 */

import { describe, expect, it } from 'vitest';
import { FakeElement, hostEl } from './fixtures/dom';
import { PromptBox } from '../src/native/promptBox';
import type { PromptSender } from '../src/native/promptSender';
import { voiceBackends } from '../src/voice/backends';
import { VoiceController, stageFailed } from '../src/voice/controller';
import type { VoiceHttp, VoiceHttpRequest } from '../src/voice/openai';
import { blankProfile } from '../src/voice/profiles';
import type { RealtimeSocket } from '../src/voice/realtime';
import type { RecorderStartOptions, VoiceRecorder } from '../src/voice/recorder';
import { VoiceService, type DeviceStore } from '../src/voice/service';
import type { FinalStageInput, FinalTextStage, VoiceAudio, VoiceProfile } from '../src/voice/types';
import { hush, speech } from './fixtures/audio';

const settle = async (rounds = 5): Promise<void> => {
	for (let round = 0; round < rounds; round++) await new Promise((resolve) => setTimeout(resolve, 0));
};

/** A recorder whose live samples the test feeds. */
class LiveRecorder implements VoiceRecorder {
	pcm: RecorderStartOptions['pcm'] | null = null;
	async start(options: RecorderStartOptions = {}): Promise<void> {
		this.pcm = options.pcm ?? null;
	}
	/** Feeds 16 kHz samples in 1024-sample chunks, as the tap would. */
	say(samples: Float32Array, rate = 16_000): void {
		for (let at = 0; at < samples.length; at += 1024) this.pcm?.(samples.slice(at, at + 1024), rate);
	}
	async stop(): Promise<VoiceAudio> {
		const blob = new Blob(['x'.repeat(30_000)], { type: 'audio/webm' });
		return { blob, mimeType: 'audio/webm', extension: 'webm', durationMs: 9000, size: blob.size };
	}
	abort(): void {}
	level(): number {
		return 0.5;
	}
	elapsedMs(): number {
		return 1000;
	}
	onEnded(): void {}
}

function memoryStore(): DeviceStore {
	const values = new Map<string, unknown>();
	return {
		loadLocalStorage: (key) => values.get(key) ?? null,
		saveLocalStorage: (key, value) => void (value === null ? values.delete(key) : values.set(key, value)),
	};
}

interface Request {
	host: string;
	path: string;
	fields: Record<string, string>;
	fileName: string;
	json: unknown;
	authorization: string | undefined;
	answer(status: number, text: string): void;
	fail(): void;
}

/** Every request waits for the test, except warmups, which answer `warm[host]`. */
function endpoints(warm: Record<string, number> = {}) {
	const requests: Request[] = [];
	const http: VoiceHttp = async (request: VoiceHttpRequest) => {
		const url = new URL(request.url);
		if (url.pathname === '/warmup') return { status: warm[url.origin] ?? 200, text: '' };
		const fields: Record<string, string> = {};
		let fileName = '';
		let json: unknown = null;
		if (request.contentType?.startsWith('multipart/')) {
			const form = await new Response(request.body, { headers: { 'content-type': request.contentType } }).formData();
			form.forEach((value, name) => {
				if (typeof value === 'string') fields[name] = value;
				else fileName = value.name;
			});
		} else if (request.body) {
			json = JSON.parse(new TextDecoder().decode(request.body));
		}
		return new Promise((resolve, reject) => {
			requests.push({
				host: url.origin,
				path: url.pathname,
				fields,
				fileName,
				json,
				authorization: request.headers.Authorization,
				answer: (status, text) => resolve({ status, text }),
				fail: () => reject(new Error('ECONNREFUSED')),
			});
		});
	};
	return { http, requests };
}

const text = (words: string): string => JSON.stringify({ text: words });

/** A WebSocket the test drives. */
class FakeSocket implements RealtimeSocket {
	sent: Record<string, unknown>[] = [];
	closed = false;
	onopen: ((event: unknown) => void) | null = null;
	onmessage: ((event: { data: unknown }) => void) | null = null;
	onclose: ((event: unknown) => void) | null = null;
	onerror: ((event: unknown) => void) | null = null;
	constructor(
		readonly url: string,
		readonly protocols: string[],
	) {}
	send(data: string): void {
		this.sent.push(JSON.parse(data) as Record<string, unknown>);
	}
	close(): void {
		this.closed = true;
	}
	open(): void {
		this.onopen?.({});
	}
	receive(frame: Record<string, unknown>): void {
		this.onmessage?.({ data: JSON.stringify(frame) });
	}
	drop(): void {
		this.onclose?.({});
	}
	types(): string[] {
		return this.sent.map((frame) => String(frame.type));
	}
}

function service(profiles: VoiceProfile[], http: VoiceHttp, options: { sockets?: FakeSocket[]; stage?: FinalTextStage } = {}) {
	const sockets = options.sockets ?? [];
	const voice = new VoiceService({
		store: memoryStore(),
		secrets: { getSecret: (id) => `key-${id}` },
		shared: () => profiles,
		stopWhenHidden: false,
		backends: voiceBackends(
			{ http, clock: { now: () => 0, sleep: async () => undefined }, warmupEveryMs: 5 },
			{
				socket: (url, protocols) => {
					const socket = new FakeSocket(url, protocols);
					sockets.push(socket);
					return socket;
				},
				settleQuietMs: 30,
				settleMaxMs: 500,
			},
		),
		...(options.stage ? { finalStage: () => options.stage ?? null } : {}),
	});
	voice.setActive(profiles[0]!.id);
	return { voice, sockets };
}

function controllerFor(voice: VoiceService, recorder: LiveRecorder, stage?: FinalTextStage) {
	const controller = new VoiceController({
		source: () => voice.usable(),
		recorder: () => recorder,
		tickMs: 1_000_000,
		...(stage ? { finalStage: () => stage } : {}),
	});
	const results: string[] = [];
	controller.onResult((result) => {
		if (result.kind === 'text') results.push(result.text);
	});
	return { controller, results };
}

const live: VoiceProfile = {
	...blankProfile('live'),
	label: 'Modal',
	baseUrl: 'https://modal.example/v1',
	language: 'no',
	prompt: 'Dette er en melding.',
	live: true,
};

/** Two pieces of speech with a pause between, and the start of a third. */
function twoPieces(recorder: LiveRecorder): void {
	recorder.say(speech(2000));
	recorder.say(hush(900));
	recorder.say(speech(1600));
	recorder.say(hush(900));
}

describe('pause-split', () => {
	it('sends each piece while recording and keeps the text in order, whatever order the answers come in', async () => {
		const { http, requests } = endpoints();
		const { voice } = service([live], http);
		const recorder = new LiveRecorder();
		const { controller, results } = controllerFor(voice, recorder);
		await controller.start();
		twoPieces(recorder);
		await settle();
		expect(requests.map((request) => request.fileName)).toEqual(['recording.wav', 'recording.wav']);
		// The second answers first: nothing shows until the first has.
		requests[1]!.answer(200, text('og så den andre.'));
		await settle();
		expect(controller.state.partial).toBe('');
		requests[0]!.answer(200, text('Først den første.'));
		await settle();
		expect(controller.state.partial).toBe('Først den første. og så den andre.');
		recorder.say(speech(1000));
		const stopped = controller.stop();
		await settle();
		// The rest went at stop, with the text so far after the profile's prompt.
		expect(requests).toHaveLength(3);
		expect(requests[2]!.fields.prompt).toBe('Dette er en melding. Først den første. og så den andre.');
		requests[2]!.answer(200, text('Til slutt.'));
		await stopped;
		expect(results).toEqual(['Først den første. og så den andre. Til slutt.']);
	});

	it('passes the profile’s prompt alone while the text so far is short', async () => {
		const { http, requests } = endpoints();
		const { voice } = service([live], http);
		const recorder = new LiveRecorder();
		const { controller } = controllerFor(voice, recorder);
		await controller.start();
		recorder.say(speech(2000));
		recorder.say(hush(900));
		await settle();
		requests[0]!.answer(200, text('Hei.'));
		await settle();
		recorder.say(speech(2000));
		recorder.say(hush(900));
		await settle();
		expect(requests[1]!.fields.prompt).toBe('Dette er en melding.');
		controller.cancel();
	});

	it('skips silence: a take of silence sends no piece', async () => {
		const { http, requests } = endpoints();
		const { voice } = service([live], http);
		const recorder = new LiveRecorder();
		const { controller } = controllerFor(voice, recorder);
		await controller.start();
		recorder.say(hush(5000));
		await settle();
		expect(requests).toHaveLength(0);
		controller.cancel();
	});

	it('sends each piece through the chain: a warm fallback early, the preferred member once warm', async () => {
		const warm: Record<string, number> = { 'https://modal.example': 503 };
		const { http, requests } = endpoints(warm);
		const preferred: VoiceProfile = { ...live, warmup: true, fallbacks: ['opper'] };
		const opper: VoiceProfile = { ...blankProfile('opper'), label: 'Opper', baseUrl: 'https://opper.example/v1', hidden: true };
		const { voice } = service([preferred, opper], http);
		const recorder = new LiveRecorder();
		const { controller, results } = controllerFor(voice, recorder);
		await controller.start();
		recorder.say(speech(2000));
		recorder.say(hush(900));
		await settle();
		expect(requests[0]!.host).toBe('https://opper.example');
		// Opper takes the fallback's own connection and this profile's language.
		expect(requests[0]!.fields.language).toBe('no');
		requests[0]!.answer(200, text('Fra Opper.'));
		warm['https://modal.example'] = 200;
		await new Promise((resolve) => setTimeout(resolve, 20));
		recorder.say(speech(2000));
		const stopped = controller.stop();
		await settle();
		expect(requests[1]!.host).toBe('https://modal.example');
		requests[1]!.answer(200, text('Fra Modal.'));
		await stopped;
		expect(results).toEqual(['Fra Opper. Fra Modal.']);
	});

	it('sends the file recording instead when a piece failed, and on Retry', async () => {
		const { http, requests } = endpoints();
		const { voice } = service([live], http);
		const recorder = new LiveRecorder();
		const { controller, results } = controllerFor(voice, recorder);
		await controller.start();
		twoPieces(recorder);
		await settle();
		requests[0]!.answer(200, text('Den første.'));
		requests[1]!.answer(400, '{"error":"bad audio"}');
		await settle();
		const stopped = controller.stop();
		await settle();
		const file = requests[2]!;
		expect(file.fileName).toBe('recording.webm');
		// The whole take, with the profile's own prompt.
		expect(file.fields.prompt).toBe('Dette er en melding.');
		file.answer(500, 'down');
		await settle();
		requests[3]?.answer(500, 'down');
		await stopped;
		expect(controller.state.phase).toBe('failed');
		expect(controller.state.retryable).toBe(true);
		// The live text stays meanwhile.
		expect(controller.state.partial).toBe('Den første.');
		const retried = controller.retry();
		await settle();
		const again = requests[requests.length - 1]!;
		expect(again.fileName).toBe('recording.webm');
		again.answer(200, text('Hele opptaket.'));
		await retried;
		expect(results).toEqual(['Hele opptaket.']);
	});

	it('sends the file when no live audio came (a WebView without a working tap)', async () => {
		const { http, requests } = endpoints();
		const { voice } = service([live], http);
		const recorder = new LiveRecorder();
		const { controller, results } = controllerFor(voice, recorder);
		await controller.start();
		const stopped = controller.stop();
		await settle();
		expect(requests).toHaveLength(1);
		expect(requests[0]!.fileName).toBe('recording.webm');
		requests[0]!.answer(200, text('Fra filen.'));
		await stopped;
		expect(results).toEqual(['Fra filen.']);
	});

	it('hands the take samples that came before it was started', async () => {
		const { http, requests } = endpoints();
		const { voice } = service([live], http);
		const recorder = new LiveRecorder();
		recorder.start = async (options: RecorderStartOptions = {}) => {
			recorder.pcm = options.pcm ?? null;
			// Captured while the controller still waits on the start.
			recorder.say(speech(2000));
			recorder.say(hush(900));
		};
		const { controller } = controllerFor(voice, recorder);
		await controller.start();
		await settle();
		expect(requests).toHaveLength(1);
		controller.cancel();
	});
});

const realtime: VoiceProfile = {
	...blankProfile('rt'),
	label: 'Voxtral',
	backend: 'realtime',
	realtimeProtocol: 'opper',
	baseUrl: 'https://opper.example/v3',
	model: 'mistral/voxtral-mini-transcribe-realtime-3-0',
	language: 'no',
	secretId: 'opper',
};

/** Mints the ticket, opens the socket and starts the session; `socketIndex` where a refused mint opened none. */
async function openSession(requests: Request[], sockets: FakeSocket[], index = 0, socketIndex = index): Promise<FakeSocket> {
	await settle();
	const mint = requests.filter((request) => request.path.endsWith('/realtime-sessions'))[index]!;
	mint.answer(200, JSON.stringify({ client_secret: `ticket-${index}`, expires_at: 'later' }));
	await settle();
	const socket = sockets[socketIndex]!;
	socket.open();
	socket.receive({ type: 'session.started', input_sample_rate: 16_000 });
	return socket;
}

describe('the realtime backend', () => {
	it('mints a ticket with the key, streams the audio and shows the words as they come', async () => {
		const { http, requests } = endpoints();
		const sockets: FakeSocket[] = [];
		const { voice } = service([realtime], http, { sockets });
		const recorder = new LiveRecorder();
		const { controller, results } = controllerFor(voice, recorder);
		await controller.start();
		expect(controller.state.readiness).toBe('warming');
		// Captured before the session started: kept and sent once it has.
		recorder.say(speech(500, 48_000), 48_000);
		const socket = await openSession(requests, sockets);
		expect(requests[0]!.json).toEqual({ config: { model: realtime.model }, ttl_seconds: 60 });
		expect(socket.url).toBe('wss://opper.example/v3/realtime');
		expect(socket.protocols).toEqual(['opper-ticket.ticket-0']);
		expect(socket.sent[0]).toEqual({
			type: 'session.start',
			config: { model: realtime.model, modalities: ['text'], transcription_language_codes: ['no'] },
		});
		expect(controller.state.readiness).toBe('ready');
		expect(socket.types().filter((type) => type === 'audio.append').length).toBeGreaterThan(0);
		socket.receive({ type: 'text.delta', delta: 'Hei,' });
		socket.receive({ type: 'text.delta', delta: ' kan du' });
		expect(controller.state.partial).toBe('Hei, kan du');
		// A pause commits what was said.
		recorder.say(speech(2000));
		recorder.say(hush(900));
		expect(socket.types()).toContain('audio.commit');
		socket.receive({ type: 'transcript.committed', transcript: 'Hei, kan du se?' });
		recorder.say(speech(1000));
		const stopped = controller.stop();
		await settle();
		expect(socket.types().filter((type) => type === 'audio.commit')).toHaveLength(2);
		socket.receive({ type: 'text.delta', delta: 'Takk.' });
		socket.receive({ type: 'transcript.committed', transcript: 'Takk.' });
		await stopped;
		expect(results).toEqual(['Hei, kan du se? Takk.']);
		expect(socket.closed).toBe(true);
	});

	it('commits nothing at stop when only silence came after the last pause, so the stop does not wait', async () => {
		const { http, requests } = endpoints();
		const sockets: FakeSocket[] = [];
		const { voice } = service([realtime], http, { sockets });
		const recorder = new LiveRecorder();
		const { controller, results } = controllerFor(voice, recorder);
		await controller.start();
		const socket = await openSession(requests, sockets);
		recorder.say(speech(2000));
		recorder.say(hush(900));
		expect(socket.types().filter((type) => type === 'audio.commit')).toHaveLength(1);
		socket.receive({ type: 'transcript.committed', transcript: 'Hei, kan du se?' });
		// The user stops a moment after the last word: silence only.
		recorder.say(hush(400));
		await controller.stop();
		expect(socket.types().filter((type) => type === 'audio.commit')).toHaveLength(1);
		expect(results).toEqual(['Hei, kan du se?']);
	});

	it('commits the speech captured before the session started when Stop comes first', async () => {
		const { http, requests } = endpoints();
		const sockets: FakeSocket[] = [];
		const { voice } = service([realtime], http, { sockets });
		const recorder = new LiveRecorder();
		const { controller, results } = controllerFor(voice, recorder);
		await controller.start();
		// Spoken while the session connects: a pause, then more, and Stop.
		recorder.say(speech(2000));
		recorder.say(hush(900));
		recorder.say(speech(1000));
		const stopped = controller.stop();
		const socket = await openSession(requests, sockets);
		await settle();
		const types = socket.types();
		expect(types.filter((type) => type === 'audio.commit')).toHaveLength(2);
		// Each commit comes after audio, and the last after all of it.
		expect(types.indexOf('audio.commit')).toBeGreaterThan(types.indexOf('audio.append'));
		expect(types.lastIndexOf('audio.commit')).toBeGreaterThan(types.lastIndexOf('audio.append'));
		socket.receive({ type: 'transcript.committed', transcript: 'Først.' });
		socket.receive({ type: 'transcript.committed', transcript: 'Så.' });
		await stopped;
		expect(results).toEqual(['Først. Så.']);
	});

	it('sends the file to the chain’s batch fallback when a commit goes unanswered', async () => {
		const { http, requests } = endpoints();
		const sockets: FakeSocket[] = [];
		const fallback: VoiceProfile = { ...blankProfile('batch'), label: 'Batch', baseUrl: 'https://batch.example/v1', hidden: true };
		const { voice } = service([{ ...realtime, fallbacks: ['batch'] }, fallback], http, { sockets });
		const recorder = new LiveRecorder();
		const { controller, results } = controllerFor(voice, recorder);
		await controller.start();
		const socket = await openSession(requests, sockets);
		recorder.say(speech(2000));
		recorder.say(hush(900));
		socket.receive({ type: 'transcript.committed', transcript: 'Først.' });
		recorder.say(speech(1000));
		const stopped = controller.stop();
		await settle();
		socket.receive({ type: 'text.delta', delta: 'Halv' });
		// The last commit's answer never comes.
		await new Promise((resolve) => setTimeout(resolve, 200));
		await settle();
		const batch = requests.find((request) => request.host === 'https://batch.example');
		expect(batch?.fileName).toBe('recording.webm');
		batch!.answer(200, text('Først. Hele resten.'));
		await stopped;
		expect(results).toEqual(['Først. Hele resten.']);
	});

	it('fails, keeping the recording for Retry, when no answer comes alone', async () => {
		const { http, requests } = endpoints();
		const sockets: FakeSocket[] = [];
		const { voice } = service([realtime], http, { sockets });
		const recorder = new LiveRecorder();
		const { controller, results } = controllerFor(voice, recorder);
		await controller.start();
		const socket = await openSession(requests, sockets);
		recorder.say(speech(1000));
		const stopped = controller.stop();
		await settle();
		socket.receive({ type: 'text.delta', delta: 'Halv' });
		// Neither the first session nor the one that sends what was kept answers its commit.
		await new Promise((resolve) => setTimeout(resolve, 200));
		const replay = await openSession(requests, sockets, 1);
		expect(replay.types()).toContain('audio.commit');
		await stopped;
		expect(results).toEqual([]);
		expect(controller.state).toMatchObject({ phase: 'failed', retryable: true });
		expect(controller.keepsAudio).toBe(true);
		const retried = controller.retry();
		const again = await openSession(requests, sockets, 2);
		await settle();
		again.receive({ type: 'transcript.committed', transcript: 'Endelig.' });
		await retried;
		expect(results).toEqual(['Endelig.']);
	});

	it('does not take words that keep coming without a final answer as the text at the cap', async () => {
		const { http, requests } = endpoints();
		const sockets: FakeSocket[] = [];
		const fallback: VoiceProfile = { ...blankProfile('batch'), label: 'Batch', baseUrl: 'https://batch.example/v1', hidden: true };
		const { voice } = service([{ ...realtime, fallbacks: ['batch'] }, fallback], http, { sockets });
		const recorder = new LiveRecorder();
		const { controller, results } = controllerFor(voice, recorder);
		await controller.start();
		const socket = await openSession(requests, sockets);
		recorder.say(speech(1000));
		const stopped = controller.stop();
		await settle();
		// Never quiet, never final: up to the cap (500 ms here).
		for (let round = 0; round < 40; round++) {
			socket.receive({ type: 'text.delta', delta: ' ord' });
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		await settle();
		const batch = requests.find((request) => request.host === 'https://batch.example');
		expect(batch?.fileName).toBe('recording.webm');
		batch!.answer(200, text('Hele opptaket.'));
		await stopped;
		expect(results).toEqual(['Hele opptaket.']);
	});

	it('sends the file to the chain’s batch fallback when no live audio came (no working tap)', async () => {
		const { http, requests } = endpoints();
		const sockets: FakeSocket[] = [];
		const fallback: VoiceProfile = { ...blankProfile('batch'), label: 'Batch', baseUrl: 'https://batch.example/v1', hidden: true };
		const { voice } = service([{ ...realtime, fallbacks: ['batch'] }, fallback], http, { sockets });
		const recorder = new LiveRecorder();
		const { controller, results } = controllerFor(voice, recorder);
		await controller.start();
		await openSession(requests, sockets);
		const stopped = controller.stop();
		await settle();
		const batch = requests.find((request) => request.host === 'https://batch.example');
		expect(batch?.fileName).toBe('recording.webm');
		batch!.answer(200, text('Fra filen.'));
		await stopped;
		expect(results).toEqual(['Fra filen.']);
	});

	it('fails, keeping the recording, when no live audio came and there is no fallback', async () => {
		const { http, requests } = endpoints();
		const sockets: FakeSocket[] = [];
		const { voice } = service([realtime], http, { sockets });
		const recorder = new LiveRecorder();
		const { controller, results } = controllerFor(voice, recorder);
		await controller.start();
		await openSession(requests, sockets);
		await controller.stop();
		expect(results).toEqual([]);
		expect(controller.state.phase).toBe('failed');
		expect(controller.state.message).not.toBe('Nothing was heard.');
		expect(controller.keepsAudio).toBe(true);
	});

	it('ends the live input when the take is held, and lands its text on Transcribe', async () => {
		const { http, requests } = endpoints();
		const sockets: FakeSocket[] = [];
		const { voice } = service([realtime], http, { sockets });
		const recorder = new LiveRecorder();
		const { controller, results } = controllerFor(voice, recorder);
		await controller.start();
		const socket = await openSession(requests, sockets);
		recorder.say(speech(1000));
		await controller.hold();
		expect(controller.state.phase).toBe('held');
		expect(socket.types()).toContain('audio.commit');
		socket.receive({ type: 'transcript.committed', transcript: 'Holdt.' });
		await controller.stop('insert');
		expect(results).toEqual(['Holdt.']);
	});

	it('alone, sends what was said to a new session when the first never started', async () => {
		const { http, requests } = endpoints();
		const sockets: FakeSocket[] = [];
		const { voice } = service([realtime], http, { sockets });
		const recorder = new LiveRecorder();
		const { controller, results } = controllerFor(voice, recorder);
		await controller.start();
		recorder.say(speech(2000));
		await settle();
		// The first ticket is refused on the server's side: no session ever starts.
		requests[0]!.answer(503, 'down');
		await settle();
		const stopped = controller.stop();
		const second = await openSession(requests, sockets, 1, 0);
		await settle();
		expect(second.types().filter((type) => type === 'audio.append').length).toBeGreaterThan(0);
		expect(second.types()).toContain('audio.commit');
		second.receive({ type: 'transcript.committed', transcript: 'Ikke tapt.' });
		await stopped;
		expect(results).toEqual(['Ikke tapt.']);
	});

	it('retries with the key the user corrected after the endpoint refused it', async () => {
		const { http, requests } = endpoints();
		const sockets: FakeSocket[] = [];
		const keys: Record<string, string> = { opper: 'old-key' };
		const voice = new VoiceService({
			store: memoryStore(),
			secrets: { getSecret: (id) => keys[id] ?? null },
			shared: () => [realtime],
			stopWhenHidden: false,
			backends: voiceBackends(
				{ http },
				{
					socket: (url, protocols) => {
						const socket = new FakeSocket(url, protocols);
						sockets.push(socket);
						return socket;
					},
					settleQuietMs: 30,
					settleMaxMs: 500,
				},
			),
		});
		voice.setActive(realtime.id);
		const recorder = new LiveRecorder();
		const { controller, results } = controllerFor(voice, recorder);
		await controller.start();
		recorder.say(speech(2000));
		await settle();
		requests[0]!.answer(401, '');
		const stopped = controller.stop();
		await settle();
		// The new session the stop opens is refused the same key.
		requests[1]!.answer(401, '');
		await stopped;
		expect(controller.state).toMatchObject({ phase: 'failed', retryable: true });
		keys.opper = 'new-key';
		const retried = controller.retry();
		await settle();
		const mints = requests.filter((request) => request.path.endsWith('/realtime-sessions'));
		expect(mints.map((mint) => mint.authorization)).toEqual(['Bearer old-key', 'Bearer old-key', 'Bearer new-key']);
		const socket = await openSession(requests, sockets, 2, 0);
		await settle();
		expect(socket.types()).toContain('audio.commit');
		socket.receive({ type: 'transcript.committed', transcript: 'Nøkkelen virker.' });
		await retried;
		expect(results).toEqual(['Nøkkelen virker.']);
	});

	it('sends the file to the chain’s batch fallback when the socket fails', async () => {
		const { http, requests } = endpoints();
		const sockets: FakeSocket[] = [];
		const fallback: VoiceProfile = { ...blankProfile('batch'), label: 'Batch', baseUrl: 'https://batch.example/v1', hidden: true };
		const { voice } = service([{ ...realtime, fallbacks: ['batch'] }, fallback], http, { sockets });
		const recorder = new LiveRecorder();
		const { controller, results } = controllerFor(voice, recorder);
		await controller.start();
		const socket = await openSession(requests, sockets);
		recorder.say(speech(1000));
		socket.receive({ type: 'text.delta', delta: 'Hei' });
		socket.drop();
		// What came before the failure stays in the box meanwhile.
		expect(controller.state.partial).toBe('Hei');
		const stopped = controller.stop();
		await settle();
		const batch = requests.find((request) => request.host === 'https://batch.example')!;
		expect(batch.fileName).toBe('recording.webm');
		batch.answer(200, text('Hei, hele opptaket.'));
		await stopped;
		expect(results).toEqual(['Hei, hele opptaket.']);
		expect(controller.state.message).toBe('Transcribed by Batch.');
	});

	it('alone, opens a new session and sends what it kept when the first failed', async () => {
		const { http, requests } = endpoints();
		const sockets: FakeSocket[] = [];
		const { voice } = service([realtime], http, { sockets });
		const recorder = new LiveRecorder();
		const { controller, results } = controllerFor(voice, recorder);
		await controller.start();
		const first = await openSession(requests, sockets);
		recorder.say(speech(1000));
		const appended = first.types().filter((type) => type === 'audio.append').length;
		first.drop();
		const stopped = controller.stop();
		const second = await openSession(requests, sockets, 1);
		expect(second.types().filter((type) => type === 'audio.append').length).toBeGreaterThan(0);
		expect(second.types().filter((type) => type === 'audio.append').length).toBeLessThanOrEqual(appended);
		expect(second.types()).toContain('audio.commit');
		second.receive({ type: 'transcript.committed', transcript: 'Sendt på nytt.' });
		await stopped;
		expect(results).toEqual(['Sendt på nytt.']);
	});

	it('speaks OpenAI’s transcription protocol: a client secret, and segments in commit order', async () => {
		const { http, requests } = endpoints();
		const sockets: FakeSocket[] = [];
		const profile: VoiceProfile = {
			...realtime,
			realtimeProtocol: 'openai',
			baseUrl: 'https://api.openai.example/v1',
			model: 'gpt-4o-mini-transcribe',
			prompt: 'Gjetr, herdr.',
		};
		const { voice } = service([profile], http, { sockets });
		const recorder = new LiveRecorder();
		const { controller, results } = controllerFor(voice, recorder);
		await controller.start();
		await settle();
		const mint = requests[0]!;
		expect(mint.path).toBe('/v1/realtime/client_secrets');
		expect(mint.json).toEqual({
			session: {
				type: 'transcription',
				audio: {
					input: {
						format: { type: 'audio/pcm', rate: 24_000 },
						transcription: { model: 'gpt-4o-mini-transcribe', language: 'no', prompt: 'Gjetr, herdr.' },
						turn_detection: null,
					},
				},
			},
		});
		mint.answer(200, JSON.stringify({ value: 'ek_1' }));
		await settle();
		const socket = sockets[0]!;
		expect(socket.url).toBe('wss://api.openai.example/v1/realtime?intent=transcription');
		expect(socket.protocols).toEqual(['realtime', 'openai-insecure-api-key.ek_1']);
		socket.open();
		expect(socket.sent[0]?.type).toBe('session.update');
		socket.receive({ type: 'session.created' });
		recorder.say(speech(2000));
		recorder.say(hush(900));
		expect(socket.types()).toContain('input_audio_buffer.commit');
		socket.receive({ type: 'input_audio_buffer.committed', item_id: 'a' });
		recorder.say(speech(1000));
		const stopped = controller.stop();
		await settle();
		socket.receive({ type: 'input_audio_buffer.committed', item_id: 'b' });
		// The second segment's text comes first.
		socket.receive({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'b', transcript: 'Andre.' });
		socket.receive({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'a', delta: 'Før' });
		expect(controller.state.partial).toBe('Før Andre.');
		socket.receive({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'a', transcript: 'Første.' });
		await stopped;
		expect(results).toEqual(['Første. Andre.']);
	});
});

describe('the final text stage (the seam for #202)', () => {
	it('gets the whole take, text and file, and its text lands instead', async () => {
		const { http, requests } = endpoints();
		const { voice } = service([{ ...live, live: false }], http);
		const inputs: FinalStageInput[] = [];
		const stage: FinalTextStage = {
			label: 'Cleaning up…',
			run: async (input) => {
				inputs.push(input);
				return 'Renset tekst.';
			},
		};
		const recorder = new LiveRecorder();
		const { controller, results } = controllerFor(voice, recorder, stage);
		await controller.start();
		const stopped = controller.stop();
		await settle();
		requests[0]!.answer(200, text('eh renset tekst'));
		await stopped;
		expect(inputs[0]?.text).toBe('eh renset tekst');
		expect(inputs[0]?.audio?.mimeType).toBe('audio/webm');
		expect(inputs[0]?.profile.id).toBe('live');
		expect(results).toEqual(['Renset tekst.']);
	});

	it('shows the raw text while it runs, and keeps it with a note when it fails', async () => {
		const { http, requests } = endpoints();
		const { voice } = service([{ ...live, live: false }], http);
		let fail: (error: Error) => void = () => undefined;
		const stage: FinalTextStage = { label: 'Cleaning up…', run: () => new Promise((_resolve, reject) => (fail = reject)) };
		const recorder = new LiveRecorder();
		const { controller, results } = controllerFor(voice, recorder, stage);
		await controller.start();
		const stopped = controller.stop();
		await settle();
		requests[0]!.answer(200, text('rå tekst'));
		await settle();
		expect(controller.state.stage).toBe('Cleaning up…');
		expect(controller.state.partial).toBe('rå tekst');
		fail(new Error('no network'));
		await stopped;
		expect(results).toEqual(['rå tekst']);
		expect(controller.state.message).toBe(stageFailed('no network'));
	});

	it('is aborted by Cancel, and nothing lands', async () => {
		const { http, requests } = endpoints();
		const { voice } = service([{ ...live, live: false }], http);
		let signal: AbortSignal | null = null;
		const stage: FinalTextStage = {
			label: 'Cleaning up…',
			run: (input) => {
				signal = input.signal;
				return new Promise(() => undefined);
			},
		};
		const recorder = new LiveRecorder();
		const { controller, results } = controllerFor(voice, recorder, stage);
		await controller.start();
		void controller.stop();
		await settle();
		requests[0]!.answer(200, text('rå tekst'));
		await settle();
		controller.cancel();
		expect((signal as AbortSignal | null)?.aborted).toBe(true);
		await settle();
		expect(results).toEqual([]);
	});
});

describe('the pending span in the prompt box', () => {
	function box(profiles: VoiceProfile[] = [live], options: { stage?: FinalTextStage } = {}) {
		const { http, requests } = endpoints();
		const recorder = new LiveRecorder();
		const voice = new VoiceService({
			store: memoryStore(),
			secrets: null,
			shared: () => profiles,
			stopWhenHidden: false,
			backends: voiceBackends({ http, clock: { now: () => 0, sleep: async () => undefined } }),
			recorder: () => recorder,
			...(options.stage ? { finalStage: () => options.stage ?? null } : {}),
		});
		voice.setActive(profiles[0]!.id);
		const sender: PromptSender = { send: async () => undefined };
		const { el, host } = hostEl();
		const prompt = new PromptBox({ paneId: () => 'p1', sender, voice: () => voice, notify: () => undefined });
		prompt.mount(host);
		prompt.setStatus('idle');
		const input = el.find('herdr-native-prompt-input');
		return { input, mic: el.find('herdr-voice-mic'), bar: el.find('herdr-voice-bar'), recorder, requests };
	}
	const valueOf = (input: FakeElement): string => (input as unknown as { value: string }).value;
	const type = (input: FakeElement, value: string): void => {
		(input as unknown as { value: string }).value = value;
		input.dispatch('input');
	};
	const buttonIn = (bar: FakeElement, label: string): FakeElement => {
		const button = bar.findAll('herdr-voice-button').find((candidate) => candidate.attrs['aria-label'] === label);
		if (!button) throw new Error(`no ${label} in the bar`);
		return button;
	};

	it('streams the text after what was there, and Stop finalises it in place', async () => {
		const { input, mic, recorder, requests } = box();
		type(input, 'Se her:');
		mic.dispatch('click');
		await settle();
		twoPieces(recorder);
		await settle();
		requests[0]!.answer(200, text('første del'));
		await settle();
		expect(valueOf(input)).toBe('Se her: første del');
		// Typed after the span while recording: left alone.
		type(input, `${valueOf(input)} (typed)`);
		requests[1]!.answer(200, text('andre del'));
		await settle();
		expect(valueOf(input)).toBe('Se her: første del andre del (typed)');
		mic.dispatch('click');
		await settle();
		expect(valueOf(input)).toBe('Se her: første del andre del (typed)');
		expect(requests).toHaveLength(2);
	});

	/** Gives the fake text area a caret: a collapsed selection the box can read and set. */
	function withCaret(input: FakeElement): { caret: () => number; place: (at: number) => void } {
		const area = input as unknown as { value: string; selectionStart: number; selectionEnd: number; setSelectionRange(a: number, b: number): void; scrollTop: number; scrollHeight: number };
		area.selectionStart = 0;
		area.selectionEnd = 0;
		area.scrollTop = 0;
		area.scrollHeight = 0;
		area.setSelectionRange = (start, end) => {
			area.selectionStart = start;
			area.selectionEnd = end;
		};
		return { caret: () => area.selectionEnd, place: (at) => area.setSelectionRange(at, at) };
	}

	it('moves the caret with the live text while it sits at the end', async () => {
		const { input, mic, recorder, requests } = box();
		const { caret } = withCaret(input);
		mic.dispatch('click');
		await settle();
		twoPieces(recorder);
		await settle();
		requests[0]!.answer(200, text('første del'));
		await settle();
		expect(caret()).toBe(valueOf(input).length);
		requests[1]!.answer(200, text('andre del'));
		await settle();
		expect(valueOf(input)).toBe('første del andre del');
		expect(caret()).toBe(valueOf(input).length);
		mic.dispatch('click');
		await settle();
		expect(caret()).toBe(valueOf(input).length);
	});

	it('leaves a caret the user put elsewhere where it is', async () => {
		const { input, mic, recorder, requests } = box();
		const { caret, place } = withCaret(input);
		type(input, 'Se her:');
		place(2);
		mic.dispatch('click');
		await settle();
		twoPieces(recorder);
		await settle();
		requests[0]!.answer(200, text('første del'));
		await settle();
		expect(valueOf(input)).toBe('Se her: første del');
		expect(caret()).toBe(2);
	});

	it('Cancel removes only the live text', async () => {
		const { input, mic, bar, recorder, requests } = box();
		type(input, 'draft');
		mic.dispatch('click');
		await settle();
		twoPieces(recorder);
		await settle();
		requests[0]!.answer(200, text('live words'));
		await settle();
		expect(valueOf(input)).toBe('draft live words');
		buttonIn(bar, 'Cancel').dispatch('click');
		await settle();
		expect(valueOf(input)).toBe('draft');
	});

	it('never removes the draft for live text the user corrected, and follows typing before it', async () => {
		const { input, mic, bar, recorder, requests } = box();
		type(input, 'say hello there');
		mic.dispatch('click');
		await settle();
		twoPieces(recorder);
		await settle();
		requests[0]!.answer(200, text('hello'));
		await settle();
		expect(valueOf(input)).toBe('say hello there hello');
		// Typed into the draft, before the live text: the live text is still the box's own.
		type(input, 'I say hello there hello');
		requests[1]!.answer(200, text('there'));
		await settle();
		expect(valueOf(input)).toBe('I say hello there hello there');
		// The user corrects a live word: the span is theirs now, and the
		// same words in the draft are not taken for it.
		type(input, 'I say hello there hallo there');
		buttonIn(bar, 'Cancel').dispatch('click');
		await settle();
		expect(valueOf(input)).toBe('I say hello there hallo there');
	});

	it('keeps the live text on a failure, Retry replaces it, Discard removes it', async () => {
		const { input, mic, bar, recorder, requests } = box();
		type(input, 'draft');
		mic.dispatch('click');
		await settle();
		twoPieces(recorder);
		await settle();
		requests[0]!.answer(200, text('first'));
		requests[1]!.answer(401, '');
		await settle();
		expect(valueOf(input)).toBe('draft first');
		mic.dispatch('click');
		await settle();
		requests[2]!.answer(401, '');
		await settle();
		expect(bar.hasClass('herdr-is-failed')).toBe(true);
		expect(valueOf(input)).toBe('draft first');
		buttonIn(bar, 'Retry').dispatch('click');
		await settle();
		requests[3]!.answer(200, text('the whole take'));
		await settle();
		expect(valueOf(input)).toBe('draft the whole take');

		// Discard after a failure removes the span.
		mic.dispatch('click');
		await settle();
		twoPieces(recorder);
		await settle();
		requests[4]!.answer(200, text('second take'));
		requests[5]!.answer(401, '');
		await settle();
		mic.dispatch('click');
		await settle();
		requests[6]!.answer(401, '');
		await settle();
		expect(valueOf(input)).toBe('draft the whole take second take');
		buttonIn(bar, 'Discard').dispatch('click');
		await settle();
		expect(valueOf(input)).toBe('draft the whole take');
	});

	it('takes the live text away when the take comes to nothing', async () => {
		const { input, mic, bar, recorder, requests } = box();
		type(input, 'draft');
		mic.dispatch('click');
		await settle();
		twoPieces(recorder);
		await settle();
		requests[0]!.answer(200, text('hmm'));
		requests[1]!.answer(500, 'down');
		await settle();
		// Another 5xx is tried once more.
		requests[2]!.answer(500, 'down');
		await settle();
		expect(valueOf(input)).toBe('draft hmm');
		mic.dispatch('click');
		await settle();
		// The file goes instead, and has nothing in it.
		expect(requests[3]!.fileName).toBe('recording.webm');
		requests[3]!.answer(200, text(''));
		await settle();
		expect(valueOf(input)).toBe('draft');
		expect(bar.textContent).toContain('Nothing was heard.');
	});

	it('lets the final stage replace the span before it is final', async () => {
		const stage: FinalTextStage = { label: 'Cleaning up…', run: async () => 'Clean text.' };
		const { input, mic, bar, recorder, requests } = box([live], { stage });
		type(input, 'draft');
		mic.dispatch('click');
		await settle();
		twoPieces(recorder);
		await settle();
		requests[0]!.answer(200, text('um raw'));
		requests[1]!.answer(200, text('text'));
		await settle();
		mic.dispatch('click');
		await settle();
		expect(valueOf(input)).toBe('draft Clean text.');
		expect(bar.hasClass('herdr-is-hidden')).toBe(true);
	});
});
