/**
 * The desktop's liveness edges (`src/runtime/wake.ts`): window focus,
 * visibility and the network coming back ask each kind to check its line,
 * at most every 10 s, and herdr-core's kind checks its runtime connection
 * and its terminal links then.
 */
import { describe, expect, it } from 'vitest';
import { WAKE_THROTTLE_MS, WakeThrottle } from '../src/runtime/wake';
import { createHerdrCoreKind } from '../src/runtime/herdrCoreKind';
import { HcClient, type HcTimers } from '../src/hc/client';
import { newRuntime } from '../src/runtimes';
import { endpointOf } from '../src/connection';
import { fakeSpawner, manualTimers, settle } from './fixtures/fakeHc';

describe('WakeThrottle', () => {
	it('wakes on the first edge, then at most once per throttle window, and always when the network is back', () => {
		let clock = 0;
		let woke = 0;
		const throttle = new WakeThrottle(
			() => woke++,
			() => clock,
		);
		throttle.poke();
		throttle.poke();
		expect(woke).toBe(1);
		clock += WAKE_THROTTLE_MS - 1;
		throttle.poke();
		expect(woke).toBe(1);
		throttle.poke(true);
		expect(woke).toBe(2);
		clock += WAKE_THROTTLE_MS;
		throttle.poke();
		expect(woke).toBe(3);
	});
});

describe('the herdr-core kind on wake', () => {
	it('asks the runtime’s connection and every terminal link whether they still answer', async () => {
		const { spawn, cores } = fakeSpawner((core) => {
			core.handlers.set('server.status', () => ({}));
			core.handlers.set('events.subscribe', () => ({ seq: 1, channel: 1, terminals: [] }));
			core.handlers.set('terminal.attach', (_params, c, id) =>
				c.rpcFrame({ jsonrpc: '2.0', id, result: { channel: 2, terminal: { address: 't1', cols: 80, rows: 24 } } }),
			);
		});
		const { timers } = manualTimers();
		const clientTimers: HcTimers = {
			set: (callback, ms) => timers.setTimeout(callback, ms),
			clear: (handle) => timers.clearTimeout(handle),
		};
		const kind = createHerdrCoreKind({
			extraPath: () => '',
			spawnEnv: () => ({}),
			vaultPath: () => '/v',
			vaultName: () => 'v',
			onMismatch: () => undefined,
			currentScope: () => null,
			spawn,
			timers: clientTimers,
		});
		const runtime = { ...newRuntime('herdr-core', 'ssh', []), host: 'box' };
		const session = kind.createTerminalSession({ target: 't1', mode: 'observe', cols: 80, rows: 24 }, endpointOf(runtime));
		session.start();
		await settle();
		const client = new HcClient({ argv: ['hc', 'connect'], spawn, timers: clientTimers });
		client.subscribe();
		await settle();
		kind.wake?.({ client } as never);
		await settle();
		// The link (the first process) and the runtime's connection (the second) were both asked.
		expect(cores[0]?.calls.map((call) => call.method)).toContain('server.status');
		expect(cores[1]?.calls.map((call) => call.method)).toContain('server.status');
		client.dispose();
		await kind.dispose?.();
	});
});
