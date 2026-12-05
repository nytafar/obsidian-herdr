/**
 * The terminal link of one herdr-core runtime (ADR-0020, amending ADR-0005):
 * one framed `hc connect` (or `ssh -T … connect`, or a relay socket on
 * mobile) that carries every terminal tab of that runtime, each tab's attach
 * and its record subscription on channels of their own.
 *
 * Opening a tab, showing a hidden one again, switching between observe and
 * control and moving to another pane then cost one `terminal.attach` round
 * trip on a link that is already up, not an SSH handshake; after a drop,
 * every tab comes back on one new dial. It is not the runtime's own
 * connection: that one carries `file.read` replies of up to 8 MB in a single
 * frame, and typing must not queue behind one.
 *
 * - **What each tab keeps.** herdr-core credits every channel on its own, so
 *   a tab that stops crediting (a hidden one, a stuck renderer) stalls only
 *   its own stream (measured: `docs/architecture.md`, "Terminal tabs").
 * - **Dialling.** {@link open} dials once for every caller waiting at the
 *   time and hands each the same connection. The runtime warms it in the
 *   background once its own connection is up ({@link warm}).
 * - **Lifetime.** Each tab {@link hold}s the link while it lives, and so does
 *   the runtime while it is the active one. With no holder left the link
 *   closes after {@link HcTerminalLinkOptions.idleMs}; 0 closes it at once,
 *   which is a tab's own private link (the shape before ADR-0020, still what
 *   a session gets without a shared link).
 * - **Ends.** A dead child, an abort or a close tell everyone who
 *   {@link onEnded watches} that connection; tabs redial through
 *   {@link open} again, and so share the next dial.
 *
 * No Obsidian, no Node: the process and the timers are injected (ADR-0012).
 */

import { HcConnection, HcError, type HcEnv, type HcSpawn, type HcTimers } from './connection';
import { clearTimer as clearHostTimer, setTimer as setHostTimer, type HostTimer } from '../hostTimers';

/** How long a link nobody holds stays open: a tab closed and opened again finds it up. */
export const LINK_IDLE_MS = 60_000;

const defaultTimers: HcTimers = {
	setTimeout: (callback, ms) => setHostTimer(callback, ms),
	clearTimeout: (handle) => clearHostTimer(handle as HostTimer),
};

export interface HcTerminalLinkOptions {
	/** `hc connect`'s argv, or how to find it, asked again for every dial. */
	argv: readonly string[] | (() => Promise<readonly string[]>);
	/** The child's environment, or how to read it at each dial (the settings' PATH may move). */
	env?: HcEnv | (() => HcEnv);
	spawn: HcSpawn;
	timers?: HcTimers;
	/** How long the link stays open with no holder; {@link LINK_IDLE_MS} by default, 0 for at once. */
	idleMs?: number;
}

type EndListener = (error: Error | null) => void;

export class HcTerminalLink {
	private connection: HcConnection | null = null;
	private opening: Promise<HcConnection> | null = null;
	private holds = 0;
	private idleTimer: unknown = null;
	private disposed = false;
	private readonly timers: HcTimers;
	private readonly listeners = new Map<HcConnection, Set<EndListener>>();
	/** Settles when the last child spawned is gone. */
	private gone: Promise<void> = Promise.resolve();

	constructor(private readonly options: HcTerminalLinkOptions) {
		this.timers = options.timers ?? defaultTimers;
	}

	/** The open connection, or null while none is (dialling, idle, dropped). */
	get current(): HcConnection | null {
		const live = this.connection;
		return live && !live.isEnded && live.hello ? live : null;
	}

	/** True once {@link dispose} closed the link for good: every {@link open} rejects. */
	get isDisposed(): boolean {
		return this.disposed;
	}

	/** How many tabs (and the runtime) hold the link now. */
	get holders(): number {
		return this.holds;
	}

	/**
	 * The link's connection, open (`hello` answered): the live one, the dial
	 * in flight, or a new dial. Rejects with the dial's error (no binary, no
	 * host, a refused handshake), which every caller of that dial shares.
	 */
	open(): Promise<HcConnection> {
		if (this.disposed) return Promise.reject(new Error('herdr-core terminal link closed'));
		const live = this.current;
		if (live) return Promise.resolve(live);
		if (this.opening) return this.opening;
		const opening = this.dial();
		this.opening = opening;
		const clear = (): void => {
			if (this.opening === opening) this.opening = null;
		};
		opening.then(clear, clear);
		return opening;
	}

	/** Dials in the background, if nothing is open or dialling; a failure is left to the next {@link open}. */
	warm(): void {
		if (this.disposed) return;
		this.open().catch(() => undefined);
	}

	/**
	 * Keeps the link open until the returned release is called (once; later
	 * calls do nothing). With no holder left, the idle clock starts.
	 */
	hold(): () => void {
		this.holds++;
		this.clearIdle();
		let held = true;
		return () => {
			if (!held) return;
			held = false;
			this.holds--;
			this.maybeIdle();
		};
	}

	/**
	 * Calls `listener` once when `connection` ends: its process exited, it was
	 * aborted or closed. Returns the unsubscribe. A connection that has ended
	 * already is not reported: whatever the caller asks of it rejects.
	 */
	onEnded(connection: HcConnection, listener: EndListener): () => void {
		if (connection.isEnded) return () => undefined;
		let set = this.listeners.get(connection);
		if (!set) {
			set = new Set();
			this.listeners.set(connection, set);
		}
		set.add(listener);
		return () => {
			this.listeners.get(connection)?.delete(listener);
		};
	}

	/**
	 * Asks the open connection whether it still answers, and aborts it when
	 * nothing comes within `ms`, so its tabs redial now instead of after the
	 * transport's own keepalive gives up. An error answer is still an answer.
	 */
	async checkAlive(ms: number): Promise<void> {
		const connection = this.current;
		if (!connection) return;
		let timer: unknown = null;
		const timedOut = new Promise<boolean>((resolve) => {
			timer = this.timers.setTimeout(() => resolve(false), ms);
		});
		const answered = connection.request('server.status', {}).then(
			() => true,
			(error: unknown) => error instanceof HcError,
		);
		const alive = await Promise.race([answered, timedOut]);
		this.timers.clearTimeout(timer);
		if (!alive && !connection.isEnded) connection.abort(new Error('herdr-core did not answer'));
	}

	/**
	 * Gives up the open connection, so the next {@link open} dials anew: for a
	 * host that knows its line cannot be trusted (a phone back from a long
	 * freeze, where a socket can look open and carry nothing). Its tabs hear
	 * the end and redial, on the one new dial.
	 */
	drop(reason: string): void {
		const connection = this.connection;
		if (!connection || connection.isEnded || this.opening) return;
		connection.abort(new Error(reason));
	}

	/** Settles once the last child process this link spawned is gone. */
	whenGone(): Promise<void> {
		return this.gone;
	}

	/** Closes the link for good: every tab on it ends as if the process went. */
	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.clearIdle();
		const connection = this.connection;
		this.connection = null;
		connection?.close();
	}

	private async dial(): Promise<HcConnection> {
		const argv = typeof this.options.argv === 'function' ? await this.options.argv() : this.options.argv;
		if (this.disposed) throw new Error('herdr-core terminal link closed');
		let markGone!: () => void;
		const gone = new Promise<void>((resolve) => {
			markGone = resolve;
		});
		// `spawn` may throw (an empty argv): the caller reports it.
		const connection: HcConnection = new HcConnection({
			argv,
			env: typeof this.options.env === 'function' ? this.options.env() : this.options.env,
			spawn: this.options.spawn,
			timers: this.timers,
			onExit: (error) => {
				markGone();
				this.ended(connection, error);
			},
		});
		this.gone = gone;
		this.connection = connection;
		try {
			await connection.open();
		} catch (error) {
			connection.close();
			if (this.connection === connection) this.connection = null;
			throw error;
		}
		if (this.disposed) {
			connection.close();
			throw new Error('herdr-core terminal link closed');
		}
		// Dialled for nobody (a warm-up, or every tab gave up meanwhile).
		this.maybeIdle();
		return connection;
	}

	private ended(connection: HcConnection, error: Error | null): void {
		if (this.connection === connection) {
			this.connection = null;
			this.clearIdle();
		}
		const set = this.listeners.get(connection);
		this.listeners.delete(connection);
		for (const listener of [...(set ?? [])]) {
			try {
				listener(error);
			} catch {
				// One tab's handler must not keep the others from hearing it.
			}
		}
	}

	private maybeIdle(): void {
		if (this.holds > 0 || this.idleTimer !== null || this.disposed) return;
		const connection = this.connection;
		if (!connection || connection.isEnded) return;
		const idle = this.options.idleMs ?? LINK_IDLE_MS;
		if (idle <= 0) {
			this.closeIdle(connection);
			return;
		}
		this.idleTimer = this.timers.setTimeout(() => {
			this.idleTimer = null;
			if (this.holds === 0 && this.connection === connection) this.closeIdle(connection);
		}, idle);
	}

	private closeIdle(connection: HcConnection): void {
		this.connection = null;
		connection.close();
	}

	private clearIdle(): void {
		if (this.idleTimer === null) return;
		this.timers.clearTimeout(this.idleTimer);
		this.idleTimer = null;
	}
}
