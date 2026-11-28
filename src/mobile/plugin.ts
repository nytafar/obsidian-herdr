/**
 * The mobile half of the plugin (ADR-0012): what runs in Obsidian on a phone
 * or tablet, where nothing can start a process or open a Unix socket.
 *
 * Nothing under `src/mobile/` may import `node:*`, `electron` or the desktop
 * plugin, and nothing it imports may need them at load: the lint rule for this
 * folder and the bundle test hold that line.
 *
 * It reaches the same herdr-core runtime entries desktop wrote (kind
 * herdr-core, target ssh), through a relay on the host whose address this
 * device keeps for itself. `data.json` is read and never written here, so a
 * synced file is left exactly as desktop wrote it.
 */
import { Notice, Plugin, type WorkspaceLeaf } from 'obsidian';
import { migrateRuntimes, runtimeDisplayName, type RuntimeConfig, type RuntimeSettings } from '../runtimes';
import { AgentSheet, type AgentSheetModel } from './agentSheet';
import { MobileConnection } from './connection';
import { deviceActiveRuntime, saveDeviceActiveRuntime } from '../deviceState';
import {
	hostVaultFolder,
	relayAddress,
	relayUrl,
	saveHostVaultFolder,
	saveRelayAddress,
	withHostVaultFolder,
} from './device';
import { addNavbarAgentsButton, type NavbarAgentsButton } from './navbarButton';
import { AgentAlerts, agentBadge } from './agentAlerts';
import { addNewTabAgentAction } from './newTabAction';
import { createNativeSurface } from './nativeSurface';
import {
	MOBILE_SESSION_VIEW_TYPE,
	MobileSessionView,
	SESSION_COMMANDS,
	type SessionSurfaceKind,
	type SessionViewState,
} from './sessionView';
import { createTerminalSurface } from './terminalSurface';
import { sessionTitle } from './sessionTitle';
import { DEFAULT_SETTINGS, type HerdrSettings } from '../settings';
import { MobileAgents, mobileSettings } from './agentMenus';

/** The runtimes mobile can reach: a core on a host, where a relay can run. */
function reachable(settings: RuntimeSettings): RuntimeConfig[] {
	return settings.runtimes.filter((runtime) => runtime.kind === 'herdr-core' && runtime.target === 'ssh');
}

/**
 * The runtime of a device whose `data.json` holds none mobile can reach: a
 * vault sync does not have to carry plugin settings, and then the phone has
 * only the relay address it was given. The relay names the host; with no vault
 * path on that host, the scope is the space named like the vault.
 */
const DEVICE_RUNTIME: RuntimeConfig = {
	id: 'device-relay',
	name: 'herdr-core',
	kind: 'herdr-core',
	target: 'ssh',
	host: '',
	binary: '',
	socketPath: '',
	remoteVaultPath: '',
	workspace: '',
};

export default class GjetrMobilePlugin extends Plugin {
	/** Which half this class is; the bundle test reads it, since minifying renames the class. */
	static readonly half = 'mobile';

	private runtime: RuntimeConfig = DEVICE_RUNTIME;
	/** The synced registry's runtimes this device can reach. */
	private candidates: RuntimeConfig[] = [];
	private connection: MobileConnection | null = null;
	private readonly listeners = new Set<() => void>();
	/** The synced settings as read at load; the mobile half never writes them. */
	private synced: HerdrSettings = DEFAULT_SETTINGS;
	/**
	 * The agent sheet while it is open. A modal is not a view: it outlives the
	 * plugin unless it is closed, and one left open by an update would be
	 * bound to the instance that is gone.
	 */
	private sheet: AgentSheet | null = null;
	/** The navigation bar's agents button, for its count; null before load. */
	private navbar: NavbarAgentsButton | null = null;
	/** Notices on blocked and done (`./agentAlerts.ts`), over the connection's scope. */
	private readonly alerts = new AgentAlerts({
		settings: () => this.synced.notifications,
		inFront: (paneId) => this.inFront(paneId),
		showNotice: (message, onTap) => {
			const notice = new Notice(message);
			// Obsidian hides a notice on a tap; this one opens its agent too.
			notice.containerEl.addEventListener('click', onTap);
		},
		openAgent: (paneId) => void this.openAgent(paneId),
		now: () => Date.now(),
	});
	/** The sheet's row menu and the file menu's entries (`./agentMenus.ts`). */
	private readonly agents = new MobileAgents({
		app: this.app,
		connection: () => this.connection,
		settings: () => this.synced,
		openAgent: (paneId, surface, into) => this.openAgent(paneId, surface, into),
		changed: () => this.changed(),
	});

	/**
	 * Starts the runtime's default agent at the vault root on the host, as the
	 * desktop list's + does, and opens it in `leaf` when given (the empty tab
	 * the tap came from), else in the session tab.
	 */
	async startDefaultAgent(leaf?: WorkspaceLeaf): Promise<void> {
		await this.agents.startAtRoot(undefined, leaf);
	}

	onload(): void {
		// On a phone the ribbon is the menu behind the last button of the
		// navigation bar; the user can make this item its quick access.
		this.addRibbonIcon('bot', 'Show agents', () => this.showAgents());
		// The same id as the desktop command, so a hotkey or a mobile quick
		// action chosen on one device means the same thing on the other.
		this.addCommand({
			id: 'show-agents',
			name: 'Show agents',
			callback: () => this.showAgents(),
		});
		this.addCommand({
			id: 'new-agent',
			name: 'New agent',
			callback: () => void this.startDefaultAgent(),
		});
		// Desktop's ids, offered while a session tab is in front.
		for (const { id, name } of SESSION_COMMANDS) {
			this.addCommand({
				id,
				name,
				checkCallback: (checking) =>
					this.app.workspace.getActiveViewOfType(MobileSessionView)?.command(id, checking) ?? false,
			});
		}
		this.navbar = addNavbarAgentsButton(this, () => this.showAgents());
		// The + in the navigation bar opens an empty tab; New agent starts in it.
		addNewTabAgentAction(this, (leaf) => void this.startDefaultAgent(leaf));
		this.registerView(
			MOBILE_SESSION_VIEW_TYPE,
			(leaf) =>
				new MobileSessionView(leaf, {
					connection: () => this.connection,
					onChange: (listener) => this.onChange(listener),
					surfaces: { native: createNativeSurface, terminal: createTerminalSurface },
					showAgents: () => this.showAgents(),
					agentName: (paneId) => {
						const scope = this.connection?.scope;
						return sessionTitle(paneId, scope?.get(paneId), scope?.terminal(paneId));
					},
				}),
		);
		// Obsidian is frozen in the background on mobile and the socket goes
		// with it; coming back in front, or back online, is when to look.
		this.registerDomEvent(document, 'visibilitychange', () => {
			if (document.visibilityState === 'visible') this.connection?.resumed();
		});
		this.registerDomEvent(window, 'online', () => this.connection?.resumed());
		this.app.workspace.onLayoutReady(() => {
			this.agents.register(this);
			void this.start();
		});
	}

	onunload(): void {
		this.sheet?.close();
		this.sheet = null;
		this.alerts.stop();
		this.connection?.dispose();
		this.connection = null;
	}

	/** Picks this device's runtime from the synced registry and connects if it has a relay address. */
	private async start(): Promise<void> {
		const stored = (await this.loadData()) as unknown;
		this.synced = mobileSettings(stored);
		const settings = migrateRuntimes(stored);
		const candidates = reachable(settings);
		this.candidates = candidates;
		// This device's own choice, else the vault's, else the first that fits.
		const wanted = [deviceActiveRuntime(this.app), settings.activeRuntime];
		this.runtime =
			wanted.map((id) => candidates.find((runtime) => runtime.id === id)).find((runtime) => runtime) ??
			candidates.at(0) ??
			DEVICE_RUNTIME;
		this.connect();
	}

	private connect(): void {
		this.alerts.stop();
		this.connection?.dispose();
		this.connection = null;
		// A runtime that names no vault path on the host takes the one this device was given.
		const runtime = withHostVaultFolder(this.runtime, hostVaultFolder(this.app, this.runtime.id));
		const url = relayUrl(relayAddress(this.app, runtime.id));
		if (url !== null) {
			this.connection = new MobileConnection({
				runtime,
				url,
				vaultName: this.app.vault.getName(),
				onChange: () => this.changed(),
			});
			this.alerts.watch(this.connection.scope, runtime.id);
			this.connection.start();
		}
		this.changed();
	}

	private changed(): void {
		this.navbar?.setBadge(agentBadge(this.connection?.agents() ?? []));
		for (const listener of this.listeners) listener();
	}

	/** Whether the agent's session tab is the one in front, with the app in front: no notice then. */
	private inFront(paneId: string): boolean {
		if (document.visibilityState !== 'visible') return false;
		return this.app.workspace.getActiveViewOfType(MobileSessionView)?.paneId === paneId;
	}

	private onChange(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/**
	 * Shows an agent in the main area: the tab that already shows it, else the
	 * current tab. A phone shows one tab at a time, so reusing the current one
	 * keeps the tab count from growing with every agent looked at.
	 */
	private async openAgent(
		paneId: string,
		surface: SessionSurfaceKind = 'native',
		into?: WorkspaceLeaf,
	): Promise<void> {
		const { workspace } = this.app;
		const open = into
			? undefined
			: workspace
					.getLeavesOfType(MOBILE_SESSION_VIEW_TYPE)
					.find((leaf) => (leaf.getViewState().state as Partial<SessionViewState> | undefined)?.paneId === paneId);
		const leaf = into ?? open ?? workspace.getLeaf(false);
		if (!open) {
			const state: SessionViewState = { paneId, surface };
			await leaf.setViewState({ type: MOBILE_SESSION_VIEW_TYPE, active: true, state: { ...state } });
		}
		await workspace.revealLeaf(leaf);
	}

	private model(): AgentSheetModel {
		const runtime = this.runtime;
		const connection = this.connection;
		const address = relayAddress(this.app, runtime.id);
		let status = 'Not connected';
		if (connection) {
			if (connection.state === 'connected') status = connection.scopeLabel ?? 'Connected';
			// A drop with agents still listed is usually seconds long: say so
			// quietly and keep the rows, instead of an error over a full list.
			else if (connection.agents().length > 0) status = 'Reconnecting…';
			else if (connection.error) status = `Not connected: ${connection.error.message}`;
			else status = 'Connecting…';
		} else if (address.length > 0) {
			status = 'The relay address is not a web address.';
		}
		return {
			runtimeName: runtimeDisplayName(runtime),
			runtimes: this.candidates.map((candidate) => ({ id: candidate.id, name: runtimeDisplayName(candidate) })),
			activeRuntime: runtime.id,
			relayAddress: address,
			status,
			connected: connection?.state === 'connected',
			agents: connection?.agents() ?? [],
			tabLabels: this.agents.tabLabels(),
			vaultPath: this.agents.vaultPath(),
			listOptions: this.agents.listOptions(),
			statusMs: (paneId) => this.agents.statusMs(paneId),
			// Asked for only where the synced runtime names no vault path on the host.
			vaultFolder: runtime.remoteVaultPath.trim() ? null : hostVaultFolder(this.app, runtime.id),
			vaultGuess: this.agents.vaultGuess(),
			startIssue: this.agents.startIssue(),
		};
	}

	private showAgents(): void {
		// One sheet at a time: a second tap shows the same agents again.
		this.sheet?.close();
		const sheet = new AgentSheet(this.app, {
			model: () => this.model(),
			setRelayAddress: (address) => {
				if (address.trim().length > 0 && relayUrl(address) === null) {
					new Notice('That is not a web address.');
				}
				saveRelayAddress(this.app, this.runtime.id, address);
				this.connect();
			},
			setVaultFolder: (folder) => {
				saveHostVaultFolder(this.app, this.runtime.id, folder);
				this.connect();
			},
			setRuntime: (id) => {
				const chosen = this.candidates.find((candidate) => candidate.id === id);
				if (!chosen) return;
				this.runtime = chosen;
				saveDeviceActiveRuntime(this.app, id);
				this.connect();
			},
			openAgent: (paneId) => void this.openAgent(paneId),
			showRowMenu: (paneId, at, closeSheet) => this.agents.showRowMenu(paneId, at, closeSheet),
			setListOptions: (options) => this.agents.setListOptions(options),
			startAgent: () => void this.startDefaultAgent(),
			showStartMenu: (at, closeSheet) => void this.agents.showStartMenu(at, closeSheet),
			onChange: (listener) => this.onChange(listener),
			onClosed: () => {
				if (this.sheet === sheet) this.sheet = null;
			},
		});
		this.sheet = sheet;
		sheet.open();
	}
}
