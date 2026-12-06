/**
 * A deadline for each call the managed agents make to herdr-core (spec
 * 0.12.0, §21.1): a core that goes on with its heartbeats but never answers
 * one call would otherwise hold a start in `starting` for good. A call past
 * its deadline rejects as a lost answer does; a late answer is dropped. The
 * connection is left as it is: its own liveness check ends it.
 */

import type { Requester } from '../actions';
import { clearTimer, setTimer } from '../hostTimers';
import { HcTimeoutError } from './connection';

/** How long a managed agent's call to herdr-core is waited for. */
export const MANAGED_CALL_MS = 15_000;

/** `send`, with each call rejected by {@link HcTimeoutError} once `deadline(method)` ms passed without its answer. */
export function withDeadline(send: Requester, deadline: (method: string) => number): Requester {
	return <T,>(method: string, params: unknown): Promise<T> => {
		const ms = deadline(method);
		return new Promise<T>((resolve, reject) => {
			const timer = setTimer(() => reject(new HcTimeoutError(method, ms)), ms);
			send<T>(method, params).then(
				(value) => {
					clearTimer(timer);
					resolve(value);
				},
				(error: unknown) => {
					clearTimer(timer);
					reject(error instanceof Error ? error : new Error(String(error)));
				},
			);
		});
	};
}
