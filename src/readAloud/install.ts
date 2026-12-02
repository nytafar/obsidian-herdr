/**
 * Read aloud on a plugin half (#206): the controller, found by the app
 * (`readAloudOf`), a command that stops it, with no default hotkey, and on a
 * phone a pause when Obsidian goes to the background, keeping the place.
 * Called from `installVoice`; everything is undone on unload.
 */

import { Platform, type Plugin } from 'obsidian';
import type { VoiceService } from '../voice/service';
import { provideReadAloud, ReadAloud } from './controller';

export function installReadAloud(plugin: Plugin, voice: VoiceService): ReadAloud {
	const app = plugin.app;
	const reader = new ReadAloud(voice);
	provideReadAloud(app, reader);
	plugin.register(() => {
		provideReadAloud(app, null);
		reader.dispose();
	});
	plugin.addCommand({
		id: 'stop-reading-aloud',
		name: 'Stop reading aloud',
		checkCallback: (checking) => {
			if (!reader.reading) return false;
			if (!checking) reader.stop();
			return true;
		},
	});
	if (Platform.isMobile) {
		plugin.registerDomEvent(document, 'visibilitychange', () => {
			if (document.visibilityState === 'hidden') reader.pause();
		});
	}
	return reader;
}
