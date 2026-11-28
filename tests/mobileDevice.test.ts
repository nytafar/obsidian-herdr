/**
 * What a device keeps for itself in mobile mode (ADR-0012): the relay address
 * as typed, turned into the WebSocket URL the connection opens.
 */
import type { App } from 'obsidian';
import { describe, expect, it } from 'vitest';
import {
	deviceCommandUsage,
	relayAddress,
	relayUrl,
	saveDeviceCommandUsed,
	saveRelayAddress,
} from '../src/mobile/device';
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

describe('relayUrl', () => {
	it('keeps a WebSocket URL as it is', () => {
		expect(relayUrl('wss://oma.example.ts.net:18765/secret')).toBe('wss://oma.example.ts.net:18765/secret');
		expect(relayUrl('ws://127.0.0.1:18765/hc')).toBe('ws://127.0.0.1:18765/hc');
	});

	it('maps the https address tailscale serve prints to wss, and http to ws', () => {
		expect(relayUrl('https://oma.example.ts.net:18765/secret')).toBe('wss://oma.example.ts.net:18765/secret');
		expect(relayUrl('http://127.0.0.1:18765/hc')).toBe('ws://127.0.0.1:18765/hc');
	});

	it('takes a bare host and path as wss', () => {
		expect(relayUrl('  oma.example.ts.net:18765/secret ')).toBe('wss://oma.example.ts.net:18765/secret');
	});

	it('refuses what is not a web address', () => {
		expect(relayUrl('')).toBeNull();
		expect(relayUrl('   ')).toBeNull();
		expect(relayUrl('ssh://oma')).toBeNull();
		expect(relayUrl('wss://')).toBeNull();
	});
});

describe('the relay address', () => {
	it('is kept per runtime on this device, trimmed, and removed when emptied', () => {
		const device = fakeLocalStorage();
		const app = device as unknown as App;
		expect(relayAddress(app, 'rt-1')).toBe('');
		saveRelayAddress(app, 'rt-1', '  wss://oma.example.ts.net:18765/secret ');
		expect(relayAddress(app, 'rt-1')).toBe('wss://oma.example.ts.net:18765/secret');
		expect(relayAddress(app, 'rt-2')).toBe('');
		saveRelayAddress(app, 'rt-1', ' ');
		expect(device.store.size).toBe(0);
	});
});
