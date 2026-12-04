/**
 * The phone's rows from last time (`src/mobile/phoneRows.ts`, 0.11.0): the
 * sheet draws them before any connection exists, dimmed, and the first live
 * scope replaces them; a row tapped meanwhile waits for the connection; a
 * forgotten relay takes its host's rows with it.
 */
import { describe, expect, it, vi } from 'vitest';
import type { PaneState } from '../src/herdr/scope';
import { MobileConnection } from '../src/mobile/connection';
import GjetrMobilePlugin from '../src/mobile/plugin';
import { PhoneRows, relayHostId, rowsLive, waitUntil } from '../src/mobile/phoneRows';
import { savePairedRelay, type PairedRelay } from '../src/mobile/relayStore';
import type { AgentSheetModel } from '../src/mobile/agentSheet';
import { generateKeyPair } from '../src/relay/noise';
import { READING_POSITIONS_KEY, TAB_SESSIONS_KEY } from '../src/mobile/tabMemory';
import { ROW_CACHE_KEY } from '../src/views/rowCache';
import { fakeLocalStorage } from './fixtures/localStorage';

function row(paneId: string, extra: Partial<PaneState> = {}): PaneState {
	return {
		paneId,
		workspaceId: 's1',
		tabId: 'tab-a',
		agent: 'claude',
		name: paneId,
		agentStatus: 'idle',
		title: '',
		label: '',
		cwd: '/home/lasse/hvelv',
		focused: false,
		tokens: {},
		statusChangedSeq: 0,
		...extra,
	};
}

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

/** Timers fired by hand. */
function handTimers() {
	const pending = new Map<number, () => void>();
	let next = 1;
	return {
		set: (callback: () => void): unknown => {
			const id = next++;
			pending.set(id, callback);
			return id;
		},
		clear: (handle: unknown): void => {
			pending.delete(handle as number);
		},
		fireAll: (): void => {
			for (const [id, callback] of [...pending]) {
				pending.delete(id);
				callback();
			}
		},
	};
}

/** A connection as the rows read it. */
function live(hostId: string, rows: PaneState[], state = 'connected', workspaceId: string | null = 's1') {
	return {
		hostId,
		state,
		scope: {
			workspaceId,
			list: () => rows,
			tabLabels: () => new Map([['tab-a', 'notes']]),
			get: (paneId: string) => rows.find((each) => each.paneId === paneId),
			terminal: () => undefined,
		},
		agents: () => (workspaceId ? rows : []),
		client: { state },
		runtime: { id: 'rt', remoteVaultPath: '' },
		relayHello: null,
		relayIssue: null,
		error: null,
	};
}

describe('PhoneRows', () => {
	it('keeps a live list per host, and only a live one', () => {
		const store = fakeLocalStorage();
		const timers = handTimers();
		const rows = new PhoneRows(store, timers);
		rows.remember(live('rt#k1', [row('t1')], 'connecting'));
		rows.remember(live('rt#k1', [row('t1')], 'connected', null));
		expect(rows.read('rt#k1')).toBeNull();
		rows.remember(live('rt#k1', [row('t1'), row('t2')]));
		rows.flush();
		const again = new PhoneRows(store, timers);
		expect(again.read('rt#k1')?.rows.map((each) => each.paneId)).toEqual(['t1', 't2']);
		expect(again.read('rt#k1')?.tabLabels).toEqual({ 'tab-a': 'notes' });
		expect(again.row('rt#k1', 't2')?.name).toBe('t2');
		expect(again.read('rt#other')).toBeNull();
		expect(again.read(null)).toBeNull();
	});

	it('forgets every host of a runtime, and only of that runtime', () => {
		const store = fakeLocalStorage();
		const rows = new PhoneRows(store, handTimers());
		rows.remember(live('rt#k1', [row('t1')]));
		rows.remember(live('rt#k2', [row('t2')]));
		rows.remember(live('rt2#k3', [row('t3')]));
		rows.forget('rt');
		rows.flush();
		expect(Object.keys(store.store.get(ROW_CACHE_KEY) as object)).toEqual(['rt2#k3']);
	});

	it('names a host as the connection does', () => {
		const relay = paired();
		const connection = new MobileConnection({
			runtime: { id: 'rt', name: '', kind: 'herdr-core', target: 'ssh', host: '', binary: '', socketPath: '', remoteVaultPath: '', workspace: '' },
			url: relay.url,
			vaultName: 'hvelv',
			onChange: () => undefined,
			relay: { keys: { relayKey: relay.relayKey, device: relay.device, deviceName: 'Pixel', client: 'test' }, hostLabel: 'oma' },
		});
		expect(relayHostId('rt', relay.relayKey)).toBe(connection.hostId);
		connection.dispose();
	});

	it('says a list is live only when connected with its scope resolved', () => {
		expect(rowsLive(null)).toBe(false);
		expect(rowsLive(live('h', [], 'reconnecting'))).toBe(false);
		expect(rowsLive(live('h', [], 'connected', null))).toBe(false);
		expect(rowsLive(live('h', []))).toBe(true);
	});
});

describe('waitUntil', () => {
	it('resolves on the change that makes it hold, or false at the timeout', async () => {
		const timers = handTimers();
		const listeners = new Set<() => void>();
		const subscribe = (listener: () => void) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		};
		let ok = false;
		const first = waitUntil(() => ok, subscribe, timers, 1000);
		ok = true;
		for (const listener of [...listeners]) listener();
		await expect(first).resolves.toBe(true);
		expect(listeners.size).toBe(0);
		ok = false;
		const second = waitUntil(() => ok, subscribe, timers, 1000);
		timers.fireAll();
		await expect(second).resolves.toBe(false);
		await expect(waitUntil(() => true, subscribe, timers, 1000)).resolves.toBe(true);
	});
});

/** The mobile plugin before its settings were read, on a phone paired with `relay` under `rt`. */
function phone(relay: PairedRelay, initial: Record<string, unknown> = {}) {
	const store = fakeLocalStorage({ 'gjetr-active-runtime': 'rt', ...initial });
	savePairedRelay(store, 'rt', relay);
	const app = { ...store, vault: { getName: () => 'hvelv' }, workspace: { getLeavesOfType: () => [] } };
	// The stub's Plugin takes no app: give the fields built in the constructor one.
	const proto = GjetrMobilePlugin.prototype as unknown as Record<string, unknown>;
	Object.defineProperty(proto, 'app', { configurable: true, get: () => app });
	const plugin = new (GjetrMobilePlugin as unknown as new () => GjetrMobilePlugin)();
	delete proto.app;
	Object.assign(plugin, { app, loadData: () => new Promise(() => undefined) });
	const inner = plugin as unknown as {
		model(): AgentSheetModel;
		connection: unknown;
		started: boolean;
		openRow(paneId: string): Promise<void>;
		openAgent: (paneId: string) => Promise<void>;
		changed(): void;
		sheetHost(): { openAgent(paneId: string): void };
	};
	return { plugin, inner, store };
}

describe('the sheet before the connection is live', () => {
	it('draws last time’s rows on the first frame, then the live snapshot in their place', () => {
		const relay = paired();
		const host = relayHostId('rt', relay.relayKey);
		const { inner } = phone(relay, {
			[ROW_CACHE_KEY]: { [host]: { rows: [row('t1', { name: 'writer' })], tabLabels: { 'tab-a': 'notes' } } },
		});
		// No connection yet: the settings are still being read.
		const first = inner.model();
		expect(first.cached).toBe(true);
		expect(first.agents.map((each) => each.paneId)).toEqual(['t1']);
		expect(first.status).toBe('Connecting. These agents are from last time.');
		expect(first.relay.mode).toBe('paired');
		// A connection that is dialling still shows them.
		inner.started = true;
		inner.connection = { ...live(host, [], 'connecting', null) };
		expect(inner.model()).toMatchObject({ cached: true, status: 'Connecting to herdr-core. These agents are from last time.' });
		// The first resolved scope replaces them; a row gone since is not drawn.
		inner.connection = { ...live(host, [row('t2', { name: 'reader' })]) };
		const later = inner.model();
		expect(later.cached).toBe(false);
		expect(later.agents.map((each) => each.paneId)).toEqual(['t2']);
	});

	it('says it is connecting rather than not connected while nothing is cached', () => {
		const { inner } = phone(paired());
		expect(inner.model()).toMatchObject({ cached: false, agents: [], status: 'Connecting…' });
	});

	it('opens a row from last time once the connection is live and still has it', async () => {
		const relay = paired();
		const host = relayHostId('rt', relay.relayKey);
		const { inner } = phone(relay, {
			[ROW_CACHE_KEY]: { [host]: { rows: [row('t1')], tabLabels: {} } },
		});
		const open = vi.fn(() => Promise.resolve());
		inner.openAgent = open;
		const opening = inner.openRow('t1');
		expect(inner.model().waiting?.has('t1')).toBe(true);
		expect(open).not.toHaveBeenCalled();
		inner.started = true;
		inner.connection = { ...live(host, [row('t1')]) };
		inner.changed();
		await opening;
		expect(open).toHaveBeenCalledWith('t1');
		expect(inner.model().waiting?.has('t1')).toBe(false);
	});
});

describe('a forget or a revoke writes nothing of the host back', () => {
	/**
	 * A phone live on `rt` with one tab open on t1: the tab keeps its
	 * reading position when its connection changes, as a session tab's
	 * unmount does, and the rows of the live list are kept.
	 */
	function livePhone() {
		const relay = paired();
		const host = relayHostId('rt', relay.relayKey);
		const { plugin, inner, store } = phone(relay);
		const tab = plugin as unknown as {
			onChange(listener: () => void): () => void;
			memory: { rememberReading(host: string, paneId: string, position: unknown): void; rememberSession(host: string, paneId: string, session: unknown): void };
			forgetRelay(): void;
			pairingLost(runtimeId: string, kind: string): void;
			rows: { flush(): void };
			runtime: { id: string };
		};
		// The runtime the settings would have made active.
		tab.runtime = { ...tab.runtime, id: 'rt' };
		inner.started = true;
		const connection = { ...live(host, [row('t1')]), dispose: vi.fn() };
		inner.connection = connection;
		let mountedOn: unknown = connection;
		tab.onChange(() => {
			if (inner.connection === mountedOn) return;
			if (mountedOn) tab.memory.rememberReading(host, 't1', { turnId: 'u1', offset: 40 });
			mountedOn = inner.connection;
		});
		tab.memory.rememberSession(host, 't1', { session: 's', path: '/a', cwd: '/' });
		inner.changed();
		tab.rows.flush();
		expect(Object.keys(store.store.get(ROW_CACHE_KEY) as object)).toEqual([host]);
		return { host, store, tab, connection };
	}

	const settle = (): Promise<void> => new Promise((done) => setImmediate(done));

	it('on a revoke: the close still calls the live connection changed, and the tab lets go after', async () => {
		const { store, tab, connection } = livePhone();
		// What `MobileConnection.closed` does on 4002: pairing lost, then changed, still connected.
		tab.pairingLost('rt', 'revoked');
		(tab as unknown as { changed(): void }).changed();
		await settle();
		tab.rows.flush();
		expect(connection.dispose).toHaveBeenCalled();
		expect(store.store.has(ROW_CACHE_KEY)).toBe(false);
		expect(store.store.has(TAB_SESSIONS_KEY)).toBe(false);
		expect(store.store.has(READING_POSITIONS_KEY)).toBe(false);
	});

	it('on Forget this relay: the tab letting go of the connection keeps no reading position', async () => {
		const { store, tab, connection } = livePhone();
		tab.forgetRelay();
		await settle();
		tab.rows.flush();
		expect(connection.dispose).toHaveBeenCalled();
		expect(store.store.has(ROW_CACHE_KEY)).toBe(false);
		expect(store.store.has(TAB_SESSIONS_KEY)).toBe(false);
		expect(store.store.has(READING_POSITIONS_KEY)).toBe(false);
	});
});
