/**
 * The timers of the modules both halves load (ADR-0012): the session model,
 * the transcript sources, the pane gate, the screen answers. They were on
 * `./timers.ts`, Node's own timers, which a hidden desktop window does not
 * throttle; but that module needs `node:timers` at load, and Obsidian mobile
 * has no Node.
 *
 * So these modules time on whatever the half installed. `./timers.ts`
 * installs Node's timers when it loads, and the desktop half always loads it
 * (every runtime kind imports it), so desktop times exactly as before. The
 * mobile half never loads it and times on the host's global timers, which in
 * a WebView are the window's. Under plain node, in the unit tests, the two
 * are the same timers.
 */

import { clearPortableTimer, setPortableTimer, type PortableTimer } from './hc/portableTimers';

/** What a half installs: how to start a timer and how to stop one it started. */
export interface HostTimerImpl {
	set(handler: () => void, ms?: number): unknown;
	clear(timer: unknown): void;
}

declare const HOST_TIMER: unique symbol;
/** A timer started here; only {@link clearTimer} reads it. */
export type HostTimer = { readonly [HOST_TIMER]: true };

const GLOBAL_TIMERS: HostTimerImpl = {
	set: (handler, ms) => setPortableTimer(handler, ms),
	clear: (timer) => clearPortableTimer(timer as PortableTimer),
};

let installed: HostTimerImpl = GLOBAL_TIMERS;

/** Makes `impl` the timers of every module on this seam. `./timers.ts` calls it on load. */
export function useHostTimers(impl: HostTimerImpl): void {
	installed = impl;
}

export function setTimer(handler: () => void, ms?: number): HostTimer {
	return installed.set(handler, ms) as HostTimer;
}

export function clearTimer(timer: HostTimer | null | undefined): void {
	if (timer !== null && timer !== undefined) installed.clear(timer);
}
