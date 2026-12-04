/**
 * When to ask the runtime whether its line is still alive: the window
 * gained focus, became visible, or the network came back. A dead SSH line
 * otherwise shows only after herdr-core's heartbeat window (50 s) or SSH's
 * own keepalive. The asking itself is each kind's (`RuntimeKindAdapter.wake`);
 * this only throttles the edges, which come in bursts (focus and
 * visibilitychange together, focus on every click back into the window).
 *
 * No Node and no DOM: the clock is injected, the plugin feeds the edges.
 */

/** At most one check per this long, except when the network came back. */
export const WAKE_THROTTLE_MS = 10_000;

export class WakeThrottle {
	private last: number | null = null;

	constructor(
		private readonly wake: () => void,
		private readonly now: () => number = () => Date.now(),
		private readonly minMs = WAKE_THROTTLE_MS,
	) {}

	/** An edge. `force`: the network came back, which is always worth a check. */
	poke(force = false): void {
		const at = this.now();
		if (!force && this.last !== null && at - this.last < this.minMs) return;
		this.last = at;
		this.wake();
	}
}
