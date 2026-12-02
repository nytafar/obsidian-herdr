/**
 * "Test read aloud" (issue #205): speaks a short sentence through the
 * active read-aloud profile and says how long the audio took to come.
 * Not the read-aloud player (#206): one request, one sound, no controls.
 *
 * The audio context is made in the click, before the request: iOS lets
 * audio start only from a user gesture, and the answer comes after it.
 *
 * Shared by both halves: browser APIs and Obsidian's UI only.
 */

import { Notice } from 'obsidian';
import { speechProfileName } from './providers';
import { TEST_SENTENCE, type VoiceService } from './service';

type ContextClass = typeof AudioContext;

function audioContextClass(): ContextClass | null {
	if (typeof window === 'undefined') return null;
	const host = window as unknown as { AudioContext?: ContextClass; webkitAudioContext?: ContextClass };
	return host.AudioContext ?? host.webkitAudioContext ?? null;
}

/** Runs the test from a click; every outcome is a notice. */
export function runReadAloudTest(voice: VoiceService): void {
	const speaker = voice.activeSpeaker();
	if (!speaker) {
		new Notice('No read-aloud profile is active on this device.');
		return;
	}
	if (speaker.unavailable) {
		new Notice(`${speechProfileName(speaker.profile)} is not available: ${speaker.unavailable}`);
		return;
	}
	const Context = audioContextClass();
	if (!Context) {
		new Notice('This device cannot play audio here.');
		return;
	}
	const context = new Context();
	void context.resume();
	const started = Date.now();
	const name = speechProfileName(speaker.profile);
	void voice
		.speak(TEST_SENTENCE, speaker.profile)
		.then(async (audio) => {
			const seconds = ((Date.now() - started) / 1000).toFixed(2);
			// decodeAudioData detaches the buffer it is given.
			const buffer = await context.decodeAudioData(audio.data.slice(0));
			const source = context.createBufferSource();
			source.buffer = buffer;
			source.connect(context.destination);
			source.onended = () => void context.close();
			source.start();
			new Notice(`${name}: the audio came in ${seconds} s (${audio.format}).`);
		})
		.catch((error: unknown) => {
			void context.close();
			new Notice(`${name}: ${error instanceof Error ? error.message : String(error)}`);
		});
}
