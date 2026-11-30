/**
 * Timers for the hc protocol code, which runs under plain node in the unit
 * tests and in a browser on mobile (ADR-0012): no `window` in the one, no
 * `node:timers` in the other, so the host's global timers. `src/timers.ts`
 * stays the desktop process-side modules' choice.
 */

export type PortableTimer = ReturnType<typeof setTimeout>;

export function setPortableTimer(handler: () => void, ms?: number): PortableTimer {
	return setTimeout(handler, ms);
}

export function clearPortableTimer(timer: PortableTimer | null | undefined): void {
	clearTimeout(timer ?? undefined);
}
