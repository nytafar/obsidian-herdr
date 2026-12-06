/**
 * Input ownership of managed Codex panes, as the views and the queue see it
 * (spec 0.12.0, §10.1, §21.2, §21.4): the local copy of each binding's input
 * lease, the reasons the prompt box and the queue show, the explicit switch
 * (E6), and the one gate a Gjetr terminal tab's keystrokes pass (E9).
 *
 * The local copy only draws and gates the terminal tab: every send from the
 * native view asks the core (E1, E2), in `../codex/control.ts`.
 */

import type { InputLease } from '../agentSession/inputLease';
import type { InputOwnership, InputState } from '../native/agentControls';
import { INPUT_OTHER_WINDOW, INPUT_TERMINAL, INPUT_UNKNOWN } from '../native/inputStrip';
import type { HcManagedAgents } from './managedAgents';

/** The prompt box's reasons (§10.1): who has the input, as the strip says it too. */
export { INPUT_OTHER_WINDOW, INPUT_TERMINAL, INPUT_UNKNOWN };
export const INPUT_PENDING = 'An earlier message is not confirmed.';

/** The queue's reasons for waiting (E7). */
export const QUEUE_PAUSED_TERMINAL = 'Paused: the terminal has input';
export const QUEUE_PAUSED_OTHER_WINDOW = 'Paused: another window has input';
export const QUEUE_PAUSED_UNKNOWN = 'Paused: cannot confirm who has input';

/** This client, as the lease names it. */
export interface InputClient {
	clientId: string;
	session: string;
}

/** The input state a lease's local copy gives this client; `read` false is the owner unknown (E8). */
export function inputStateOf(lease: InputLease | null, read: boolean, client: InputClient, note: string | null): InputState {
	if (!read || !lease) return { owner: 'unknown', mine: false, pending: false, note };
	return {
		owner: lease.owner,
		mine: lease.owner === 'native' && lease.holder === client.clientId,
		pending: lease.pending !== null,
		note,
	};
}

/**
 * Why the prompt box sends nothing now (§10.1), or null. A send this very
 * process has under way is no reason: the box shows it sending.
 */
export function inputBlocked(lease: InputLease | null, read: boolean, client: InputClient): string | null {
	if (!read || !lease) return INPUT_UNKNOWN;
	if (lease.owner === 'terminal') return INPUT_TERMINAL;
	if (lease.holder !== client.clientId) return INPUT_OTHER_WINDOW;
	const pending = lease.pending;
	if (!pending) return null;
	const ours = pending.by === client.clientId && pending.session === client.session && pending.state === 'sent';
	return ours ? null : INPUT_PENDING;
}

/** Why the queue waits (E7), or null when its rows may go. */
export function queuePausedBy(lease: InputLease | null, read: boolean, client: InputClient): string | null {
	if (!read || !lease) return QUEUE_PAUSED_UNKNOWN;
	if (lease.owner === 'terminal') return QUEUE_PAUSED_TERMINAL;
	if (lease.holder !== client.clientId) return QUEUE_PAUSED_OTHER_WINDOW;
	return null;
}

/**
 * E9: whether a Gjetr terminal tab's input reaches the pane. Open when the
 * local copy says the terminal has input, or nobody can say (E8): the
 * terminal is the way out that always exists.
 */
export function terminalInputOpen(lease: InputLease | null, read: boolean): boolean {
	if (!read || !lease) return true;
	return lease.owner === 'terminal';
}

/** Listeners for every connection's input changes, kept by the kind across reconnects. */
export class InputListeners {
	private readonly listeners = new Set<(paneId: string) => void>();

	on(listener: (paneId: string) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	emit(paneId: string): void {
		for (const listener of [...this.listeners]) {
			try {
				listener(paneId);
			} catch {
				// One bad listener must not stop the others.
			}
		}
	}
}

/** {@link InputOwnership} over the connection's managed agents as they are now. */
export function managedInputOwnership(agents: () => HcManagedAgents | null, listeners: InputListeners): InputOwnership {
	return {
		state: (paneId) => agents()?.inputState(paneId) ?? null,
		take: async (paneId, surface) => {
			const current = agents();
			if (!current) throw new Error(INPUT_UNKNOWN);
			await current.take(paneId, surface);
		},
		on: (listener) => listeners.on(listener),
		queuePaused: (paneId) => agents()?.queuePaused(paneId) ?? null,
	};
}
