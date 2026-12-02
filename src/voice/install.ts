/**
 * Voice input on a plugin half (issue #193): the service, found by the app
 * (`voiceOf`), and the "Test microphone" command, with no default hotkey.
 * Both halves call this once from `onload`; everything is undone on unload.
 */

import type { Plugin } from 'obsidian';
import { provideVoice, VoiceService, type VoiceServiceOptions } from './service';
import { runMicrophoneTest } from './testCommand';

export function installVoice(plugin: Plugin, options: Omit<VoiceServiceOptions, 'store' | 'secrets'>): VoiceService {
	const app = plugin.app;
	const service = new VoiceService({
		store: app,
		// Obsidian 1.11.4 and later; the manifest asks for 1.14.4.
		secrets: (app as { secretStorage?: VoiceServiceOptions['secrets'] }).secretStorage ?? null,
		...options,
	});
	provideVoice(app, service);
	plugin.register(() => {
		provideVoice(app, null);
		service.dispose();
	});
	plugin.addCommand({
		id: 'test-microphone',
		name: 'Test microphone',
		callback: () => runMicrophoneTest(app, service),
	});
	return service;
}
