/**
 * The Voice page (issue #193): the prompt box's mic, its profiles and the
 * microphone test, drawn by the renderer the phone's settings use too
 * (`../voice/settings.ts`).
 */

import type { App, SettingDefinitionPage } from 'obsidian';
import { profileName } from '../voice/profiles';
import { renderVoiceSettings } from '../voice/settings';
import { voiceOf } from '../voice/service';

export function voicePage<K extends string>(app: App, update: () => void): SettingDefinitionPage<K> {
	return {
		type: 'page',
		name: 'Voice',
		desc: 'A mic in the prompt box that turns speech into the prompt’s text.',
		displayValue: () => {
			const active = voiceOf(app)?.active();
			return active ? profileName(active.profile) : 'Off';
		},
		visible: () => voiceOf(app) !== null,
		items: [
			{
				name: 'Voice profiles',
				aliases: ['dictation', 'speech', 'transcription', 'microphone'],
				render: (setting) => {
					const voice = voiceOf(app);
					const block = setting.settingEl;
					block.empty();
					block.addClass('herdr-voice-settings');
					if (voice) renderVoiceSettings(block, { app, voice, rerender: update });
				},
			},
		],
	};
}
