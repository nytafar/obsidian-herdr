/**
 * The settings tab on Obsidian's declarative settings API (issue #156,
 * ADR-0011). {@link settingDefinitions} is the single description of the tab:
 * the active runtime's line on the root, then one page per area, each from
 * its own module. Every control reads and writes through
 * `getControlValue`/`setControlValue`, which go to `effects.ts`: store,
 * save, then the key's effect.
 */

import { App, PluginSettingTab, type SettingDefinitionItem } from 'obsidian';
import type HerdrPlugin from '../main';
import type { ConnectionStatusSource, HerdrSettings } from '../settings';
import { ConfirmModal } from '../views/modals';
import { buildDefaultAgentSetting } from '../agents/settingsSection';
import { readSetting, writeSetting, type TabKey } from './effects';
import type { ListCallbacks } from './lists';
import { AgentCatalogSession, isCatalogKey, readCatalogSetting, writeCatalogSetting, type CatalogKey } from './agentCatalog';
import { parseRuntimeKey, runtimeKey, type RuntimeField } from './runtimeKeys';
import { runtimeById } from '../runtimes';
import { managedAgentsOf } from '../hc/managedAgents';
import { activeRuntimeLine, redrawsPage, runtimesPage, type RuntimesHost } from './runtimes';
import { agentsPage } from './agents';
import { viewsPage } from './views';
import { terminalPage } from './terminal';
import { agentListPage } from './agentList';
import { voicePage } from './voice';

/**
 * The whole tab, root first. Values are read at render time, through
 * `settings`. Every fact is shown in one place, next to where it is acted
 * on: the root names the active runtime and whether it is connected, the
 * runtime's own page says how.
 */
export function settingDefinitions(
	settings: () => HerdrSettings,
	runtimes: RuntimesHost,
	catalog: AgentCatalogSession,
	voice?: SettingDefinitionItem<TabKey | CatalogKey>,
): SettingDefinitionItem<TabKey | CatalogKey>[] {
	return [
		activeRuntimeLine(runtimes),
		runtimesPage(settings, runtimes),
		agentsPage(settings, catalog.definitions(), () => catalog.status()),
		viewsPage(settings),
		terminalPage(settings),
		agentListPage(),
		...(voice ? [voice] : []),
	];
}

/** How long a host field rests before the page is drawn again with the derived name. */
const HOST_REDRAW_MS = 800;

export class HerdrSettingTab extends PluginSettingTab {
	private readonly plugin: HerdrPlugin;
	private readonly connection: ConnectionStatusSource;
	/** What a runtime page's rows redraw on: every write to a `runtimes.<id>.<field>` key. */
	private readonly runtimeWrites = new Set<(id: string, field: RuntimeField) => void>();
	/** The agent CLI catalog of this opening of the tab: its machine probes (issue #179). */
	private readonly catalog: AgentCatalogSession;
	/** Runtimes removed from their own page in this opening, where the build cannot leave a page. */
	private readonly removedRuntimes = new Map<string, string>();
	/** The pending redraw after a host is typed into a runtime with no name (its Name placeholder). */
	private hostRedraw: number | null = null;

	constructor(app: App, plugin: HerdrPlugin, connection: ConnectionStatusSource) {
		super(app, plugin);
		this.plugin = plugin;
		this.connection = connection;
		this.catalog = new AgentCatalogSession({
			settings: () => plugin.settings,
			probe: (runtimeId) => plugin.agentCatalogs.cachedProbeFor(runtimeId),
			refresh: (runtimeId, again) => plugin.agentCatalogs.refresh(runtimeId, again),
			nativeReachable: (runtime) => plugin.endpoints.nativeReachable(runtime),
			managedCodex: (runtime) => plugin.endpoints.managedCodex(runtime),
			newMachineProbes: () => plugin.newMachineProbes(),
			write: (key, value) => this.setControlValue(key, value),
			saved: async () => {
				await plugin.saveSettings();
				plugin.refreshAgentList();
			},
			confirm: (text) => new ConfirmModal(this.app, { ...text, warning: true }).ask(),
			update: () => this.update(),
			openPage: (path) => this.openPage(path),
			canOpenPages: () => this.pageOpener() !== null,
		});
	}

	getSettingDefinitions(): SettingDefinitionItem[] {
		return settingDefinitions(
			() => this.plugin.settings,
			this.runtimesHost(this.listCallbacks()),
			this.catalog,
			voicePage(this.app, () => this.update()),
		);
	}

	getControlValue(key: string): unknown {
		if (isCatalogKey(key)) return readCatalogSetting(this.plugin.settings, key);
		return readSetting(this.plugin.settings, key);
	}

	async setControlValue(key: string, value: unknown): Promise<void> {
		if (isCatalogKey(key)) {
			// A catalog value shows in its row's line and on its page's entry,
			// so the definitions are read again; a field being typed in is kept.
			if (await writeCatalogSetting(this.plugin.settings, key, value, this.plugin)) this.update();
			return;
		}
		await writeSetting(this.plugin.settings, key, value, this.plugin);
		const runtime = parseRuntimeKey(key);
		if (!runtime) return;
		for (const listener of [...this.runtimeWrites]) listener(runtime.id, runtime.field);
		if (redrawsPage(runtime.field)) this.update();
		else if (runtime.field === 'host' && runtimeById(this.plugin.settings, runtime.id)?.name.trim() === '') {
			this.redrawAfterTyping();
		}
	}

	/**
	 * Closing the settings ends this opening: its machine probes, the pages
	 * of what was removed. Obsidian calls `hide()` also when it re-opens the
	 * tab to show one of its pages (`openPagePath`, which the tab uses after
	 * adding or removing), and then makes the tab the active one again at
	 * once, so the opening ends only if, a microtask later, the tab is no
	 * longer the settings modal's active one. That field is private: where it
	 * cannot be read, the opening ends, as a real close would.
	 */
	hide(): void {
		super.hide();
		void Promise.resolve().then(() => {
			if (!this.stillShown()) this.endOpening();
		});
	}

	/** Whether the settings modal still shows this tab; false where that cannot be told. */
	private stillShown(): boolean {
		const modal = (this.app as unknown as { setting?: unknown }).setting;
		if (typeof modal !== 'object' || modal === null || !('activeTab' in modal)) return false;
		return modal.activeTab === this;
	}

	private endOpening(): void {
		this.catalog.end();
		this.removedRuntimes.clear();
		if (this.hostRedraw !== null) window.clearTimeout(this.hostRedraw);
		this.hostRedraw = null;
	}

	/**
	 * A runtime with no name is named after its host, and its Name field shows
	 * that name as its placeholder, which is read when the row is drawn. So a
	 * host typed into such a runtime redraws the page once typing pauses; the
	 * field typed in keeps its focus and value through it.
	 */
	private redrawAfterTyping(): void {
		if (this.hostRedraw !== null) window.clearTimeout(this.hostRedraw);
		this.hostRedraw = window.setTimeout(() => {
			this.hostRedraw = null;
			this.update();
		}, HOST_REDRAW_MS);
	}

	/** What a runtime page's default agent is handed (issue #125). */
	private listCallbacks(): ListCallbacks {
		const { plugin } = this;
		return {
			save: () => plugin.saveSettings(),
			refreshAgentList: () => plugin.refreshAgentList(),
			nativeReachable: (runtime) => plugin.endpoints.nativeReachable(runtime),
			managedCodex: (runtime) => plugin.endpoints.managedCodex(runtime),
			agents: {
				probe: (runtimeId) => plugin.agentCatalogs.cachedProbeFor(runtimeId),
			},
		};
	}

	/** What the Runtimes page is handed (#178). */
	private runtimesHost(lists: ListCallbacks): RuntimesHost {
		const { plugin } = this;
		return {
			kindUnavailable: (kind) => plugin.endpoints.kindUnavailable(kind),
			vaultPath: () => plugin.vaultPath(),
			activate: (id) => plugin.switchRuntime(id),
			save: () => plugin.saveSettings(),
			refreshRuntimes: () => plugin.refreshRuntimes(),
			confirm: (text) => new ConfirmModal(this.app, { ...text, warning: true }).ask(),
			update: () => this.update(),
			openPage: (path) => this.openPage(path),
			canOpenPages: this.pageOpener() !== null,
			removed: this.removedRuntimes,
			connection: this.connection,
			onRuntimeWrite: (listener) => {
				this.runtimeWrites.add(listener);
				return () => {
					this.runtimeWrites.delete(listener);
				};
			},
			managedStarts: {
				unfinished: (id) =>
					managedAgentsOf(plugin.endpoints.session(id)?.scope)
						?.bindings()
						.unfinished.map((start) => start.address) ?? [],
				remove: async (id, address) =>
					(await managedAgentsOf(plugin.endpoints.session(id)?.scope)?.bootstrap.removeUnfinished(address)) ?? false,
			},
			sessionHook: {
				status: () => plugin.sessionHookStatus(),
				review: (onDone) => plugin.openSessionHook(onDone),
			},
			drawDefaultAgent: (el, runtime) => buildDefaultAgentSetting(el, runtime, plugin.settings, lists),
			openPhoneAccess: (id) => plugin.openRelaySetup(id),
			remoteVault: {
				state: (runtime) => plugin.remoteVaults.state(runtime),
				search: (id) => plugin.searchRemoteVault(id),
				// Through the one write path, so it saves and reconnects like typing it.
				pin: async (id, path) => {
					await this.setControlValue(runtimeKey(id, 'remoteVaultPath'), path);
					this.update();
				},
			},
		};
	}

	/**
	 * Opens one of this tab's pages by its path. Obsidian 1.13 has no public
	 * call for it; its settings modal's `openPagePath(tabId, path)` is what
	 * its own search results use (`docs/architecture.md`, "The settings tab").
	 * Where a build lacks it, the page stays as it is and the user opens the
	 * row by hand.
	 */
	private openPage(path: string[]): void {
		this.pageOpener()?.(path);
	}

	/** The settings modal's `openPagePath` for this tab, or null where the build has none. */
	private pageOpener(): ((path: string[]) => void) | null {
		const modal = (this.app as unknown as { setting?: { openPagePath?: (tabId: string, path: string[]) => unknown } })
			.setting;
		if (!modal || typeof modal.openPagePath !== 'function') return null;
		return (path) => {
			modal.openPagePath?.(this.plugin.manifest.id, path);
		};
	}
}
