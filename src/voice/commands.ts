/**
 * The dictation commands (#196, #204): "Start or stop dictation" and
 * "Cancel dictation", one pair for every surface, with no default hotkeys.
 *
 * Start or stop acts where it makes sense:
 *
 * 1. a take running or waiting anywhere is stopped (or, while its
 *    microphone starts, cancelled; a kept one is transcribed), wherever
 *    focus is now;
 * 2. else the prompt box that has focus, or whose view is active;
 * 3. else the active note in editing view.
 *
 * Plain commands with the mic icon, not editor commands, so the hotkey
 * stops a take while focus is elsewhere, and a phone can put Start or stop
 * in its mobile toolbar or make it the pull-down Quick Action.
 */

import { ItemView, type App, type Plugin } from 'obsidian';
import type { VoiceService, VoiceSurface } from './service';

/** Where focus and the active view are, as the command reads them. */
export interface FocusContext {
	/** The focused element, or null. */
	focused: Element | null;
	/** The active view's container, or null. */
	activeView: HTMLElement | null;
}

/**
 * The surface the command acts on: the one with a take, then the one
 * holding focus, then the one in the active view; null leaves it to the
 * notes.
 */
export function pickSurface(surfaces: readonly VoiceSurface[], context: FocusContext): VoiceSurface | null {
	const running = surfaces.find((surface) => surface.busy());
	if (running) return running;
	const { focused, activeView } = context;
	const rooted = surfaces.map((surface) => ({ surface, root: surface.focusRoot() }));
	const hasFocus = rooted.find(({ root }) => root !== null && focused !== null && root.contains(focused));
	if (hasFocus) return hasFocus.surface;
	const inView = rooted.find(({ root }) => root !== null && activeView !== null && activeView.contains(root));
	return inView?.surface ?? null;
}

function focusContext(app: App): FocusContext {
	const view = app.workspace.getActiveViewOfType(ItemView);
	const doc = view?.containerEl.ownerDocument ?? (typeof document === 'undefined' ? null : document);
	return { focused: doc?.activeElement ?? null, activeView: view?.containerEl ?? null };
}

/** Adds the two commands; `notes` is where a take starts when no prompt box claims it. */
export function installDictationCommands(plugin: Plugin, voice: VoiceService, notes: VoiceSurface): void {
	plugin.addCommand({
		id: 'toggle-dictation',
		name: 'Start or stop dictation',
		icon: 'mic',
		callback: () => {
			const surfaces = voice.surfaces().filter((surface) => surface !== notes);
			const surface = notes.busy() ? notes : (pickSurface(surfaces, focusContext(plugin.app)) ?? notes);
			surface.toggle();
		},
	});
	plugin.addCommand({
		id: 'cancel-dictation',
		name: 'Cancel dictation',
		icon: 'mic-off',
		checkCallback: (checking) => {
			const running = voice.surfaces().find((surface) => surface.busy());
			if (!running) return false;
			if (!checking) running.cancel();
			return true;
		},
	});
}
