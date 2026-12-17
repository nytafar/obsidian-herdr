/**
 * Claude as the built-in voice profile: there by itself where the connected
 * machine can dictate, and used until the user chooses otherwise.
 */

import { describe, expect, it } from 'vitest';
import type { DictationHost } from '../src/voice/claudeVoice';
import { blankProvider, blankSpeechProfile, type SpeechStore } from '../src/voice/providers';
import { CLAUDE_PROFILE_ID, VoiceService } from '../src/voice/service';

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function setup(options: { lacks?: string; speech?: SpeechStore; stored?: Record<string, unknown> } = {}) {
	const values = new Map<string, unknown>(Object.entries(options.stored ?? {}));
	const state = { lacks: options.lacks ?? '', connected: true, id: 'oma', asked: 0, fails: false };
	const host = (): DictationHost | null =>
		state.connected
			? {
					id: state.id,
					cwd: '/vault',
					request: async <T>(): Promise<T> => {
						state.asked++;
						if (state.fails) throw new Error('gone');
						return { code: 0, stdout: btoa(state.lacks) } as T;
					},
				}
			: null;
	const voice = new VoiceService({
		store: {
			loadLocalStorage: (key) => values.get(key) ?? null,
			saveLocalStorage: (key, value) => void (value === null ? values.delete(key) : values.set(key, value)),
		},
		secrets: null,
		shared: () => options.speech,
		stopWhenHidden: false,
		dictationHost: host,
	});
	const changed = async (): Promise<void> => {
		voice.changed();
		await settle();
	};
	return { voice, state, changed, values };
}

/** What a 0.10.2 user had made to use Claude, beside another profile. */
const MADE: SpeechStore = {
	providers: [
		{ ...blankProvider('cc'), label: 'My Claude', dialect: 'claude-code' },
		{ ...blankProvider('opper'), label: 'Opper', baseUrl: 'https://api.opper.ai/v3/compat' },
	],
	profiles: [
		{ ...blankSpeechProfile('mine', 'stt'), label: 'Mine', providerId: 'cc', language: 'nb', fallbacks: ['nb'] },
		{ ...blankSpeechProfile('nb', 'stt'), label: 'NB', providerId: 'opper', model: 'nb-whisper' },
	] as SpeechStore['profiles'],
};

describe('Claude as the built-in voice profile', () => {
	it('is used with nothing set up, once the connected machine says it can', async () => {
		const { voice, changed, state } = setup();
		expect(voice.usable()).toBeNull();
		await changed();
		expect(voice.usable()?.profile).toMatchObject({ id: CLAUDE_PROFILE_ID, label: 'Claude', backend: 'claude-voice' });
		await changed();
		expect(state.asked).toBe(1);
	});

	it('shows no mic where the machine cannot, and says why', async () => {
		const { voice, changed, state } = setup({ lacks: 'signin' });
		await changed();
		expect(voice.usable()).toBeNull();
		expect(voice.profiles()).toHaveLength(0);
		expect(voice.claudeUnavailable()).toMatch(/not signed in/);
		// Signed in since, and connected again.
		state.connected = false;
		await changed();
		Object.assign(state, { connected: true, lacks: '' });
		await changed();
		expect(voice.usable()).not.toBeNull();
	});

	it('asks again after a machine did not answer', async () => {
		const { voice, changed, state } = setup();
		state.fails = true;
		await changed();
		expect(voice.usable()).toBeNull();
		state.fails = false;
		await changed();
		expect(voice.usable()).not.toBeNull();
	});

	it('leaves another choice alone, and stays off once turned off', async () => {
		const { voice, changed } = setup({ speech: MADE, stored: { 'gjetr-voice-active': 'nb' } });
		await changed();
		expect(voice.activeId()).toBe('nb');
		voice.setActive(null);
		await changed();
		expect(voice.activeId()).toBeNull();
		expect(voice.usable()).toBeNull();
		voice.setActive(CLAUDE_PROFILE_ID);
		expect(voice.usable()?.profile.id).toBe(CLAUDE_PROFILE_ID);
	});

	it('stands in for the provider and profile 0.10.2 asked for, with their language', async () => {
		const { voice, changed } = setup({ speech: MADE, stored: { 'gjetr-voice-active': 'mine' } });
		await changed();
		expect(voice.active()?.profile).toMatchObject({ id: CLAUDE_PROFILE_ID, language: 'no' });
		expect(voice.profiles().map((entry) => entry.profile.id)).toEqual([CLAUDE_PROFILE_ID, 'nb']);
		expect(voice.providers().map((entry) => entry.provider.id)).toEqual(['opper']);
		voice.setClaudeLanguage('sv');
		expect(voice.active()?.profile.language).toBe('sv');
	});

	it('removes the ones this device made, and keeps the language and the choice', async () => {
		const { voice, changed, values } = setup({ stored: { 'gjetr-speech': JSON.stringify(MADE), 'gjetr-voice-active': 'mine' } });
		voice.migrate();
		await changed();
		const left = JSON.parse(values.get('gjetr-speech') as string) as SpeechStore;
		expect([left.providers.map((provider) => provider.id), left.profiles.map((profile) => profile.id)]).toEqual([['opper'], ['nb']]);
		expect(voice.active()?.profile).toMatchObject({ id: CLAUDE_PROFILE_ID, language: 'no' });
	});
});

describe('Claude behind a server that checks for itself', () => {
	it("asks the given check, not the machine, and shows Claude by what it says", async () => {
		const asked: string[] = [];
		let lacks: string | null = 'Claude Code was not found.';
		const host: DictationHost = {
			id: 'gjetr-live',
			cwd: '',
			request: async () => {
				throw new Error('not asked');
			},
		};
		const voice = new VoiceService({
			store: { loadLocalStorage: () => null, saveLocalStorage: () => undefined },
			secrets: null,
			stopWhenHidden: true,
			dictationHost: () => host,
			claudeLacks: async (h) => (asked.push(h.id), lacks),
		});
		voice.changed();
		await settle();
		expect(asked).toEqual(['gjetr-live']);
		expect(voice.claudeUnavailable()).toBe('Claude Code was not found.');
		expect(voice.activeId()).toBeNull();
		lacks = null;
		const again = new VoiceService({
			store: { loadLocalStorage: () => null, saveLocalStorage: () => undefined },
			secrets: null,
			stopWhenHidden: true,
			dictationHost: () => host,
			claudeLacks: async () => lacks,
		});
		again.changed();
		await settle();
		expect(again.claudeUnavailable()).toBeNull();
		expect(again.activeId()).toBe(CLAUDE_PROFILE_ID);
	});
});

describe("Claude's language", () => {
	it('is auto with nothing chosen: Claude is given none, finds it, and languages can be mixed', async () => {
		const { voice, changed } = setup();
		await changed();
		expect(voice.claudeLanguage()).toBe('auto');
		expect(voice.active()?.profile).toMatchObject({ id: CLAUDE_PROFILE_ID, language: '' });
	});

	it('is the one chosen, and auto again when that is chosen', async () => {
		const { voice, changed } = setup();
		await changed();
		voice.setClaudeLanguage('no');
		expect(voice.active()?.profile.language).toBe('no');
		voice.setClaudeLanguage('auto');
		expect(voice.claudeLanguage()).toBe('auto');
		expect(voice.active()?.profile.language).toBe('');
	});
});
