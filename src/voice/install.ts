/**
 * Voice input on a plugin half (issue #193): the service, found by the app
 * (`voiceOf`), the "Test microphone" command, dictation into notes and the
 * dictation commands (#196, #204), and read aloud (#206), with no default hotkeys.
 * Both halves call this once from `onload`; everything is undone on unload.
 */

import type { Plugin } from 'obsidian';
import { provideVoice, VoiceService, type VoiceServiceOptions } from './service';
import { runMicrophoneTest } from './testCommand';
import { installDictationCommands } from './commands';
import { installNoteDictation } from './noteDictation';
import { installReadAloud } from '../readAloud/install';

export function installVoice(plugin: Plugin, options: Omit<VoiceServiceOptions, 'store' | 'secrets'>): VoiceService {
	const app = plugin.app;
	const service = new VoiceService({
		store: app,
		// Obsidian 1.11.4 and later; the manifest asks for 1.14.4.
		secrets: (app as { secretStorage?: VoiceServiceOptions['secrets'] }).secretStorage ?? null,
		...options,
	});
	// This device's 0.10.0 profiles become providers and typed profiles, once
	// (#205); the vault's are read migrated until the first edit writes them.
	try {
		service.migrate();
	} catch (error) {
		console.warn('Gjetr: could not migrate the voice profiles', error);
	}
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
	// Dictation into notes, and the one command pair for every surface (#196, #204).
	const notes = installNoteDictation(plugin, service);
	installDictationCommands(plugin, service, notes.commandSurface);
	// Read aloud under an agent's answer (#206), on the same profiles.
	installReadAloud(plugin, service);
	return service;
}
