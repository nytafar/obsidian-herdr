/**
 * What tells a phone's user that an agent wants them (the survey
 * `mobile-mode-survey`, backlog item 1): a notice when an agent in scope
 * blocks or finishes, which opens the agent when tapped, and the count on the
 * navigation bar's agents button.
 *
 * The decisions are desktop's (`../notify.ts`): only transitions into
 * `blocked` and `done`, a pane muted for a moment after it fired, and the
 * synced notice toggles. What a phone changes is what "already looking"
 * means: desktop mutes a pane whose terminal tab is open anywhere, a phone
 * shows one tab at a time, so only the agent whose tab is in front is muted.
 * There are no OS notifications here; those wait for a native companion.
 *
 * No Obsidian and no DOM: the host shows the notice and says what is in front.
 */
import { TransitionNotifier, type NotifyPlan } from '../notify';
import type { PaneState, ScopeEventMap, Unsubscribe } from '../herdr/scope';
import type { NotificationSettings } from '../settings';
import { countStatuses } from '../views/rowModel';

/** The scope's events the alerts follow; `HcScope` has them. */
export interface AlertScope {
	on<K extends keyof ScopeEventMap>(type: K, handler: (...args: ScopeEventMap[K]) => void): Unsubscribe;
}

export interface AgentAlertsHost {
	/** The synced notification settings, read per transition. */
	settings(): NotificationSettings;
	/** Whether this agent's session tab is the one in front, with the app in front. */
	inFront(paneId: string): boolean;
	/** Shows a notice; `onTap` opens the agent. */
	showNotice(message: string, onTap: () => void, plan: NotifyPlan): void;
	/** Opens the agent in the session tab. */
	openAgent(paneId: string): void;
	now(): number;
}

/** Desktop's notifier over one connection's scope at a time. */
export class AgentAlerts {
	private readonly notifier: TransitionNotifier;
	private offs: Unsubscribe[] = [];

	constructor(private readonly host: AgentAlertsHost) {
		this.notifier = new TransitionNotifier({
			now: () => host.now(),
			// A phone has a notice only, whatever desktop's OS toggles say.
			settings: () => {
				const settings = host.settings();
				return {
					...settings,
					blocked: { ...settings.blocked, os: false },
					done: { ...settings.done, os: false },
				};
			},
			isTerminalOpen: (paneId) => host.inFront(paneId),
			windowFocused: () => true,
			showNotice: (message, plan) => host.showNotice(message, () => host.openAgent(plan.paneId), plan),
			showOsNotification: () => undefined,
		});
	}

	/**
	 * Follows `scope`, the connection's, in place of any before it. A snapshot
	 * after a reconnect is diffed against the rows before it, so an agent that
	 * finished while the app was frozen is told about on return; the first
	 * snapshot only adds rows, which says nothing.
	 */
	watch(scope: AlertScope, endpointId: string): void {
		this.stop();
		this.notifier.reset();
		this.offs.push(
			scope.on('changed', (_paneId, prev, next) => void this.notifier.onChanged(prev, next, endpointId)),
			scope.on('removed', (pane) => this.notifier.forget(pane.paneId, endpointId)),
			scope.on('workspaceResolved', () => this.notifier.reset()),
		);
	}

	/** Stops following any scope. */
	stop(): void {
		for (const off of this.offs.splice(0)) off();
	}
}

/** What the agents button shows: how many want the user, and in words. */
export interface AgentBadge {
	/** Blocked plus done; zero shows no badge. */
	count: number;
	/** Whether any agent is blocked, which is the one that cannot wait. */
	blocked: boolean;
	/** The button's label, with the counts when there are any. */
	label: string;
}

/**
 * The badge for the agents in scope: blocked and done, as desktop's status bar
 * counts them. On herdr-core `done` is a finished turn nobody has looked at
 * yet: looking at it turns it idle, so it leaves the count.
 */
export function agentBadge(panes: readonly PaneState[]): AgentBadge {
	const { blocked, done } = countStatuses(panes);
	const parts: string[] = [];
	if (blocked > 0) parts.push(`${blocked} blocked`);
	if (done > 0) parts.push(`${done} done`);
	return {
		count: blocked + done,
		blocked: blocked > 0,
		label: parts.length > 0 ? `Show agents: ${parts.join(', ')}` : 'Show agents',
	};
}
