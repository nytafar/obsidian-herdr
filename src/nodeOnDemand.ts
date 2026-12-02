/**
 * Node's built-ins, for every module that needs one (ADR-0012): the desktop
 * half, and the modules both halves load that need Node only for work the
 * desktop half does (this machine's home folder, its Claude command files, a
 * pasted image written to its temp folder).
 *
 * A static `import … from 'node:os'` is a `require` that runs when the module
 * loads, which Obsidian mobile cannot do. These run on first use instead, and
 * mobile never uses them. Anything mobile does use stays off Node altogether
 * (`./hostTimers.ts`, `./posixPath.ts`).
 *
 * Each accessor opens with the `Platform.isDesktop` guard Obsidian's community
 * review accepts around a Node `require` (`obsidianmd/no-nodejs-modules`), so
 * this file is the one place in `src/` that names a Node module at run time.
 * Types come from `import('node:x').T` queries, which load nothing.
 *
 * `tests/bundle.test.ts` loads the built bundle as mobile under a `require`
 * that throws, which is what holds that line.
 */

import { Platform } from 'obsidian';

/* eslint-disable @typescript-eslint/no-require-imports -- each is required on first use, as described above */

function desktopOnly(name: string): Error {
	return new Error(`${name} is only available on desktop`);
}

export function nodeOs(): typeof import('node:os') {
	if (!Platform.isDesktop) throw desktopOnly('node:os');
	return require('node:os') as typeof import('node:os');
}

export function nodePath(): typeof import('node:path') {
	if (!Platform.isDesktop) throw desktopOnly('node:path');
	return require('node:path') as typeof import('node:path');
}

export function nodeFs(): typeof import('node:fs') {
	if (!Platform.isDesktop) throw desktopOnly('node:fs');
	return require('node:fs') as typeof import('node:fs');
}

export function nodeFsPromises(): typeof import('node:fs/promises') {
	if (!Platform.isDesktop) throw desktopOnly('node:fs/promises');
	return require('node:fs/promises') as typeof import('node:fs/promises');
}

export function nodeCrypto(): typeof import('node:crypto') {
	if (!Platform.isDesktop) throw desktopOnly('node:crypto');
	return require('node:crypto') as typeof import('node:crypto');
}

export function nodeChildProcess(): typeof import('node:child_process') {
	if (!Platform.isDesktop) throw desktopOnly('node:child_process');
	return require('node:child_process') as typeof import('node:child_process');
}

export function nodeNet(): typeof import('node:net') {
	if (!Platform.isDesktop) throw desktopOnly('node:net');
	return require('node:net') as typeof import('node:net');
}

export function nodeTimers(): typeof import('node:timers') {
	if (!Platform.isDesktop) throw desktopOnly('node:timers');
	return require('node:timers') as typeof import('node:timers');
}
/* eslint-enable @typescript-eslint/no-require-imports -- the end of the on-demand requires */

/** What macOS says about this app's use of a capture device. */
export type MediaAccessStatus = 'not-determined' | 'granted' | 'denied' | 'restricted' | 'unknown';

/** Electron's `systemPreferences` for the microphone, where the desktop app exposes it. */
export interface MicrophoneAccess {
	getMediaAccessStatus(mediaType: 'microphone'): MediaAccessStatus;
	askForMediaAccess(mediaType: 'microphone'): Promise<boolean>;
}

/**
 * macOS's microphone access for Obsidian, through `electron.remote`, as
 * Obsidian's own audio recorder reaches it. Null off desktop, or where the
 * app does not expose it.
 */
export function electronMicrophoneAccess(): MicrophoneAccess | null {
	if (!Platform.isDesktop) return null;
	try {
		// eslint-disable-next-line @typescript-eslint/no-require-imports -- required on first use, desktop only, as above
		const electron = require('electron') as { remote?: { systemPreferences?: Partial<MicrophoneAccess> } };
		const prefs = electron.remote?.systemPreferences;
		return prefs?.getMediaAccessStatus && prefs.askForMediaAccess ? (prefs as MicrophoneAccess) : null;
	} catch {
		return null;
	}
}
