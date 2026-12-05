/**
 * The settings tab's runtime list is read when its definitions are, so a
 * change to the set of runtimes or to the active one made outside the tab
 * (the Get started flow, the agent list's switcher, the Switch runtime
 * command) calls the tab's `update()`: without it the list has no row for
 * the new runtime and no Active mark (#178, review finding 1).
 *
 * The switch itself is `ListRuntime`'s (its order is in `listRuntime.test.ts`);
 * here it runs with the plugin's own hooks for what stays the plugin's: the
 * device's choice and the settings tab. The plugin is built with
 * `Object.create`, as a real construction would start a connection.
 */

import { describe, expect, it } from 'vitest';
import { fakeLocalStorage } from './fixtures/localStorage';
import { listRuntimeRig } from './fixtures/listRuntime';
import HerdrPlugin from '../src/main';
import type { ListRuntimeHooks } from '../src/runtime/listRuntime';
import { defaultLocalRuntime, newRuntime } from '../src/runtimes';

function plugin(): { plugin: HerdrPlugin; calls: string[]; device: ReturnType<typeof fakeLocalStorage> } {
	const calls: string[] = [];
	const device = fakeLocalStorage();
	const plugin = Object.create(HerdrPlugin.prototype) as HerdrPlugin;
	const loose = plugin as unknown as Record<string, unknown>;
	const other = newRuntime('herdr', 'ssh', ['local']);
	loose.app = device;
	loose.settings = { runtimes: [defaultLocalRuntime(), other], activeRuntime: 'local' };
	loose.saveSettings = async () => {
		calls.push('save');
	};
	loose.refreshRuntimes = () => calls.push('refreshRuntimes');
	loose.settingTab = { update: () => calls.push('update') };
	return { plugin, calls, device };
}

describe('the settings tab follows runtime changes made outside it', () => {
	it('is updated when the active runtime changes, before the reconnect', async () => {
		const { plugin: p, calls, device } = plugin();
		const hooks = (p as unknown as { listRuntimeHooks(): ListRuntimeHooks }).listRuntimeHooks();
		const { runtime, settings, clients } = listRuntimeRig({
			runtimes: p.settings.runtimes,
			log: calls,
			hooks: { saveDeviceChoice: (id) => hooks.saveDeviceChoice(id), updateSettingsTab: () => hooks.updateSettingsTab() },
		});
		const id = settings.runtimes[1]!.id;
		await runtime.switchRuntime(id);
		expect(settings.activeRuntime).toBe(id);
		// The choice is this device's own (ADR-0012), kept outside `data.json`.
		expect(device.store.get('gjetr-active-runtime')).toBe(id);
		// The tab redraws after the save, and before the reconnect published.
		const update = calls.indexOf('update');
		expect(update).toBeGreaterThan(calls.indexOf('save'));
		expect(update).toBeLessThan(calls.indexOf(`wire ${id}`));
		expect(clients).toHaveLength(1);
	});

	it('is updated when Get started adds a runtime', async () => {
		const { plugin: p, calls } = plugin();
		const host = (p as unknown as { getStartedHost(): { addRuntime(runtime: unknown): Promise<void> } }).getStartedHost();
		const added = newRuntime('claude', 'local', p.settings.runtimes.map((runtime) => runtime.id));
		await host.addRuntime(added);
		expect(p.settings.runtimes.at(-1)).toBe(added);
		expect(calls).toEqual(['save', 'refreshRuntimes', 'update']);
	});
});
