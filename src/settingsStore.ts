/**
 * The settings as `data.json` holds them, read and written by one set of rules.
 *
 * Every shape a past build wrote is brought up to date here (the render mode
 * split, the runtime registry, per-runtime default agents, the context
 * readout); keys no build knows any more are dropped; runtimes a newer build
 * wrote are kept aside and written back untouched (ADR-0004); this device's
 * machine values and active runtime win over the synced file's, and go to
 * local storage rather than the file (ADR-0012, ADR-0015); and a first load as
 * `gjetr` adopts the old `herdr` folder's settings (`legacyData.ts`).
 *
 * The plugin holds one store and asks it three things: load at start, read
 * again after a sync wrote the file, and save. Desktop only.
 */

import type { App } from 'obsidian';
import {
	DEFAULT_SETTINGS,
	migrateRenderMode,
	normalizeNotifications,
	normalizePinnedPanes,
	withoutRemovedSettings,
	type HerdrSettings,
} from './settings';
import { foreignRuntimeRefs, migrateRuntimes } from './runtimes';
import { activeRuntimeHere } from './deviceState';
import { normalizeClaudeSessions } from './claude/agents';
import { normalizeCommandUsage } from './native/commandCatalog';
import {
	machineValuesOf,
	readMachineValues,
	saveMachineValues,
	settingsForFile,
	withMachineValues,
	type MachineValues,
} from './machineSettings';
import { readLegacyData } from './legacyData';
import { migrateDefaultAgents, normalizeIdList, normalizeUserProfiles } from './agents/catalog';
import { storedContextReadout } from './native/composerLook';

/** `data.json` itself: the plugin's `loadData` and `saveData`. */
export interface SettingsFile {
	load(): Promise<unknown>;
	save(data: unknown): Promise<void>;
}

/** What a read of the file found. */
interface Read {
	settings: HerdrSettings;
	/** The file is in an old shape (or was adopted) that a save brings up to date. */
	migrated: boolean;
	/** The settings came from the old `herdr` folder. */
	adopted: boolean;
}

export class SettingsStore {
	/**
	 * Stored runtimes this build cannot read (a newer build's kind or target):
	 * never shown or connected, written back by every save (ADR-0004).
	 */
	private foreignRuntimes: unknown[] = [];

	/**
	 * The machine fields as `data.json` held them when it was last read
	 * (ADR-0015): a save writes them back unchanged, and this device's own go
	 * to local storage (`machineSettings.ts`).
	 */
	private fileMachine: MachineValues | null = null;

	constructor(
		/** Local storage for this device's values, and the vault for the old folder. */
		private readonly app: App,
		private readonly file: SettingsFile,
	) {}

	/**
	 * The first read at start. This machine's values are kept on the device at
	 * once, before any sync can read in another machine's: an upgraded install
	 * that saves nothing at start would otherwise have none stored until its
	 * first save. A file in an old shape, or one adopted from the old folder,
	 * is written back once.
	 */
	async load(): Promise<{ settings: HerdrSettings; adopted: boolean }> {
		const read = (await this.read(true)) as Read;
		saveMachineValues(this.app, machineValuesOf(read.settings));
		if (read.migrated) await this.save(read.settings);
		return { settings: read.settings, adopted: read.adopted };
	}

	/**
	 * A vault sync wrote the file from another device (ADR-0015): read it again
	 * without writing (a file in an old shape is brought up to date by the next
	 * save of this device's own). This device's own active runtime and machine
	 * values come from local storage, over the file's. Null when the file is
	 * gone, which changes nothing.
	 */
	async reread(): Promise<HerdrSettings | null> {
		return (await this.read(false))?.settings ?? null;
	}

	/** This machine's values to local storage; the file keeps the ones it had. */
	async save(settings: HerdrSettings): Promise<void> {
		saveMachineValues(this.app, machineValuesOf(settings));
		const forFile = this.fileMachine ? settingsForFile(settings, this.fileMachine) : settings;
		// Runtimes of a kind or target this build does not know go back where
		// they were read from, after the known ones, so nothing is erased.
		const foreign = this.foreignRuntimes;
		await this.file.save(foreign.length > 0 ? { ...forFile, runtimes: [...forFile.runtimes, ...foreign] } : forFile);
	}

	/**
	 * Reads the file into settings and says whether it is in an old shape.
	 * Writes nothing. With no file, the first load adopts the old `herdr`
	 * folder's settings or starts from the defaults; a reread (`adoptLegacy`
	 * false) returns null.
	 */
	private async read(adoptLegacy: boolean): Promise<Read | null> {
		let stored = (await this.file.load()) as Partial<HerdrSettings> | null | undefined;
		// The plugin was id `herdr` through 0.5 (see `legacyData.ts`): a first load
		// as `gjetr` adopts that folder's settings when they are this plugin's,
		// copied, and saved once so it never happens again.
		let adopted = false;
		if (stored === null || stored === undefined) {
			if (!adoptLegacy) return null;
			const legacy = await readLegacyData(this.app.vault.adapter, this.app.vault.configDir);
			if (legacy) {
				stored = legacy;
				adopted = true;
			}
		}
		// The v1 render mode setting split into a view and an engine (#104); a
		// file that still holds the old `native` is written back once.
		const renderMode = migrateRenderMode(stored);
		// "Local, or the one remote" became a runtime registry (ADR-0004); a file
		// in the old shape is migrated, ids and all, and written back once.
		const runtimes = migrateRuntimes(stored);
		this.foreignRuntimes = runtimes.foreign;
		// One `defaultAgentKind` became a default per runtime (#125).
		const agents = migrateDefaultAgents(stored, [...runtimes.runtimes, ...foreignRuntimeRefs(runtimes.foreign)]);
		// A `detail` saved before "By style" existed was the old default (0.9.0).
		const readout = storedContextReadout(stored);
		const fromFile: HerdrSettings = {
			...DEFAULT_SETTINGS,
			// Minus the keys this build has no setting for, so nothing a past
			// version wrote survives in the object or in the next save (#99).
			...withoutRemovedSettings(stored),
			defaultView: renderMode.defaultView,
			terminalEngine: renderMode.terminalEngine,
			runtimes: runtimes.runtimes,
			// This device's own choice wins over the synced one (ADR-0012).
			activeRuntime: activeRuntimeHere(this.app, runtimes.activeRuntime, runtimes.runtimes),
			notifications: normalizeNotifications(stored?.notifications),
			// A hand-edited or older `data.json` must not put a non-list in a row's
			// sort (issue #35).
			pinnedPanes: normalizePinnedPanes(stored?.pinnedPanes),
			// A file from before ADR-0007 has none, which is an empty map.
			claudeSessions: normalizeClaudeSessions(stored?.claudeSessions),
			commandUsage: normalizeCommandUsage(stored?.commandUsage),
			agentProfiles: normalizeUserProfiles(stored?.agentProfiles),
			hiddenAgents: normalizeIdList(stored?.hiddenAgents),
			defaultAgents: agents.defaultAgents,
			nativeContextReadout: readout.setting,
			nativeContextReadoutByStyle: true,
		};
		// This machine's own values over the file's (ADR-0015); the file's are
		// the starting values for a device that has saved none yet.
		const fileMachine = machineValuesOf(fromFile);
		this.fileMachine = fileMachine;
		const here = readMachineValues(
			this.app,
			{ claudeSessions: (value) => normalizeClaudeSessions(value), commandUsage: normalizeCommandUsage },
			fileMachine,
		);
		return {
			settings: here ? withMachineValues(fromFile, here) : fromFile,
			migrated: adopted || renderMode.migrated || runtimes.migrated || agents.migrated || readout.migrated,
			adopted,
		};
	}
}
