/**
 * A phone dials before `data.json` is read (0.11.0): on a cold start
 * Obsidian's first file call waited 8 s behind its startup scan on a real
 * phone, while the pairing and the runtime connected with last time are in
 * local storage. The dial starts from those; once `loadData()` answers, the
 * runtime it picks is compared with the one dialled: the same leaves the
 * connection alone, another one, or the same one changed, dials again.
 */
import { describe, expect, it, vi } from 'vitest';
import GjetrMobilePlugin, { DEVICE_RUNTIME, LAST_RUNTIME_KEY } from '../src/mobile/plugin';
import { savePairedRelay, type PairedRelay } from '../src/mobile/relayStore';
import type { RuntimeConfig } from '../src/runtimes';
import { generateKeyPair } from '../src/relay/noise';
import { fakeLocalStorage } from './fixtures/localStorage';

function paired(): PairedRelay {
	return {
		url: 'wss://oma.example.ts.net:18767/',
		relayKey: generateKeyPair().publicKey,
		device: generateKeyPair(),
		deviceId: 'd_0123456789ab',
		deviceName: 'Pixel',
		hostLabel: 'oma',
		pairedAt: '2026-11-29T10:00:00.000Z',
		relayVersion: '1.0.0',
	};
}

const CORE: RuntimeConfig = {
	id: 'core-oma',
	name: 'oma',
	kind: 'herdr-core',
	target: 'ssh',
	host: 'oma',
	binary: '',
	socketPath: '',
	remoteVaultPath: '/home/lasse/hvelv',
	workspace: '',
};

/**
 * The mobile plugin with its local storage, `loadData()` held until the test
 * lets it answer, and `connect` recording the runtime each dial is for.
 */
function phone(initial: Record<string, unknown>, pairings: string[]) {
	const store = fakeLocalStorage(initial);
	for (const id of pairings) savePairedRelay(store, id, paired());
	const app = { ...store, vault: { getName: () => 'hvelv' }, workspace: { getLeavesOfType: () => [] } };
	const proto = GjetrMobilePlugin.prototype as unknown as Record<string, unknown>;
	Object.defineProperty(proto, 'app', { configurable: true, get: () => app });
	const plugin = new (GjetrMobilePlugin as unknown as new () => GjetrMobilePlugin)();
	delete proto.app;
	let answer: (value: unknown) => void = () => undefined;
	const loadData = vi.fn(() => new Promise((resolve) => (answer = resolve)));
	Object.assign(plugin, { app, loadData, manifest: { version: '0.11.0' } });
	const inner = plugin as unknown as {
		start(): Promise<void>;
		connect(): void;
		runtime: RuntimeConfig;
		phoneSettingsChanged(): void;
	};
	const dials: RuntimeConfig[] = [];
	const connect = vi.spyOn(inner, 'connect').mockImplementation(() => {
		dials.push(inner.runtime);
	});
	const settingsChanged = vi.spyOn(inner, 'phoneSettingsChanged').mockImplementation(() => undefined);
	return { inner, store, dials, connect, settingsChanged, answer: (value: unknown) => answer(value), loadData };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('a phone starting before data.json is read', () => {
	it('dials its own relay runtime at once, and leaves it alone when data.json is absent', async () => {
		const { inner, dials, settingsChanged, answer, loadData } = phone({ 'gjetr-active-runtime': DEVICE_RUNTIME.id }, [DEVICE_RUNTIME.id]);
		const started = inner.start();
		// loadData() has not answered, and the dial is already under way.
		expect(loadData).toHaveBeenCalled();
		expect(dials.map((runtime) => runtime.id)).toEqual([DEVICE_RUNTIME.id]);
		expect(dials[0]?.name).toBe('herdr-core on oma');
		answer(null);
		await started;
		expect(dials).toHaveLength(1);
		expect(settingsChanged).not.toHaveBeenCalled();
	});

	it('dials the runtime connected with last time, and nothing more when data.json says the same', async () => {
		const { inner, dials, answer } = phone({ [LAST_RUNTIME_KEY]: JSON.stringify(CORE) }, [CORE.id]);
		const started = inner.start();
		expect(dials).toEqual([CORE]);
		answer({ runtimes: [{ ...CORE }], activeRuntime: CORE.id });
		await started;
		expect(dials).toHaveLength(1);
	});

	it('dials again when data.json picks another runtime', async () => {
		const other: RuntimeConfig = { ...CORE, id: 'core-xl', name: 'xl', host: 'xl' };
		const { inner, dials, answer } = phone({ [LAST_RUNTIME_KEY]: JSON.stringify(CORE) }, [CORE.id, other.id]);
		const started = inner.start();
		answer({ runtimes: [other, CORE], activeRuntime: other.id });
		await started;
		expect(dials.map((runtime) => runtime.id)).toEqual([CORE.id, other.id]);
	});

	it('dials again when the same runtime changed in data.json', async () => {
		const { inner, dials, answer } = phone({ [LAST_RUNTIME_KEY]: JSON.stringify(CORE) }, [CORE.id]);
		const started = inner.start();
		answer({ runtimes: [{ ...CORE, remoteVaultPath: '/srv/hvelv' }], activeRuntime: CORE.id });
		await started;
		expect(dials.map((runtime) => runtime.remoteVaultPath)).toEqual(['/home/lasse/hvelv', '/srv/hvelv']);
	});

	it('takes the synced settings when they arrive, without dialling again', async () => {
		const { inner, dials, settingsChanged, answer } = phone({ [LAST_RUNTIME_KEY]: JSON.stringify(CORE) }, [CORE.id]);
		const started = inner.start();
		answer({ runtimes: [CORE], activeRuntime: CORE.id, nativeFontSize: 19 });
		await started;
		expect(dials).toHaveLength(1);
		expect(settingsChanged).toHaveBeenCalledTimes(1);
	});

	it('waits for data.json when this device chose a runtime it has not connected with', async () => {
		const { inner, dials, answer } = phone({ 'gjetr-active-runtime': CORE.id }, [CORE.id]);
		const started = inner.start();
		expect(dials).toEqual([]);
		answer({ runtimes: [CORE], activeRuntime: CORE.id });
		await started;
		expect(dials.map((runtime) => runtime.id)).toEqual([CORE.id]);
	});

	it('dials nothing early without a pairing for the runtime', async () => {
		const { inner, dials, answer } = phone({ [LAST_RUNTIME_KEY]: JSON.stringify(CORE) }, []);
		const started = inner.start();
		expect(dials).toEqual([]);
		answer(null);
		await started;
		await flush();
		// As before: connect runs once the settings are read, and finds no pairing.
		expect(dials).toHaveLength(1);
	});

	it('keeps the runtime it dials for the next start', () => {
		const { inner, store, connect } = phone({}, [CORE.id]);
		connect.mockRestore();
		inner.runtime = CORE;
		inner.connect();
		expect(JSON.parse(store.store.get(LAST_RUNTIME_KEY) as string)).toEqual(CORE);
		(inner as unknown as { connection: { dispose(): void } | null }).connection?.dispose();
	});
});
