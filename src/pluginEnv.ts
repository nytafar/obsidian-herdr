/**
 * What the desktop plugin offers every module it builds: its settings and
 * their save, the vault, the environment programs are spawned with, and the
 * two ways it speaks to the user. A dependency record, not a module with
 * behaviour of its own: hosts take what they need from it by spread, and
 * tests build one fake. Desktop only (`spawnEnv` reads Node's environment).
 */

import type { HerdrSettings } from './settings';
import type { ConfirmOptions } from './views/modals';

export interface PluginEnv {
	/** Read per call: the settings tab mutates the object and a reload replaces it. */
	settings(): HerdrSettings;
	saveSettings(): Promise<void>;
	/** Absolute path of the vault on this machine, or empty for a non-filesystem adapter. */
	vaultPath(): string;
	vaultName(): string;
	/** The extra PATH entries setting, for binary discovery. */
	extraPath(): string;
	/** The environment a spawned program gets: Obsidian's, with the extra PATH entries. */
	spawnEnv(): NodeJS.ProcessEnv;
	notice(message: string): void;
	/** A yes-or-no modal; true on confirm. */
	confirm(question: ConfirmOptions): Promise<boolean>;
	/**
	 * This Gjetr client's id: one vault on one device, minted once and kept
	 * on the device, never in `data.json` (spec 0.12.0, §10.1). Absent in a
	 * host that has none (tests); managed Codex's message ids then name none.
	 */
	clientId?(): string;
	/** The plugin's version, for what it tells an agent's server it is. */
	pluginVersion?(): string;
}
