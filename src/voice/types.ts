/**
 * Voice input (issue #192): the shapes every part of it shares.
 *
 * Three ways to turn speech into a prompt fit one backend interface
 * ({@link VoiceBackend}): an OpenAI-compatible transcription endpoint, in the
 * cloud or local, which wants a finished audio file and gives text back for
 * the prompt box; and, later, Claude Code's own `/voice`
 * (`findings/claude-voice-pipe.md`), which wants live 16 kHz PCM while the
 * user speaks, is driven by start and stop, and delivers its text to the
 * agent's own prompt instead of ours. A backend says which audio it wants and
 * where its result goes; the controller (`./controller.ts`) and the one UI
 * (`./voiceInput.ts`) never branch on which backend it is.
 *
 * Shared by both halves (ADR-0012): nothing here needs Node.
 */

/** The backends a profile may name. */
export type VoiceBackendId = 'openai' | 'elevenlabs' | 'realtime' | 'claude-voice';

/** The realtime protocols the `realtime` backend speaks (issue #201). */
export type RealtimeProtocol = 'openai' | 'opper' | 'elevenlabs';

/**
 * How the audio reaches the backend: straight from this device, or through
 * the relay (for a model that is not exposed). Only `direct` is built.
 */
export type VoiceRoute = 'direct' | 'relay';

/**
 * One way to transcribe, as voice input runs it: an `stt` profile resolved
 * against its provider (`./providers.ts`, ADR-0018), and the shape 0.10.0
 * stored.
 */
export interface VoiceProfile {
	/** Stable id, lowercase letters, digits and dashes. */
	id: string;
	/** What the settings and the picker call it. */
	label: string;
	backend: VoiceBackendId;
	route: VoiceRoute;
	/** The OpenAI-compatible base URL, `…/v1`; the request goes to `…/audio/transcriptions`. */
	baseUrl: string;
	/** The `model` form field; a server that ignores it still needs one. */
	model: string;
	/** ISO 639-1, or empty to let the server detect it. */
	language: string;
	/** The `prompt` form field, sent only when set. */
	prompt: string;
	/**
	 * Whether to warm the endpoint up: a post when recording starts and every
	 * 5 s while it runs. Off by default, since most endpoints have no such route.
	 */
	warmup: boolean;
	/** Where the warmup goes when not the default, the base URL's origin and `/warmup`; empty for the default. */
	warmupUrl: string;
	/** More form fields (`hotwords`, `beam_size`), each sent only when its value is set. */
	extraFields: Record<string, string>;
	/** The id of the key in Obsidian's secret storage; empty for none. */
	secretId: string;
	/**
	 * Other profiles to try, by id and in order, when this one is chosen and
	 * is not ready or fails (issue #200). Each is used with its own
	 * connection and this profile's language and prompt; their own fallbacks
	 * are not followed.
	 */
	fallbacks: string[];
	/** Used only as a fallback: left out of the mic's profile menu. */
	hidden: boolean;
	/**
	 * Live transcription for an OpenAI-compatible endpoint (issue #201):
	 * the take is cut at pauses and each piece sent while recording runs, so
	 * the text streams into the box. Off by default; missing before 0.10.0-beta.3.
	 */
	live: boolean;
	/** The `realtime` backend's protocol; missing before 0.10.0-beta.3, read as `openai`. */
	realtimeProtocol: RealtimeProtocol;
}

/** A finished recording, kept until its text has landed. */
export interface VoiceAudio {
	blob: Blob;
	/** The type the recorder actually wrote, not the one asked for. */
	mimeType: string;
	/** The file extension that type has, for the upload's file name. */
	extension: string;
	durationMs: number;
	size: number;
}

/** What audio a backend wants: a finished file, or live PCM while recording. */
export type VoiceAudioNeed = 'file' | 'pcm-stream';

/** Where a backend's result goes: text back to the box, or to the agent itself. */
export type VoiceDelivery = 'composer' | 'agent';

/** What a finished take came to. */
export type VoiceResult =
	| {
			kind: 'text';
			text: string;
			/** The name of the fallback profile that answered, when it was not the chosen one. */
			via?: string;
			/**
			 * The text as the backend gave it, when a final text stage replaced
			 * it: a note lands this first, so one undo gives it back (#204).
			 */
			raw?: string;
	  }
	| { kind: 'delivered' };

/** What a backend reports while a take runs, besides its result. */
export type Readiness = 'warming' | 'waiting' | 'ready';

export interface TakeReport {
	/**
	 * The endpoint is starting (`warming`) or has answered that it is up
	 * (`ready`). `waiting`: what is said now is lost, so the user waits
	 * (Claude voice on Windows, until Claude records).
	 */
	readiness(state: Readiness): void;
	/**
	 * The whole take's text so far, for a backend that has it: pause-split
	 * pieces, a realtime session's words, Claude voice's partials. Each call
	 * replaces the last; the box shows it as its pending span.
	 */
	partial(text: string): void;
	/**
	 * Nothing is listening, and will not be in this take: it ends now, rather
	 * than once the user has spoken. Not heard from a member of a chain, whose
	 * fallbacks take the recording.
	 */
	failed?(message: string): void;
}

/**
 * A take's profile and its key as they are stored now, read again for a
 * Retry, so a key or URL the user corrected after a failure is used. Null
 * when the profile is gone, names another backend now, or cannot be used.
 */
export type ProfileReader = () => { profile: VoiceProfile; secret: string | null } | null;

/** What a backend is handed when a take starts. */
export interface TakeContext {
	/** Unique per take; a result for an older one is dropped. */
	takeId: number;
	profile: VoiceProfile;
	/** The key from secret storage, or null when the profile names none or it is not set here. */
	secret: string | null;
	report: TakeReport;
	/** Reads {@link profile} and {@link secret} again, for {@link BackendTake.refresh}. */
	reread?: ProfileReader;
}

/** How hard a finish tries: wait out a starting endpoint, or one attempt. */
export type FinishMode = 'wait' | 'once';

/** One take as a backend runs it. */
export interface BackendTake {
	/**
	 * Live audio while recording, for a backend with `livePcm`: mono float
	 * samples at the rate the device captures at, which the backend resamples
	 * to what it needs (`./pcm.ts`).
	 */
	pcm?(samples: Float32Array, sampleRate: number): void;
	/**
	 * One piece of the take, cut at a pause while recording runs
	 * (pause-split, issue #201): its text. `context` is the end of the text
	 * so far, for an endpoint that takes a `prompt`. A chain sends it to the
	 * first member ready now, so a warm fallback takes the early pieces and
	 * the preferred member the later ones.
	 */
	piece?(audio: VoiceAudio, context: string, mode?: FinishMode): Promise<string>;
	/**
	 * Recording ended: turn it into a result. Every take gets the file
	 * recording, which always runs, and may be called again with it after a
	 * failure (Retry); a live backend may ignore it, or fall back to it when
	 * its live path failed. Rejects with a {@link VoiceError}.
	 *
	 * `wait` (the default) waits out a starting endpoint under the retry
	 * rule; `once` makes one attempt, for a fallback chain that would rather
	 * move on, and marks a connection error, 5xx or timeout `transient`.
	 */
	finish(audio: VoiceAudio | null, mode?: FinishMode): Promise<VoiceResult>;
	/**
	 * Recording stopped and the take waits on the user (held, the app went
	 * to the background): stop what runs only while recording, such as the
	 * warmup, and keep what a finish needs.
	 */
	suspend?(): void;
	/**
	 * Before a Retry: read the profile and its key again
	 * ({@link TakeContext.reread}), so the retry uses what the user
	 * corrected after the failure; the audio stays the take's.
	 */
	refresh?(): void;
	/** The take was cancelled or discarded; stop whatever runs for it. */
	cancel(): void;
}

export interface VoiceBackend {
	id: VoiceBackendId;
	/** Sentence case, for the settings. */
	label: string;
	audio: VoiceAudioNeed;
	delivers: VoiceDelivery;
	/** Whether a take wants live PCM from the capture tap ({@link BackendTake.pcm}). */
	livePcm?: boolean;
	/** Why this profile cannot be used on this backend now; null when it can. */
	unavailable(profile: VoiceProfile): string | null;
	start(context: TakeContext): BackendTake;
}

/**
 * Where a take's text is going (#204): the prompt box, written for an
 * agent, or a note, written as prose, with the note's title and the text
 * just before the landing place.
 */
export type StageDestination = { kind: 'prompt' } | { kind: 'note'; title: string; before: string };

/** What a final text stage is given: the whole take, as text and as audio. */
export interface FinalStageInput {
	/** Where the text lands, so the stage can write for it. */
	destination: StageDestination;
	/** The take's text as the backend gave it: the live text, or the batch result. */
	text: string;
	/**
	 * The whole take's file recording, which always runs beside the live
	 * capture; null only for a backend that delivers elsewhere.
	 */
	audio: VoiceAudio | null;
	/** The chosen profile, with its language and prompt. */
	profile: VoiceProfile;
	/** Its key from secret storage, or null. */
	secret: string | null;
	/** Aborts when the take is cancelled or the stage runs out of time. */
	signal: AbortSignal;
}

/**
 * A stage run once over the whole take when it stops, before its text lands
 * (the seam for cleanup, issue #202). Either shape fits: Gjetr's own stage
 * sends `text` to a chat endpoint; or the endpoint does it, and the stage
 * sends `audio` once more to a transcription endpoint with extra form
 * fields (such as `cleanup=true`). Its answer replaces the pending span's
 * text before it is final; the raw text shows meanwhile, and stays, with a
 * note in the bar, when the stage fails, times out or answers nothing.
 */
export interface FinalTextStage {
	/** What the bar says while it runs, such as "Cleaning up…". */
	label: string;
	run(input: FinalStageInput): Promise<string>;
}

/**
 * A failed take. `retryable` says whether Retry can do anything: the audio
 * is still here (true for every failure of a `file` backend, since the audio
 * is kept until its text has landed). `transient` says the endpoint was
 * unreachable, failed on its side or did not answer in time, where a
 * fallback chain moves on to its next profile.
 */
export class VoiceError extends Error {
	constructor(
		message: string,
		readonly retryable: boolean,
		readonly transient = false,
	) {
		super(message);
		this.name = 'VoiceError';
	}
}
