/**
 * The waiting rules of a broken Codex link (spec 0.12.0, §9.5), as pure
 * functions for the owner that opens the next epoch. No owner here: that is
 * later work.
 *
 * - A new connection after 1, 2 and 5 seconds, then every 15; `wake()` above
 *   cuts the wait short, as for hc.
 * - `-32001` ("Server overloaded; retry later"): a read is tried again with a
 *   growing wait; an intent that got it is `rejected` with `agent-refused`,
 *   and the user sends again. Never retried here.
 */

import { RpcCallError } from './rpc';

const RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000] as const;
const RECONNECT_STEADY_MS = 15_000;

/** The wait before reconnect attempt `attempt` (0 for the first after a break). */
export function reconnectDelayMs(attempt: number): number {
	return RECONNECT_DELAYS_MS[attempt] ?? RECONNECT_STEADY_MS;
}

/** The App Server's "Server overloaded; retry later". */
export const CODEX_OVERLOADED = -32001;

export function isOverloaded(error: unknown): boolean {
	return error instanceof RpcCallError && error.code === CODEX_OVERLOADED;
}

/** The wait before retry `attempt` of a read refused as overloaded: 0.5 s doubling, at most 8 s. */
export function overloadedRetryDelayMs(attempt: number): number {
	return Math.min(500 * 2 ** Math.max(0, attempt), 8_000);
}

/**
 * Runs a read, and runs it again while it is refused as overloaded, waiting
 * as {@link overloadedRetryDelayMs} says, up to `attempts` tries. Any other
 * failure, and the last overloaded one, is thrown as it came.
 *
 * Only for reads: an intent is sent once (B15).
 */
export async function retryOverloadedRead<T>(
	read: () => Promise<T>,
	wait: (ms: number) => Promise<void>,
	attempts = 5,
): Promise<T> {
	for (let attempt = 0; ; attempt++) {
		try {
			return await read();
		} catch (error) {
			if (!isOverloaded(error) || attempt + 1 >= attempts) throw error;
			await wait(overloadedRetryDelayMs(attempt));
		}
	}
}
