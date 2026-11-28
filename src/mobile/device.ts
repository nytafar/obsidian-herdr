/**
 * What this device alone knows about reaching a runtime (ADR-0012): the relay
 * address per runtime, and how often each `/` command was picked. Kept with Obsidian's per-vault local storage, never in
 * `data.json`, which a vault sync carries to other devices. Which runtime is
 * active here is in `src/deviceState.ts`, shared with desktop.
 */
import type { App } from 'obsidian';
import { normalizeCommandUsage, withCommandUsed } from '../native/commandCatalog';

const RELAY_KEY = 'gjetr-relay:';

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

const COMMAND_USAGE_KEY = 'gjetr-command-usage';

/**
 * How often each `/` command was picked on this device (#149). Desktop counts
 * in `data.json`, which mobile never writes, so a phone ranks by its own picks
 * and starts from nothing.
 */
export function deviceCommandUsage(app: App): Record<string, number> {
	return normalizeCommandUsage(app.loadLocalStorage(COMMAND_USAGE_KEY));
}

/** One more pick of `name`, kept on this device. */
export function saveDeviceCommandUsed(app: App, name: string): void {
	app.saveLocalStorage(COMMAND_USAGE_KEY, withCommandUsed(deviceCommandUsage(app), name));
}
