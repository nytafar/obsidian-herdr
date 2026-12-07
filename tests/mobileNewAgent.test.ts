/**
 * Starting agents from a phone at the vault root (`MobileAgents` in
 * `src/mobile/agentMenus.ts`): the catalog over the relay connection, its
 * default on a tap, the leaf the agent opens in, and the vault folder on the
 * host a device keeps for a runtime that names none (`src/mobile/device.ts`).
 * Also the sheet's sort options (`src/mobile/sheetModel.ts`).
 */
import type { App, WorkspaceLeaf } from 'obsidian';
import { describe, expect, it, vi } from 'vitest';
import { utf8Bytes } from '../src/bytes';
import { HcScope } from '../src/hc/scope';
import type { PaneState } from '../src/herdr/scope';
import { Menu } from './fixtures/obsidian';
import { CONTROLLED_CLAUDE_ID } from '../src/agents/catalog';
import { claudeWrapperArgv } from '../src/claude/streamWrapper';
import { MobileAgents } from '../src/mobile/agentMenus';
import type { MobileConnection } from '../src/mobile/connection';
import { hostSpace, hostVaultFolder, saveHostSpace, saveHostVaultFolder, withHostSpace, withHostVaultFolder } from '../src/mobile/device';
import {
	NO_VAULT_FOLDER_REASON,
	listOptions,
	sheetGroups,
	sheetListMenu,
	startIssue,
} from '../src/mobile/sheetModel';
import type { RuntimeConfig } from '../src/runtimes';
import { DEFAULT_SETTINGS } from '../src/settings';
import { fakeLocalStorage } from './fixtures/localStorage';

const VAULT = '/home/lasse/hvelv';

function base64(text: string): string {
	let binary = '';
	for (const byte of utf8Bytes(text)) binary += String.fromCharCode(byte);
	return btoa(binary);
}

function rig(remoteVaultPath = VAULT, found = '1\nok\n', settings: () => typeof DEFAULT_SETTINGS = () => DEFAULT_SETTINGS) {
	const runtime: RuntimeConfig = {
		id: 'device-relay',
		name: 'herdr-core',
		kind: 'herdr-core',
		target: 'ssh',
		host: '',
		binary: '',
		socketPath: '',
		remoteVaultPath,
		workspace: '',
	};
	const scope = new HcScope({ space: '', vaultPath: VAULT, vaultName: 'oh-test', remoteVaultPath: VAULT });
	scope.setSpaces([]);
	scope.reset(1, []);
	const calls: { method: string; params: Record<string, unknown> }[] = [];
	const client = {
		request: <T,>(method: string, params: unknown): Promise<T> => {
			calls.push({ method, params: params as Record<string, unknown> });
			if (method === 'machine.exec') return Promise.resolve({ code: 0, stdout: base64(found) } as T);
			if (method === 'templates.list') return Promise.resolve({ templates: [{ name: 'review' }] } as T);
			if (method === 'terminal.run') return Promise.resolve({ address: 't9', state: 'live', labels: {} } as T);
			return Promise.resolve(null as T);
		},
	};
	const connection = { runtime, scope, client, state: 'connected', agents: () => scope.list() } as unknown as MobileConnection;
	const openAgent = vi.fn((_paneId: string, _surface?: string, _into?: WorkspaceLeaf) => Promise.resolve());
	const app = {
		...fakeLocalStorage(),
		vault: { getName: () => 'oh-test' },
		workspace: { getLeavesOfType: () => [] },
	} as unknown as App;
	const agents = new MobileAgents({
		app,
		connection: () => connection,
		settings,
		openAgent,
		changed: () => {},
	});
	return { agents, connection, calls, openAgent };
}

describe('New agent from the sheet', () => {
	it('checks the catalog on the host once per connection, and starts its default at the vault root', async () => {
		const { agents, calls, openAgent } = rig();
		await agents.startAtRoot();
		await agents.startAtRoot();
		// The catalog's probe once, and the ask whether the host runs Windows once.
		expect(calls.filter((call) => call.method === 'machine.exec')).toHaveLength(2);
		const runs = calls.filter((call) => call.method === 'terminal.run').map((call) => call.params);
		expect(runs).toHaveLength(2);
		expect(runs[0]).toMatchObject({ cwd: VAULT, labels: { 'obsidian-herdr.agent': 'claude' } });
		expect(openAgent).toHaveBeenCalledWith('t9', undefined, undefined);
	});

	it('opens the new agent in the leaf it was asked from', async () => {
		const { agents, openAgent } = rig();
		const leaf = { id: 'empty-tab' } as unknown as WorkspaceLeaf;
		await agents.startAtRoot(undefined, leaf);
		expect(openAgent).toHaveBeenCalledWith('t9', undefined, leaf);
	});

	it('lists hc templates in the catalog, after the built-ins found', async () => {
		const { agents, connection } = rig();
		const catalog = await agents.catalog(connection);
		expect(catalog[0]?.isDefault).toBe(true);
		expect(catalog.map((entry) => entry.profile.name)).toContain('review');
	});

	it('builds the catalog from the settings as they are now, a synced default included, probing once', async () => {
		let settings = DEFAULT_SETTINGS;
		const { agents, connection, calls } = rig(VAULT, '1\nok\n', () => settings);
		expect((await agents.catalog(connection))[0]?.profile.id).toBe('claude');
		settings = { ...DEFAULT_SETTINGS, defaultAgents: { 'device-relay': 'template:review' } };
		expect((await agents.catalog(connection))[0]?.profile.id).toBe('template:review');
		expect(calls.filter((call) => call.method === 'machine.exec')).toHaveLength(1);
	});

	it('offers Claude Code (controlled) after Claude Code, and starts it from the + menu in the native view', async () => {
		const { agents, connection, calls, openAgent } = rig();
		connection.scope.coreVersion = '0.1.23';
		const ids = (await agents.catalog(connection)).map((entry) => entry.profile.id);
		expect(ids.slice(0, 2)).toEqual(['claude', CONTROLLED_CLAUDE_ID]);
		Menu.shown.length = 0;
		let closed = false;
		await agents.showStartMenu({ x: 1, y: 2 }, () => {
			closed = true;
		});
		const item = Menu.shown[0]?.items.find((entry) => entry.title === 'Claude Code (controlled)');
		expect(item?.disabled).toBe(false);
		item?.click?.();
		await vi.waitFor(() => expect(openAgent).toHaveBeenCalled());
		expect(closed).toBe(true);
		const run = calls.find((call) => call.method === 'terminal.run')?.params ?? {};
		const labels = run.labels as Record<string, string>;
		const session = labels['gjetr.stream'] ?? '';
		expect(session).toMatch(/^[0-9a-f-]{36}$/);
		expect(run).toMatchObject({
			argv: claudeWrapperArgv({ binary: 'claude', sessionId: session, resume: false, permissionMode: 'manual', resumeReport: true }),
			keep: true,
			cwd: VAULT,
			labels: { 'obsidian-herdr.agent': 'claude', 'gjetr.stream.view': 'stream', 'gjetr.stream.mode': 'manual' },
		});
		expect(openAgent).toHaveBeenCalledWith('t9', 'native', undefined);
	});

	it('starts nothing without a vault folder on the host', async () => {
		const { agents, calls } = rig('');
		expect(agents.startIssue()).toBe(NO_VAULT_FOLDER_REASON);
		await agents.startAtRoot();
		expect(calls.some((call) => call.method === 'terminal.run')).toBe(false);
	});
});

describe('startIssue', () => {
	it('says what is missing, the connection first', () => {
		expect(startIssue({ connected: false, runtimeVaultPath: VAULT })).toBe('Not connected.');
		expect(startIssue({ connected: true, runtimeVaultPath: ' ' })).toBe(NO_VAULT_FOLDER_REASON);
		expect(startIssue({ connected: true, runtimeVaultPath: VAULT })).toBeNull();
	});
});

describe('the vault folder on the host', () => {
	it('is kept per runtime on this device, without a trailing slash', () => {
		const app = fakeLocalStorage() as unknown as App;
		expect(hostVaultFolder(app, 'device-relay')).toBe('');
		saveHostVaultFolder(app, 'device-relay', ' /home/lasse/hvelv/ ');
		expect(hostVaultFolder(app, 'device-relay')).toBe('/home/lasse/hvelv');
		saveHostVaultFolder(app, 'device-relay', '');
		expect(hostVaultFolder(app, 'device-relay')).toBe('');
	});

	it('fills a runtime that names no vault path, and never overrides one that does', () => {
		expect(withHostVaultFolder({ remoteVaultPath: '' }, VAULT)).toEqual({ remoteVaultPath: VAULT });
		expect(withHostVaultFolder({ remoteVaultPath: '/synced' }, VAULT)).toEqual({ remoteVaultPath: '/synced' });
		const runtime = { remoteVaultPath: '' };
		expect(withHostVaultFolder(runtime, '')).toBe(runtime);
		// The space from a pairing link, the same way (ADR-0015).
		expect(withHostSpace({ workspace: '' }, 'hvelv')).toEqual({ workspace: 'hvelv' });
		expect(withHostSpace({ workspace: 'synced' }, 'hvelv')).toEqual({ workspace: 'synced' });
	});

	it('keeps the space from a pairing link per runtime on this device', () => {
		const app = fakeLocalStorage() as unknown as App;
		saveHostSpace(app, 'device-relay', ' hvelv ');
		expect(hostSpace(app, 'device-relay')).toBe('hvelv');
		saveHostSpace(app, 'device-relay', '');
		expect(hostSpace(app, 'device-relay')).toBe('');
	});
});

function agent(paneId: string, extra: Partial<PaneState> = {}): PaneState {
	return {
		paneId,
		workspaceId: 's1',
		tabId: '',
		agent: 'claude',
		name: paneId,
		agentStatus: 'idle',
		title: '',
		label: '',
		cwd: VAULT,
		focused: false,
		tokens: {},
		statusChangedSeq: 0,
		...extra,
	};
}

describe('the sheet’s sort', () => {
	it('offers status, name and recent activity, and remembers recent', () => {
		const menu = sheetListMenu({ groupBy: 'tab', sort: 'recent' });
		expect(menu.filter((item) => item.section === 'sort').map((item) => [item.label, item.checked])).toEqual([
			['Status', false],
			['Name', false],
			['Recent activity', true],
		]);
		expect(menu.find((item) => item.label === 'Name')?.next).toEqual({ groupBy: 'tab', sort: 'alphabetical' });
		expect(listOptions({ sort: 'recent' }, { groupBy: 'tab', sort: 'priority' }).sort).toBe('recent');
	});

	it('orders by recent activity: a change seen live first, then the snapshot’s status time, pins on top', () => {
		const statusMs: Record<string, number> = { old: 100, newer: 300, live: 50, pinned: 10 };
		const groups = sheetGroups({
			agents: [
				agent('old'),
				agent('newer'),
				agent('live', { statusChangedSeq: 2 }),
				agent('pinned', { pinned: true }),
			],
			tabLabels: new Map(),
			vaultPath: VAULT,
			options: { groupBy: 'none', sort: 'recent' },
			statusMs: (paneId) => statusMs[paneId],
		});
		expect(groups[0]?.rows.map((row) => row.paneId)).toEqual(['pinned', 'live', 'newer', 'old']);
	});
});
