/**
 * herdr-core's session watcher with controlled Claude agents laid over it
 * (ADR-0021, #216): for a terminal running Claude in stream-json mode behind
 * the wrapper, the native view reads what the `claude` kind's watcher would
 * give it (`../claude/sessionWatcher.ts`); every other terminal reads as
 * `./sessionWatcher.ts` has it, unchanged.
 *
 * For a controlled terminal:
 *
 * - **Session.** The stream's own word (`system:init`, after a `/clear`
 *   too), else the Claude hook's label, else the session the terminal was
 *   last labelled with (`gjetr.stream`, `../hc/controlled.ts`,
 *   `currentControlledSession`). The transcript path is the hook's label
 *   when it names that session; its pid is Claude's, never the foreground's
 *   (the wrapper's `sh`), so the hook watcher's foreground rule (ADR-0006)
 *   does not apply. Without such a label the format finds the transcript
 *   from cwd and session under this machine's home, which is right only for
 *   a runtime on this machine (`localTranscripts`). The hook never labels a
 *   controlled terminal on a POSIX host, since the wrapper takes Claude off
 *   the tty, so anywhere else the core's machine is asked where it is
 *   (`./controlledTranscript.ts`); where it cannot tell, the view says why
 *   it cannot show the agent, as it does for a TUI pane with no label.
 * - **Answered by protocol only** (`PaneSnapshot.answeredByProtocol`): the
 *   waiting card never reads or answers the screen, which is JSON, and shows
 *   a neutral card between hc's `blocked` and the request's own line.
 * - **Status** is hc's, from the wrapper's OSC 7501 reports, except that a
 *   request the stream holds reads as `blocked` with that request at once,
 *   which the waiting card answers by protocol (`PaneSnapshot.request`),
 *   never with keys on the screen (ADR-0009 is for TUI panes).
 * - **Session settings** (#160) are the stream's: model, mode, window.
 * - **Native view** is always available: the screen is JSON, the transcript
 *   is the content (ADR-0003).
 *
 * A session model following the pane holds its agent ({@link
 * SessionWatcher.follow}), which attaches; the last model let go detaches,
 * and so does the terminal leaving the scope, finishing, or being switched
 * to Claude's TUI. When hc's status leaves `blocked` while a request is
 * still held, the agent reads the tail again to learn whether another client
 * answered it (`../claude/controlledAgent.ts`).
 */

import type { AgentStatus } from '../herdr/types.gen';
import type { BlockKind, PaneGlance, PaneSnapshot, SessionWatcher, Unsubscribe } from '../native/sessionWatcher';
import { sessionLabelOf } from '../sessionHook/label';
import { isControlledTerminal, type ControlledHold, type HcControlledAgents } from './controlledAgents';
import { currentControlledSession } from './controlled';
import type { HcTerminal } from './model';
import { NATIVE_NO_LABEL_REASON, type HcWatchScope } from './sessionWatcher';

/** The agent a controlled terminal runs (ADR-0021: Claude only). */
const CONTROLLED_AGENT = 'claude';

interface Follower {
	count: number;
	hold: ControlledHold | null;
}

export interface ControlledWatcherOptions {
	/**
	 * Whether the agents run on this machine, so a transcript with no hook
	 * label is found under this machine's home. False for SSH, WSL and the
	 * phone, where only the label names it.
	 */
	localTranscripts?: boolean;
}

/** The session a controlled terminal is on now: the stream's word, the hook's label, or `gjetr.stream`. */
function sessionOf(terminal: HcTerminal, live: string | undefined): string {
	return currentControlledSession(terminal, live) ?? '';
}

export function controlledSessionWatcher(
	base: SessionWatcher,
	scope: HcWatchScope,
	agents: HcControlledAgents,
	options: ControlledWatcherOptions = {},
): SessionWatcher {
	const localTranscripts = options.localTranscripts === true;
	const followers = new Map<string, Follower>();
	/** Whether hc said `blocked` for each terminal with an agent, as last seen. */
	const blocked = new Map<string, boolean>();
	/** Terminals that ran a controlled agent while watched: their leaving is told too. */
	const known = new Set<string>();

	const controlled = (address: string): boolean => isControlledTerminal(scope.terminal(address));

	const ensureHold = (address: string): void => {
		const follower = followers.get(address);
		if (!follower || follower.hold) return;
		follower.hold = agents.hold(address);
	};

	const letGo = (address: string): void => {
		const follower = followers.get(address);
		follower?.hold?.release();
		if (follower) follower.hold = null;
		agents.forget(address);
	};

	/** Keeps the agents in step with the terminals: attach for a follower, let go of what left. */
	const track = (address: string): void => {
		const terminal = scope.terminal(address);
		if (!isControlledTerminal(terminal)) {
			blocked.delete(address);
			if (agents.get(address) || followers.get(address)?.hold) letGo(address);
			return;
		}
		known.add(address);
		ensureHold(address);
		const agent = agents.get(address);
		const now = terminal?.status?.state === 'blocked';
		if (blocked.get(address) === true && !now) agent?.statusLeftBlocked();
		if (agent) blocked.set(address, now);
		else blocked.delete(address);
	};

	scope.onIngested((address) => {
		if (address !== null) {
			track(address);
			return;
		}
		const addresses = new Set([...followers.keys(), ...agents.addresses(), ...known]);
		for (const terminal of scope.terminals()) if (isControlledTerminal(terminal)) addresses.add(terminal.address);
		for (const each of addresses) track(each);
	});
	agents.on((address, change) => {
		// The agent went (exited, or let go of): a follower attaches again on the next record that allows it.
		if (change !== 'ended') return;
		const follower = followers.get(address);
		if (follower) follower.hold = null;
		blocked.delete(address);
	});

	const snapshot = (paneId: string): PaneSnapshot | null => {
		const pane = base.snapshot(paneId);
		const terminal = scope.terminal(paneId);
		if (!pane || !terminal || !isControlledTerminal(terminal)) return pane;
		const agent = agents.get(paneId);
		const session = sessionOf(terminal, agent?.sessionId);
		const label = sessionLabelOf(terminal.labels);
		// The hook's label when it names the session; on another machine, else where its core says.
		const transcriptPath =
			label && label.sessionId === session ? label.transcriptPath : localTranscripts ? null : agents.transcriptPath(paneId, session);
		const request = agent?.request ?? null;
		const status: AgentStatus = request ? 'blocked' : pane.agentStatus;
		const blockKind: BlockKind | undefined = request
			? request.kind === 'question'
				? 'question'
				: 'permission'
			: status === 'blocked'
				? pane.blockKind
				: undefined;
		const info = agent?.info;
		return {
			paneId,
			cwd: pane.cwd,
			agent: CONTROLLED_AGENT,
			agentSession: session,
			...(transcriptPath ? { transcriptPath } : {}),
			agentStatus: status,
			...(blockKind ? { blockKind } : {}),
			...(request ? { request } : {}),
			...(info && Object.keys(info).length > 0 ? { sessionInfo: info } : {}),
			answeredByProtocol: true,
		};
	};

	/**
	 * Why a controlled terminal cannot be shown, or null: only when its
	 * transcript cannot be found, which is on another machine with no hook
	 * label naming the session and a core that cannot tell where it is
	 * (#216 review). The cards and the prompt box work without it, but a
	 * view with no conversation and no word on why reads as broken.
	 */
	const controlledUnavailable = (paneId: string): string | null => {
		const terminal = scope.terminal(paneId);
		if (!terminal || !isControlledTerminal(terminal) || localTranscripts) return null;
		const session = sessionOf(terminal, agents.get(paneId)?.sessionId);
		return agents.transcriptPath(paneId, session) ? null : NATIVE_NO_LABEL_REASON;
	};

	/**
	 * Calls `handler` with every controlled (or formerly controlled) terminal
	 * whose `key` of its snapshot moved, after each record the scope took in
	 * and each change an agent reported.
	 */
	const onOverlayKey = (key: (pane: PaneSnapshot | null) => string, handler: (address: string) => void): Unsubscribe => {
		const last = new Map<string, string>();
		const check = (address: string): void => {
			if (!known.has(address) && !controlled(address)) return;
			const next = key(snapshot(address));
			if (last.get(address) === next) return;
			last.set(address, next);
			handler(address);
		};
		const offScope = scope.onIngested((address) => {
			if (address !== null) check(address);
			else for (const each of new Set([...known, ...last.keys()])) check(each);
		});
		const offAgents = agents.on((address) => check(address));
		// A transcript's place found on the core's machine moves what every controlled terminal shows.
		const offPlaces = agents.transcripts?.onChange(() => {
			for (const each of new Set([...known, ...last.keys()])) check(each);
		});
		return () => {
			offScope();
			offAgents();
			offPlaces?.();
		};
	};

	return {
		snapshot,
		...(base.glance
			? {
					glance(paneId: string): PaneGlance | null {
						const glance = base.glance?.(paneId) ?? null;
						const terminal = scope.terminal(paneId);
						if (!glance || !isControlledTerminal(terminal)) return glance;
						const session = terminal ? sessionOf(terminal, agents.get(paneId)?.sessionId) : '';
						// What runs is Claude behind the wrapper, whose screen is JSON: nothing to read there.
						const { blockMessage: _screenWords, ...rest } = glance;
						return { ...rest, agent: CONTROLLED_AGENT, agentSession: session, answeredByProtocol: true };
					},
				}
			: {}),
		onSession(handler): Unsubscribe {
			const offBase = base.onSession((address, session, path) => {
				if (!controlled(address)) handler(address, session, path);
			});
			const offOverlay = onOverlayKey(
				(pane) => `${pane?.agentSession ?? ''}\n${pane?.transcriptPath ?? ''}`,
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
				if (!controlled(address)) handler(address, status, kind);
			});
			const offOverlay = onOverlayKey(
				(pane) => `${pane?.agentStatus ?? ''}\n${pane?.blockKind ?? ''}\n${pane?.request?.id ?? ''}`,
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
		onMembership: (handler) => base.onMembership(handler),
		onSessionInfo(handler): Unsubscribe {
			const offBase = base.onSessionInfo?.((address) => handler(address));
			const offAgents = agents.on((address, change) => {
				if (change === 'info' || change === 'ended') handler(address);
			});
			return () => {
				offBase?.();
				offAgents();
			};
		},
		unavailable(paneId: string): string | null {
			return controlled(paneId) ? controlledUnavailable(paneId) : (base.unavailable?.(paneId) ?? null);
		},
		onAvailability(handler): Unsubscribe {
			const offBase = base.onAvailability?.((address) => {
				if (!controlled(address)) handler(address);
			});
			// Every controlled (or formerly controlled) terminal whose answer moved,
			// a terminal that stopped being one included: the base's then speaks for it.
			const offOverlay = onOverlayKey(
				(pane) => (pane ? (controlledUnavailable(pane.paneId) ?? '') : ''),
				(address) => handler(address),
			);
			return () => {
				offBase?.();
				offOverlay();
			};
		},
		...(base.looking ? { looking: base.looking.bind(base) } : {}),
		follow(paneId: string): Unsubscribe {
			let follower = followers.get(paneId);
			if (!follower) {
				follower = { count: 0, hold: null };
				followers.set(paneId, follower);
			}
			follower.count++;
			if (controlled(paneId)) {
				known.add(paneId);
				ensureHold(paneId);
			}
			const held = follower;
			let live = true;
			return () => {
				if (!live) return;
				live = false;
				held.count--;
				if (held.count > 0) return;
				held.hold?.release();
				held.hold = null;
				if (followers.get(paneId) === held) followers.delete(paneId);
			};
		},
	};
}
