/**
 * One phone's session with one relay (spec-relay-v2, sections 3, 4.5 and 7):
 * where an `hc connect` comes from when it is asked for. The hc client and
 * the terminal tabs each ask for a process, as they always did
 * ({@link RelaySession.spawn}); what they get depends on the relay.
 *
 * - **A relay with protocol 2:** one socket for the phone, and every process
 *   is a pipe on it (`./mux.ts`). The first one asked for dials the socket;
 *   the ones after it open a pipe, with no dial of their own.
 * - **A relay from before protocol 2** selects `gjetr-relay.1` on the same
 *   dial. The socket then is the process that asked for it, and every other
 *   process dials a socket of its own, exactly as before protocol 2
 *   (`../hc/webSocketProcess.ts`). Nothing the relay sees differs from an
 *   older phone, apart from the subprotocols offered at the upgrade.
 *
 * The event connection is the session's *primary* process: its dial is the
 * one that offers protocol 2 and finds out what the relay speaks. A tab
 * asked for before that is known dials on its own with protocol 1, which
 * every relay serves, unless the relay is {@link RelaySessionOptions.expect
 * expected} to speak protocol 2, when it waits for the socket.
 *
 * What ends a socket under protocol 2:
 * - The relay closes it, or the network does: every pipe exits with that
 *   close, and whoever held one asks again, which dials again.
 * - It went dead without saying so (the mux's ping got no answer): the same,
 *   as a network drop, without waiting for a close that may never come.
 * - {@link RelaySession.refresh}: a new socket is dialled beside it, and when
 *   that one has shaken hands the pipes of the old one exit as `moved`, to be
 *   opened again at once on the new. The relay itself closes the old socket
 *   with 4030 when the new one speaks.
 * - 4030 with no new socket of ours: another connection with this phone's
 *   key took over. That is `replaced`; nothing here dials again until the
 *   primary process is asked for anew (the person said "Reconnect"), or two
 *   connections would take the relay from each other for ever.
 *
 * Shared by both halves (ADR-0012): no `node:*`, no DOM beyond `WebSocket`.
 */

import type { HcProcess } from '../hc/connection';
import { linkProcess, webSocketHcProcess, type LinkProcess } from '../hc/webSocketProcess';
import { RelayMux } from './mux';
import {
	canInflateRaw,
	nextRelayTs,
	noteRelayTs,
	RELAY_CAP,
	RELAY_CLOSE,
	type RelayEarly,
	type RelayHello,
	type RelayHelloRequest,
	type RelayProtocol,
} from './protocol';
import {
	openRelayLink,
	type HcWebSocketConstructor,
	type RelayClose,
	type RelayExit,
	type RelayLink,
	type RelayReady,
	type RelaySessionKeys,
} from './socket';

export interface RelaySessionOptions {
	url: string;
	keys: RelaySessionKeys;
	WebSocketImpl?: HcWebSocketConstructor;
	openTimeoutMs?: number;
	/**
	 * The protocol this relay spoke the last time it was heard from, when
	 * that is known. With 2, a process asked for before the first handshake
	 * waits for the socket instead of dialling its own.
	 */
	expect?: RelayProtocol | null;
	/**
	 * What rides in message 1 of the next dial: the read-only calls and the
	 * transcript cursors (section 4.1). Asked for when the socket has opened
	 * as protocol 2. Null sends none.
	 */
	early?: () => RelayEarly | null;
	/**
	 * Where the last `ts` is kept across restarts, so a message 1 after an
	 * app kill is not taken for a replay of one before it. Without it the
	 * clock alone decides, which only fails when it has gone backwards.
	 */
	ts?: { get(): number; set(value: number): void };
	/** The relay answered a handshake, on any socket of this session. */
	onHello?: (hello: RelayHello) => void;
	/** `Date.now` by default. */
	now?: () => number;
}

/** A process that exists before it is known what will carry it. */
interface Waiter {
	primary: boolean;
	onClose?: (close: RelayClose) => void;
	/** Writes made before it was bound. */
	writes: Uint8Array[];
	target: HcProcess | null;
	stdout: ((chunk: Uint8Array) => void)[];
	exits: ((exit: RelayExit) => void)[];
	exited: boolean;
	process: HcProcess;
}

/** One socket this session dialled. */
interface Dial {
	link: RelayLink | null;
	/** Processes waiting for the handshake. */
	waiters: Waiter[];
	/** Protocol 2: what runs on the socket. */
	mux: RelayMux | null;
	/** Protocol 1: the one process the socket is. */
	riding: LinkProcess | null;
	/** The socket this one takes over from, until it has. */
	replaces: Dial | null;
	done: boolean;
}

const MOVED: RelayExit = { code: null, signal: null, error: new Error('the relay connection moved to a new socket') };

export class RelaySession {
	private readonly options: RelaySessionOptions;
	/** The protocol the relay last selected; null before any handshake. */
	private known: RelayProtocol | null;
	/** The socket new processes go to: dialling, or up under protocol 2. */
	private current: Dial | null = null;
	/** Another connection took the relay from this one: only the primary process may dial again. */
	private yielded = false;
	private disposed = false;
	/** Every process handed out that has what carries it and has not exited: pipes, and protocol 1 sockets of their own. */
	private readonly handed = new Set<Waiter>();
	private readonly muxListeners = new Set<(mux: RelayMux) => void>();
	private readonly legacyListeners = new Set<() => void>();
	private readonly replacedListeners = new Set<() => void>();

	constructor(options: RelaySessionOptions) {
		this.options = options;
		this.known = options.expect ?? null;
	}

	/** The protocol the relay spoke at the last handshake, or is expected to; null when unknown. */
	get protocol(): RelayProtocol | null {
		return this.known;
	}

	/** The mux of the socket that is up, under protocol 2; null otherwise. */
	get mux(): RelayMux | null {
		const mux = this.current?.mux ?? null;
		return mux && !mux.ended ? mux : null;
	}

	/**
	 * Calls `listener` with the mux of every protocol 2 socket of this
	 * session as its handshake completes, before anything else has been sent
	 * on it: the early answers and the tails of message 1 are taken from it
	 * (`earlyCall`, `adoptTail`). Not called for a socket that is already up;
	 * read {@link mux} for that. Returns how to stop listening.
	 */
	onMux(listener: (mux: RelayMux) => void): () => void {
		this.muxListeners.add(listener);
		return () => this.muxListeners.delete(listener);
	}

	/** Calls `listener` each time a dial finds the relay speaking protocol 1: no pipes, no tails, no early answers. */
	onLegacy(listener: () => void): () => void {
		this.legacyListeners.add(listener);
		return () => this.legacyListeners.delete(listener);
	}

	/** Calls `listener` when another connection with this phone's key took the relay over (4030 that was not ours). */
	onReplaced(listener: () => void): () => void {
		this.replacedListeners.add(listener);
		return () => this.replacedListeners.delete(listener);
	}

	/**
	 * An `hc connect` on the relay's host, as a process. `primary` is the
	 * event connection's: the one whose dial offers protocol 2. `onClose`
	 * hears how the process's transport ended, before its exit handlers.
	 */
	spawn(primary: boolean, onClose?: (close: RelayClose) => void): HcProcess {
		const waiter = this.waiter(primary, onClose);
		if (this.disposed) {
			// After the caller has had the chance to listen, as a spawn failure is.
			void Promise.resolve().then(() =>
				this.exitWaiter(waiter, { code: null, kind: 'normal', opened: false, handshaken: false, reason: 'disposed', byUs: true }, { code: 0, signal: null }),
			);
			return waiter.process;
		}
		if (primary) this.yielded = false;
		if (this.yielded) {
			void Promise.resolve().then(() =>
				this.exitWaiter(
					waiter,
					{ code: RELAY_CLOSE.replaced, kind: 'replaced', opened: false, handshaken: false, reason: 'another connection has the relay', byUs: false },
					{ code: RELAY_CLOSE.replaced, signal: null },
				),
			);
			return waiter.process;
		}
		const live = this.current;
		if (live?.mux && !live.mux.ended) this.bind(waiter, live.mux.openPipe(onClose));
		else if (live && !live.done && (primary || this.known === 2)) live.waiters.push(waiter);
		else if (primary || this.known === 2) this.dial(null).waiters.push(waiter);
		else this.bind(waiter, this.legacy(onClose));
		return waiter.process;
	}

	/**
	 * Dials a new socket now and moves everything to it once it has shaken
	 * hands: for a phone back in front after long enough that the socket it
	 * has may be dead. Does nothing under protocol 1 (each process there has
	 * a socket of its own, which the hc client's own check covers), nor while
	 * a dial is already on its way.
	 */
	refresh(): void {
		const old = this.current;
		if (this.disposed || this.yielded || !old?.mux || old.mux.ended) return;
		this.dial(old);
	}

	/**
	 * The app is back in front (spec-relay-v2, section 7, "Coming back"). The
	 * socket is asked for a sign of life, and taken for dead at once when none
	 * comes within `timeoutMs`, so what rode on it starts again without
	 * waiting for a timeout of its own. With `away`, the app was hidden long
	 * enough that the socket is more likely dead than not: a new one is
	 * dialled at the same time, beside the old. Whichever answers first wins:
	 * a sign of life from the old socket gives the new dial up before it has
	 * said anything the relay would replace the old one for; a handshake on
	 * the new one moves everything to it. Returns false, having done nothing,
	 * without a protocol 2 socket that is up.
	 */
	resume(away: boolean, timeoutMs?: number): boolean {
		const old = this.current;
		if (this.disposed || this.yielded || !old?.mux || old.mux.ended) return false;
		const beside = away ? this.dial(old) : null;
		void old.mux.probe(timeoutMs).then((alive) => {
			if (old.done) return;
			if (!alive) this.dead(old);
			else if (beside && !beside.done && !beside.mux) this.abandon(beside, old);
		});
		return true;
	}

	/** Gives up a dial made beside `old`, which answered first: what waited for the dial rides `old`. */
	private abandon(dial: Dial, old: Dial): void {
		const mux = old.mux;
		if (!mux || mux.ended) return;
		dial.done = true;
		dial.replaces = null;
		if (this.current === dial) this.current = old;
		dial.link?.close();
		for (const waiter of dial.waiters.splice(0)) this.bind(waiter, mux.openPipe(waiter.onClose));
	}

	/**
	 * Whether the socket answers within `timeoutMs`. False without a
	 * protocol 2 socket that is up.
	 */
	probe(timeoutMs?: number): Promise<boolean> {
		const mux = this.mux;
		return mux ? mux.probe(timeoutMs) : Promise.resolve(false);
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		const dial = this.current;
		this.current = null;
		for (const each of [dial, dial?.replaces ?? null]) {
			if (!each || each.done) continue;
			this.end(each, { code: null, kind: 'normal', opened: true, handshaken: each.mux !== null, reason: 'disposed', byUs: true }, { code: 0, signal: null });
		}
		// Under protocol 1 each process has a socket of its own, which no dial above holds.
		for (const waiter of [...this.handed]) waiter.target?.kill();
		this.handed.clear();
		this.muxListeners.clear();
		this.legacyListeners.clear();
		this.replacedListeners.clear();
	}

	// ------------------------------------------------------------------ dials

	private helloRequest(): RelayHelloRequest {
		const store = this.options.ts;
		const ts = nextRelayTs((this.options.now ?? Date.now)(), store?.get() ?? 0);
		store?.set(ts);
		const caps: string[] = [RELAY_CAP.pipes, RELAY_CAP.tail, RELAY_CAP.early, RELAY_CAP.call];
		if (canInflateRaw()) caps.push(RELAY_CAP.deflate);
		const early = this.options.early?.() ?? null;
		return { ts, caps, ...(early ? { early } : {}) };
	}

	/** Dials a socket and makes it the one new processes go to. `replaces` stays up until this one has shaken hands. */
	private dial(replaces: Dial | null): Dial {
		const dial: Dial = { link: null, waiters: [], mux: null, riding: null, replaces, done: false };
		this.current = dial;
		dial.link = openRelayLink(this.options.url, {
			WebSocketImpl: this.options.WebSocketImpl,
			keys: this.options.keys,
			openTimeoutMs: this.options.openTimeoutMs,
			hello: () => this.helloRequest(),
			onReady: (ready) => this.ready(dial, ready),
			onMessage: (plain) => {
				if (dial.mux) dial.mux.receive(plain);
				else dial.riding?.message(plain);
			},
			onClose: (close, exit) => this.linkClosed(dial, close, exit),
		});
		return dial;
	}

	/** A socket of its own for one process, with protocol 1 only: what every relay serves. */
	private legacy(onClose?: (close: RelayClose) => void): HcProcess {
		return webSocketHcProcess(this.options.url, {
			WebSocketImpl: this.options.WebSocketImpl,
			keys: this.options.keys,
			openTimeoutMs: this.options.openTimeoutMs,
			onClose,
			onHello: (hello) => this.options.onHello?.(hello),
		});
	}

	private ready(dial: Dial, ready: RelayReady): void {
		const link = dial.link;
		if (dial.done || !link) return;
		this.options.onHello?.(ready.hello);
		const waiters = dial.waiters.splice(0);
		const replaced = dial.replaces;
		dial.replaces = null;
		if (ready.protocol === 2 && ready.hello2) {
			this.known = 2;
			if (ready.hello2.early === 'stale') {
				// The relay had seen a `ts` at least as great: start above where it is.
				noteRelayTs(ready.hello2.ts);
				const store = this.options.ts;
				if (store && ready.hello2.ts > store.get()) store.set(ready.hello2.ts);
			}
			const mux = new RelayMux({
				link,
				hello: ready.hello2,
				early: ready.early,
				onViolation: (why) => link.fail(why),
				onDead: () => this.dead(dial),
				now: this.options.now,
			});
			dial.mux = mux;
			for (const listener of [...this.muxListeners]) {
				try {
					listener(mux);
				} catch (error) {
					console.error('Gjetr: a relay listener failed', error);
				}
			}
			for (const waiter of waiters) this.bind(waiter, mux.openPipe(waiter.onClose));
			// The relay waits for a first message before it takes this socket for
			// the phone's (a replayed message 1 cannot send one): never leave it silent.
			if (waiters.length === 0) void mux.probe();
			// What rode the old socket opens again here, at once.
			if (replaced && !replaced.done) this.end(replaced, moved(replaced), MOVED);
			return;
		}
		// Protocol 1: the socket is one process, and nothing else can share it.
		this.known = 1;
		if (this.current === dial) this.current = null;
		const first = waiters.find((waiter) => waiter.primary) ?? waiters[0];
		if (first) {
			dial.riding = linkProcess(() => link, first.onClose);
			this.bind(first, dial.riding.process);
		} else {
			link.close();
		}
		for (const waiter of waiters) if (waiter !== first) this.bind(waiter, this.legacy(waiter.onClose));
		if (replaced && !replaced.done) this.end(replaced, moved(replaced), MOVED);
		for (const listener of [...this.legacyListeners]) {
			try {
				listener();
			} catch (error) {
				console.error('Gjetr: a relay listener failed', error);
			}
		}
	}

	/** The mux's ping got no answer: the socket is gone, whatever it says. */
	private dead(dial: Dial): void {
		if (dial.done) return;
		const why = 'the relay stopped answering';
		this.end(
			dial,
			{ code: null, kind: 'network', opened: true, handshaken: true, reason: why, byUs: false },
			{ code: null, signal: null, error: new Error(why) },
		);
	}

	/** Ends a socket from this side, as `close` and `exit` say, without waiting for its own close. */
	private end(dial: Dial, close: RelayClose, exit: RelayExit): void {
		this.linkClosed(dial, close, exit);
		dial.link?.close();
	}

	private linkClosed(dial: Dial, close: RelayClose, exit: RelayExit): void {
		if (dial.done) return;
		dial.done = true;
		if (this.current === dial) this.current = null;
		const replaced = dial.replaces;
		dial.replaces = null;
		if (close.kind === 'replaced' && !close.byUs && !this.disposed) {
			// Not a socket of ours that took over: another connection with this key did.
			this.yielded = true;
			for (const listener of [...this.replacedListeners]) {
				try {
					listener();
				} catch (error) {
					console.error('Gjetr: a relay listener failed', error);
				}
			}
		}
		if (dial.mux) dial.mux.closed(close, exit);
		else dial.riding?.ended(close, exit);
		for (const waiter of dial.waiters.splice(0)) this.exitWaiter(waiter, close, exit);
		// The dial that was to take over failed: the socket it was replacing is no better off.
		if (replaced && !replaced.done) this.end(replaced, { ...close, opened: true, handshaken: true }, exit);
	}

	// --------------------------------------------------------------- waiters

	private waiter(primary: boolean, onClose?: (close: RelayClose) => void): Waiter {
		const waiter: Waiter = {
			primary,
			onClose,
			writes: [],
			target: null,
			stdout: [],
			exits: [],
			exited: false,
			process: {
				write: (data) => {
					if (waiter.exited) return;
					if (waiter.target) waiter.target.write(data);
					// A copy: the caller may reuse its array before the handshake is done.
					else if (data.length > 0) waiter.writes.push(new Uint8Array(data));
				},
				end: () => this.stop(waiter, false),
				kill: () => this.stop(waiter, true),
				onStdout: (handler) => {
					waiter.stdout.push(handler);
				},
				onStderr: () => undefined,
				onExit: (handler) => {
					waiter.exits.push(handler);
				},
			},
		};
		return waiter;
	}

	/** Gives a waiting process what carries it: its writes go out in order, and its handlers hear the target. */
	private bind(waiter: Waiter, target: HcProcess): void {
		if (waiter.exited) {
			target.kill();
			return;
		}
		waiter.target = target;
		this.handed.add(waiter);
		target.onStdout((chunk) => {
			for (const handler of waiter.stdout) handler(chunk);
		});
		target.onExit((exit) => {
			this.handed.delete(waiter);
			if (waiter.exited) return;
			waiter.exited = true;
			for (const handler of waiter.exits) handler(exit);
		});
		for (const data of waiter.writes.splice(0)) target.write(data);
	}

	/** `end` or `kill` of a process: its target's, or, before it has one, the end of the wait. */
	private stop(waiter: Waiter, kill: boolean): void {
		if (waiter.exited) return;
		if (waiter.target) {
			if (kill) waiter.target.kill();
			else waiter.target.end();
			return;
		}
		// Nothing was sent for it, so there is nothing to finish sending.
		for (const dial of [this.current, this.current?.replaces ?? null]) {
			if (!dial) continue;
			const at = dial.waiters.indexOf(waiter);
			if (at < 0) continue;
			dial.waiters.splice(at, 1);
			// A dial nobody waits for any more, and that takes over from nothing, is not needed.
			if (dial.waiters.length === 0 && !dial.mux && !dial.replaces && !dial.done) {
				dial.done = true;
				if (this.current === dial) this.current = null;
				dial.link?.close();
			}
		}
		this.exitWaiter(waiter, { code: null, kind: 'normal', opened: false, handshaken: false, reason: 'closed before it opened', byUs: true }, { code: 0, signal: null });
	}

	private exitWaiter(waiter: Waiter, close: RelayClose, exit: RelayExit): void {
		if (waiter.exited) return;
		waiter.exited = true;
		waiter.writes.length = 0;
		try {
			waiter.onClose?.(close);
		} catch {
			// A listener's failure must not keep the exit from being said.
		}
		for (const handler of waiter.exits) handler(exit);
	}
}

/** How a socket that this session replaced with a newer one ended, for what rode on it. */
function moved(dial: Dial): RelayClose {
	return { code: null, kind: 'moved', opened: true, handshaken: dial.mux !== null, reason: 'moved to a new socket', byUs: false };
}
