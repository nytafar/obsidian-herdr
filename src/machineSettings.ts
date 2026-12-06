/**
 * The machine scope of the desktop's settings (ADR-0015): facts about this
 * device, kept in local storage and never written to `data.json` by it.
 *
 * - `claudeSessions`, the Claude processes this machine ran (ADR-0007);
 * - `commandUsage`, the slash commands used here;
 * - `extraPath`, this machine's extra PATH folders;
 * - a `local` runtime's `binary`, `socketPath` and `relayBinary` overrides.
 *
 * A value resolves from local storage, then from `data.json` as the starting
 * value for a device that has none yet, which is how existing installs keep
 * theirs. A save puts this device's values in local storage and writes
 * `data.json`'s machine fields back as they were read, so a synced vault
 * neither carries a Mac's binary path to Linux nor has one desktop's Claude
 * sessions replace another's. Pure: the storage comes in as a
 * {@link MachineStore}.
 */

import { RUNTIME_KIND_FACTS, type RuntimeConfig } from './runtimes';
import type { HerdrSettings } from './settings';
import type { StoredClaudeSession } from './claude/agents';

/** A `local` runtime's overrides for this machine. */
export interface MachineRuntime {
	binary: string;
	socketPath: string;
	relayBinary?: string;
}

export interface MachineValues {
	claudeSessions: Record<string, StoredClaudeSession[]>;
	commandUsage: Record<string, number>;
	extraPath: string;
	/** By runtime id, the `local` runtimes only. */
	runtimes: Record<string, MachineRuntime>;
}

/** Obsidian's per-vault, per-device storage: `App` in the plugin, a map in a test. */
export interface MachineStore {
	loadLocalStorage(key: string): unknown;
	saveLocalStorage(key: string, value: unknown): void;
}

export const MACHINE_STORAGE_KEY = 'gjetr-machine';

/** What the settings say about this machine now. */
export function machineValuesOf(settings: HerdrSettings): MachineValues {
	const runtimes: Record<string, MachineRuntime> = {};
	for (const runtime of settings.runtimes) {
		if (runtime.target !== 'local') continue;
		runtimes[runtime.id] = {
			binary: runtime.binary,
			socketPath: runtime.socketPath,
			...(runtime.relayBinary !== undefined ? { relayBinary: runtime.relayBinary } : {}),
		};
	}
	return {
		claudeSessions: settings.claudeSessions,
		commandUsage: settings.commandUsage,
		extraPath: settings.extraPath,
		runtimes,
	};
}

/**
 * The settings with `values` in their machine fields. A `local` runtime that
 * `values` does not name keeps what it has: on load, a runtime this device
 * never saved starts from the file. A save uses {@link settingsForFile}.
 */
export function withMachineValues(settings: HerdrSettings, values: MachineValues): HerdrSettings {
	return {
		...settings,
		claudeSessions: values.claudeSessions,
		commandUsage: values.commandUsage,
		extraPath: values.extraPath,
		runtimes: settings.runtimes.map((runtime) => withMachineRuntime(runtime, values.runtimes[runtime.id])),
	};
}

/**
 * The settings as `data.json` gets them: the machine fields as the file had
 * them when it was read. A `local` runtime new since then goes in with none
 * of this machine's overrides, the defaults a new runtime starts from, so
 * a path set on this machine never reaches another (ADR-0015).
 */
export function settingsForFile(settings: HerdrSettings, fileMachine: MachineValues): HerdrSettings {
	const runtimes = { ...fileMachine.runtimes };
	for (const runtime of settings.runtimes) {
		if (runtime.target !== 'local' || runtime.id in runtimes) continue;
		runtimes[runtime.id] = { binary: '', socketPath: RUNTIME_KIND_FACTS[runtime.kind].socket ?? '' };
	}
	return withMachineValues(settings, { ...fileMachine, runtimes });
}

function withMachineRuntime(runtime: RuntimeConfig, values: MachineRuntime | undefined): RuntimeConfig {
	if (runtime.target !== 'local' || !values) return runtime;
	const next: RuntimeConfig = { ...runtime, binary: values.binary, socketPath: values.socketPath };
	if (values.relayBinary !== undefined) next.relayBinary = values.relayBinary;
	else delete next.relayBinary;
	return next;
}

/**
 * This device's stored values, or null when it has saved none yet. Read as
 * one record and checked field by field: a field that is missing or of the
 * wrong shape is left to the file's value.
 */
export function readMachineValues(
	store: MachineStore,
	normalize: {
		claudeSessions(value: unknown): Record<string, StoredClaudeSession[]>;
		commandUsage(value: unknown): Record<string, number>;
	},
	fallback: MachineValues,
): MachineValues | null {
	const raw = store.loadLocalStorage(MACHINE_STORAGE_KEY);
	if (typeof raw !== 'string') return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
	const record = parsed as Record<string, unknown>;
	const runtimes: Record<string, MachineRuntime> = { ...fallback.runtimes };
	const stored = record.runtimes;
	if (typeof stored === 'object' && stored !== null && !Array.isArray(stored)) {
		for (const [id, value] of Object.entries(stored as Record<string, unknown>)) {
			if (typeof value !== 'object' || value === null) continue;
			const one = value as Record<string, unknown>;
			if (typeof one.binary !== 'string' || typeof one.socketPath !== 'string') continue;
			runtimes[id] = {
				binary: one.binary,
				socketPath: one.socketPath,
				...(typeof one.relayBinary === 'string' ? { relayBinary: one.relayBinary } : {}),
			};
		}
	}
	return {
		claudeSessions: 'claudeSessions' in record ? normalize.claudeSessions(record.claudeSessions) : fallback.claudeSessions,
		commandUsage: 'commandUsage' in record ? normalize.commandUsage(record.commandUsage) : fallback.commandUsage,
		extraPath: typeof record.extraPath === 'string' ? record.extraPath : fallback.extraPath,
		runtimes,
	};
}

export function saveMachineValues(store: MachineStore, values: MachineValues): void {
	store.saveLocalStorage(MACHINE_STORAGE_KEY, JSON.stringify(values));
}

/** Where this device keeps its Gjetr client id (spec 0.12.0, §10.1): beside the machine values, never in `data.json`. */
export const CLIENT_ID_KEY = 'gjetr-client-id';

/**
 * This vault's Gjetr client id on this device: minted once, kept in local
 * storage, so a synced `data.json` never makes two devices one client.
 */
export function deviceClientId(store: MachineStore, mint: () => string = () => crypto.randomUUID()): string {
	const stored = store.loadLocalStorage(CLIENT_ID_KEY);
	if (typeof stored === 'string' && stored !== '') return stored;
	const id = mint();
	store.saveLocalStorage(CLIENT_ID_KEY, id);
	return id;
}
