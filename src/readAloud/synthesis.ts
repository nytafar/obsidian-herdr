/**
 * Read aloud's synthesis (#206, ADR-0017 layer 3, ADR-0018): the one layer
 * that knows providers. A backend declares what it can do; the first is the
 * `openai` dialect's `/audio/speech` (`../voice/speak.ts`), whole files, no
 * timing, so the follower times by piece and estimates within one.
 *
 * A reading goes through a chain: the active read-aloud profile and its
 * fallbacks. Until a piece has come back the chain may fall back; the
 * profile that answered first is then pinned, so an answer never changes
 * voice between sentences. A transient failure (no connection, a 5xx) is
 * tried once more on the same profile.
 *
 * Shared by both halves: no Node.
 */

import { speechProfileName, type TtsProfile } from '../voice/providers';
import type { VoiceService } from '../voice/service';
import { VoiceError } from '../voice/types';

/** What a synthesis backend can do (ADR-0017). */
export interface SynthesisBackend {
	streaming: 'none' | 'chunked' | 'sse' | 'websocket';
	timing: 'none' | 'sentence' | 'word' | 'character';
	formats: readonly string[];
	voiceList: boolean;
}

/** The `openai` dialect's `/audio/speech`: one whole file per request. */
export const OPENAI_SPEECH: SynthesisBackend = {
	streaming: 'none',
	timing: 'none',
	formats: ['mp3', 'wav', 'opus', 'aac', 'flac', 'pcm'],
	voiceList: false,
};

/** One profile a reading may speak with. */
export interface SpeechVoice {
	id: string;
	name: string;
	speak: (text: string) => Promise<ArrayBuffer>;
}

/**
 * Speaks through a chain of voices, falling back only until one has
 * answered and staying on that one after.
 */
export class PinnedChain {
	private pinnedVoice: SpeechVoice | null;

	constructor(
		private readonly voices: readonly SpeechVoice[],
		pinnedId: string | null = null,
	) {
		this.pinnedVoice = voices.find((voice) => voice.id === pinnedId) ?? null;
	}

	/** The voice the reading stays on, once one has answered. */
	get pinned(): SpeechVoice | null {
		return this.pinnedVoice;
	}

	/** `text` as audio; rejects with the last voice's error when none could speak it. */
	async speak(text: string): Promise<ArrayBuffer> {
		if (this.pinnedVoice) return await attempt(this.pinnedVoice, text);
		let last: unknown = new VoiceError('No read-aloud profile is available.', false);
		for (const voice of this.voices) {
			try {
				const audio = await attempt(voice, text);
				this.pinnedVoice = voice;
				return audio;
			} catch (error) {
				last = error;
			}
		}
		throw last;
	}
}

/** One voice, once more after a transient failure. */
async function attempt(voice: SpeechVoice, text: string): Promise<ArrayBuffer> {
	try {
		return await voice.speak(text);
	} catch (error) {
		if (!(error instanceof VoiceError) || !error.transient) throw error;
		return await voice.speak(text);
	}
}

/**
 * The active read-aloud profile and its fallbacks that can be used now, in
 * order; empty when none is chosen or none of them can be used.
 */
export function speakerChain(voice: VoiceService): TtsProfile[] {
	const active = voice.activeSpeaker();
	if (!active) return [];
	const profiles = voice.speechProfiles('tts').map((entry) => entry.profile);
	const chain: TtsProfile[] = [active.profile];
	for (const id of active.profile.fallbacks) {
		const fallback = profiles.find((profile) => profile.id === id);
		if (fallback && !chain.some((member) => member.id === id)) chain.push(fallback);
	}
	return chain.filter((profile) => voice.unavailableSpeech(profile) === null);
}

/** The chain's profiles as voices that speak through `voice`. */
export function speechVoices(voice: VoiceService, chain: readonly TtsProfile[]): SpeechVoice[] {
	return chain.map((profile) => ({
		id: profile.id,
		name: speechProfileName(profile),
		speak: async (text: string) => (await voice.speak(text, profile)).data,
	}));
}

/**
 * What a reading's audio depends on besides its text: the profiles of the
 * chain as they are set. A change to any of them is another cache entry.
 */
export function chainSignature(chain: readonly TtsProfile[]): string {
	return JSON.stringify(
		chain.map((profile) => [profile.id, profile.providerId, profile.model, profile.voice, profile.speed, profile.instructions]),
	);
}
