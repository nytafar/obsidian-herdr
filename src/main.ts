import {
	addIcon,
	FileSystemAdapter,
	Notice,
	Plugin,
} from 'obsidian';
import {
	type ConnectionState,
	type ConnectionStatus,
	type ConnectionStatusSource,
	type HerdrSettings,
} from './settings';
import { HerdrSettingTab } from './settingsTab/tab';
import { installVoice } from './voice/install';
import { voiceOf } from './voice/service';
import { applyExternalChange } from './settingsTab/effects';
import {
	ConnectionCoordinator,
	endpointOf,
	isRemoteEndpoint,
	type ConnectionClient,
	type ConnectionScope,
	type Endpoint,
} from './connection';
import { resolveFolderPath, type ActionHost } from './actions';
import { addFolderCommands, registerFolderMenus, type FolderActionsHost } from './folderActions';
import {
	activeRuntimeOf,
	runtimeById,
	runtimeDisplayName,
	runtimeVaultPath,
	withLiveName,
	type RuntimeConfig,
	type RuntimeKind,
} from './runtimes';
import {
	type RuntimeActions,
	type RuntimeCapabilities,
	type RuntimeKindAdapter,
} from './runtime/kind';
import { EndpointResolver } from './runtime/endpoints';
import { createKinds } from './runtime/kinds';
import type { PluginEnv } from './pluginEnv';
import { WakeThrottle } from './runtime/wake';
import { LocalDictation } from './runtime/localDictation';
import { saveDeviceActiveRuntime } from './deviceState';
import { Graduation } from './graduation';
import { SettingsStore } from './settingsStore';
import { ConfirmModal, RuntimeSuggestModal } from './views/modals';
import { TransitionNotifier, sendOsNotification } from './notify';
import { AGENT_LIST_VIEW_TYPE, AgentListView } from './views/agentListView';
import { TOC_VIEW_TYPE, TocView, revealTocView } from './native/tocView';
import { registerOutlineSwap } from './native/tocOutline';
import { HOVER_LINK_SOURCE } from './native/noteLinks';
import { renderStatusBar } from './views/statusBar';
import { registerKindIcons } from './views/kindIcons';
import {
	PaneViewEvents,
	TERMINAL_VIEW_TYPE,
	TerminalView,
	switchRenderModeCommand,
	nativeViewCommand,
} from './views/terminalView';
import { spawnEnv, type TerminalSetting } from './views/paneTerminal';
import { TerminalTabs } from './views/terminalTabs';
import { SessionModelRegistry } from './native/sessionModel';
import { PromptQueues } from './native/promptQueue';
import { ExplorerFolderButtons } from './explorerButtons';
import { SESSION_HOOK_COMMAND_NAME } from './hc/sessionWatcher';
import { SessionHookModal, sessionHookStatusLine, type SessionHookTarget } from './sessionHook/modal';
import { openPowerShellWindow } from './getStarted/console';
import { paneRegistryPath, resolveHerdrBinary } from './herdr/binary';
import { retireLegacyPlugin, type LegacyPluginManager } from './legacyData';
import type { PaneView } from './native/renderMode';
import {
	GET_STARTED_COMMAND_NAME,
	GetStartedFlow,
	showGetStarted,
	type GetStartedHost,
	localHcRuntimeOf,
} from './getStarted/flow';
import { GetStartedModal } from './getStarted/card';
import { openRelaySetup } from './relaySetup/open';
import { RELAY_SETUP_COMMAND_NAME } from './relaySetup/flow';
import { AgentCatalogs } from './agents/catalogs';
import { ScreenAnswerers } from './native/screenAnswerers';
import { defaultMachineProbesHost, MachineProbes } from './agents/machines';
import { nodeOs } from './nodeOnDemand';
import { VaultNudger } from './vaultNudge';
import { obsidianNudgeHost } from './vaultNudgeHost';
import { AgentRowCache, runtimeConnectionKey } from './views/rowCache';
import { RemoteVaults, VaultIdentity } from './runtime/remoteVaults';
import { VAULT_MARKER_FILE, vaultStateLine, type RemoteVaultState } from './remoteVault';
import { defaultDeps as sshDefaultDeps } from './herdr/ssh';

/** Shows `message` as an Obsidian notice. */
function notice(message: string): void {
	new Notice(message);
}

/** Delay after a connection setting changes before reconnecting (typing). */
const RECONNECT_DEBOUNCE_MS = 800;
/**
 * How often the scoped panes are re-read from herdr.
 *
 * herdr has no event for an agent status change that a whole workspace can
 * subscribe to (`docs/architecture.md`, measured against 0.8.2), so the status
 * behind the list, the notifications and the native view's "Working…" is only
 * as fresh as the last time the plugin asked. Two seconds is a `pane.list` for
 * one workspace (4.6 KB, about 11 ms on the machine this was measured on), and
 * the scope emits nothing when nothing moved.
 */
const PANE_REFRESH_MS = 2000;

export default class HerdrPlugin extends Plugin {
	settings!: HerdrSettings;
	/** What every module built here may use of the plugin (`pluginEnv.ts`). */
	private readonly env: PluginEnv = {
		settings: () => this.settings,
		saveSettings: () => this.saveSettings(),
		vaultPath: () => this.vaultPath(),
		vaultName: () => this.app.vault.getName(),
		extraPath: () => this.settings.extraPath,
		spawnEnv: () => spawnEnv(process.env, this.settings.extraPath),
		notice,
		confirm: (question) => new ConfirmModal(this.app, question).ask(),
	};
	/**
	 * Owns every connection attempt: discovery, tunnel, client, scope and
	 * priming (issue #57). `client`, `scope` and `tunnel` below read from the
	 * published connection; a retired or superseded attempt never shows here.
	 */
	private readonly connection = new ConnectionCoordinator(
		{
			// As configured: `prepare` tells an empty path, which it fills, from a typed one.
			endpoint: () => endpointOf(activeRuntimeOf(this.settings)),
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
					createScope: (attempt, client) =>
						this.wireScope(driver.createScope(attempt, client), attempt),
				};
			},
			notice: notice,
			// The agent list's "Get started" card follows a failed attempt.
			errorChanged: () => {
				this.refreshAgentList();
				this.connectionChanged();
			},
			onReplaced: () => {
				// The caches belong to the connection that just went (#43, #81).
				this.endpoints.sync();
				for (const listener of [...this.scopeListeners]) listener();
				this.updateStatusBar();
			},
			onPrimed: () => {
				// The agent catalog's probe, once per connection and only once it
				// is live (#125); again after a reconnect if the last one failed.
				const current = this.connection.current;
				if (current) this.agentCatalogs.connected(current);
				this.updateStatusBar();
				// A list still saying "Connecting" learns it is over, rows or not.
				this.refreshAgentList();
			},
		},
	);
	/** One adapter per runtime kind (ADR-0004, `runtime/kinds.ts`). */
	private readonly kinds: Record<RuntimeKind, RuntimeKindAdapter> = createKinds(this.env, {
		current: () => this.connection.current?.scope ?? null,
	});
	/**
	 * What is behind an endpoint id (issue #182): its endpoint, kind,
	 * connection, native adapter, client and pins, by one set of rules.
	 */
	readonly endpoints: EndpointResolver = new EndpointResolver({
		kinds: this.kinds,
		current: () => this.connection.current,
		settings: () => this.settings,
		save: () => this.saveSettings(),
		listActions: () => ({ endpointId: this.endpoint.id, actions: this.actions }),
		changed: () => this.refreshAgentList(),
	});
	/**
	 * "Get started" (ADR-0008): the card the agent list shows while no
	 * runtime connects, and the `Get started` command's modal.
	 */
	readonly getStarted = new GetStartedFlow(this.getStartedHost());
	/**
	 * The agent catalog of the runtime the list points at (issue #125), its
	 * probe cached per connection and run by the runtime's kind.
	 */
	readonly agentCatalogs = new AgentCatalogs({
		connection: () => this.connection.current,
		endpoint: () => this.endpoint,
		settings: () => this.settings,
		probe: (connection, programs) =>
			this.endpoints.kindOf(connection.endpoint.runtime.kind).probeAgents?.(connection, programs) ?? null,
		nativeReachable: (runtime) => this.endpoints.nativeReachable(runtime),
		changed: () => this.refreshAgentList(),
		notice: notice,
	});
	/**
	 * Fresh per-machine agent probes for one opening of the settings tab
	 * (#125), reading the published connection's probe for its own machine.
	 */
	newMachineProbes(): MachineProbes {
		return new MachineProbes(
			defaultMachineProbesHost({
				live: (machine) => this.agentCatalogs.liveProbeOn(machine.key),
				extraPath: () => this.settings.extraPath,
				vaultPath: () => this.vaultPath(),
			}),
		);
	}
	/**
	 * The agent list's last-known rows per runtime, on this device only
	 * (ADR-0015's machine scope), painted while the connection is coming up.
	 */
	readonly rowCache = new AgentRowCache(
		{
			loadLocalStorage: (key): unknown => this.app.loadLocalStorage(key) as unknown,
			saveLocalStorage: (key, value) => this.app.saveLocalStorage(key, value),
		},
		{ set: (callback, ms) => window.setTimeout(callback, ms), clear: (handle) => window.clearTimeout(handle as number) },
	);
	/** The terminal tabs in the workspace: open, find, detach, fan out (`views/terminalTabs.ts`). */
	readonly terminals = new TerminalTabs({
		workspace: () => this.app.workspace,
		settings: () => this.settings,
		listEndpointId: () => this.endpoint.id,
		paneCwd: (paneId) => this.scope?.get(paneId)?.cwd ?? '',
		runtimeVaultPath: () => this.herdrVaultPath(),
	});
	/** Actions per kind, built on first use over the one action host. */
	private readonly kindActions = new Map<RuntimeKind, RuntimeActions>();
	/** Null until the herdr binary and socket have been discovered. */
	get client(): ConnectionClient | null {
		return this.connection.current?.client ?? null;
	}
	get scope(): ConnectionScope | null {
		return this.connection.current?.scope ?? null;
	}
	/**
	 * The endpoint the list is connected to, or the one the settings would
	 * connect to while no connection is published (issue #54).
	 */
	get endpoint(): Endpoint {
		return this.connection.current?.endpoint ?? endpointOf(this.remoteVaults.apply(activeRuntimeOf(this.settings)));
	}

	/**
	 * This vault's id (issue #124), settled between the `.gjetr` file at the
	 * vault root and the settings, and written to whichever lacks it.
	 */
	private readonly vaultIdentity = new VaultIdentity({
		readMarker: async () => {
			const adapter = this.app.vault.adapter;
			return (await adapter.exists(VAULT_MARKER_FILE)) ? adapter.read(VAULT_MARKER_FILE) : null;
		},
		writeMarker: (text) => this.app.vault.adapter.write(VAULT_MARKER_FILE, text),
		settingsId: () => this.settings.vaultId ?? null,
		saveSettingsId: async (id) => {
			this.settings.vaultId = id;
			await this.saveSettings();
		},
	});
	/** Where this vault is on each SSH runtime's host (issue #124), searched once per runtime. */
	readonly remoteVaults = new RemoteVaults({
		run: (file, args, options) => sshDefaultDeps().run(file, args, options),
		vaultId: () => this.vaultIdentity.id(),
		vaultName: () => this.app.vault.getName(),
		configDir: () => this.app.vault.configDir,
		changed: (runtimeId, state) => this.remoteVaultChanged(runtimeId, state),
	});

	/**
	 * The settings' "Search again" (#124): asks the host anew, and reconnects
	 * the active runtime when the path it should use moved with the answer.
	 */
	async searchRemoteVault(runtimeId: string): Promise<void> {
		const runtime = runtimeById(this.settings, runtimeId);
		if (!runtime || runtime.target !== 'ssh') return;
		await this.remoteVaults.check(runtime, true);
		if (this.unloaded || activeRuntimeOf(this.settings).id !== runtimeId) return;
		const wanted = this.remoteVaults.apply(activeRuntimeOf(this.settings)).remoteVaultPath.trim();
		if (this.connection.current && this.connection.current.endpoint.runtime.remoteVaultPath !== wanted) {
			await this.reconnect();
		}
	}

	/**
	 * A runtime's vault search moved: the settings redraw, and a vault the
	 * active runtime cannot use is said once, not left to an empty list.
	 */
	private remoteVaultChanged(runtimeId: string, state: RemoteVaultState): void {
		this.connectionChanged();
		if (this.unloaded || runtimeId !== activeRuntimeOf(this.settings).id) return;
		if (state.kind !== 'wrong' && state.kind !== 'not-found' && state.kind !== 'ambiguous') return;
		// The settings show it already, and a path being typed is checked at each pause.
		if (this.settingTab?.containerEl.isShown()) return;
		const runtime = runtimeById(this.settings, runtimeId);
		if (!runtime) return;
		new Notice(`Gjetr: ${runtimeDisplayName(runtime)}: ${vaultStateLine(state, runtime.host).text}`);
	}

	/**
	 * The Claude session hook's machine (ADR-0006): the published connection's,
	 * or null for a kind without one. Read per use, so a reconnect is never missed.
	 */
	private sessionHookTarget(): SessionHookTarget | null {
		const current = this.connection.current;
		const machine = current && this.endpoints.kindOf(current.endpoint.runtime.kind).sessionHookMachine?.(current);
		if (!current || !machine) return null;
		return {
			runtimeName: runtimeDisplayName(withLiveName(this.settings, current.endpoint.runtime)),
			machine,
		};
	}

	/** The hook's review-and-confirm modal; `onDone` runs after a write. */
	openSessionHook(onDone?: () => void): void {
		const target = this.sessionHookTarget();
		if (!target) {
			new Notice('Gjetr: connect to a herdr-core runtime first.');
			return;
		}
		new SessionHookModal(this.app, target, onDone).open();
	}

	/** The hook's status line for the runtime form, or null while not connected. */
	async sessionHookStatus(): Promise<{ text: string; warning: boolean } | null> {
		const target = this.sessionHookTarget();
		return target ? sessionHookStatusLine(target) : null;
	}

	/**
	 * What the runtime the list points at can do (ADR-0004): the published
	 * connection's, else the active runtime's. The UI leaves out what is false.
	 */
	capabilities(): Readonly<RuntimeCapabilities> {
		return this.endpoints.kindOf(this.endpoint.runtime.kind).capabilities;
	}
	/** One screen answer driver per runtime and agent, shared by every tab (ADR-0009 §5). */
	readonly screenAnswerers = new ScreenAnswerers();
	/**
	 * The native view's session models (#93, ADR-0003), one per runtime and
	 * pane while a view watches it, each over its own runtime's watcher and
	 * transcript source as that runtime's kind supplies them (ADR-0006).
	 */
	readonly sessionModels = new SessionModelRegistry({
		watcher: (endpointId) => this.endpoints.watcher(endpointId),
		source: (endpointId) => this.endpoints.transcripts(endpointId),
	});
	/**
	 * Prompts held while a pane's agent works (#159), per runtime and pane,
	 * in memory: they outlive a view and a reconnect, not a reload.
	 */
	readonly promptQueues = new PromptQueues({
		models: this.sessionModels,
		sender: (endpointId) => {
			const kind = this.endpoints.kind(endpointId);
			return kind ? kind.promptSender(() => this.endpoints.client(endpointId)) : null;
		},
		notify: notice,
	});
	/**
	 * Tabs that swapped their surface where they stand (#100, #105). The table
	 * of contents follows the active native view, and a swap inside one leaf
	 * activates no leaf.
	 */
	readonly paneViews = new PaneViewEvents();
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
	/** Hover buttons on file explorer folder rows (issue #30); off unless enabled. */
	private explorerButtons!: ExplorerFolderButtons;
	/**
	 * Views that outlive a connection (a restored sidebar opens before `connect`
	 * runs; a plugin reload rebuilds them before it) subscribe here and rebind to
	 * whatever `scope` is now. Called after every assignment of `scope`.
	 */
	private readonly scopeListeners = new Set<() => void>();

	/** Pending reconnect after a connection setting changed, 0 when none. */
	private reconnectTimer = 0;
	/** The settings tab, told when the runtimes or the active one change from outside it. */
	private settingTab: HerdrSettingTab | null = null;
	/** The settings tab's status lines, told whenever the connection may have changed. */
	private readonly connectionListeners = new Set<() => void>();
	/** Claude voice here, whatever runtime is connected (#199). */
	private readonly localDictation = new LocalDictation({
		platform: process.platform,
		findHc: async () =>
			(
				await resolveHerdrBinary({
					override: localHcRuntimeOf(this.settings)?.binary ?? '',
					extraPath: this.settings.extraPath,
					binaryName: 'hc',
				})
			)?.path ?? null,
		env: () => this.env.spawnEnv(),
		cwd: () => this.vaultPath(),
		changed: () => voiceOf(this.app)?.changed(),
	});
	private notifier!: TransitionNotifier;
	/** Reloads an open note an agent wrote past Obsidian's watcher (#67). */
	private readonly vaultNudger = new VaultNudger(obsidianNudgeHost(this.app));
	private statusBarEl: HTMLElement | null = null;
	/** Cached `document.hasFocus()`, kept fresh by focus/blur (notes/electron-node.md). */
	private windowFocused = true;

	/**
	 * The user turned the plugin on, at install or later: show the agent list,
	 * so a first look does not depend on the command palette. Obsidian calls
	 * this only on that explicit enable, never on startup, so a list the user
	 * closed stays closed.
	 */
	onUserEnable(): void {
		this.app.workspace.onLayoutReady(() => {
			void this.activateAgentList();
		});
	}

	async onload() {
		// Before anything registers: an old `herdr` install of this plugin left
		// enabled beside this one would hold the same view types.
		const plugins = (this.app as unknown as { plugins?: LegacyPluginManager }).plugins;
		if (await retireLegacyPlugin(plugins)) {
			new Notice('Gjetr: turned off the old "herdr" copy of this plugin. Its folder is kept; you can remove it.');
		}
		await this.loadSettings();
		this.explorerButtons = new ExplorerFolderButtons({
			app: this.app,
			panes: () => this.scope?.list() ?? [],
			canStart: () => this.capabilities().startAgent,
			runtimePathOf: (folder) => this.runtimePathOf(folder),
			open: (paneId) => void this.terminals.open(paneId),
			startHere: (path) => void this.actions.startAgentHere(path),
		});
		this.notifier = new TransitionNotifier({
			now: () => Date.now(),
			settings: () => this.settings.notifications,
			isTerminalOpen: (paneId, endpointId) => this.terminals.isOpen(paneId, endpointId),
			windowFocused: () => this.windowFocused,
			showNotice: notice,
			showOsNotification: (title, body) => {
				// Clicking the OS notification brings the agent list back up.
				sendOsNotification(title, body, () => void this.activateAgentList());
			},
		});
		// Voice input and read aloud (#193, #205): providers and profiles in
		// data.json as `speech`, 0.10.0's `voiceProfiles` read once and left
		// for a downgrade; the active profile of each kind per device.
		installVoice(this, {
			shared: () => this.settings.speech,
			legacy: () => this.settings.voiceProfiles,
			saveShared: async (speech) => {
				this.settings.speech = speech;
				await this.saveSettings();
			},
			stopWhenHidden: false,
			// Claude Code dictates on this machine where it can, else on the
			// connected herdr-core's (#199).
			dictationHost: () => {
				const local = this.localDictation.host();
				if (local) return local;
				const current = this.connection.current;
				if (!current) return null;
				return this.endpoints.kindOf(current.endpoint.runtime.kind).dictationHost?.(current, this.vaultPath()) ?? null;
			},
		});
		this.app.workspace.onLayoutReady(() => void this.localDictation.start());
		this.settingTab = new HerdrSettingTab(this.app, this, this.connectionStatusSource());
		this.addSettingTab(this.settingTab);

		// Agent kind marks must exist before the first row is drawn (issue #19);
		// `addIcon` is global and idempotent, so once at load is enough.
		registerKindIcons(addIcon);
		this.registerView(AGENT_LIST_VIEW_TYPE, (leaf) => new AgentListView(leaf, this));
		this.registerView(TERMINAL_VIEW_TYPE, (leaf) => new TerminalView(leaf, this));
		this.registerView(TOC_VIEW_TYPE, (leaf) => new TocView(leaf, this));
		// Page preview for links in the native view (#114), behind the mod key.
		this.registerHoverLinkSource(HOVER_LINK_SOURCE, { display: 'Gjetr', defaultMod: true });
		this.registerCommands();
		this.registerStatusBar();
		// A reconnect or an endpoint switch replaces the scope and the client the
		// session models subscribe to (#94); they take the new ones.
		this.register(this.onScopeReplaced(() => this.sessionModels.rebind()));
		this.register(this.onScopeReplaced(() => this.vaultNudger.retainScope(this.scope)));
		// The one poll in the plugin: herdr announces no agent status change on
		// the stream, so a status that moved is only found by asking. No
		// connection is no question, and an answer that holds nothing new emits
		// nothing (see `PANE_REFRESH_MS`).
		this.registerInterval(
			window.setInterval(() => {
				void this.scope?.refresh();
			}, PANE_REFRESH_MS),
		);

		// OS notifications only fire while the window is unfocused (PRD M12), so
		// track the edges instead of asking the DOM inside an event handler.
		this.windowFocused = document.hasFocus();
		this.registerDomEvent(window, 'focus', () => {
			this.windowFocused = true;
			this.wake.poke();
		});
		// A line that died while nobody looked is found now, not after the
		// heartbeat window; each kind decides what that means (`wake`).
		this.registerDomEvent(window, 'online', () => this.wake.poke(true));
		this.registerDomEvent(document, 'visibilitychange', () => {
			if (document.visibilityState === 'visible') this.wake.poke();
		});
		this.registerDomEvent(window, 'blur', () => {
			this.windowFocused = false;
		});

		// Vault-facing work waits for the layout, per the Obsidian guidelines.
		this.app.workspace.onLayoutReady(() => {
			// The table of contents takes the outline's place while a native tab is
			// in front (#119); nothing happens while the outline is not open.
			registerOutlineSwap(this, this.paneViews);
			registerFolderMenus(this, this.folderActionsHost());
			this.refreshFolderHoverButton();
			void this.reconnect();
			// The vault's marker goes out with the next sync, ahead of the first
			// search on a host that is not the active one yet (#124).
			if (this.settings.runtimes.some((runtime) => runtime.target === 'ssh')) {
				void this.vaultIdentity.id().catch(() => undefined);
			}
		});
	}

	/** Asks each kind to check its line, at most every 10 s (`src/runtime/wake.ts`). */
	private readonly wake = new WakeThrottle(() => {
		const current = this.connection.current;
		for (const kind of Object.values(this.kinds)) kind.wake?.(current);
	});

	/** Set by {@link onunload}: a settings reload still reading then applies nothing. */
	private unloaded = false;

	onunload() {
		this.unloaded = true;
		// Leaves are never detached here: Obsidian restores them and the user
		// decides where the view lives (PRD M10, N1).

		// The explorer buttons are not registered on the plugin, because the
		// setting has to release them too; `disable()` is the one teardown.
		this.explorerButtons.disable();
		// Invalidates every attempt before any teardown is awaited: a connect
		// still waiting on discovery or a ping finds itself stale afterwards.
		// The tunnel's async stop (SIGTERM, SIGKILL, socket file) runs on from
		// here on its own; `onunload` is synchronous.
		this.connection.dispose();
		this.localDictation.dispose();
		this.vaultNudger.dispose();
		this.rowCache.flush();
		// A kind whose agents and shells are children of this plugin (ADR-0007)
		// stops each in its own order, which runs on from here.
		for (const kind of Object.values(this.kinds)) void kind.dispose?.();
		this.endpoints.dispose();
		this.promptQueues.dispose();
		this.sessionModels.dispose();
		this.scopeListeners.clear();
		if (this.reconnectTimer) window.clearTimeout(this.reconnectTimer);
		this.reconnectTimer = 0;
		this.statusBarEl = null;
	}

	/** `data.json` and this device's own values, by one set of rules (`settingsStore.ts`). */
	private readonly store = new SettingsStore(this.app, {
		load: () => this.loadData(),
		save: (data) => this.saveData(data),
	});

	async loadSettings() {
		const loaded = await this.store.load();
		this.settings = loaded.settings;
		if (loaded.adopted) new Notice('Gjetr: settings from the plugin\'s old "herdr" folder were carried over.');
	}

	/**
	 * A vault sync wrote `data.json` from another device (ADR-0015): read it
	 * again and run what each changed setting needs. The object stays the same
	 * one, since views hold it. A file that is gone changes nothing.
	 */
	override async onExternalSettingsChange(): Promise<void> {
		const read = await this.store.reread();
		if (!read || this.unloaded) return;
		const live = this.settings;
		const before = structuredClone(live);
		this.settings = Object.assign(live, read);
		// Another device may have settled the vault's id (#124).
		if (before.vaultId !== this.settings.vaultId) this.vaultIdentity.forget();
		applyExternalChange(before, this.settings, this);
		voiceOf(this.app)?.changed();
		this.settingTab?.update();
	}

	async saveSettings() {
		await this.store.save(this.settings);
	}

	/** Absolute path of the vault, or empty for a non-filesystem adapter. */
	vaultPath(): string {
		const adapter = this.app.vault.adapter;
		return adapter instanceof FileSystemAdapter ? adapter.getBasePath() : '';
	}

	/**
	 * Vault path as seen by the machine the runtime runs on: the remote vault
	 * path on an `ssh` runtime, the local one otherwise (PRD S5, M19). Read from
	 * the connection's own runtime snapshot, so it always matches the rows.
	 */
	herdrVaultPath(): string {
		const runtime = this.endpoint.runtime;
		return runtimeVaultPath(runtime, this.vaultPath()) || this.vaultPath();
	}

	/**
	 * Home directory as seen by the machine the runtime runs on (issue #22): the
	 * remote user's home on an `ssh` runtime, this user's home otherwise. Empty
	 * when a remote tunnel never had to expand a `~`, in which case rows outside
	 * the vault keep their absolute paths.
	 */
	herdrHomePath(): string {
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
		if (!runtimeById(this.settings, id)) return;
		this.settings.activeRuntime = id;
		// The choice is this device's; `data.json` keeps it only as the starting
		// point for a device that has not chosen yet (ADR-0012).
		saveDeviceActiveRuntime(this.app, id);
		await this.saveSettings();
		this.refreshRuntimes();
		// The tab's runtime list is read when its definitions are (the Active mark).
		this.settingTab?.update();
		await this.reconnect();
	}

	/** The registry changed (a name, the list, the active one): redraw what names it. */
	refreshRuntimes(): void {
		// A removed runtime's own processes stop with it.
		for (const kind of Object.values(this.kinds)) kind.registryChanged?.(this.settings.runtimes);
		this.rowCache.retain(this.settings.runtimes.map((runtime) => runtime.id));
		this.remoteVaults.retain(this.settings.runtimes.map((runtime) => runtime.id));
		this.refreshAgentList();
		this.updateStatusBar();
	}

	/** Graduation (ADR-0007): a resumable row continues on another runtime here. */
	readonly graduation = new Graduation({
		settings: () => this.settings,
		kindOf: (kind) => this.endpoints.kindOf(kind),
		listEndpointId: () => this.endpoint.id,
		actions: () => this.actions,
		switchRuntime: (id) => this.switchRuntime(id),
		scopeReady: (id) => this.scopeReady(id),
		detachTerminalLeaves: (paneId, endpointId) => this.terminals.detach(paneId, endpointId),
		notice: notice,
	});

	/** Waits until `runtimeId` is published with a resolved scope; false after the timeout. */
	async scopeReady(runtimeId: string, timeoutMs = 15000): Promise<boolean> {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			if (this.endpoints.connection(runtimeId)?.scope.workspaceId) return true;
			if (Date.now() >= deadline) return false;
			await new Promise<void>((resolve) => window.setTimeout(resolve, 100));
		}
	}

	/**
	 * Whether the agent list draws "Get started" (ADR-0008) instead of its
	 * "not connected" line: no runtime connects.
	 */
	showGetStarted(): boolean {
		return showGetStarted({
			runtimeCount: this.settings.runtimes.length,
			published: this.connection.current !== null,
			unavailable: this.endpoints.kindUnavailable(activeRuntimeOf(this.settings).kind),
			error: this.connection.error,
		});
	}

	/** Why the card shows: the active runtime's failure, as a sentence. */
	getStartedReason(): string {
		const runtime = activeRuntimeOf(this.settings);
		const why = this.endpoints.kindUnavailable(runtime.kind) ?? this.connection.error ?? 'it is not connected';
		return `${runtimeDisplayName(runtime)} is not available: ${why}`;
	}

	/** Everything the "Get started" flow needs from the plugin (ADR-0008). */
	private getStartedHost(): GetStartedHost {
		return {
			platform: process.platform,
			settings: () => this.settings,
			vaultPath: () => this.vaultPath(),
			findBinary: async (kind, name) => {
				// A runtime of that kind with a binary set is where the user said it is.
				const configured = this.settings.runtimes.find(
					(runtime) => runtime.kind === kind && runtime.target === 'local' && runtime.binary.trim(),
				);
				const found = await resolveHerdrBinary({
					override: configured?.binary,
					extraPath: this.settings.extraPath,
					binaryName: name,
				});
				return found?.path ?? null;
			},
			shellsAvailable: () => Object.values(this.kinds).some((kind) => kind.capabilities.shells),
			addRuntime: async (runtime) => {
				this.settings.runtimes = [...this.settings.runtimes, runtime];
				await this.saveSettings();
				this.refreshRuntimes();
				this.settingTab?.update();
			},
			switchRuntime: (id) => this.switchRuntime(id),
			waitForRuntime: (id) => this.scopeReady(id),
			startAgentInVault: () => this.actions.startAgentHere(this.vaultPath()),
			// The kind's one start path, on the runtime the flow made active.
			startClaudeAgent: async ({ runtimeId, cwd, name, prompt, permissionMode, allowOnceOnly }) => {
				if (this.endpoint.id !== runtimeId) return null;
				const started = await this.actions.startAgentHere(cwd, {
					name,
					prompt,
					permissionMode,
					allowOnceOnly,
					view: 'native',
				});
				return started?.paneId ?? null;
			},
			openShellHere: (folder, options) => this.openShellHere(folder, options),
			...(process.platform === 'win32' ? { openConsoleWindow: (command: string, folder: string) => openPowerShellWindow(command, folder) } : {}),
			copy: (text) => navigator.clipboard.writeText(text),
			openSessionHook: () => this.openSessionHook(),
			openPhoneAccess: () => this.openRelaySetup(),
			notice: notice,
			changed: () => this.refreshAgentList(),
		};
	}

	/** The `Get started` command's modal. */
	openGetStarted(): void {
		new GetStartedModal(this.app, this.getStarted).open();
	}

	/** "Set up phone access" for a herdr-core runtime (spec-relay-daemon, section 5). */
	openRelaySetup(runtimeId?: string): void {
		openRelaySetup(
			{
				app: this.app,
				settings: this.settings,
				getStarted: this.getStarted,
				openGetStarted: () => this.openGetStarted(),
				register: (teardown) => this.register(teardown),
			},
			runtimeId,
		);
	}

	/** Opens the runtime picker over every runtime, the active one marked. */
	openRuntimeSwitcher(): void {
		new RuntimeSuggestModal(this.app, {
			runtimes: () => this.settings.runtimes,
			activeId: () => activeRuntimeOf(this.settings).id,
			unavailable: (runtime) => this.endpoints.kindUnavailable(runtime.kind),
			choose: (runtime) => void this.switchRuntime(runtime.id),
		}).open();
	}

	/**
	 * Repaints every open agent list (issue #20). The settings tab calls this
	 * after a sort or grouping change, which the list reads on each render, so the
	 * new order appears without a reconnect. No view is stored: the leaves are
	 * looked up and a deferred one is skipped, since it rebuilds on load anyway.
	 */
	refreshAgentList(): void {
		for (const leaf of this.app.workspace.getLeavesOfType(AGENT_LIST_VIEW_TYPE)) {
			const view = leaf.view;
			if (view instanceof AgentListView) view.refresh();
		}
	}

	/**
	 * A terminal setting changed: tell every open terminal which one (issue #84).
	 *
	 * The only terminal fan-out there is. What a setting costs — a repaint, a
	 * cursor, a rebuild on the other engine, a retitle, or nothing until the next
	 * mount — is the matrix's decision (`TERMINAL_SETTING_EFFECTS`), not this
	 * method's and not the settings tab's; `cssVariables` comes from the view's
	 * own `css-change` handler rather than from here. Deferred leaves are skipped:
	 * they read every setting when they mount.
	 */
	applyTerminalSetting(setting: TerminalSetting): void {
		this.terminals.each((view) => view.applySetting(setting));
	}

	/** The native view's presentation setting changed: redraw them (issue #95). */
	refreshNativeViews(): void {
		this.terminals.each((view) => view.refreshNativeSurface());
	}

	/** Applies the folder hover button setting, both ways (issue #30). */
	refreshFolderHoverButton(): void {
		if (this.settings.folderHoverButton) this.explorerButtons.enable();
		else this.explorerButtons.disable();
	}

	/** Runs `listener` whenever `scope` is replaced. Returns the unsubscribe. */
	onScopeReplaced(listener: () => void): () => void {
		this.scopeListeners.add(listener);
		return () => this.scopeListeners.delete(listener);
	}

	/**
	 * A terminal tab closed, or was pointed at another pane: once no other tab
	 * shows the pane, what its release ends ends (`EndpointResolver.paneReleased`).
	 */
	terminalTabReleased(paneId: string, endpointId: string): void {
		const release = this.endpoints.paneReleased(endpointId, paneId);
		if (release) this.terminals.whenUnshown(paneId, endpointId, release);
	}

	/**
	 * Opens a plain shell in a folder, in a terminal tab (ADR-0008, the action
	 * D3's "Run in a terminal tab" calls). `command` runs first, in plain view,
	 * and the shell starts after it. The shell belongs to a `claude` runtime:
	 * `runtimeId` when given, else the active runtime when it is one, else the
	 * first in the registry. Resolves to the shell's pane id, or null with a
	 * notice when there is no such runtime or this machine has no pty.
	 */
	async openShellHere(folderAbsPath: string, options: { command?: string; runtimeId?: string } = {}): Promise<string | null> {
		// A runtime whose kind has shell tabs at all (`openShell`).
		const hasShells = (runtime: RuntimeConfig) => this.endpoints.kindOf(runtime.kind).openShell !== undefined;
		const runtimes = this.settings.runtimes.filter(hasShells);
		const active = activeRuntimeOf(this.settings);
		const runtime = options.runtimeId
			? runtimes.find((candidate) => candidate.id === options.runtimeId)
			: hasShells(active)
				? active
				: runtimes.at(0);
		// Whether this machine can run one: the kind's capability.
		const available = Object.values(this.kinds).some((kind) => kind.openShell !== undefined && kind.capabilities.shells);
		const kind = runtime ? this.endpoints.kindOf(runtime.kind) : null;
		if (!runtime || !kind?.openShell || !available) {
			new Notice(
				available
					? 'Gjetr: a shell tab needs a "Claude, run by Obsidian" runtime. Add one in the settings.'
					: 'Gjetr: shell tabs are not available on this platform.',
			);
			return null;
		}
		const paneId = kind.openShell(folderAbsPath, options.command);
		await this.terminals.open(paneId, { cwd: folderAbsPath, endpointId: endpointOf(runtime).id });
		return paneId;
	}

	/** Everything `HerdrActions` needs from the plugin (PRD M19, M20). */
	private actionHost(): ActionHost {
		return {
			// Read lazily: `loadSettings` replaces the object and the settings tab
			// mutates it while the plugin runs.
			settings: () => this.settings,
			runtime: () => this.endpoint.runtime,
			localVaultPath: () => this.vaultPath(),
			platform: () => process.platform,
			windowsRegistryPath: paneRegistryPath,
			workspaceId: () => this.scope?.workspaceId ?? null,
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
			vaultName: () => this.app.vault.getName(),
			notice: notice,
			openTerminal: (paneId: string, cwd?: string, view?: PaneView) => this.terminals.open(paneId, { cwd, view }),
			detachTerminalLeaves: (paneId: string, endpointId: string) => this.terminals.detach(paneId, endpointId),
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
			defaultAgent: () => this.agentCatalogs.defaultLaunch(),
		};
	}

	/** What the folder commands and menus act through (`folderActions.ts`). */
	private folderActionsHost(): FolderActionsHost {
		return {
			capabilities: () => this.capabilities(),
			actions: () => this.actions,
			openShellHere: (path) => this.openShellHere(path),
			runtimePathOf: (vaultFolder) => this.runtimePathOf(vaultFolder),
		};
	}

	/**
	 * The absolute path of a vault folder (vault-relative, '' for the root) on
	 * the machine the list's runtime runs on: herdr's view of the vault, because
	 * the path is the runtime's (PRD S5, M19).
	 */
	private runtimePathOf(vaultFolder: string): string {
		return resolveFolderPath(vaultFolder, {
			basePath: this.vaultPath(),
			remoteVaultPath: runtimeVaultPath(this.endpoint.runtime, this.vaultPath()),
		});
	}

	/** Command palette entries. No default hotkeys (PRD N1). */
	private registerCommands(): void {
		this.addCommand({
			id: 'show-agents',
			name: 'Show agents',
			callback: () => {
				void this.activateAgentList();
			},
		});
		// Where the list comes up, and what it follows, belong to the view (#100).
		this.addCommand({
			id: 'show-toc',
			name: 'Show table of contents',
			callback: () => {
				void revealTocView(this.app.workspace);
			},
		});
		// The menu it opens, and who may open it, belong to the view (#92).
		this.addCommand({
			id: 'switch-render-mode',
			name: 'Switch render mode',
			checkCallback: (checking) => switchRenderModeCommand(this.app, checking),
		});
		// The native view's own commands (#145): only while it is the active
		// view, and no default hotkeys.
		for (const [id, name] of [
			['focus-prompt', 'Focus prompt box'],
			['next-turn', 'Go to next turn'],
			['previous-turn', 'Go to previous turn'],
			['find', 'Find in conversation'],
		] as const) {
			this.addCommand({
				id: id === 'find' ? 'find-in-conversation' : id,
				name,
				checkCallback: (checking) => nativeViewCommand(this.app, id, checking),
			});
		}
		// Any count, one included: picking the active runtime reconnects it.
		this.addCommand({
			id: 'switch-runtime',
			name: 'Switch runtime',
			callback: () => this.openRuntimeSwitcher(),
		});
		// ADR-0008: always offered, connected or not. No default hotkey.
		this.addCommand({
			id: 'get-started',
			name: GET_STARTED_COMMAND_NAME,
			callback: () => this.openGetStarted(),
		});
		// Phone access through gjetr-relay; it says so when there is no herdr-core runtime.
		this.addCommand({
			id: 'set-up-phone-access',
			name: RELAY_SETUP_COMMAND_NAME,
			callback: () => this.openRelaySetup(),
		});
		// ADR-0006: offered while the active runtime's kind has a machine for the hook.
		this.addCommand({
			id: 'claude-session-hook',
			name: SESSION_HOOK_COMMAND_NAME,
			checkCallback: (checking) => {
				if (!this.endpoints.kindOf(activeRuntimeOf(this.settings).kind).sessionHookMachine) return false;
				if (!checking) this.openSessionHook();
				return true;
			},
		});
		addFolderCommands(this, this.folderActionsHost());
	}

	/** Status bar counts of blocked and done agents; click reveals the list (PRD S11). */
	private registerStatusBar(): void {
		const el = this.addStatusBarItem();
		el.addClass('herdr-status-bar');
		el.setAttribute('aria-label', 'Gjetr agents');
		this.registerDomEvent(el, 'click', () => {
			void this.activateAgentList();
		});
		this.statusBarEl = el;
		this.updateStatusBar();
	}

	/**
	 * Re-renders the status bar: the counts, and the active runtime's name once
	 * there is more than one to tell apart (ADR-0004). Called from scope events
	 * and registry changes only (PRD N4).
	 */
	private updateStatusBar(): void {
		// Everything that moves the counts can move the connection's state too.
		this.connectionChanged();
		if (!this.statusBarEl) return;
		renderStatusBar(this.statusBarEl, {
			enabled: this.settings.notifications.statusBar,
			runtimeName: runtimeDisplayName(withLiveName(this.settings, this.endpoint.runtime)),
			runtimeCount: this.settings.runtimes.length,
			panes: this.scope?.list() ?? [],
		});
	}

	/**
	 * Reveals the agent list, creating it in the left sidebar the first time
	 * (PRD M10). `getLeftLeaf(true)` can return null, and the view is never held
	 * in a field — `getLeavesOfType` is the lookup (PRD N1).
	 */
	async activateAgentList(): Promise<void> {
		const workspace = this.app.workspace;
		let leaf = workspace.getLeavesOfType(AGENT_LIST_VIEW_TYPE).at(0) ?? null;
		if (!leaf) {
			leaf = workspace.getLeftLeaf(true);
			if (!leaf) {
				new Notice('Gjetr: could not open the sidebar for the agent list.');
				return;
			}
			await leaf.setViewState({ type: AGENT_LIST_VIEW_TYPE, active: true });
		}
		await workspace.revealLeaf(leaf);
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
	 * Hangs everything downstream off a new scope's events, never off the raw
	 * stream: the scope has already collapsed the ~10 pane.updated per second
	 * (N4). The kind builds the scope; this is the plugin's half.
	 */
	private wireScope<S extends ConnectionScope>(scope: S, endpoint: Endpoint): S {
		// What a live list shows, kept for the next start's first paint.
		const remember = (): void => {
			if (!scope.workspaceId) return;
			const labels = this.endpoints.session(endpoint.id)?.tabLabels.labels() ?? new Map<string, string>();
			this.rowCache.remember(endpoint.id, scope.list(), labels, runtimeConnectionKey(endpoint.runtime));
		};
		for (const type of ['added', 'removed', 'changed', 'workspaceResolved'] as const) scope.on(type, remember);
		// The vault as the agents' machine names it, where their cwds are.
		const vaultRoot = isRemoteEndpoint(endpoint) ? runtimeVaultPath(endpoint.runtime, this.vaultPath()) : this.vaultPath();
		scope.on('changed', (_paneId, prev, next) => {
			this.notifier.onChanged(prev, next, endpoint.id);
			this.vaultNudger.onPane(next, scope, vaultRoot);
			this.updateStatusBar();
		});
		// Agent names, which herdr's stream never carries, are the herdr
		// kind's own business since ADR-0005 (`herdr/connect.ts`).
		scope.on('added', (pane) => {
			this.vaultNudger.onPane(pane, scope, vaultRoot);
			this.updateStatusBar();
		});
		scope.on('removed', (pane) => {
			this.notifier.forget(pane.paneId, endpoint.id);
			this.vaultNudger.forget(pane.paneId, scope);
			this.updateStatusBar();
		});
		scope.on('workspaceResolved', () => {
			this.notifier.reset();
			this.vaultNudger.forgetScope(scope);
			this.updateStatusBar();
		});
		return scope;
	}

	/** What the settings tab reads the connection's state from, and hears it change by. */
	private connectionStatusSource(): ConnectionStatusSource {
		return {
			status: () => this.connectionStatus(),
			onChange: (listener) => {
				this.connectionListeners.add(listener);
				return () => {
					this.connectionListeners.delete(listener);
				};
			},
		};
	}

	private connectionChanged(): void {
		// Claude voice can be used only while a herdr-core is connected (#199).
		voiceOf(this.app)?.changed();
		for (const listener of [...this.connectionListeners]) listener();
	}

	/** Whether the plugin is connected, connecting or not ({@link ConnectionState}). */
	connectionState(): ConnectionState {
		return this.connection.state;
	}

	/**
	 * The vault line of an SSH runtime's status (#124), from the settings'
	 * own runtime: the connection's snapshot already carries a path found.
	 */
	private remoteVaultLines(runtime: RuntimeConfig): { text: string; warning: boolean }[] {
		if (runtime.target !== 'ssh') return [];
		const configured = runtimeById(this.settings, runtime.id) ?? runtime;
		const state = this.remoteVaults.state(configured);
		return state ? [vaultStateLine(state, configured.host)] : [];
	}

	/** State the settings tab's root line and Status group describe (each kind words its own). */
	private connectionStatus(): ConnectionStatus {
		const current = this.connection.current;
		const discovery = this.connection.discovery;
		const runtime: RuntimeConfig = withLiveName(this.settings, this.endpoint.runtime);
		const kind = this.endpoints.kindOf(runtime.kind);
		const error = this.connection.error;
		return {
			runtime,
			unavailable: kind.unavailable,
			details: [...kind.statusLines(current, { runtime, discovery, error }), ...this.remoteVaultLines(runtime)],
			mismatch: kind.mismatched?.(current) ?? false,
			error,
			state: this.connectionState(),
		};
	}
}
