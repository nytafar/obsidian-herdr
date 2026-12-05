/**
 * The runtime the agent list points at (`src/runtime/listRuntime.ts`), over
 * fake kinds and the real coordinator: the orders the plugin relies on (a
 * replaced connection, a primed one, a switch, unload), the endpoint it
 * would connect to, `scopeReady`, the action host's connection capture and
 * the status the settings tab and the status bar read.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunCommand } from '../src/herdr/ssh';
import { RECONNECT_DEBOUNCE_MS } from '../src/runtime/listRuntime';
import { defaultLocalRuntime, newRuntime, type RuntimeConfig } from '../src/runtimes';
import { listRuntimeRig } from './fixtures/listRuntime';

/** Lets every microtask and immediate queued so far run. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

const MAC: RuntimeConfig = {
	...newRuntime('herdr-core', 'ssh', ['local'], () => 0.25),
	id: 'rt-mac',
	name: 'Mac',
	host: 'lasse@mac',
	remoteVaultPath: '',
};
const XL: RuntimeConfig = {
	...newRuntime('herdr', 'ssh', ['local'], () => 0.5),
	id: 'rt-xl',
	name: 'xl',
	host: 'lasse@xl',
	remoteVaultPath: '/home/lasse/hvelv',
};

/** A vault search's runner, answering from a queue; an empty answer is "did not answer". */
function runner(answers: string[]): { run: RunCommand; calls: number } {
	const state = { calls: 0, run: (() => Promise.resolve('')) as RunCommand };
	state.run = () => {
		state.calls += 1;
		return Promise.resolve(answers.shift() ?? '');
	};
	return state;
}
const FOUND = (path: string) => `id ${path}\nend\n`;
/** A search that ran and found nothing. */
const NOT_FOUND = 'end\n';

beforeEach(() => {
	vi.stubGlobal('window', globalThis);
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe('a replaced connection', () => {
	it('syncs the endpoint caches before the scope listeners hear it, then the status bar', async () => {
		const { runtime, log } = listRuntimeRig();
		await runtime.reconnect();
		// The first connection's tab labels, built on first use.
		expect(runtime.endpoints.session('local')?.tabLabels).toBeDefined();
		runtime.onScopeReplaced(() => log.push('scope listener'));
		log.length = 0;
		await runtime.reconnect();
		expect(log).toEqual([
			// Retired: the old caches go first, then views rebind, then the bar.
			'labels of local disposed',
			'scope listener',
			'connection changed',
			'status bar',
			// Published: the plugin's half of the new scope, then the same order.
			'wire local',
			'scope listener',
			'connection changed',
			'status bar',
		]);
	});

	it('stops telling a listener once it unsubscribed', async () => {
		const { runtime } = listRuntimeRig();
		const heard: string[] = [];
		const stop = runtime.onScopeReplaced(() => heard.push('replaced'));
		await runtime.reconnect();
		stop();
		await runtime.reconnect();
		expect(heard).toEqual(['replaced']);
	});
});

describe('a primed connection', () => {
	it('starts the catalog probe, then redraws the status bar, then the lists', async () => {
		const { runtime, log, clients } = listRuntimeRig();
		await runtime.reconnect();
		expect(runtime.state).toBe('connecting');
		log.length = 0;
		clients[0]!.connected();
		await settle();
		expect(log).toEqual(['primed local', 'connection changed', 'status bar', 'list']);
		expect(runtime.state).toBe('connected');
	});
});

describe('a failed attempt', () => {
	it('repaints the lists and tells the connection listeners, with a notice', async () => {
		const { runtime, log, notices, kinds } = listRuntimeRig();
		(kinds.herdr as { unavailable: string | null }).unavailable = 'not in this build';
		const heard: string[] = [];
		runtime.statusSource().onChange(() => heard.push('changed'));
		await runtime.reconnect();
		expect(log).toEqual(['list', 'connection changed']);
		expect(heard).toEqual(['changed']);
		expect(notices).toEqual(['Gjetr: not in this build']);
		expect(runtime.state).toBe('not connected');
		expect(runtime.error).toBe('not in this build');
	});
});

describe('the endpoint the list points at', () => {
	it('is the active runtime’s while nothing is published, with the vault path a search found', async () => {
		const { run } = runner([FOUND('/Users/lasse/Vaults/hvelv')]);
		const { runtime, settings } = listRuntimeRig({ runtimes: [defaultLocalRuntime(), MAC], active: MAC.id, run });
		expect(runtime.current).toBeNull();
		expect(runtime.endpoint.id).toBe(MAC.id);
		expect(runtime.endpoint.runtime.remoteVaultPath).toBe('');
		await runtime.remoteVaults.check(MAC);
		expect(runtime.endpoint.runtime.remoteVaultPath).toBe('/Users/lasse/Vaults/hvelv');
		expect(runtime.vaultRoot()).toBe('/Users/lasse/Vaults/hvelv');
		// The settings keep their empty field.
		expect(settings.runtimes[1]!.remoteVaultPath).toBe('');
	});

	it('is the published connection’s snapshot once one is, whatever the settings say now', async () => {
		const { runtime, settings } = listRuntimeRig({ runtimes: [defaultLocalRuntime(), XL] });
		await runtime.reconnect();
		settings.activeRuntime = XL.id;
		expect(runtime.endpoint.id).toBe('local');
		expect(runtime.vaultRoot()).toBe('/home/lasse/hvelv');
		expect(runtime.capabilities()).toBe(runtime.kinds.herdr.capabilities);
	});

	it('is connected with the path the search found, and a search again that moves it reconnects', async () => {
		const { run } = runner([NOT_FOUND, FOUND('/a')]);
		const { runtime, clients } = listRuntimeRig({ runtimes: [defaultLocalRuntime(), MAC], active: MAC.id, run });
		await runtime.reconnect();
		expect(runtime.current?.endpoint.runtime.remoteVaultPath).toBe('');
		await runtime.searchRemoteVault(MAC.id);
		await settle();
		expect(clients).toHaveLength(2);
		expect(runtime.current?.endpoint.runtime.remoteVaultPath).toBe('/a');
	});
});

describe('a vault search the active runtime cannot use', () => {
	it('is said once, unless the settings tab shows it already', async () => {
		const { run } = runner([NOT_FOUND]);
		const { runtime, notices } = listRuntimeRig({ runtimes: [defaultLocalRuntime(), MAC], active: MAC.id, run });
		await runtime.remoteVaults.check(MAC);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toMatch(/^Gjetr: Mac: /);

		const shown = listRuntimeRig({
			runtimes: [defaultLocalRuntime(), MAC],
			active: MAC.id,
			run: runner([NOT_FOUND]).run,
			hooks: { settingsTabShown: () => true },
		});
		await shown.runtime.remoteVaults.check(MAC);
		expect(shown.notices).toEqual([]);
	});

	it('is not said after unload', async () => {
		const { run } = runner([NOT_FOUND]);
		const { runtime, notices } = listRuntimeRig({ runtimes: [defaultLocalRuntime(), MAC], active: MAC.id, run });
		runtime.dispose({ disconnected: () => undefined, kindsStopped: () => undefined });
		await runtime.remoteVaults.check(MAC);
		expect(notices).toEqual([]);
	});
});

describe('scopeReady', () => {
	it('answers true once the runtime is published with a resolved scope', async () => {
		const { runtime, scopes } = listRuntimeRig({ workspaceId: null });
		await runtime.reconnect();
		const ready = runtime.scopeReady('local', 5000);
		await new Promise((resolve) => setTimeout(resolve, 150));
		scopes[0]!.workspaceId = 'w1';
		expect(await ready).toBe(true);
	});

	it('answers false after the timeout', async () => {
		vi.useFakeTimers();
		const { runtime } = listRuntimeRig();
		const ready = runtime.scopeReady('rt-elsewhere', 1000);
		await vi.advanceTimersByTimeAsync(1100);
		expect(await ready).toBe(false);
	});
});

describe('switching runtime', () => {
	it('saves the choice, redraws what names the runtimes and the settings tab, then reconnects', async () => {
		const { runtime, settings, log, deviceChoices } = listRuntimeRig({ runtimes: [defaultLocalRuntime(), XL] });
		await runtime.switchRuntime(XL.id);
		expect(settings.activeRuntime).toBe(XL.id);
		// The choice is this device's own (ADR-0012), kept outside `data.json`.
		expect(deviceChoices).toEqual([XL.id]);
		expect(log).toEqual([
			'device choice',
			'save',
			'herdr registry changed',
			'herdr-core registry changed',
			'claude registry changed',
			`retain local,${XL.id}`,
			'list',
			'connection changed',
			'status bar',
			'settings tab',
			// The reconnect: a typed vault path is checked beside it (#124)…
			'connection changed',
			// …and the connection is published on the runtime just chosen.
			`wire ${XL.id}`,
			'connection changed',
			'status bar',
		]);
		expect(runtime.current?.endpoint.id).toBe(XL.id);
	});

	it('does nothing for a runtime that is not in the registry', async () => {
		const { runtime, settings, log } = listRuntimeRig();
		await runtime.switchRuntime('rt-gone');
		expect(settings.activeRuntime).toBe('local');
		expect(log).toEqual([]);
	});
});

describe('a connection setting changed', () => {
	it('reconnects once, after typing pauses', async () => {
		vi.useFakeTimers();
		const { runtime, clients } = listRuntimeRig();
		runtime.scheduleReconnect();
		await vi.advanceTimersByTimeAsync(RECONNECT_DEBOUNCE_MS - 100);
		runtime.scheduleReconnect();
		await vi.advanceTimersByTimeAsync(RECONNECT_DEBOUNCE_MS - 100);
		expect(clients).toHaveLength(0);
		await vi.advanceTimersByTimeAsync(200);
		expect(clients).toHaveLength(1);
	});
});

describe('the action host', () => {
	it('keeps the client a two-request action started on across a reconnect (PR #89)', async () => {
		const { runtime, clients } = listRuntimeRig();
		await runtime.reconnect();
		const host = runtime.actionHost();
		const send = host.connection();
		await runtime.reconnect();
		await send?.('pane.close', {});
		await host.request('pane.list', {});
		expect(clients[0]!.requests).toEqual(['pane.close']);
		expect(clients[1]!.requests).toEqual(['pane.list']);
	});

	it('has no connection and refuses a request while nothing is published', async () => {
		const host = listRuntimeRig().runtime.actionHost();
		expect(host.connection()).toBeNull();
		await expect(host.request('pane.list', {})).rejects.toThrow('not connected to herdr');
	});

	it('forgets a pane on the endpoint the action was aimed at, not the current scope', async () => {
		const { runtime, scopes } = listRuntimeRig({ runtimes: [defaultLocalRuntime(), XL] });
		await runtime.reconnect();
		const host = runtime.actionHost();
		host.forgetPane('w1:p1', XL.id);
		expect(scopes[0]!.forgotten).toEqual([]);
		host.forgetPane('w1:p1', 'local');
		expect(scopes[0]!.forgotten).toEqual(['w1:p1']);
	});

	it('builds one set of actions per kind, for the runtime the list points at', async () => {
		const { runtime, settings } = listRuntimeRig({ runtimes: [defaultLocalRuntime(), MAC] });
		const herdr = runtime.actions;
		expect(runtime.actions).toBe(herdr);
		settings.activeRuntime = MAC.id;
		expect((runtime.actions as unknown as { kind: string }).kind).toBe('herdr-core');
	});
});

describe('unload', () => {
	it('disconnects, runs the plugin’s part, stops the kinds and the resolver, then the plugin’s rest', async () => {
		vi.useFakeTimers();
		const { runtime, log, clients } = listRuntimeRig();
		await runtime.reconnect();
		expect(runtime.endpoints.session('local')?.tabLabels).toBeDefined();
		const heard: string[] = [];
		runtime.onScopeReplaced(() => heard.push('replaced'));
		runtime.scheduleReconnect();
		log.length = 0;
		runtime.dispose({
			disconnected: () => log.push('plugin: dictation, nudger, row cache'),
			kindsStopped: () => log.push('plugin: prompt queues, session models'),
		});
		expect(log).toEqual([
			'labels of local disposed',
			'connection changed',
			'status bar',
			'plugin: dictation, nudger, row cache',
			'herdr disposed',
			'herdr-core disposed',
			'claude disposed',
			'plugin: prompt queues, session models',
		]);
		// The retirement was heard; the pending reconnect never runs.
		expect(heard).toEqual(['replaced']);
		expect(clients[0]!.disposed).toBe(true);
		expect(vi.getTimerCount()).toBe(0);
	});
});

describe('the status (no reconnect after a rename)', () => {
	it('names the active runtime by its live name, not the connection’s snapshot', async () => {
		const { runtime, settings } = listRuntimeRig({ runtimes: [{ ...defaultLocalRuntime(), name: 'Old name' }, XL] });
		await runtime.reconnect();
		settings.runtimes[0] = { ...settings.runtimes[0]!, name: 'New name' };
		// Published, not yet primed, no error.
		const status = runtime.status();
		expect(runtime.endpoint.runtime.name).toBe('Old name');
		expect(status.runtime.name).toBe('New name');
		expect(status.state).toBe('connecting');
		expect(status.details).toEqual([{ text: 'herdr status of New name' }]);
		// The status bar too, and its runtime count.
		expect(runtime.statusBarFacts()).toMatchObject({ runtimeName: 'New name', runtimeCount: 2, panes: [] });
	});

	it('adds the remote vault line of an SSH runtime', async () => {
		const { run } = runner([FOUND('/Users/lasse/Vaults/hvelv')]);
		const { runtime } = listRuntimeRig({ runtimes: [defaultLocalRuntime(), MAC], active: MAC.id, run });
		await runtime.remoteVaults.check(MAC);
		expect(runtime.status().details).toEqual([
			{ text: 'herdr-core status of Mac' },
			{ text: 'Remote vault: found at /Users/lasse/Vaults/hvelv.', warning: false },
		]);
	});

	it('tells the connection listeners before the status bar redraws', () => {
		const { runtime, log } = listRuntimeRig();
		runtime.statusSource().onChange(() => log.push('settings status'));
		runtime.statusChanged();
		expect(log).toEqual(['connection changed', 'settings status', 'status bar']);
	});
});
