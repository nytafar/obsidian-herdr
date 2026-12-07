/**
 * The runtime the agent list points at (ADR-0004): its connection, the kinds
 * that build it, what is behind each endpoint id, the actions over it, and
 * everything that follows from which runtime is active. Desktop only.
 *
 * It owns the connection coordinator (issue #57), the kinds (`kinds.ts`), the
 * endpoint resolver (#182), the actions per kind and their one action host,
 * the listeners that hear a scope replaced or the connection changed, the
 * reconnect debounce, the wake throttle and the remote vault search (#124),
 * which feeds the connection's endpoint. What hangs off a scope's events,
 * the lists, the status bar and the terminal tabs stay the plugin's, reached
 * through {@link ListRuntimeHooks}.
 *
 * Orders that matter, each kept here once:
 * - a replaced connection syncs the endpoint caches before the scope
 *   listeners hear it, and the status bar redraws after both;
 * - a primed one starts the agent catalogs' probe, then the status bar, then
 *   the lists;
 * - a switch saves, redraws what names the runtimes, then reconnects.
 */

import {
	ConnectionCoordinator,
	endpointOf,
	isRemoteEndpoint,
	type Connection,
	type ConnectionClient,
	type ConnectionScope,
	type Endpoint,
} from '../connection';
import type { ActionHost } from '../actions';
import type { PluginEnv } from '../pluginEnv';
import {
	activeRuntimeOf,
	runtimeById,
	runtimeDisplayName,
	runtimeVaultRoot,
	withLiveName,
	type RuntimeConfig,
	type RuntimeKind,
} from '../runtimes';
import type { ConnectionState, ConnectionStatus, ConnectionStatusSource, StatusLine } from '../settings';
import { paneRegistryPath } from '../herdr/binary';
import { defaultDeps as sshDefaultDeps } from '../herdr/ssh';
import { nodeOs } from '../nodeOnDemand';
import { vaultStateLine, type RemoteVaultState } from '../remoteVault';
import type { StatusBarFacts } from '../views/statusBar';
import type { RuntimeActions, RuntimeCapabilities, RuntimeKindAdapter } from './kind';
import { EndpointResolver } from './endpoints';
import { createKinds } from './kinds';
import { RemoteVaults, type RemoteVaultsDeps } from './remoteVaults';
import { WakeThrottle } from './wake';

/** Delay after a connection setting changes before reconnecting (typing). */
export const RECONNECT_DEBOUNCE_MS = 800;

/** How long {@link ListRuntime.scopeReady} waits by default. */
export const SCOPE_READY_TIMEOUT_MS = 15000;

/** What stays the plugin's: the work a connection's changes start there. */
export interface ListRuntimeHooks {
	/**
	 * Hangs the plugin's own work off a new scope's events, never off the raw
	 * stream: the notifier, the row cache, the vault nudger, the status bar.
	 */
	wireScope(scope: ConnectionScope, endpoint: Endpoint): void;
	/** Every open agent list repaints. */
	refreshList(): void;
	/** The status bar redraws from {@link ListRuntime.statusBarFacts}. */
	drawStatusBar(): void;
	/** The connection may have changed, told before the status listeners: Claude voice (#199). */
	connectionChanged(): void;
	/** The published connection's scope was (re)primed: the agent catalogs' probe (#125). */
	primed(connection: Connection): void;
	/** The registry changed: the row cache keeps the runtimes still in it. */
	runtimesRetained(ids: readonly string[]): void;
	/** This device's choice of active runtime, outside `data.json` (ADR-0012). */
	saveDeviceChoice(id: string): void;
	/** The settings tab redraws its runtime list (the Active mark). */
	updateSettingsTab(): void;
	/** Whether the settings tab is open now; it shows a vault search's answer itself. */
	settingsTabShown(): boolean;
	/** The action host's: the terminal tab of a pane, opened or revealed. */
	openTerminal: ActionHost['openTerminal'];
	/** The action host's: every terminal tab of a pane on an endpoint, detached. */
	detachTerminalLeaves: ActionHost['detachTerminalLeaves'];
	/** A controlled agent's tabs follow its session to a new address (ADR-0021). */
	retargetTerminalLeaves: NonNullable<ActionHost['retargetTerminalLeaves']>;
	/** The action host's: the default agent from the catalog (#125). */
	defaultAgent: NonNullable<ActionHost['defaultAgent']>;
	/** This vault's id (#124), settled with its marker file. */
	vaultId(): Promise<string>;
	/** This vault's config folder name (`Vault#configDir`). */
	configDir(): string;
}

/** What a test replaces; the plugin passes nothing. */
export interface ListRuntimeOptions {
	/** The kinds; `createKinds` over the environment when absent. */
	kinds?: Record<RuntimeKind, RuntimeKindAdapter>;
	/** The runner the remote vault search asks a host through; `ssh.ts`'s when absent. */
	run?: RemoteVaultsDeps['run'];
}

/** The plugin's own teardown, run between the steps of {@link ListRuntime.dispose}. */
export interface ListRuntimeTeardown {
	/** After every attempt is invalidated, before the kinds stop. */
	disconnected(): void;
	/** After the kinds and the endpoint resolver stopped, before the listeners go. */
	kindsStopped(): void;
}

export class ListRuntime {
	/** One adapter per runtime kind (ADR-0004, `kinds.ts`). */
	readonly kinds: Record<RuntimeKind, RuntimeKindAdapter>;
	/**
	 * What is behind an endpoint id (issue #182): its endpoint, kind,
	 * connection, native adapter, client and pins, by one set of rules.
	 */
	readonly endpoints: EndpointResolver;
	/** Where this vault is on each SSH runtime's host (issue #124), searched once per runtime. */
	readonly remoteVaults: RemoteVaults;
	/**
	 * Owns every connection attempt: discovery, tunnel, client, scope and
	 * priming (issue #57). `client`, `scope` and `current` read from the
	 * published connection; a retired or superseded attempt never shows here.
	 */
	private readonly connection: ConnectionCoordinator;
	/** Actions per kind, built on first use over the one action host. */
	private readonly kindActions = new Map<RuntimeKind, RuntimeActions>();
	/**
	 * Views that outlive a connection (a restored sidebar opens before `connect`
	 * runs; a plugin reload rebuilds them before it) subscribe here and rebind to
	 * whatever `scope` is now. Called after every replacement of the connection.
	 */
	private readonly scopeListeners = new Set<() => void>();
	/** The settings tab's status lines, told whenever the connection may have changed. */
	private readonly connectionListeners = new Set<() => void>();
	/** Pending reconnect after a connection setting changed, 0 when none. */
	private reconnectTimer = 0;
	/** Set by {@link dispose}: a vault search answering later changes nothing. */
	private disposed = false;
	/** Asks each kind to check its line, at most every 10 s (`wake.ts`). */
	private readonly wakeThrottle = new WakeThrottle(() => {
		const current = this.connection.current;
		for (const kind of Object.values(this.kinds)) kind.wake?.(current);
	});

	constructor(
		private readonly env: PluginEnv,
		private readonly hooks: ListRuntimeHooks,
		options: ListRuntimeOptions = {},
	) {
		this.connection = new ConnectionCoordinator({
			// As configured: `prepare` tells an empty path, which it fills, from a typed one.
			endpoint: () => endpointOf(activeRuntimeOf(this.env.settings())),
			// An SSH runtime with no remote vault path finds the vault on its host (#124).
			prepare: (endpoint) => this.remoteVaults.prepare(endpoint),
			driver: (endpoint) => {
				const kind = this.endpoints.kindOf(endpoint.runtime.kind);
				const driver = kind.connection;
				if (kind.unavailable !== null || !driver) {
					return { unavailable: kind.unavailable ?? `${endpoint.runtime.kind} cannot connect` };
				}
				// The kind builds the scope; what hangs off its events is the plugin's.
				return {
					...driver,
					createScope: (attempt, client) => {
						const scope = driver.createScope(attempt, client);
						this.hooks.wireScope(scope, attempt);
						return scope;
					},
				};
			},
			notice: (message) => this.env.notice(message),
			// The agent list's "Get started" card follows a failed attempt.
			errorChanged: () => {
				this.hooks.refreshList();
				this.connectionChanged();
			},
			onReplaced: () => {
				// The caches belong to the connection that just went (#43, #81).
				this.endpoints.sync();
				for (const listener of [...this.scopeListeners]) listener();
				this.statusChanged();
			},
			onPrimed: () => {
				// The agent catalog's probe, once per connection and only once it
				// is live (#125); again after a reconnect if the last one failed.
				const current = this.connection.current;
				if (current) this.hooks.primed(current);
				this.statusChanged();
				// A list still saying "Connecting" learns it is over, rows or not.
				this.hooks.refreshList();
			},
		});
		this.kinds =
			options.kinds ??
			createKinds(env, {
				current: () => this.connection.current?.scope ?? null,
				// "Codex (managed)" came on offer or went (spec 0.12.0, §11.1).
				changed: () => {
					this.connectionChanged();
					this.hooks.refreshList();
				},
			});
		this.endpoints = new EndpointResolver({
			kinds: this.kinds,
			current: () => this.connection.current,
			settings: () => this.env.settings(),
			save: () => this.env.saveSettings(),
			listActions: () => ({ endpointId: this.endpoint.id, actions: this.actions }),
			changed: () => this.hooks.refreshList(),
		});
		this.remoteVaults = new RemoteVaults({
			run: options.run ?? ((file, args, runOptions) => sshDefaultDeps().run(file, args, runOptions)),
			vaultId: () => this.hooks.vaultId(),
			vaultName: () => this.env.vaultName(),
			configDir: () => this.hooks.configDir(),
			changed: (runtimeId, state) => this.remoteVaultChanged(runtimeId, state),
		});
	}

	/** The published connection, or null while none is. */
	get current(): Connection | null {
		return this.connection.current;
	}

	/** Null until the runtime's binary and socket have been discovered. */
	get client(): ConnectionClient | null {
		return this.connection.current?.client ?? null;
	}

	get scope(): ConnectionScope | null {
		return this.connection.current?.scope ?? null;
	}

	/** The latest connection error, or null while there is none. */
	get error(): string | null {
		return this.connection.error;
	}

	/** Whether the list's runtime is connected, connecting or not ({@link ConnectionState}). */
	get state(): ConnectionState {
		return this.connection.state;
	}

	/**
	 * The endpoint the list is connected to, or the one the settings would
	 * connect to while no connection is published (issue #54), with the vault
	 * path a search found filled in (#124).
	 */
	get endpoint(): Endpoint {
		return this.connection.current?.endpoint ?? endpointOf(this.remoteVaults.apply(activeRuntimeOf(this.env.settings())));
	}

	/**
	 * What the runtime the list points at can do (ADR-0004): the published
	 * connection's, else the active runtime's. The UI leaves out what is false.
	 */
	capabilities(): Readonly<RuntimeCapabilities> {
		return this.endpoints.kindOf(this.endpoint.runtime.kind).capabilities;
	}

	/**
	 * Folder and row actions (PRD M19, M20) of the runtime the list points at;
	 * safe to call before a connection exists.
	 */
	get actions(): RuntimeActions {
		const kind = this.endpoint.runtime.kind;
		let actions = this.kindActions.get(kind);
		if (!actions) {
			actions = this.endpoints.kindOf(kind).createActions(this.actionHost());
			this.kindActions.set(kind, actions);
		}
		return actions;
	}

	/**
	 * Vault path as seen by the machine the runtime runs on: the remote vault
	 * path on an `ssh` runtime, the local one otherwise (PRD S5, M19). Read from
	 * the connection's own runtime snapshot, so it always matches the rows.
	 */
	vaultRoot(): string {
		return runtimeVaultRoot(this.endpoint.runtime, this.env.vaultPath());
	}

	/**
	 * Home directory as seen by the machine the runtime runs on (issue #22): the
	 * remote user's home on an `ssh` runtime, this user's home otherwise. Empty
	 * when a remote tunnel never had to expand a `~`, in which case rows outside
	 * the vault keep their absolute paths.
	 */
	homePath(): string {
		if (isRemoteEndpoint(this.endpoint)) return this.connection.current?.tunnel?.remoteHome ?? '';
		return nodeOs().homedir();
	}

	/**
	 * Makes a runtime the active one and reconnects at once (ADR-0004): the
	 * toolbar switcher, the palette command and the settings list all land
	 * here. Terminals already open stay pinned to the runtime they started on.
	 * Choosing the active one reconnects it, which is what a user picking it
	 * again after an outage wants.
	 */
	async switchRuntime(id: string): Promise<void> {
		const settings = this.env.settings();
		if (!runtimeById(settings, id)) return;
		settings.activeRuntime = id;
		// The choice is this device's; `data.json` keeps it only as the starting
		// point for a device that has not chosen yet (ADR-0012).
		this.hooks.saveDeviceChoice(id);
		await this.env.saveSettings();
		this.refreshRuntimes();
		// The tab's runtime list is read when its definitions are (the Active mark).
		this.hooks.updateSettingsTab();
		await this.reconnect();
	}

	/**
	 * A setting the kinds read per call changed outside the settings tab
	 * (the hidden `codexManagedRemotePreview`, spec 0.12.0, §8.1): each kind
	 * decides again, and the list and the settings draw what it decided.
	 */
	settingsChanged(): void {
		for (const kind of Object.values(this.kinds)) kind.settingsChanged?.();
		this.connectionChanged();
		this.hooks.refreshList();
	}

	/** The registry changed (a name, the list, the active one): redraw what names it. */
	refreshRuntimes(): void {
		const runtimes = this.env.settings().runtimes;
		// A removed runtime's own processes stop with it.
		for (const kind of Object.values(this.kinds)) kind.registryChanged?.(runtimes);
		const ids = runtimes.map((runtime) => runtime.id);
		this.hooks.runtimesRetained(ids);
		this.remoteVaults.retain(ids);
		this.hooks.refreshList();
		this.statusChanged();
	}

	/** Waits until `runtimeId` is published with a resolved scope; false after the timeout. */
	async scopeReady(runtimeId: string, timeoutMs = SCOPE_READY_TIMEOUT_MS): Promise<boolean> {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			if (this.endpoints.connection(runtimeId)?.scope.workspaceId) return true;
			if (Date.now() >= deadline) return false;
			await new Promise<void>((resolve) => window.setTimeout(resolve, 100));
		}
	}

	/**
	 * Tears the current connection down, tunnel included, if there is one, and
	 * connects from the settings as they are now: the first connect at layout
	 * ready, and every one after. Never throws; failures land in the settings
	 * status. Overlapping calls are serialised by the coordinator: only the
	 * newest attempt publishes. Before this existed, switching the
	 * remote profile off left the old tunnel and client alive until Obsidian
	 * restarted, so the list kept showing the remote workspace while new
	 * terminals already spawned locally.
	 */
	async reconnect(): Promise<void> {
		await this.connection.connect();
	}

	/**
	 * A connection setting changed (socket, binary, PATH, workspace, or any
	 * remote field). Typing in a text field fires per keystroke, so the
	 * reconnect is coalesced; the toggle benefits from the same delay.
	 */
	scheduleReconnect(): void {
		if (this.reconnectTimer) window.clearTimeout(this.reconnectTimer);
		this.reconnectTimer = window.setTimeout(() => {
			this.reconnectTimer = 0;
			void this.reconnect();
		}, RECONNECT_DEBOUNCE_MS);
	}

	/**
	 * An edge worth checking the line on: focus, visible again, or (`force`)
	 * the network back. Throttled; each kind decides what it means (`wake.ts`).
	 */
	wake(force = false): void {
		this.wakeThrottle.poke(force);
	}

	/** Runs `listener` whenever the published connection is replaced. Returns the unsubscribe. */
	onScopeReplaced(listener: () => void): () => void {
		this.scopeListeners.add(listener);
		return () => this.scopeListeners.delete(listener);
	}

	/**
	 * The settings' "Search again" (#124): asks the host anew, and reconnects
	 * the active runtime when the path it should use moved with the answer.
	 */
	async searchRemoteVault(runtimeId: string): Promise<void> {
		const runtime = runtimeById(this.env.settings(), runtimeId);
		if (!runtime || runtime.target !== 'ssh') return;
		await this.remoteVaults.check(runtime, true);
		// Read again: the answer took a while, and the active runtime may have moved.
		const settings = this.env.settings();
		if (this.disposed || activeRuntimeOf(settings).id !== runtimeId) return;
		const wanted = this.remoteVaults.apply(activeRuntimeOf(settings)).remoteVaultPath.trim();
		if (this.connection.current && this.connection.current.endpoint.runtime.remoteVaultPath !== wanted) {
			await this.reconnect();
		}
	}

	/**
	 * The counts or the runtime moved: the connection's state may have moved
	 * with them, so its listeners hear it, then the status bar redraws.
	 */
	statusChanged(): void {
		this.connectionChanged();
		this.hooks.drawStatusBar();
	}

	/** The connection may have changed: Claude voice, then the settings' status lines. */
	connectionChanged(): void {
		this.hooks.connectionChanged();
		for (const listener of [...this.connectionListeners]) listener();
	}

	/** The list's runtime by its live name: a rename shows without a reconnect. */
	liveRuntime(): RuntimeConfig {
		return withLiveName(this.env.settings(), this.endpoint.runtime);
	}

	/** What the status bar shows (PRD S11, ADR-0004). */
	statusBarFacts(): StatusBarFacts {
		const settings = this.env.settings();
		return {
			enabled: settings.notifications.statusBar,
			runtimeName: runtimeDisplayName(this.liveRuntime()),
			runtimeCount: settings.runtimes.length,
			panes: this.scope?.list() ?? [],
		};
	}

	/** What the settings tab reads the connection's state from, and hears it change by. */
	statusSource(): ConnectionStatusSource {
		return {
			status: () => this.status(),
			onChange: (listener) => {
				this.connectionListeners.add(listener);
				return () => {
					this.connectionListeners.delete(listener);
				};
			},
		};
	}

	/** State the settings tab's root line and Status group describe (each kind words its own). */
	status(): ConnectionStatus {
		const current = this.connection.current;
		const discovery = this.connection.discovery;
		const runtime = this.liveRuntime();
		const kind = this.endpoints.kindOf(runtime.kind);
		const error = this.connection.error;
		return {
			runtime,
			unavailable: kind.unavailable,
			details: [...kind.statusLines(current, { runtime, discovery, error }), ...this.remoteVaultLines(runtime)],
			mismatch: kind.mismatched?.(current) ?? false,
			error,
			state: this.state,
		};
	}

	/**
	 * Everything `HerdrActions` needs (PRD M19, M20), over the runtime the list
	 * points at as it is at each call.
	 */
	actionHost(): ActionHost {
		return {
			// Read lazily: `loadSettings` replaces the object and the settings tab
			// mutates it while the plugin runs.
			settings: () => this.env.settings(),
			runtime: () => this.endpoint.runtime,
			localVaultPath: () => this.env.vaultPath(),
			platform: () => process.platform,
			windowsRegistryPath: paneRegistryPath,
			workspaceId: () => this.scope?.workspaceId ?? null,
			missingWorkspace: () => this.scope?.missingBinding ?? null,
			request: <T,>(method: string, params: unknown): Promise<T> => {
				const client = this.client;
				if (!client) return Promise.reject(new Error('not connected to herdr'));
				return client.request<T>(method, params);
			},
			// The client itself, so a two-request action keeps the connection it
			// started on even if a reconnect replaces ours in between (PR #89).
			connection: () => {
				const client = this.client;
				if (!client) return null;
				return <T,>(method: string, params: unknown) => client.request<T>(method, params);
			},
			// Real agent names from `agent.list`, session-wide: herdr rejects a
			// duplicate name anywhere, not just in this workspace (PRD M20).
			takenAgentNames: () => this.scope?.agentNames() ?? new Set<string>(),
			// Agent panes in scope, so "Start agent here" can split the folder's
			// existing tab instead of opening another one (issue #29).
			agentPanes: () => this.scope?.list() ?? [],
			vaultName: () => this.env.vaultName(),
			notice: (message) => this.env.notice(message),
			openTerminal: (paneId, cwd, view) => this.hooks.openTerminal(paneId, cwd, view),
			detachTerminalLeaves: (paneId, endpointId) => this.hooks.detachTerminalLeaves(paneId, endpointId),
			retargetTerminalLeaves: (from, to, endpointId, view) => this.hooks.retargetTerminalLeaves(from, to, endpointId, view),
			// The scope of the endpoint the action was aimed at, not `this.scope`:
			// the toolbar can switch herdrs while the close is in flight, and a
			// same-id pane on the other one must keep its row (issue #54, PR #89).
			forgetPane: (paneId: string, endpointId: string) => {
				this.endpoints.session(endpointId)?.scope.forget(paneId);
			},
			sleep: (ms: number) =>
				new Promise<void>((resolve) => {
					window.setTimeout(resolve, ms);
				}),
			now: () => Date.now(),
			defaultAgent: () => this.hooks.defaultAgent(),
		};
	}

	/**
	 * The plugin unloads. Every attempt is invalidated before any teardown is
	 * awaited: a connect still waiting on discovery or a ping finds itself
	 * stale afterwards. The tunnel's async stop (SIGTERM, SIGKILL, socket
	 * file) runs on from here on its own; this is synchronous. The plugin's
	 * own teardown runs at the two points `teardown` names.
	 */
	dispose(teardown: ListRuntimeTeardown): void {
		this.disposed = true;
		this.connection.dispose();
		teardown.disconnected();
		// A kind whose agents and shells are children of this plugin (ADR-0007)
		// stops each in its own order, which runs on from here.
		for (const kind of Object.values(this.kinds)) void kind.dispose?.();
		this.endpoints.dispose();
		teardown.kindsStopped();
		this.scopeListeners.clear();
		if (this.reconnectTimer) window.clearTimeout(this.reconnectTimer);
		this.reconnectTimer = 0;
	}

	/**
	 * A runtime's vault search moved: the settings redraw, and a vault the
	 * active runtime cannot use is said once, not left to an empty list.
	 */
	private remoteVaultChanged(runtimeId: string, state: RemoteVaultState): void {
		this.connectionChanged();
		const settings = this.env.settings();
		if (this.disposed || runtimeId !== activeRuntimeOf(settings).id) return;
		if (state.kind !== 'wrong' && state.kind !== 'not-found' && state.kind !== 'ambiguous') return;
		// The settings show it already, and a path being typed is checked at each pause.
		if (this.hooks.settingsTabShown()) return;
		const runtime = runtimeById(settings, runtimeId);
		if (!runtime) return;
		this.env.notice(`Gjetr: ${runtimeDisplayName(runtime)}: ${vaultStateLine(state, runtime.host).text}`);
	}

	/**
	 * The vault line of an SSH runtime's status (#124), from the settings'
	 * own runtime: the connection's snapshot already carries a path found.
	 */
	private remoteVaultLines(runtime: RuntimeConfig): StatusLine[] {
		if (runtime.target !== 'ssh') return [];
		const configured = runtimeById(this.env.settings(), runtime.id) ?? runtime;
		const state = this.remoteVaults.state(configured);
		return state ? [vaultStateLine(state, configured.host)] : [];
	}
}
