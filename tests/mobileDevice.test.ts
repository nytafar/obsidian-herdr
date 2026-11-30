/**
 * What a device keeps for itself in mobile mode (ADR-0012): here, how often
 * each `/` command was picked.
 */
import type { App } from 'obsidian';
import { describe, expect, it } from 'vitest';
import { deviceCommandUsage, saveDeviceCommandUsed } from '../src/mobile/device';
import { fakeLocalStorage } from './fixtures/localStorage';

describe('the command usage', () => {
	it('is counted on this device, and a stored value that is not a usage map reads as none', () => {
		const device = fakeLocalStorage({ 'gjetr-command-usage': 'junk' });
		const app = device as unknown as App;
		expect(deviceCommandUsage(app)).toEqual({});
		saveDeviceCommandUsed(app, 'review');
		saveDeviceCommandUsed(app, 'review');
		saveDeviceCommandUsed(app, 'clear');
		expect(deviceCommandUsage(app)).toEqual({ review: 2, clear: 1 });
		expect([...device.store.keys()]).toEqual(['gjetr-command-usage']);
	});
});
