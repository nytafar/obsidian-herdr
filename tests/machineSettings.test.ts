/**
 * The desktop's machine scope (ADR-0015, review F2): this device's Claude
 * sessions, command usage, extra PATH and local binary overrides live in
 * local storage, and a synced `data.json` neither carries them to another
 * machine nor replaces them here.
 */
import { describe, expect, it } from 'vitest';
import {
	MACHINE_STORAGE_KEY,
	machineValuesOf,
	readMachineValues,
	saveMachineValues,
	settingsForFile,
	withMachineValues,
	type MachineStore,
} from '../src/machineSettings';
import { DEFAULT_SETTINGS, type HerdrSettings } from '../src/settings';
import { newRuntime } from '../src/runtimes';
import type { StoredClaudeSession } from '../src/claude/agents';
import { normalizeCommandUsage } from '../src/native/commandCatalog';

function store(): MachineStore & { map: Map<string, unknown> } {
	const map = new Map<string, unknown>();
	return {
		map,
		loadLocalStorage: (key) => map.get(key) ?? null,
		saveLocalStorage: (key, value) => {
			if (value === null) map.delete(key);
			else map.set(key, value);
		},
	};
}

const session = (id: string): StoredClaudeSession => ({ sessionId: id, cwd: '/home/me/vault' }) as StoredClaudeSession;

function settings(over: Partial<HerdrSettings> = {}): HerdrSettings {
	const local = { ...newRuntime('herdr', 'local', ['x']), id: 'local', binary: '', socketPath: '~/.config/herdr/herdr.sock' };
	const remote = { ...newRuntime('herdr-core', 'ssh', ['x']), id: 'remote', host: 'box', binary: '~/bin/hc' };
	return { ...structuredClone(DEFAULT_SETTINGS), runtimes: [local, remote], ...over };
}

const normalize = {
	claudeSessions: (value: unknown) => (value ?? {}) as Record<string, StoredClaudeSession[]>,
	commandUsage: normalizeCommandUsage,
};

describe('the machine scope', () => {
	it('keeps this device’s values in local storage and writes the file’s back unchanged', () => {
		const file = settings({ extraPath: '/file/bin', claudeSessions: { local: [session('from-file')] } });
		const fileMachine = machineValuesOf(file);
		// This device changes its own values.
		const here = settings({ extraPath: '/opt/homebrew/bin', claudeSessions: { local: [session('mine')] } });
		here.runtimes[0] = { ...here.runtimes[0]!, binary: '/opt/homebrew/bin/herdr' };
		const s = store();
		saveMachineValues(s, machineValuesOf(here));
		const forFile = withMachineValues(here, fileMachine);
		expect(forFile.extraPath).toBe('/file/bin');
		expect(forFile.claudeSessions).toEqual({ local: [session('from-file')] });
		expect(forFile.runtimes[0]?.binary).toBe('');
		// An SSH runtime's binary is the vault's: it goes to the file as set.
		expect(forFile.runtimes[1]?.binary).toBe('~/bin/hc');
		const back = readMachineValues(s, normalize, fileMachine);
		expect(back?.extraPath).toBe('/opt/homebrew/bin');
		expect(back?.runtimes.local?.binary).toBe('/opt/homebrew/bin/herdr');
	});

	it('reads this device’s values over another device’s synced file', () => {
		const s = store();
		saveMachineValues(s, machineValuesOf(settings({ claudeSessions: { local: [session('mine')] } })));
		const synced = settings({ claudeSessions: {}, extraPath: '/their/bin' });
		const here = readMachineValues(s, normalize, machineValuesOf(synced));
		expect(here).not.toBeNull();
		const resolved = withMachineValues(synced, here!);
		expect(resolved.claudeSessions).toEqual({ local: [session('mine')] });
		expect(resolved.extraPath).toBe('');
	});

	it('starts from the file on a device that saved nothing, and falls back field by field on a broken record', () => {
		const s = store();
		const fileMachine = machineValuesOf(settings({ extraPath: '/file/bin' }));
		expect(readMachineValues(s, normalize, fileMachine)).toBeNull();
		s.map.set(MACHINE_STORAGE_KEY, 'not json');
		expect(readMachineValues(s, normalize, fileMachine)).toBeNull();
		s.map.set(MACHINE_STORAGE_KEY, JSON.stringify({ extraPath: 7, runtimes: { local: { binary: 3 } } }));
		const partial = readMachineValues(s, normalize, fileMachine);
		expect(partial?.extraPath).toBe('/file/bin');
		expect(partial?.runtimes.local).toEqual(fileMachine.runtimes.local);
	});

	it('leaves a local runtime this device never saved at the file’s value', () => {
		const file = settings();
		file.runtimes[0] = { ...file.runtimes[0]!, binary: '/file/herdr' };
		const resolved = withMachineValues(file, { claudeSessions: {}, commandUsage: {}, extraPath: '', runtimes: {} });
		expect(resolved.runtimes[0]?.binary).toBe('/file/herdr');
	});

	it('writes a local runtime added since the file was read without this machine’s paths', () => {
		const file = settings();
		const fileMachine = machineValuesOf(file);
		const added = { ...newRuntime('herdr-core', 'local', ['x']), id: 'core', binary: '/opt/homebrew/bin/hc', relayBinary: '~/bin/gjetr-relay' };
		const addedHerdr = { ...newRuntime('herdr', 'local', ['x']), id: 'herdr-2', socketPath: '/tmp/mine.sock' };
		const here = { ...file, runtimes: [...file.runtimes, added, addedHerdr] };
		const forFile = settingsForFile(here, fileMachine);
		const core = forFile.runtimes.find((runtime) => runtime.id === 'core');
		expect(core?.binary).toBe('');
		expect(core?.socketPath).toBe('');
		expect(core && 'relayBinary' in core).toBe(false);
		expect(forFile.runtimes.find((runtime) => runtime.id === 'herdr-2')?.socketPath).toBe('~/.config/herdr/herdr.sock');
		// This machine keeps its own.
		expect(machineValuesOf(here).runtimes.core?.binary).toBe('/opt/homebrew/bin/hc');
	});
});
