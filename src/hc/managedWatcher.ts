/**
 * herdr-core's session watcher with managed Codex agents laid over it (spec
 * 0.12.0, §6.1, §6.4, §9.4): a pane that is a verified binding's row, or
 * this client's uncommitted start, reads as its thread; every other pane as
 * the watcher under it has it, unchanged.
 *
 * For a managed pane:
 *
 * - **Thread** (`PaneSnapshot.thread`): the binding and its thread, keyed
 *   `c:<binding>:<thread>`; the session model reads it from the
 *   connection's thread source, never from a transcript.
 * - **Status** (§9.4): the thread's while a link is open, else hc's for the
 *   TUI; reported only when the value moves (CLAUDE.md).
 * - **Answered by protocol only**: nothing reads or types on the TUI's
 *   screen to answer it (§10.2).
 * - **Native view** is available; a Codex terminal that is no managed agent
 *   here says why (§6.1, "the gate per pane"), which is also what a tab
 *   restored with `view: 'native'` reads, and stays a terminal.
 */

import type { AgentStatus } from '../herdr/types.gen';
import type { BlockKind, PaneGlance, PaneSnapshot, SessionWatcher, Unsubscribe } from '../native/sessionWatcher';
import type { HcManagedAgents } from './managedAgents';
import { cwdOf } from './model';
import type { HcWatchScope } from './sessionWatcher';

const MANAGED_AGENT = 'codex';

export function managedSessionWatcher(base: SessionWatcher, scope: HcWatchScope, agents: HcManagedAgents): SessionWatcher {
	/** Addresses that were managed, or Codex, at some point: their changes are told. */
	const known = new Set<string>();

	const managed = (address: string): boolean => {
		const pane = agents.pane(address) !== null;
		if (pane) known.add(address);
		return pane;
	};

	/** The pane's status as hc has it, for when no link is open. */
	const hcStatus = (address: string, role: 'tui' | 'server' | 'start'): AgentStatus => {
		if (role !== 'tui') return 'idle';
		return base.snapshot(address)?.agentStatus ?? 'unknown';
	};

	const snapshot = (paneId: string): PaneSnapshot | null => {
		const pane = agents.pane(paneId);
		if (!pane) return base.snapshot(paneId);
		known.add(paneId);
		const { agent } = pane;
		const status = agent.status(hcStatus(paneId, pane.role));
		const facts = agent.conversation?.facts();
		const blockKind: BlockKind | undefined =
			status === 'blocked' ? (facts?.waiting === 'input' ? 'question' : 'permission') : undefined;
		const terminal = scope.terminal(paneId);
		const thread = agents.threadOf(paneId);
		return {
			paneId,
			cwd: terminal ? cwdOf(terminal) : agents.placementOf(agent.binding).cwd,
			agent: MANAGED_AGENT,
			agentSession: agent.binding.session.sessionId,
			agentStatus: status,
			...(blockKind ? { blockKind } : {}),
			answeredByProtocol: true,
			...(thread ? { thread } : {}),
		};
	};

	const unavailable = (paneId: string): string | null =>
		managed(paneId) ? null : (agents.unavailable(paneId) ?? base.unavailable?.(paneId) ?? null);

	/**
	 * Calls `handler` with every managed (or formerly managed) address whose
	 * `key` moved, after each record the scope took in and each change the
	 * agents report.
	 */
	const onOverlayKey = (key: (address: string) => string, handler: (address: string) => void): Unsubscribe => {
		const last = new Map<string, string>();
		const check = (address: string): void => {
			if (!known.has(address) && !managed(address)) return;
			const next = key(address);
			if (last.get(address) === next) return;
			last.set(address, next);
			handler(address);
		};
		const all = (): void => {
			for (const binding of agents.bindings().bindings) {
				if (binding.tui) managed(binding.tui);
				managed(binding.server);
			}
			for (const address of new Set([...known, ...last.keys()])) check(address);
		};
		const offScope = scope.onIngested((address) => {
			if (address !== null) check(address);
			all();
		});
		const offAgents = agents.onChange((address) => check(address));
		return () => {
			offScope();
			offAgents();
		};
	};

	return {
		snapshot,
		...(base.glance
			? {
					glance(paneId: string): PaneGlance | null {
						const pane = agents.pane(paneId);
						if (!pane) return base.glance?.(paneId) ?? null;
						const full = snapshot(paneId);
						return {
							paneId,
							cwd: full?.cwd ?? '',
							agent: MANAGED_AGENT,
							agentSession: pane.agent.binding.session.sessionId,
							agentStatus: full?.agentStatus ?? 'unknown',
							answeredByProtocol: true,
						};
					},
				}
			: {}),
		onSession(handler): Unsubscribe {
			const offBase = base.onSession((address, session, path) => {
				if (!managed(address)) handler(address, session, path);
			});
			const offOverlay = onOverlayKey(
				(address) => `${agents.threadOf(address)?.key ?? ''}`,
				(address) => {
					const pane = snapshot(address);
					handler(address, pane?.agentSession ?? '', pane?.transcriptPath);
				},
			);
			return () => {
				offBase();
				offOverlay();
			};
		},
		onStatus(handler): Unsubscribe {
			const offBase = base.onStatus((address, status, kind) => {
				if (!managed(address)) handler(address, status, kind);
			});
			const offOverlay = onOverlayKey(
				(address) => {
					const pane = snapshot(address);
					return `${pane?.agentStatus ?? ''}\n${pane?.blockKind ?? ''}`;
				},
				(address) => {
					const pane = snapshot(address);
					if (pane) handler(address, pane.agentStatus, pane.blockKind);
				},
			);
			return () => {
				offBase();
				offOverlay();
			};
		},
		onMembership(handler): Unsubscribe {
			const offBase = base.onMembership(handler);
			// A managed pane the scope's rows do not hold (an uncommitted start, the
			// App Server standing for its row) joins and leaves with its binding.
			const offOverlay = onOverlayKey((address) => (agents.pane(address) ? 'managed' : ''), handler);
			return () => {
				offBase();
				offOverlay();
			};
		},
		...(base.onSessionInfo ? { onSessionInfo: base.onSessionInfo.bind(base) } : {}),
		unavailable,
		onAvailability(handler): Unsubscribe {
			const offBase = base.onAvailability?.((address) => {
				if (!managed(address)) handler(address);
			});
			const offOverlay = onOverlayKey((address) => unavailable(address) ?? '', handler);
			// A Codex terminal that never was managed: its reason is ours, not the base's.
			const offCodex = scope.onIngested((address) => {
				if (address === null) return;
				const terminal = scope.terminal(address);
				if (terminal && agents.unavailable(address)) known.add(address);
			});
			return () => {
				offBase?.();
				offOverlay();
				offCodex();
			};
		},
		...(base.looking ? { looking: base.looking.bind(base) } : {}),
		...(base.follow ? { follow: base.follow.bind(base) } : {}),
	};
}
