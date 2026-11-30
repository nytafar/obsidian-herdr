/**
 * Timers for the process-side modules (`herdr/client.ts`, `herdr/ssh.ts`,
 * `bridge/terminalSession.ts`), which also run under plain node in the unit
 * tests, where there is no `window` to time on. They are Node's own timers,
 * which the desktop app has as well; nothing here touches the DOM, so popout
 * windows do not come into it.
 *
 * View code keeps using `window.setTimeout` directly: that is what the Obsidian
 * guideline about popout windows asks for.
 */

import { useHostTimers } from './hostTimers';
import { nodeTimers } from './nodeOnDemand';

type NodeTimer = ReturnType<typeof import('node:timers').setTimeout>;

// Node's own timers, taken once when this desktop-only module loads, so a
// later stand-in for the global `setTimeout` (a test's fake clock) leaves them be.
const { clearTimeout: nodeClearTimeout, setTimeout: nodeSetTimeout } = nodeTimers();

export function setTimer(handler: () => void, ms?: number): NodeTimer {
	return nodeSetTimeout(handler, ms);
}

export function clearTimer(timer: NodeTimer | null | undefined): void {
	nodeClearTimeout(timer ?? undefined);
}

// The modules both halves load time on `./hostTimers.ts`; loading this, which
// only the desktop half does, puts them on these same Node timers.
useHostTimers({
	set: (handler, ms) => setTimer(handler, ms),
	clear: (timer) => clearTimer(timer as NodeTimer),
});
