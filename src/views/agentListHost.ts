/**
 * What the agent list acts through (plan-deepening step 6): one narrow host
 * instead of the plugin whole, built by {@link agentListHost} from the list's
 * runtime and the few plugin services the list touches.
 *
 * - `state()` is what the list draws, decided by `agentListState.ts`.
 * - `subscribe()` follows the published scope and its tab labels across
 *   reconnects and runtime switches: a rebind draws at once, a scope event
 *   asks for the next frame.
 * - `rows` is the half of the row dispatcher's host that reaches the runtime.
 *   It refuses a ref captured on another endpoint than the one the list shows
 *   (issue #54), and acts on the ref's endpoint where an action outlives a
 *   switch (PR #89).
 * - `rows.open()` resumes a stopped row before opening its tab (ADR-0007).
 *
 * Desktop only, but imports nothing of the plugin: `main.ts` builds one.
 */

import type { GetStartedFlow } from '../getStarted/flow';
import { runGetStartedAction, type GetStartedAction } from '../getStarted/card';
import type { AgentLaunch, CatalogEntry } from '../agents/catalog';
import type { Endpoint } from '../connection';
import type { PluginEnv } from '../pluginEnv';
import type { ConnectionState, HerdrSettings } from '../settings';
import type { RuntimeActions, RuntimeCapabilities } from '../runtime/kind';
import type { EndpointResolver, ResolvedSession } from '../runtime/endpoints';
import type { GraduationTarget } from './rowMenu';
import { activeRuntimeOf, runtimeDisplayName, withLiveName } from '../runtimes';
import { agentListState, type AgentListState } from './agentListState';
import { openWhenLive, runtimeConnectionKey, type CachedList } from './rowCache';
import type { PaneRef, RowDispatchHost } from './rowDispatch';

/** What draws the list, told by {@link AgentListHost.subscribe}. */
export interface AgentListListener {
	/** The scope was bound or replaced: draw now. */
	rebound(): void;
	/** Something the rows show moved: draw on the next frame. */
	changed(): void;
}

/** What `rows.open` did with a ref. */
export type RowOpen = 'opened' | 'refused' | 'not live';

/** The half of the row dispatcher's host that reaches the runtime. */
export type AgentRows = Pick<
	RowDispatchHost,
	| 'target'
	| 'pane'
	| 'rowClick'
	| 'capabilities'
	| 'pinned'
	| 'setPinned'
	| 'focusPane'
	| 'renameAgent'
	| 'switchControlledView'
	| 'restartAgent'
	| 'closePane'
	| 'forgetAgent'
	| 'continueIn'
	| 'refreshList'
> & {
	/**
	 * Opens the pane's terminal tab, resuming a stopped row first. Refused off
	 * the list's endpoint; `not live` while the rows are still last time's.
	 */
	open(ref: PaneRef): RowOpen;
	/**
	 * Opens a row painted from the cache once its runtime is live, if the
	 * runtime still has it; says why not otherwise. True when it opened.
	 */
	openWhenLive(ref: PaneRef): Promise<boolean>;
};

/** What the agent list view uses of the plugin. */
export interface AgentListHost {
	/** Read per call: the menus and the switcher read and write it. */
	settings(): HerdrSettings;
	/**
	 * Writes a choice from the list's menus, saves it, and repaints every
	 * open list; `folder-button` also tells the explorer buttons.
	 */
	changeSettings(change: (settings: HerdrSettings) => void, effect?: 'folder-button'): Promise<void>;
	/** What the list's runtime can do. */
	capabilities(): Readonly<RuntimeCapabilities>;
	/** What to draw now, leaving out the rows in `hidden` (`rowKey`s). */
	state(hidden: ReadonlySet<string>): AgentListState;
	/**
	 * Follows the list's scope until the returned call: `rebound` at once
	 * and on every replacement, `changed` on the scope's and labels' events.
	 */
	subscribe(listener: AgentListListener): () => void;
	/** A "Get started" card was drawn: scan for the binaries, once. */
	getStartedShown(): void;
	/** One of the card's buttons. */
	getStartedAction(action: GetStartedAction): void;
	/** Starts the runtime's default agent, or `launch`, at the vault root. */
	startAgent(launch?: AgentLaunch): void;
	/** The runtime's agent catalog, after its probe. */
	catalog(): Promise<CatalogEntry[]>;
	/** The catalog as last probed; never probes. */
	cachedCatalog(): CatalogEntry[];
	switchRuntime(id: string): void;
	/** "Phone access" for the active runtime. */
	openPhoneAccess(): void;
	rows: AgentRows;
}

/** The list's runtime as the host reads it; `ListRuntime` is one. */
export interface AgentListRuntime {
	readonly endpoint: Endpoint;
	readonly endpoints: Pick<
		EndpointResolver,
		'session' | 'kindUnavailable' | 'pinnedPaneIds' | 'isPanePinned' | 'setPanePinned'
	>;
	readonly actions: RuntimeActions;
	readonly state: ConnectionState;
	capabilities(): Readonly<RuntimeCapabilities>;
	vaultRoot(): string;
	homePath(): string;
	switchRuntime(id: string): Promise<void>;
	scopeReady(runtimeId: string): Promise<boolean>;
	onScopeReplaced(listener: () => void): () => void;
}

/** What {@link agentListHost} builds the host from. */
export interface AgentListDeps extends Pick<PluginEnv, 'settings' | 'saveSettings' | 'notice'> {
	runtime: AgentListRuntime;
	getStarted: GetStartedFlow;
	/** Whether the list shows "Get started" instead of "not connected". */
	showGetStarted(): boolean;
	getStartedReason(): string;
	catalogs: { catalog(): Promise<CatalogEntry[]>; cachedCatalog(): CatalogEntry[] };
	rowCache: { read(runtimeId: string, connection?: string): CachedList | null };
	graduation: {
		targets(): GraduationTarget[];
		continueIn(paneId: string, endpointId: string, runtimeId: string): Promise<void>;
	};
	openTerminal(paneId: string): Promise<void>;
	openRelaySetup(runtimeId: string): void;
	/** Repaints every open agent list. */
	refreshLists(): void;
	/** Applies the folder hover button setting. */
	refreshFolderButton(): void;
}

/** The agent list's host over `deps`. */
export function agentListHost(deps: AgentListDeps): AgentListHost {
	const runtime = deps.runtime;
	/**
	 * The connection the list shows: the published one, whichever endpoint
	 * that is (issue #81). Scope, tab labels and endpoint in one lookup; null
	 * when nothing is connected.
	 */
	const session = (): ResolvedSession | null => runtime.endpoints.session(runtime.endpoint.id);
	// The plugin acts on the published connection, so a ref captured on
	// another endpoint must not be handed to it (issue #54). The dispatcher
	// already notices on a stale target; these just refuse to act.
	const onCurrentEndpoint = (ref: PaneRef): boolean => ref.endpointId === runtime.endpoint.id;
	// A stopped row resumes when it is opened (ADR-0007), before its tab is.
	const resumeThenOpen = (paneId: string): void => {
		void runtime.actions.resumeAgent?.(paneId);
		void deps.openTerminal(paneId);
	};

	const rows: AgentRows = {
		// The session object is per connection generation (issue #81), so a
		// rename or close confirmed after a switch or a reconnect is dropped.
		target: () => ({ endpointId: runtime.endpoint.id, connection: session() }),
		pane: (paneId) => session()?.scope.get(paneId) ?? null,
		rowClick: () => deps.settings().agentListRowClick,
		capabilities: () => {
			const can = runtime.capabilities();
			// Graduation targets only matter where rows are resumable sessions.
			return can.resumable ? { ...can, graduation: deps.graduation.targets() } : can;
		},
		pinned: (ref) => runtime.endpoints.isPanePinned(ref.endpointId, ref.paneId),
		setPinned: async (ref, pinned) => {
			await runtime.endpoints.setPanePinned(ref.endpointId, ref.paneId, pinned);
		},
		open: (ref) => {
			if (!onCurrentEndpoint(ref)) return 'refused';
			// A row painted from the cache waits for the connection.
			if (!session()?.scope.workspaceId) return 'not live';
			resumeThenOpen(ref.paneId);
			return 'opened';
		},
		openWhenLive: (ref) =>
			openWhenLive(ref, {
				ready: (endpointId) => runtime.scopeReady(endpointId),
				currentEndpoint: () => runtime.endpoint.id,
				has: (paneId) => session()?.scope.get(paneId) !== undefined,
				open: resumeThenOpen,
				notice: deps.notice,
			}),
		focusPane: (ref) => {
			if (onCurrentEndpoint(ref)) void runtime.actions.focusPane(ref.paneId);
		},
		renameAgent: async (ref, name) => {
			if (!onCurrentEndpoint(ref)) return;
			await runtime.actions.renameAgent(ref.paneId, name);
		},
		switchControlledView: async (ref, to) => {
			if (!onCurrentEndpoint(ref)) return;
			await runtime.actions.switchControlledView?.(ref.paneId, ref.endpointId, to);
		},
		restartAgent: async (ref) => {
			if (!onCurrentEndpoint(ref)) return;
			await runtime.actions.restartAgent?.(ref.paneId);
		},
		closePane: async (ref) => {
			if (!onCurrentEndpoint(ref)) return false;
			// The ref's endpoint, not the list's: the toolbar can switch runtimes
			// while the close is in flight, and the terminal leaves that go with
			// the pane are the ones on this runtime (PR #89).
			return await runtime.actions.closePane(ref.paneId, ref.endpointId);
		},
		forgetAgent: async (ref) => {
			if (!onCurrentEndpoint(ref)) return false;
			return (await runtime.actions.forgetAgent?.(ref.paneId, ref.endpointId)) ?? false;
		},
		continueIn: async (ref, runtimeId) => {
			if (!onCurrentEndpoint(ref)) return;
			await deps.graduation.continueIn(ref.paneId, ref.endpointId, runtimeId);
		},
		refreshList: () => deps.refreshLists(),
	};

	return {
		settings: () => deps.settings(),
		changeSettings: async (change, effect) => {
			change(deps.settings());
			await deps.saveSettings();
			// The explorer buttons are attached, not rendered, so they need telling.
			if (effect === 'folder-button') deps.refreshFolderButton();
			deps.refreshLists();
		},
		capabilities: () => runtime.capabilities(),
		state: (hidden) =>
			agentListState(
				{
					session,
					showGetStarted: () => deps.showGetStarted(),
					getStartedModel: () => deps.getStarted.model(),
					getStartedReason: () => deps.getStartedReason(),
					unavailable: () => runtime.endpoints.kindUnavailable(activeRuntimeOf(deps.settings()).kind),
					connecting: () => runtime.state === 'connecting',
					endpointId: () => runtime.endpoint.id,
					runtimeName: () => runtimeDisplayName(withLiveName(deps.settings(), runtime.endpoint.runtime)),
					cached: () => {
						const endpoint = runtime.endpoint;
						return deps.rowCache.read(endpoint.id, runtimeConnectionKey(endpoint.runtime));
					},
					resumable: () => runtime.capabilities().resumable,
					rowFacts: () => {
						const settings = deps.settings();
						return {
							groupBy: settings.agentListGroupBy,
							sort: settings.agentListSort,
							vaultPath: runtime.vaultRoot(),
							homePath: runtime.homePath(),
							// herdr-core keeps pins on the runtime (ADR-0005); the
							// resolver asks the right store.
							pinnedPaneIds: runtime.endpoints.pinnedPaneIds(runtime.endpoint.id),
						};
					},
				},
				hidden,
			),
		subscribe: (listener) => {
			const unbind: (() => void)[] = [];
			// Tab labels are the cache's business (issue #43): it fetches once
			// per workspace for every view on the connection, applies
			// `tab_renamed` in place, and drops answers from a connection or
			// workspace that has moved on. The list only tells it when a pane
			// brings a tab it may not have covered.
			const bind = (): void => {
				for (const off of unbind.splice(0)) off();
				const current = session();
				const scope = current?.scope;
				const labels = current?.tabLabels;
				if (scope) {
					unbind.push(
						scope.on('added', (pane) => {
							// Bounded: the cache asks once per genuinely new tab, never per repaint.
							labels?.ensure(pane.tabId);
							listener.changed();
						}),
						scope.on('removed', () => listener.changed()),
						scope.on('changed', () => listener.changed()),
						scope.on('workspaceResolved', () => listener.changed()),
					);
				}
				if (labels) {
					unbind.push(labels.subscribe(() => listener.changed()));
					labels.ensure();
				}
				listener.rebound();
			};
			bind();
			// The sidebar is usually restored before the first connect has built
			// a scope, and a plugin reload rebuilds the list before it too;
			// rebinding on replace is what turns "Not connected to herdr." into
			// rows without a manual reopen.
			const offReplaced = runtime.onScopeReplaced(bind);
			return () => {
				offReplaced();
				for (const off of unbind.splice(0)) off();
			};
		},
		getStartedShown: () => deps.getStarted.ensureScanned(),
		getStartedAction: (action) => void runGetStartedAction(deps.getStarted, action),
		startAgent: (launch) => {
			const actions = runtime.actions;
			if (launch) void actions.startAgentHere(runtime.vaultRoot(), launch);
			else void actions.startAgentHere(runtime.vaultRoot());
		},
		catalog: () => deps.catalogs.catalog(),
		cachedCatalog: () => deps.catalogs.cachedCatalog(),
		switchRuntime: (id) => void runtime.switchRuntime(id),
		openPhoneAccess: () => deps.openRelaySetup(deps.settings().activeRuntime),
		rows,
	};
}
