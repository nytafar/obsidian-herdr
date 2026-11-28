/**
 * The native view of an agent on mobile. A placeholder until it is built: the
 * shell in `sessionView.ts` mounts whatever this factory returns.
 */
import type { SessionSurfaceFactory } from './sessionView';

export const createNativeSurface: SessionSurfaceFactory = () => ({
	mount(container) {
		container.createDiv({
			cls: 'herdr-mobile-session-empty',
			text: 'The native view is not built for mobile yet.',
		});
	},
	unmount() {},
});
