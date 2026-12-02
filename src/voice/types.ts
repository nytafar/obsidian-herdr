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
export type VoiceBackendId = 'openai' | 'claude-voice';

/**
 * How the audio reaches the backend: straight from this device, or through
 * the relay (for a model that is not exposed). Only `direct` is built.
 */
export type VoiceRoute = 'direct' | 'relay';

/** One way to transcribe, as the user set it up. */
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
	  }
	| { kind: 'delivered' };

/** What a backend reports while a take runs, besides its result. */
export interface TakeReport {
	/** The endpoint is starting (`warming`) or has answered that it is up (`ready`). */
	readiness(state: 'warming' | 'ready'): void;
	/** Text so far, for a backend that has it (Claude voice's live partials). */
	partial(text: string): void;
}

/** What a backend is handed when a take starts. */
export interface TakeContext {
	/** Unique per take; a result for an older one is dropped. */
	takeId: number;
	profile: VoiceProfile;
	/** The key from secret storage, or null when the profile names none or it is not set here. */
	secret: string | null;
	report: TakeReport;
}

/** How hard a finish tries: wait out a starting endpoint, or one attempt. */
export type FinishMode = 'wait' | 'once';

/** One take as a backend runs it. */
export interface BackendTake {
	/** Live audio, 16 kHz s16le mono, for a `pcm-stream` backend. */
	pcm?(chunk: Int16Array): void;
	/**
	 * Recording ended: turn it into a result. A `file` backend gets the
	 * recording, and may be called again with it after a failure (Retry); a
	 * `pcm-stream` backend gets null. Rejects with a {@link VoiceError}.
	 *
	 * `wait` (the default) waits out a starting endpoint under the retry
	 * rule; `once` makes one attempt, for a fallback chain that would rather
	 * move on, and marks a connection error, 5xx or timeout `transient`.
	 */
	finish(audio: VoiceAudio | null, mode?: FinishMode): Promise<VoiceResult>;
	/** The take was cancelled or discarded; stop whatever runs for it. */
	cancel(): void;
}

export interface VoiceBackend {
	id: VoiceBackendId;
	/** Sentence case, for the settings. */
	label: string;
	audio: VoiceAudioNeed;
	delivers: VoiceDelivery;
	/** Why this profile cannot be used on this backend now; null when it can. */
	unavailable(profile: VoiceProfile): string | null;
	start(context: TakeContext): BackendTake;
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
