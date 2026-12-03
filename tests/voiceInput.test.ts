/**
 * The mic in the prompt box (issue #195): hidden without a profile, the
 * text in the box never lost by record, cancel, failure or retry, Send
 * while recording transcribes and sends, failures stay in the bar.
 */

import { describe, expect, it } from 'vitest';
import { FakeElement, hostEl } from './fixtures/dom';
import { Menu } from './fixtures/obsidian';
import { PromptBox } from '../src/native/promptBox';
import type { PromptSender } from '../src/native/promptSender';
import { appendTranscript, formatElapsed, litBars } from '../src/voice/voiceInput';
import { VoiceService, type DeviceStore } from '../src/voice/service';
import { voiceBackends } from '../src/voice/backends';
import { blankProfile } from '../src/voice/profiles';
import type { VoiceRecorder } from '../src/voice/recorder';
import type { VoiceHttp } from '../src/voice/openai';
import type { VoiceAudio, VoiceProfile } from '../src/voice/types';

class FakeRecorder implements VoiceRecorder {
	async start(): Promise<void> {}
	async stop(): Promise<VoiceAudio> {
		const blob = new Blob(['x'.repeat(5000)], { type: 'audio/webm' });
		return { blob, mimeType: 'audio/webm', extension: 'webm', durationMs: 2500, size: blob.size };
	}
	abort(): void {}
	level(): number {
		return 0.6;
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

/** An endpoint the test answers by hand, one request at a time. */
function manualHttp(): VoiceHttp & { answer: (status: number, text?: string) => Promise<void>; pending: number } {
	const queue: ((response: { status: number; text: string }) => void)[] = [];
	const http = ((): Promise<{ status: number; text: string }> =>
		new Promise((resolve) => {
			queue.push(resolve);
		})) as unknown as VoiceHttp & { answer: (status: number, text?: string) => Promise<void>; pending: number };
	// Waits for the request to be made: the form is encoded on the way.
	http.answer = async (status, text = '') => {
		for (let tries = 0; queue.length === 0 && tries < 50; tries++) await new Promise((resolve) => setTimeout(resolve, 0));
		queue.shift()?.({ status, text });
		await new Promise((resolve) => setTimeout(resolve, 0));
	};
	Object.defineProperty(http, 'pending', { get: () => queue.length });
	return http;
}

function setup(options: { active?: boolean; more?: VoiceProfile[]; recorder?: () => VoiceRecorder } = {}) {
	const http = manualHttp();
	const store = memoryStore();
	const profile = { ...blankProfile('voice-1'), baseUrl: 'https://stt.example/v1' };
	const voice = new VoiceService({
		store,
		secrets: null,
		legacy: () => [profile, ...(options.more ?? [])],
		stopWhenHidden: true,
		backends: voiceBackends({ http, clock: { now: () => 0, sleep: async () => undefined } }),
		recorder: options.recorder ?? (() => new FakeRecorder()),
	});
	if (options.active !== false) voice.setActive('voice-1');
	const sent: string[] = [];
	const sender: PromptSender = {
		async send(_paneId: string, text: string): Promise<void> {
			sent.push(text);
		},
	};
	const { el, host } = hostEl();
	const box = new PromptBox({ paneId: () => 'p1', sender, voice: () => voice, notify: () => undefined });
	box.mount(host);
	box.setStatus('idle');
	const input = el.find('herdr-native-prompt-input');
	const mic = el.find('herdr-voice-mic');
	const bar = el.find('herdr-voice-bar');
	return { box, el, input, mic, bar, http, voice, sent };
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function type(input: FakeElement, text: string): void {
	(input as unknown as { value: string }).value = text;
	input.dispatch('input');
}

function valueOf(input: FakeElement): string {
	return (input as unknown as { value: string }).value;
}

function buttonIn(bar: FakeElement, label: string): FakeElement {
	const button = bar.findAll('herdr-voice-button').find((candidate) => candidate.attrs['aria-label'] === label);
	if (!button) throw new Error(`no ${label} in the bar`);
	return button;
}

describe('the mic in the prompt box', () => {
	it('is hidden while no voice profile is active, and shows once one is', () => {
		const { mic, voice } = setup({ active: false });
		expect(mic.hasClass('herdr-is-hidden')).toBe(true);
		voice.setActive('voice-1');
		expect(mic.hasClass('herdr-is-hidden')).toBe(false);
	});

	it('is not red until the recorder is really listening: speech before that is lost', async () => {
		let live: (() => void) | null = null;
		const slow = new FakeRecorder();
		slow.start = () =>
			new Promise<void>((resolve) => {
				live = resolve;
			});
		const { mic, bar } = setup({ recorder: () => slow });
		mic.dispatch('click');
		await settle();
		expect(mic.hasClass('herdr-is-starting')).toBe(true);
		expect(mic.hasClass('herdr-is-recording')).toBe(false);
		expect(bar.findAll('herdr-voice-dot')).toHaveLength(0);
		(live as unknown as () => void)();
		await settle();
		expect(mic.hasClass('herdr-is-starting')).toBe(false);
		expect(mic.hasClass('herdr-is-recording')).toBe(true);
		expect(bar.findAll('herdr-voice-dot')).toHaveLength(1);
	});

	it('records, then puts the transcript after the text already in the box', async () => {
		const { input, mic, bar, http } = setup();
		type(input, 'Look at this:');
		mic.dispatch('click');
		await settle();
		expect(mic.attrs['aria-pressed']).toBe('true');
		expect(bar.hasClass('herdr-is-hidden')).toBe(false);
		expect(bar.find('herdr-voice-time').textContent).toBe('0:02');
		expect(bar.findAll('herdr-voice-meter-bar').filter((b) => b.hasClass('herdr-is-lit'))).toHaveLength(litBars(0.6));
		// Typed while recording: kept too.
		type(input, 'Look at this: and');
		mic.dispatch('click');
		await settle();
		expect(valueOf(input)).toBe('Look at this: and');
		await http.answer(200, '{"text":"the login bug"}');
		await settle();
		expect(valueOf(input)).toBe('Look at this: and the login bug');
		expect(bar.hasClass('herdr-is-hidden')).toBe(true);
	});

	it('leaves the box as it was on cancel', async () => {
		const { input, mic, bar, http } = setup();
		type(input, 'draft');
		mic.dispatch('click');
		await settle();
		buttonIn(bar, 'Cancel').dispatch('click');
		await settle();
		expect(valueOf(input)).toBe('draft');
		expect(http.pending).toBe(0);
		expect(bar.hasClass('herdr-is-hidden')).toBe(true);
	});

	it('shows a failure in the bar with Retry and Discard, keeps the box, and lands the text on Retry', async () => {
		const { input, mic, bar, http } = setup();
		type(input, 'draft');
		mic.dispatch('click');
		await settle();
		mic.dispatch('click');
		await settle();
		await http.answer(401);
		await settle();
		expect(bar.hasClass('herdr-is-failed')).toBe(true);
		expect(bar.textContent).toMatch(/key/);
		expect(valueOf(input)).toBe('draft');
		buttonIn(bar, 'Retry').dispatch('click');
		await settle();
		await http.answer(200, '{"text":"again"}');
		await settle();
		expect(valueOf(input)).toBe('draft again');
	});

	it('discards a failed take without touching the box', async () => {
		const { input, mic, bar, http } = setup();
		type(input, 'draft');
		mic.dispatch('click');
		await settle();
		mic.dispatch('click');
		await settle();
		await http.answer(400, '{"error":"bad"}');
		await settle();
		buttonIn(bar, 'Discard').dispatch('click');
		expect(valueOf(input)).toBe('draft');
		expect(bar.hasClass('herdr-is-hidden')).toBe(true);
	});

	it('transcribes and sends when Send is pressed while recording', async () => {
		const { box, input, mic, http, sent } = setup();
		type(input, 'Fix');
		mic.dispatch('click');
		await settle();
		await box.send();
		expect(sent).toEqual([]);
		await http.answer(200, '{"text":"the tests"}');
		await settle();
		await settle();
		expect(sent).toEqual(['Fix the tests']);
	});

	it('never sends on its own: a stop puts the text in the box only', async () => {
		const { input, mic, http, sent } = setup();
		mic.dispatch('click');
		await settle();
		mic.dispatch('click');
		await settle();
		await http.answer(200, '{"text":"hei"}');
		await settle();
		expect(valueOf(input)).toBe('hei');
		expect(sent).toEqual([]);
	});

	it('keeps the take when the app goes to the background and offers it on return', async () => {
		// The harness's elements have no document: give them one for this test.
		const doc = Object.assign(new FakeElement('document'), { visibilityState: 'visible' });
		Object.defineProperty(FakeElement.prototype, 'ownerDocument', { configurable: true, get: () => doc });
		try {
			const { input, mic, bar, http } = setup();
			mic.dispatch('click');
			await settle();
			doc.visibilityState = 'hidden';
			doc.dispatch('visibilitychange');
			await settle();
			expect(bar.textContent).toMatch(/background/);
			expect(http.pending).toBe(0);
			doc.visibilityState = 'visible';
			buttonIn(bar, 'Transcribe').dispatch('click');
			await http.answer(200, '{"text":"tilbake"}');
			expect(valueOf(input)).toBe('tilbake');
		} finally {
			delete (FakeElement.prototype as unknown as { ownerDocument?: unknown }).ownerDocument;
		}
	});

	it('switches the device’s profile from a menu on a right click or long press of the mic', () => {
		const local = { ...blankProfile('voice-local'), label: 'Local', baseUrl: 'http://oma:8000/v1' };
		const broken = { ...blankProfile('voice-relay'), label: 'Relayed', route: 'relay' as const, baseUrl: 'http://oma:8000/v1' };
		const { mic, voice } = setup({ more: [local, broken] });
		Menu.shown = [];
		const event = mic.dispatch('contextmenu', { clientX: 4, clientY: 8 });
		expect(event.defaultPrevented).toBe(true);
		const menu = Menu.shown[0]!;
		expect(menu.position).toEqual({ x: 4, y: 8 });
		expect(menu.items.map((item) => [item.title, item.checked, item.disabled])).toEqual([
			['stt.example', true, false],
			['Local', false, false],
			['Relayed (not available)', false, true],
			['Turn voice input off', false, false],
		]);
		menu.items[1]!.click?.();
		expect(voice.activeId()).toBe('voice-local');
		menu.items[3]!.click?.();
		expect(voice.activeId()).toBeNull();
		expect(mic.hasClass('herdr-is-hidden')).toBe(true);
	});

	it('gives the one-take slot back when its box goes with a take running or failed', async () => {
		for (const fails of [false, true]) {
			const { box, mic, http, voice } = setup();
			mic.dispatch('click');
			await settle();
			if (fails) {
				mic.dispatch('click');
				await settle();
				await http.answer(401);
				await settle();
			}
			box.destroy();
			expect(voice.heldElsewhere({}), fails ? 'failed' : 'recording').toBe(false);
		}
	});

	it('leaves the other mics usable while a failed take waits on Retry', async () => {
		const { mic, bar, http, voice } = setup();
		mic.dispatch('click');
		await settle();
		mic.dispatch('click');
		await settle();
		await http.answer(401);
		await settle();
		expect(bar.hasClass('herdr-is-failed')).toBe(true);
		expect(voice.heldElsewhere({})).toBe(false);
	});

	it('lets the mic start anew on another profile after a failure, and keeps the recording until then', async () => {
		const { mic, bar, http, voice } = setup({ more: [{ ...blankProfile('voice-2'), baseUrl: 'https://other.example/v1' }] });
		mic.dispatch('click');
		await settle();
		mic.dispatch('click');
		await settle();
		await http.answer(401);
		await settle();
		const disabled = (): boolean => (mic as unknown as { disabled: boolean }).disabled;
		expect(disabled()).toBe(true);
		voice.setActive('voice-2');
		expect(disabled()).toBe(false);
		expect(bar.hasClass('herdr-is-failed')).toBe(true);
		mic.dispatch('click');
		await settle();
		expect(mic.hasClass('herdr-is-recording')).toBe(true);
	});

	it('is torn down with the box', async () => {
		const { box, el, mic } = setup();
		mic.dispatch('click');
		await settle();
		box.destroy();
		expect(el.findAll('herdr-voice-mic')).toHaveLength(0);
		expect(el.findAll('herdr-voice-bar')).toHaveLength(0);
	});
});

describe('voice input helpers', () => {
	it('adds a transcript after a space, never changing what was there', () => {
		expect(appendTranscript('', ' hei ')).toBe('hei');
		expect(appendTranscript('Se på', 'dette')).toBe('Se på dette');
		expect(appendTranscript('Linje\n', 'to')).toBe('Linje\nto');
		expect(appendTranscript('uendret', '   ')).toBe('uendret');
	});

	it('formats the time and lights the meter', () => {
		expect(formatElapsed(0)).toBe('0:00');
		expect(formatElapsed(65_400)).toBe('1:05');
		expect(litBars(0)).toBe(0);
		expect(litBars(0.5)).toBe(6);
		expect(litBars(2)).toBe(12);
	});
});
