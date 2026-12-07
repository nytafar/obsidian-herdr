/**
 * What the phone does on each way a relay session ends (spec-relay-daemon,
 * section 1, "Close codes"), and what it says about it. No DOM, no timers:
 * `./connection.ts` asks {@link relayRetryDelay} when the hc client would
 * redial, and the sheet and the session tab draw {@link relayIssueLine}.
 *
 * | Close | Redial | Said |
 * |---|---|---|
 * | 4001 not paired, 4002 revoked, 4003 invite | never by itself | "Pair again" |
 * | 4010 hc exited, network, 1011 | backoff | as before |
 * | 4011 hc missing | slowly | herdr-core is not running |
 * | 4020 relay restarting | at once, then backoff | |
 * | 4029 too many | in 10 s | too many open sessions |
 * | 4030 replaced, by another connection with this phone's key | never by itself | "Reconnect" |
 * | moved: this phone opened a newer socket in its place | at once | nothing |
 * | 4400 protocol | once, at once; then waits for the user | logged |
 */
import type { RelayCloseKind } from '../relay/protocol';

/** 4011: herdr-core is not running there; looking again often helps nobody. */
export const HC_MISSING_RETRY_MS = 60_000;
/** 4029, as the spec says. */
export const TOO_MANY_RETRY_MS = 10_000;

/** Closes after which only the user can help: a new pairing. */
export function needsPairing(kind: RelayCloseKind | null): boolean {
	return kind === 'not-paired' || kind === 'revoked' || kind === 'invite-invalid';
}

/**
 * The delay before the next redial after a close of `kind`, given the client's
 * own backoff; null stops redialling until the user acts. `previous` is the
 * close before this one with no session in between, null when there was none.
 * No close at all (a hello that timed out, a dead stream) is the backoff.
 */
export function relayRetryDelay(
	kind: RelayCloseKind | null,
	backoffMs: number,
	previous: RelayCloseKind | null,
): number | null {
	switch (kind) {
		case 'not-paired':
		case 'revoked':
		case 'invite-invalid':
			return null;
		// Two connections that each redial would take the relay from each other for ever.
		case 'replaced':
			return null;
		// The new socket is already up: the pipe opens on it.
		case 'moved':
			return 0;
		case 'hc-missing':
			return Math.max(backoffMs, HC_MISSING_RETRY_MS);
		case 'too-many':
			return TOO_MANY_RETRY_MS;
		case 'shutting-down':
			return previous === 'shutting-down' ? backoffMs : 0;
		case 'protocol-error':
			return previous === 'protocol-error' ? null : 0;
		default:
			return backoffMs;
	}
}

/** What the sheet and the session tab say about a relay that is not serving this phone. */
export interface RelayIssueLine {
	text: string;
	/** Offer "Pair again" (a new pairing link) instead of a reconnect. */
	pairAgain: boolean;
	/** Offer a reconnect: the redial waits for the user, or a long time. */
	reconnect: boolean;
}

/** Null when the close needs no words of its own (the network, a restart, hc exiting). */
export function relayIssueLine(kind: RelayCloseKind | null, host: string, stopped: boolean): RelayIssueLine | null {
	const where = host || 'the host';
	switch (kind) {
		case 'not-paired':
			return { text: `This phone is not paired with ${where}.`, pairAgain: true, reconnect: false };
		case 'revoked':
			return { text: `This phone was revoked on ${where}.`, pairAgain: true, reconnect: false };
		case 'invite-invalid':
			return { text: 'The pairing link has expired. Ask for a new one.', pairAgain: true, reconnect: false };
		case 'hc-missing':
			return { text: `herdr-core is not running on ${where}.`, pairAgain: false, reconnect: true };
		case 'too-many':
			return { text: 'Too many open sessions. Trying again in 10 seconds.', pairAgain: false, reconnect: false };
		case 'replaced':
			return { text: `Another connection from this phone took over on ${where}.`, pairAgain: false, reconnect: true };
		case 'protocol-error':
			return stopped
				? { text: `The relay on ${where} did not answer as expected.`, pairAgain: false, reconnect: true }
				: null;
		default:
			return null;
	}
}

/**
 * What a terminal tab does when its own socket was closed by the relay with
 * `kind`, which the attach session cannot read from the error: the same
 * policy as the event connection, said in the tab's status, before the
 * first attach too. Null leaves it to the session (a network drop, hc
 * exiting; a refused key, which the event connection deals with).
 */
export function terminalRetry(kind: RelayCloseKind | null, host: string): { delayMs: number; message: string } | null {
	switch (kind) {
		case 'too-many':
			return { delayMs: TOO_MANY_RETRY_MS, message: relayIssueLine(kind, host, false)?.text ?? '' };
		case 'hc-missing':
			return { delayMs: HC_MISSING_RETRY_MS, message: `${relayIssueLine(kind, host, false)?.text ?? ''} Trying again in a minute.` };
		case 'shutting-down':
			return { delayMs: 1000, message: 'The relay is restarting; trying again.' };
		case 'moved':
			return { delayMs: 0, message: 'Reconnecting.' };
		// The session dials for nobody but the event connection until the person reconnects.
		case 'replaced':
			return { delayMs: TOO_MANY_RETRY_MS, message: relayIssueLine(kind, host, false)?.text ?? '' };
		default:
			return null;
	}
}
