/**
 * The timers the modules both halves load run on (ADR-0012,
 * `src/hostTimers.ts`): the host's global timers until `src/timers.ts` loads,
 * Node's own after, which is what keeps desktop timing as it did.
 *
 * Fake timers replace the global `setTimeout` and not `node:timers`' export,
 * which is how the two are told apart here.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
	vi.useRealTimers();
});

describe('host timers', () => {
	it('run on the global timers until the desktop timers load, then on those', async () => {
		const host = await import('../src/hostTimers');
		vi.useFakeTimers();
		const fired: string[] = [];
		host.setTimer(() => fired.push('global'), 10);
		vi.advanceTimersByTime(10);
		expect(fired).toEqual(['global']);

		await import('../src/timers');
		const timer = host.setTimer(() => fired.push('node'), 10);
		vi.advanceTimersByTime(10);
		// Node's timer is not the faked global, so the fake clock moved nothing.
		expect(fired).toEqual(['global']);
		host.clearTimer(timer);
		vi.useRealTimers();
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(fired).toEqual(['global']);
	});
});
