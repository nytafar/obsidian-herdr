/**
 * The `elevenlabs` dialect (ADR-0018): ElevenLabs' own API, for speech with
 * exact timing and for transcription with Scribe. Its realtime protocol is
 * with the others in `./realtime.ts`.
 *
 * - **Key:** the `xi-api-key` header, not a bearer token.
 * - **Speech:** `POST {base}/text-to-speech/{voice}/with-timestamps` gives
 *   the audio as base64 and a start time for every character of the text,
 *   which is what read aloud marks the exact word by.
 * - **Transcription:** `POST {base}/speech-to-text`, multipart, the same
 *   `{text}` answer as the `openai` dialect. It takes no prompt; words to
 *   expect go in `keyterms`.
 * - **Models:** `GET {base}/models` lists the speech models only, so the
 *   Scribe models are named here.
 *
 * Measured 2026-12-02/03 on a free account, which may not use voices from
 * ElevenLabs' voice library over the API (402).
 *
 * Shared by both halves (ADR-0012): `requestUrl` through `./openai.ts`, no Node.
 */

import { serverMessage, fileBackend, type FileEndpoint, type OpenAiBackendOptions, type VoiceHttp, type VoiceHttpResponse } from './openai';
import { trimBase } from './providers';
import type { SpeakRequest, SpokenAudio } from './speak';
import { VoiceError, type VoiceAudio, type VoiceBackend, type VoiceProfile } from './types';

/** The transcription model when a profile names none. */
export const DEFAULT_SCRIBE_MODEL = 'scribe_v2';
/** Scribe's models: whole recordings, then the realtime ones. */
export const SCRIBE_MODELS: readonly string[] = ['scribe_v2', 'scribe_v3', 'scribe_v2_realtime', 'scribe_v3_live'];

/** The slowest and fastest ElevenLabs speaks. */
const MIN_SPEED = 0.7;
const MAX_SPEED = 1.2;

/** The header for a key, or none. */
export function elevenLabsHeaders(secret: string | null): Record<string, string> {
	return secret ? { 'xi-api-key': secret } : {};
}

// Transcription.

/** Form fields the request sets itself, which extra fields may not replace. */
const RESERVED_FIELDS: ReadonlySet<string> = new Set(['file', 'model_id', 'language_code']);

/**
 * The form for one recording. Audio events such as "(laughter)" are left out
 * of the text unless an extra field asks for them; `keyterms` is a list,
 * written with commas.
 */
export function scribeForm(audio: Pick<VoiceAudio, 'blob' | 'extension'>, profile: VoiceProfile): FormData {
	const form = new FormData();
	form.append('file', audio.blob, `recording.${audio.extension}`);
	form.append('model_id', profile.model.trim() || DEFAULT_SCRIBE_MODEL);
	if (profile.language.trim()) form.append('language_code', profile.language.trim());
	const fields: Record<string, string> = { tag_audio_events: 'false', timestamps_granularity: 'none' };
	for (const [name, value] of Object.entries(profile.extraFields)) {
		const key = name.trim();
		if (key && !RESERVED_FIELDS.has(key) && value.trim() !== '') fields[key] = value.trim();
	}
	for (const [name, value] of Object.entries(fields)) {
		const values = name === 'keyterms' ? value.split(',').map((term) => term.trim()).filter((term) => term !== '') : [value];
		for (const item of values) form.append(name, item);
	}
	return form;
}

const SCRIBE_ENDPOINT: FileEndpoint = {
	id: 'elevenlabs',
	label: 'ElevenLabs Scribe',
	url: (profile) => `${trimBase(profile.baseUrl)}/speech-to-text`,
	headers: elevenLabsHeaders,
	form: (audio, profile) => scribeForm(audio, profile),
};

/** The backend for ElevenLabs' transcription of whole recordings and pieces. */
export function elevenLabsBackend(options: OpenAiBackendOptions = {}): VoiceBackend {
	return fileBackend(SCRIBE_ENDPOINT, options);
}

// Speech.

/** The JSON body of one speech request. */
export function elevenLabsSpeechBody(request: Pick<SpeakRequest, 'model' | 'input' | 'speed'>): Record<string, unknown> {
	const body: Record<string, unknown> = { model_id: request.model.trim(), text: request.input };
	if (request.speed !== null) body.voice_settings = { speed: Math.min(MAX_SPEED, Math.max(MIN_SPEED, request.speed)) };
	return body;
}

function base64Bytes(base64: string): ArrayBuffer {
	const binary = atob(base64);
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
	return bytes.buffer;
}

/**
 * When each character of the text starts, in seconds, one entry per UTF-16
 * unit; undefined when the answer has no usable alignment, and the place is
 * then estimated as for any other provider.
 */
export function characterTimes(alignment: unknown): number[] | undefined {
	if (!alignment || typeof alignment !== 'object') return undefined;
	const { characters, character_start_times_seconds: starts } = alignment as Record<string, unknown>;
	if (!Array.isArray(characters) || !Array.isArray(starts) || characters.length === 0 || characters.length !== starts.length) return undefined;
	const times: number[] = [];
	for (let index = 0; index < characters.length; index += 1) {
		const character: unknown = characters[index];
		const start: unknown = starts[index];
		if (typeof character !== 'string' || typeof start !== 'number') return undefined;
		for (let unit = 0; unit < character.length; unit += 1) times.push(start);
	}
	return times.length > 0 ? times : undefined;
}

/** The message a failed speech request gives the user: ElevenLabs says what is wrong in `detail`. */
export function elevenLabsStatusMessage(status: number, body: string): string {
	if (status === 401 && /invalid_api_key|missing_api_key/.test(body)) return 'ElevenLabs refused the key. Check the API key on the provider.';
	const detail = serverMessage(body);
	return detail ? `ElevenLabs answered ${status}: ${detail}` : `ElevenLabs answered ${status}.`;
}

/** One text as audio, with the time of each character. Rejects with a {@link VoiceError}. */
export async function speakElevenLabs(http: VoiceHttp, request: SpeakRequest): Promise<SpokenAudio> {
	const voice = encodeURIComponent(request.voice.trim());
	const bytes = new TextEncoder().encode(JSON.stringify(elevenLabsSpeechBody(request)));
	let response: VoiceHttpResponse;
	try {
		response = await http({
			url: `${trimBase(request.baseUrl)}/text-to-speech/${voice}/with-timestamps?output_format=mp3_44100_128`,
			method: 'POST',
			headers: elevenLabsHeaders(request.secret),
			body: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
			contentType: 'application/json',
		});
	} catch {
		throw new VoiceError('ElevenLabs could not be reached.', true, true);
	}
	if (response.status < 200 || response.status >= 300) {
		throw new VoiceError(elevenLabsStatusMessage(response.status, response.text), true, response.status >= 500 || response.status === 429);
	}
	let data: ArrayBuffer | null = null;
	let times: number[] | undefined;
	try {
		const answer = JSON.parse(response.text) as { audio_base64?: unknown; alignment?: unknown };
		if (typeof answer.audio_base64 === 'string') data = base64Bytes(answer.audio_base64);
		times = characterTimes(answer.alignment);
	} catch {
		data = null;
	}
	if (!data || data.byteLength === 0) throw new VoiceError('ElevenLabs answered with no audio.', true);
	return { data, format: 'mp3', mimeType: 'audio/mpeg', ...(times ? { times } : {}) };
}

// Lists for the settings.

/** The speech models of a `GET {base}/models` answer. */
export function elevenLabsSpeechModels(body: string): string[] {
	try {
		const parsed: unknown = JSON.parse(body);
		if (!Array.isArray(parsed)) return [];
		return (parsed as { model_id?: unknown; can_do_text_to_speech?: unknown }[])
			.filter((model) => model.can_do_text_to_speech === true && typeof model.model_id === 'string')
			.map((model) => model.model_id as string);
	} catch {
		return [];
	}
}

/** A voice a provider offers: what the request sends, and what people call it. */
export interface ProviderVoice {
	id: string;
	name: string;
}

/** The voices of a `GET {base}/voices` answer. */
export function elevenLabsVoices(body: string): ProviderVoice[] {
	try {
		const { voices } = JSON.parse(body) as { voices?: unknown };
		if (!Array.isArray(voices)) return [];
		return (voices as { voice_id?: unknown; name?: unknown }[])
			.filter((voice) => typeof voice.voice_id === 'string')
			.map((voice) => ({ id: voice.voice_id as string, name: typeof voice.name === 'string' ? voice.name : (voice.voice_id as string) }));
	} catch {
		return [];
	}
}
