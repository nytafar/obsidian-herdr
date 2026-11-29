/**
 * What a session tab says about the connection while it is not up (the
 * survey `mobile-mode-survey`, UX item 2). The native view keeps the
 * transcript it last read, which after a resume is an old one with no hint;
 * the strip over it says the view is not live, as the terminal's does.
 *
 * No DOM: `nativeSurface.ts` draws it.
 */
import type { HcClientState } from '../hc/client';
import type { RelayIssueLine } from './relayState';

/** The parts of the connection the strip reads. */
export interface ConnectionLook {
	state: HcClientState;
	error: Error | null;
	/** Whether this connection was ever up: a drop after that is a reconnect. */
	connectedOnce: boolean;
	/** What the relay's last close means, when it needs words of its own (`./relayState.ts`). */
	relayIssue?: RelayIssueLine | null;
}

/** The strip's words, and whether a Reconnect or a Pair again button goes with them. */
export interface TabConnectionStatus {
	text: string;
	detail: string | null;
	reconnect: boolean;
	/** A key the relay refused: only a new pairing helps, so no reconnect is offered. */
	pairAgain?: boolean;
}

/** Null while connected; else what to say. */
export function tabConnectionStatus(look: ConnectionLook): TabConnectionStatus | null {
	if (look.state === 'connected') return null;
	const issue = look.relayIssue;
	if (issue && look.state !== 'disposed') {
		return { text: issue.text, detail: null, reconnect: issue.reconnect, pairAgain: issue.pairAgain };
	}
	const detail = look.error?.message ?? null;
	if (look.state === 'disposed') return { text: 'Not connected.', detail: null, reconnect: false };
	if (look.connectedOnce) {
		return { text: 'Reconnecting… What is shown may be out of date.', detail, reconnect: true };
	}
	if (look.error) return { text: 'Not connected.', detail, reconnect: true };
	return { text: 'Connecting…', detail: null, reconnect: false };
}
