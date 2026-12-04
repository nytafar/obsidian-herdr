/**
 * The agent list's last-known rows (0.11.0): kept per runtime in local
 * storage, painted at once while the connection comes up, and replaced by
 * the first resolved scope, so a row that has gone since disappears.
 */

import { describe, expect, it } from 'vitest';
import {
	AgentRowCache,
	OPEN_GONE_NOTICE,
	OPEN_TIMEOUT_NOTICE,
	ROW_CACHE_KEY,
	openWhenLive,
	parseCachedLists,
	runtimeConnectionKey,
	type RowCacheTimers,
} from '../src/views/rowCache';
import * as view from '../src/views/agentListView';
import type { PaneState } from '../src/herdr/scope';
import type { ConnectionState } from '../src/settings';
import { endpointOf } from '../src/connection';
import { defaultLocalRuntime } from '../src/runtimes';
import { DEFAULT_SETTINGS } from '../src/settings';
import { hostEl, type FakeElement } from './fixtures/dom';

function pane(paneId: string, extra: Partial<PaneState> = {}): PaneState {
	return {
		paneId,
		workspaceId: 'space-1',
		tabId: 'tab-1',
		agent: 'claude',
		name: `agent-${paneId}`,
		agentStatus: 'idle',
		title: '',
		label: '',
		cwd: '/vault',
		focused: false,
		tokens: {},
		statusChangedSeq: 0,
		...extra,
	};
}

function memoryStore() {
	const data = new Map<string, unknown>();
	let writes = 0;
	return {
		data,
		writes: () => writes,
		loadLocalStorage: (key: string) => data.get(key) ?? null,
		saveLocalStorage: (key: string, value: unknown) => {
			writes++;
			// As Obsidian does: stored as JSON, read back as a copy.
			if (value === null) data.delete(key);
			else data.set(key, JSON.parse(JSON.stringify(value)));
		},
	};
}

function manualTimers() {
	const pending = new Map<number, () => void>();
	let next = 1;
	const timers: RowCacheTimers = {
		set: (callback) => {
			const id = next++;
			pending.set(id, callback);
			return id;
		},
		clear: (handle) => {
			pending.delete(handle as number);
		},
	};
	const run = () => {
		for (const [id, callback] of [...pending]) {
			pending.delete(id);
			callback();
		}
	};
	return { timers, run, pending };
}

describe('AgentRowCache', () => {
	it('keeps the rows in memory at once and writes them once per burst', () => {
		const store = memoryStore();
		const { timers, run } = manualTimers();
		const cache = new AgentRowCache(store, timers);
		cache.remember('xl', [pane('t1')], new Map());
		cache.remember('xl', [pane('t1'), pane('t2')], new Map([['tab-1', 'notes']]));
		expect(cache.read('xl')?.rows.map((row) => row.paneId)).toEqual(['t1', 't2']);
		expect(store.writes()).toBe(0);
		run();
		expect(store.writes()).toBe(1);
		const reloaded = new AgentRowCache(store, timers);
		expect(reloaded.read('xl')?.rows.map((row) => row.paneId)).toEqual(['t1', 't2']);
		expect(reloaded.read('xl')?.tabLabels).toEqual({ 'tab-1': 'notes' });
	});

	it('leaves out what ticks, and writes nothing when nothing it keeps moved', () => {
		const store = memoryStore();
		const { timers, run } = manualTimers();
		const cache = new AgentRowCache(store, timers);
		cache.remember('xl', [pane('t1', { tokens: { cache_ok: '4m' }, focused: true, statusChangedSeq: 9, pinned: true })], new Map());
		run();
		const row = cache.read('xl')?.rows[0];
		expect(row?.tokens).toEqual({});
		expect(row?.focused).toBe(false);
		expect(row?.statusChangedSeq).toBe(0);
		expect(row?.pinned).toBe(true);
		// Only a countdown moved: the same row as kept, so no second write.
		cache.remember('xl', [pane('t1', { tokens: { cache_ok: '3m' }, pinned: true })], new Map());
		run();
		expect(store.writes()).toBe(1);
	});

	it('flushes a pending write on unload', () => {
		const store = memoryStore();
		const { timers, pending } = manualTimers();
		const cache = new AgentRowCache(store, timers);
		cache.remember('xl', [pane('t1')], new Map());
		cache.flush();
		expect(pending.size).toBe(0);
		expect(store.data.has(ROW_CACHE_KEY)).toBe(true);
	});

	it('drops the rows of a runtime that left the registry', () => {
		const store = memoryStore();
		const { timers, run } = manualTimers();
		const cache = new AgentRowCache(store, timers);
		cache.remember('xl', [pane('t1')], new Map());
		cache.remember('gone', [pane('t9')], new Map());
		cache.retain(['xl']);
		run();
		expect(Object.keys(store.data.get(ROW_CACHE_KEY) as object)).toEqual(['xl']);
	});

	it('reads damaged or foreign entries as nothing', () => {
		const lists = parseCachedLists({
			xl: { rows: [{ paneId: 't1', agentStatus: 'idle' }, { paneId: 7 }, { paneId: 't2', agentStatus: 'nonsense' }] },
			bad: 'rows',
			worse: { rows: 'x' },
		});
		expect([...lists.keys()]).toEqual(['xl']);
		expect(lists.get('xl')?.rows.map((row) => row.paneId)).toEqual(['t1']);
		expect(parseCachedLists(null).size).toBe(0);
		expect(parseCachedLists([1, 2]).size).toBe(0);
	});
});

describe('openWhenLive', () => {
	const ref = { endpointId: 'xl', paneId: 't1' };
	function deps(ready: boolean, has: boolean, current = 'xl') {
		const opened: string[] = [];
		const notices: string[] = [];
		return {
			opened,
			notices,
			deps: {
				ready: () => Promise.resolve(ready),
				currentEndpoint: () => current,
				has: () => has,
				open: (paneId: string) => opened.push(paneId),
				notice: (message: string) => notices.push(message),
			},
		};
	}

	it('opens the pane once the scope is live and still has it', async () => {
		const run = deps(true, true);
		expect(await openWhenLive(ref, run.deps)).toBe(true);
		expect(run.opened).toEqual(['t1']);
		expect(run.notices).toEqual([]);
	});

	it('says so when the agent went while the connection came up', async () => {
		const run = deps(true, false);
		expect(await openWhenLive(ref, run.deps)).toBe(false);
		expect(run.opened).toEqual([]);
		expect(run.notices).toEqual([OPEN_GONE_NOTICE]);
	});

	it('says so when the connection never came', async () => {
		const run = deps(false, false);
		expect(await openWhenLive(ref, run.deps)).toBe(false);
		expect(run.notices).toEqual([OPEN_TIMEOUT_NOTICE]);
	});

	it('does nothing once the list shows another runtime', async () => {
		const run = deps(true, true, 'local');
		expect(await openWhenLive(ref, run.deps)).toBe(false);
		expect(run.opened).toEqual([]);
		expect(run.notices).toEqual([]);
	});
});

/** A list view on the DOM fixture, over a plugin whose connection a test moves. */
function mountedList(cache: AgentRowCache, runtime = defaultLocalRuntime()) {
	const settings = structuredClone(DEFAULT_SETTINGS);
	const live: { state: ConnectionState; panes: PaneState[] | null } = { state: 'connecting', panes: null };
	const session = () =>
		live.panes
			? {
					scope: {
						workspaceId: 'space-1',
						list: () => live.panes ?? [],
						get: (id: string) => live.panes?.find((row) => row.paneId === id),
						on: () => () => undefined,
					},
					tabLabels: { labels: () => new Map(), subscribe: () => () => undefined, ensure: () => undefined },
				}
			: null;
	const plugin = {
		settings,
		endpoint: endpointOf(runtime),
		rowCache: cache,
		agentCatalogs: { cachedCatalog: () => [] },
		capabilities: () => ({ startAgent: true, focus: true }),
		connectionState: () => live.state,
		onScopeReplaced: () => () => undefined,
		endpoints: { session, kindUnavailable: () => null, pinnedPaneIds: () => [] },
		showGetStarted: () => false,
		herdrVaultPath: () => '/vault',
		herdrHomePath: () => '/home/me',
	};
	const { el, host } = hostEl();
	const listView = new view.AgentListView({} as never, plugin as never);
	Object.assign(listView, { contentEl: host });
	const render = () => (listView as unknown as { render(): void }).render();
	const open = () => (listView as unknown as { onOpen(): Promise<void> }).onOpen();
	return { el, live, render, open, runtimeId: runtime.id };
}

const names = (el: FakeElement) => el.findAll('herdr-agent-name').map((name) => name.textContent);

describe('the agent list before the connection is live', () => {
	it('paints the cached rows at once, not yet live, and replaces them with the first snapshot', async () => {
		const store = memoryStore();
		const { timers } = manualTimers();
		const runtimeId = defaultLocalRuntime().id;
		// Last session's list, written as it would have been before quitting.
		const seeded = new AgentRowCache(store, timers);
		seeded.remember(runtimeId, [pane('t1'), pane('t2')], new Map(), runtimeConnectionKey(defaultLocalRuntime()));
		seeded.flush();

		const list = mountedList(new AgentRowCache(store, timers));
		await list.open();
		expect(list.el.find('herdr-list-connecting').textContent).toContain('These agents are from last time.');
		expect(list.el.find('herdr-agent-list-cached').findAll('herdr-agent-row')).toHaveLength(2);
		expect(names(list.el)).toEqual(['agent-t1', 'agent-t2']);

		// The snapshot no longer has t2 and brings t3: t2 goes, nothing is greyed.
		list.live.state = 'connected';
		list.live.panes = [pane('t1'), pane('t3')];
		list.render();
		expect(list.el.findAll('herdr-list-connecting')).toHaveLength(0);
		expect(list.el.findAll('herdr-agent-list-cached')).toHaveLength(0);
		expect(names(list.el)).toEqual(['agent-t1', 'agent-t3']);
	});

	it('drops the rows kept while the runtime connected elsewhere: another machine’s panes', async () => {
		const store = memoryStore();
		const { timers } = manualTimers();
		const before = { ...defaultLocalRuntime(), kind: 'herdr-core' as const, target: 'ssh' as const, host: 'xl' };
		const seeded = new AgentRowCache(store, timers);
		seeded.remember(before.id, [pane('t1')], new Map(), runtimeConnectionKey(before));
		seeded.remember('other', [pane('t9')], new Map(), runtimeConnectionKey({ ...before, host: 'asher' }));
		seeded.flush();

		// The same runtime, its host edited to another machine.
		const cache = new AgentRowCache(store, timers);
		const list = mountedList(cache, { ...before, host: 'oma' });
		await list.open();
		expect(list.el.findAll('herdr-agent-list-cached')).toHaveLength(0);
		expect(list.el.find('herdr-list-connecting').textContent).not.toContain('from last time');
		cache.flush();
		expect(Object.keys(store.data.get(ROW_CACHE_KEY) as object)).toEqual(['other']);
		// Unchanged fields read as before; trimmed spaces are no edit.
		const kept = new AgentRowCache(store, timers);
		expect(kept.read('other', runtimeConnectionKey({ ...before, host: ' asher ' }))?.rows).toHaveLength(1);
	});

	it('says it is connecting, not that nothing is there, when nothing is cached', async () => {
		const { timers } = manualTimers();
		const list = mountedList(new AgentRowCache(memoryStore(), timers));
		await list.open();
		expect(list.el.find('herdr-list-connecting').textContent).toMatch(/^Connecting to .+…$/);
		expect(list.el.findAll('herdr-agent-row')).toHaveLength(0);
	});

	it('keeps the old wording once the attempt failed', async () => {
		const { timers } = manualTimers();
		const list = mountedList(new AgentRowCache(memoryStore(), timers));
		list.live.state = 'not connected';
		await list.open();
		expect(list.el.find('herdr-empty').textContent).toBe('Not connected to herdr.');
	});
});
