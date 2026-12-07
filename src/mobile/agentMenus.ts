/**
 * What a long press does on mobile: the agent sheet's row menu, and the
 * Gjetr entries in a note's or folder's menu. Both act over the relay
 * connection with the desktop's own herdr-core actions (`../hc/actions.ts`,
 * ADR-0005): pin is the shared `herdr.pinned` label, terminate is
 * `terminal.kill` then `terminal.rm`, and a start is `terminal.run` in the
 * folder on the host, opened in the mobile session tab.
 *
 * What the menus contain is `./sheetModel.ts`; this file draws them and runs
 * the choice.
 */
import { Menu, Notice, TFolder, type App, type Plugin, type TAbstractFile, type WorkspaceLeaf } from 'obsidian';
import type { ActionHost, Requester } from '../actions';
import { buildCatalog, defaultEntry, launchOf, programsToProbe, type AgentLaunch, type CatalogEntry } from '../agents/catalog';
import { probeOverHc, readHcTemplates } from '../agents/hcProbe';
import { HcActions } from '../hc/actions';
import type { PaneView } from '../native/renderMode';
import { startMenuItems } from '../views/startMenu';
import { DEFAULT_SETTINGS, normalizeNotifications, withoutRemovedSettings, type HerdrSettings } from '../settings';
import { storedContextReadout } from '../native/composerLook';
import { closeConfirmation, renamePrompt } from '../views/rowMenu';
import { HERDR_CORE_CAPABILITIES } from '../runtime/kind';
import { STALE_TARGET_NOTICE } from '../views/rowDispatch';
import { ConfirmModal, PromptModal } from '../views/modals';
import type { MobileConnection } from './connection';
import { controlledAccessFor } from './nativeSurface';
import { managedCodexOffered } from './managedCodex';
import { saveListOptions, storedListOptions } from './device';
import { MOBILE_SESSION_VIEW_TYPE, MobileSessionView, sameHost, type SessionSurfaceKind, type SessionViewState } from './sessionView';
import {
	folderMenuEntries,
	inferHostVaultRoot,
	listOptions,
	menuRow,
	sheetRowMenu,
	startIssue,
	type SheetListOptions,
	type SheetMenuItem,
} from './sheetModel';

/**
 * The synced settings as `data.json` holds them, over the defaults: the row
 * order, the agent name pattern. Read only; the mobile half never writes them.
 */
export function mobileSettings(stored: unknown): HerdrSettings {
	const settings = withoutRemovedSettings(stored);
	// Nested, so a partial or broken one is filled in, not taken whole.
	return {
		...DEFAULT_SETTINGS,
		...settings,
		notifications: normalizeNotifications(settings.notifications),
		// A `detail` saved before "By style" existed was the old default (0.9.0).
		nativeContextReadout: storedContextReadout(stored).setting,
	};
}

/**
 * Where a note's or folder's menu comes from: the file list's long press,
 * and the open note's own menu (the three dots), which is how a phone reaches
 * the note in front.
 */
const FILE_MENU_SOURCES: ReadonlySet<string> = new Set(['file-explorer-context-menu', 'more-options']);

export interface MobileAgentsHost {
	app: App;
	connection(): MobileConnection | null;
	settings(): HerdrSettings;
	/**
	 * Shows an agent in the session tab: `into` when given (the empty tab a
	 * start came from), else the one already showing it, else the current one.
	 */
	/** `surface` absent: what this phone opens agents in. */
	openAgent(paneId: string, surface?: SessionSurfaceKind, into?: WorkspaceLeaf): Promise<void>;
	/** Something the sheet shows has changed. */
	changed(): void;
}

/** The ActionHost the desktop's herdr-core actions run through, over one mobile connection. */
export function mobileActionHost(
	connection: MobileConnection,
	deps: {
		settings(): HerdrSettings;
		vaultName(): string;
		notice(message: string): void;
		/** `surface` absent: what this phone opens agents in. */
		openAgent(paneId: string, surface?: SessionSurfaceKind): Promise<void>;
		closeTabs(paneId: string): void;
		/** Points the tabs on `from` at `to` on `surface`: a controlled agent's view switch (ADR-0021). */
		retargetTabs?: (from: string, to: string, surface: SessionSurfaceKind) => Promise<void>;
		/** The runtime's default agent from its catalog; absent, Claude. */
		defaultAgent?: () => Promise<AgentLaunch | null>;
	},
): ActionHost {
	const defaultAgent = deps.defaultAgent;
	const retargetTabs = deps.retargetTabs;
	const request: Requester = (method, params) => connection.client.request(method, params);
	return {
		// A started agent opens in the session tab, which is what a phone is for.
		settings: () => ({ ...deps.settings(), openTerminalAfterStart: true }),
		runtime: () => connection.runtime,
		workspaceId: () => connection.scope.workspaceId,
		missingWorkspace: () => connection.scope.missingBinding,
		request,
		connection: () => (connection.state === 'connected' ? request : null),
		takenAgentNames: () => connection.scope.agentNames(),
		agentPanes: () => connection.scope.list(),
		vaultName: () => deps.vaultName(),
		notice: (message) => deps.notice(message),
		// A view the action names (a controlled agent's native view, ADR-0021) is the surface it opens in.
		openTerminal: (paneId, _cwd, view) => deps.openAgent(paneId, view),
		detachTerminalLeaves: (paneId) => deps.closeTabs(paneId),
		...(retargetTabs
			? { retargetTerminalLeaves: (from: string, to: string, _endpointId: string, view?: PaneView) =>
					retargetTabs(from, to, view === 'terminal' ? 'terminal' : 'native') }
			: {}),
		forgetPane: (paneId) => connection.scope.forget(paneId),
		sleep: (ms) => new Promise((resolve) => window.setTimeout(resolve, ms)),
		now: () => Date.now(),
		...(defaultAgent ? { defaultAgent: () => defaultAgent() } : {}),
	};
}

type CatalogProbe = NonNullable<Parameters<typeof buildCatalog>[0]['probe']>;

/**
 * The catalog's probe, once per connection and set of programs, as desktop
 * asks it once per connection. Only the probe is kept: the catalog is built
 * from the settings as they are at each call, so a synced default, custom
 * or hidden entry counts at once (ADR-0015), and a program the settings
 * newly name is probed.
 */
const probes = new WeakMap<MobileConnection, { programs: string; probe: Promise<CatalogProbe> }>();

export class MobileAgents {
	constructor(private readonly host: MobileAgentsHost) {}

	/**
	 * The runtime's agent catalog, built as desktop builds it for herdr-core:
	 * the built-ins and the synced settings' own entries, checked on the host
	 * with one `machine.exec`, and hc's templates. Unverified while not connected.
	 */
	catalog(connection: MobileConnection): Promise<CatalogEntry[]> {
		const settings = this.host.settings();
		const build = (probe: CatalogProbe | null): CatalogEntry[] =>
			// "Codex (managed)" once the connection may start one (spec 0.12.0, §13.3): its stream and its preflight.
			buildCatalog({ runtime: connection.runtime, settings, probe, managedCodex: managedCodexOffered(connection) });
		if (connection.state !== 'connected') return Promise.resolve(build(null));
		const programs = programsToProbe('herdr-core', settings);
		const key = JSON.stringify(programs);
		let cached = probes.get(connection);
		if (!cached || cached.programs !== key) {
			const client = connection.client;
			const probe = Promise.all([
				probeOverHc(client, programs, connection.runtime.remoteVaultPath),
				readHcTemplates(client),
			]).then(([found, templates]): CatalogProbe => ({ ...found, templates }));
			cached = { programs: key, probe };
			probes.set(connection, cached);
		}
		return cached.probe.then((probe) => build(probe));
	}

	/** What a tap on "New agent" starts: the catalog's default, or null when nothing can start. */
	async defaultLaunch(connection: MobileConnection): Promise<AgentLaunch | null> {
		const entry = defaultEntry(await this.catalog(connection));
		return entry ? launchOf(entry.profile) : null;
	}

	/** Why "New agent" cannot start now, or null; the sheet shows it under the button. */
	startIssue(): string | null {
		const connection = this.host.connection();
		return startIssue({
			connected: connection?.state === 'connected',
			runtimeVaultPath: connection?.runtime.remoteVaultPath ?? '',
		});
	}

	/**
	 * Starts an agent at the vault root on the host: `launch`, else the
	 * catalog's default, as the desktop list's + does. It opens in `into`
	 * when given, else in the session tab as an opened agent does.
	 */
	async startAtRoot(launch?: AgentLaunch, into?: WorkspaceLeaf): Promise<void> {
		const connection = this.host.connection();
		const issue = this.startIssue();
		if (!connection || issue) {
			new Notice(`Gjetr: ${issue ?? 'Not connected.'}`);
			return;
		}
		await this.actions(connection, into).startAgentHere(connection.runtime.remoteVaultPath.trim(), launch);
	}

	/** The catalog as a menu, the default checked, as the desktop + button's right-click menu. */
	async showStartMenu(at: { x: number; y: number }, closeSheet: () => void): Promise<void> {
		const connection = this.host.connection();
		if (!connection) return;
		const catalog = await this.catalog(connection);
		const menu = new Menu();
		for (const item of startMenuItems(catalog)) {
			menu.addItem((entry) => {
				entry.setTitle(item.title).setIcon(item.icon).setChecked(item.checked).setDisabled(item.disabled);
				const launch = item.launch;
				if (launch) {
					entry.onClick(() => {
						closeSheet();
						void this.startAtRoot(launch);
					});
				}
			});
		}
		menu.showAtPosition(at);
	}

	/** How the sheet groups and sorts: this device's choice, else the synced settings'. */
	listOptions(): SheetListOptions {
		const settings = this.host.settings();
		return listOptions(storedListOptions(this.host.app), {
			groupBy: settings.agentListGroupBy,
			sort: settings.agentListSort,
		});
	}

	setListOptions(options: SheetListOptions): void {
		saveListOptions(this.host.app, options);
		this.host.changed();
	}

	/** The runtime's vault path on the host, else the one the agents' folders suggest. */
	vaultPath(): string {
		const connection = this.host.connection();
		if (!connection) return '';
		return connection.runtime.remoteVaultPath.trim() || this.inferredVaultPath(connection);
	}

	/** Tab names of the resolved space. */
	tabLabels(): ReadonlyMap<string, string> {
		return this.host.connection()?.scope.tabLabels() ?? new Map<string, string>();
	}

	/** The row menu, over the sheet; `closeSheet` makes room for an agent being opened or a dialog. */
	showRowMenu(paneId: string, at: { x: number; y: number }, closeSheet: () => void): void {
		const connection = this.host.connection();
		const agent = connection?.scope.get(paneId);
		if (!connection || !agent) return;
		const face = connection.scope.controlledFace(paneId);
		// A controlled agent's row offers the switch to its other face, as desktop's does.
		const row = { ...menuRow(agent), ...(face ? { controlled: face } : {}) };
		const menu = new Menu();
		for (const item of sheetRowMenu(row)) {
			if (item.separatorBefore) menu.addSeparator();
			menu.addItem((entry) => {
				entry
					.setTitle(item.label)
					.setIcon(item.icon)
					.onClick(() => void this.runRowAction(item, connection, paneId, closeSheet));
				if (item.warning) entry.setWarning(true);
			});
		}
		menu.showAtPosition(at);
	}

	/** Adds the Gjetr entries to the menus of notes and folders. */
	register(plugin: Plugin): void {
		const { workspace } = this.host.app;
		plugin.registerEvent(
			workspace.on('file-menu', (menu, file, source) => {
				if (FILE_MENU_SOURCES.has(source)) this.addFolderEntries(menu, file);
			}),
		);
		plugin.registerEvent(
			workspace.on('files-menu', (menu, files, source) => {
				// As on desktop: a selection's first item stands for it.
				const first = files.at(0);
				if (first && FILE_MENU_SOURCES.has(source)) this.addFolderEntries(menu, first);
			}),
		);
	}

	private addFolderEntries(menu: Menu, file: TAbstractFile): void {
		const connection = this.host.connection();
		if (!connection) return;
		const folder = file instanceof TFolder ? file : file.parent;
		const entries = folderMenuEntries({
			folderPath: folder?.path ?? '',
			runtimeVaultPath: connection.runtime.remoteVaultPath,
			inferredVaultPath: this.inferredVaultPath(connection),
			agents: connection.scope.list(),
			connected: connection.state === 'connected',
		});
		for (const entry of entries) {
			menu.addItem((item) => {
				// Obsidian's own `action-primary` group, right under "Open in new
				// tab", so Gjetr's entries are near the top of a long-press menu,
				// not under Delete (Lasse, 2026-11-29). A section of our own
				// would be sorted last.
				item.setTitle(entry.title).setIcon(entry.icon).setSection('action-primary');
				if (entry.kind === 'attach') {
					item.onClick(() => void this.host.openAgent(entry.paneId));
				} else if (entry.disabled) {
					item.setDisabled(true);
				} else {
					item.onClick(() => void this.actions(connection).startAgentHere(entry.folder));
				}
			});
		}
	}

	private inferredVaultPath(connection: MobileConnection): string {
		return inferHostVaultRoot(
			this.host.app.vault.getName(),
			connection.agents().map((agent) => agent.cwd),
		);
	}

	/** The vault folder the agents' folders suggest, for the connection form's "use" button; empty when none. */
	vaultGuess(): string {
		const connection = this.host.connection();
		return connection ? this.inferredVaultPath(connection) : '';
	}

	/** When an agent's status last changed, as the core's snapshot said; for the "recent" order. */
	statusMs(paneId: string): number | undefined {
		return this.host.connection()?.scope.terminal(paneId)?.statusMs;
	}

	private actions(connection: MobileConnection, into?: WorkspaceLeaf): HcActions {
		const host = mobileActionHost(connection, {
			settings: () => this.host.settings(),
			vaultName: () => this.host.app.vault.getName(),
			notice: (message) => {
				new Notice(message);
			},
			openAgent: (paneId, surface) => this.host.openAgent(paneId, surface, into),
			closeTabs: (paneId) => {
				for (const leaf of this.sessionLeaves(paneId)) leaf.detach();
			},
			retargetTabs: (from, to, surface) => this.retargetTabs(from, to, surface),
			defaultAgent: () => this.defaultLaunch(connection),
		});
		return new HcActions(host, () => connection.scope, () => controlledAccessFor(connection), () => connection.managed);
	}

	/**
	 * Runs a controlled Claude agent (ADR-0021) as its TUI, or controlled
	 * again, as desktop's "Open as TUI" does: the shared switch, with this
	 * phone's tabs on the old address moved to the new one.
	 */
	async switchControlled(paneId: string, to: 'stream' | 'tui'): Promise<void> {
		const connection = this.host.connection();
		if (!connection) {
			new Notice('Gjetr: not connected.');
			return;
		}
		await this.actions(connection).switchControlledView(paneId, connection.runtime.id, to);
	}

	/**
	 * "Rename agent" (finding `agent-names`), from a row's menu or a session
	 * tab's: names the agent's session as desktop's rename does, after the
	 * same prompt. Nothing for an agent Gjetr cannot name, nor for a tab's
	 * `host` that is not the one connected now: that core's agent at the same
	 * address is another one.
	 */
	async renameAgent(paneId: string, host?: string): Promise<void> {
		const connection = this.host.connection();
		const agent = connection?.scope.get(paneId);
		if (!connection || !agent || agent.renamable === false) return;
		if (!sameHost(host, connection.hostId)) {
			new Notice(STALE_TARGET_NOTICE);
			return;
		}
		const name = await new PromptModal(this.host.app, renamePrompt(menuRow(agent), HERDR_CORE_CAPABILITIES)).ask();
		if (name === null) return;
		// Another relay address or runtime in the meantime: that pane id may be another agent now.
		if (this.host.connection() !== connection) {
			new Notice(STALE_TARGET_NOTICE);
			return;
		}
		await this.actions(connection).renameAgent(paneId, name);
	}

	/** Points this phone's tabs on `from` at `to`, on `surface`. */
	private async retargetTabs(from: string, to: string, surface: SessionSurfaceKind): Promise<void> {
		for (const leaf of this.sessionLeaves(from)) {
			// The same agent: a loaded tab keeps the prompt being written.
			if (leaf.view instanceof MobileSessionView) {
				leaf.view.showPane(to, surface);
				continue;
			}
			const state = leaf.getViewState();
			await leaf.setViewState({ ...state, state: { ...(state.state ?? {}), paneId: to, surface } });
		}
	}

	/** The tabs showing `paneId` on the host connected now; another host's tab of that address is another agent. */
	private sessionLeaves(paneId: string): WorkspaceLeaf[] {
		const host = this.host.connection()?.hostId;
		return this.host.app.workspace.getLeavesOfType(MOBILE_SESSION_VIEW_TYPE).filter((leaf) => {
			const state = leaf.getViewState().state as Partial<SessionViewState> | undefined;
			return state?.paneId === paneId && sameHost(state.host, host);
		});
	}

	private async runRowAction(
		item: SheetMenuItem,
		connection: MobileConnection,
		paneId: string,
		closeSheet: () => void,
	): Promise<void> {
		switch (item.action) {
			case 'open-native':
			case 'open-terminal': {
				closeSheet();
				const surface: SessionSurfaceKind = item.action === 'open-native' ? 'native' : 'terminal';
				await this.host.openAgent(paneId, surface);
				// A tab that already showed the agent keeps its surface; this entry names one.
				for (const leaf of this.sessionLeaves(paneId)) {
					const state = leaf.getViewState();
					if ((state.state as Partial<SessionViewState> | undefined)?.surface === surface) continue;
					await leaf.setViewState({ ...state, state: { ...(state.state ?? {}), surface } });
				}
				return;
			}
			case 'open-tui':
			case 'run-controlled':
				closeSheet();
				if (this.host.connection() !== connection) {
					new Notice(STALE_TARGET_NOTICE);
					return;
				}
				await this.switchControlled(paneId, item.action === 'open-tui' ? 'tui' : 'stream');
				return;
			case 'pin':
			case 'unpin':
				await this.actions(connection).setPinned(paneId, item.action === 'pin');
				return;
			case 'close': {
				const agent = connection.scope.get(paneId);
				if (!agent) return;
				const text = closeConfirmation(menuRow(agent));
				const confirmed = await new ConfirmModal(this.host.app, { ...text, warning: true }).ask();
				if (!confirmed) return;
				// Another relay address or runtime in the meantime: that pane id may be another agent now.
				if (this.host.connection() !== connection) {
					new Notice(STALE_TARGET_NOTICE);
					return;
				}
				await this.actions(connection).closePane(paneId, connection.runtime.id);
				return;
			}
			case 'rename':
				closeSheet();
				await this.renameAgent(paneId);
				return;
			default:
				// Forget and continue are not offered on herdr-core.
				return;
		}
	}
}
