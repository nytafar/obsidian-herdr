/**
 * One voice input's takes (issue #193): the recorder, the backend and the
 * one state shape the UI draws, whatever the backend is.
 *
 * The states: `idle`; `starting` (asking for the microphone); `recording`,
 * with the elapsed time, the level and, for an endpoint that is being warmed,
 * its readiness; `held` (stopped without being finished: the app went to the
 * background, while recording or while the microphone started, so the
 * capture is kept and offered on return, and the backend's warmup stops
 * meanwhile); `transcribing`;
 * `done`, which the UI shows as idle, with a message when nothing was heard;
 * and `failed`, with the message and whether Retry can do anything. Partial
 * text, from a backend that has it, rides along in every state.
 *
 * **Live takes** (issue #201): a backend with `livePcm` gets the capture
 * tap's samples while recording, and reports the take's text so far as
 * `partial`, which the box shows as its pending span. The file recording
 * runs beside it whatever the backend, and every finish gets it, so a live
 * take that failed can still be sent whole.
 *
 * **A final text stage** (the seam for LLM cleanup, issue #202) runs once
 * over the whole take's text after the backend's result and before it
 * lands; the raw text shows meanwhile, and stays, with a note, when the
 * stage fails.
 *
 * **The audio is kept until its text has landed**: a failed take keeps it
 * for Retry, and only a result handed to {@link VoiceController.onResult},
 * a Discard or a Cancel lets it go. **Each take has an id**, and whatever a
 * backend answers for a take that is no longer the current one is dropped,
 * since `requestUrl` cannot be aborted.
 *
 * Shared by both halves (ADR-0012): timers from `../hostTimers`.
 */

import { clearTimer, setTimer, type HostTimer } from '../hostTimers';
import { microphoneErrorMessage, type VoiceRecorder } from './recorder';
import {
	VoiceError,
	type BackendTake,
	type FinalTextStage,
	type ProfileReader,
	type Readiness,
	type StageDestination,
	type VoiceAudio,
	type VoiceBackend,
	type VoiceDelivery,
	type VoiceProfile,
	type VoiceResult,
} from './types';

export type VoicePhase = 'idle' | 'starting' | 'recording' | 'held' | 'transcribing' | 'done' | 'failed';

/** How a take ends: the text into the box, or into the box and sent. */
export type VoiceIntent = 'insert' | 'send';

export interface VoiceState {
	phase: VoicePhase;
	elapsedMs: number;
	/** 0 to 1, while recording. */
	level: number;
	/** Whether the endpoint is still starting; null when the backend does not say. */
	readiness: Readiness | null;
	/** Text so far, from a backend that streams it. */
	partial: string;
	/** What `held`, `failed` and an empty `done` say. */
	message: string;
	/** In `failed`: whether Retry can do anything. */
	retryable: boolean;
	/** In `transcribing`: what the final text stage is doing, or '' while the backend is. */
	stage: string;
	/** Where the current take's result goes; null while idle. */
	delivers: VoiceDelivery | null;
}

export const IDLE_STATE: VoiceState = {
	phase: 'idle',
	elapsedMs: 0,
	level: 0,
	readiness: null,
	partial: '',
	message: '',
	retryable: false,
	stage: '',
	delivers: null,
};

/** The profile a take runs on, with its backend and key. */
export interface VoiceSource {
	profile: VoiceProfile;
	backend: VoiceBackend;
	secret: string | null;
	/** The profile and key as stored now, read again on Retry; left out where they cannot change. */
	reread?: ProfileReader;
}

export interface VoiceControllerOptions {
	/** The active profile, read when a take starts; null when there is none. */
	source: () => VoiceSource | null;
	recorder: () => VoiceRecorder;
	/** The longest take; at it the take stops and is transcribed, never thrown away. */
	maxMs?: number;
	/** Shorter or smaller than this is nothing heard, and no request is made. */
	minMs?: number;
	minBytes?: number;
	/** How often the elapsed time and the level are drawn while recording. */
	tickMs?: number;
	/** The final text stage for a take's profile (issue #202); null or left out for none. */
	finalStage?: (source: VoiceSource) => FinalTextStage | null;
	/** How long the final text stage may take before the raw text is kept. */
	finalStageTimeoutMs?: number;
	/** Where the text goes, read when the final text stage runs; the prompt box when left out. */
	destination?: () => StageDestination;
}

export const MAX_TAKE_MS = 5 * 60_000;
export const MIN_TAKE_MS = 500;
export const MIN_TAKE_BYTES = 1000;
const TICK_MS = 100;

/** Said when a take had nothing in it. */
export const NOTHING_HEARD = 'Nothing was heard.';
/** Said when the app went to the background mid-take. */
export const HELD_MESSAGE = 'Recording stopped when Obsidian went to the background. Transcribe what was recorded?';

/** How long a final text stage may take. */
export const FINAL_STAGE_TIMEOUT_MS = 20_000;

/** Said when the final text stage failed and the raw text landed. */
export function stageFailed(reason: string): string {
	return `The text was not cleaned up (${reason}); it is as transcribed.`;
}

/** Said when a fallback profile answered instead of the chosen one (issue #200). */
export function answeredBy(name: string): string {
	return `Transcribed by ${name}.`;
}

let nextTakeId = 1;

export class VoiceController {
	private current: VoiceState = IDLE_STATE;
	private readonly listeners = new Set<(state: VoiceState) => void>();
	private readonly resultListeners = new Set<(result: VoiceResult, intent: VoiceIntent) => void>();
	private takeId = 0;
	private recorder: VoiceRecorder | null = null;
	private take: BackendTake | null = null;
	private source: VoiceSource | null = null;
	/** The recording, kept until its text has landed. */
	private audio: VoiceAudio | null = null;
	private intent: VoiceIntent = 'insert';
	private ticker: HostTimer | null = null;
	/** Live samples that came before the take was started, handed over when it is. */
	private early: { samples: Float32Array; rate: number }[] | null = null;
	/** Aborts a running final text stage. */
	private stageAbort: AbortController | null = null;
	/** The app went to the background while the microphone was starting: hold the take once it has. */
	private holdOnStart = false;

	constructor(private readonly options: VoiceControllerOptions) {}

	get state(): VoiceState {
		return this.current;
	}

	/** Whether a take is under way or waits on the user: the mic starts nothing new then. */
	get busy(): boolean {
		const { phase } = this.current;
		return phase !== 'idle' && phase !== 'done';
	}

	/** The profile the current take runs on; null without one. */
	get profileId(): string | null {
		return this.source?.profile.id ?? null;
	}

	/** Whether the recording is being kept for a Retry or a Transcribe. */
	get keepsAudio(): boolean {
		return this.audio !== null;
	}

	subscribe(listener: (state: VoiceState) => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	onResult(listener: (result: VoiceResult, intent: VoiceIntent) => void): () => void {
		this.resultListeners.add(listener);
		return () => {
			this.resultListeners.delete(listener);
		};
	}

	private set(patch: Partial<VoiceState>): void {
		this.current = { ...this.current, ...patch };
		for (const listener of [...this.listeners]) listener(this.current);
	}

	/** Starts a take. Nothing while one runs or a kept one waits on Retry or Discard. */
	async start(): Promise<void> {
		if (this.busy) return;
		const source = this.options.source();
		if (!source) return;
		const reason = source.backend.unavailable(source.profile);
		if (reason) {
			this.current = { ...IDLE_STATE };
			this.set({ phase: 'failed', message: reason, retryable: false });
			return;
		}
		const id = nextTakeId++;
		this.takeId = id;
		this.source = source;
		this.take = null;
		this.audio = null;
		this.intent = 'insert';
		this.holdOnStart = false;
		this.current = { ...IDLE_STATE };
		this.set({ phase: 'starting', delivers: source.backend.delivers });
		const recorder = this.options.recorder();
		this.recorder = recorder;
		const live = source.backend.livePcm === true;
		this.early = live ? [] : null;
		const pcm = (samples: Float32Array, rate: number): void => {
			if (this.takeId !== id) return;
			if (this.take) this.take.pcm?.(samples, rate);
			else this.early?.push({ samples, rate });
		};
		try {
			await recorder.start(live ? { pcm } : undefined);
		} catch (error) {
			// Whatever it opened before failing goes with it: nothing else can reach it now.
			recorder.abort();
			if (this.takeId !== id) return;
			this.recorder = null;
			this.set({ phase: 'failed', message: microphoneErrorMessage(error), retryable: false });
			return;
		}
		if (this.takeId !== id) {
			recorder.abort();
			return;
		}
		recorder.onEnded(() => {
			if (this.takeId === id && this.current.phase === 'recording') void this.stop(this.intent);
		});
		// The backend starts with the recording: a warmup, or a stream opened.
		this.take = source.backend.start({
			takeId: id,
			profile: source.profile,
			secret: source.secret,
			...(source.reread ? { reread: source.reread } : {}),
			report: {
				readiness: (state) => {
					if (this.takeId === id) this.set({ readiness: state });
				},
				partial: (text) => {
					if (this.takeId === id) this.set({ partial: text });
				},
				failed: (message) => {
					if (this.takeId === id) this.failEarly(message);
				},
			},
		});
		for (const { samples, rate } of this.early ?? []) this.take.pcm?.(samples, rate);
		this.early = null;
		// Gone to the background while the microphone started: never shown
		// as recording, the capture is stopped and kept at once.
		if (this.holdOnStart) {
			await this.keep();
			return;
		}
		this.set({ phase: 'recording' });
		this.tick();
	}

	/** The backend cannot listen. What was said so far is kept for a Retry, unless that is next to nothing. */
	private failEarly(message: string): void {
		const recorder = this.recorder;
		if (!recorder || this.current.phase !== 'recording') return;
		if (recorder.elapsedMs() >= 2 * (this.options.minMs ?? MIN_TAKE_MS)) {
			void this.stop('insert');
			return;
		}
		clearTimer(this.ticker);
		this.ticker = null;
		recorder.abort();
		this.recorder = null;
		this.take?.cancel();
		this.set({ phase: 'failed', message, retryable: false, level: 0 });
	}

	private tick(): void {
		clearTimer(this.ticker);
		this.ticker = null;
		const recorder = this.recorder;
		if (!recorder || this.current.phase !== 'recording') return;
		const elapsedMs = recorder.elapsedMs();
		this.set({ elapsedMs, level: recorder.level() });
		if (elapsedMs >= (this.options.maxMs ?? MAX_TAKE_MS)) {
			void this.stop(this.intent);
			return;
		}
		this.ticker = setTimer(() => this.tick(), this.options.tickMs ?? TICK_MS);
	}

	/**
	 * Ends the recording and transcribes it: `insert` puts the text in the
	 * box, `send` sends it too. From `held` the same, with the kept audio.
	 */
	async stop(intent: VoiceIntent = 'insert'): Promise<void> {
		this.intent = intent;
		if (this.current.phase === 'held') {
			await this.transcribe();
			return;
		}
		if (this.current.phase !== 'recording') return;
		const id = this.takeId;
		const audio = await this.endRecording();
		if (this.takeId !== id || !audio) return;
		await this.transcribe();
	}

	/** Stops the recorder and keeps what it captured, or ends the take when that is nothing. */
	private async endRecording(): Promise<VoiceAudio | null> {
		clearTimer(this.ticker);
		this.ticker = null;
		const recorder = this.recorder;
		this.recorder = null;
		if (!recorder) return null;
		const id = this.takeId;
		const audio = await recorder.stop();
		if (this.takeId !== id) return null;
		this.set({ elapsedMs: audio.durationMs, level: 0 });
		const short = audio.durationMs < (this.options.minMs ?? MIN_TAKE_MS) || audio.size < (this.options.minBytes ?? MIN_TAKE_BYTES);
		if (this.source?.backend.delivers === 'composer' && short) {
			this.take?.cancel();
			this.clearPartial();
			this.end({ phase: 'done', message: NOTHING_HEARD });
			return null;
		}
		this.audio = audio;
		return audio;
	}

	/**
	 * The app went to the background: a plugin cannot record there, so the
	 * recording stops and is kept, and the bar offers it on return. While
	 * the microphone is still starting, the same happens once it has.
	 */
	async hold(): Promise<void> {
		if (this.current.phase === 'starting') {
			this.holdOnStart = true;
			return;
		}
		if (this.current.phase !== 'recording') return;
		await this.keep();
	}

	/**
	 * Stops the recording and keeps it for the bar to offer; the backend
	 * stops what runs only while recording (its warmup), since the take may
	 * wait on the user for as long as they like.
	 */
	private async keep(): Promise<void> {
		const id = this.takeId;
		const audio = await this.endRecording();
		if (this.takeId !== id || !audio) return;
		this.take?.suspend?.();
		this.set({ phase: 'held', message: HELD_MESSAGE });
	}

	/**
	 * Sends the kept recording again after a failure, with the profile and
	 * key as stored now: the failure may have said to correct them.
	 */
	async retry(): Promise<void> {
		if (this.current.phase !== 'failed' || !this.current.retryable) return;
		this.refresh();
		await this.transcribe();
	}

	/** Reads the take's profile and key again, for the take and the final text stage. */
	private refresh(): void {
		const source = this.source;
		const fresh = source?.reread?.() ?? null;
		if (source && fresh) this.source = { ...source, profile: fresh.profile, secret: fresh.secret };
		this.take?.refresh?.();
	}

	private async transcribe(): Promise<void> {
		const id = this.takeId;
		const take = this.take;
		const source = this.source;
		if (!take || !source) return;
		this.set({ phase: 'transcribing', message: '', retryable: false, stage: '' });
		let result: VoiceResult;
		try {
			// Every take gets the file: a live one that failed falls back to it.
			result = await take.finish(this.audio);
		} catch (error) {
			if (this.takeId !== id) return;
			const retryable = error instanceof VoiceError ? error.retryable && this.audio !== null : this.audio !== null;
			const message = error instanceof Error ? error.message : String(error);
			this.set({ phase: 'failed', message, retryable });
			return;
		}
		// A late answer for a take given up on.
		if (this.takeId !== id) return;
		if (result.kind === 'text' && result.text.trim() === '') {
			this.clearPartial();
			this.end({ phase: 'done', message: NOTHING_HEARD });
			return;
		}
		let note = '';
		const stage = result.kind === 'text' ? (this.options.finalStage?.(source) ?? null) : null;
		if (stage && result.kind === 'text') {
			const staged = await this.runStage(stage, result.text, source);
			if (this.takeId !== id) return;
			if (staged.ok) result = { ...result, text: staged.text, raw: result.text };
			else note = stageFailed(staged.reason);
		}
		const intent = this.intent;
		// Landed: only now does the audio go. The take ends first, so a send
		// the result leads to finds no take running. A fallback that answered
		// is named in the bar for a moment.
		const via = result.kind === 'text' && result.via ? answeredBy(result.via) : '';
		this.end({ phase: 'done', message: [note, via].filter((part) => part !== '').join(' ') });
		for (const listener of [...this.resultListeners]) listener(result, intent);
	}

	/**
	 * The final text stage over the raw text: shown in the box as the
	 * pending span meanwhile, under the stage's label in the bar. Its text,
	 * or why it failed; an empty answer counts as a failure.
	 */
	private async runStage(
		stage: FinalTextStage,
		raw: string,
		source: VoiceSource,
	): Promise<{ ok: true; text: string } | { ok: false; reason: string }> {
		const abort = new AbortController();
		this.stageAbort = abort;
		this.set({ partial: raw, stage: stage.label });
		let timer: HostTimer | null = null;
		try {
			const timeout = new Promise<never>((_resolve, reject) => {
				timer = setTimer(() => {
					abort.abort();
					reject(new Error('it took too long'));
				}, this.options.finalStageTimeoutMs ?? FINAL_STAGE_TIMEOUT_MS);
			});
			const text = await Promise.race([stage.run({ destination: this.options.destination?.() ?? { kind: 'prompt' }, text: raw, audio: this.audio, profile: source.profile, secret: source.secret, signal: abort.signal }), timeout]);
			if (text.trim() === '') return { ok: false, reason: 'it gave no text' };
			return { ok: true, text };
		} catch (error) {
			return { ok: false, reason: error instanceof Error ? error.message : String(error) };
		} finally {
			clearTimer(timer);
			if (this.stageAbort === abort) this.stageAbort = null;
		}
	}

	/** Takes the live text away before a take ends with nothing to land, so the box drops its pending span. */
	private clearPartial(): void {
		if (this.current.partial !== '') this.set({ partial: '' });
	}

	/** Throws the take away, whatever it is doing: Cancel and Discard. */
	cancel(): void {
		if (this.current.phase === 'idle') return;
		this.recorder?.abort();
		this.recorder = null;
		this.take?.cancel();
		this.stageAbort?.abort();
		this.stageAbort = null;
		this.end({ phase: 'idle', message: '' });
	}

	/** Forgets the message an ended take left. */
	dismiss(): void {
		if (this.current.phase === 'done' && this.current.message) this.set({ ...IDLE_STATE });
	}

	private end(patch: Partial<VoiceState>): void {
		clearTimer(this.ticker);
		this.ticker = null;
		// A new id, so whatever is still on its way for this take is dropped.
		this.takeId = nextTakeId++;
		this.take = null;
		this.source = null;
		this.audio = null;
		this.early = null;
		this.holdOnStart = false;
		this.current = { ...IDLE_STATE };
		this.set(patch);
	}

	dispose(): void {
		this.cancel();
		this.listeners.clear();
		this.resultListeners.clear();
	}
}
