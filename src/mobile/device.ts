/**
 * What this device alone knows (ADR-0012): the relay address per runtime, and
 * which runtime is active here. Kept with Obsidian's per-vault local storage,
 * never in `data.json`, which a vault sync carries to other devices.
 */
import type { App } from 'obsidian';

const RELAY_KEY = 'gjetr-relay:';
const ACTIVE_RUNTIME_KEY = 'gjetr-active-runtime';

function storedString(app: App, key: string): string {
	const value: unknown = app.loadLocalStorage(key);
	return typeof value === 'string' ? value : '';
}

/** The relay address the user gave for a runtime on this device; empty when none. */
export function relayAddress(app: App, runtimeId: string): string {
	return storedString(app, RELAY_KEY + runtimeId);
}

export function saveRelayAddress(app: App, runtimeId: string, address: string): void {
	const trimmed = address.trim();
	app.saveLocalStorage(RELAY_KEY + runtimeId, trimmed.length > 0 ? trimmed : null);
}

/** The runtime chosen on this device; empty until one is. */
export function deviceActiveRuntime(app: App): string {
	return storedString(app, ACTIVE_RUNTIME_KEY);
}

export function saveDeviceActiveRuntime(app: App, runtimeId: string): void {
	app.saveLocalStorage(ACTIVE_RUNTIME_KEY, runtimeId.length > 0 ? runtimeId : null);
}

/**
 * The WebSocket URL for a relay address as typed: `wss://` and `ws://` as they
 * are, `https://` and `http://` (what `tailscale serve` prints) mapped to
 * them, and a bare `host:port/path` taken as `wss://`. Null when it is not a
 * URL at all.
 */
export function relayUrl(address: string): string | null {
	const trimmed = address.trim();
	if (trimmed.length === 0) return null;
	const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `wss://${trimmed}`;
	let url: URL;
	try {
		url = new URL(withScheme);
	} catch {
		return null;
	}
	if (url.protocol === 'https:') url.protocol = 'wss:';
	else if (url.protocol === 'http:') url.protocol = 'ws:';
	if (url.protocol !== 'wss:' && url.protocol !== 'ws:') return null;
	return url.toString();
}
