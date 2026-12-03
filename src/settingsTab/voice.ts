/**
 * The Voice page (issues #193, #205): providers, voice input and read
 * aloud, each a section drawn by the renderer the phone's settings use too
 * (`../voice/settings.ts`).
 */

import type { App, SettingDefinitionItem, SettingDefinitionPage } from 'obsidian';
import { profileName } from '../voice/profiles';
import { renderProviderSettings, renderReadAloudSettings, renderVoiceInputSettings, type VoiceSettingsHost } from '../voice/settings';
import { voiceOf } from '../voice/service';

type Section = (containerEl: HTMLElement, host: VoiceSettingsHost) => void;

/** One section as a group: its heading and one block the renderer fills. */
function section<K extends string>(app: App, update: () => void, heading: string, name: string, aliases: string[], render: Section): SettingDefinitionItem<K> {
	return {
		type: 'group',
		heading,
		items: [
			{
				name,
				aliases,
				render: (setting) => {
					const voice = voiceOf(app);
					const block = setting.settingEl;
					block.empty();
					block.addClass('herdr-voice-settings');
					if (voice) render(block, { app, voice, rerender: update });
				},
			},
		],
	};
}

export function voicePage<K extends string>(app: App, update: () => void): SettingDefinitionPage<K> {
	return {
		type: 'page',
		name: 'Voice',
		desc: 'A mic in the prompt box and in notes that turns speech into text, and the voices that read text aloud.',
		displayValue: () => {
			const active = voiceOf(app)?.active();
			return active ? profileName(active.profile) : 'Off';
		},
		visible: () => voiceOf(app) !== null,
		items: [
			section(app, update, 'Providers', 'Speech providers', ['provider', 'endpoint', 'api key', 'base url', 'warmup'], renderProviderSettings),
			section(app, update, 'Voice input', 'Voice profiles', ['dictation', 'speech', 'transcription', 'microphone'], renderVoiceInputSettings),
			section(app, update, 'Read aloud', 'Read-aloud profiles', ['text to speech', 'tts', 'voice', 'speak'], renderReadAloudSettings),
		],
	};
}
