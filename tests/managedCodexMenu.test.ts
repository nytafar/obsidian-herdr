/**
 * "Codex (managed)" in the + menu, wired as the plugin wires it (spec 0.12.0,
 * §8.1, §11.1): the real `ListRuntime` with the kinds `createKinds` builds
 * from the plugin's environment, the `AgentCatalogs` main.ts builds over it,
 * and a fake herdr-core behind `hc connect`. Only the process spawn and this
 * machine's file system are stood in for. Each piece has its unit tests; this
 * one asks whether they are joined in the order the plugin runs them.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DiscoveryDeps } from '../src/herdr/binary';
import type { HcSpawn } from '../src/hc/connection';
import { fakeSpawner, settle, type FakeCore } from './fixtures/fakeHc';

/** The spawn the plugin's `spawnHcProcess` hands each `hc connect` to, per test. */
let spawnNow: HcSpawn | null = null;
vi.mock('../src/hc/spawnProcess', () => ({
	spawnHcProcess: ((argv, env) => {
		if (!spawnNow) throw new Error('no fake hc in this test');
		return spawnNow(argv, env);
	}) satisfies HcSpawn,
}));

/** This machine as the tests have it: `hc` and `codex` in /usr/local/bin, no login shell answering. */
const MACHINE: DiscoveryDeps = {
	isExecutable: (path) => path === '/usr/local/bin/hc' || path === '/usr/local/bin/codex',
	run: () => Promise.resolve({ stdout: '', stderr: '', code: 1 }),
	env: { PATH: '/usr/bin' },
	home: '/home/lasse',
	os: 'linux',
};
vi.mock('../src/herdr/binary', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../src/herdr/binary')>();
	return {
		...actual,
		defaultDeps: () => MACHINE,
		resolveHerdrBinary: (options: Parameters<typeof actual.resolveHerdrBinary>[0], deps?: DiscoveryDeps) =>
			actual.resolveHerdrBinary(options, deps ?? MACHINE),
	};
});

const { AgentCatalogs } = await import('../src/agents/catalogs');
const { ListRuntime } = await import('../src/runtime/listRuntime');
const { startMenuItems } = await import('../src/views/startMenu');
const { PREFLIGHT_SCRIPT, serverLabels, commitLabels, tuiLabels, UNFINISHED_GRACE_MS } = await import('../src/codex/managed');
const { managedAgentsOf } = await import('../src/hc/managedAgents');
const { useHostTimers } = await import('../src/hostTimers');
const { setTimer, clearTimer } = await import('../src/timers');
const { PREFLIGHT_NOT_RUN } = await import('../src/hc/managedAgents');
const { newRuntime, defaultLocalRuntime } = await import('../src/runtimes');
const { DEFAULT_SETTINGS } = await import('../src/settings');
type RuntimeConfig = import('../src/runtimes').RuntimeConfig;
type HerdrSettings = import('../src/settings').HerdrSettings;
type ListRuntimeHooks = import('../src/runtime/listRuntime').ListRuntimeHooks;
type AgentCatalogsT = import('../src/agents/catalogs').AgentCatalogs;
type ListRuntimeT = import('../src/runtime/listRuntime').ListRuntime;

/** What the preflight prints on a host where managed Codex can start. */
const PREFLIGHT_PASSED = [
	'os=Linux',
	'bin=/home/lasse/.local/bin/codex',
	'ver=codex-cli 0.174.0',
	'listen=1',
	'remote=1',
	'dir=/run/user/1000/gjetr/codex',
	'ok',
].join('\n');

const b64 = (text: string) => Buffer.from(text).toString('base64');

const OMA: RuntimeConfig = {
	...newRuntime('herdr-core', 'ssh', ['local'], () => 0.25),
	host: 'lasse@oma',
	remoteVaultPath: '/home/lasse/hvelv',
	workspace: 'hvelv',
};
const LOCAL: RuntimeConfig = { ...defaultLocalRuntime(), kind: 'herdr-core' };

interface Rig {
	runtime: ListRuntimeT;
	catalogs: AgentCatalogsT;
	cores: FakeCore[];
	settings: HerdrSettings;
	/** Preflights asked and not answered yet, by core and id. */
	preflights: { core: FakeCore; id: number; params: Record<string, unknown> }[];
	refreshed: () => number;
	menu(): Promise<string[]>;
}

const rigs: Rig[] = [];
let platform: PropertyDescriptor | undefined;

beforeEach(() => {
	platform = Object.getOwnPropertyDescriptor(process, 'platform');
});

afterEach(() => {
	for (const rig of rigs.splice(0)) rig.runtime.dispose({ disconnected: () => undefined, kindsStopped: () => undefined });
	if (platform) Object.defineProperty(process, 'platform', platform);
	spawnNow = null;
});

function rig(runtimeConfig: RuntimeConfig, os: NodeJS.Platform, more: Partial<HerdrSettings> = {}, terminals: unknown[] = []): Rig {
	Object.defineProperty(process, 'platform', { value: os, configurable: true });
	const preflights: Rig['preflights'] = [];
	const { spawn, cores } = fakeSpawner((core) => {
		core.handlers.set('events.subscribe', () => ({ seq: 1, channel: 1, terminals }));
		core.handlers.set('doc.get', () => ({ value: { spaces: [{ id: 's1', name: 'hvelv' }] }, version: 1 }));
		core.handlers.set('templates.list', () => ({ templates: [] }));
		core.handlers.set('server.status', () => ({}));
		core.handlers.set('machine.exec', (params, owner, id) => {
			const argv = (params.argv as string[] | undefined) ?? [];
			if (argv[2] === PREFLIGHT_SCRIPT) {
				// Held: the test answers it, as a host running Codex three times would, later.
				preflights.push({ core: owner, id, params });
				return Buffer.alloc(0);
			}
			// The agent probe: every program it asked for is there.
			return { code: 0, stdout: b64('1\n2\n3\n4\n5\n6\n7\n8\nok') };
		});
	});
	spawnNow = spawn;
	const settings: HerdrSettings = {
		...structuredClone(DEFAULT_SETTINGS),
		runtimes: [runtimeConfig],
		activeRuntime: runtimeConfig.id,
		...more,
	};
	let refreshes = 0;
	let catalogs: AgentCatalogsT | null = null;
	const hooks: ListRuntimeHooks = {
		wireScope: () => undefined,
		refreshList: () => {
			refreshes++;
		},
		drawStatusBar: () => undefined,
		connectionChanged: () => undefined,
		// As main.ts: the catalog's probe once the connection is live.
		primed: (connection) => catalogs?.connected(connection),
		runtimesRetained: () => undefined,
		saveDeviceChoice: () => undefined,
		updateSettingsTab: () => undefined,
		settingsTabShown: () => false,
		openTerminal: () => Promise.resolve(),
		detachTerminalLeaves: () => undefined,
		retargetTerminalLeaves: () => undefined,
		defaultAgent: () => Promise.resolve({ kind: 'claude' }),
		vaultId: () => Promise.resolve('gv-0123456789abcdef'),
		configDir: () => '.config',
	};
	// The real kinds, from the plugin's environment (no `kinds` option).
	const runtime = new ListRuntime(
		{
			settings: () => settings,
			saveSettings: () => Promise.resolve(),
			vaultPath: () => (os === 'darwin' ? '/Users/lasse/Vaults/hvelv' : '/home/lasse/hvelv'),
			vaultName: () => 'hvelv',
			extraPath: () => '',
			spawnEnv: () => ({}),
			notice: () => undefined,
			confirm: () => Promise.resolve(true),
			clientId: () => 'client-1',
			pluginVersion: () => '0.12.0',
		},
		hooks,
	);
	// As main.ts builds its `agentCatalogs`.
	catalogs = new AgentCatalogs({
		connection: () => runtime.current,
		endpoint: () => runtime.endpoint,
		settings: () => settings,
		probe: (connection, programs) =>
			runtime.endpoints.kindOf(connection.endpoint.runtime.kind).probeAgents?.(connection, programs) ?? null,
		nativeReachable: (config) => runtime.endpoints.nativeReachable(config),
		managedCodex: (config) => runtime.endpoints.managedCodex(config),
		changed: () => {
			refreshes++;
		},
	});
	const built: Rig = {
		runtime,
		catalogs,
		cores,
		settings,
		preflights,
		refreshed: () => refreshes,
		menu: async () => startMenuItems(await catalogs.catalog()).map((item) => item.title),
	};
	rigs.push(built);
	return built;
}

/** The settings' status line for managed Codex, as the active runtime's status gives it. */
const managedLine = (r: Rig) => r.runtime.status().details.find((line) => line.text.startsWith('Codex (managed):'));

/** The published client's state, as `HcClient` has it. */
const stateOf = (r: Rig): unknown => (r.runtime.current?.client as { state?: unknown } | undefined)?.state;

async function connect(r: Rig): Promise<void> {
	await r.runtime.reconnect();
	for (let tick = 0; tick < 8; tick++) await settle();
}

async function answerPreflights(r: Rig, stdout: string): Promise<void> {
	for (const asked of r.preflights.splice(0)) asked.core.reply(asked.id, { code: 0, stdout: b64(stdout) });
	for (let tick = 0; tick < 8; tick++) await settle();
}

describe('Codex (managed) in the + menu, wired as the plugin wires it (§8.1, §11.1)', () => {
	it('a local Linux runtime offers it once the connection preflight answered', async () => {
		const r = rig(LOCAL, 'linux');
		await connect(r);
		expect(stateOf(r)).toBe('connected');
		// Asked once, from the vault's folder, on the connection's own core.
		expect(r.preflights).toHaveLength(1);
		expect((r.preflights[0]!.params.argv as string[]).slice(3)).toEqual(['sh', '/home/lasse/hvelv', 'codex']);
		expect(await r.menu()).not.toContain('Codex (managed)');
		expect(r.runtime.endpoints.managedCodexReason(LOCAL)).toBe(PREFLIGHT_NOT_RUN);
		expect(managedLine(r)?.text).toBe('Codex (managed): checking Codex on the agent host…');

		const before = r.refreshed();
		let statusDrawn = 0;
		r.runtime.statusSource().onChange(() => statusDrawn++);
		await answerPreflights(r, PREFLIGHT_PASSED);
		const menu = await r.menu();
		expect(menu).toContain('Codex (managed)');
		expect(menu.indexOf('Codex (managed)')).toBe(menu.indexOf('Codex') + 1);
		expect(r.runtime.endpoints.managedCodexReason(LOCAL)).toBeNull();
		expect(managedLine(r)).toEqual({ text: 'Codex (managed): offered, Codex 0.174.0 at /home/lasse/.local/bin/codex.' });
		// The list (the + tooltip) and the settings' status lines are told the answer landed.
		expect(r.refreshed()).toBeGreaterThan(before);
		expect(statusDrawn).toBeGreaterThan(0);
	});

	it('an SSH runtime from a Mac offers it with the hidden preview on, once the preflight answered', async () => {
		const r = rig(OMA, 'darwin', { codexManagedRemotePreview: true });
		await connect(r);
		expect(stateOf(r)).toBe('connected');
		expect(r.preflights).toHaveLength(1);
		// From the vault's folder on the agents' host, never this Mac's.
		expect((r.preflights[0]!.params.argv as string[]).slice(3)).toEqual(['sh', '/home/lasse/hvelv', 'codex']);
		expect(await r.menu()).not.toContain('Codex (managed)');

		await answerPreflights(r, PREFLIGHT_PASSED);
		const menu = await r.menu();
		expect(menu).toContain('Codex (managed)');
		expect(r.runtime.endpoints.managedCodexReason(OMA)).toBeNull();
	});

	it('an SSH runtime from a Mac without the preview says the platform rule, and asks no preflight', async () => {
		const r = rig(OMA, 'darwin');
		await connect(r);
		expect(r.preflights).toHaveLength(0);
		expect(await r.menu()).not.toContain('Codex (managed)');
		expect(r.runtime.endpoints.managedCodexReason(OMA)).toBe('managed Codex is not available from this device yet');
		expect(managedLine(r)).toEqual({ text: 'Codex (managed): not offered, managed Codex is not available from this device yet.' });
	});

	it('a socket folder too deep for a Unix socket path is no offer: the verdict checks the whole path a start would use', async () => {
		const r = rig(LOCAL, 'linux');
		await connect(r);
		const deep = `/run/user/1000/${'very-long-runtime-folder-'.repeat(3)}/gjetr/codex`;
		await answerPreflights(r, PREFLIGHT_PASSED.replace('dir=/run/user/1000/gjetr/codex', `dir=${deep}`));
		expect(await r.menu()).not.toContain('Codex (managed)');
		const reason = r.runtime.endpoints.managedCodexReason(LOCAL);
		expect(reason).toMatch(/^the socket path in \/run\/user\/1000\/.* would be \d+ bytes, more than a Unix socket takes$/);
		expect(managedLine(r)?.text).toBe(`Codex (managed): not offered, ${reason}.`);
	});

	it('a failed preflight leaves plain Codex and gives its reason', async () => {
		const r = rig(OMA, 'darwin', { codexManagedRemotePreview: true });
		await connect(r);
		await answerPreflights(r, PREFLIGHT_PASSED.replace('ver=codex-cli 0.174.0', 'ver=codex-cli 0.160.0'));
		const menu = await r.menu();
		expect(menu).toContain('Codex');
		expect(menu).not.toContain('Codex (managed)');
		expect(r.runtime.endpoints.managedCodexReason(OMA)).toBe('Codex 0.160.0 is older than 0.172.0, the first that managed mode runs');
		expect(managedLine(r)).toEqual({
			text: 'Codex (managed): not offered, Codex 0.160.0 is older than 0.172.0, the first that managed mode runs.',
			warning: true,
		});
	});

	it('the preview turned on while connected makes an existing binding managed at once, with no terminal event (§8.1)', async () => {
		const bindingId = '0000000a-0000-4000-8000-000000000000';
		const scope = 'space:s1';
		const socket = '/run/user/1000/gjetr/codex/0000000a-1.sock';
		const codex = { path: '/home/lasse/.local/bin/codex', version: '0.174.0' };
		const labels = {
			...serverLabels({ bindingId, scope, generation: 1, socket, codex }),
			...commitLabels('thread-a'),
		};
		const server = { address: 't1', name: 'gjetr-codex-0000000a', state: 'live', cwd: '/home/lasse/hvelv', cols: 80, rows: 24, turn: 0, status: { state: 'idle' }, labels };
		const binding = { session: { agent: 'codex', endpointId: OMA.id, scope, bindingId, sessionId: 'thread-a', generation: 1 }, socket, codex, server: 't1', tui: null };
		const tui = {
			address: 't2',
			name: 'gjetr-codex-0000000a-t',
			state: 'live',
			cwd: '/home/lasse/hvelv',
			cols: 80,
			rows: 24,
			turn: 0,
			status: { state: 'idle' },
			labels: { 'obsidian-herdr.agent': 'codex', 'herdr.space': 's1', ...tuiLabels(binding) },
		};
		const r = rig(OMA, 'darwin', {}, [server, tui]);
		await connect(r);
		const agents = managedAgentsOf(r.runtime.current?.scope);
		expect(agents?.scopeKey()).toBe(scope);
		expect(agents?.pane('t2')).toBeNull();
		r.settings.codexManagedRemotePreview = true;
		// What main.ts runs when data.json changed under it (onExternalSettingsChange).
		r.runtime.settingsChanged();
		expect(agents?.pane('t2')?.role).toBe('tui');
	});

	it('a start abandoned young on a client the platform rule refuses is offered for Remove once its grace ends, and the settings redraw (§8.2)', async () => {
		// The plugin's timers are Node's own, out of a fake clock's reach: the wait for the grace is held here instead.
		const graceWaits: (() => void)[] = [];
		useHostTimers({
			set: (handler, ms) => (ms === UNFINISHED_GRACE_MS ? (graceWaits.push(handler), { held: true }) : setTimer(handler, ms)),
			clear: (timer) => {
				if (!(timer as { held?: boolean }).held) clearTimer(timer as Parameters<typeof clearTimer>[0]);
			},
		});
		vi.useFakeTimers({ toFake: ['Date'] });
		try {
			const bindingId = '0000000b-0000-4000-8000-000000000000';
			const scope = 'space:s1';
			const socket = '/run/user/1000/gjetr/codex/0000000b-1.sock';
			const codex = { path: '/home/lasse/.local/bin/codex', version: '0.174.0' };
			// Another window's start, just begun: no thread yet, and its window went.
			const labels = serverLabels({ bindingId, scope, generation: 1, socket, codex, startedAt: Date.now() });
			const server = { address: 't1', name: 'gjetr-codex-0000000b', state: 'live', cwd: '/home/lasse/hvelv', cols: 80, rows: 24, turn: 0, status: { state: 'idle' }, labels };
			// A Mac without the preview: refused.
			const r = rig(OMA, 'darwin', {}, [server]);
			await connect(r);
			// What the settings tab reads for its status lines, and hears change by (src/settingsTab/tab.ts).
			const unfinished = (): string[] =>
				managedAgentsOf(r.runtime.endpoints.session(OMA.id)?.scope)
					?.unfinishedStarts()
					.map((start) => start.address) ?? [];
			let redraws = 0;
			const off = r.runtime.statusSource().onChange(() => void redraws++);
			expect(unfinished()).toEqual([]);
			expect(graceWaits).toHaveLength(1);
			// The grace ends on a quiet core: the settings read it as it is now, and the wake tells them.
			vi.setSystemTime(Date.now() + UNFINISHED_GRACE_MS);
			expect(unfinished()).toEqual(['t1']);
			graceWaits[0]?.();
			for (let tick = 0; tick < 4; tick++) await settle();
			expect(redraws).toBeGreaterThan(0);
			off();
		} finally {
			vi.useRealTimers();
			useHostTimers({ set: (handler, ms) => setTimer(handler, ms), clear: (timer) => clearTimer(timer as Parameters<typeof clearTimer>[0]) });
		}
	});

	it('the preview turned on while connected asks the preflight then, not only on the next connection', async () => {
		const r = rig(OMA, 'darwin');
		await connect(r);
		expect(r.preflights).toHaveLength(0);
		r.settings.codexManagedRemotePreview = true;
		// Opening the menu, or the settings, is what notices.
		expect(await r.menu()).not.toContain('Codex (managed)');
		for (let tick = 0; tick < 8; tick++) await settle();
		expect(r.preflights).toHaveLength(1);
		await answerPreflights(r, PREFLIGHT_PASSED);
		expect(await r.menu()).toContain('Codex (managed)');
	});
});
