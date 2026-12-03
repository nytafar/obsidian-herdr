/**
 * The herdr-core runtime client (ADR-0005): one framed connection for
 * JSON-RPC and the event subscription, kept up across a core restart or a
 * dropped SSH line.
 *
 * It plays the part `HerdrClient` plays for herdr in the connection
 * coordinator (`../connection.ts`): `ping()` is the handshake, `subscribe()`
 * starts the event stream, `connected` fires after every successful
 * subscribe (the coordinator primes on it) and `disconnected` when the stream
 * goes. In between, `snapshot` and `event` carry the stream in wire order for
 * the scope (`./scope.ts`).
 *
 * - **Reconnect.** When the process exits or the event channel closes, the
 *   client redials, at once when the connection had been up for a second or
 *   more and then with a backoff (1 s doubling to 30 s), says `hello` again
 *   and resubscribes; the new snapshot replaces the old state, since seq
 *   restarts with each core process ([[herdr-core-api]] §4).
 * - **Heartbeat watchdog.** The core sends a heartbeat every 15 s when it has
 *   nothing else; a stream silent for {@link STALL_MS} is treated as dropped.
 * - **Generation mismatch** is reported once and never refuses (ADR-0005).
 */

import {
	HcConnection,
	HcError,
	HcPipelineRefused,
	type HcHello,
	type HcEnv,
	type HcMismatch,
	type HcSpawn,
} from './connection';
import { clearTimer as clearHostTimer, setTimer as setHostTimer, type HostTimer } from '../hostTimers';
import {
	attachTerminal,
	HC_HEADLESS_SIZE,
	holdsViewer,
	subscribeEvents,
	type EventSubscription,
	type HcEvent,
} from './streams';

/** First redial delay, doubled per failure up to {@link RECONNECT_MAX_MS}. */
export const RECONNECT_INITIAL_MS = 1000;
export const RECONNECT_MAX_MS = 30_000;
/** Three missed 15 s heartbeats and a margin. */
export const STALL_MS = 50_000;

export interface HcClientEventMap {
	/** The event stream is up (first subscribe, or after a redial). */
	connected: [];
	/** The stream or the process went; a redial is scheduled unless disposed. */
	disconnected: [error: Error | null];
	/** A snapshot that replaces all state: the subscribe reply, or `missed`. */
	snapshot: [seq: number, terminals: unknown[]];
	event: [event: HcEvent];
}

export interface HcTimers {
	set(callback: () => void, ms: number): unknown;
	clear(handle: unknown): void;
}

/**
 * The half's timers (`src/hostTimers.ts`, ADR-0012): Node's own on desktop,
 * which a hidden window does not throttle, the window's on mobile. The
 * desktop kind passes Node's as well.
 */
const defaultTimers: HcTimers = {
	set: (callback, ms) => setHostTimer(callback, ms),
	clear: (handle) => clearHostTimer(handle as HostTimer),
};

export interface HcClientOptions {
	/** `hc connect`, or the `ssh -T … connect` line. */
	argv: readonly string[];
	env?: HcEnv;
	spawn: HcSpawn;
	timers?: HcTimers;
	/** Called once per client when the core speaks another generation. */
	onMismatch?: (mismatch: HcMismatch) => void;
	/**
	 * How long to wait before the next redial, given the backoff's own delay;
	 * null stops redialling until {@link HcClient.redial}. The backoff by
	 * default. The mobile relay reads its close codes here.
	 */
	retryDelay?: (backoffMs: number) => number | null;
	/**
	 * Calls whose answers every connection needs at once (the `herdr-app`
	 * document the scope is primed from): sent with `events.subscribe`, behind
	 * the `hello`, and their answers handed to the first {@link HcClient.request}
	 * of the same method and params before the `connected` edge is over.
	 */
	primeRequests?: readonly HcPrimeRequest[];
	/**
	 * Sends `events.subscribe` with the `hello` even when {@link HcClient.ping}
	 * opened the connection and {@link HcClient.subscribe} has not been called
	 * yet: the connection coordinator pings first and subscribes once the
	 * ping answered, which would otherwise cost a round trip of its own.
	 */
	subscribeEagerly?: boolean;
	/** Called once, when the client is disposed (the runtime is no longer the active one). */
	onDispose?: () => void;
	/** The clock a drop is timed on; `Date.now` by default. */
	now?: () => number;
}

/** One call of {@link HcClientOptions.primeRequests}. */
export interface HcPrimeRequest {
	method: string;
	params: unknown;
}

function requestKey(method: string, params: unknown): string {
	return `${method}\u0000${JSON.stringify(params ?? {})}`;
}

export type HcClientState = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'disposed';

export class HcClient {
	private connection: HcConnection | null = null;
	private opening: Promise<HcHello> | null = null;
	private subscription: EventSubscription | null = null;
	private streaming = false;
	private disposed = false;
	private retryTimer: unknown = null;
	private stallTimer: unknown = null;
	private backoff = RECONNECT_INITIAL_MS;
	private mismatchReported = false;
	private lastErrorValue: Error | null = null;
	/** {@link HcClientOptions.retryDelay} said to stop: nothing redials until {@link redial}. */
	private stoppedValue = false;
	private stateValue: HcClientState = 'idle';
	/** When the stream last came up; null while it is not. */
	private connectedAt: number | null = null;
	/** A core refused a pipelined `hello`: say it alone from now on. */
	private pipelineRefused = false;
	/** The `events.subscribe` sent with the `hello` of {@link earlyFor}. */
	private earlySubscribe: Promise<Record<string, unknown>> | null = null;
	/** Answers of {@link HcClientOptions.primeRequests} on {@link earlyFor}, not yet handed out. */
	private prefetched = new Map<string, Promise<unknown>>();
	private earlyFor: HcConnection | null = null;
	private readonly handlers = new Map<string, Set<(...args: never) => void>>();
	private readonly timers: HcTimers;

	constructor(private readonly options: HcClientOptions) {
		this.timers = options.timers ?? defaultTimers;
	}

	private now(): number {
		return this.options.now?.() ?? Date.now();
	}

	get argv(): readonly string[] {
		return this.options.argv;
	}

	get state(): HcClientState {
		return this.stateValue;
	}

	/** The last connection's `hello`, or null before the first. */
	get hello(): HcHello | null {
		return this.connection?.hello ?? null;
	}

	get mismatch(): HcMismatch | null {
		return this.connection?.mismatch ?? null;
	}

	get lastError(): Error | null {
		return this.lastErrorValue;
	}

	/** Whether redialling stopped and waits for {@link redial}. */
	get stopped(): boolean {
		return this.stoppedValue;
	}

	/** The herdr kind's socket; herdr-core's transport finds its own. */
	get socket(): string {
		return '';
	}

	on<K extends keyof HcClientEventMap>(type: K, handler: (...args: HcClientEventMap[K]) => void): () => void {
		let set = this.handlers.get(type);
		if (!set) {
			set = new Set();
			this.handlers.set(type, set);
		}
		const stored = handler as unknown as (...args: never) => void;
		set.add(stored);
		return () => {
			this.handlers.get(type)?.delete(stored);
		};
	}

	/**
	 * Opens the connection (spawn and `hello`) if it is not open. Rejects with
	 * a readable error when the binary is missing or the host unreachable.
	 */
	ping(): Promise<HcHello> {
		if (this.disposed) return Promise.reject(new Error('herdr-core client disposed'));
		const live = this.connection;
		if (live && !live.isEnded && live.hello) return Promise.resolve(live.hello);
		return this.open();
	}

	/** Starts the event stream; it stays up, redialling, until {@link dispose}. */
	subscribe(): void {
		if (this.disposed || this.streaming) return;
		this.streaming = true;
		void this.startStream();
	}

	/**
	 * Redials at once instead of waiting out the backoff, for a host that knows
	 * the world changed: a phone app back in front after the system froze it
	 * (ADR-0012). Does nothing unless a redial is waiting on its timer.
	 */
	retryNow(): void {
		if (this.disposed || !this.streaming || this.retryTimer === null) return;
		this.clearTimer('retry');
		this.backoff = RECONNECT_INITIAL_MS;
		void this.startStream();
	}

	/**
	 * Redials now, whatever the backoff or a stop said: the user asked. Does
	 * nothing while connected or before {@link subscribe}.
	 */
	redial(): void {
		if (this.disposed || !this.streaming || this.stateValue === 'connected') return;
		if (this.retryTimer === null && !this.stoppedValue) return;
		this.clearTimer('retry');
		this.stoppedValue = false;
		this.backoff = RECONNECT_INITIAL_MS;
		void this.startStream();
	}

	/**
	 * Asks a connection that looks up whether it still is, and drops it for a
	 * redial when no answer comes within `ms`. A socket that died while the
	 * app was frozen can stay "open" until the heartbeat window runs out; this
	 * finds out in seconds. An error answer is still an answer.
	 */
	async checkAlive(ms: number): Promise<void> {
		const connection = this.connection;
		if (this.disposed || this.stateValue !== 'connected' || !connection) return;
		let timer: unknown = null;
		const timedOut = new Promise<boolean>((resolve) => {
			timer = this.timers.set(() => resolve(false), ms);
		});
		const answered = connection.request('server.status', {}).then(
			() => true,
			(error: unknown) => error instanceof HcError,
		);
		const alive = await Promise.race([answered, timedOut]);
		this.timers.clear(timer);
		if (alive || this.disposed || this.connection !== connection) return;
		this.subscription?.release();
		this.subscription = null;
		connection.close();
		this.connection = null;
		this.dropped(new Error('herdr-core did not answer'));
	}

	/** One JSON-RPC call over the connection as it is now. */
	request<T>(method: string, params: unknown = {}): Promise<T> {
		const connection = this.connection;
		if (this.disposed || !connection || connection.isEnded || !connection.hello) {
			return Promise.reject(new Error('not connected to herdr-core'));
		}
		if (this.earlyFor === connection && this.prefetched.size > 0) {
			const key = requestKey(method, params);
			const answer = this.prefetched.get(key);
			if (answer) {
				this.prefetched.delete(key);
				return answer as Promise<T>;
			}
		}
		return connection.request<T>(method, params);
	}

	/**
	 * Types `text` into a terminal's program as it stands, with no Enter
	 * (#144): what an image's bracketed paste needs, which `terminal.send`
	 * cannot carry (it presses the submit key itself, and strips an embedded
	 * end-of-paste). There is no raw-input method, so this is one short
	 * attach on the terminal's own grid, `resumed` so it takes no size, its
	 * output ignored, the bytes as AUTOMATIC_INPUT where both ends have it
	 * (not a person's activity, so a `terminal.send` right after it is not
	 * held for hc's quiet period) and as DATA on a core without it, then
	 * CLOSE. Frames go out in order on the one pipe, so the input is in before
	 * anything sent after this resolves (measured 2026-11-06, hc 0.1.18,
	 * `docs/architecture.md`, "Images in prompts"). Rejects, sending nothing,
	 * when `terminal.get` gives no size, so typing never changes the grid.
	 * Also how a dialog answer types (#164, `hcScreenAccess`) when its text
	 * cannot go key by key.
	 *
	 * The CLOSE is what can resize (#172, measured 2026-11-06, hc 0.1.18): it
	 * puts a terminal back to hc's headless size, 200x120, when no other
	 * viewer that is not an observer stays attached, whatever this attach
	 * sent. So this also rejects, attaching nothing, a terminal at another
	 * size unless one of this plugin's own terminal tabs holds it; viewers
	 * outside the plugin cannot be seen, so a terminal only they hold is
	 * refused too.
	 */
	async input(terminal: string, text: string): Promise<void> {
		const connection = this.connection;
		if (this.disposed || !connection || connection.isEnded || !connection.hello) {
			throw new Error('not connected to herdr-core');
		}
		const record = await connection.request<{ address?: unknown; cols?: unknown; rows?: unknown } | null>(
			'terminal.get',
			{ terminal },
		);
		// Never a guessed grid: on a core without AUTOMATIC_INPUT the bytes go
		// as DATA, which makes this attach the size leader at its cols/rows.
		const cols = typeof record?.cols === 'number' && record.cols > 0 ? record.cols : null;
		const rows = typeof record?.rows === 'number' && record.rows > 0 ? record.rows : null;
		if (cols === null || rows === null) throw new Error('herdr-core did not say the terminal’s size');
		const address = typeof record?.address === 'string' && record.address ? record.address : terminal;
		const headless = cols === HC_HEADLESS_SIZE.cols && rows === HC_HEADLESS_SIZE.rows;
		if (!headless && !holdsViewer(connection, address)) {
			throw new Error(
				`typing here would resize the terminal from ${cols}x${rows} to ${HC_HEADLESS_SIZE.cols}x${HC_HEADLESS_SIZE.rows} (herdr-core does that when the typing ends and nothing else is attached); open its terminal tab first`,
			);
		}
		const stream = await attachTerminal(
			connection,
			{ terminal, cols, rows, history: 0, resumed: true },
			{ data: () => undefined, closed: () => undefined },
		);
		stream.reply(text);
		stream.detach();
	}

	/** Whether the core lists `method` in its `hello`; false while not connected. */
	hasMethod(method: string): boolean {
		return this.connection?.hello?.methods.includes(method) === true;
	}

	/** Nothing to do: there is no socket path (ADR-0005). */
	setSocketPath(): void {}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.stateValue = 'disposed';
		this.clearTimer('retry');
		this.clearTimer('stall');
		this.subscription?.release();
		this.subscription = null;
		this.connection?.close();
		this.connection = null;
		this.handlers.clear();
		this.options.onDispose?.();
	}

	private open(): Promise<HcHello> {
		if (this.opening) return this.opening;
		this.stateValue = this.stateValue === 'idle' ? 'connecting' : this.stateValue;
		const pipeline = !this.pipelineRefused;
		const connection = new HcConnection({
			argv: this.options.argv,
			env: this.options.env,
			spawn: this.options.spawn,
			onExit: (error) => this.onConnectionEnded(connection, error),
			pipeline,
		});
		this.connection = connection;
		const handshake = connection.open();
		// What the stream needs goes with the `hello`, in its round trip
		// (pipelined), or right behind its answer: never one after the other.
		if (pipeline) this.sendEarly(connection);
		else void handshake.then(() => this.sendEarly(connection), () => undefined);
		const opening = handshake.then(
			(hello) => {
				const mismatch = connection.mismatch;
				if (mismatch && !this.mismatchReported) {
					this.mismatchReported = true;
					this.options.onMismatch?.(mismatch);
				}
				return hello;
			},
			(error: unknown) => {
				// A handshake that failed leaves nothing worth keeping open.
				connection.close();
				// Dial again at once with `hello` alone, which can ask again
				// without a generation and warn (ADR-0005), and keep it so.
				if (error instanceof HcPipelineRefused && !this.disposed) {
					this.pipelineRefused = true;
					this.opening = null;
					return this.open();
				}
				throw error instanceof Error ? error : new Error(String(error));
			},
		);
		this.opening = opening;
		void opening.then(
			() => {
				if (this.opening === opening) this.opening = null;
			},
			() => {
				if (this.opening === opening) this.opening = null;
			},
		);
		return opening;
	}

	/**
	 * `events.subscribe` (when the stream is wanted) and the prime requests,
	 * sent on a connection that is opening, kept for {@link startStream} and
	 * {@link request}. Their rejections are handled where they are taken.
	 */
	private sendEarly(connection: HcConnection): void {
		if (this.disposed || connection.isEnded || this.connection !== connection) return;
		if (!this.streaming && !this.options.subscribeEagerly) return;
		this.earlyFor = connection;
		this.prefetched = new Map();
		const subscribe = connection.request<Record<string, unknown>>('events.subscribe', {});
		subscribe.catch(() => undefined);
		this.earlySubscribe = subscribe;
		for (const { method, params } of this.options.primeRequests ?? []) {
			const answer = connection.request<unknown>(method, params);
			answer.catch(() => undefined);
			this.prefetched.set(requestKey(method, params), answer);
		}
	}

	/** The subscribe sent with this connection's `hello`, taken once. */
	private takeEarlySubscribe(connection: HcConnection): Promise<Record<string, unknown>> | undefined {
		if (this.earlyFor !== connection || !this.earlySubscribe) return undefined;
		const early = this.earlySubscribe;
		this.earlySubscribe = null;
		return early;
	}

	private async startStream(): Promise<void> {
		if (this.disposed) return;
		try {
			await this.ping();
			const connection = this.connection;
			if (this.disposed || !connection) return;
			// A connection opened before the stream was wanted (and not eagerly)
			// has no subscribe in flight yet: this is where it goes.
			if (this.earlyFor !== connection) this.sendEarly(connection);
			const subscription = await subscribeEvents(
				connection,
				{},
				{
					snapshot: (seq, terminals) => {
						this.touch();
						this.emit('snapshot', seq, terminals);
					},
					event: (event) => {
						this.touch();
						this.emit('event', event);
					},
					heartbeat: () => this.touch(),
					closed: (error) => this.onStreamClosed(connection, error),
				},
				this.takeEarlySubscribe(connection),
			);
			if (this.disposed || this.connection !== connection) {
				subscription.release();
				return;
			}
			this.subscription = subscription;
			this.backoff = RECONNECT_INITIAL_MS;
			this.lastErrorValue = null;
			this.stoppedValue = false;
			this.stateValue = 'connected';
			this.connectedAt = this.now();
			this.emit('connected');
			// The prime ran inside that edge and took what it asked for; an
			// answer nobody took is not served later, when it may be stale.
			this.prefetched.clear();
		} catch (error) {
			if (this.disposed) return;
			const failure = error instanceof Error ? error : new Error(String(error));
			this.lastErrorValue = failure;
			this.connection?.close();
			this.connection = null;
			this.scheduleRetry();
		}
	}

	private onStreamClosed(connection: HcConnection, error: Error | null): void {
		if (this.disposed || this.connection !== connection) return;
		this.subscription = null;
		// A closed event channel on a live process is still a lost stream: the
		// whole connection is redialled, which also covers a wedged process.
		connection.close();
		this.connection = null;
		this.dropped(error ?? new Error('herdr-core closed the event stream'));
	}

	private onConnectionEnded(connection: HcConnection, error: Error | null): void {
		if (this.disposed || this.connection !== connection) return;
		this.connection = null;
		this.subscription = null;
		if (this.stateValue === 'connected') this.dropped(error);
	}

	private dropped(error: Error | null): void {
		this.clearTimer('stall');
		this.lastErrorValue = error;
		const wasConnected = this.stateValue === 'connected';
		if (wasConnected) this.emit('disconnected', error);
		// A connection that had been up a while is redialled at once: the line
		// or the core is usually back already. One that drops right after
		// coming up waits the backoff, so a flapping core is not hammered.
		const settled = this.connectedAt !== null && this.now() - this.connectedAt >= RECONNECT_INITIAL_MS;
		this.connectedAt = null;
		this.scheduleRetry(wasConnected && settled);
	}

	/** `now`: the first redial after losing a live connection, at once; the backoff counts from the next. */
	private scheduleRetry(now = false): void {
		if (this.disposed || !this.streaming) return;
		this.stateValue = 'reconnecting';
		if (this.retryTimer !== null) return;
		const delay = now ? 0 : this.backoff;
		if (!now) this.backoff = Math.min(this.backoff * 2, RECONNECT_MAX_MS);
		const chosen = this.options.retryDelay ? this.options.retryDelay(delay) : delay;
		if (chosen === null) {
			this.stoppedValue = true;
			return;
		}
		this.retryTimer = this.timers.set(() => {
			this.retryTimer = null;
			void this.startStream();
		}, chosen);
	}

	/** Any sign of life on the stream pushes the stall deadline out. */
	private touch(): void {
		this.clearTimer('stall');
		if (this.disposed) return;
		this.stallTimer = this.timers.set(() => {
			this.stallTimer = null;
			const connection = this.connection;
			if (!connection || this.disposed) return;
			this.subscription?.release();
			this.subscription = null;
			connection.close();
			this.connection = null;
			this.dropped(new Error('herdr-core stopped sending heartbeats'));
		}, STALL_MS);
	}

	private clearTimer(which: 'retry' | 'stall'): void {
		const handle = which === 'retry' ? this.retryTimer : this.stallTimer;
		if (handle === null) return;
		this.timers.clear(handle);
		if (which === 'retry') this.retryTimer = null;
		else this.stallTimer = null;
	}

	private emit<K extends keyof HcClientEventMap>(type: K, ...args: HcClientEventMap[K]): void {
		const set = this.handlers.get(type);
		if (!set) return;
		for (const handler of [...set]) {
			try {
				(handler as unknown as (...rest: HcClientEventMap[K]) => void)(...args);
			} catch {
				// A bad listener must not take the stream down.
			}
		}
	}
}

/** POSIX single-quoting for one word of a remote command line. */
export function shellQuote(word: string): string {
	if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(word)) return word;
	return `'${word.replace(/'/g, `'\\''`)}'`;
}

/**
 * The remote half of `ssh -T host …`: the runtime's binary when it names one
 * (a leading `~/` is the remote home), else herdr-core's own lookup — `hc` or
 * `herdr-core` on the PATH, then `~/.local/bin` — which is how the core
 * itself dials a machine (`machines.rs`), because non-interactive SSH rarely
 * has the login PATH. Wrapped in `sh -c` so a fish or nu login shell parses
 * it the same way.
 */
export function remoteConnectCommand(binary: string): string {
	const windows = windowsRemoteConnectCommand(binary);
	if (windows) return windows;
	return `sh -c ${shellQuote(remoteConnectScript(binary))}`;
}

/**
 * A Windows host has no `sh`; its OpenSSH server runs the command with
 * `cmd.exe` (or PowerShell, when the host made that the default shell). So a
 * runtime whose remote binary is a Windows program, `hc.exe` or a `C:\…`
 * path, gets that program and `connect`, nothing else: `hc.exe connect`
 * reads the same in both shells, and a path with a space is double-quoted,
 * which cmd.exe takes. A character either shell would read (`"%&|<>^$\``)
 * is refused rather than escaped. Null for anything else.
 */
export function windowsRemoteConnectCommand(binary: string): string | null {
	const trimmed = binary.trim();
	if (!/\.exe$/i.test(trimmed) && !/^[A-Za-z]:[\\/]/.test(trimmed)) return null;
	if (/["%&|<>^$`]/.test(trimmed)) throw new Error(`the remote hc path cannot be passed to Windows as it is: ${trimmed}`);
	return /\s/.test(trimmed) ? `"${trimmed}" connect` : `${trimmed} connect`;
}

/** The script {@link remoteConnectCommand} runs under `sh -c`, unquoted (WSL passes it as argv). */
export function remoteConnectScript(binary: string): string {
	const trimmed = binary.trim();
	if (trimmed) {
		const path = trimmed.startsWith('~/') ? `"$HOME"/${shellQuote(trimmed.slice(2))}` : shellQuote(trimmed);
		return `exec ${path} connect`;
	}
	return (
		'p=$(command -v hc || command -v herdr-core) || p=$HOME/.local/bin/herdr-core; ' +
		'[ -x "$p" ] || { echo "herdr-core is not installed here" >&2; exit 127; }; ' +
		'exec "$p" connect'
	);
}

/** SSH options for a line that must never prompt and must notice a dead peer. */
export const HC_SSH_OPTIONS = [
	'-o',
	'BatchMode=yes',
	'-o',
	'ConnectTimeout=10',
	'-o',
	'ServerAliveInterval=15',
	'-o',
	'ServerAliveCountMax=4',
] as const;

/** `ssh -T <options> <host> sh -c '… connect'`: the same transport, remotely. */
export function sshConnectArgv(host: string, binary: string): string[] {
	const target = host.trim();
	if (!target) throw new Error('the runtime has no SSH host');
	return ['ssh', '-T', ...HC_SSH_OPTIONS, target, remoteConnectCommand(binary)];
}
