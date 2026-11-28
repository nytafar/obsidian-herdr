/**
 * Node's built-ins for a module both halves load but that needs one only for
 * work the desktop half does (ADR-0012): this machine's home folder, its
 * Claude command files, a pasted image written to its temp folder.
 *
 * A static `import … from 'node:os'` is a `require` that runs when the module
 * loads, which Obsidian mobile cannot do. These run on first use instead, and
 * mobile never uses them. Anything mobile does use stays off Node altogether
 * (`./hostTimers.ts`, `./posixPath.ts`).
 *
 * `tests/bundle.test.ts` loads the built bundle as mobile under a `require`
 * that throws, which is what holds that line.
 */

/* eslint-disable @typescript-eslint/no-require-imports -- each is required on first use, as described above */

export function nodeOs(): typeof import('node:os') {
	return require('node:os') as typeof import('node:os');
}

export function nodePath(): typeof import('node:path') {
	return require('node:path') as typeof import('node:path');
}

export function nodeFs(): typeof import('node:fs') {
	return require('node:fs') as typeof import('node:fs');
}

export function nodeFsPromises(): typeof import('node:fs/promises') {
	return require('node:fs/promises') as typeof import('node:fs/promises');
}

export function nodeCrypto(): typeof import('node:crypto') {
	return require('node:crypto') as typeof import('node:crypto');
}
/* eslint-enable @typescript-eslint/no-require-imports -- the end of the on-demand requires */
