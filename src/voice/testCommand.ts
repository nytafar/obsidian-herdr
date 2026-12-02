/**
 * "Test microphone" (issue #193): records a few seconds and shows what the
 * platform chose and, with a profile active, what the endpoint made of it.
 * This is how the phones are checked (issue #194): the type the recorder
 * wrote, its size and length, the transcript and the round trip.
 *
 * Shared by both halves: browser APIs and Obsidian's UI only.
 */

import { Modal, type App } from 'obsidian';
import { clearTimer, setTimer, type HostTimer } from '../hostTimers';
import { profileName } from './profiles';
import { microphoneErrorMessage } from './recorder';
import type { VoiceService } from './service';
import { recorderFor } from './voiceInput';
import type { VoiceAudio } from './types';

/** How long the test records. */
export const TEST_SECONDS = 4;

/** A byte count as a person reads it. */
export function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	return `${(bytes / 1024).toFixed(1)} KB`;
}

/** The facts about a recording, as label and value. */
export function recordingFacts(audio: VoiceAudio): [string, string][] {
	return [
		['Format', audio.mimeType || '(not reported)'],
		['File extension', audio.extension],
		['Size', formatBytes(audio.size)],
		['Duration', `${(audio.durationMs / 1000).toFixed(1)} s`],
	];
}

class MicrophoneTestModal extends Modal {
	private timer: HostTimer | null = null;
	private closed = false;
	private stopRecording: (() => void) | null = null;

	constructor(
		app: App,
		private readonly voice: VoiceService,
	) {
		super(app);
	}

	onOpen(): void {
		this.setTitle('Test microphone');
		void this.run();
	}

	private line(label: string, value: string): void {
		const row = this.contentEl.createDiv({ cls: 'herdr-voice-test-row' });
		row.createSpan({ cls: 'herdr-voice-test-label', text: label });
		row.createSpan({ cls: 'herdr-voice-test-value', text: value });
	}

	private async run(): Promise<void> {
		const { contentEl } = this;
		const statusEl = contentEl.createDiv({ cls: 'herdr-voice-test-status', text: 'Starting the microphone…' });
		const recorder = recorderFor(contentEl);
		try {
			await recorder.start();
		} catch (error) {
			// Whatever it opened before failing goes with it.
			recorder.abort();
			statusEl.setText(microphoneErrorMessage(error));
			return;
		}
		if (this.closed) {
			recorder.abort();
			return;
		}
		this.stopRecording = () => recorder.abort();
		const audio = await new Promise<VoiceAudio>((resolve) => {
			const tick = (): void => {
				const left = Math.max(0, TEST_SECONDS - Math.floor(recorder.elapsedMs() / 1000));
				statusEl.setText(`Recording, speak now… ${left} s`);
				if (recorder.elapsedMs() >= TEST_SECONDS * 1000) {
					void recorder.stop().then(resolve);
					return;
				}
				this.timer = setTimer(tick, 200);
			};
			recorder.onEnded(() => void recorder.stop().then(resolve));
			tick();
		});
		this.stopRecording = null;
		if (this.closed) return;
		statusEl.setText('Recorded.');
		for (const [label, value] of recordingFacts(audio)) this.line(label, value);
		const source = this.voice.usable();
		if (!source) {
			this.line('Transcript', 'No voice profile is active on this device.');
			return;
		}
		if (source.backend.audio !== 'file') {
			this.line('Transcript', `${profileName(source.profile)} transcribes live audio only. Try it with the mic in the prompt box.`);
			return;
		}
		this.line('Profile', profileName(source.profile));
		const pendingEl = contentEl.createDiv({ cls: 'herdr-voice-test-status', text: 'Transcribing…' });
		const started = Date.now();
		const take = source.backend.start({
			takeId: 0,
			profile: source.profile,
			secret: source.secret,
			report: { readiness: () => undefined, partial: () => undefined },
		});
		try {
			const result = await take.finish(audio);
			if (this.closed) return;
			pendingEl.remove();
			this.line('Transcript', result.kind === 'text' ? result.text || '(nothing heard)' : '(delivered to the agent)');
			if (result.kind === 'text' && result.via) this.line('Answered by', result.via);
			this.line('Round trip', `${((Date.now() - started) / 1000).toFixed(2)} s`);
		} catch (error) {
			if (this.closed) return;
			pendingEl.setText(error instanceof Error ? error.message : String(error));
		}
	}

	onClose(): void {
		this.closed = true;
		clearTimer(this.timer);
		this.timer = null;
		this.stopRecording?.();
		this.stopRecording = null;
		this.contentEl.empty();
	}
}

/** Opens the test. */
export function runMicrophoneTest(app: App, voice: VoiceService): void {
	new MicrophoneTestModal(app, voice).open();
}
