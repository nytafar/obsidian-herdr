/**
 * The `elevenlabs` dialect: speech with a time for each character, Scribe's
 * form, the realtime protocol, and which profiles a provider on it takes.
 */

import { describe, expect, it } from 'vitest';
import { characterTimes, elevenLabsSpeechModels, elevenLabsVoices, scribeForm, speakElevenLabs } from '../src/voice/elevenlabs';
import type { VoiceHttp, VoiceHttpRequest } from '../src/voice/openai';
import { blankProvider, blankSpeechProfile, providerUnavailable, resolveStt, type Provider, type SttProfile } from '../src/voice/providers';
import { ELEVENLABS_DIALECT } from '../src/voice/realtime';
import { positionAt } from '../src/readAloud/timeline';

const PROVIDER: Provider = { ...blankProvider('el'), label: 'ElevenLabs', dialect: 'elevenlabs', secretId: 'elevenlabs' };

function stt(change: Partial<SttProfile> = {}): SttProfile {
	return { ...blankSpeechProfile('p', 'stt'), providerId: 'el', model: 'scribe_v2', language: 'no', ...change };
}

function answering(status: number, body: unknown): { http: VoiceHttp; requests: VoiceHttpRequest[] } {
	const requests: VoiceHttpRequest[] = [];
	return {
		requests,
		http: (request) => {
			requests.push(request);
			return Promise.resolve({ status, text: JSON.stringify(body) });
		},
	};
}

const REQUEST = { baseUrl: 'https://api.elevenlabs.io/v1/', secret: 'k', model: 'eleven_flash_v2_5', voice: 'abc', input: 'Hei', speed: 3, instructions: 'calm' };

describe('speakElevenLabs', () => {
	it('sends the text to the voice and gives the audio with its character times', async () => {
		const { http, requests } = answering(200, {
			audio_base64: btoa('abc'),
			alignment: { characters: ['H', 'e', 'i'], character_start_times_seconds: [0, 0.1, 0.3] },
		});
		const spoken = await speakElevenLabs(http, REQUEST);
		expect(spoken.data.byteLength).toBe(3);
		expect(spoken.times).toEqual([0, 0.1, 0.3]);
		expect(requests[0]?.url).toBe('https://api.elevenlabs.io/v1/text-to-speech/abc/with-timestamps?output_format=mp3_44100_128');
		expect(requests[0]?.headers).toEqual({ 'xi-api-key': 'k' });
		expect(JSON.parse(new TextDecoder().decode(requests[0]?.body))).toEqual({
			model_id: 'eleven_flash_v2_5',
			text: 'Hei',
			voice_settings: { speed: 1.2 },
		});
	});

	it('says what ElevenLabs said when it refuses', async () => {
		const library = answering(402, { detail: { message: 'Free users cannot use library voices via the API.' } });
		await expect(speakElevenLabs(library.http, REQUEST)).rejects.toThrow(/402: Free users cannot/);
		const key = answering(401, { detail: { code: 'unauthorized', status: 'invalid_api_key', message: 'Invalid API key' } });
		await expect(speakElevenLabs(key.http, REQUEST)).rejects.toThrow(/refused the key/);
		const quota = answering(401, { detail: { status: 'quota_exceeded', message: 'This request exceeds your quota.' } });
		await expect(speakElevenLabs(quota.http, REQUEST)).rejects.toThrow(/exceeds your quota/);
	});

	it('goes without times when the alignment cannot be used', () => {
		expect(characterTimes(null)).toBeUndefined();
		expect(characterTimes({ characters: ['a', 'b'], character_start_times_seconds: [0] })).toBeUndefined();
		// One entry per UTF-16 unit, as the text's offsets are.
		expect(characterTimes({ characters: ['😀', 'a'], character_start_times_seconds: [0, 1] })).toEqual([0, 0, 1]);
	});
});

describe('positionAt with character times', () => {
	it('is at the character being spoken, whatever its share of the duration', () => {
		const schedule = [{ when: 10, duration: 4, times: [0, 0.1, 0.2, 3] }];
		expect(positionAt(schedule, 10)?.fraction).toBe(0.125);
		expect(positionAt(schedule, 12)?.fraction).toBe(0.625);
		expect(positionAt(schedule, 13.5)?.fraction).toBe(0.875);
		expect(positionAt(schedule, 9)?.fraction).toBe(0.125);
	});
});

describe('Scribe', () => {
	it('gets its own field names, no prompt, and a term per keyterm', () => {
		const profile = resolveStt(stt({ prompt: 'Not sent.', extraFields: { keyterms: 'Gjetr, Obsidian', model_id: 'x' } }), PROVIDER);
		expect(profile.backend).toBe('elevenlabs');
		expect(profile.baseUrl).toBe('https://api.elevenlabs.io/v1');
		const form = scribeForm({ blob: new Blob(['a']), extension: 'webm' }, profile);
		expect(form.get('model_id')).toBe('scribe_v2');
		expect(form.get('language_code')).toBe('no');
		expect(form.get('tag_audio_events')).toBe('false');
		expect(form.getAll('keyterms')).toEqual(['Gjetr', 'Obsidian']);
		expect(form.has('prompt')).toBe(false);
	});

	it('streams only over its own realtime protocol', () => {
		const own = stt({ live: true, liveProtocol: 'elevenlabs', model: 'scribe_v2_realtime' });
		expect(providerUnavailable(own, PROVIDER)).toBeNull();
		expect(resolveStt(own, PROVIDER)).toMatchObject({ backend: 'realtime', realtimeProtocol: 'elevenlabs' });
		expect(providerUnavailable(stt({ live: true, liveProtocol: 'opper' }), PROVIDER)).toMatch(/own realtime protocol/);
		const opper: Provider = { ...blankProvider('o'), label: 'Opper', baseUrl: 'https://api.opper.ai/v3/compat' };
		expect(providerUnavailable(own, opper)).toMatch(/does not speak ElevenLabs/);
		// Cut at pauses is the file API, and fine.
		expect(providerUnavailable(stt({ live: true }), PROVIDER)).toBeNull();
	});

	it('connects with a single-use token, never the key', async () => {
		const { http, requests } = answering(200, { token: 'once' });
		const profile = resolveStt(stt({ live: true, liveProtocol: 'elevenlabs', model: 'scribe_v3_live' }), PROVIDER);
		const { url, protocols } = await ELEVENLABS_DIALECT.connect(profile, 'secret-key', http);
		expect(requests[0]?.url).toBe('https://api.elevenlabs.io/v1/single-use-token/realtime_scribe');
		expect(requests[0]?.headers).toEqual({ 'xi-api-key': 'secret-key' });
		expect(url).toMatch(/^wss:\/\/api\.elevenlabs\.io\/v1\/speech-to-text\/realtime\?/);
		expect(url).toContain('token=once');
		expect(url).not.toContain('secret-key');
		expect(protocols).toEqual([]);
	});

	it('commits with at least 0.3 s of silence, which keeps the session open', () => {
		const frame = ELEVENLABS_DIALECT.commit() as { audio_base_64: string; commit: boolean };
		expect(frame.commit).toBe(true);
		expect(atob(frame.audio_base_64).length).toBeGreaterThanOrEqual(16_000 * 2 * 0.3);
	});

	it('reads its frames', () => {
		const read = (frame: Record<string, unknown>) => ELEVENLABS_DIALECT.read(frame, '0');
		expect(read({ message_type: 'session_started' })).toEqual({ kind: 'started', rate: null });
		expect(read({ message_type: 'partial_transcript', text: 'Det' })).toEqual({ kind: 'text', id: '0', text: 'Det', replace: true });
		expect(read({ message_type: 'committed_transcript', text: '' })).toEqual({ kind: 'final', id: '0', text: '' });
		expect(read({ message_type: 'quota_exceeded', error: 'No credits.' })).toEqual({ kind: 'error', message: 'No credits.' });
		expect(read({ message_type: 'warning', warning: 'x' })).toEqual({ kind: 'ignore' });
	});
});

describe('the settings’ lists', () => {
	it('takes the speech models and the voices with their names', () => {
		expect(elevenLabsSpeechModels(JSON.stringify([{ model_id: 'a', can_do_text_to_speech: true }, { model_id: 'b' }]))).toEqual(['a']);
		expect(elevenLabsVoices(JSON.stringify({ voices: [{ voice_id: 'x', name: 'George' }] }))).toEqual([{ id: 'x', name: 'George' }]);
		expect(elevenLabsVoices('')).toEqual([]);
	});
});
