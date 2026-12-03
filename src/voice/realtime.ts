/**
 * The realtime backend (issue #201): the take's audio streams over a
 * WebSocket while the user speaks and the words come back as they are
 * recognised.
 *
 * Three protocols, one take:
 *
 * - **`opper`**: Opper's realtime API (`wss://…/v3/realtime`), a
 *   transcription-only session (`session.start` with `modalities: ["text"]`
 *   on a transcription model such as `mistral/voxtral-mini-transcribe-realtime-3-0`),
 *   words as `text.delta` or `transcript.partial`, each segment final on
 *   `transcript.committed`. Tested live, 2026-12-02.
 * - **`openai`**: the OpenAI Realtime transcription protocol
 *   (`session.update` with `type: "transcription"`, `input_audio_buffer.*`,
 *   `conversation.item.input_audio_transcription.delta|completed`), for
 *   OpenAI or a gateway that speaks it. Built from the documentation; not
 *   tested live (no key on the machine it was built on).
 * - **`elevenlabs`**: ElevenLabs' Scribe realtime
 *   (`wss://…/v1/speech-to-text/realtime`), set up in the URL, no first
 *   frame. Tested live, 2026-12-03.
 *
 * **Keys:** Obsidian's WebSocket cannot send headers, so the take mints a
 * short-lived, single-use key itself with the profile's key over
 * `requestUrl` (Opper `POST …/realtime-sessions`, OpenAI
 * `POST …/realtime/client_secrets`) and presents it as a WebSocket
 * subprotocol; ElevenLabs' single-use token goes in the URL. The long-lived key never goes on the socket.
 *
 * **Audio:** the capture tap's samples, resampled to the rate the session
 * asks for (16 kHz on Opper's Voxtral, 24 kHz on OpenAI), base64 PCM16 in
 * JSON frames, buffered until the session has started. The level check that
 * cuts pause-split pieces (`./segmenter.ts`) commits the audio at each
 * pause, so a segment's final text comes without waiting on the server's
 * own turn detection, and the stop commits the rest.
 *
 * **When the socket fails**, or a commit is still unanswered when the stop
 * has waited its time, the take is not lost: the file recording runs
 * beside it. A chain (`./chain.ts`) asks this backend once at stop, gets a
 * transient failure, and sends the file to its next ready member, a batch
 * fallback. Alone, or when the chain comes back to it, the take opens a new
 * session and sends the audio it kept, at once; when that fails too, the
 * take fails, retryable, and the controller keeps the recording. Text that
 * came for part of the take never lands as the whole of it.
 *
 * **No live audio at all** (the device's capture tap did not load): the
 * session has nothing of the take, so the stop fails at once, transient,
 * and a chain sends the file to its batch fallback.
 *
 * **Speech before the session has started** is kept as captured, with the
 * pauses cut in it, and sent once the session says its rate, each pause
 * committed in its place; a stop that came first commits the rest then.
 *
 * Shared by both halves (ADR-0012): the host's `WebSocket`, timers from
 * `../hostTimers`, no Node.
 */

import { clearTimer, setTimer, type HostTimer } from '../hostTimers';
import { PCM_RATE, Resampler, floatToInt16, int16Base64 } from './pcm';
import { elevenLabsHeaders } from './elevenlabs';
import { authHeaders, obsidianHttp, statusMessage, type VoiceHttp } from './openai';
import { PauseSegmenter, worthSending } from './segmenter';
import { VoiceError, type BackendTake, type FinishMode, type TakeContext, type VoiceAudio, type VoiceBackend, type VoiceProfile, type VoiceResult } from './types';

/** The part of a WebSocket the take uses, so a test can stand in for it. */
export interface RealtimeSocket {
	send(data: string): void;
	close(): void;
	onopen: ((event: unknown) => void) | null;
	onmessage: ((event: { data: unknown }) => void) | null;
	onclose: ((event: unknown) => void) | null;
	onerror: ((event: unknown) => void) | null;
}

export type SocketFactory = (url: string, protocols: string[]) => RealtimeSocket;

/** The host's own WebSocket, looked up when a take connects. */
export const hostSocket: SocketFactory = (url, protocols) => {
	const Socket =
		typeof window === 'undefined'
			? undefined
			: (window as unknown as { WebSocket?: new (url: string, protocols: string[]) => RealtimeSocket }).WebSocket;
	if (!Socket) throw new Error('this device has no WebSocket');
	return new Socket(url, protocols);
};

/** What a protocol's server frame means to the take. */
export type RealtimeEvent =
	| { kind: 'started'; rate: number | null }
	/** Text to add to segment `id`, or (`replace`) its whole text so far. */
	| { kind: 'text'; id: string; text: string; replace: boolean }
	/** Segment `id` is final, with its text when the frame has it. */
	| { kind: 'final'; id: string; text: string | null }
	/** The server took a commit as segment `id` (fixes the order of OpenAI's segments). */
	| { kind: 'committed'; id: string }
	/** A commit that had no audio in it: nothing will come for it. */
	| { kind: 'empty' }
	| { kind: 'error'; message: string }
	| { kind: 'ignore' };

/** How a session is opened: where, and with which subprotocols. */
export interface RealtimeConnection {
	url: string;
	protocols: string[];
}

/** One protocol. */
export interface RealtimeDialect {
	/** The rate audio is sent at until the session says otherwise. */
	defaultRate: number;
	/** Mints a short-lived key with the profile's own and says where to connect. */
	connect(profile: VoiceProfile, secret: string | null, http: VoiceHttp): Promise<RealtimeConnection>;
	/** The first frame after the socket opens; null for a protocol set up in the URL. */
	start(profile: VoiceProfile, rate: number): unknown;
	append(base64: string): unknown;
	commit(): unknown;
	/** A server frame, already parsed; `segment` names the segment Opper's frames are about. */
	read(frame: Record<string, unknown>, segment: string): RealtimeEvent;
}

/** `https://host/v3` as `wss://host/v3`. */
export function socketBase(baseUrl: string): string {
	return baseUrl.trim().replace(/\/+$/, '').replace(/^http/i, 'ws');
}

function trimmedBase(baseUrl: string): string {
	return baseUrl.trim().replace(/\/+$/, '');
}

/**
 * Opper's own API base from a provider's: Opper's OpenAI-compatible base is
 * `…/v3/compat` and its realtime routes are under `…/v3`, so a provider
 * entered once with the compatible base serves both (ADR-0018). That
 * knowledge is this adapter's, not the provider's.
 */
export function opperApiBase(baseUrl: string): string {
	return trimmedBase(baseUrl).replace(/\/compat$/i, '');
}

function jsonBody(value: unknown): ArrayBuffer {
	const bytes = new TextEncoder().encode(JSON.stringify(value));
	return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

function str(value: unknown): string {
	return typeof value === 'string' ? value : '';
}

/** A mint request's answer as JSON, or the reason it failed: transient when no server answered or it failed on its side. */
async function mint(http: VoiceHttp, url: string, headers: Record<string, string>, body: unknown): Promise<Record<string, unknown>> {
	let response;
	try {
		response = await http({
			url,
			method: 'POST',
			headers,
			body: jsonBody(body),
			contentType: 'application/json',
		});
	} catch {
		throw new VoiceError('The realtime endpoint could not be reached.', true, true);
	}
	if (response.status < 200 || response.status >= 300) {
		throw new VoiceError(statusMessage(response.status, response.text), true, response.status >= 500 || response.status === 429);
	}
	try {
		const parsed: unknown = JSON.parse(response.text);
		if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>;
	} catch {
		// Fall through.
	}
	throw new VoiceError('The realtime endpoint answered with something that is not a session key.', true);
}

function errorMessage(frame: Record<string, unknown>): string {
	const error = frame.error;
	if (typeof error === 'string') return error;
	if (error && typeof error === 'object') {
		const message = str((error as Record<string, unknown>).message);
		const code = str((error as Record<string, unknown>).code);
		if (message) return message;
		if (code) return code;
	}
	return str(frame.message) || 'The realtime session failed.';
}

function errorCode(frame: Record<string, unknown>): string {
	const error = frame.error;
	return error && typeof error === 'object' ? str((error as Record<string, unknown>).code) : '';
}

/** Opper's realtime API: a ticket from `/realtime-sessions`, presented as `opper-ticket.<ticket>`. */
export const OPPER_DIALECT: RealtimeDialect = {
	defaultRate: PCM_RATE,
	async connect(profile, secret, http) {
		if (!secret) throw new VoiceError('Opper’s realtime API needs an API key. Set one in the voice profile.', false);
		const base = opperApiBase(profile.baseUrl);
		const answer = await mint(http, `${base}/realtime-sessions`, authHeaders(secret), {
			config: { model: profile.model.trim() },
			ttl_seconds: 60,
		});
		const ticket = str(answer.client_secret);
		if (!ticket) throw new VoiceError('The realtime endpoint gave no session key.', true);
		return { url: `${socketBase(base)}/realtime`, protocols: [`opper-ticket.${ticket}`] };
	},
	start(profile) {
		const config: Record<string, unknown> = { model: profile.model.trim(), modalities: ['text'] };
		if (profile.language.trim()) config.transcription_language_codes = [profile.language.trim()];
		if (profile.prompt.trim()) config.transcription_custom_vocabulary = [profile.prompt.trim()];
		return { type: 'session.start', config };
	},
	append: (audio) => ({ type: 'audio.append', audio }),
	commit: () => ({ type: 'audio.commit' }),
	read(frame, segment) {
		switch (frame.type) {
			case 'session.started': {
				const rate = frame.input_sample_rate ?? frame.sample_rate;
				return { kind: 'started', rate: typeof rate === 'number' ? rate : null };
			}
			case 'text.delta':
				return { kind: 'text', id: segment, text: str(frame.delta), replace: false };
			case 'transcript.partial':
				return { kind: 'text', id: segment, text: str(frame.transcript), replace: true };
			case 'transcript.committed':
				return { kind: 'final', id: segment, text: typeof frame.transcript === 'string' ? frame.transcript : null };
			case 'session.terminating':
			case 'error':
				return { kind: 'error', message: errorMessage(frame) };
			default:
				return { kind: 'ignore' };
		}
	},
};

/** The session OpenAI's transcription protocol is configured with. */
function openAiSession(profile: VoiceProfile, rate: number): Record<string, unknown> {
	const transcription: Record<string, unknown> = { model: profile.model.trim() || 'gpt-4o-mini-transcribe' };
	if (profile.language.trim()) transcription.language = profile.language.trim();
	if (profile.prompt.trim()) transcription.prompt = profile.prompt.trim();
	return {
		type: 'transcription',
		audio: { input: { format: { type: 'audio/pcm', rate }, transcription, turn_detection: null } },
	};
}

/** OpenAI's realtime transcription: a client secret from `/realtime/client_secrets`, presented as `openai-insecure-api-key.<secret>`. */
export const OPENAI_DIALECT: RealtimeDialect = {
	defaultRate: 24_000,
	async connect(profile, secret, http) {
		const url = `${socketBase(profile.baseUrl)}/realtime?intent=transcription`;
		// A gateway on the tailnet may take no key at all.
		if (!secret) return { url, protocols: ['realtime'] };
		const answer = await mint(http, `${trimmedBase(profile.baseUrl)}/realtime/client_secrets`, authHeaders(secret), {
			session: openAiSession(profile, 24_000),
		});
		const nested = answer.client_secret;
		const key = str(answer.value) || (nested && typeof nested === 'object' ? str((nested as Record<string, unknown>).value) : '');
		if (!key) throw new VoiceError('The realtime endpoint gave no session key.', true);
		return { url, protocols: ['realtime', `openai-insecure-api-key.${key}`] };
	},
	start: (profile, rate) => ({ type: 'session.update', session: openAiSession(profile, rate) }),
	append: (audio) => ({ type: 'input_audio_buffer.append', audio }),
	commit: () => ({ type: 'input_audio_buffer.commit' }),
	read(frame) {
		const id = str(frame.item_id);
		switch (frame.type) {
			case 'session.created':
			case 'session.updated':
			case 'transcription_session.created':
			case 'transcription_session.updated':
				return { kind: 'started', rate: null };
			case 'input_audio_buffer.committed':
				return { kind: 'committed', id };
			case 'conversation.item.input_audio_transcription.delta':
				return { kind: 'text', id, text: str(frame.delta), replace: false };
			case 'conversation.item.input_audio_transcription.completed':
				return { kind: 'final', id, text: typeof frame.transcript === 'string' ? frame.transcript : null };
			case 'conversation.item.input_audio_transcription.failed':
				return { kind: 'error', message: errorMessage(frame) };
			case 'error':
				return errorCode(frame) === 'input_audio_buffer_commit_empty' ? { kind: 'empty' } : { kind: 'error', message: errorMessage(frame) };
			default:
				return { kind: 'ignore' };
		}
	},
};

/**
 * Silence sent with each ElevenLabs commit: a commit with less than 0.3 s of
 * audio since the last one closes the whole session (measured 2026-12-03),
 * and a stop just after a pause leaves that little. With the silence, such a
 * commit comes back as an empty transcript.
 */
const COMMIT_SILENCE_SAMPLES = PCM_RATE * 0.35;

function elevenLabsChunk(audio: string, commit: boolean): unknown {
	return { message_type: 'input_audio_chunk', audio_base_64: audio, commit, sample_rate: PCM_RATE };
}

/** ElevenLabs' Scribe realtime: a token from `/single-use-token/realtime_scribe`, in the URL. */
export const ELEVENLABS_DIALECT: RealtimeDialect = {
	defaultRate: PCM_RATE,
	async connect(profile, secret, http) {
		if (!secret) throw new VoiceError('ElevenLabs needs an API key. Set one on the provider.', false);
		const base = trimmedBase(profile.baseUrl);
		const answer = await mint(http, `${base}/single-use-token/realtime_scribe`, elevenLabsHeaders(secret), {});
		const token = str(answer.token);
		if (!token) throw new VoiceError('The realtime endpoint gave no session key.', true);
		const query = new URLSearchParams({ model_id: profile.model.trim(), token, audio_format: `pcm_${PCM_RATE}`, commit_strategy: 'manual' });
		if (profile.language.trim()) query.set('language_code', profile.language.trim());
		for (const term of (profile.extraFields.keyterms ?? '').split(',')) {
			if (term.trim()) query.append('keyterms', term.trim());
		}
		return { url: `${socketBase(base)}/speech-to-text/realtime?${query.toString()}`, protocols: [] };
	},
	start: () => null,
	append: (audio) => elevenLabsChunk(audio, false),
	commit: () => elevenLabsChunk(int16Base64(new Int16Array(COMMIT_SILENCE_SAMPLES)), true),
	read(frame, segment) {
		switch (frame.message_type) {
			case 'session_started':
				return { kind: 'started', rate: null };
			case 'partial_transcript':
				return { kind: 'text', id: segment, text: str(frame.text), replace: true };
			case 'committed_transcript':
				return { kind: 'final', id: segment, text: str(frame.text) };
			default:
				// Every failure has its own type (`auth_error`, `quota_exceeded`, …) and says why in `error`.
				return typeof frame.error === 'string' ? { kind: 'error', message: frame.error } : { kind: 'ignore' };
		}
	},
};

export const REALTIME_DIALECTS = { opper: OPPER_DIALECT, openai: OPENAI_DIALECT, elevenlabs: ELEVENLABS_DIALECT } as const;

/** How long the stop waits for the last words after its commit, at most. */
export const SETTLE_MAX_MS = 10_000;
/** With every commit answered, or nothing heard for this long, the take is done. */
export const SETTLE_QUIET_MS = 1500;
/** How long a session may take to start before the take counts it as failed. */
export const CONNECT_TIMEOUT_MS = 10_000;
/** Audio is sent in frames of about this length. */
const FRAME_MS = 100;

export interface RealtimeBackendOptions {
	http?: VoiceHttp;
	socket?: SocketFactory;
	settleMaxMs?: number;
	settleQuietMs?: number;
	connectTimeoutMs?: number;
}

/** Said when a live session failed and the take has to fall back. */
export const LIVE_FAILED = 'The live connection failed.';
/** Said when the session did not finish the text of what was sent to it in time. */
export const LIVE_UNANSWERED = 'The realtime endpoint did not finish the text in time. The recording is kept; try again.';
/** Said when no live audio reached the take: the device's capture tap did not run. */
export const NO_LIVE_AUDIO = 'No live audio reached the realtime endpoint on this device. The recording is kept.';

/** The backend for realtime transcription over a WebSocket. */
export function realtimeBackend(options: RealtimeBackendOptions = {}): VoiceBackend {
	return {
		id: 'realtime',
		label: 'Realtime transcription (WebSocket)',
		audio: 'pcm-stream',
		delivers: 'composer',
		livePcm: true,
		unavailable(profile) {
			if (profile.route === 'relay') return 'The relay route is not built yet.';
			if (!/^https?:\/\//i.test(profile.baseUrl.trim())) return 'The profile has no base URL.';
			if (!profile.model.trim()) return 'The profile names no realtime model.';
			return null;
		},
		start: (context) => new RealtimeTake(context, options),
	};
}

interface TextSegment {
	id: string;
	text: string;
	final: boolean;
}

/** One live session: connecting, streaming, settling. A take may open a second to send what it kept. */
class Session {
	socket: RealtimeSocket | null = null;
	started = false;
	failed: VoiceError | null = null;
	closed = false;
	rate: number;
	/** Commits sent that no final or empty answer has met yet. */
	outstanding = 0;
	/** Whether audio went out since the last commit. */
	uncommitted = false;
	segments: TextSegment[] = [];
	/** Opper names no segments: the one its next frames are about. */
	private opperSegment = 0;
	lastHeard = 0;
	private queue: string[] = [];
	private connectTimer: HostTimer | null = null;
	private readonly waiters = new Set<() => void>();

	constructor(
		private readonly dialect: RealtimeDialect,
		private readonly profile: VoiceProfile,
		private readonly changed: () => void,
		private readonly startedNow: () => void,
	) {
		this.rate = dialect.defaultRate;
	}

	async open(secret: string | null, http: VoiceHttp, socket: SocketFactory, timeoutMs: number): Promise<void> {
		let connection: RealtimeConnection;
		try {
			connection = await this.dialect.connect(this.profile, secret, http);
		} catch (error) {
			this.fail(error instanceof VoiceError ? error : new VoiceError(LIVE_FAILED, true, true));
			return;
		}
		if (this.closed) return;
		let ws: RealtimeSocket;
		try {
			ws = socket(connection.url, connection.protocols);
		} catch (error) {
			this.fail(new VoiceError(`${LIVE_FAILED} ${error instanceof Error ? error.message : ''}`.trim(), true, true));
			return;
		}
		this.socket = ws;
		this.connectTimer = setTimer(() => {
			if (!this.started) this.fail(new VoiceError('The realtime session did not start in time.', true, true));
		}, timeoutMs);
		ws.onopen = () => {
			const first = this.dialect.start(this.profile, this.rate);
			if (first !== null) this.sendNow(first);
		};
		ws.onmessage = (event) => this.receive(event.data);
		ws.onerror = () => this.fail(new VoiceError(LIVE_FAILED, true, true));
		ws.onclose = () => {
			if (!this.closed) this.fail(new VoiceError(LIVE_FAILED, true, true));
		};
	}

	private sendNow(frame: unknown): void {
		try {
			this.socket?.send(JSON.stringify(frame));
		} catch {
			this.fail(new VoiceError(LIVE_FAILED, true, true));
		}
	}

	/** Sends once the session has started; queued until then. */
	send(frame: unknown): void {
		if (this.failed || this.closed) return;
		const data = JSON.stringify(frame);
		if (!this.started) {
			this.queue.push(data);
			return;
		}
		try {
			this.socket?.send(data);
		} catch {
			this.fail(new VoiceError(LIVE_FAILED, true, true));
		}
	}

	append(samples: Int16Array): void {
		if (samples.length === 0) return;
		this.send(this.dialect.append(int16Base64(samples)));
		this.uncommitted = true;
	}

	commit(): void {
		if (!this.uncommitted || this.failed || this.closed) return;
		this.uncommitted = false;
		this.outstanding += 1;
		this.send(this.dialect.commit());
	}

	private receive(data: unknown): void {
		if (this.closed) return;
		let frame: Record<string, unknown>;
		try {
			const parsed: unknown = JSON.parse(typeof data === 'string' ? data : '');
			if (!parsed || typeof parsed !== 'object') return;
			frame = parsed as Record<string, unknown>;
		} catch {
			return;
		}
		this.lastHeard = Date.now();
		const event = this.dialect.read(frame, String(this.opperSegment));
		switch (event.kind) {
			case 'started':
				if (this.started) break;
				if (event.rate) this.rate = event.rate;
				this.started = true;
				clearTimer(this.connectTimer);
				// What was queued came first; the take's own waiting audio follows.
				for (const queued of this.queue.splice(0)) this.socket?.send(queued);
				this.startedNow();
				break;
			case 'committed':
				this.segment(event.id);
				break;
			case 'text': {
				const segment = this.segment(event.id);
				segment.text = event.replace ? event.text : segment.text + event.text;
				this.changed();
				break;
			}
			case 'final': {
				const segment = this.segment(event.id);
				if (event.text !== null) segment.text = event.text;
				segment.final = true;
				if (event.id === String(this.opperSegment)) this.opperSegment += 1;
				this.outstanding = Math.max(0, this.outstanding - 1);
				this.changed();
				break;
			}
			case 'empty':
				this.outstanding = Math.max(0, this.outstanding - 1);
				break;
			case 'error':
				this.fail(new VoiceError(event.message, true, true));
				break;
			default:
				break;
		}
		this.wake();
	}

	private segment(id: string): TextSegment {
		let segment = this.segments.find((candidate) => candidate.id === id);
		if (!segment) {
			segment = { id, text: '', final: false };
			this.segments.push(segment);
		}
		return segment;
	}

	text(): string {
		return this.segments
			.map((segment) => segment.text.trim())
			.filter((text) => text !== '')
			.join(' ');
	}

	/** Whether every commit has its answer and no words are still open. */
	settled(): boolean {
		return this.outstanding === 0 && this.segments.every((segment) => segment.final || segment.text === '');
	}

	fail(error: VoiceError): void {
		if (this.failed || this.closed) return;
		this.failed = error;
		clearTimer(this.connectTimer);
		this.shut();
		this.changed();
		this.wake();
	}

	/** Resolves on the next frame, failure or close. */
	next(): Promise<void> {
		return new Promise<void>((resolve) => this.waiters.add(resolve));
	}

	private wake(): void {
		for (const waiter of [...this.waiters]) waiter();
		this.waiters.clear();
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		clearTimer(this.connectTimer);
		this.shut();
		this.wake();
	}

	private shut(): void {
		const socket = this.socket;
		this.socket = null;
		if (!socket) return;
		socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
		try {
			socket.close();
		} catch {
			// Already closed.
		}
	}
}

class RealtimeTake implements BackendTake {
	private readonly dialect: RealtimeDialect;
	private session: Session;
	private resampler: Resampler | null = null;
	/**
	 * Audio not yet sent, as captured, until the session's rate is known,
	 * with the pauses cut in it while it waited: each is committed in its
	 * place once the audio before it has gone.
	 */
	private early: ({ samples: Float32Array; rate: number } | 'commit')[] = [];
	/** Whether any live audio came: none means the device's capture tap did not run. */
	private heard = false;
	/** Everything sent, at the session's rate, for a second session if the first fails. */
	private kept: Int16Array[] = [];
	private keptRate = 0;
	private frame: Int16Array[] = [];
	private frameSamples = 0;
	private readonly pauses: PauseSegmenter;
	private pauseResampler: Resampler | null = null;
	private cancelled = false;
	private stopped = false;
	/** The profile and key a session opens with; read again before a Retry. */
	private profile: VoiceProfile;
	private secret: string | null;

	constructor(
		private readonly context: TakeContext,
		private readonly options: RealtimeBackendOptions,
	) {
		this.profile = context.profile;
		this.secret = context.secret;
		this.dialect = REALTIME_DIALECTS[context.profile.realtimeProtocol] ?? OPENAI_DIALECT;
		this.pauses = new PauseSegmenter((segment) => {
			if (worthSending(segment)) this.commit();
		});
		context.report.readiness('warming');
		this.session = this.openSession();
	}

	private openSession(): Session {
		const session = new Session(
			this.dialect,
			this.profile,
			() => {
				if (!this.cancelled && session === this.session) this.context.report.partial(session.text());
			},
			() => {
				if (session !== this.session || this.cancelled) return;
				this.context.report.readiness('ready');
				this.drainEarly();
			},
		);
		void session.open(
			this.secret,
			this.options.http ?? obsidianHttp,
			this.options.socket ?? hostSocket,
			this.options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS,
		);
		return session;
	}

	pcm(samples: Float32Array, sampleRate: number): void {
		if (this.cancelled || this.stopped) return;
		if (samples.length > 0) this.heard = true;
		if (!this.pauseResampler || this.pauseResampler.fromRate !== sampleRate) this.pauseResampler = new Resampler(sampleRate, PCM_RATE);
		if (!this.session.started) {
			this.early.push({ samples, rate: sampleRate });
		} else {
			this.sendAudio(samples, sampleRate);
		}
		this.pauses.push(this.pauseResampler.process(samples));
	}

	/** Commits what was sent since the last commit; before the session has started, once that audio has gone. */
	private commit(): void {
		if (!this.session.started) {
			this.early.push('commit');
			return;
		}
		this.flushFrame();
		this.session.commit();
	}

	private drainEarly(): void {
		for (const entry of this.early.splice(0)) {
			if (entry === 'commit') {
				this.flushFrame();
				this.session.commit();
			} else {
				this.sendAudio(entry.samples, entry.rate);
			}
		}
	}

	private sendAudio(samples: Float32Array, rate: number): void {
		const target = this.session.rate;
		if (!this.resampler || this.resampler.fromRate !== rate || this.resampler.toRate !== target) this.resampler = new Resampler(rate, target);
		const converted = floatToInt16(this.resampler.process(samples));
		if (this.keptRate !== target) {
			this.kept = [];
			this.keptRate = target;
		}
		this.kept.push(converted);
		this.frame.push(converted);
		this.frameSamples += converted.length;
		if (this.frameSamples >= (target * FRAME_MS) / 1000) this.flushFrame();
	}

	private flushFrame(): void {
		if (this.frameSamples === 0) return;
		const frame = new Int16Array(this.frameSamples);
		let at = 0;
		for (const chunk of this.frame) {
			frame.set(chunk, at);
			at += chunk.length;
		}
		this.frame = [];
		this.frameSamples = 0;
		this.session.append(frame);
	}

	/** Recording has ended: what is left goes, and no more live audio is taken. */
	private endLive(): void {
		if (this.stopped) return;
		this.stopped = true;
		this.flushFrame();
		// The rest goes as a last segment, committed only when it holds
		// speech: a commit of the silence after the last pause gets no
		// answer from Opper, and the stop would wait out the quiet spell.
		this.pauses.flush();
	}

	/** Held: the live input ends as at a stop, so its last words come while the take waits. */
	suspend(): void {
		this.endLive();
	}

	refresh(): void {
		const fresh = this.context.reread?.();
		if (!fresh) return;
		this.profile = fresh.profile;
		this.secret = fresh.secret;
	}

	async finish(_audio: VoiceAudio | null, mode: FinishMode = 'wait'): Promise<VoiceResult> {
		this.endLive();
		let session = this.session;
		// No live audio at all: the device's tap did not run, and the session
		// has nothing of the take. Only the file has it.
		if (!this.heard) {
			session.fail(new VoiceError(NO_LIVE_AUDIO, true, true));
			if (this.cancelled) throw new VoiceError('Cancelled.', false);
			throw new VoiceError(NO_LIVE_AUDIO, true, true);
		}
		if (!session.failed && !session.closed) {
			await this.settle(session);
			if (this.cancelled) throw new VoiceError('Cancelled.', false);
			if (!session.failed) {
				session.close();
				return { kind: 'text', text: session.text() };
			}
		}
		// The live session failed: a chain sends the file to its batch fallback.
		if (mode === 'once') throw new VoiceError(session.failed?.message ?? LIVE_FAILED, true, true);
		// Alone: a new session, with what was kept. A realtime model reads it
		// at about the pace it was spoken (measured on Voxtral, 2026-12-02), so
		// the wait grows with the audio.
		let keptMs = this.keptRate ? (this.kept.reduce((sum, chunk) => sum + chunk.length, 0) / this.keptRate) * 1000 : 0;
		for (const entry of this.early) if (entry !== 'commit') keptMs += (entry.samples.length / entry.rate) * 1000;
		session = this.replay();
		await this.settle(session, keptMs * 1.5);
		if (this.cancelled) throw new VoiceError('Cancelled.', false);
		session.close();
		if (session.failed) throw new VoiceError(session.failed.message, true, true);
		return { kind: 'text', text: session.text() };
	}

	/**
	 * A second session with every sample kept, sent at once and committed:
	 * what went to the first, and what never went because it never started,
	 * sent once this one has, at its rate.
	 */
	private replay(): Session {
		const kept = this.kept;
		const unsent = this.early.filter((entry) => entry !== 'commit');
		this.session.close();
		this.early = unsent.length > 0 ? [...unsent, 'commit'] : [];
		const session = this.openSession();
		this.session = session;
		const rate = this.keptRate;
		// Sent once the session has started, at the rate kept; frames of about a second.
		const frame = Math.max(1, rate || PCM_RATE);
		let pending: Int16Array[] = [];
		let size = 0;
		for (const chunk of kept) {
			pending.push(chunk);
			size += chunk.length;
			if (size >= frame) {
				session.append(joinFrames(pending, size));
				pending = [];
				size = 0;
			}
		}
		if (size > 0) session.append(joinFrames(pending, size));
		session.commit();
		return session;
	}

	/**
	 * Waits for every commit's answer, a quiet spell, a failure or the cap.
	 * A commit still unanswered then fails the session, transient, so the
	 * take falls back to the file and never lands part of its text as all
	 * of it.
	 */
	private async settle(session: Session, extraMs = 0): Promise<void> {
		const maxMs = (this.options.settleMaxMs ?? SETTLE_MAX_MS) + extraMs;
		const quietMs = this.options.settleQuietMs ?? SETTLE_QUIET_MS;
		const began = Date.now();
		let capped = false;
		const cap = setTimer(() => {
			capped = true;
		}, maxMs);
		try {
			while (!this.cancelled && !session.failed && !capped) {
				if (session.started && session.settled()) break;
				const since = Math.max(began, session.lastHeard);
				// Words still open with every commit answered: after a quiet
				// spell nothing more is coming. A commit still unanswered gets
				// longer, since a batch model says nothing until its text is
				// done, and fails the take if its answer has not come by then.
				const quiet = session.outstanding > 0 ? quietMs * 3 : quietMs;
				if (session.started && Date.now() - since >= quiet) break;
				await Promise.race([session.next(), sleep(Math.min(quietMs, 250))]);
			}
		} finally {
			clearTimer(cap);
		}
		if (this.cancelled || session.failed) return;
		if (!session.started) session.fail(new VoiceError('The realtime session did not start in time.', true, true));
		else if (session.outstanding > 0) session.fail(new VoiceError(LIVE_UNANSWERED, true, true));
	}

	cancel(): void {
		this.cancelled = true;
		this.session.close();
	}
}

function joinFrames(chunks: readonly Int16Array[], size: number): Int16Array {
	const out = new Int16Array(size);
	let at = 0;
	for (const chunk of chunks) {
		out.set(chunk, at);
		at += chunk.length;
	}
	return out;
}

function sleep(ms: number): Promise<void> {
	return new Promise<void>((resolve) => void setTimer(resolve, ms));
}
