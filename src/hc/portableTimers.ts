/**
 * Timers for the hc protocol code, which runs under plain node in the unit
 * tests and in a browser on mobile (ADR-0012): no `window` in the one, no
 * `node:timers` in the other, so the host's global timers. `src/timers.ts`
 * stays the desktop process-side modules' choice.
 *
 * Each call reads the global through a local binding, taken when the call
 * runs rather than when the module loads, so a timer installed later (a
 * test's fake clock) is the one used. Obsidian's `prefer-window-timers` asks
 * for `window.setTimeout`, which neither host here is sure to have.
 */

export type PortableTimer = ReturnType<typeof setTimeout>;

export function setPortableTimer(handler: () => void, ms?: number): PortableTimer {
	const hostSetTimeout = setTimeout;
	return hostSetTimeout(handler, ms);
}

export function clearPortableTimer(timer: PortableTimer | null | undefined): void {
	const hostClearTimeout = clearTimeout;
	hostClearTimeout(timer ?? undefined);
}
