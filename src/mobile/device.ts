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

const VAULT_FOLDER_KEY = 'gjetr-host-vault:';

/**
 * The vault's folder on the host as this device was told it, for a runtime
 * that names none (the built-in one of a phone with no synced settings);
 * empty when none.
 */
export function hostVaultFolder(app: App, runtimeId: string): string {
	return storedString(app, VAULT_FOLDER_KEY + runtimeId);
}

export function saveHostVaultFolder(app: App, runtimeId: string, folder: string): void {
	const trimmed = folder.trim().replace(/\/+$/, '');
	app.saveLocalStorage(VAULT_FOLDER_KEY + runtimeId, trimmed.length > 0 ? trimmed : null);
}

/**
 * The runtime a connection is built with: the synced one, and where it names
 * no vault path on the host, the folder this device was given. Everything
 * downstream reads `remoteVaultPath` (starting here, note links, mentions).
 */
export function withHostVaultFolder<R extends { remoteVaultPath: string }>(runtime: R, folder: string): R {
	if (runtime.remoteVaultPath.trim() || !folder.trim()) return runtime;
	return { ...runtime, remoteVaultPath: folder.trim() };
}

const SPACE_KEY = 'gjetr-host-space:';

/**
 * The herdr-core space on the host as a pairing link named it (ADR-0015),
 * for a runtime that names none; empty when none.
 */
export function hostSpace(app: App, runtimeId: string): string {
	return storedString(app, SPACE_KEY + runtimeId);
}

export function saveHostSpace(app: App, runtimeId: string, space: string): void {
	const trimmed = space.trim();
	app.saveLocalStorage(SPACE_KEY + runtimeId, trimmed.length > 0 ? trimmed : null);
}

/** The runtime with this device's space, unless the runtime names its own. */
export function withHostSpace<R extends { workspace: string }>(runtime: R, space: string): R {
	if (runtime.workspace.trim() || !space.trim()) return runtime;
	return { ...runtime, workspace: space.trim() };
}

const LIST_KEY = 'gjetr-sheet-list';

/**
 * How this device groups and sorts the agent sheet, as last chosen there;
 * null when it never chose, and the synced settings decide. Not in
 * `data.json`, which the mobile half never writes.
 */
export function storedListOptions(app: App): unknown {
	const value = storedString(app, LIST_KEY);
	if (!value) return null;
	try {
		return JSON.parse(value) as unknown;
	} catch {
		return null;
	}
}

export function saveListOptions(app: App, options: { groupBy: string; sort: string }): void {
	app.saveLocalStorage(LIST_KEY, JSON.stringify({ groupBy: options.groupBy, sort: options.sort }));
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
