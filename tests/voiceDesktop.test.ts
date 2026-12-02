/**
 * The prompt box's mic on desktop (#196): Escape cancels from the text
 * area, the mic and the bar; focus goes back to the text area after a take
 * started or ended from the mic or the bar; a window losing focus does not
 * stop or discard a take; and the box is a surface for the dictation
 * command.
 */

import { describe, expect, it } from 'vitest';
import { hostEl, type FakeElement } from './fixtures/dom';
import { PromptBox } from '../src/native/promptBox';
import type { PromptSender } from '../src/native/promptSender';
import { VoiceService, type DeviceStore } from '../src/voice/service';
import { voiceBackends } from '../src/voice/backends';
import { blankProfile } from '../src/voice/profiles';
import type { VoiceRecorder } from '../src/voice/recorder';
import type { VoiceHttp } from '../src/voice/openai';
import type { FinalStageInput, VoiceAudio } from '../src/voice/types';

class FakeRecorder implements VoiceRecorder {
	async start(): Promise<void> {}
	async stop(): Promise<VoiceAudio> {
		const blob = new Blob(['x'.repeat(5000)], { type: 'audio/webm' });
		return { blob, mimeType: 'audio/webm', extension: 'webm', durationMs: 2500, size: blob.size };
	}
	abort(): void {}
	level(): number {
		return 0.5;
	}
	elapsedMs(): number {
		return 2500;
	}
	onEnded(): void {}
}

function memoryStore(): DeviceStore {
	const values = new Map<string, unknown>();
	return {
		loadLocalStorage: (key) => values.get(key) ?? null,
		saveLocalStorage: (key, value) => void (value === null ? values.delete(key) : values.set(key, value)),
	};
}

const settle = async (rounds = 5): Promise<void> => {
	for (let round = 0; round < rounds; round++) await new Promise((resolve) => setTimeout(resolve, 0));
};

function setup() {
	const answers: ((response: { status: number; text: string }) => void)[] = [];
	const http = ((): Promise<{ status: number; text: string }> => new Promise((resolve) => void answers.push(resolve))) as unknown as VoiceHttp;
	const answer = async (text: string): Promise<void> => {
		for (let tries = 0; answers.length === 0 && tries < 50; tries++) await settle(1);
		answers.shift()?.({ status: 200, text: JSON.stringify({ text }) });
		await settle();
	};
	const stageInputs: FinalStageInput[] = [];
	const voice = new VoiceService({
		store: memoryStore(),
		secrets: null,
		shared: () => [{ ...blankProfile('voice-1'), baseUrl: 'https://stt.example/v1' }],
		stopWhenHidden: false,
		backends: voiceBackends({ http, clock: { now: () => 0, sleep: async () => undefined } }),
		recorder: () => new FakeRecorder(),
		finalStage: () => ({
			label: 'Cleaning up…',
			run: async (input) => {
				stageInputs.push(input);
				return input.text;
			},
		}),
	});
	voice.setActive('voice-1');
	const sender: PromptSender = { send: async () => undefined };
	const { el, host } = hostEl();
	const box = new PromptBox({ paneId: () => 'p1', sender, voice: () => voice, notify: () => undefined });
	box.mount(host);
	box.setStatus('idle');
	const input = el.find('herdr-native-prompt-input');
	const mic = el.find('herdr-voice-mic');
	const bar = el.find('herdr-voice-bar');
	return { voice, box, el, input, mic, bar, answer, stageInputs };
}

function buttonIn(bar: FakeElement, label: string): FakeElement {
	const button = bar.findAll('herdr-voice-button').find((candidate) => candidate.attrs['aria-label'] === label);
	if (!button) throw new Error(`no ${label} in the bar`);
	return button;
}

describe('the prompt box’s mic on desktop', () => {
	it('cancels on Escape from the mic and from the bar, as from the text area', async () => {
		const { mic, bar, voice } = setup();
		mic.dispatch('click');
		await settle();
		const first = mic.dispatch('keydown', { key: 'Escape' });
		expect(first.defaultPrevented).toBe(true);
		expect(bar.hasClass('herdr-is-hidden')).toBe(true);
		expect(voice.holder).toBeNull();
		mic.dispatch('click');
		await settle();
		buttonIn(bar, 'Stop').dispatch('keydown', { key: 'Escape' });
		expect(bar.hasClass('herdr-is-hidden')).toBe(true);
	});

	it('puts focus back in the text area after Stop in the bar, once the text has landed', async () => {
		const { mic, bar, input, answer } = setup();
		mic.dispatch('click');
		await settle();
		input.focused = false;
		buttonIn(bar, 'Stop').dispatch('click');
		await answer('hei');
		expect((input as unknown as { value: string }).value).toBe('hei');
		expect(input.focused).toBe(true);
	});

	it('keeps recording when the window loses focus', async () => {
		const { mic, input } = setup();
		mic.dispatch('click');
		await settle();
		input.dispatch('blur');
		await settle();
		expect(mic.hasClass('herdr-is-recording')).toBe(true);
	});

	it('tells a final text stage the text goes to the prompt', async () => {
		const { mic, answer, stageInputs } = setup();
		mic.dispatch('click');
		await settle();
		mic.dispatch('click');
		await answer('fiks testene');
		expect(stageInputs[0]?.destination).toEqual({ kind: 'prompt' });
	});

	it('is a surface the dictation command finds, rooted at the box', async () => {
		const { voice, mic } = setup();
		const [surface] = voice.surfaces();
		expect(surface?.focusRoot()).not.toBeNull();
		surface?.toggle();
		await settle();
		expect(surface?.busy()).toBe(true);
		expect(mic.hasClass('herdr-is-recording')).toBe(true);
		surface?.toggle();
		await settle();
		expect(mic.hasClass('herdr-is-recording')).toBe(false);
	});
});
