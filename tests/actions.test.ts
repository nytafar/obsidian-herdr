import { describe, expect, it } from 'vitest';
import {
	AGENT_NAME_RE,
	AGENT_START_RETRY_MS,
	HerdrActions,
	buildAgentName,
	chooseSplitTarget,
	folderName,
	normalizePosixPath,
	resolveFolderPath,
	sanitizeAgentName,
	type ActionHost,
	type AgentPaneSummary,
	type Requester,
} from '../src/actions';
import { HerdrError } from '../src/herdr/client';
import type { HerdrSettings } from '../src/settings';
import {
	defaultLocalRuntime,
	defaultRuntimeSettings,
	newRuntime,
	type RuntimeConfig,
} from '../src/runtimes';
import type { PaneInfo } from '../src/herdr/types.gen';
import type { StartAgentOptions } from '../src/runtime/kind';

const VAULT = '/Users/lasse/Vaults/hvelv';

function settings(overrides: Partial<HerdrSettings> = {}): HerdrSettings {
	return {
		...defaultRuntimeSettings(),
		agentListSort: 'priority',
		agentListGroupBy: 'tab',
		notifications: {
			statusBar: true,
			blocked: { notice: true, os: true },
			done: { notice: true, os: false },
		},
		agentProfiles: [],
		hiddenAgents: [],
		defaultAgents: {},
		agentNamePattern: '{folder}',
		terminalFontFamily: '',
		terminalTheme: 'obsidian',
		defaultView: 'terminal',
		terminalEngine: 'ghostty-web',
		terminalCursorStyle: 'block',
		terminalCursorBlink: true,
		terminalFontSize: 0,
		terminalScrollbackMb: 10,
		nativeToolGroups: 'highlight',
		nativeAutoTrustFolders: false,
		nativePromptBoxStyle: 'divided',
		nativeContextReadout: 'detail',
		commandUsage: {},
		openTerminalAfterStart: true,
		splitIntoFolderTab: true,
		panesPerTab: 2,
		folderHoverButton: true,
		extraPath: '',
		defaultAttachMode: 'control',
		terminalPlacement: 'split-right',
		terminalTab: 'per-agent',
		terminalTitleSource: 'agent',
		agentListRowClick: 'terminal',
		pinnedPanes: {},
		claudeSessions: {},
		voiceProfiles: [],
		...overrides,
	};
}

function pane(overrides: Partial<PaneInfo> & { pane_id: string }): PaneInfo {
	return {
		terminal_id: `term_${overrides.pane_id}`,
		workspace_id: 'w4',
		tab_id: 'w4:t9',
		focused: false,
		agent_status: 'idle',
		revision: 1,
		...overrides,
	};
}

interface Fake {
	host: ActionHost;
	actions: HerdrActions;
	calls: { method: string; params: unknown }[];
	/** The connection generation each call went out on, in the same order. */
	generations: number[];
	notices: string[];
	opened: string[];
	/** Pane and endpoint of every `detachTerminalLeaves`, in order (issue #66). */
	detached: { paneId: string; endpointId: string }[];
	/** Pane and endpoint of every `forgetPane`, in order. */
	forgotten: { paneId: string; endpointId: string }[];
	responses: Map<string, unknown>;
	taken: Set<string>;
	clock: { now: number };
	/** Replaces the client, as a reconnect does, without telling the caller. */
	reconnect(): void;
}

function fake(options: {
	settings?: HerdrSettings;
	/** The runtime the actions go to; the local herdr unless a case says otherwise. */
	runtime?: RuntimeConfig;
	workspaceId?: string | null;
	responses?: Record<string, unknown>;
	/** Agent panes the scope would report, for the split choice (issue #29). */
	agentPanes?: AgentPaneSummary[];
	/** The runtime's default agent from its catalog (issue #125); absent is Claude. */
	defaultAgent?: StartAgentOptions | null;
	/** This machine's OS; absent is not Windows. */
	platform?: NodeJS.Platform;
	/** This process's environment, for a Windows pane's Path. */
	processEnv?: NodeJS.ProcessEnv;
	/** The registry's current Path; a function to make it fail. */
	registryPath?: string | null | (() => Promise<string | null>);
} = {}): Fake {
	const calls: { method: string; params: unknown }[] = [];
	const generations: number[] = [];
	const notices: string[] = [];
	const opened: string[] = [];
	const detached: { paneId: string; endpointId: string }[] = [];
	const forgotten: { paneId: string; endpointId: string }[] = [];
	const taken = new Set<string>();
	const clock = { now: 0 };
	const client = { generation: 0 };
	const responses = new Map<string, unknown>(
		Object.entries(options.responses ?? {}),
	);
	// One connection, captured: calls made through it record the generation they
	// went out on, so a reconnect mid-action is visible in the transcript.
	const over =
		(generation: number): Requester =>
		async <T,>(method: string, params: unknown): Promise<T> => {
			calls.push({ method, params });
			generations.push(generation);
			const entry = responses.get(method);
			const value = typeof entry === 'function' ? (entry as () => unknown)() : entry;
			if (value instanceof Error) throw value;
			return value as T;
		};
	const host: ActionHost = {
		settings: () => options.settings ?? settings(),
		runtime: () => options.runtime ?? defaultLocalRuntime(),
		...(options.platform ? { platform: () => options.platform as NodeJS.Platform } : {}),
		...(options.processEnv ? { processEnv: () => options.processEnv as NodeJS.ProcessEnv } : {}),
		...(options.registryPath !== undefined
			? {
					windowsRegistryPath:
						typeof options.registryPath === 'function'
							? options.registryPath
							: async () => options.registryPath as string | null,
				}
			: {}),
		workspaceId: () => (options.workspaceId === undefined ? 'w4' : options.workspaceId),
		request: <T,>(method: string, params: unknown): Promise<T> =>
			over(client.generation)<T>(method, params),
		connection: () => over(client.generation),
		takenAgentNames: () => new Set(taken),
		agentPanes: () => options.agentPanes ?? [],
		vaultName: () => 'hvelv',
		notice: (message) => notices.push(message),
		openTerminal: async (paneId) => {
			opened.push(paneId);
		},
		detachTerminalLeaves: (paneId, endpointId) => {
			detached.push({ paneId, endpointId });
		},
		forgetPane: (paneId, endpointId) => {
			forgotten.push({ paneId, endpointId });
		},
		sleep: async (ms) => {
			clock.now += ms;
		},
		now: () => clock.now,
		...(options.defaultAgent !== undefined ? { defaultAgent: async () => options.defaultAgent ?? null } : {}),
	};
	return {
		host,
		actions: new HerdrActions(host),
		calls,
		generations,
		notices,
		opened,
		detached,
		forgotten,
		responses,
		taken,
		clock,
		reconnect: () => {
			client.generation++;
		},
	};
}

describe('normalizePosixPath', () => {
	it('collapses slashes, dots and parents', () => {
		expect(normalizePosixPath('/a//b/./c')).toBe('/a/b/c');
		expect(normalizePosixPath('/a/b/../c')).toBe('/a/c');
		expect(normalizePosixPath('/..')).toBe('/');
		expect(normalizePosixPath('a/b/')).toBe('a/b');
		expect(normalizePosixPath('')).toBe('.');
	});
});

describe('resolveFolderPath', () => {
	it('resolves vault-relative paths against the vault base path', () => {
		expect(resolveFolderPath('projects/herdr', { basePath: VAULT })).toBe(
			`${VAULT}/projects/herdr`,
		);
	});

	it('maps the vault root itself', () => {
		expect(resolveFolderPath('', { basePath: VAULT })).toBe(VAULT);
		expect(resolveFolderPath('/', { basePath: VAULT })).toBe('/');
		expect(resolveFolderPath('.', { basePath: VAULT })).toBe(VAULT);
	});

	it('prefers the remote vault path when a remote profile is on', () => {
		expect(
			resolveFolderPath('notes', { basePath: VAULT, remoteVaultPath: '/home/lasse/hvelv' }),
		).toBe('/home/lasse/hvelv/notes');
	});

	it('ignores an empty remote path and a trailing slash on the root', () => {
		expect(resolveFolderPath('notes', { basePath: `${VAULT}/`, remoteVaultPath: '  ' })).toBe(
			`${VAULT}/notes`,
		);
	});

	it('passes an absolute path through', () => {
		expect(resolveFolderPath('/tmp/x', { basePath: VAULT })).toBe('/tmp/x');
	});

	// Came from the deleted ssh.ts `resolveCwd`, which this helper replaces.
	it('normalises leading dots and trailing slashes', () => {
		const roots = { basePath: VAULT, remoteVaultPath: '/home/lasse/hvelv/' };
		expect(resolveFolderPath('./notes/', roots)).toBe('/home/lasse/hvelv/notes');
		expect(resolveFolderPath('.', roots)).toBe('/home/lasse/hvelv');
	});

	it('handles spaces and unicode in folder names', () => {
		expect(resolveFolderPath('Møter og notater/2026', { basePath: VAULT })).toBe(
			`${VAULT}/Møter og notater/2026`,
		);
	});
});

describe('folderName', () => {
	it('takes the last segment', () => {
		expect(folderName('/a/b/c')).toBe('c');
		expect(folderName('/a/b/c/')).toBe('c');
		expect(folderName('/')).toBe('/');
	});
});

describe('sanitizeAgentName', () => {
	const cases: [string, string][] = [
		['notes', 'notes'],
		['My Notes', 'my-notes'],
		['Møter og notater', 'm-ter-og-notater'],
		['2026-planning', 'a-2026-planning'],
		['---', 'agent'],
		['', 'agent'],
		['__weird__', 'weird'],
		['UPPER_CASE-1', 'upper_case-1'],
	];

	for (const [input, expected] of cases) {
		it(`turns ${JSON.stringify(input)} into ${expected}`, () => {
			expect(sanitizeAgentName(input)).toBe(expected);
		});
	}

	it('always produces a name herdr accepts', () => {
		const inputs = ['x'.repeat(80), '漢字', '1', 'a b  c', 'trailing-', '.hidden'];
		for (const input of inputs) {
			expect(sanitizeAgentName(input)).toMatch(AGENT_NAME_RE);
		}
	});
});

describe('buildAgentName', () => {
	it('expands {folder} and {vault}', () => {
		expect(buildAgentName('{vault}-{folder}', { folder: 'Notes', vault: 'hvelv' })).toBe(
			'hvelv-notes',
		);
	});

	it('adds a suffix when the name is taken', () => {
		const taken = new Set(['notes', 'notes-2']);
		expect(buildAgentName('{folder}', { folder: 'notes', vault: 'hvelv' }, taken)).toBe('notes-3');
	});

	it('uses {n} in place of a suffix when the pattern has one', () => {
		const taken = new Set(['notes-1', 'notes-2']);
		expect(buildAgentName('{folder}-{n}', { folder: 'notes', vault: 'hvelv' }, taken)).toBe(
			'notes-3',
		);
	});

	it('keeps the suffixed name inside the 32-character limit', () => {
		const long = 'a'.repeat(40);
		const taken = new Set([sanitizeAgentName(long)]);
		const name = buildAgentName('{folder}', { folder: long, vault: 'hvelv' }, taken);
		expect(name).toMatch(AGENT_NAME_RE);
		expect(name.length).toBeLessThanOrEqual(32);
	});
});

/**
 * Obsidian's environment on Windows from before Node and Codex were installed
 * (review F4): its Path has none of the npm or Node folders, which are in the
 * registry's current Path only.
 */
const STALE_WIN_ENV: NodeJS.ProcessEnv = {
	USERPROFILE: 'C:\\Users\\marti',
	SystemRoot: 'C:\\WINDOWS',
	Path: 'C:\\WINDOWS\\system32;C:\\WINDOWS',
};
const FRESH_REGISTRY_PATH =
	'C:\\WINDOWS\\system32;C:\\WINDOWS;C:\\Program Files\\nodejs\\;C:\\Users\\marti\\AppData\\Roaming\\npm';
/** The pane Path a stale Obsidian on Windows must still hand out: extra, .local\bin, registry, own. */
const FRESH_PANE_PATH = [
	'D:\\tools',
	'C:\\Users\\marti\\.local\\bin',
	FRESH_REGISTRY_PATH,
	'C:\\WINDOWS\\system32;C:\\WINDOWS',
].join(';');

describe('a new pane on a local Windows herdr gets the registry Path (review F4)', () => {
	const win = (overrides: Parameters<typeof fake>[0] = {}): Fake =>
		fake({
			platform: 'win32',
			processEnv: STALE_WIN_ENV,
			registryPath: FRESH_REGISTRY_PATH,
			settings: settings({ extraPath: 'D:\\tools' }),
			...overrides,
		});
	const pathOf = (params: unknown): string | undefined => (params as { env?: { Path?: string } }).env?.Path;

	it('on a new tab, and on a new tab for an agent', async () => {
		const tab = win({ responses: { 'tab.create': { tab: { tab_id: 'w4:t9', label: 'notes' } } } });
		await tab.actions.newTabHere(`${VAULT}/notes`);
		expect(pathOf(tab.calls[0]?.params)).toBe(FRESH_PANE_PATH);

		const agent = win({
			responses: {
				'tab.create': { tab: { tab_id: 'w4:t9' }, root_pane: pane({ pane_id: 'w4:p9' }) },
				'pane.list': { panes: [pane({ pane_id: 'w4:p9', tab_id: 'w4:t9' })] },
				'agent.start': {},
			},
		});
		await agent.actions.startAgentHere(`${VAULT}/notes`, { kind: 'codex' });
		const create = agent.calls.find((call) => call.method === 'tab.create');
		expect(pathOf(create?.params)).toBe(FRESH_PANE_PATH);
		expect(pathOf(create?.params)?.split(';')).toContain('C:\\Users\\marti\\AppData\\Roaming\\npm');
	});

	it('on a split, and on a split for an agent', async () => {
		const split = win({ responses: { 'pane.split': { pane: pane({ pane_id: 'w4:p5' }) } } });
		await split.actions.splitHere(`${VAULT}/notes`);
		expect(pathOf(split.calls[0]?.params)).toBe(FRESH_PANE_PATH);

		const agent = win({
			agentPanes: [{ paneId: 'w4:p1', tabId: 'w4:t1', cwd: `${VAULT}/notes`, statusChangedSeq: 0 }],
			responses: {
				'pane.split': { pane: pane({ pane_id: 'w4:p2', tab_id: 'w4:t1' }) },
				'pane.list': { panes: [pane({ pane_id: 'w4:p2', tab_id: 'w4:t1' })] },
				'agent.start': {},
			},
		});
		await agent.actions.startAgentHere(`${VAULT}/notes`, { kind: 'codex' });
		expect(agent.calls[0]?.method).toBe('pane.split');
		expect(pathOf(agent.calls[0]?.params)).toBe(FRESH_PANE_PATH);
	});

	it('falls back to the Path it had when the registry cannot be read', async () => {
		const expected = 'D:\\tools;C:\\Users\\marti\\.local\\bin;C:\\WINDOWS\\system32;C:\\WINDOWS';
		for (const registryPath of [null, async () => Promise.reject(new Error('reg.exe failed'))]) {
			const f = win({ registryPath, responses: { 'pane.split': { pane: pane({ pane_id: 'w4:p5' }) } } });
			await f.actions.splitHere(`${VAULT}/notes`);
			expect(pathOf(f.calls[0]?.params)).toBe(expected);
		}
	});

	it('reads the workspace after the registry, so a runtime switch during the read is not missed', async () => {
		const order: string[] = [];
		const f = win({
			registryPath: async () => {
				order.push('registry');
				return FRESH_REGISTRY_PATH;
			},
			responses: {
				'tab.create': { tab: { tab_id: 'w4:t9' } },
				'pane.split': { pane: pane({ pane_id: 'w4:p5' }) },
			},
		});
		f.host.workspaceId = () => {
			order.push('workspace');
			return 'w4';
		};
		await f.actions.newTabHere(`${VAULT}/notes`);
		await f.actions.splitHere(`${VAULT}/notes`);
		expect(order).toEqual(['registry', 'workspace', 'registry', 'workspace']);
	});

	it('reads the registry once for an agent whose split falls back to a new tab', async () => {
		let asked = 0;
		const f = win({
			registryPath: async () => {
				asked++;
				return FRESH_REGISTRY_PATH;
			},
			agentPanes: [{ paneId: 'w4:p1', tabId: 'w4:t1', cwd: `${VAULT}/notes`, statusChangedSeq: 0 }],
			responses: {
				'pane.split': new Error('split refused'),
				'tab.create': { tab: { tab_id: 'w4:t9' }, root_pane: pane({ pane_id: 'w4:p9' }) },
				'pane.list': { panes: [pane({ pane_id: 'w4:p9', tab_id: 'w4:t9' })] },
				'agent.start': {},
			},
		});
		await f.actions.startAgentHere(`${VAULT}/notes`, { kind: 'codex' });
		expect(f.calls.map((call) => call.method).slice(0, 2)).toEqual(['pane.split', 'tab.create']);
		expect(pathOf(f.calls[1]?.params)).toBe(FRESH_PANE_PATH);
		expect(asked).toBe(1);
	});

	it('reads no registry for a pane elsewhere', async () => {
		let asked = 0;
		const f = fake({
			processEnv: STALE_WIN_ENV,
			registryPath: async () => {
				asked++;
				return FRESH_REGISTRY_PATH;
			},
			responses: { 'pane.split': { pane: pane({ pane_id: 'w4:p5' }) } },
		});
		await f.actions.splitHere(`${VAULT}/notes`);
		expect(pathOf(f.calls[0]?.params)).toBeUndefined();
		expect(asked).toBe(0);
	});
});

describe('HerdrActions.newTabHere', () => {
	it('creates a tab in the scoped workspace with cwd and label', async () => {
		const f = fake({
			responses: { 'tab.create': { tab: { tab_id: 'w4:t9', label: 'notes' } } },
		});
		await f.actions.newTabHere(`${VAULT}/notes`);
		expect(f.calls).toEqual([
			{
				method: 'tab.create',
				params: { workspace_id: 'w4', cwd: `${VAULT}/notes`, label: 'notes', focus: true },
			},
		]);
		expect(f.notices[0]).toContain('notes');
	});

	it('gives a tab on a local Windows herdr a Path its agent is found on', async () => {
		const f = fake({
			platform: 'win32',
			processEnv: STALE_WIN_ENV,
			registryPath: null,
			responses: { 'tab.create': { tab: { tab_id: 'w4:t9', label: 'notes' } } },
		});
		await f.actions.newTabHere(`${VAULT}/notes`);
		const env = (f.calls[0]?.params as { env?: { Path?: string } }).env;
		expect(env?.Path?.split(';')).toContain('C:\\Users\\marti\\.local\\bin');
		// Not over SSH, where the pane's own login shell sets the PATH.
		const ssh = fake({
			platform: 'win32',
			runtime: { ...defaultLocalRuntime(), target: 'ssh', host: 'xl', remoteVaultPath: VAULT },
			responses: { 'tab.create': { tab: { tab_id: 'w4:t9', label: 'notes' } } },
		});
		await ssh.actions.newTabHere(`${VAULT}/notes`);
		expect((ssh.calls[0]?.params as { env?: unknown }).env).toBeUndefined();
	});

	it('does nothing without a scoped workspace', async () => {
		const f = fake({ workspaceId: null });
		await f.actions.newTabHere(`${VAULT}/notes`);
		expect(f.calls).toHaveLength(0);
		expect(f.notices[0]).toContain('no herdr workspace');
	});

	it('refuses when an SSH runtime has no remote vault path (S5, M19)', async () => {
		const f = fake({
			runtime: { ...newRuntime('herdr', 'ssh', []), host: 'lasse@xl', remoteVaultPath: '   ' },
		});
		// A local macOS path would otherwise be sent to the Linux host.
		expect(await f.actions.newTabHere('/Users/lasse/Vaults/hvelv/notes')).toBeNull();
		expect(await f.actions.splitHere('/Users/lasse/Vaults/hvelv/notes')).toBeNull();
		expect(await f.actions.startAgentHere('/Users/lasse/Vaults/hvelv/notes')).toBeNull();
		expect(f.calls).toHaveLength(0);
		expect(f.notices.join(' ')).toMatch(/remote vault path/);
	});

	it('reports a herdr error as a notice', async () => {
		const f = fake({
			responses: { 'tab.create': () => new HerdrError('tab_create_failed', 'no space left') },
		});
		await f.actions.newTabHere(`${VAULT}/notes`);
		expect(f.notices[0]).toContain('tab_create_failed');
	});
});

describe('HerdrActions.splitHere', () => {
	it('splits right in the scoped workspace with the folder as cwd', async () => {
		const f = fake({ responses: { 'pane.split': { pane: pane({ pane_id: 'w4:p5' }) } } });
		const result = await f.actions.splitHere(`${VAULT}/notes`);
		expect(result?.pane_id).toBe('w4:p5');
		expect(f.calls[0]).toEqual({
			method: 'pane.split',
			params: { direction: 'right', workspace_id: 'w4', cwd: `${VAULT}/notes`, focus: true },
		});
	});
});

describe('HerdrActions.startAgentHere', () => {
	it('creates a tab, waits for the pane, then starts the agent', async () => {
		const f = fake({
			responses: {
				'tab.create': { tab: { tab_id: 'w4:t9' }, root_pane: pane({ pane_id: 'w4:p9' }) },
				'pane.list': { panes: [pane({ pane_id: 'w4:p9', tab_id: 'w4:t9' })] },
				'agent.start': { agent: { name: 'notes' } },
			},
		});
		const started = await f.actions.startAgentHere(`${VAULT}/notes`);
		expect(started).toEqual({ tabId: 'w4:t9', paneId: 'w4:p9', name: 'notes', kind: 'claude' });
		expect(f.calls.map((c) => c.method)).toEqual(['tab.create', 'pane.list', 'agent.start']);
		expect(f.calls.at(2)?.params).toEqual({ name: 'notes', kind: 'claude', pane_id: 'w4:p9' });
		expect(f.opened).toEqual(['w4:p9']);
	});

	it('polls pane.list until the pane appears', async () => {
		let call = 0;
		const f = fake({
			responses: {
				'tab.create': { tab: { tab_id: 'w4:t9' } },
				'pane.list': () =>
					++call < 3 ? { panes: [] } : { panes: [pane({ pane_id: 'w4:p9', tab_id: 'w4:t9' })] },
				'agent.start': {},
			},
		});
		const started = await f.actions.startAgentHere(`${VAULT}/notes`);
		expect(started?.paneId).toBe('w4:p9');
		expect(call).toBe(3);
	});

	it('gives up when no pane ever appears', async () => {
		const f = fake({
			responses: { 'tab.create': { tab: { tab_id: 'w4:t9' } }, 'pane.list': { panes: [] } },
		});
		const started = await f.actions.startAgentHere(`${VAULT}/notes`);
		expect(started).toBeNull();
		expect(f.notices.at(-1)).toContain('never reported a pane');
		expect(f.calls.some((c) => c.method === 'agent.start')).toBe(false);
	});

	it('retries once with a fresh name when herdr says the name is taken', async () => {
		let attempts = 0;
		const f = fake({
			responses: {
				'tab.create': { tab: { tab_id: 'w4:t9' }, root_pane: pane({ pane_id: 'w4:p9' }) },
				'pane.list': { panes: [pane({ pane_id: 'w4:p9', tab_id: 'w4:t9' })] },
				'agent.start': () =>
					++attempts === 1 ? new HerdrError('agent_name_taken', 'name in use') : {},
			},
		});
		const started = await f.actions.startAgentHere(`${VAULT}/notes`);
		expect(started?.name).toBe('notes-2');
		expect(attempts).toBe(2);
	});

	it('retries the start while the new pane is still reaching a shell prompt (M20)', async () => {
		let attempts = 0;
		const f = fake({
			responses: {
				'tab.create': { tab: { tab_id: 'w4:t9' }, root_pane: pane({ pane_id: 'w4:p9' }) },
				'pane.list': { panes: [pane({ pane_id: 'w4:p9', tab_id: 'w4:t9' })] },
				'agent.start': () =>
					++attempts < 3
						? new HerdrError('agent_pane_busy', 'agent target pane w4:p9 is not an available shell')
						: {},
			},
		});
		const started = await f.actions.startAgentHere(`${VAULT}/notes`);
		expect(started?.paneId).toBe('w4:p9');
		expect(attempts).toBe(3);
	});

	it('gives up on a pane that never reaches a prompt, and says why', async () => {
		const f = fake({
			responses: {
				'tab.create': { tab: { tab_id: 'w4:t9' }, root_pane: pane({ pane_id: 'w4:p9' }) },
				'pane.list': { panes: [pane({ pane_id: 'w4:p9', tab_id: 'w4:t9' })] },
				'agent.start': () => new HerdrError('agent_pane_unavailable', 'no live terminal'),
			},
		});
		expect(await f.actions.startAgentHere(`${VAULT}/notes`)).toBeNull();
		expect(f.notices.at(-1)).toContain('agent_pane_unavailable');
		// The retry window is bounded; the fake clock only moves when we sleep.
		expect(f.clock.now).toBeGreaterThanOrEqual(AGENT_START_RETRY_MS);
	});

	it('does not open the terminal when the setting is off', async () => {
		const f = fake({
			settings: settings({ openTerminalAfterStart: false }),
			defaultAgent: { kind: 'codex', label: 'Codex' },
			responses: {
				'tab.create': { tab: { tab_id: 'w4:t9' }, root_pane: pane({ pane_id: 'w4:p9' }) },
				'pane.list': { panes: [pane({ pane_id: 'w4:p9', tab_id: 'w4:t9' })] },
				'agent.start': {},
			},
		});
		const started = await f.actions.startAgentHere(`${VAULT}/notes`);
		expect(started?.kind).toBe('codex');
		expect(f.opened).toHaveLength(0);
	});
});

describe('HerdrActions.focusPane', () => {
	it('calls pane.focus and reports failures', async () => {
		const ok = fake({ responses: { 'pane.focus': { pane: pane({ pane_id: 'w4:p1' }) } } });
		expect(await ok.actions.focusPane('w4:p1')).toBe(true);
		expect(ok.calls[0]).toEqual({ method: 'pane.focus', params: { pane_id: 'w4:p1' } });

		const bad = fake({
			responses: { 'pane.focus': () => new HerdrError('pane_not_found', 'gone') },
		});
		expect(await bad.actions.focusPane('w4:p1')).toBe(false);
		expect(bad.notices[0]).toContain('pane_not_found');
	});
});

/**
 * Issue #29. The choice is pure, so everything about which tab wins is asserted
 * here; the `startAgentHere` cases below only check that the choice is acted on,
 * against the same fake client as the rest of this file.
 */
describe('chooseSplitTarget (issue #29)', () => {
	const NOTES = `${VAULT}/notes`;

	function agentPane(
		paneId: string,
		tabId: string,
		cwd: string,
		statusChangedSeq = 0,
	): AgentPaneSummary {
		return { paneId, tabId, cwd, statusChangedSeq };
	}

	it('opens a new tab when the workspace has no agents at all', () => {
		expect(chooseSplitTarget([], NOTES, 2)).toEqual({ kind: 'new-tab' });
	});

	it('splits the tab of the one agent already in the folder', () => {
		const panes = [agentPane('w4:p1', 'w4:t1', NOTES)];
		expect(chooseSplitTarget(panes, NOTES, 2)).toEqual({
			kind: 'split',
			paneId: 'w4:p1',
			tabId: 'w4:t1',
		});
	});

	it('opens a new tab once the folder’s tab is at the cap', () => {
		const panes = [agentPane('w4:p1', 'w4:t1', NOTES), agentPane('w4:p2', 'w4:t1', NOTES)];
		expect(chooseSplitTarget(panes, NOTES, 2)).toEqual({ kind: 'new-tab' });
		// Raising the cap makes the same tab eligible again.
		expect(chooseSplitTarget(panes, NOTES, 3)).toMatchObject({ kind: 'split', tabId: 'w4:t1' });
	});

	it('never splits at a cap of one, which is the old always-a-new-tab behaviour', () => {
		expect(chooseSplitTarget([agentPane('w4:p1', 'w4:t1', NOTES)], NOTES, 1)).toEqual({
			kind: 'new-tab',
		});
	});

	it('ignores agents in a sibling folder', () => {
		const panes = [agentPane('w4:p1', 'w4:t1', `${VAULT}/journal`)];
		expect(chooseSplitTarget(panes, NOTES, 2)).toEqual({ kind: 'new-tab' });
	});

	it('does not put a subfolder’s agent in the parent folder’s tab, or the reverse', () => {
		const parent = [agentPane('w4:p1', 'w4:t1', VAULT)];
		expect(chooseSplitTarget(parent, NOTES, 2)).toEqual({ kind: 'new-tab' });
		const child = [agentPane('w4:p1', 'w4:t1', `${NOTES}/2026`)];
		expect(chooseSplitTarget(child, NOTES, 2)).toEqual({ kind: 'new-tab' });
	});

	it('skips a tab that mixes the folder with another one', () => {
		const panes = [
			agentPane('w4:p1', 'w4:t1', NOTES),
			agentPane('w4:p2', 'w4:t1', `${VAULT}/journal`),
		];
		expect(chooseSplitTarget(panes, NOTES, 4)).toEqual({ kind: 'new-tab' });
	});

	it('picks the tab still under the cap when the folder spans two tabs', () => {
		const panes = [
			agentPane('w4:p1', 'w4:t1', NOTES),
			agentPane('w4:p2', 'w4:t1', NOTES),
			agentPane('w4:p3', 'w4:t2', NOTES),
		];
		expect(chooseSplitTarget(panes, NOTES, 2)).toEqual({
			kind: 'split',
			paneId: 'w4:p3',
			tabId: 'w4:t2',
		});
	});

	it('prefers the most recently active tab, and the most recent pane in it', () => {
		const panes = [
			agentPane('w4:p1', 'w4:t1', NOTES, 3),
			agentPane('w4:p2', 'w4:t2', NOTES, 7),
			agentPane('w4:p3', 'w4:t3', NOTES, 5),
		];
		expect(chooseSplitTarget(panes, NOTES, 2)).toEqual({
			kind: 'split',
			paneId: 'w4:p2',
			tabId: 'w4:t2',
		});
	});

	it('falls back to the first tab when nothing has a stamp yet', () => {
		const panes = [agentPane('w4:p1', 'w4:t1', NOTES), agentPane('w4:p2', 'w4:t2', NOTES)];
		expect(chooseSplitTarget(panes, NOTES, 2)).toMatchObject({ tabId: 'w4:t1' });
	});

	it('compares paths after normalisation, not as strings', () => {
		const panes = [agentPane('w4:p1', 'w4:t1', `${VAULT}//notes/`)];
		expect(chooseSplitTarget(panes, `${VAULT}/journal/../notes`, 2)).toMatchObject({
			kind: 'split',
			paneId: 'w4:p1',
		});
	});

	it('ignores panes herdr reports without a cwd or a tab', () => {
		const panes = [
			{ paneId: 'w4:p0', tabId: '', cwd: NOTES },
			{ paneId: 'w4:p1', tabId: 'w4:t1', cwd: '' },
		];
		expect(chooseSplitTarget(panes, NOTES, 2)).toEqual({ kind: 'new-tab' });
	});
});

describe('HerdrActions.startAgentHere splitting an existing tab (issue #29)', () => {
	const NOTES = `${VAULT}/notes`;

	function splitting(overrides: Parameters<typeof fake>[0] = {}): Fake {
		return fake({
			agentPanes: [{ paneId: 'w4:p1', tabId: 'w4:t1', cwd: NOTES, statusChangedSeq: 0 }],
			responses: {
				'pane.split': { pane: pane({ pane_id: 'w4:p2', tab_id: 'w4:t1' }) },
				'pane.list': { panes: [pane({ pane_id: 'w4:p2', tab_id: 'w4:t1' })] },
				'agent.start': {},
			},
			...overrides,
		});
	}

	it('splits the folder’s tab and starts the agent in the new pane', async () => {
		const f = splitting();
		const started = await f.actions.startAgentHere(NOTES);
		expect(started).toEqual({ tabId: 'w4:t1', paneId: 'w4:p2', name: 'notes', kind: 'claude' });
		expect(f.calls.map((c) => c.method)).toEqual(['pane.split', 'pane.list', 'agent.start']);
		expect(f.calls[0]?.params).toEqual({
			direction: 'right',
			target_pane_id: 'w4:p1',
			cwd: NOTES,
			focus: false,
		});
		expect(f.calls.at(2)?.params).toEqual({ name: 'notes', kind: 'claude', pane_id: 'w4:p2' });
	});

	it('creates a tab instead once the cap is reached', async () => {
		const f = fake({
			settings: settings({ panesPerTab: 1 }),
			agentPanes: [{ paneId: 'w4:p1', tabId: 'w4:t1', cwd: NOTES }],
			responses: {
				'tab.create': { tab: { tab_id: 'w4:t9' }, root_pane: pane({ pane_id: 'w4:p9' }) },
				'pane.list': { panes: [pane({ pane_id: 'w4:p9', tab_id: 'w4:t9' })] },
				'agent.start': {},
			},
		});
		const started = await f.actions.startAgentHere(NOTES);
		expect(started?.paneId).toBe('w4:p9');
		expect(f.calls.some((c) => c.method === 'pane.split')).toBe(false);
	});

	it('creates a tab when sharing a folder tab is switched off', async () => {
		const f = fake({
			settings: settings({ splitIntoFolderTab: false, panesPerTab: 4 }),
			agentPanes: [{ paneId: 'w4:p1', tabId: 'w4:t1', cwd: NOTES }],
			responses: {
				'tab.create': { tab: { tab_id: 'w4:t9' }, root_pane: pane({ pane_id: 'w4:p9' }) },
				'pane.list': { panes: [pane({ pane_id: 'w4:p9', tab_id: 'w4:t9' })] },
				'agent.start': {},
			},
		});
		const started = await f.actions.startAgentHere(NOTES);
		expect(started?.paneId).toBe('w4:p9');
		expect(f.calls.some((c) => c.method === 'pane.split')).toBe(false);
	});

	it('falls back to a new tab when the chosen pane is already gone', async () => {
		const f = splitting({
			responses: {
				'pane.split': () => new HerdrError('pane_not_found', 'pane w4:p1 not found'),
				'tab.create': { tab: { tab_id: 'w4:t9' }, root_pane: pane({ pane_id: 'w4:p9' }) },
				'pane.list': { panes: [pane({ pane_id: 'w4:p9', tab_id: 'w4:t9' })] },
				'agent.start': {},
			},
		});
		const started = await f.actions.startAgentHere(NOTES);
		expect(started).toEqual({ tabId: 'w4:t9', paneId: 'w4:p9', name: 'notes', kind: 'claude' });
		expect(f.calls.map((c) => c.method)).toEqual([
			'pane.split',
			'tab.create',
			'pane.list',
			'agent.start',
		]);
		// The stale pane is a race, not something the user has to hear about.
		expect(f.notices.join(' ')).not.toContain('pane_not_found');
	});

	it('waits for the split pane itself, never for a sibling already in the tab', async () => {
		let call = 0;
		const f = splitting({
			responses: {
				'pane.split': { pane: pane({ pane_id: 'w4:p2', tab_id: 'w4:t1' }) },
				'pane.list': () =>
					++call < 2
						? { panes: [pane({ pane_id: 'w4:p1', tab_id: 'w4:t1' })] }
						: {
								panes: [
									pane({ pane_id: 'w4:p1', tab_id: 'w4:t1' }),
									pane({ pane_id: 'w4:p2', tab_id: 'w4:t1' }),
								],
							},
				'agent.start': {},
			},
		});
		const started = await f.actions.startAgentHere(NOTES);
		expect(started?.paneId).toBe('w4:p2');
		expect(call).toBe(2);
	});
});

describe('closePane (issue #35)', () => {
	it('sends pane.close with the pane id', async () => {
		const f = fake({ responses: { 'pane.close': {} } });
		expect(await f.actions.closePane('w4:p3', 'local')).toBe(true);
		expect(f.calls).toEqual([{ method: 'pane.close', params: { pane_id: 'w4:p3' } }]);
		expect(f.notices).toEqual([]);
	});

	it('reports a refusal as an ordinary error and returns false', async () => {
		const f = fake({
			responses: {
				'pane.close': new HerdrError('pane_close_refused', 'pane w4:p3 is the last pane'),
			},
		});
		expect(await f.actions.closePane('w4:p3', 'local')).toBe(false);
		expect(f.notices).toEqual([
			'Gjetr: could not close the pane. pane w4:p3 is the last pane (pane_close_refused)',
		]);
		expect(f.forgotten).toEqual([]);
	});

	/**
	 * The ghost row: herdr replays stale `pane.updated` frames to a new
	 * subscriber (issue #90), so a row could outlive its pane, and terminating
	 * it then answered `pane_not_found` — measured against 0.8.2, which returns
	 * exactly `{"code":"pane_not_found","message":"pane w2:pZZ not found"}`. The
	 * pane being gone is what the user asked for, so the row goes too, rather
	 * than the action reporting a failure and leaving it there.
	 */
	it('takes the row with it when herdr has no such pane any more', async () => {
		const f = fake({
			responses: { 'pane.close': new HerdrError('pane_not_found', 'pane w4:p3 not found') },
		});
		expect(await f.actions.closePane('w4:p3', 'local')).toBe(true);
		expect(f.forgotten).toEqual([{ paneId: 'w4:p3', endpointId: 'local' }]);
		expect(f.detached).toEqual([{ paneId: 'w4:p3', endpointId: 'local' }]);
		expect(f.notices).toEqual([
			'Gjetr: that pane is already gone, so its row was removed from the list.',
		]);
	});

	// Issue #66: a menu-driven terminate takes the terminal tab with it.
	it('detaches the pane’s terminal leaves once the close succeeds', async () => {
		const f = fake({ responses: { 'pane.close': {} } });
		expect(await f.actions.closePane('w4:p3', 'local')).toBe(true);
		expect(f.detached).toEqual([{ paneId: 'w4:p3', endpointId: 'local' }]);
	});

	// PR #89: pane ids alias across herdrs (issue #54), and the endpoint can be
	// switched from the toolbar while `pane.close` is in flight. The leaves that
	// go are the ones on the herdr the close was aimed at, not on whichever the
	// plugin happens to be showing when it answers.
	it('detaches on the endpoint the close was aimed at, not the current one', async () => {
		const f = fake({ responses: { 'pane.close': {} } });
		const remote = 'ssh:lasse@xl:/home/lasse/.config/herdr/herdr.sock';
		expect(await f.actions.closePane('w4:p3', remote)).toBe(true);
		expect(f.detached).toEqual([{ paneId: 'w4:p3', endpointId: remote }]);
	});

	it('does not detach any terminal leaf when the close fails', async () => {
		const f = fake({
			responses: {
				'pane.close': new Error('herdr did not answer pane.close within 5000 ms'),
			},
		});
		expect(await f.actions.closePane('w4:p3', 'local')).toBe(false);
		expect(f.detached).toEqual([]);
		expect(f.forgotten).toEqual([]);
	});

	// A successful close makes the row go now rather than when the `pane.closed`
	// event comes back round, and closes the window in which the replayed
	// `pane.updated` frames for the pane could still be applied.
	it('takes the row out of the list on a successful close too', async () => {
		const f = fake({ responses: { 'pane.close': {} } });
		expect(await f.actions.closePane('w4:p3', 'local')).toBe(true);
		expect(f.forgotten).toEqual([{ paneId: 'w4:p3', endpointId: 'local' }]);
	});
});

describe('renameAgent (issue #35)', () => {
	const unsupported = new HerdrError(
		'invalid_request',
		'unknown variant `agent.rename`, expected one of `agent.list`',
	);

	it('renames through agent.rename with the pane id as target', async () => {
		const f = fake({ responses: { 'agent.rename': {} } });
		expect(await f.actions.renameAgent('w4:p3', '  notes-2 ')).toEqual({
			method: 'agent.rename',
			name: 'notes-2',
		});
		expect(f.calls).toEqual([
			{ method: 'agent.rename', params: { target: 'w4:p3', name: 'notes-2' } },
		]);
		expect(f.notices).toEqual([]);
	});

	it('falls back to pane.rename only when agent.rename is unsupported', async () => {
		const f = fake({ responses: { 'agent.rename': unsupported, 'pane.rename': {} } });
		expect(await f.actions.renameAgent('w4:p3', 'notes-2')).toEqual({
			method: 'pane.rename',
			name: 'notes-2',
		});
		expect(f.calls.map((call) => call.method)).toEqual(['agent.rename', 'pane.rename']);
		expect(f.calls[1]?.params).toEqual({ pane_id: 'w4:p3', label: 'notes-2' });
		expect(f.notices).toEqual([
			'Gjetr: this herdr cannot rename agents, so the pane label was set instead.',
		]);
	});

	// PR #89: `agent.rename` is awaited, and the event connection can be replaced
	// while it is. Both requests belong to the connection the rename started on.
	it('sends the fallback over the connection agent.rename went out on', async () => {
		const f = fake({ responses: { 'pane.rename': {} } });
		f.responses.set('agent.rename', () => {
			// herdr restarted while it was answering; the plugin reconnected.
			f.reconnect();
			return unsupported;
		});

		expect(await f.actions.renameAgent('w4:p3', 'notes-2')).toEqual({
			method: 'pane.rename',
			name: 'notes-2',
		});
		expect(f.calls.map((call) => call.method)).toEqual(['agent.rename', 'pane.rename']);
		expect(f.generations).toEqual([0, 0]);
	});

	it('does not fall back on a genuine refusal', async () => {
		const f = fake({
			responses: {
				'agent.rename': new HerdrError('agent_name_taken', 'name in use'),
				'pane.rename': {},
			},
		});
		expect(await f.actions.renameAgent('w4:p3', 'notes')).toBeNull();
		expect(f.calls.map((call) => call.method)).toEqual(['agent.rename']);
		expect(f.notices).toEqual([
			'Gjetr: could not rename the agent. name in use (agent_name_taken)',
		]);
	});

	it('reports when the fallback fails too', async () => {
		const f = fake({
			responses: {
				'agent.rename': unsupported,
				'pane.rename': new HerdrError('pane_not_found', 'gone'),
			},
		});
		expect(await f.actions.renameAgent('w4:p3', 'notes')).toBeNull();
		expect(f.notices).toEqual(['Gjetr: could not rename the pane. gone (pane_not_found)']);
	});

	it('refuses an empty name without touching the wire', async () => {
		const f = fake({ responses: { 'agent.rename': {} } });
		expect(await f.actions.renameAgent('w4:p3', '   ')).toBeNull();
		expect(f.calls).toEqual([]);
		expect(f.notices).toEqual(['Gjetr: the name cannot be empty.']);
	});
});

describe('startAgentHere with a kind and arguments (graduation, ADR-0007)', () => {
	it('passes the kind and the arguments to agent.start', async () => {
		const f = fake({
			defaultAgent: { kind: 'codex' },
			responses: {
				'tab.create': { tab: { tab_id: 'w4:t9' }, root_pane: pane({ pane_id: 'w4:p9' }) },
				'pane.list': { panes: [pane({ pane_id: 'w4:p9', tab_id: 'w4:t9' })] },
				'agent.start': {},
			},
		});
		await f.actions.startAgentHere(`${VAULT}/notes`, {
			kind: 'claude',
			args: ['--resume', '3b3ad50c-0000-4000-8000-000000000001'],
		});
		expect(f.calls.find((c) => c.method === 'agent.start')?.params).toEqual({
			name: 'notes',
			kind: 'claude',
			pane_id: 'w4:p9',
			args: ['--resume', '3b3ad50c-0000-4000-8000-000000000001'],
		});
	});
});
