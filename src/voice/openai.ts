/**
 * The OpenAI-compatible transcription backend (issue #193), for a cloud
 * endpoint and a local one alike: they differ by profile, not by code.
 *
 * - **The request** is `multipart/form-data` built by the platform's own
 *   `FormData`, serialised through `new Request(url, {body})` into bytes and
 *   a `content-type` with its boundary, and sent with Obsidian's
 *   `requestUrl`, which knows no CORS and needs no Node (the trick Scribe
 *   uses, `findings/prior-art-voice-input-client.md`).
 * - **`requestUrl` has no timeout and no abort**, so each attempt races a
 *   timer of its own; a result that arrives after its take was given up on is
 *   dropped by the controller, which knows the take ids.
 * - **Retries** only where the request never reached a server that could
 *   have done it: a 503 (Modal's proxy with no container up) and a connection
 *   error, 0.5 s doubling to 4 s, giving up after about 60 s. Any other 5xx
 *   once. A 401 or 403 is a key problem and is not retried.
 * - **Warmup** (nb-whisper-api's README is the spec): an optional URL posted
 *   to when recording starts and every 5 s while it runs, so a cold start
 *   hides behind the speaking.
 * - **One attempt** (`finish(audio, 'once')`) for a fallback chain
 *   (`./chain.ts`): no retry, and a connection error, 5xx or timeout marked
 *   transient so the chain moves on.
 * - **Pieces** (`piece`, pause-split, issue #201): a segment of the take
 *   sent while recording runs, with the end of the text so far after the
 *   profile's prompt ({@link promptWithContext}); the warmup keeps running.
 *
 * Shared by both halves (ADR-0012): timers from `../hostTimers`, no Node.
 */

import { requestUrl } from 'obsidian';
import { clearTimer, setTimer, type HostTimer } from '../hostTimers';
import { warmupUrlOf } from './profiles';
import {
	VoiceError,
	type BackendTake,
	type FinishMode,
	type TakeContext,
	type VoiceAudio,
	type VoiceBackend,
	type VoiceBackendId,
	type VoiceProfile,
	type VoiceResult,
} from './types';

/** One HTTP request as the backend makes it. */
export interface VoiceHttpRequest {
	url: string;
	method: 'POST' | 'GET';
	headers: Record<string, string>;
	body?: ArrayBuffer;
	contentType?: string;
	/** The answer is audio: a 2xx body is read as bytes only. */
	binary?: boolean;
}

/** What came back. A connection failure rejects instead. */
export interface VoiceHttpResponse {
	status: number;
	text: string;
	/** The body as bytes, for audio (`./speak.ts`); left out where it could not be read. */
	arrayBuffer?: ArrayBuffer;
}

export type VoiceHttp = (request: VoiceHttpRequest) => Promise<VoiceHttpResponse>;

/** Obsidian's `requestUrl`, never throwing on a status. */
export const obsidianHttp: VoiceHttp = async (request) => {
	const response = await requestUrl({
		url: request.url,
		method: request.method,
		headers: request.headers,
		...(request.body ? { body: request.body } : {}),
		...(request.contentType ? { contentType: request.contentType } : {}),
		throw: false,
	});
	const ok = response.status >= 200 && response.status < 300;
	if (request.binary && ok) {
		try {
			return { status: response.status, text: '', arrayBuffer: response.arrayBuffer };
		} catch {
			return { status: response.status, text: '' };
		}
	}
	let text = '';
	try {
		text = response.text;
	} catch {
		text = '';
	}
	return { status: response.status, text };
};

/** The model sent when a profile names none: every server takes some name, most ignore it. */
export const DEFAULT_MODEL = 'whisper-1';

/** Form fields the backend sets itself, which extra fields may not replace. */
const RESERVED_FIELDS: ReadonlySet<string> = new Set(['file', 'model', 'language', 'prompt', 'response_format']);

/** Where a profile's transcriptions go: its base URL and `/audio/transcriptions`. */
export function transcriptionUrl(baseUrl: string): string {
	return `${baseUrl.trim().replace(/\/+$/, '')}/audio/transcriptions`;
}

/**
 * The form for one recording: the file under a name with its real
 * extension, the model, and `language`, `prompt` and each extra field only
 * when it has a value.
 */
export function transcriptionForm(
	audio: Pick<VoiceAudio, 'blob' | 'extension'>,
	profile: VoiceProfile,
	prompt: string = profile.prompt,
): FormData {
	const form = new FormData();
	form.append('file', audio.blob, `recording.${audio.extension}`);
	form.append('model', profile.model.trim() || DEFAULT_MODEL);
	form.append('response_format', 'json');
	if (profile.language.trim()) form.append('language', profile.language.trim());
	if (prompt.trim()) form.append('prompt', prompt.trim());
	for (const [name, value] of Object.entries(profile.extraFields)) {
		const key = name.trim();
		if (!key || RESERVED_FIELDS.has(key) || value.trim() === '') continue;
		form.append(key, value.trim());
	}
	return form;
}

/** The fewest words the text so far must end in to be passed as context. */
export const CONTEXT_MIN_WORDS = 4;
/** The most of the text so far passed as context. */
export const CONTEXT_MAX_CHARS = 200;

/**
 * The end of the text so far, as a prompt for the next piece: at most
 * {@link CONTEXT_MAX_CHARS}, starting on a word, and nothing unless it is
 * at least {@link CONTEXT_MIN_WORDS} words. Whisper reads its prompt as the
 * text before the recording, and a single bare word there makes it drop
 * the recording's first word (measured on nb-whisper-api, 2026-12-02), so
 * a short tail is left out rather than risk it.
 */
export function contextTail(text: string, maxChars = CONTEXT_MAX_CHARS): string {
	const flat = text.replace(/\s+/g, ' ').trim();
	let tail = flat.length > maxChars ? flat.slice(flat.length - maxChars) : flat;
	// Cut into the middle of a word: start at the next whole one.
	if (tail.length < flat.length) {
		const space = tail.indexOf(' ');
		tail = space < 0 ? '' : tail.slice(space + 1);
	}
	const words = tail.split(' ').filter((word) => word !== '');
	return words.length >= CONTEXT_MIN_WORDS ? tail : '';
}

/** The profile's prompt, then the end of the text so far, as one prompt for a piece. */
export function promptWithContext(prompt: string, context: string): string {
	const tail = contextTail(context);
	return [prompt.trim(), tail].filter((part) => part !== '').join(' ');
}

/**
 * A form as bytes and the `content-type` that names its boundary, through
 * the platform's own `Request`, so nothing here writes multipart by hand.
 */
export async function encodeForm(form: FormData): Promise<{ body: ArrayBuffer; contentType: string }> {
	const request = new Request('https://localhost/', { method: 'POST', body: form });
	const contentType = request.headers.get('content-type') ?? '';
	return { body: await request.arrayBuffer(), contentType };
}

/** The authorization header for a key, or none. */
export function authHeaders(secret: string | null): Record<string, string> {
	return secret ? { Authorization: `Bearer ${secret}` } : {};
}

/**
 * The text of a transcription response: `{text}` JSON, or a plain-text body.
 * Line breaks become spaces: some servers (NB-Whisper on Berget) put one
 * after every segment, which is the model's timing, not the speaker's.
 */
export function transcriptText(body: string): string {
	let text = body;
	try {
		const parsed: unknown = JSON.parse(body);
		if (parsed && typeof parsed === 'object' && 'text' in parsed && typeof parsed.text === 'string') {
			text = parsed.text;
		}
	} catch {
		// Not JSON: a server asked for `text` answers with the words alone.
	}
	return text.replace(/[ \t]*\r?\n[\s]*/g, ' ').trim();
}

/** A server's own error message: OpenAI's `{error: {message}}`, a bare `{error}`, or a `{detail}` of either shape (ElevenLabs). */
export function serverMessage(body: string): string {
	try {
		const parsed = JSON.parse(body) as { error?: unknown; detail?: unknown };
		const error = parsed.error;
		if (typeof error === 'string') return error;
		if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string') return error.message;
		const detail = parsed.detail;
		if (typeof detail === 'string') return detail;
		if (detail && typeof detail === 'object' && 'message' in detail && typeof detail.message === 'string') return detail.message;
	} catch {
		// Fall through to the body itself.
	}
	return body.trim().slice(0, 200);
}

/** What one attempt came to, for the retry rule. */
export type AttemptOutcome =
	| { kind: 'ok'; text: string }
	| { kind: 'unreachable' } // 503 or a connection error: safe to send again
	| { kind: 'server'; status: number; message: string } // another 5xx: once more
	| { kind: 'timeout'; message: string } // no answer in time: not sent again
	| { kind: 'fatal'; message: string };

/** The message a status gives the user. */
export function statusMessage(status: number, body: string): string {
	if (status === 401 || status === 403) {
		// ElevenLabs answers 401 for a key out of credits or without a permission too.
		const reason = serverMessage(body);
		if (/quota|credit|permission/i.test(reason)) return `The endpoint answered ${status}: ${reason}`;
		return 'The endpoint refused the key. Check the API key in the voice profile.';
	}
	if (status === 404) return 'The endpoint has no transcription route there. Check the base URL; it usually ends in /v1.';
	if (status === 413) return 'The recording is too long for this endpoint.';
	const detail = serverMessage(body);
	// A server that read the multipart body as JSON: the base URL is not an
	// OpenAI-compatible one (Opper's own /v3 instead of /v3/compat, measured
	// 2026-12-02: "invalid character '-' in numeric literal").
	if (status === 400 && /invalid character|unexpected token|not valid json|expecting value/i.test(detail)) {
		return `The endpoint read the recording as JSON, so the base URL is not an OpenAI-compatible one (for Opper, use https://api.opper.ai/v3/compat). It answered: ${detail}`;
	}
	return detail ? `The endpoint answered ${status}: ${detail}` : `The endpoint answered ${status}.`;
}

/** An HTTP response as an attempt outcome. */
export function classifyResponse(response: VoiceHttpResponse): AttemptOutcome {
	if (response.status >= 200 && response.status < 300) return { kind: 'ok', text: transcriptText(response.text) };
	if (response.status === 503) return { kind: 'unreachable' };
	if (response.status >= 500) return { kind: 'server', status: response.status, message: statusMessage(response.status, response.text) };
	return { kind: 'fatal', message: statusMessage(response.status, response.text) };
}

/** The retry rule's numbers: nb-whisper-api's README. */
export interface RetryPolicy {
	firstDelayMs: number;
	maxDelayMs: number;
	giveUpMs: number;
	/** How many more times another 5xx is tried. */
	serverRetries: number;
}

export const RETRY_POLICY: RetryPolicy = { firstDelayMs: 500, maxDelayMs: 4000, giveUpMs: 60_000, serverRetries: 1 };

/** What the retry loop waits and reads the clock with; tests pass fakes. */
export interface RetryClock {
	now(): number;
	sleep(ms: number): Promise<void>;
}

/** Waits on the host's timers. */
export const HOST_CLOCK: RetryClock = {
	now: () => Date.now(),
	sleep: (ms) => new Promise<void>((resolve) => void setTimer(resolve, ms)),
};

/**
 * Runs `attempt` until it gives text, under the retry rule: an unreachable
 * endpoint is tried again after 0.5 s, 1 s, 2 s, 4 s, 4 s … for as long as
 * the next try would start within {@link RetryPolicy.giveUpMs}; another 5xx
 * once more; anything else fails at once. `stopped` ends the loop between
 * attempts (the take was cancelled).
 */
export async function withRetry(
	attempt: () => Promise<AttemptOutcome>,
	clock: RetryClock = HOST_CLOCK,
	policy: RetryPolicy = RETRY_POLICY,
	stopped: () => boolean = () => false,
): Promise<string> {
	const started = clock.now();
	let delay = policy.firstDelayMs;
	let serverRetries = policy.serverRetries;
	for (;;) {
		const outcome = await attempt();
		if (outcome.kind === 'ok') return outcome.text;
		if (outcome.kind === 'fatal') throw new VoiceError(outcome.message, true);
		if (outcome.kind === 'timeout') throw new VoiceError(outcome.message, true, true);
		if (outcome.kind === 'server') {
			if (serverRetries <= 0) throw new VoiceError(outcome.message, true, true);
			serverRetries -= 1;
		} else if (clock.now() + delay - started > policy.giveUpMs) {
			throw new VoiceError('The endpoint could not be reached for a minute. The recording is kept; try again.', true, true);
		}
		await clock.sleep(delay);
		if (stopped()) throw new VoiceError('Cancelled.', false);
		delay = Math.min(delay * 2, policy.maxDelayMs);
	}
}

/** Said when a single attempt found no server to take it. */
export const UNREACHABLE_MESSAGE = 'The endpoint could not be reached. The recording is kept; try again.';

/**
 * One attempt and no more, for a fallback chain: text, or a
 * {@link VoiceError} that is `transient` for a connection error, a 5xx or a
 * timeout, where the chain moves on.
 */
export async function attemptOnce(attempt: () => Promise<AttemptOutcome>): Promise<string> {
	const outcome = await attempt();
	switch (outcome.kind) {
		case 'ok':
			return outcome.text;
		case 'unreachable':
			throw new VoiceError(UNREACHABLE_MESSAGE, true, true);
		case 'server':
		case 'timeout':
			throw new VoiceError(outcome.message, true, true);
		default:
			throw new VoiceError(outcome.message, true);
	}
}

/** How long one attempt may take before it counts as failed. */
export const ATTEMPT_TIMEOUT_MS = 90_000;

/** `promise`, or a rejection with `message` after `ms`. */
export function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimer(() => reject(new VoiceError(message, true)), ms);
		promise.then(
			(value) => {
				clearTimer(timer);
				resolve(value);
			},
			(error: unknown) => {
				clearTimer(timer);
				reject(error instanceof Error ? error : new Error(String(error)));
			},
		);
	});
}

/** One transcription request, as an attempt outcome; a connection error is `unreachable`. */
export async function transcribeAttempt(
	http: VoiceHttp,
	url: string,
	encoded: { body: ArrayBuffer; contentType: string },
	secret: string | null,
	timeoutMs = ATTEMPT_TIMEOUT_MS,
	headers: (secret: string | null) => Record<string, string> = authHeaders,
): Promise<AttemptOutcome> {
	let response: VoiceHttpResponse;
	try {
		response = await withTimeout(
			http({ url, method: 'POST', headers: headers(secret), body: encoded.body, contentType: encoded.contentType }),
			timeoutMs,
			'The endpoint did not answer in time. The recording is kept; try again.',
		);
	} catch (error) {
		if (error instanceof VoiceError) return { kind: 'timeout', message: error.message };
		return { kind: 'unreachable' };
	}
	return classifyResponse(response);
}

/** How often the warmup URL is posted to while recording. */
export const WARMUP_EVERY_MS = 5000;

/**
 * Posts to a warmup URL now and every {@link WARMUP_EVERY_MS} until stopped,
 * never waiting on an answer before the next. A 2xx says the endpoint is up;
 * anything else, or nothing, that it is still starting.
 */
export class WarmupPinger {
	private timer: HostTimer | null = null;
	private running = false;

	constructor(
		private readonly http: VoiceHttp,
		private readonly url: string,
		private readonly secret: string | null,
		private readonly onReady: (ready: boolean) => void,
		private readonly everyMs = WARMUP_EVERY_MS,
	) {}

	start(): void {
		if (this.running || !this.url.trim()) return;
		this.running = true;
		this.ping();
	}

	stop(): void {
		this.running = false;
		clearTimer(this.timer);
		this.timer = null;
	}

	private ping(): void {
		if (!this.running) return;
		this.http({ url: this.url.trim(), method: 'POST', headers: authHeaders(this.secret) }).then(
			(response) => {
				if (this.running) this.onReady(response.status >= 200 && response.status < 300);
			},
			() => {
				if (this.running) this.onReady(false);
			},
		);
		this.timer = setTimer(() => this.ping(), this.everyMs);
	}
}

/** What sets one file-transcription API apart: where it is, its key header and its form. The answer is `{text}` for all. */
export interface FileEndpoint {
	id: VoiceBackendId;
	/** Sentence case, for the settings. */
	label: string;
	url(profile: VoiceProfile): string;
	headers(secret: string | null): Record<string, string>;
	form(audio: VoiceAudio, profile: VoiceProfile, prompt: string): FormData;
}

const OPENAI_ENDPOINT: FileEndpoint = {
	id: 'openai',
	label: 'OpenAI-compatible endpoint (cloud or local)',
	url: (profile) => transcriptionUrl(profile.baseUrl),
	headers: authHeaders,
	form: transcriptionForm,
};

export interface OpenAiBackendOptions {
	http?: VoiceHttp;
	clock?: RetryClock;
	policy?: RetryPolicy;
	timeoutMs?: number;
	warmupEveryMs?: number;
}

/** The backend for every OpenAI-compatible endpoint, cloud or local. */
export function openAiBackend(options: OpenAiBackendOptions = {}): VoiceBackend {
	return fileBackend(OPENAI_ENDPOINT, options);
}

/** A backend that sends finished recordings, and pieces of one, to an endpoint. */
export function fileBackend(endpoint: FileEndpoint, options: OpenAiBackendOptions = {}): VoiceBackend {
	const http = options.http ?? obsidianHttp;
	return {
		id: endpoint.id,
		label: endpoint.label,
		audio: 'file',
		delivers: 'composer',
		unavailable(profile) {
			if (profile.route === 'relay') return 'The relay route is not built yet.';
			if (!/^https?:\/\//i.test(profile.baseUrl.trim())) return 'The profile has no base URL.';
			return null;
		},
		start(context: TakeContext): BackendTake {
			const { report } = context;
			// Read again before a Retry, when the user may have corrected them.
			let { profile, secret } = context;
			let cancelled = false;
			const warmupUrl = warmupUrlOf(profile);
			const warmup = new WarmupPinger(
				http,
				warmupUrl,
				secret,
				(ready) => report.readiness(ready ? 'ready' : 'warming'),
				options.warmupEveryMs,
			);
			if (warmupUrl) report.readiness('warming');
			warmup.start();
			const transcribe = async (audio: VoiceAudio, mode: FinishMode, prompt: string): Promise<string> => {
				const encoded = await encodeForm(endpoint.form(audio, profile, prompt));
				const url = endpoint.url(profile);
				const attempt = (): Promise<AttemptOutcome> => transcribeAttempt(http, url, encoded, secret, options.timeoutMs, (key) => endpoint.headers(key));
				return mode === 'once'
					? await attemptOnce(attempt)
					: await withRetry(attempt, options.clock, options.policy, () => cancelled);
			};
			return {
				piece: (audio, context, mode = 'wait') => transcribe(audio, mode, promptWithContext(profile.prompt, context)),
				async finish(audio, mode = 'wait'): Promise<VoiceResult> {
					warmup.stop();
					if (!audio) throw new VoiceError('There is no recording to transcribe.', false);
					return { kind: 'text', text: await transcribe(audio, mode, profile.prompt) };
				},
				// Held: the take may wait on the user for long, so the endpoint is not kept awake.
				suspend: () => warmup.stop(),
				refresh() {
					const fresh = context.reread?.();
					if (!fresh) return;
					profile = fresh.profile;
					secret = fresh.secret;
				},
				cancel() {
					cancelled = true;
					warmup.stop();
				},
			};
		},
	};
}
