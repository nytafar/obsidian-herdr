/**
 * The terminal of an agent on mobile. A placeholder until it is built: the
 * shell in `sessionView.ts` mounts whatever this factory returns.
 */
import type { SessionSurfaceFactory } from './sessionView';

export const createTerminalSurface: SessionSurfaceFactory = () => ({
	mount(container) {
		container.createDiv({
			cls: 'herdr-mobile-session-empty',
			text: 'The terminal is not built for mobile yet.',
		});
	},
	unmount() {},
});
