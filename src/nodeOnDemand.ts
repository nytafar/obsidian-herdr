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
 * This module names no Node module and does not import `obsidian`: it asks
 * the host that was installed for the place the code runs in. In Obsidian
 * that is `./obsidianNode.ts`, which `src/entry.ts` loads before either half
 * and which holds the `Platform.isDesktop` guard around each `require`.
 * Outside Obsidian (a Node server that parses transcripts with this code) the
 * embedder installs its own with {@link useNodeHost}. With no host, every
 * accessor throws as it does on mobile.
 *
 * Types come from `import('node:x').T` queries, which load nothing.
 */

/** What macOS says about this app's use of a capture device. */
export type MediaAccessStatus = 'not-determined' | 'granted' | 'denied' | 'restricted' | 'unknown';

/** Electron's `systemPreferences` for the microphone, where the desktop app exposes it. */
export interface MicrophoneAccess {
	getMediaAccessStatus(mediaType: 'microphone'): MediaAccessStatus;
	askForMediaAccess(mediaType: 'microphone'): Promise<boolean>;
}

/**
 * Where Node's built-ins come from. Each accessor loads its module on first
 * use and throws where the place has none.
 */
export interface NodeHost {
	os(): typeof import('node:os');
	path(): typeof import('node:path');
	fs(): typeof import('node:fs');
	fsPromises(): typeof import('node:fs/promises');
	crypto(): typeof import('node:crypto');
	childProcess(): typeof import('node:child_process');
	net(): typeof import('node:net');
	timers(): typeof import('node:timers');
	/** macOS's microphone access for the app, or null where there is none to ask. */
	microphoneAccess?(): MicrophoneAccess | null;
}

let installed: NodeHost | null = null;

/**
 * Makes `host` the source of Node's built-ins for every module on this seam.
 * Returns the one it replaces, null for none.
 */
export function useNodeHost(host: NodeHost | null): NodeHost | null {
	const before = installed;
	installed = host;
	return before;
}

function host(name: string): NodeHost {
	if (!installed) throw new Error(`${name} is only available on desktop`);
	return installed;
}

export function nodeOs(): typeof import('node:os') {
	return host('node:os').os();
}

export function nodePath(): typeof import('node:path') {
	return host('node:path').path();
}

export function nodeFs(): typeof import('node:fs') {
	return host('node:fs').fs();
}

export function nodeFsPromises(): typeof import('node:fs/promises') {
	return host('node:fs/promises').fsPromises();
}

export function nodeCrypto(): typeof import('node:crypto') {
	return host('node:crypto').crypto();
}

export function nodeChildProcess(): typeof import('node:child_process') {
	return host('node:child_process').childProcess();
}

export function nodeNet(): typeof import('node:net') {
	return host('node:net').net();
}

export function nodeTimers(): typeof import('node:timers') {
	return host('node:timers').timers();
}

/**
 * macOS's microphone access for the app. Null off desktop, or where the app
 * does not expose it.
 */
export function electronMicrophoneAccess(): MicrophoneAccess | null {
	return installed?.microphoneAccess?.() ?? null;
}
