/**
 * What the phone keeps, and when it lets go of it (0.11.0, spec-relay-v2
 * sections 6 and 7): "Keep recent turns on this phone", on by default, off
 * deletes the kept turns and keeps nothing more; forgetting a relay, a
 * revoke, or pairing another relay under the same runtime drops the rows,
 * the turns, the tab sessions and the reading positions kept for it.
 */
import { describe, expect, it } from 'vitest';
import { HcTranscriptCache } from '../src/hc/transcriptCache';
import GjetrMobilePlugin from '../src/mobile/plugin';
import { DEVICE_TRANSCRIPTS } from '../src/mobile/nativeSurface';
import { DevicePhoneMemory } from '../src/mobile/phoneMemory';
import { PHONE_SETTINGS, resolvePhoneSettings, setPhoneOverride } from '../src/mobile/phoneSettings';
import { READING_POSITIONS_KEY, TAB_SESSIONS_KEY, TabMemory } from '../src/mobile/tabMemory';
import { TailStore, type KeptTail, type TailBackend } from '../src/mobile/tailStore';
import { DEFAULT_SETTINGS } from '../src/settings';
import { ROW_CACHE_KEY } from '../src/views/rowCache';
import { fakeLocalStorage } from './fixtures/localStorage';

/** A backend over a map, which says what it was asked. */
function mapBackend() {
	const rows = new Map<string, KeptTail>();
	const backend: TailBackend = {
		all: () => Promise.resolve([...rows.values()]),
		write: (put, remove) => {
			for (const key of remove) rows.delete(key);
			for (const tail of put) rows.set(tail.key, tail);
			return Promise.resolve();
		},
		clear: (keys) => {
			if (keys) for (const key of keys) rows.delete(key);
			else rows.clear();
			return Promise.resolve();
		},
	};
	return { rows, backend };
}

const timers = { set: () => 0, clear: () => undefined };

describe('the setting', () => {
	it('is on by default, with plain words on what is kept and where', () => {
		const store = fakeLocalStorage();
		expect(resolvePhoneSettings(store, DEFAULT_SETTINGS).keepTurns).toBe(true);
		const spec = PHONE_SETTINGS.keepTurns;
		expect(spec.name).toBe('Keep recent turns on this phone');
		expect(spec.desc).toContain('256 KB');
		expect(spec.desc).toContain('never synced');
		setPhoneOverride(store, 'keepTurns', false);
		expect(resolvePhoneSettings(store, DEFAULT_SETTINGS).keepTurns).toBe(false);
	});

	it('turned off, deletes the kept turns and stores nothing more', async () => {
		const store = fakeLocalStorage();
		const app = { ...store, vault: { getName: () => 'hvelv' }, workspace: { getLeavesOfType: () => [] } };
		const proto = GjetrMobilePlugin.prototype as unknown as Record<string, unknown>;
		Object.defineProperty(proto, 'app', { configurable: true, get: () => app });
		const plugin = new (GjetrMobilePlugin as unknown as new () => GjetrMobilePlugin)();
		delete proto.app;
		Object.assign(plugin, { app });
		const { rows, backend } = mapBackend();
		const tails = new TailStore({
			cache: DEVICE_TRANSCRIPTS,
			backend: () => backend,
			enabled: () => plugin.phone().keepTurns,
			timers,
		});
		Object.assign(plugin, { tails });
		DEVICE_TRANSCRIPTS.record('rt\n/a', 1, ['x\n'], 'x\n', 1);
		await tails.flush();
		expect(rows.size).toBe(1);

		setPhoneOverride(store, 'keepTurns', false);
		plugin.phoneSettingsChanged();
		await tails.flush();
		expect(rows.size).toBe(0);
		DEVICE_TRANSCRIPTS.record('rt\n/a', 2, ['y\n'], 'x\n', 2);
		await tails.flush();
		expect(rows.size).toBe(0);
		DEVICE_TRANSCRIPTS.clear();
		tails.dispose();
	});
});

describe('forgetting a relay', () => {
	it('drops the turns, the copies in memory, the tab sessions and reading positions of its runtime only', async () => {
		const store = fakeLocalStorage();
		const cache = new HcTranscriptCache();
		const { rows, backend } = mapBackend();
		const tails = new TailStore({ cache, backend: () => backend, enabled: () => true, timers });
		const tabs = new TabMemory(store);
		const memory = new DevicePhoneMemory(cache, tabs, tails);
		cache.record('rt\n/a', 1, ['a\n'], 'a\n', 1);
		cache.record('other\n/b', 1, ['b\n'], 'b\n', 1);
		await tails.flush();
		tabs.rememberSession('rt#K', 't1', { session: 's', path: '/a', cwd: '/' });
		tabs.rememberSession('other#K', 't2', { session: 's', path: '/b', cwd: '/' });
		tabs.rememberReading('rt#K', 't1', { turnId: 'u1', offset: 12 });

		await memory.forget('rt');
		expect([...rows.keys()]).toEqual(['other\n/b']);
		expect(cache.keys()).toEqual(['other\n/b']);
		expect(Object.keys(store.store.get(TAB_SESSIONS_KEY) as object)).toEqual(['other#K\nt2']);
		expect(store.store.has(READING_POSITIONS_KEY)).toBe(false);
	});

	it('happens on Forget this relay and on a revoke, rows included', async () => {
		const store = fakeLocalStorage({
			[ROW_CACHE_KEY]: { 'rt#K': { rows: [], tabLabels: {} }, 'other#K': { rows: [], tabLabels: {} } },
			[TAB_SESSIONS_KEY]: { 'rt#K\nt1': { session: 's', path: '/a', cwd: '/' } },
		});
		const app = { ...store, vault: { getName: () => 'hvelv' }, workspace: { getLeavesOfType: () => [] } };
		const proto = GjetrMobilePlugin.prototype as unknown as Record<string, unknown>;
		Object.defineProperty(proto, 'app', { configurable: true, get: () => app });
		const plugin = new (GjetrMobilePlugin as unknown as new () => GjetrMobilePlugin)();
		delete proto.app;
		Object.assign(plugin, { app, unloaded: true });
		const inner = plugin as unknown as {
			runtime: { id: string };
			forgetRelay(): void;
			pairingLost(runtimeId: string, kind: string): void;
			rows: { flush(): void };
		};
		inner.runtime = { ...inner.runtime, id: 'rt' };
		inner.forgetRelay();
		inner.rows.flush();
		expect(Object.keys(store.store.get(ROW_CACHE_KEY) as object)).toEqual(['other#K']);
		expect(store.store.has(TAB_SESSIONS_KEY)).toBe(false);

		store.saveLocalStorage(TAB_SESSIONS_KEY, { 'other#K\nt1': { session: 's', path: '/a', cwd: '/' } });
		// A revoke of the other runtime, on a fresh instance that reads storage anew.
		Object.defineProperty(proto, 'app', { configurable: true, get: () => app });
		const second = new (GjetrMobilePlugin as unknown as new () => GjetrMobilePlugin)();
		delete proto.app;
		Object.assign(second, { app, unloaded: true });
		(second as unknown as typeof inner).pairingLost('other', 'revoked');
		// Once the socket's close has run its course.
		await Promise.resolve();
		(second as unknown as typeof inner).rows.flush();
		expect(store.store.has(ROW_CACHE_KEY)).toBe(false);
		expect(store.store.has(TAB_SESSIONS_KEY)).toBe(false);
	});
});
