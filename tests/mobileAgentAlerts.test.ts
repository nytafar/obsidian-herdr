/**
 * Notices and the badge on mobile (survey backlog item 1): desktop's
 * notifier over the mobile scope, muted only for the agent whose tab is in
 * front, and the count the navigation bar's button shows.
 */
import { describe, expect, it } from 'vitest';
import { AgentAlerts, agentBadge, type AlertScope } from '../src/mobile/agentAlerts';
import { drawBadge } from '../src/mobile/navbarButton';
import { DEBOUNCE_MS } from '../src/notify';
import type { PaneState, ScopeEventMap } from '../src/herdr/scope';
import type { AgentStatus } from '../src/herdr/types.gen';
import { DEFAULT_SETTINGS, type NotificationSettings } from '../src/settings';
import { FakeElement } from './fixtures/dom';

function pane(paneId: string, status: AgentStatus, name = ''): PaneState {
	return {
		paneId,
		workspaceId: 's1',
		tabId: '',
		agent: 'claude',
		name,
		agentStatus: status,
		title: '',
		label: '',
		cwd: '/home/lasse/hvelv',
		focused: false,
		tokens: {},
		statusChangedSeq: 0,
	};
}

type Handler = (...args: never[]) => void;

/** A scope that only emits what the test says. */
class FakeScope implements AlertScope {
	private readonly handlers = new Map<string, Set<Handler>>();
	on<K extends keyof ScopeEventMap>(type: K, handler: (...args: ScopeEventMap[K]) => void): () => void {
		let set = this.handlers.get(type);
		if (!set) {
			set = new Set();
			this.handlers.set(type, set);
		}
		const own = set;
		own.add(handler as unknown as Handler);
		return () => {
			own.delete(handler as unknown as Handler);
		};
	}
	emit<K extends keyof ScopeEventMap>(type: K, ...args: ScopeEventMap[K]): void {
		for (const handler of this.handlers.get(type) ?? []) {
			(handler as unknown as (...rest: ScopeEventMap[K]) => void)(...args);
		}
	}
	get listeners(): number {
		let count = 0;
		for (const set of this.handlers.values()) count += set.size;
		return count;
	}
}

function harness(settings: NotificationSettings = DEFAULT_SETTINGS.notifications) {
	const clock = { now: 1000 };
	const front = { paneId: '' };
	const notices: { message: string; tap: () => void }[] = [];
	const opened: string[] = [];
	const alerts = new AgentAlerts({
		settings: () => settings,
		inFront: (paneId) => paneId === front.paneId,
		showNotice: (message, onTap) => notices.push({ message, tap: onTap }),
		openAgent: (paneId) => opened.push(paneId),
		now: () => clock.now,
	});
	return { alerts, clock, front, notices, opened };
}

describe('AgentAlerts', () => {
	it('says when an agent blocks or is done, and a tap opens it', () => {
		const h = harness();
		const scope = new FakeScope();
		h.alerts.watch(scope, 'r1');
		scope.emit('changed', 't1', pane('t1', 'working', 'notes'), pane('t1', 'blocked', 'notes'));
		scope.emit('changed', 't2', pane('t2', 'working', 'docs'), pane('t2', 'done', 'docs'));
		expect(h.notices.map((n) => n.message)).toEqual(['Gjetr: notes needs you', 'Gjetr: docs is done']);
		h.notices[0]?.tap();
		expect(h.opened).toEqual(['t1']);
	});

	it('says nothing for the agent whose tab is in front', () => {
		const h = harness();
		const scope = new FakeScope();
		h.alerts.watch(scope, 'r1');
		h.front.paneId = 't1';
		scope.emit('changed', 't1', pane('t1', 'working'), pane('t1', 'blocked'));
		expect(h.notices).toEqual([]);
		scope.emit('changed', 't2', pane('t2', 'working'), pane('t2', 'blocked'));
		expect(h.notices).toHaveLength(1);
	});

	it('ignores other transitions, and an agent that flaps', () => {
		const h = harness();
		const scope = new FakeScope();
		h.alerts.watch(scope, 'r1');
		scope.emit('changed', 't1', pane('t1', 'idle'), pane('t1', 'working'));
		scope.emit('changed', 't1', pane('t1', 'working'), pane('t1', 'blocked'));
		scope.emit('changed', 't1', pane('t1', 'blocked'), pane('t1', 'working'));
		scope.emit('changed', 't1', pane('t1', 'working'), pane('t1', 'blocked'));
		expect(h.notices).toHaveLength(1);
		h.clock.now += DEBOUNCE_MS;
		scope.emit('changed', 't1', pane('t1', 'working'), pane('t1', 'blocked'));
		expect(h.notices).toHaveLength(2);
	});

	it('follows the synced notice toggles', () => {
		const settings: NotificationSettings = {
			...DEFAULT_SETTINGS.notifications,
			done: { notice: false, os: true },
		};
		const h = harness(settings);
		const scope = new FakeScope();
		h.alerts.watch(scope, 'r1');
		scope.emit('changed', 't1', pane('t1', 'working'), pane('t1', 'done'));
		expect(h.notices).toEqual([]);
	});

	it('lets go of the old scope when it watches a new one, and on stop', () => {
		const h = harness();
		const first = new FakeScope();
		const second = new FakeScope();
		h.alerts.watch(first, 'r1');
		h.alerts.watch(second, 'r2');
		expect(first.listeners).toBe(0);
		first.emit('changed', 't1', pane('t1', 'working'), pane('t1', 'blocked'));
		expect(h.notices).toEqual([]);
		h.alerts.stop();
		expect(second.listeners).toBe(0);
	});
});

describe('agentBadge', () => {
	it('counts blocked and done, and says which', () => {
		const badge = agentBadge([pane('a', 'blocked'), pane('b', 'done'), pane('c', 'done'), pane('d', 'idle')]);
		expect(badge).toEqual({ count: 3, blocked: true, label: 'Show agents: 1 blocked, 2 done' });
	});

	it('is nothing when no agent wants the user', () => {
		expect(agentBadge([pane('a', 'working'), pane('b', 'idle')])).toEqual({
			count: 0,
			blocked: false,
			label: 'Show agents',
		});
	});

	it('draws the count on the icon and takes it away again', () => {
		const icon = new FakeElement('span');
		const el = icon as unknown as HTMLElement;
		drawBadge(el, agentBadge([pane('a', 'done')]));
		const badge = icon.find('herdr-navbar-agents-badge');
		expect(badge.textContent).toBe('1');
		expect(badge.hasClass('is-blocked')).toBe(false);
		expect(icon.getAttribute('aria-label')).toBe('Show agents: 1 done');
		drawBadge(el, agentBadge([pane('a', 'blocked'), pane('b', 'done')]));
		expect(badge.textContent).toBe('2');
		expect(badge.hasClass('is-blocked')).toBe(true);
		drawBadge(el, agentBadge([]));
		expect(icon.children).toHaveLength(0);
		expect(icon.getAttribute('aria-label')).toBe('Show agents');
	});
});
