/**
 * "Is the core Windows?" on an SSH herdr-core (0.11.0): asked once in the
 * background as the connection is primed, so the first agent start goes
 * straight to `terminal.run` instead of waiting on a `machine.exec` first.
 */

import { describe, expect, it } from 'vitest';
import { ConnectionCoordinator, endpointOf, type Connection } from '../src/connection';
import { createHerdrCoreKind } from '../src/runtime/herdrCoreKind';
import { newRuntime, type RuntimeConfig } from '../src/runtimes';
import { DEFAULT_SETTINGS } from '../src/settings';
import type { ActionHost } from '../src/actions';
import type { HcActions } from '../src/hc/actions';
import { fakeSpawner, settle } from './fixtures/fakeHc';
import type { HcTimers } from '../src/hc/client';

/** Timers that never fire: nothing here waits on one. */
const idleTimers: HcTimers = { set: () => 0, clear: () => undefined };

const XL: RuntimeConfig = {
	...newRuntime('herdr-core', 'ssh', [], () => 0.5),
	host: 'xl',
	remoteVaultPath: '/home/lasse/hvelv',
};

async function connected(runtime: RuntimeConfig, os: string) {
	const { spawn, cores } = fakeSpawner((core) => {
		core.handlers.set('events.subscribe', () => ({ seq: 1, channel: 1, terminals: [] }));
		core.handlers.set('doc.get', () => ({ value: { spaces: [] }, version: 1 }));
		core.handlers.set('machine.exec', () => ({ code: 0, stdout: btoa(os) }));
		core.handlers.set('terminal.run', () => ({ address: 't5', name: 'hvelv' }));
	});
	let current: Connection | null = null;
	const kind = createHerdrCoreKind({
		extraPath: () => '',
		spawnEnv: () => ({}),
		vaultPath: () => '/home/lasse/hvelv',
		vaultName: () => 'hvelv',
		onMismatch: () => undefined,
		currentScope: () => current?.scope ?? null,
		spawn,
		timers: idleTimers,
	});
	const driver = kind.connection;
	if (!driver) throw new Error('driver');
	const coordinator = new ConnectionCoordinator({
		endpoint: () => endpointOf(runtime),
		driver: () => driver,
		notice: () => undefined,
		errorChanged: () => undefined,
		onReplaced: () => {
			current = coordinator.current;
		},
		onPrimed: () => undefined,
	});
	await coordinator.connect();
	for (let tick = 0; tick < 4; tick++) await settle();
	// The Windows question only: a Linux desktop also asks the managed Codex preflight of an SSH core.
	const execs = () =>
		(cores[0]?.calls ?? []).filter((call) => call.method === 'machine.exec' && (call.params as { line?: unknown } | undefined)?.line === 'echo %OS%');
	const client = coordinator.current?.client;
	if (!client) throw new Error('not connected');
	const request = <T,>(method: string, params: unknown) => client.request<T>(method, params);
	const host: ActionHost = {
		settings: () => ({ ...DEFAULT_SETTINGS, openTerminalAfterStart: false }),
		runtime: () => runtime,
		workspaceId: () => null,
		request,
		connection: () => request,
		takenAgentNames: () => new Set(),
		agentPanes: () => [],
		vaultName: () => 'hvelv',
		notice: () => undefined,
		openTerminal: () => Promise.resolve(),
		detachTerminalLeaves: () => undefined,
		forgetPane: () => undefined,
		sleep: () => Promise.resolve(),
		now: () => 0,
	};
	const actions = kind.createActions?.(host) as HcActions;
	const runs = () => (cores[0]?.calls ?? []).filter((call) => call.method === 'terminal.run');
	return { coordinator, execs, actions, runs };
}

describe('the Windows question on an SSH core', () => {
	it('is asked while the connection is primed, once', async () => {
		const { coordinator, execs } = await connected(XL, 'Windows_NT\r\n');
		expect(execs()).toEqual([{ method: 'machine.exec', params: { line: 'echo %OS%', timeout: 5 } }]);
		coordinator.dispose();
	});

	it('is not asked again by the first agent start, which uses the answer', async () => {
		const { coordinator, execs, actions, runs } = await connected(XL, 'Windows_NT\r\n');
		await actions.startAgentHere('/home/lasse/hvelv');
		expect(execs()).toHaveLength(1);
		expect((runs()[0]?.params.argv as string[] | undefined)?.[0]).toBe('powershell.exe');
		coordinator.dispose();
	});

	it('gives a POSIX core its shell line', async () => {
		const { coordinator, execs, actions, runs } = await connected(XL, '%OS%\n');
		await actions.startAgentHere('/home/lasse/hvelv');
		expect(execs()).toHaveLength(1);
		expect(typeof runs()[0]?.params.line).toBe('string');
		coordinator.dispose();
	});
});
