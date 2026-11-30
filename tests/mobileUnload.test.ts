/**
 * The mobile half after unload (review of the relay line): work that was
 * still waiting when Obsidian unloaded the plugin (the settings read at
 * start) connects nothing for the instance that is gone.
 */
import { describe, expect, it, vi } from 'vitest';
import GjetrMobilePlugin from '../src/mobile/plugin';
import { fakeLocalStorage } from './fixtures/localStorage';

describe('the mobile plugin after unload', () => {
	it('does not connect when the settings read at start ends after unload', async () => {
		const plugin = new (GjetrMobilePlugin as unknown as new () => GjetrMobilePlugin)();
		let finish: (value: unknown) => void = () => undefined;
		Object.assign(plugin, {
			app: { ...fakeLocalStorage(), vault: { getName: () => 'hvelv' } },
			loadData: () => new Promise((resolve) => (finish = resolve)),
		});
		const inner = plugin as unknown as { start(): Promise<void>; connect(): void };
		const connect = vi.spyOn(inner, 'connect');
		const started = inner.start();
		plugin.onunload();
		finish(null);
		await started;
		expect(connect).not.toHaveBeenCalled();
	});
});
