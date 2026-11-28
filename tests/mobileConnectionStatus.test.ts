/**
 * The connection strip in the native tab on mobile (survey UX item 2): what
 * it says while the connection is not up, and that the view draws and
 * clears it as the connection moves.
 */
import { describe, expect, it, vi } from 'vitest';
import type { App } from 'obsidian';
import { tabConnectionStatus, type TabConnectionStatus } from '../src/mobile/connectionStatus';
import { MobileNativeSurface, type ConnectionNative } from '../src/mobile/nativeSurface';
import { hostEl } from './fixtures/dom';

describe('tabConnectionStatus', () => {
	it('says nothing while connected', () => {
		expect(tabConnectionStatus({ state: 'connected', error: null, connectedOnce: true })).toBeNull();
	});

	it('says a drop is a reconnect, with the reason, once it was up', () => {
		expect(
			tabConnectionStatus({ state: 'reconnecting', error: new Error('socket closed'), connectedOnce: true }),
		).toEqual({ text: 'Reconnecting… What is shown may be out of date.', detail: 'socket closed', reconnect: true });
	});

	it('says it is not connected when it never was and the dial failed', () => {
		expect(tabConnectionStatus({ state: 'reconnecting', error: new Error('refused'), connectedOnce: false })).toEqual({
			text: 'Not connected.',
			detail: 'refused',
			reconnect: true,
		});
	});

	it('says it is connecting on the first dial', () => {
		expect(tabConnectionStatus({ state: 'connecting', error: null, connectedOnce: false })).toEqual({
			text: 'Connecting…',
			detail: null,
			reconnect: false,
		});
	});
});

/** A watcher that never has a session, so the surface only shows its message. */
function stubNative(): ConnectionNative {
	return {
		watcher: {
			unavailable: () => 'no session here',
			onAvailability: () => () => undefined,
			onMembership: () => () => undefined,
		},
		models: {},
	} as unknown as ConnectionNative;
}

describe('the native tab’s connection strip', () => {
	it('shows the status with Reconnect while down, and clears it once up', () => {
		let status: TabConnectionStatus | null = null;
		const listeners = new Set<() => void>();
		const reconnect = vi.fn();
		const { el, host } = hostEl();
		const surface = new MobileNativeSurface({
			app: {} as App,
			paneId: 't1',
			endpointId: 'r1',
			native: stubNative(),
			remoteVaultPath: () => '',
			cwd: () => '',
			sender: { send: () => Promise.resolve() },
			keySender: { sendKeys: () => Promise.resolve() },
			showTerminal: () => undefined,
			leaf: () => null,
			notify: () => undefined,
			connection: {
				status: () => status,
				onChange: (listener) => {
					listeners.add(listener);
					return () => listeners.delete(listener);
				},
				reconnect,
			},
		});
		surface.mount(host);
		const strip = el.find('herdr-mobile-native-status');
		expect(strip.textContent).toBe('');

		status = { text: 'Reconnecting…', detail: 'socket closed', reconnect: true };
		for (const listener of listeners) listener();
		expect(strip.textContent).toContain('Reconnecting…');
		expect(strip.textContent).toContain('socket closed');
		strip.find('herdr-mobile-terminal-reconnect').dispatch('click');
		expect(reconnect).toHaveBeenCalledOnce();

		status = null;
		for (const listener of listeners) listener();
		expect(strip.textContent).toBe('');

		surface.unmount();
		expect(listeners.size).toBe(0);
	});
});
