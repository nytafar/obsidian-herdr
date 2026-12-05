/**
 * A fake of what `agentListHost` is built from: a list runtime whose
 * endpoint, state and session a test moves, and plugin services that record
 * what they were asked. Every call lands in `calls`, in order.
 */

import type { AgentListDeps, AgentListRuntime } from '../../src/views/agentListHost';
import { endpointOf, type Endpoint } from '../../src/connection';
import type { PaneState } from '../../src/herdr/scope';
import type { ResolvedSession } from '../../src/runtime/endpoints';
import type { RuntimeActions, RuntimeCapabilities } from '../../src/runtime/kind';
import { defaultLocalRuntime, type RuntimeConfig } from '../../src/runtimes';
import { DEFAULT_SETTINGS, type ConnectionState, type HerdrSettings } from '../../src/settings';
import type { GetStartedFlow } from '../../src/getStarted/flow';

export function pane(paneId: string, extra: Partial<PaneState> = {}): PaneState {
	return {
		paneId,
		workspaceId: 'space-1',
		tabId: 'tab-1',
		agent: 'claude',
		name: `agent-${paneId}`,
		agentStatus: 'idle',
		title: '',
		label: '',
		cwd: '/vault',
		focused: false,
		tokens: {},
		statusChangedSeq: 0,
		...extra,
	};
}

type ScopeEvent = 'added' | 'removed' | 'changed' | 'workspaceResolved';

/** A published connection's scope and labels, with listeners a test can fire. */
export class FakeSession {
	panes: PaneState[];
	workspaceId: string | null;
	readonly listeners = new Map<ScopeEvent, Set<(...args: unknown[]) => void>>();
	readonly labelListeners = new Set<() => void>();
	readonly ensured: (string | undefined)[] = [];
	labels = new Map<string, string>();

	/** As the resolver hands it out: one object per connection generation. */
	readonly session: ResolvedSession;

	constructor(panes: PaneState[] = [], workspaceId: string | null = 'space-1') {
		this.panes = panes;
		this.workspaceId = workspaceId;
		const scope = {
			list: () => this.panes,
			get: (id: string) => this.panes.find((row) => row.paneId === id),
			on: (type: ScopeEvent, listener: (...args: unknown[]) => void) => {
				const set = this.listeners.get(type) ?? new Set();
				set.add(listener);
				this.listeners.set(type, set);
				return () => set.delete(listener);
			},
		};
		// Read per call, as a scope's is: a test resolves the workspace later.
		Object.defineProperty(scope, 'workspaceId', { get: () => this.workspaceId, enumerable: true });
		this.session = {
			scope,
			tabLabels: {
				labels: () => this.labels,
				ensure: (tabId?: string) => this.ensured.push(tabId),
				subscribe: (listener: () => void) => {
					this.labelListeners.add(listener);
					return () => this.labelListeners.delete(listener);
				},
			},
		} as unknown as ResolvedSession;
	}

	emit(type: ScopeEvent, ...args: unknown[]): void {
		for (const listener of this.listeners.get(type) ?? []) listener(...args);
	}

	/** How many scope and label listeners are bound now. */
	bound(): number {
		let count = this.labelListeners.size;
		for (const set of this.listeners.values()) count += set.size;
		return count;
	}
}
export function fakeSession(panes: PaneState[] = [], workspaceId: string | null = 'space-1'): FakeSession {
	return new FakeSession(panes, workspaceId);
}

/** A list runtime a test moves: its endpoint, state, session and capabilities. */
export interface FakeListRuntime extends AgentListRuntime {
	endpoint: Endpoint;
	state: ConnectionState;
	live: FakeSession | null;
	can: Partial<RuntimeCapabilities>;
	pins: string[];
	ready: boolean;
	/** Fires the scope-replaced listeners, as a reconnect or switch does. */
	replace(): void;
	replacedListeners: Set<() => void>;
}

export interface FakeListDeps extends AgentListDeps {
	runtime: FakeListRuntime;
	settingsValue: HerdrSettings;
	calls: string[];
	notices: string[];
}

export function fakeListDeps(runtimeConfig: RuntimeConfig = defaultLocalRuntime()): FakeListDeps {
	const calls: string[] = [];
	const notices: string[] = [];
	const settings = structuredClone(DEFAULT_SETTINGS);
	const replacedListeners = new Set<() => void>();
	const actions = {
		startAgentHere: (path: string, launch?: unknown) => {
			calls.push(launch === undefined ? `start ${path}` : `start ${path} ${JSON.stringify(launch)}`);
			return Promise.resolve(null);
		},
		resumeAgent: (paneId: string) => {
			calls.push(`resume ${paneId}`);
			return Promise.resolve();
		},
		focusPane: (paneId: string) => {
			calls.push(`focus ${paneId}`);
			return Promise.resolve(true);
		},
		renameAgent: (paneId: string, name: string) => {
			calls.push(`rename ${paneId} ${name}`);
			return Promise.resolve();
		},
		closePane: (paneId: string, endpointId: string) => {
			calls.push(`close ${paneId} on ${endpointId}`);
			return Promise.resolve(true);
		},
		forgetAgent: (paneId: string, endpointId: string) => {
			calls.push(`forget ${paneId} on ${endpointId}`);
			return Promise.resolve(true);
		},
	} as unknown as RuntimeActions;
	const runtime: FakeListRuntime = {
		endpoint: endpointOf(runtimeConfig),
		state: 'not connected',
		live: null,
		can: { startAgent: true, focus: true, resumable: false },
		pins: [],
		ready: true,
		replacedListeners,
		endpoints: {
			session: (endpointId) => (endpointId === runtime.endpoint.id ? (runtime.live?.session ?? null) : null),
			kindUnavailable: () => null,
			pinnedPaneIds: () => runtime.pins,
			isPanePinned: (_endpointId, paneId) => runtime.pins.includes(paneId),
			setPanePinned: (endpointId, paneId, pinned) => {
				calls.push(`pin ${paneId} on ${endpointId} ${pinned}`);
				return Promise.resolve(true);
			},
		},
		actions,
		capabilities: () => runtime.can as RuntimeCapabilities,
		vaultRoot: () => '/vault',
		homePath: () => '/home/me',
		switchRuntime: (id) => {
			calls.push(`switch ${id}`);
			return Promise.resolve();
		},
		scopeReady: (id) => {
			calls.push(`ready ${id}`);
			return Promise.resolve(runtime.ready);
		},
		onScopeReplaced: (listener) => {
			replacedListeners.add(listener);
			return () => replacedListeners.delete(listener);
		},
		replace: () => {
			for (const listener of [...replacedListeners]) listener();
		},
	};
	const deps: FakeListDeps = {
		runtime,
		settingsValue: settings,
		calls,
		notices,
		settings: () => settings,
		saveSettings: () => {
			calls.push('save');
			return Promise.resolve();
		},
		notice: (message) => notices.push(message),
		getStarted: {
			model: () => {
				calls.push('model');
				return {} as ReturnType<GetStartedFlow['model']>;
			},
			ensureScanned: () => calls.push('scan'),
		} as unknown as GetStartedFlow,
		showGetStarted: () => false,
		getStartedReason: () => 'why',
		catalogs: { catalog: () => Promise.resolve([]), cachedCatalog: () => [] },
		rowCache: { read: () => null },
		graduation: {
			targets: () => [{ id: 'elsewhere', label: 'Elsewhere' }] as never,
			continueIn: (paneId, endpointId, runtimeId) => {
				calls.push(`continue ${paneId} on ${endpointId} in ${runtimeId}`);
				return Promise.resolve();
			},
		},
		openTerminal: (paneId) => {
			calls.push(`open ${paneId}`);
			return Promise.resolve();
		},
		openRelaySetup: (id) => calls.push(`relay ${id}`),
		refreshLists: () => calls.push('refresh lists'),
		refreshFolderButton: () => calls.push('refresh folder button'),
	};
	return deps;
}
