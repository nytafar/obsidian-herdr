/**
 * Managed Codex App Server streams through the relay (spec-relay-v2, Codex
 * pipes): what the phone's managed agents open in place of the desktop's
 * Unix socket (`../codex/appServerStreams.ts`). Each stream is one Codex
 * pipe on the phone's protocol 2 socket (`RelayMux.openCodex`); the relay
 * finds the binding's App Server on its own core, checks it, and carries the
 * socket's raw bytes. The phone names a binding and a generation, never a
 * path.
 *
 * Offered while the relay last said it opens Codex pipes (capability
 * `codex`). A relay that speaks protocol 1, or protocol 2 without the
 * capability, gets a reason instead, so the phone does not offer managed
 * Codex. The answer is the last handshake's: a socket that dropped and is
 * being dialled again keeps it, and a stream asked for then waits for the
 * new socket.
 *
 * Shared by both halves (ADR-0012): no `node:*`; the duplex type only.
 */

import type { AppServerStreams, AppServerTarget } from '../codex/appServerStreams';
import type { ByteDuplex } from '../codex/duplex';
import { clearTimer, setTimer } from '../hostTimers';
import { RelayCodexError, type RelayMux } from './mux';
import { RELAY_CAP } from './protocol';
import type { RelaySession } from './session';

/** Said while no handshake has said what the relay offers. */
export const CODEX_RELAY_UNKNOWN = 'the relay has not answered yet';
/** Said for a relay from before protocol 2, or one without Codex pipes. */
export const CODEX_RELAY_TOO_OLD = 'this relay cannot reach managed Codex; update gjetr-relay on the host';

/** How long a stream asked for while the socket is down waits for the next one. */
export const CODEX_STREAM_WAIT_MS = 15_000;

/** The part of a {@link RelaySession} the streams use. */
export type CodexStreamSession = Pick<RelaySession, 'mux' | 'protocol' | 'onMux' | 'onLegacy'>;

export interface RelayCodexStreams extends AppServerStreams {
	/** Stops listening to the session. */
	dispose(): void;
}

/** App Server streams over `session`'s Codex pipes. */
export function relayCodexStreams(session: CodexStreamSession, waitMs: number = CODEX_STREAM_WAIT_MS): RelayCodexStreams {
	/** What the last handshake said: the relay opens Codex pipes, or it does not; null before any. */
	let offered: boolean | null = session.mux ? session.mux.has(RELAY_CAP.codex) : session.protocol === 1 ? false : null;
	const listeners = new Set<() => void>();
	const waiting = new Set<(mux: RelayMux | null) => void>();
	const learnt = (now: boolean): void => {
		const before = offered;
		offered = now;
		if (before !== now) {
			for (const listener of [...listeners]) {
				try {
					listener();
				} catch (error) {
					console.error('Gjetr: a Codex stream listener failed', error);
				}
			}
		}
	};
	const offMux = session.onMux((mux) => {
		learnt(mux.has(RELAY_CAP.codex));
		for (const wake of [...waiting]) wake(mux);
	});
	const offLegacy = session.onLegacy(() => {
		learnt(false);
		for (const wake of [...waiting]) wake(null);
	});

	const unavailable = (): string | null => (offered === null ? CODEX_RELAY_UNKNOWN : offered ? null : CODEX_RELAY_TOO_OLD);

	/** The socket that is up, or the next one within `waitMs`; null when none comes or it speaks protocol 1. */
	const nextMux = (): Promise<RelayMux | null> => {
		const live = session.mux;
		if (live) return Promise.resolve(live);
		return new Promise((resolve) => {
			const wake = (mux: RelayMux | null): void => {
				waiting.delete(wake);
				clearTimer(timer);
				resolve(mux);
			};
			const timer = setTimer(() => wake(null), waitMs);
			waiting.add(wake);
		});
	};

	return {
		unavailable,
		open: async (target: AppServerTarget): Promise<ByteDuplex> => {
			const why = unavailable();
			if (why !== null && offered === false) throw new RelayCodexError('unsupported', why);
			const mux = await nextMux();
			if (!mux) throw new RelayCodexError('closed', 'the relay is not connected');
			return mux.openCodex(target);
		},
		onChange: (listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		dispose: () => {
			offMux();
			offLegacy();
			listeners.clear();
			for (const wake of [...waiting]) wake(null);
		},
	};
}
