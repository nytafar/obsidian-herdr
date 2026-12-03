/**
 * Read aloud across Obsidian (#206): one reading at a time, pause and resume
 * on the same button, a replay from memory, and the button's mount keeping
 * a reading alive through a redraw but not through its view closing.
 */

import { describe, expect, it } from 'vitest';
import { hostEl, type FakeElement } from './fixtures/dom';
import { TurnRenderer } from '../src/native/turnRenderer';
import type { ToolEntry, Turn } from '../src/native/conversation';
import { ReadAloud, type ReadAloudOutput } from '../src/readAloud/controller';
import type { ReadAloudSource } from '../src/readAloud/source';
import type { VoiceService } from '../src/voice/service';
import type { TtsProfile } from '../src/voice/providers';

const PROFILE: TtsProfile = {
	id: 'p',
	label: 'Iselin',
	kind: 'tts',
	providerId: 'opper',
	model: 'azure-speech/neural-tts',
	hidden: false,
	fallbacks: [],
	voice: 'nb-NO-IselinNeural',
	speed: null,
	instructions: '',
};

function fakeVoice(active: TtsProfile | null = PROFILE) {
	const spoken: string[] = [];
	const voice = {
		activeSpeaker: () => (active ? { profile: active, origin: 'vault', provider: null, secret: null, unavailable: null } : null),
		speechProfiles: () => (active ? [{ profile: active, origin: 'vault' }] : []),
		unavailableSpeech: () => null,
		speak: (text: string) => {
			spoken.push(text);
			return Promise.resolve({ data: new ArrayBuffer(1), format: 'mp3', mimeType: 'audio/mpeg' });
		},
		onChange: () => () => undefined,
	};
	return { voice: voice as unknown as VoiceService, spoken };
}

class Output implements ReadAloudOutput {
	time = 0;
	suspended = false;
	now(): number {
		return this.time;
	}
	decode(data: ArrayBuffer): Promise<unknown> {
		return Promise.resolve(data.byteLength);
	}
	duration(buffer: unknown): number {
		return buffer as number;
	}
	play(): { stop(): void } {
		return { stop: () => undefined };
	}
	suspend(): void {
		this.suspended = true;
	}
	resume(): void {
		this.suspended = false;
	}
	rest(): void {
		this.suspended = true;
	}
	close(): void {}
}

function source(key: string, markdown = 'One. Two.'): ReadAloudSource {
	return { key, markdown: () => markdown, elements: () => [] };
}

const settle = (ms = 5): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function setup(active: TtsProfile | null = PROFILE) {
	const { voice, spoken } = fakeVoice(active);
	const output = new Output();
	const notices: string[] = [];
	const reader = new ReadAloud(voice, { output: () => output, notify: (message) => notices.push(message), tickMs: 1 });
	return { reader, output, spoken, notices };
}

describe('ReadAloud', () => {
	it('offers nothing without an active profile', () => {
		const { reader, notices } = setup(null);
		expect(reader.available()).toBe(false);
		reader.toggle(source('a'));
		expect(reader.status('a')).toBe('idle');
		expect(notices).toHaveLength(1);
	});

	it('pauses and resumes the source being read on its own button', async () => {
		const { reader, output } = setup();
		const a = source('a');
		reader.toggle(a);
		await settle();
		expect(reader.status('a')).toBe('playing');
		reader.toggle(a);
		expect(reader.status('a')).toBe('paused');
		expect(output.suspended).toBe(true);
		reader.toggle(a);
		expect(reader.status('a')).toBe('playing');
		reader.dispose();
	});

	it('stops the first reading when a second starts', async () => {
		const { reader } = setup();
		reader.toggle(source('a'));
		await settle();
		reader.toggle(source('b'));
		expect(reader.status('a')).toBe('idle');
		expect(reader.status('b')).not.toBe('idle');
		reader.dispose();
	});

	it('plays an answer again from memory', async () => {
		const { reader, output, spoken } = setup();
		reader.toggle(source('a'));
		await settle();
		output.time = 1;
		await settle();
		output.time = 5;
		await settle();
		expect(reader.status('a')).toBe('idle');
		expect(spoken).toEqual(['One.', 'Two.']);
		output.time = 10;
		reader.toggle(source('a'));
		await settle();
		expect(reader.status('a')).toBe('playing');
		expect(spoken).toEqual(['One.', 'Two.']);
		reader.dispose();
	});

	it('keeps reading through a redraw of its button, and stops when the button is gone', async () => {
		const { reader } = setup();
		const release = reader.mount('a');
		reader.toggle(source('a'));
		await settle();
		release();
		const again = reader.mount('a');
		await settle();
		expect(reader.status('a')).toBe('playing');
		again();
		await settle();
		expect(reader.status('a')).toBe('idle');
		reader.dispose();
	});
});

describe('the play button under a turn', () => {
	function rendered(reader: ReadAloud | null) {
		const { el, host } = hostEl();
		const renderer = new TurnRenderer(host, {
			presentation: () => 'highlight',
			vaultPath: () => '/vault',
			renderMarkdown: (markdown, target) => {
				(target as unknown as FakeElement).appendText(markdown);
				return Promise.resolve();
			},
			resolveUri: () => null,
			readAloud: () => reader,
		});
		return { el, renderer };
	}

	const call: ToolEntry = {
		kind: 'tool',
		id: 't1',
		name: 'Read',
		input: {},
		result: 'ok',
		status: 'done',
		notification: null,
		report: null,
	};

	function turnOf(entries: Turn['entries']): Turn {
		return { id: 'u1', prompt: 'Why?', entries, headings: [] };
	}

	it('reads only the prose after the last tool call', async () => {
		const { voice, spoken } = fakeVoice();
		const reader = new ReadAloud(voice, { output: () => new Output(), notify: () => undefined, tickMs: 1 });
		const { el, renderer } = rendered(reader);
		renderer.render(
			turnOf([
				{ kind: 'text', messageId: 'a', text: 'Let me look.' },
				call,
				{ kind: 'text', messageId: 'b', text: 'Because it is.' },
			]),
		);
		const play = el.find('herdr-read-aloud-play');
		play.dispatch('click');
		await settle();
		expect(spoken).toEqual(['Because it is.']);
		expect(el.find('herdr-read-aloud').hasClass('is-active')).toBe(true);
		reader.dispose();
	});

	it('is hidden while the turn ends on a tool call, and without a profile', () => {
		const { voice } = fakeVoice();
		const { el, renderer } = rendered(new ReadAloud(voice));
		renderer.render(turnOf([{ kind: 'text', messageId: 'a', text: 'Let me look.' }, call]));
		expect(el.find('herdr-read-aloud').hasClass('herdr-is-hidden')).toBe(true);
		const none = rendered(new ReadAloud(fakeVoice(null).voice));
		none.renderer.render(turnOf([{ kind: 'text', messageId: 'a', text: 'Answer.' }]));
		expect(none.el.find('herdr-read-aloud').hasClass('herdr-is-hidden')).toBe(true);
	});

	it('is not drawn where read aloud is not installed', () => {
		const { el, renderer } = rendered(null);
		renderer.render(turnOf([{ kind: 'text', messageId: 'a', text: 'Answer.' }]));
		expect(el.findAll('herdr-read-aloud')).toEqual([]);
	});
});
