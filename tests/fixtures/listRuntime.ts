/**
 * A `ListRuntime` over fake kinds: every kind connects through one fake
 * driver that publishes a fake client and scope at once, so a test runs the
 * real coordinator, resolver and remote vault search and reads what the list
 * runtime did through the hooks it was given. Each hook and each kind call
 * the tests order by lands in `log`.
 */

import type { DiscoveryResult } from '../../src/herdr/binary';
import type { PaneState } from '../../src/herdr/scope';
import type { ConnectionDriver, ConnectionScope, Endpoint } from '../../src/connection';
import type { PluginEnv } from '../../src/pluginEnv';
import { HERDR_CAPABILITIES, type RuntimeActions, type RuntimeKindAdapter } from '../../src/runtime/kind';
import { ListRuntime, type ListRuntimeHooks } from '../../src/runtime/listRuntime';
import type { RemoteVaultsDeps } from '../../src/runtime/remoteVaults';
import { defaultLocalRuntime, type RuntimeConfig, type RuntimeKind } from '../../src/runtimes';
import { DEFAULT_SETTINGS, type HerdrSettings } from '../../src/settings';

export const FAKE_DISCOVERY: DiscoveryResult = {
	binary: { path: '/fake/herdr', source: 'setting' },
	status: null,
	identity: null,
	socketPath: '/fake/api.sock',
	error: null,
};

/** A scope as the tests need it: its rows and workspace set by hand. */
export interface FakeScope extends ConnectionScope {
	endpoint: Endpoint;
	panes: PaneState[];
	workspaceId: string | null;
	/** What `get` answers instead of the rows, when set. */
	lookup: ((paneId: string) => PaneState | undefined) | null;
	forgotten: string[];
}

/** A client that answers through `answer` and lets a test fire its `connected` edge. */
export interface FakeClient {
	endpoint: Endpoint;
	requests: string[];
	connected(): void;
	disposed: boolean;
}

export interface ListRuntimeRigOptions {
	runtimes?: RuntimeConfig[];
	active?: string;
	/** What every client answers a request with; `{}` when absent. */
	answer?(method: string, params: unknown): unknown;
	/** The workspace a new scope starts resolved on; `w1` when absent, null for none. */
	workspaceId?: string | null;
	/** The runner the vault search asks a host through. */
	run?: RemoteVaultsDeps['run'];
	/** The vault's path on this machine. */
	vaultPath?: string;
	/** Settings beside the runtimes. */
	settings?: Partial<HerdrSettings>;
	/** Hooks to replace, beside the recording ones. */
	hooks?: Partial<ListRuntimeHooks>;
	/** The log to record into, shared with what a test records itself. */
	log?: string[];
}

export interface ListRuntimeRig {
	runtime: ListRuntime;
	settings: HerdrSettings;
	/** Hook and kind calls in the order they ran. */
	log: string[];
	notices: string[];
	scopes: FakeScope[];
	clients: FakeClient[];
	/** The device's own choices of active runtime, in order. */
	deviceChoices: string[];
	/** The kinds as the runtime holds them, for a test to add to. */
	kinds: Record<RuntimeKind, RuntimeKindAdapter>;
}

function fakeScope(endpoint: Endpoint, workspaceId: string | null): FakeScope {
	const scope: FakeScope = {
		endpoint,
		panes: [],
		workspaceId,
		lookup: null,
		forgotten: [],
		workspaceLabel: null,
		missingBinding: null,
		method: null as unknown as FakeScope['method'],
		get size() {
			return scope.panes.length;
		},
		list: () => scope.panes,
		get: (paneId) => (scope.lookup ? scope.lookup(paneId) : scope.panes.find((pane) => pane.paneId === paneId)),
		on: () => () => undefined,
		forget: (paneId) => {
			scope.forgotten.push(paneId);
		},
		refresh: () => Promise.resolve(),
		agentNames: () => new Set<string>(),
	};
	return scope;
}

export function listRuntimeRig(options: ListRuntimeRigOptions = {}): ListRuntimeRig {
	const runtimes = options.runtimes ?? [defaultLocalRuntime()];
	const settings: HerdrSettings = {
		...structuredClone(DEFAULT_SETTINGS),
		...options.settings,
		runtimes,
		activeRuntime: options.active ?? runtimes[0]!.id,
	};
	const log: string[] = options.log ?? [];
	const notices: string[] = [];
	const scopes: FakeScope[] = [];
	const clients: FakeClient[] = [];
	const deviceChoices: string[] = [];
	const driver: ConnectionDriver = {
		discover: () => Promise.resolve(FAKE_DISCOVERY),
		discoveryIssue: () => null,
		createTunnel: () => null,
		createClient: (_socketPath, endpoint) => {
			const handlers = new Map<string, (() => void)[]>();
			const client: FakeClient & { [key: string]: unknown } = {
				endpoint,
				requests: [],
				disposed: false,
				connected: () => {
					for (const handler of handlers.get('connected') ?? []) handler();
				},
				ping: () => Promise.resolve(),
				request: (method: string, params?: unknown) => {
					client.requests.push(method);
					return Promise.resolve(options.answer ? options.answer(method, params) : {});
				},
				on: (type: string, handler: () => void) => {
					handlers.set(type, [...(handlers.get(type) ?? []), handler]);
				},
				setSocketPath: () => undefined,
				dispose: () => {
					client.disposed = true;
				},
			};
			clients.push(client);
			return client as never;
		},
		createScope: (endpoint) => {
			const scope = fakeScope(endpoint, options.workspaceId === undefined ? 'w1' : options.workspaceId);
			scopes.push(scope);
			return scope;
		},
		prime: () => Promise.resolve(),
		start: () => undefined,
	};
	const kind = (name: RuntimeKind): RuntimeKindAdapter =>
		({
			kind: name,
			unavailable: null,
			terminalUnavailable: null,
			capabilities: HERDR_CAPABILITIES,
			nativeUnavailable: null,
			native: null,
			connection: driver,
			createTabLabels: (connection: { endpoint: Endpoint }) => {
				log.push(`labels of ${connection.endpoint.id}`);
				return {
					labels: () => new Map<string, string>(),
					dispose: () => log.push(`labels of ${connection.endpoint.id} disposed`),
				};
			},
			statusLines: (_connection: unknown, context: { runtime: RuntimeConfig; error: string | null }) => [
				{ text: `${name} status of ${context.runtime.name}` },
			],
			createActions: () => ({ kind: name }) as unknown as RuntimeActions,
			registryChanged: () => log.push(`${name} registry changed`),
			dispose: () => {
				log.push(`${name} disposed`);
				return Promise.resolve();
			},
		}) as unknown as RuntimeKindAdapter;
	const kinds: Record<RuntimeKind, RuntimeKindAdapter> = {
		herdr: kind('herdr'),
		'herdr-core': kind('herdr-core'),
		claude: kind('claude'),
	};
	const env: PluginEnv = {
		settings: () => settings,
		saveSettings: () => {
			log.push('save');
			return Promise.resolve();
		},
		vaultPath: () => options.vaultPath ?? '/home/lasse/hvelv',
		vaultName: () => 'hvelv',
		extraPath: () => '',
		spawnEnv: () => ({}),
		notice: (message) => notices.push(message),
		confirm: () => Promise.resolve(true),
	};
	const hooks: ListRuntimeHooks = {
		wireScope: (_scope, endpoint) => log.push(`wire ${endpoint.id}`),
		refreshList: () => log.push('list'),
		drawStatusBar: () => log.push('status bar'),
		connectionChanged: () => log.push('connection changed'),
		primed: (connection) => log.push(`primed ${connection.endpoint.id}`),
		runtimesRetained: (ids) => log.push(`retain ${ids.join(',')}`),
		saveDeviceChoice: (id) => {
			deviceChoices.push(id);
			log.push('device choice');
		},
		updateSettingsTab: () => log.push('settings tab'),
		settingsTabShown: () => false,
		openTerminal: () => Promise.resolve(),
		detachTerminalLeaves: () => undefined,
		retargetTerminalLeaves: () => undefined,
		defaultAgent: () => Promise.resolve({ kind: 'claude' }),
		vaultId: () => Promise.resolve('gv-0123456789abcdef'),
		configDir: () => '.config',
		...options.hooks,
	};
	const runtime = new ListRuntime(env, hooks, { kinds, ...(options.run ? { run: options.run } : {}) });
	return { runtime, settings, log, notices, scopes, clients, deviceChoices, kinds };
}
