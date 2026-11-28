/**
 * What one device knows and the others do not (ADR-0012): which runtime is
 * active here. Kept with Obsidian's per-vault local storage, not in
 * `data.json`, which a vault sync may carry to every device: a phone can stand
 * on a remote core while the desktop stands on its local one.
 *
 * `activeRuntime` in `data.json` stays, as the starting point for a device
 * that has not chosen yet. Shared by both halves of the plugin, so nothing
 * here may need Node.
 */
import type { App } from 'obsidian';

const ACTIVE_RUNTIME_KEY = 'gjetr-active-runtime';

/** The runtime chosen on this device; empty until one is. */
export function deviceActiveRuntime(app: App): string {
	const value: unknown = app.loadLocalStorage(ACTIVE_RUNTIME_KEY);
	return typeof value === 'string' ? value : '';
}

export function saveDeviceActiveRuntime(app: App, runtimeId: string): void {
	app.saveLocalStorage(ACTIVE_RUNTIME_KEY, runtimeId.length > 0 ? runtimeId : null);
}

/**
 * The active runtime for this device: its own choice when that runtime still
 * exists, else the one `data.json` names.
 */
export function activeRuntimeHere(app: App, stored: string, known: readonly { id: string }[]): string {
	const chosen = deviceActiveRuntime(app);
	return known.some((runtime) => runtime.id === chosen) ? chosen : stored;
}
