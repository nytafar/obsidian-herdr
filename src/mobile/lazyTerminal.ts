/**
 * The terminal surface, evaluated on first use (survey backlog 14).
 *
 * The terminal tab pulls in the desktop's terminal lifecycle, the hc attach
 * session, the WebSocket transport and the xterm.js renderer. A phone that
 * opens only native views never needs any of it, so the mobile half reaches
 * the module through a `require` in the factory: esbuild wraps a module
 * reached that way in an init function that runs on the first call, as it
 * does for the two halves in `src/entry.ts`. xterm.js itself is a further
 * step down: the renderer's own `import()` evaluates it when a terminal
 * first mounts.
 *
 * `tests/bundle.test.ts` checks the built bundle: loading the mobile half
 * evaluates neither this surface nor the renderer.
 */
import type { SessionSurfaceFactory } from './sessionView';

type TerminalSurfaceModule = typeof import('./terminalSurface');

let loaded: TerminalSurfaceModule | null = null;

export const createTerminalSurface: SessionSurfaceFactory = (context) => {
	// eslint-disable-next-line @typescript-eslint/no-require-imports -- the lazy, synchronous load described above
	loaded ??= require('./terminalSurface') as TerminalSurfaceModule;
	return loaded.createTerminalSurface(context);
};
