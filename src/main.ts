import {
	addIcon,
	FileSystemAdapter,
	Notice,
	Plugin,
} from 'obsidian';
import { type ConnectionState, type HerdrSettings } from './settings';
import { HerdrSettingTab } from './settingsTab/tab';
import { installVoice } from './voice/install';
import { voiceOf } from './voice/service';
import { applyExternalChange } from './settingsTab/effects';
import { endpointOf, isRemoteEndpoint, type ConnectionScope, type Endpoint } from './connection';
import { resolveFolderPath } from './actions';
import { addFolderCommands, registerFolderMenus, type FolderActionsHost } from './folderActions';
import { activeRuntimeOf, runtimeDisplayName, runtimeVaultPath, withLiveName } from './runtimes';
import { type RuntimeActions, type RuntimeCapabilities } from './runtime/kind';
import type { EndpointResolver } from './runtime/endpoints';
import { ListRuntime, type ListRuntimeHooks } from './runtime/listRuntime';
import { shellTabTarget } from './runtime/shellTabs';
import type { PluginEnv } from './pluginEnv';
import { deviceClientId } from './machineSettings';
import { LocalDictation } from './runtime/localDictation';
import { saveDeviceActiveRuntime } from './deviceState';
import { Graduation } from './graduation';
import { SettingsStore } from './settingsStore';
import { ConfirmModal, PromptModal, RuntimeSuggestModal } from './views/modals';
import { TransitionNotifier, sendOsNotification } from './notify';
import { AGENT_LIST_VIEW_TYPE, AgentListView } from './views/agentListView';
import { agentListHost, type AgentListHost } from './views/agentListHost';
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
	type TerminalViewHost,
} from './views/terminalView';
import type { TerminalSetting } from './views/paneTerminal';
import { prependPath } from './platform';
import { TerminalTabs } from './views/terminalTabs';
import { ControlledFollower, controlledTabView } from './hc/controlled';
import { managedAgentsOf } from './hc/managedAgents';
import { SessionModelRegistry } from './native/sessionModel';
import { PromptQueues } from './native/promptQueue';
import { ExplorerFolderButtons } from './explorerButtons';
import { SESSION_HOOK_COMMAND_NAME } from './hc/sessionWatcher';
import { SessionHookModal, sessionHookStatusLine, type SessionHookTarget } from './sessionHook/modal';
import { openPowerShellWindow } from './getStarted/console';
import { resolveHerdrBinary } from './herdr/binary';
import { retireLegacyPlugin, type LegacyPluginManager } from './legacyData';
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
import { VaultNudger } from './vaultNudge';
import { obsidianNudgeHost } from './vaultNudgeHost';
import { AgentRowCache, runtimeConnectionKey } from './views/rowCache';
import { VaultIdentity, type RemoteVaults } from './runtime/remoteVaults';
import { VAULT_MARKER_FILE } from './remoteVault';

/** Shows `message` as an Obsidian notice. */
function notice(message: string): void {
	new Notice(message);
}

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
		spawnEnv: () => prependPath(process.env, process.platform, this.settings.extraPath),
		notice,
		confirm: (question) => new ConfirmModal(this.app, question).ask(),
		clientId: () =>
			deviceClientId({
				loadLocalStorage: (key): unknown => this.app.loadLocalStorage(key) as unknown,
				saveLocalStorage: (key, value) => this.app.saveLocalStorage(key, value),
			}),
		pluginVersion: () => this.manifest.version,
	};
	/**
	 * The runtime the agent list points at (`runtime/listRuntime.ts`): the
	 * connection, the kinds, the endpoint resolver and the actions over it.
	 */
	readonly listRuntime: ListRuntime = new ListRuntime(this.env, this.listRuntimeHooks());
	/**
	 * What is behind an endpoint id (issue #182): its endpoint, kind,
	 * connection, native adapter, client and pins, by one set of rules.
	 */
	get endpoints(): EndpointResolver {
		return this.listRuntime.endpoints;
	}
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
		connection: () => this.listRuntime.current,
		endpoint: () => this.listRuntime.endpoint,
		settings: () => this.settings,
		probe: (connection, programs) =>
			this.listRuntime.endpoints.kindOf(connection.endpoint.runtime.kind).probeAgents?.(connection, programs) ?? null,
		nativeReachable: (runtime) => this.listRuntime.endpoints.nativeReachable(runtime),
		managedCodex: (runtime) => this.listRuntime.endpoints.managedCodex(runtime),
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
		listEndpointId: () => this.listRuntime.endpoint.id,
		paneCwd: (paneId) => this.listRuntime.scope?.get(paneId)?.cwd ?? '',
		runtimeVaultPath: () => this.listRuntime.vaultRoot(),
	});
	/** The list's endpoint, published or would-be (`ListRuntime.endpoint`). */
	get endpoint(): Endpoint {
		return this.listRuntime.endpoint;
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
	/** Where this vault is on each SSH runtime's host (issue #124). */
	get remoteVaults(): RemoteVaults {
		return this.listRuntime.remoteVaults;
	}

	/** The settings' "Search again" (#124), `ListRuntime.searchRemoteVault`. */
	searchRemoteVault(runtimeId: string): Promise<void> {
		return this.listRuntime.searchRemoteVault(runtimeId);
	}

	/**
	 * The Claude session hook's machine (ADR-0006): the published connection's,
	 * or null for a kind without one. Read per use, so a reconnect is never missed.
	 */
	private sessionHookTarget(): SessionHookTarget | null {
		const current = this.listRuntime.current;
		const machine = current && this.listRuntime.endpoints.kindOf(current.endpoint.runtime.kind).sessionHookMachine?.(current);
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

	/** What the runtime the list points at can do (`ListRuntime.capabilities`). */
	capabilities(): Readonly<RuntimeCapabilities> {
		return this.listRuntime.capabilities();
	}
	/** One screen answer driver per runtime and agent, shared by every tab (ADR-0009 §5). */
	readonly screenAnswerers = new ScreenAnswerers();
	/**
	 * The native view's session models (#93, ADR-0003), one per runtime and
	 * pane while a view watches it, each over its own runtime's watcher and
	 * transcript source as that runtime's kind supplies them (ADR-0006).
	 */
	readonly sessionModels = new SessionModelRegistry({
		watcher: (endpointId) => this.listRuntime.endpoints.watcher(endpointId),
		source: (endpointId) => this.listRuntime.endpoints.transcripts(endpointId),
		threads: (endpointId) => this.listRuntime.endpoints.threads(endpointId),
	});
	/**
	 * Prompts held while a pane's agent works (#159), per runtime and pane,
	 * in memory: they outlive a view and a reconnect, not a reload.
	 */
	readonly promptQueues = new PromptQueues({
		models: this.sessionModels,
		sender: (endpointId) => this.listRuntime.endpoints.controls(endpointId)?.prompt ?? null,
		notify: notice,
	});
	/**
	 * Tabs that swapped their surface where they stand (#100, #105). The table
	 * of contents follows the active native view, and a swap inside one leaf
	 * activates no leaf.
	 */
	readonly paneViews = new PaneViewEvents();
	/** Folder and row actions of the runtime the list points at (`ListRuntime.actions`). */
	get actions(): RuntimeActions {
		return this.listRuntime.actions;
	}
	/** Hover buttons on file explorer folder rows (issue #30); off unless enabled. */
	private explorerButtons!: ExplorerFolderButtons;
	/** The settings tab, told when the runtimes or the active one change from outside it. */
	private settingTab: HerdrSettingTab | null = null;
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
			panes: () => this.listRuntime.scope?.list() ?? [],
			canStart: () => this.listRuntime.capabilities().startAgent,
			runtimePathOf: (folder) => this.runtimePathOf(folder),
			open: (paneId) => void this.terminals.open(paneId),
			startHere: (path) => void this.listRuntime.actions.startAgentHere(path),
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
				const current = this.listRuntime.current;
				if (!current) return null;
				return this.listRuntime.endpoints.kindOf(current.endpoint.runtime.kind).dictationHost?.(current, this.vaultPath()) ?? null;
			},
		});
		this.app.workspace.onLayoutReady(() => void this.localDictation.start());
		this.settingTab = new HerdrSettingTab(this.app, this, this.listRuntime.statusSource());
		this.addSettingTab(this.settingTab);

		// Agent kind marks must exist before the first row is drawn (issue #19);
		// `addIcon` is global and idempotent, so once at load is enough.
		registerKindIcons(addIcon);
		this.registerView(AGENT_LIST_VIEW_TYPE, (leaf) => new AgentListView(leaf, this.agentListHost()));
		this.registerView(TERMINAL_VIEW_TYPE, (leaf) => new TerminalView(leaf, this.terminalViewHost()));
		this.registerView(TOC_VIEW_TYPE, (leaf) => new TocView(leaf, this));
		// Page preview for links in the native view (#114), behind the mod key.
		this.registerHoverLinkSource(HOVER_LINK_SOURCE, { display: 'Gjetr', defaultMod: true });
		this.registerCommands();
		this.registerStatusBar();
		// A reconnect or an endpoint switch replaces the scope and the client the
		// session models subscribe to (#94); they take the new ones.
		this.register(this.listRuntime.onScopeReplaced(() => this.sessionModels.rebind()));
		this.register(this.listRuntime.onScopeReplaced(() => this.vaultNudger.retainScope(this.listRuntime.scope)));
		// The one poll in the plugin: herdr announces no agent status change on
		// the stream, so a status that moved is only found by asking. No
		// connection is no question, and an answer that holds nothing new emits
		// nothing (see `PANE_REFRESH_MS`).
		this.registerInterval(
			window.setInterval(() => {
				void this.listRuntime.scope?.refresh();
			}, PANE_REFRESH_MS),
		);

		// OS notifications only fire while the window is unfocused (PRD M12), so
		// track the edges instead of asking the DOM inside an event handler.
		this.windowFocused = document.hasFocus();
		this.registerDomEvent(window, 'focus', () => {
			this.windowFocused = true;
			this.listRuntime.wake();
		});
		// A line that died while nobody looked is found now, not after the
		// heartbeat window; each kind decides what that means (`wake`).
		this.registerDomEvent(window, 'online', () => this.listRuntime.wake(true));
		this.registerDomEvent(document, 'visibilitychange', () => {
			if (document.visibilityState === 'visible') this.listRuntime.wake();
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
			void this.listRuntime.reconnect();
			// The vault's marker goes out with the next sync, ahead of the first
			// search on a host that is not the active one yet (#124).
			if (this.settings.runtimes.some((runtime) => runtime.target === 'ssh')) {
				void this.vaultIdentity.id().catch(() => undefined);
			}
		});
	}

	/** Set by {@link onunload}: a settings reload still reading then applies nothing. */
	private unloaded = false;

	onunload() {
		this.unloaded = true;
		// Leaves are never detached here: Obsidian restores them and the user
		// decides where the view lives (PRD M10, N1).

		// The explorer buttons are not registered on the plugin, because the
		// setting has to release them too; `disable()` is the one teardown.
		this.explorerButtons.disable();
		// The connection goes first, then the kinds; the plugin's own parts
		// stop between, in the order `ListRuntime.dispose` names.
		this.listRuntime.dispose({
			disconnected: () => {
				this.localDictation.dispose();
				this.vaultNudger.dispose();
				this.rowCache.flush();
			},
			kindsStopped: () => {
				this.promptQueues.dispose();
				this.sessionModels.dispose();
			},
		});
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

	/** The vault as the list's runtime sees it (`ListRuntime.vaultRoot`). */
	herdrVaultPath(): string {
		return this.listRuntime.vaultRoot();
	}

	/** Home directory on the list's runtime's machine (`ListRuntime.homePath`). */
	herdrHomePath(): string {
		return this.listRuntime.homePath();
	}

	/** Makes a runtime the active one and reconnects (`ListRuntime.switchRuntime`). */
	switchRuntime(id: string): Promise<void> {
		return this.listRuntime.switchRuntime(id);
	}

	/** The registry changed: redraw what names it (`ListRuntime.refreshRuntimes`). */
	/** The hidden managed Codex preview moved in `data.json` (spec 0.12.0, §8.1). */
	codexPreviewChanged(): void {
		this.listRuntime.settingsChanged();
	}

	refreshRuntimes(): void {
		this.listRuntime.refreshRuntimes();
	}

	/** Graduation (ADR-0007): a resumable row continues on another runtime here. */
	readonly graduation = new Graduation({
		settings: () => this.settings,
		kindOf: (kind) => this.listRuntime.endpoints.kindOf(kind),
		listEndpointId: () => this.listRuntime.endpoint.id,
		actions: () => this.listRuntime.actions,
		switchRuntime: (id) => this.listRuntime.switchRuntime(id),
		scopeReady: (id) => this.listRuntime.scopeReady(id),
		detachTerminalLeaves: (paneId, endpointId) => this.terminals.detach(paneId, endpointId),
		notice: notice,
	});

	/** Waits until `runtimeId` is published with a resolved scope (`ListRuntime.scopeReady`). */
	scopeReady(runtimeId: string, timeoutMs?: number): Promise<boolean> {
		return this.listRuntime.scopeReady(runtimeId, timeoutMs);
	}

	/**
	 * Whether the agent list draws "Get started" (ADR-0008) instead of its
	 * "not connected" line: no runtime connects.
	 */
	showGetStarted(): boolean {
		return showGetStarted({
			runtimeCount: this.settings.runtimes.length,
			published: this.listRuntime.current !== null,
			unavailable: this.listRuntime.endpoints.kindUnavailable(activeRuntimeOf(this.settings).kind),
			error: this.listRuntime.error,
		});
	}

	/** Why the card shows: the active runtime's failure, as a sentence. */
	getStartedReason(): string {
		const runtime = activeRuntimeOf(this.settings);
		const why = this.listRuntime.endpoints.kindUnavailable(runtime.kind) ?? this.listRuntime.error ?? 'it is not connected';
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
			shellsAvailable: () => Object.values(this.listRuntime.kinds).some((kind) => kind.capabilities.shells),
			addRuntime: async (runtime) => {
				this.settings.runtimes = [...this.settings.runtimes, runtime];
				await this.saveSettings();
				this.refreshRuntimes();
				this.settingTab?.update();
			},
			switchRuntime: (id) => this.listRuntime.switchRuntime(id),
			waitForRuntime: (id) => this.listRuntime.scopeReady(id),
			startAgentInVault: () => this.listRuntime.actions.startAgentHere(this.vaultPath()),
			// The kind's one start path, on the runtime the flow made active.
			startClaudeAgent: async ({ runtimeId, cwd, name, prompt, permissionMode, allowOnceOnly }) => {
				if (this.listRuntime.endpoint.id !== runtimeId) return null;
				const started = await this.listRuntime.actions.startAgentHere(cwd, {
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
			unavailable: (runtime) => this.listRuntime.endpoints.kindUnavailable(runtime.kind),
			choose: (runtime) => void this.listRuntime.switchRuntime(runtime.id),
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

	/** What a terminal tab is given (`TerminalViewHost`); one per view, over the plugin's own. */
	private terminalViewHost(): TerminalViewHost {
		return {
			endpoints: this.listRuntime.endpoints,
			screenAnswerers: this.screenAnswerers,
			models: this.sessionModels,
			queues: this.promptQueues,
			paneViews: this.paneViews,
			settings: () => this.settings,
			saveSettings: () => void this.saveSettings(),
			vaultPath: () => this.vaultPath(),
			createSession: (options, endpoint) =>
				this.listRuntime.endpoints
					.kindOf(endpoint.runtime.kind)
					.createTerminalSession({ ...options, env: this.env.spawnEnv() }, endpoint),
			onScopeReplaced: (listener) => this.listRuntime.onScopeReplaced(listener),
			terminalTabReleased: (paneId, endpointId) => this.terminalTabReleased(paneId, endpointId),
			// The actions act on the list's runtime only.
			switchControlledView: async (paneId, endpointId, to) => {
				if (endpointId !== this.listRuntime.endpoint.id) return false;
				await this.listRuntime.actions.switchControlledView?.(paneId, endpointId, to);
				return true;
			},
			renameCapabilities: (endpointId) =>
				endpointId === this.listRuntime.endpoint.id ? this.listRuntime.capabilities() : null,
			promptRename: (text) => new PromptModal(this.app, text).ask(),
			renameAgent: async (paneId, endpointId, name) => {
				if (endpointId !== this.listRuntime.endpoint.id) return false;
				await this.listRuntime.actions.renameAgent(paneId, name);
				return true;
			},
		};
	}

	/** Runs `listener` whenever the list's scope is replaced (`ListRuntime.onScopeReplaced`). */
	onScopeReplaced(listener: () => void): () => void {
		return this.listRuntime.onScopeReplaced(listener);
	}

	/**
	 * A terminal tab closed, or was pointed at another pane: once no other tab
	 * shows the pane, what its release ends ends (`EndpointResolver.paneReleased`).
	 */
	terminalTabReleased(paneId: string, endpointId: string): void {
		const release = this.listRuntime.endpoints.paneReleased(endpointId, paneId);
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
		const target = shellTabTarget({
			runtimes: this.settings.runtimes,
			active: activeRuntimeOf(this.settings),
			...(options.runtimeId ? { runtimeId: options.runtimeId } : {}),
			kindOf: (kind) => this.listRuntime.endpoints.kindOf(kind),
			kinds: Object.values(this.listRuntime.kinds),
		});
		if ('refusal' in target) {
			notice(target.refusal);
			return null;
		}
		const paneId = target.open(folderAbsPath, options.command);
		await this.terminals.open(paneId, { cwd: folderAbsPath, endpointId: endpointOf(target.runtime).id });
		return paneId;
	}

	/**
	 * What the list's runtime leaves to the plugin (`ListRuntime`): the work
	 * hung off a scope's events, the lists, the status bar, the settings tab,
	 * the terminal tabs and the catalog's default agent.
	 */
	private listRuntimeHooks(): ListRuntimeHooks {
		return {
			wireScope: (scope, endpoint) => this.wireScope(scope, endpoint),
			refreshList: () => this.refreshAgentList(),
			drawStatusBar: () => this.drawStatusBar(),
			// Claude voice can be used only while a herdr-core is connected (#199).
			connectionChanged: () => voiceOf(this.app)?.changed(),
			primed: (connection) => this.agentCatalogs.connected(connection),
			runtimesRetained: (ids) => this.rowCache.retain(ids),
			saveDeviceChoice: (id) => saveDeviceActiveRuntime(this.app, id),
			updateSettingsTab: () => this.settingTab?.update(),
			settingsTabShown: () => this.settingTab?.containerEl.isShown() ?? false,
			openTerminal: (paneId, cwd, view) => this.terminals.open(paneId, { cwd, view }),
			detachTerminalLeaves: (paneId, endpointId) => this.terminals.detach(paneId, endpointId),
			retargetTerminalLeaves: (from, to, endpointId, view) => this.terminals.retarget(from, to, endpointId, view),
			defaultAgent: () => this.agentCatalogs.defaultLaunch(),
			vaultId: () => this.vaultIdentity.id(),
			configDir: () => this.app.vault.configDir,
		};
	}

	/** What an agent list acts through (`views/agentListHost.ts`). */
	private agentListHost(): AgentListHost {
		return agentListHost({
			...this.env,
			runtime: this.listRuntime,
			getStarted: this.getStarted,
			showGetStarted: () => this.showGetStarted(),
			getStartedReason: () => this.getStartedReason(),
			catalogs: this.agentCatalogs,
			rowCache: this.rowCache,
			graduation: this.graduation,
			openTerminal: (paneId) => this.terminals.open(paneId),
			openRelaySetup: (runtimeId) => this.openRelaySetup(runtimeId),
			refreshLists: () => this.refreshAgentList(),
			refreshFolderButton: () => this.refreshFolderHoverButton(),
		});
	}

	/** What the folder commands and menus act through (`folderActions.ts`). */
	private folderActionsHost(): FolderActionsHost {
		return {
			capabilities: () => this.listRuntime.capabilities(),
			actions: () => this.listRuntime.actions,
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
		return resolveFolderPath(vaultFolder, { basePath: this.listRuntime.vaultRoot() });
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
				if (!this.listRuntime.endpoints.kindOf(activeRuntimeOf(this.settings).kind).sessionHookMachine) return false;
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
		this.listRuntime.statusChanged();
	}

	/**
	 * Re-renders the status bar: the counts, and the active runtime's name once
	 * there is more than one to tell apart (ADR-0004). Reached through
	 * `ListRuntime.statusChanged`, from scope events and registry changes only
	 * (PRD N4).
	 */
	private drawStatusBar(): void {
		if (!this.statusBarEl) return;
		renderStatusBar(this.statusBarEl, this.listRuntime.statusBarFacts());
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

	/** A connection setting changed: reconnect once typing pauses (`ListRuntime.scheduleReconnect`). */
	scheduleReconnect(): void {
		this.listRuntime.scheduleReconnect();
	}

	/**
	 * Hangs everything downstream off a new scope's events, never off the raw
	 * stream: the scope has already collapsed the ~10 pane.updated per second
	 * (N4). The kind builds the scope; this is the plugin's half.
	 */
	private wireScope(scope: ConnectionScope, endpoint: Endpoint): void {
		// What a live list shows, kept for the next start's first paint.
		const remember = (): void => {
			if (!scope.workspaceId) return;
			const labels = this.listRuntime.endpoints.session(endpoint.id)?.tabLabels.labels() ?? new Map<string, string>();
			this.rowCache.remember(endpoint.id, scope.list(), labels, runtimeConnectionKey(endpoint.runtime));
		};
		for (const type of ['added', 'removed', 'changed', 'workspaceResolved'] as const) scope.on(type, remember);
		// The vault as the agents' machine names it, where their cwds are.
		const vaultRoot = isRemoteEndpoint(endpoint) ? runtimeVaultPath(endpoint.runtime, this.vaultPath()) : this.vaultPath();
		scope.on('changed', (_paneId, prev, next) => {
			this.notifier.onChanged(prev, next, endpoint.id);
			this.vaultNudger.onPane(next, scope, vaultRoot);
			this.listRuntime.statusChanged();
		});
		// Agent names, which herdr's stream never carries, are the herdr
		// kind's own business since ADR-0005 (`herdr/connect.ts`).
		scope.on('added', (pane) => {
			this.vaultNudger.onPane(pane, scope, vaultRoot);
			this.listRuntime.statusChanged();
		});
		// A controlled agent's view switch moves its session to a new address
		// (ADR-0021), whoever switched it: its tabs follow the session.
		const follower = new ControlledFollower();
		scope.on('added', (pane) => {
			const from = follower.added(pane, Date.now());
			if (from && pane.controlled) void this.terminals.retarget(from, pane.paneId, endpoint.id, controlledTabView(pane.controlled.view));
		});
		// A managed Codex agent's row moved (spec 0.12.0, §7 rule 8): its tabs and queued prompts follow, by binding.
		managedAgentsOf(scope)?.onMoved((from, to) => {
			void this.terminals.retarget(from, to, endpoint.id);
			this.promptQueues.move(endpoint.id, from, to);
		});
		scope.on('removed', (pane) => {
			follower.removed(pane, Date.now());
			this.notifier.forget(pane.paneId, endpoint.id);
			this.vaultNudger.forget(pane.paneId, scope);
			this.listRuntime.statusChanged();
		});
		scope.on('workspaceResolved', () => {
			this.notifier.reset();
			this.vaultNudger.forgetScope(scope);
			this.listRuntime.statusChanged();
		});
	}

	/** Whether the plugin is connected, connecting or not ({@link ConnectionState}). */
	connectionState(): ConnectionState {
		return this.listRuntime.state;
	}
}
