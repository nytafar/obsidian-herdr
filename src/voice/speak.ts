/**
 * The `speak` capability of the `openai` dialect (issue #205, ADR-0018):
 * `POST {base}/audio/speech` with a JSON body, the whole audio file back.
 * Read aloud (#206) builds on this; here it is one request per text.
 *
 * Some models take one format only: Opper's Gemini TTS answers 400
 * `format "mp3" is not supported by this model; it accepts: wav` (measured
 * 2026-12-02), so a 400 that names the format it accepts is tried once more
 * with that one.
 *
 * Shared by both halves (ADR-0012): `requestUrl` through `./openai.ts`, no Node.
 */

import { authHeaders, serverMessage, type VoiceHttp, type VoiceHttpResponse } from './openai';
import { trimBase } from './providers';
import { VoiceError } from './types';

/** What one request asks for. */
export interface SpeakRequest {
	baseUrl: string;
	secret: string | null;
	model: string;
	/** Sent only when set. */
	voice: string;
	input: string;
	/** Null for the server's default. */
	speed: number | null;
	/** Sent only when set. */
	instructions: string;
	/** The format asked for first; `mp3` when left out. */
	format?: string;
}

/** The audio that came back. */
export interface SpokenAudio {
	data: ArrayBuffer;
	/** The format it was asked for in, after a retry the one the server named. */
	format: string;
	mimeType: string;
	/** When each character of the text starts, in seconds, where the provider says (`./elevenlabs.ts`). */
	times?: readonly number[];
}

export const DEFAULT_SPEECH_FORMAT = 'mp3';

const MIME_TYPES: Record<string, string> = {
	mp3: 'audio/mpeg',
	wav: 'audio/wav',
	opus: 'audio/ogg',
	aac: 'audio/aac',
	flac: 'audio/flac',
	pcm: 'audio/L16',
};

/** Where a provider's speech goes: its base URL and `/audio/speech`. */
export function speechUrl(baseUrl: string): string {
	return `${trimBase(baseUrl)}/audio/speech`;
}

/** The JSON body of one request. */
export function speechBody(request: SpeakRequest, format: string): Record<string, unknown> {
	const body: Record<string, unknown> = { model: request.model.trim(), input: request.input, response_format: format };
	if (request.voice.trim()) body.voice = request.voice.trim();
	if (request.speed !== null) body.speed = request.speed;
	if (request.instructions.trim()) body.instructions = request.instructions.trim();
	return body;
}

/**
 * The format a 400 says the model takes instead, from a message such as
 * `format "mp3" is not supported by this model; it accepts: wav`; null when
 * it names none.
 */
export function acceptedFormat(message: string): string | null {
	if (!/format/i.test(message)) return null;
	const named = /accepts?:?\s*"?([a-z0-9]+)/i.exec(message)?.[1];
	return named ? named.toLowerCase() : null;
}

/** The message a failed speech request gives the user. */
export function speechStatusMessage(status: number, body: string): string {
	if (status === 401 || status === 403) return 'The provider refused the key. Check the API key on the provider.';
	if (status === 404) return 'The provider has no speech route there. Check its base URL; it usually ends in /v1.';
	const detail = serverMessage(body);
	return detail ? `The provider answered ${status}: ${detail}` : `The provider answered ${status}.`;
}

function jsonBody(value: unknown): ArrayBuffer {
	const bytes = new TextEncoder().encode(JSON.stringify(value));
	return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

/** One text as audio. Rejects with a {@link VoiceError}, transient for a connection error or a 5xx. */
export async function speak(http: VoiceHttp, request: SpeakRequest): Promise<SpokenAudio> {
	let format = request.format ?? DEFAULT_SPEECH_FORMAT;
	for (let attempt = 0; ; attempt += 1) {
		let response: VoiceHttpResponse;
		try {
			response = await http({
				url: speechUrl(request.baseUrl),
				method: 'POST',
				headers: authHeaders(request.secret),
				body: jsonBody(speechBody(request, format)),
				contentType: 'application/json',
				binary: true,
			});
		} catch {
			throw new VoiceError('The provider could not be reached.', true, true);
		}
		if (response.status >= 200 && response.status < 300) {
			if (!response.arrayBuffer || response.arrayBuffer.byteLength === 0) throw new VoiceError('The provider answered with no audio.', true);
			return { data: response.arrayBuffer, format, mimeType: MIME_TYPES[format] ?? `audio/${format}` };
		}
		const accepted = response.status === 400 ? acceptedFormat(serverMessage(response.text)) : null;
		if (attempt === 0 && accepted && accepted !== format) {
			format = accepted;
			continue;
		}
		throw new VoiceError(speechStatusMessage(response.status, response.text), true, response.status >= 500);
	}
}
