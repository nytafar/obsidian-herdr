/**
 * The recorder (issue #193): the microphone through `getUserMedia` and
 * `MediaRecorder`, which desktop Electron and both mobile WebViews have.
 *
 * - **Format:** WebM/Opus at about 32 kbps first (iOS 18.4 and later write it
 *   too), then whatever the platform takes. The file extension comes from
 *   `recorder.mimeType`, the type actually written, never from the list asked
 *   for: a wrong extension is behind every mobile failure other plugins fixed
 *   (`findings/prior-art-voice-input-client.md`).
 * - **Level** for a meter, from an `AnalyserNode`'s RMS, read on demand.
 * - **Live before recording:** `start` resolves only once capture is
 *   really running: the recorder's own `start` event, then the first
 *   sample that is not digital silence (an input that is still opening
 *   delivers exact zeros), or {@link LIVE_TIMEOUT_MS}. The controller shows
 *   "recording" only then, so nobody speaks into a mic that is not yet
 *   listening (issue #200, the lost first word). There is no pre-roll: no
 *   audio exists before `getUserMedia` resolves, and keeping the mic open
 *   between takes would keep the system's mic indicator on.
 * - **Stopping by itself:** a track that ends (a headset unplugged, the
 *   permission revoked) or a recorder that stops unasked is reported through
 *   `onEnded`, and what was captured is kept; the caller treats it as a stop.
 *
 * - **Live PCM** (issue #201), when a take asks for it: a tap on the same
 *   stream and the meter's audio context, an `AudioWorklet` loaded from a
 *   blob URL. Where it cannot load, a live take has no live text and sends
 *   the file at stop, as a take without live mode does (a realtime take,
 *   to its batch fallback, or it fails with the file kept). It hands
 *   over mono float samples at the context's rate, about every 40 ms; the
 *   consumer resamples (`./pcm.ts`). The `MediaRecorder` runs beside it
 *   always, so the file recording is there whatever the tap does. The same
 *   tap serves Claude voice later (16 kHz s16le mono, issue #199).
 *
 * Shared by both halves (ADR-0012): browser APIs only, reached on first use.
 */

import { clearTimer, setTimer, type HostTimer } from '../hostTimers';
import type { VoiceAudio } from './types';
import { ensureMacMicrophone } from './macMicrophone';

/**
 * The longest {@link MediaVoiceRecorder.start} waits for capture to be live
 * after asking the recorder to start: past it the take records anyway, so
 * a platform that never fires `start` or a meter that stays silent never
 * holds the mic in "starting".
 */
export const LIVE_TIMEOUT_MS = 1500;

/** How often the meter is read while waiting for the first sound. */
export const LIVE_POLL_MS = 20;

/** Asked for in this order; the first the platform supports is used. */
export const PREFERRED_MIME_TYPES: readonly string[] = [
	'audio/webm;codecs=opus',
	'audio/webm',
	'audio/mp4',
	'audio/ogg;codecs=opus',
	'audio/ogg',
	'audio/aac',
	'audio/wav',
];

/** The bitrate asked for: speech at Opus 32 kbps is about 240 KB a minute. */
export const AUDIO_BITS_PER_SECOND = 32_000;

/** The first type `supported` takes, or '' to let the platform choose. */
export function chooseMimeType(supported: (type: string) => boolean): string {
	return PREFERRED_MIME_TYPES.find((type) => supported(type)) ?? '';
}

/**
 * The extension a recorded type is uploaded under, from the type the
 * recorder wrote. Parameters (`;codecs=…`) are ignored; an unknown or empty
 * type is taken as WebM, which is what Chromium writes when asked for none.
 */
export function extensionForMime(mimeType: string): string {
	const base = mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
	switch (base) {
		case 'audio/webm':
		case 'video/webm':
			return 'webm';
		case 'audio/ogg':
		case 'application/ogg':
			return 'ogg';
		case 'audio/mp4':
		case 'audio/x-m4a':
		case 'audio/m4a':
		case 'video/mp4':
			return 'm4a';
		case 'audio/aac':
			return 'aac';
		case 'audio/mpeg':
		case 'audio/mp3':
			return 'mp3';
		case 'audio/wav':
		case 'audio/wave':
		case 'audio/x-wav':
			return 'wav';
		case 'audio/flac':
			return 'flac';
		default:
			return 'webm';
	}
}

/** What a take asks of the recorder besides the file. */
export interface RecorderStartOptions {
	/** Live samples, mono, at `sampleRate`, while recording. */
	pcm?: (samples: Float32Array, sampleRate: number) => void;
}

/** One recording as the controller drives it. */
export interface VoiceRecorder {
	/** Asks for the microphone and starts; resolves once audio is really being captured. Rejects when it cannot. */
	start(options?: RecorderStartOptions): Promise<void>;
	/** Stops and gives what was captured; again after a stop, the same. */
	stop(): Promise<VoiceAudio>;
	/** Stops and throws the capture away. */
	abort(): void;
	/** 0 to 1. */
	level(): number;
	elapsedMs(): number;
	/** Called once if the recording ends without being asked to. */
	onEnded(listener: () => void): void;
}

/** What a failed `getUserMedia` says to the user. */
export function microphoneErrorMessage(error: unknown): string {
	const name = error && typeof error === 'object' && 'name' in error ? String(error.name) : '';
	if (name === 'NotAllowedError' || name === 'SecurityError') {
		// Our own refusal on macOS already says where to go.
		if (error instanceof Error && error.message.startsWith('macOS ')) return error.message;
		const detail = error instanceof Error && error.message ? ` (${error.message})` : '';
		return `Gjetr may not use the microphone. Allow it for Obsidian in the system settings${detail}.`;
	}
	if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'No microphone was found.';
	if (name === 'NotReadableError') return 'The microphone is in use by another app.';
	const message = error instanceof Error ? error.message : String(error);
	return `The microphone could not start (${message}).`;
}

/** The browser APIs the recorder uses, so a test can stand in for them. */
export interface MediaHost {
	getUserMedia(constraints: MediaStreamConstraints): Promise<MediaStream>;
	MediaRecorder: typeof MediaRecorder;
	AudioContext?: typeof AudioContext;
	AudioWorkletNode?: typeof AudioWorkletNode;
	/** A blob URL for the tap's worklet module, and its release. */
	moduleUrl?: (source: string) => { url: string; revoke(): void };
	now(): number;
}

/** The window's own, or null where there is no microphone API at all. */
export function windowMediaHost(win: Window = window): MediaHost | null {
	const devices = win.navigator?.mediaDevices;
	const Recorder = (win as unknown as { MediaRecorder?: typeof MediaRecorder }).MediaRecorder;
	if (!devices?.getUserMedia || !Recorder) return null;
	const Context =
		(win as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext }).AudioContext ??
		(win as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
	const WorkletNode = (win as unknown as { AudioWorkletNode?: typeof AudioWorkletNode }).AudioWorkletNode;
	const urls = (win as unknown as { URL?: typeof URL }).URL;
	const BlobType = (win as unknown as { Blob?: typeof Blob }).Blob;
	return {
		getUserMedia: async (constraints) => {
			await ensureMacMicrophone();
			return devices.getUserMedia(constraints);
		},
		MediaRecorder: Recorder,
		...(Context ? { AudioContext: Context } : {}),
		...(WorkletNode ? { AudioWorkletNode: WorkletNode } : {}),
		...(urls?.createObjectURL && BlobType
			? {
					moduleUrl: (source: string) => {
						const url = urls.createObjectURL(new BlobType([source], { type: 'text/javascript' }));
						return { url, revoke: () => urls.revokeObjectURL(url) };
					},
				}
			: {}),
		now: () => win.performance?.now() ?? Date.now(),
	};
}

/** The worklet's name. */
const TAP_NAME = 'gjetr-pcm-tap';

/** How many samples the tap gathers before it hands them over: about 40 ms at 48 kHz. */
export const TAP_FRAME = 2048;

/**
 * The tap's worklet module, as source: the input's channels averaged to
 * mono, handed over {@link TAP_FRAME} samples at a time. Plain old syntax,
 * since it is loaded as it is written.
 */
export const TAP_WORKLET_SOURCE = `
class GjetrPcmTap extends AudioWorkletProcessor {
	constructor() {
		super();
		this.frame = new Float32Array(${TAP_FRAME});
		this.filled = 0;
	}
	process(inputs) {
		var input = inputs[0];
		if (!input || input.length === 0) return true;
		var length = input[0].length;
		for (var i = 0; i < length; i++) {
			var sum = 0;
			for (var c = 0; c < input.length; c++) sum += input[c][i];
			this.frame[this.filled++] = sum / input.length;
			if (this.filled === this.frame.length) {
				this.port.postMessage(this.frame);
				this.frame = new Float32Array(${TAP_FRAME});
				this.filled = 0;
			}
		}
		return true;
	}
}
registerProcessor('${TAP_NAME}', GjetrPcmTap);
`;

/** The recorder on `MediaRecorder`. */
export class MediaVoiceRecorder implements VoiceRecorder {
	private stream: MediaStream | null = null;
	private recorder: MediaRecorder | null = null;
	private context: AudioContext | null = null;
	private analyser: AnalyserNode | null = null;
	private source: MediaStreamAudioSourceNode | null = null;
	/** The live PCM tap's nodes, disconnected on release. */
	private tapNodes: AudioNode[] = [];
	private pcm: ((samples: Float32Array, sampleRate: number) => void) | null = null;
	private samples: Float32Array<ArrayBuffer> | null = null;
	private chunks: Blob[] = [];
	private startedAt = 0;
	private stoppedAt: number | null = null;
	private stopping: Promise<VoiceAudio> | null = null;
	private ended: (() => void) | null = null;
	private aborted = false;

	constructor(private readonly host: MediaHost) {}

	async start(options: RecorderStartOptions = {}): Promise<void> {
		const { host } = this;
		this.pcm = options.pcm ?? null;
		const stream = await host.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
		if (this.aborted) {
			for (const track of stream.getTracks()) track.stop();
			return;
		}
		this.stream = stream;
		try {
			await this.record(stream);
		} catch (error) {
			// The microphone is open: close it before the failure goes up, since
			// the caller has no recording to stop.
			this.release();
			this.recorder = null;
			throw error;
		}
		// The time runs from when it is listening.
		if (!this.aborted) this.startedAt = host.now();
	}

	/** The `MediaRecorder` on the open stream, the meter and the tap; resolves once capture is live. */
	private async record(stream: MediaStream): Promise<void> {
		const { host } = this;
		const Recorder = host.MediaRecorder;
		const mimeType = chooseMimeType((type) => Recorder.isTypeSupported?.(type) ?? false);
		const recorder = new Recorder(stream, {
			...(mimeType ? { mimeType } : {}),
			audioBitsPerSecond: AUDIO_BITS_PER_SECOND,
		});
		this.recorder = recorder;
		recorder.addEventListener('dataavailable', (event: BlobEvent) => {
			if (event.data.size > 0) this.chunks.push(event.data);
		});
		// A stop nobody asked for: the platform ended it.
		recorder.addEventListener('stop', () => {
			if (!this.stopping && !this.aborted) this.endedByItself();
		});
		for (const track of stream.getAudioTracks()) {
			track.addEventListener('ended', () => {
				if (!this.stopping && !this.aborted) this.endedByItself();
			});
		}
		const started = new Promise<void>((resolve) => recorder.addEventListener('start', () => resolve(), { once: true }));
		// A second's slices, so a recording the platform cuts short still has its data.
		// Started before the meter, so nothing waits on the audio graph.
		recorder.start(1000);
		this.startedAt = host.now();
		this.meter(stream);
		if (this.pcm) void this.tap();
		await this.live(started);
	}

	/**
	 * Waits for capture to be live: the recorder's `start` event, then a
	 * sample from the meter that is not exact silence, for at most
	 * {@link LIVE_TIMEOUT_MS} in all. With no meter, or one whose context is
	 * not running, the `start` event alone.
	 */
	private live(started: Promise<void>): Promise<void> {
		return new Promise<void>((resolve) => {
			let done = false;
			let poll: HostTimer | null = null;
			const finish = (): void => {
				if (done) return;
				done = true;
				clearTimer(poll);
				clearTimer(cap);
				resolve();
			};
			const cap = setTimer(finish, LIVE_TIMEOUT_MS);
			const listen = (): void => {
				if (done) return;
				if (this.aborted || this.heardSomething()) {
					finish();
					return;
				}
				poll = setTimer(listen, LIVE_POLL_MS);
			};
			void started.then(listen);
		});
	}

	/** Whether the meter has had anything but exact zeros; true when there is no meter to ask. */
	private heardSomething(): boolean {
		const { analyser, samples, context } = this;
		if (!analyser || !samples || context?.state !== 'running') return true;
		analyser.getFloatTimeDomainData(samples);
		for (const sample of samples) if (sample !== 0) return true;
		return false;
	}

	private meter(stream: MediaStream): void {
		const Context = this.host.AudioContext;
		if (!Context) return;
		try {
			const context = new Context();
			const analyser = context.createAnalyser();
			analyser.fftSize = 1024;
			const source = context.createMediaStreamSource(stream);
			source.connect(analyser);
			this.source = source;
			this.context = context;
			this.analyser = analyser;
			this.samples = new Float32Array(analyser.fftSize);
			// A context made after an await may start suspended; the meter needs it running.
			if (context.state === 'suspended') void context.resume().catch(() => undefined);
		} catch {
			// No meter; the recording itself does not need one.
		}
	}

	/**
	 * Starts the live PCM tap on the meter's context: the worklet, to the
	 * destination through a silent gain, since a node nothing pulls on is
	 * not run. Without a context or a worklet there is no tap (the
	 * deprecated `ScriptProcessorNode` is not used), and a live take falls
	 * back to the file.
	 */
	private async tap(): Promise<void> {
		const { context, source } = this;
		if (!context || !source) return;
		const deliver = (samples: Float32Array): void => {
			if (this.stoppedAt === null && !this.aborted) this.pcm?.(samples, context.sampleRate);
		};
		try {
			const silent = context.createGain();
			silent.gain.value = 0;
			silent.connect(context.destination);
			const node = await this.workletTap(context, deliver);
			if (!node || this.context !== context) return;
			source.connect(node);
			node.connect(silent);
			this.tapNodes = [node, silent];
		} catch {
			// No tap: a live take falls back to the file.
		}
	}

	private async workletTap(context: AudioContext, deliver: (samples: Float32Array) => void): Promise<AudioNode | null> {
		const Node = this.host.AudioWorkletNode;
		const module = this.host.moduleUrl?.(TAP_WORKLET_SOURCE);
		if (!Node || !module || !context.audioWorklet) {
			module?.revoke();
			return null;
		}
		try {
			await context.audioWorklet.addModule(module.url);
			const node = new Node(context, TAP_NAME, { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
			node.port.onmessage = (event: MessageEvent) => {
				if (event.data instanceof Float32Array) deliver(event.data);
			};
			return node;
		} catch {
			return null;
		} finally {
			module.revoke();
		}
	}

	private endedByItself(): void {
		const listener = this.ended;
		this.ended = null;
		listener?.();
	}

	onEnded(listener: () => void): void {
		this.ended = listener;
	}

	level(): number {
		const { analyser, samples } = this;
		if (!analyser || !samples || this.stoppedAt !== null) return 0;
		analyser.getFloatTimeDomainData(samples);
		let sum = 0;
		for (const sample of samples) sum += sample * sample;
		// Speech sits around 0.02–0.2 RMS; stretched so normal speech fills the meter.
		return Math.min(1, Math.sqrt(sum / samples.length) * 6);
	}

	elapsedMs(): number {
		if (!this.startedAt) return 0;
		return (this.stoppedAt ?? this.host.now()) - this.startedAt;
	}

	stop(): Promise<VoiceAudio> {
		if (this.stopping) return this.stopping;
		this.stopping = new Promise<VoiceAudio>((resolve) => {
			const recorder = this.recorder;
			const finish = (): void => {
				if (this.stoppedAt === null) this.stoppedAt = this.host.now();
				const mimeType = recorder?.mimeType || this.chunks[0]?.type || '';
				const blob = new Blob(this.chunks, mimeType ? { type: mimeType } : {});
				this.release();
				resolve({
					blob,
					mimeType,
					extension: extensionForMime(mimeType),
					durationMs: Math.max(0, this.stoppedAt - this.startedAt),
					size: blob.size,
				});
			};
			this.stoppedAt = this.host.now();
			if (!recorder || recorder.state === 'inactive') {
				finish();
				return;
			}
			recorder.addEventListener('stop', finish, { once: true });
			recorder.stop();
		});
		return this.stopping;
	}

	abort(): void {
		this.aborted = true;
		this.ended = null;
		try {
			if (this.recorder && this.recorder.state !== 'inactive') this.recorder.stop();
		} catch {
			// Already stopped.
		}
		this.chunks = [];
		this.release();
	}

	/** The tracks and the meter's context go on every path. */
	private release(): void {
		this.pcm = null;
		for (const node of this.tapNodes) {
			try {
				node.disconnect();
			} catch {
				// Already disconnected.
			}
			if ('port' in node) (node as AudioWorkletNode).port.onmessage = null;
		}
		this.tapNodes = [];
		this.source = null;
		for (const track of this.stream?.getTracks() ?? []) track.stop();
		this.stream = null;
		void this.context?.close().catch(() => undefined);
		this.context = null;
		this.analyser = null;
	}
}
