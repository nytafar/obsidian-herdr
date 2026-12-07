/**
 * A terminal tab's session on a herdr-core terminal (ADR-0005): one
 * `hc connect` child process (or `ssh -T <host> … connect`) per tab, one
 * `terminal.attach` on it, behind the same {@link PaneSession} shape as
 * herdr's NDJSON bridge, so `PaneTerminal` drives either.
 *
 * What it does with the attach stream ([[herdr-core-api]] §3):
 *
 * - **First paint.** The attach reply comes before the paint, and the
 *   connection buffers frames for a channel nobody registered yet, so the
 *   paint is never lost. Every paint starts with CAN and a full reset, and is
 *   emitted as a `full` frame. The first paint of an attach carries the
 *   scrollback (`history`), so it is prefixed with an erase-scrollback: the
 *   core's history, with its colours, replaces whatever text the tab replayed
 *   from before a suspend.
 * - **Credit.** The core sends 256 KiB, then waits for credit. The tab returns
 *   credit through {@link HcTerminalSession.consumed} once the bytes are
 *   written into the renderer, so a renderer that falls behind slows the
 *   stream instead of growing a queue; a viewer more than 4 MiB behind gets a
 *   fresh repaint from the core.
 * - **Control and observe.** Control attaches as a viewer, which takes the
 *   shared terminal's size at once (last active viewer wins); it types with
 *   DATA, resizes with RESIZE, tells the core its cell size with FACTS and
 *   whether it has the keyboard focus with FOCUS (gaining it is activity, and
 *   the core passes `CSI I`/`CSI O` on to a program that asked for them). A
 *   tab whose size is only a placeholder (its host had no box yet) attaches
 *   `resumed` and takes the size with its first real one.
 *   Emulator replies (DA, DSR, …) go as AUTOMATIC_INPUT when both the hello
 *   and the attach advertise it, else as DATA. Observe attaches with
 *   `observe: true` and `resize_notifications: true`, and never sends input
 *   or a resize; the core would drop them anyway.
 * - **The grid.** The stream is the program's own bytes at the terminal's one
 *   size, so the tab's renderer follows it: an observer from the RESIZE
 *   notifications (or the record and `size` events when a core cannot
 *   notify), a controller from the attach record, the subscribe snapshot and
 *   `size` events that are not its own, which means another viewer typed or
 *   resized last. A resumed attach is not the size leader (herdr-core
 *   `viewers.rs`: no activity yet), and a `size` event missed while
 *   disconnected never comes again, so the record is what it starts from.
 *   Emitted as `grid`.
 * - **Ends.** A CLOSE with a reason is the program ending; the tab shows it.
 *   A `restarted` terminal (a kept one after a loss) is attached again on its
 *   own; `finished` and `removed` end the session for good. `finished` waits
 *   (briefly) for the core's own CLOSE, which comes after the output still
 *   queued for the stream, so the program's last screen is not cut off. When
 *   the `hc connect` process dies after an attach, or the core closes the
 *   stream without a reason, the session dials again with backoff and attaches
 *   with `resumed: true`, so it does not take the size from someone else. A
 *   dial or attach that fails is retried the same way once the tab has been
 *   attached, and before that when the error is a passing one (`unavailable`
 *   while a kept terminal recovers, a timeout); anything else ends the tab
 *   with the reason.
 * - **Seen.** A filtered `events.subscribe {terminal}` on the same connection
 *   keeps the terminal's record (turn, labels, status), and a
 *   {@link SeenTracker} writes `herdr.seen=<turn>` while the view says a
 *   person is looking.
 *
 * - **Never into a controlled agent's stream face** (ADR-0021): keystrokes,
 *   pastes and emulator replies are dropped for a terminal whose record (the
 *   subscription's, else the attach reply's) carries the `gjetr.stream`
 *   label on its stream face. Its stdin is the protocol, or after a rapid
 *   loss a shell that would run a JSON line; the view refuses such a tab
 *   too, once its scope lists the pane, and this holds before that.
 *
 * Wheel scrolling is the client's: hc has no scroll method, so
 * {@link HcTerminalSession.scroll} answers false. A program that asked for
 * mouse reports gets SGR wheel reports from `PaneTerminal` (the stream carries
 * its modes); otherwise the renderer scrolls its own scrollback.
 *
 * No Obsidian and no Node import; the process and the timers are injected.
 */

import type {
	FrameMeta,
	TerminalSessionEventMap,
	TerminalSessionMode,
} from '../bridge/terminalSession';
import { clearTimer as clearHostTimer, setTimer as setHostTimer, type HostTimer } from '../hostTimers';
import { utf8Bytes } from '../bytes';
import { HcError, HcTimeoutError, type HcConnection, type HcEnv, type HcSpawn, type HcTimers } from './connection';
import { HcTerminalLink } from './terminalLink';
import { isStreamFace, LABEL_SEEN, TerminalStore, parseTerminal } from './model';
import { SeenTracker } from './seen';
import {
	attachTerminal,
	subscribeEvents,
	type EventSubscription,
	type HcAttachStream,
	type HcCloseReason,
	type HcEvent,
} from './streams';

/** Scrollback lines in the first paint, as herdr-app asks for. */
export const ATTACH_HISTORY_LINES = 2000;
/** First and longest wait before dialling or attaching again. */
export const RETRY_INITIAL_MS = 1000;
export const RETRY_MAX_MS = 30_000;
/** How long `dispose` waits for the child after stdin EOF (it is killed at 1 s). */
const DISPOSE_WAIT_MS = 1500;
/** After `finished`, how long the stream may take to bring the core's CLOSE. */
export const FINISH_DRAIN_MS = 3000;
/** How long the core may take to answer `terminal.attach` before the link counts as wedged. */
export const ATTACH_TIMEOUT_MS = 15_000;
/** Error kinds that say "not now" rather than "never" (herdr-core's `RpcError` kinds). */
const TRANSIENT_KINDS = new Set(['unavailable', 'unreachable', 'busy']);
/** Input is sent in frames of at most this much. */
const INPUT_CHUNK_BYTES = 64 * 1024;

/**
 * How much typing a control session keeps while it dials for its first
 * attach, to send once the stream is there ("Open in terminal", spec 0.12.0,
 * §10.1: the user's next keystroke reaches the TUI). More than this is not a
 * person typing, and is dropped as before.
 */
const EARLY_INPUT_MAX_BYTES = 16 * 1024;
/** Own sizes still in flight that a `size` event may echo. */
const RECENT_SIZES = 4;

const CAN = 0x18;
/** Erase the scrollback: the first paint brings the core's own. */
const ERASE_SCROLLBACK = Uint8Array.of(0x1b, 0x5b, 0x33, 0x4a);

export type HcSessionTimers = HcTimers;

/**
 * The half's timers (`src/hostTimers.ts`, ADR-0012); desktop passes Node's
 * own as well (`runtime/herdrCoreKind.ts`).
 */
const defaultTimers: HcSessionTimers = {
	setTimeout: (callback, ms) => setHostTimer(callback, ms),
	clearTimeout: (handle) => clearHostTimer(handle as HostTimer),
};

export interface HcTerminalSessionOptions {
	/**
	 * The runtime's terminal link (ADR-0020): the tab attaches on it as one
	 * channel among the runtime's tabs. Without one, the session dials a link
	 * of its own from {@link argv} and {@link spawn}, closed with the session.
	 */
	link?: HcTerminalLink;
	/**
	 * `hc connect`'s argv, or how to find it: a local runtime that has not
	 * discovered its binary yet resolves it on the first start. Only without
	 * a {@link link}.
	 */
	argv?: readonly string[] | (() => Promise<readonly string[]>);
	/** `t7`, a name, or `machine/t7`. */
	target: string;
	mode: TerminalSessionMode;
	cols: number;
	rows: number;
	env?: HcEnv;
	/** Only without a {@link link}. */
	spawn?: HcSpawn;
	timers?: HcSessionTimers;
	/** Scrollback lines in the first paint; {@link ATTACH_HISTORY_LINES} by default. */
	history?: number;
	/**
	 * `cols`/`rows` are a placeholder (the tab's host had no box): a
	 * controller attaches `resumed` and takes the size only with the first
	 * {@link HcTerminalSession.resize}.
	 */
	provisionalSize?: boolean;
	/** The clock a drop is timed on; `Date.now` by default. */
	now?: () => number;
	/**
	 * What the transport knows of a failure that the error does not say: a
	 * relay's close code (spec-relay-daemon, section 1). A delay and the
	 * words for it retry after that delay, before the first attach too; null
	 * leaves the failure to the usual handling.
	 */
	retryAfter?: (error: unknown) => { delayMs: number; message: string } | null;
	/**
	 * The one gate this tab's input passes (spec 0.12.0, E9): false keeps
	 * keystrokes, pastes and reported mouse input off the terminal at
	 * `address`. Read per write, from the local copy only. Open when absent.
	 */
	inputGate?: (address: string) => boolean;
}

type Listener<K extends keyof TerminalSessionEventMap> = (...args: TerminalSessionEventMap[K]) => void;
type AnyListener = (...args: unknown[]) => void;

function clampDimension(value: number): number {
	if (!Number.isFinite(value)) return 1;
	return Math.min(65535, Math.max(1, Math.trunc(value)));
}

/** A failure that may pass by itself: worth a retry even before the first attach. */
function isTransient(error: unknown): boolean {
	if (error instanceof HcTimeoutError) return true;
	return error instanceof HcError && TRANSIENT_KINDS.has(error.kind);
}

function messageOf(error: unknown): string {
	if (error instanceof HcError) return `${error.message} (${error.kind})`;
	return error instanceof Error ? error.message : String(error);
}

/**
 * The tab's status text for a program that ended. Every final ending says
 * "exited", which is what the status strip reads as nothing to reconnect to;
 * a loss (the holder went, the core stopped) does not, as the core restarts
 * a kept terminal and the session attaches again.
 */
export function describeEnd(end: HcCloseReason | null): string {
	const reason = end?.reason ?? null;
	if (reason === 'exited' || reason === null) {
		if (end?.exitCode !== null && end?.exitCode !== undefined) {
			return `the program exited with code ${end.exitCode}`;
		}
		if (end?.signal !== null && end?.signal !== undefined) return `the program exited on signal ${end.signal}`;
		return 'the program exited';
	}
	if (reason === 'killed' || reason === 'signaled') {
		const signal = end?.signal !== null && end?.signal !== undefined ? ` by signal ${end.signal}` : '';
		return `the program exited: ${reason === 'killed' ? 'killed' : 'signalled'}${signal}`;
	}
	return `the program was lost (${reason}); waiting for herdr-core to restart it`;
}

function closeReasonOf(data: unknown): HcCloseReason {
	const value = (typeof data === 'object' && data !== null ? data : {}) as Record<string, unknown>;
	return {
		reason: typeof value.reason === 'string' ? value.reason : null,
		exitCode: typeof value.exit_code === 'number' ? value.exit_code : null,
		signal: typeof value.signal === 'number' || typeof value.signal === 'string' ? value.signal : null,
	};
}

/** The terminal record's grid, when it carries one. */
function gridOf(record: unknown): { cols: number; rows: number } | null {
	const value = (typeof record === 'object' && record !== null ? record : {}) as Record<string, unknown>;
	const { cols, rows } = value;
	return typeof cols === 'number' && typeof rows === 'number' && cols > 0 && rows > 0 ? { cols, rows } : null;
}

/** A copy, never a view on the decoder's chunk (see the herdr bridge's `decodeBase64`). */
function copyBytes(parts: readonly Uint8Array[]): Uint8Array {
	const total = parts.reduce((sum, part) => sum + part.length, 0);
	const out = new Uint8Array(total);
	let at = 0;
	for (const part of parts) {
		out.set(part, at);
		at += part.length;
	}
	return out;
}

export class HcTerminalSession {
	private readonly options: HcTerminalSessionOptions;
	private readonly timers: HcSessionTimers;
	private readonly listeners = new Map<string, Set<AnyListener>>();
	private readonly store = new TerminalStore();
	private readonly seen: SeenTracker;

	private readonly link: HcTerminalLink;
	/** Whether {@link link} is this session's own, closed with it. */
	private readonly ownLink: boolean;
	/** Lets go of {@link link}; null while the session does not hold it. */
	private releaseLink: (() => void) | null = null;
	/** Stops hearing of {@link connection}'s end. */
	private unwatch: (() => void) | null = null;
	private connection: HcConnection | null = null;
	/** The connection whose generation mismatch was told already. */
	private toldMismatch: HcConnection | null = null;
	/** The connection an attach last succeeded on: its death is worth a redial. */
	private attachedOn: HcConnection | null = null;
	private stream: HcAttachStream | null = null;
	private subscription: EventSubscription | null = null;
	/** The attach whose bytes are shown; an older stream's are dropped. */
	private token = 0;
	/** Bytes of the current attach delivered and not yet credited back. */
	private outstanding = 0;
	/** Credit owed while the attach reply had not been read yet. */
	private creditBacklog = 0;
	private frameSeq = 0;
	private address: string | null = null;

	private lastCols: number;
	private lastRows: number;
	private cell: [number, number] | null = null;
	private readonly recentSizes: { cols: number; rows: number }[] = [];
	/** The shared grid last emitted as not this session's own. */
	private foreignGrid: { cols: number; rows: number } | null = null;

	private started = false;
	private disposed = false;
	/** Ended for good: nothing to attach to any more. */
	private ended = false;
	private everAttached = false;
	/** Keystrokes typed before the first attach answered, sent once it has ({@link EARLY_INPUT_MAX_BYTES}). */
	private earlyInput: Uint8Array[] = [];
	private earlyInputBytes = 0;
	/** A `closed` is showing that a later attach has to take back. */
	private closedShown: string | null = null;
	/** The stream closed with a reason; a `restarted` attaches again. */
	private awaitingRestart = false;
	private retryTimer: unknown = null;
	private backoff = RETRY_INITIAL_MS;
	/** The one immediate try after a drop was spent; the backoff counts from here. */
	private retriedSoon = false;
	/** When the last attach took; a link that drops right after it is not redialled at once. */
	private attachedAt: number | null = null;
	/** Whether {@link lastCols}/{@link lastRows} are a real grid, worth taking the size with. */
	private sized: boolean;
	/** `finished` arrived; the stream drains to the core's CLOSE, then the session ends with this. */
	private drainReason: string | null = null;
	private drainTimer: unknown = null;
	/** Whether the tab has the keyboard focus, as last told; kept while there is no stream. */
	private hasFocus = false;
	/**
	 * A focus gained while there was no stream, or no real size, still owed
	 * to the program; paid once this tab is the size leader anyway.
	 */
	private focusOwed = false;
	private disposing: Promise<void> | null = null;

	constructor(options: HcTerminalSessionOptions) {
		this.options = options;
		this.timers = options.timers ?? defaultTimers;
		this.ownLink = !options.link;
		this.link =
			options.link ??
			new HcTerminalLink({
				argv: options.argv ?? [],
				env: options.env,
				spawn:
					options.spawn ??
					(() => {
						throw new Error('herdr-core terminal session has neither a link nor a spawn');
					}),
				timers: this.timers,
				idleMs: 0,
			});
		this.lastCols = clampDimension(options.cols);
		this.lastRows = clampDimension(options.rows);
		this.sized = options.provisionalSize !== true;
		this.seen = new SeenTracker((turn) => this.writeSeen(turn));
	}

	get mode(): TerminalSessionMode {
		return this.options.mode;
	}

	/**
	 * `dispose()` sends CLOSE on the attach and the subscription before it
	 * returns. On a shared link the writes keep their order, so the next
	 * session's attach never overtakes it; a link of the session's own goes
	 * in its own time, which at worst leaves the new attach holding the size.
	 * Either way a restart need not wait for this session to finish going.
	 */
	readonly releasesAtOnce = true;

	get size(): { cols: number; rows: number } {
		return { cols: this.lastCols, rows: this.lastRows };
	}

	/** Whether the stream is attached now; `attached` is said each time it becomes so. */
	get attached(): boolean {
		return this.stream !== null && !this.disposed;
	}

	/** Whether input would reach the program now. */
	get writable(): boolean {
		return this.options.mode === 'control' && this.stream !== null && !this.disposed;
	}

	on<K extends keyof TerminalSessionEventMap>(event: K, listener: Listener<K>): this {
		let set = this.listeners.get(event);
		if (!set) {
			set = new Set();
			this.listeners.set(event, set);
		}
		set.add(listener as unknown as AnyListener);
		return this;
	}

	off<K extends keyof TerminalSessionEventMap>(event: K, listener: Listener<K>): this {
		this.listeners.get(event)?.delete(listener as unknown as AnyListener);
		return this;
	}

	/** Dials and attaches. Safe to call once; later calls are ignored. */
	start(): this {
		if (this.started || this.disposed) return this;
		this.started = true;
		this.releaseLink = this.link.hold();
		void this.connect();
		return this;
	}

	/**
	 * Whether the terminal is a controlled agent's stream face, by the newest
	 * record this session has: the subscription's, else the attach reply's.
	 */
	private streamFace(): boolean {
		const address = this.address ?? this.options.target;
		return isStreamFace(this.store.get(address) ?? parseTerminal(this.stream?.terminal));
	}

	/** Keystrokes and pastes: DATA, human activity. Control mode only; never into a controlled agent's stream face. */
	input(data: string | Uint8Array): boolean {
		const stream = this.stream;
		if (!stream) return this.keepEarly(data);
		if (this.options.mode !== 'control' || this.disposed || this.streamFace()) return false;
		if (this.options.inputGate && !this.options.inputGate(this.address ?? this.options.target)) return false;
		const bytes = typeof data === 'string' ? utf8Bytes(data) : data;
		for (let at = 0; at < bytes.length; at += INPUT_CHUNK_BYTES) {
			stream.write(bytes.subarray(at, at + INPUT_CHUNK_BYTES));
		}
		return true;
	}

	/**
	 * Typing while a control session dials for its first attach: kept, up to
	 * {@link EARLY_INPUT_MAX_BYTES}, and sent through {@link input} once the
	 * stream is there, so the first keystroke after "Open in terminal" is not
	 * lost (spec 0.12.0, §10.1). Only before the first attach: a session that
	 * attached once and dropped says so, and what is typed then is not sent
	 * later to a program that may have moved on.
	 */
	private keepEarly(data: string | Uint8Array): boolean {
		if (this.options.mode !== 'control' || this.disposed || this.ended || !this.started || this.everAttached) return false;
		if (this.options.inputGate && !this.options.inputGate(this.address ?? this.options.target)) return false;
		const bytes = typeof data === 'string' ? utf8Bytes(data) : data;
		if (this.earlyInputBytes + bytes.length > EARLY_INPUT_MAX_BYTES) return false;
		this.earlyInput.push(bytes);
		this.earlyInputBytes += bytes.length;
		return true;
	}

	private dropEarly(): void {
		this.earlyInput = [];
		this.earlyInputBytes = 0;
	}

	/** Sends what was typed before the first attach, each piece through the gate again. */
	private sendEarly(): void {
		const early = this.earlyInput;
		this.earlyInput = [];
		this.earlyInputBytes = 0;
		for (const bytes of early) this.input(bytes);
	}

	/** Emulator replies: AUTOMATIC_INPUT when both ends support it, else DATA. */
	reply(data: string | Uint8Array): boolean {
		const stream = this.stream;
		if (!stream || this.options.mode !== 'control' || this.disposed || this.streamFace()) return false;
		stream.reply(data);
		return true;
	}

	/**
	 * The renderer's grid. A controller sends it as RESIZE (and its cell size
	 * as FACTS), which takes the shared terminal's size; an observer only
	 * remembers it for its next attach, which never resizes anything.
	 */
	resize(cols: number, rows: number, cellWidthPx?: number, cellHeightPx?: number): boolean {
		this.lastCols = clampDimension(cols);
		this.lastRows = clampDimension(rows);
		this.sized = true;
		const cell = this.cellOf(cellWidthPx, cellHeightPx);
		const cellChanged = cell !== null && (this.cell?.[0] !== cell[0] || this.cell?.[1] !== cell[1]);
		if (cell) this.cell = cell;
		const stream = this.stream;
		if (this.options.mode !== 'control' || !stream || this.disposed) return false;
		this.noteOwnSize();
		stream.resize(this.lastCols, this.lastRows);
		if (cellChanged && cell) stream.facts({ cell });
		// The RESIZE just made this tab the leader, so the focus costs nothing.
		this.payFocus(stream);
		return true;
	}

	/**
	 * The tab's keyboard focus, as FOCUS. Gaining it is activity, so it takes
	 * the shared size, which a tab with only a placeholder grid does not do.
	 * The core passes it on as `CSI I`/`CSI O` to a program that enabled mode
	 * 1004, so the renderer's own focus reports must not go as well.
	 */
	focus(gained: boolean): boolean {
		if (this.options.mode !== 'control' || this.disposed) return false;
		this.hasFocus = gained;
		this.focusOwed = false;
		const stream = this.stream;
		if (gained && (!stream || !this.sized)) {
			// Told on the first attach that takes the size, or with the first
			// real size; never on a resumed one, which must not take it.
			this.focusOwed = true;
			return false;
		}
		if (!stream) return false;
		if (gained) this.noteOwnSize();
		stream.focus(gained);
		return true;
	}

	/** Sends a focus gained before the stream (or a real size) was there. */
	private payFocus(stream: HcAttachStream): void {
		if (!this.focusOwed || !this.hasFocus || !this.sized) return;
		this.focusOwed = false;
		stream.focus(true);
	}

	/** hc has no scroll method: the client reports or scrolls the wheel itself. */
	scroll(): boolean {
		return false;
	}

	/** Bytes written into the renderer: hands that much credit back. */
	consumed(bytes: number): void {
		const credit = Math.min(Math.max(0, Math.trunc(bytes)), this.outstanding);
		if (credit <= 0) return;
		this.outstanding -= credit;
		if (this.stream) this.stream.credit(credit);
		else this.creditBacklog += credit;
	}

	/**
	 * A fresh full paint, for a renderer rebuilt under a live session: the
	 * stream is the program's raw bytes, so a new terminal needs the core's
	 * screen, not the text the old one held. Attached again with
	 * `resumed: true`, before the old stream is let go, so the size stays put.
	 */
	repaint(): void {
		if (this.disposed || this.ended || !this.connection || !this.stream) return;
		void this.attach(this.connection, true).catch((error: unknown) => this.fail(error));
	}

	/** Whether a person is in front of this tab: shares `herdr.seen` while so. */
	setLooking(looking: boolean): void {
		this.seen.setLooking(looking);
	}

	/**
	 * Detaches and lets go of the link. On a shared link that is all, and it
	 * resolves at once; a link of the session's own is closed, and this waits
	 * (briefly) for its child to go. Idempotent; nothing is emitted after it.
	 */
	dispose(): Promise<void> {
		if (this.disposing) return this.disposing;
		this.disposed = true;
		this.teardown();
		const gone = this.ownLink ? this.link.whenGone() : Promise.resolve();
		this.disposing = new Promise<void>((resolve) => {
			const timer = this.timers.setTimeout(resolve, DISPOSE_WAIT_MS);
			void gone.then(() => {
				this.timers.clearTimeout(timer);
				resolve();
			});
		}).then(() => {
			this.listeners.clear();
		});
		return this.disposing;
	}

	private now(): number {
		return this.options.now?.() ?? Date.now();
	}

	private cellOf(width?: number, height?: number): [number, number] | null {
		if (width === undefined || height === undefined) return null;
		if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
		return [Math.round(width), Math.round(height)];
	}

	private noteOwnSize(): void {
		const last = this.recentSizes.at(-1);
		if (last?.cols === this.lastCols && last.rows === this.lastRows) return;
		this.recentSizes.push({ cols: this.lastCols, rows: this.lastRows });
		if (this.recentSizes.length > RECENT_SIZES) this.recentSizes.shift();
	}

	private async connect(): Promise<void> {
		let connection: HcConnection;
		try {
			// The link's connection: open already, or one dial shared by every
			// tab asking now (ADR-0020).
			connection = await this.link.open();
		} catch (error) {
			if (this.disposed || this.ended) return;
			this.fail(error);
			return;
		}
		if (this.disposed || this.ended) return;
		if (this.connection !== connection) {
			this.unwatch?.();
			this.connection = connection;
			this.unwatch = this.link.onEnded(connection, (error) => this.onConnectionExit(connection, error));
		}
		const mismatch = connection.mismatch;
		if (mismatch && this.toldMismatch !== connection) {
			this.toldMismatch = connection;
			this.emit(
				'stderr',
				`herdr-core ${mismatch.version} speaks generation ${mismatch.server ?? 'unknown'}, this plugin ${mismatch.expected}`,
			);
		}
		try {
			await this.attach(connection, this.everAttached);
		} catch (error) {
			// The end handler has already let go of a dead connection, so only
			// a different live one means somebody else took over.
			if (this.superseded(connection)) return;
			this.fail(error);
		}
	}

	/** Whether another connection has taken this one's place. */
	private superseded(connection: HcConnection): boolean {
		return this.connection !== null && this.connection !== connection;
	}

	private async attach(connection: HcConnection, resumed: boolean): Promise<void> {
		const token = ++this.token;
		this.outstanding = 0;
		this.creditBacklog = 0;
		this.frameSeq = 0;
		const observe = this.options.mode === 'observe';
		// A placeholder grid is nobody's size: attach without taking it.
		const keepSize = resumed || (!observe && !this.sized);
		if (!observe && this.sized) this.noteOwnSize();
		const stream = await attachTerminal(
			connection,
			{
				terminal: this.address ?? this.options.target,
				cols: this.lastCols,
				rows: this.lastRows,
				history: this.options.history ?? ATTACH_HISTORY_LINES,
				observe,
				resizeNotifications: observe,
				resumed: keepSize,
				...(this.cell && !observe ? { display: { cell: this.cell } } : {}),
				timeoutMs: ATTACH_TIMEOUT_MS,
			},
			{
				data: (bytes) => this.onData(token, bytes),
				resize: (cols, rows) => {
					if (token === this.token) this.onGrid(cols, rows);
				},
				closed: (reason, error) => this.onStreamClosed(token, reason, error),
			},
		);
		if (this.disposed || token !== this.token || this.connection !== connection) {
			stream.detach();
			return;
		}
		const previous = this.stream;
		this.stream = stream;
		previous?.detach();
		if (this.creditBacklog > 0) {
			stream.credit(this.creditBacklog);
			this.creditBacklog = 0;
		}
		this.attachedOn = connection;
		this.everAttached = true;
		this.awaitingRestart = false;
		this.backoff = RETRY_INITIAL_MS;
		this.retriedSoon = false;
		this.attachedAt = this.now();
		const record = parseTerminal(stream.terminal);
		if (record) this.address = record.address;
		// An attach that took the size made this tab the leader: a focus it
		// was given while dialling reaches the program now.
		if (!observe && !keepSize) this.payFocus(stream);
		// The terminal's size now, read after this attach took (or did not take)
		// it; only an observer with notifications has RESIZE frames instead.
		if (this.followsRecord()) {
			const grid = gridOf(stream.terminal);
			if (grid) this.onGrid(grid.cols, grid.rows);
		}
		if (this.closedShown !== null) {
			this.closedShown = null;
			this.emit('reopened');
		}
		this.sendEarly();
		this.emit('attached');
		if (!this.subscription) await this.subscribe(connection);
	}

	private async subscribe(connection: HcConnection): Promise<void> {
		const address = this.address ?? this.options.target;
		try {
			const subscription = await subscribeEvents(
				connection,
				{ terminal: address },
				{
					snapshot: (seq, terminals) => {
						this.store.reset(seq, terminals);
						this.snapshotGrid(terminals);
						this.recordChanged();
					},
					event: (event) => this.onEvent(event),
					closed: () => {
						if (this.subscription === subscription) this.subscription = null;
					},
				},
			);
			if (this.connection !== connection || this.disposed) {
				// Answered after the tab let go: on a shared link the core keeps
				// a subscription until it is closed, so it is closed there too.
				subscription.close();
				return;
			}
			this.subscription = subscription;
		} catch (error) {
			if (this.connection === connection && !this.disposed) {
				this.emit('stderr', `herdr-core events: ${messageOf(error)}`);
			}
		}
	}

	/** Whether the grid comes from records and `size` events rather than RESIZE frames. */
	private followsRecord(): boolean {
		return !(this.options.mode === 'observe' && this.stream?.resizeNotifications === true);
	}

	/** The snapshot's grid for this terminal: newer than the attach record, if it moved since. */
	private snapshotGrid(terminals: readonly unknown[]): void {
		if (this.disposed || !this.followsRecord()) return;
		const address = this.address ?? this.options.target;
		const raw = terminals.find(
			(entry) => typeof entry === 'object' && entry !== null && (entry as { address?: unknown }).address === address,
		);
		const grid = gridOf(raw);
		if (grid) this.onGrid(grid.cols, grid.rows);
	}

	private recordChanged(): void {
		const address = this.address ?? this.options.target;
		this.seen.update(this.store.get(address) ?? null);
	}

	private onEvent(event: HcEvent): void {
		if (this.disposed) return;
		const address = this.address ?? this.options.target;
		if (event.terminal !== undefined && event.terminal !== address) return;
		this.store.apply(event);
		const data = event.data;
		switch (event.type) {
			case 'size': {
				const grid = gridOf(data);
				// An observer with notifications gets the same as RESIZE frames.
				if (grid && this.followsRecord()) this.onGrid(grid.cols, grid.rows);
				break;
			}
			case 'lost':
				if (this.awaitingRestart) this.showClosed(describeEnd(closeReasonOf(data)));
				break;
			case 'restarted':
				if (this.awaitingRestart && this.connection && !this.ended) {
					const connection = this.connection;
					void this.attach(connection, true).catch((error: unknown) => this.fail(error));
				}
				break;
			case 'finished':
				this.finishAfterDrain(describeEnd(closeReasonOf(data)));
				return;
			case 'removed':
				this.finish(`terminal ${this.options.target} not found (removed)`);
				return;
		}
		this.recordChanged();
	}

	private onData(token: number, bytes: Uint8Array): void {
		if (token !== this.token || this.disposed) return;
		const first = this.frameSeq === 0;
		const out = copyBytes(first ? [ERASE_SCROLLBACK, bytes] : [bytes]);
		this.outstanding += out.length;
		const meta: FrameMeta = {
			seq: ++this.frameSeq,
			encoding: 'ansi',
			width: this.lastCols,
			height: this.lastRows,
			full: bytes[0] === CAN,
		};
		this.emit('frame', out, meta);
	}

	/**
	 * The shared terminal's grid. A controller's own sizes (in flight, or the
	 * current one) are not news, except as the end of someone else's; anything
	 * else is the grid the renderer has to draw at.
	 */
	private onGrid(cols: number, rows: number): void {
		if (this.options.mode === 'control' && this.sized) {
			const own = this.recentSizes.some((size) => size.cols === cols && size.rows === rows);
			if (own) {
				if (this.foreignGrid) {
					this.foreignGrid = null;
					this.emit('grid', this.lastCols, this.lastRows);
				}
				return;
			}
		}
		if (this.foreignGrid?.cols === cols && this.foreignGrid.rows === rows) return;
		this.foreignGrid = { cols, rows };
		this.emit('grid', cols, rows);
	}

	private onStreamClosed(token: number, reason: HcCloseReason | null, error: Error | null): void {
		if (token !== this.token) return;
		this.stream = null;
		if (this.disposed || this.ended) return;
		// Drained to the core's CLOSE (or the connection went): the end the
		// `finished` event announced.
		if (this.drainReason !== null) {
			this.finish(reason ? describeEnd(reason) : this.drainReason);
			return;
		}
		// The connection went: its exit handler redials.
		if (error) return;
		if (reason) {
			this.showClosed(describeEnd(reason));
			if (!this.subscription) {
				this.finish(null);
				return;
			}
			this.awaitingRestart = true;
			return;
		}
		// Closed with no reason and not by us: attach again.
		this.scheduleRetry('herdr-core closed the stream');
	}

	private onConnectionExit(connection: HcConnection, error: Error | null): void {
		if (connection !== this.connection) return;
		this.connection = null;
		this.unwatch = null;
		this.stream = null;
		this.subscription = null;
		if (this.disposed || this.ended) return;
		if (this.drainReason !== null) {
			this.finish(this.drainReason);
			return;
		}
		// Before an attach on it, `connect` (or the attach) reports the failure:
		// the call it was waiting on rejects a moment after this.
		if (this.attachedOn !== connection) return;
		const told = this.options.retryAfter?.(error) ?? null;
		if (told) this.scheduleRetry(told.message, told.delayMs);
		// The first try after losing a live link goes at once: the line or the
		// core is usually back, and the other tabs of the link share the dial.
		else this.scheduleRetry(`herdr-core connection lost: ${error?.message ?? 'closed'}`, undefined, true);
	}

	/**
	 * A failed dial or attach: final when the terminal is gone; retried once
	 * the tab has been attached, or when the error may pass by itself; else
	 * final with the reason.
	 */
	private fail(error: unknown): void {
		if (this.disposed || this.ended) return;
		if (error instanceof HcError && error.kind === 'not_found') {
			this.finish(`terminal ${this.options.target} not found`);
			return;
		}
		if (error instanceof HcError && error.kind === 'finished') {
			this.finish(`the program exited: ${error.message}`);
			return;
		}
		const told = this.options.retryAfter?.(error) ?? null;
		if (told) {
			this.scheduleRetry(told.message, told.delayMs);
			return;
		}
		if (this.everAttached || isTransient(error)) {
			this.scheduleRetry(messageOf(error));
			return;
		}
		this.finish(messageOf(error));
	}

	/**
	 * Tries again after the backoff; or after `delayMs`, saying `message` as
	 * it is. `soon`: at once when the backoff has not started yet (a drop
	 * after an attach), then backing off from the next failure.
	 */
	private scheduleRetry(message: string, delayMs?: number, soon = false): void {
		if (this.retryTimer !== null || this.disposed || this.ended) return;
		this.showClosed(delayMs === undefined ? `${message}; trying again` : message);
		let delay: number;
		const settled = this.attachedAt !== null && this.now() - this.attachedAt >= RETRY_INITIAL_MS;
		if (delayMs === undefined && soon && settled && this.backoff === RETRY_INITIAL_MS && !this.retriedSoon) {
			this.retriedSoon = true;
			delay = 0;
		} else if (delayMs === undefined) {
			delay = this.backoff;
			this.backoff = Math.min(this.backoff * 2, RETRY_MAX_MS);
		} else {
			delay = delayMs;
		}
		this.retryTimer = this.timers.setTimeout(() => {
			this.retryTimer = null;
			if (this.disposed || this.ended) return;
			const connection = this.connection;
			if (connection && !connection.isEnded) {
				void this.attach(connection, this.everAttached).catch((error: unknown) => this.fail(error));
			} else {
				this.connection = null;
				void this.connect();
			}
		}, delay);
	}

	private showClosed(reason: string): void {
		// Typed for an attach that did not come: not sent to a later one.
		this.dropEarly();
		if (this.closedShown === reason) return;
		this.closedShown = reason;
		this.emit('closed', reason);
	}

	/**
	 * `finished` came on the events channel, which does not wait for the
	 * attach stream: output still queued there (for credit) comes first, then
	 * the core's CLOSE. A CLOSE of ours would drop that output, so the stream
	 * is left to drain, for a bounded time.
	 */
	private finishAfterDrain(reason: string): void {
		if (this.ended || this.disposed) return;
		if (!this.stream) {
			this.finish(reason);
			return;
		}
		if (this.drainReason !== null) return;
		this.drainReason = reason;
		this.drainTimer = this.timers.setTimeout(() => {
			this.drainTimer = null;
			this.finish(this.drainReason);
		}, FINISH_DRAIN_MS);
	}

	/** Ends the session for good: says why, lets everything go, then `exit`. */
	private finish(reason: string | null): void {
		if (this.ended || this.disposed) return;
		this.ended = true;
		if (reason) this.showClosed(reason);
		this.teardown();
		this.emit('exit', null, null);
	}

	private teardown(): void {
		this.dropEarly();
		if (this.retryTimer !== null) this.timers.clearTimeout(this.retryTimer);
		this.retryTimer = null;
		if (this.drainTimer !== null) this.timers.clearTimeout(this.drainTimer);
		this.drainTimer = null;
		this.token++;
		const stream = this.stream;
		this.stream = null;
		stream?.detach();
		// On a shared link the core keeps a subscription until it is closed.
		this.subscription?.close();
		this.subscription = null;
		this.unwatch?.();
		this.unwatch = null;
		this.connection = null;
		// A link of the session's own closes here (idle 0); a shared one stays.
		this.releaseLink?.();
		this.releaseLink = null;
	}

	private writeSeen(turn: number): Promise<unknown> {
		const connection = this.connection;
		const address = this.address;
		if (!connection || !address || this.disposed) return Promise.reject(new Error('not attached'));
		return connection.request('terminal.label', { terminal: address, labels: { [LABEL_SEEN]: String(turn) } });
	}

	private emit<K extends keyof TerminalSessionEventMap>(event: K, ...args: TerminalSessionEventMap[K]): void {
		const set = this.listeners.get(event);
		if (!set) return;
		for (const listener of [...set]) {
			try {
				(listener as unknown as Listener<K>)(...args);
			} catch (error) {
				if (event !== 'error') this.emit('error', error instanceof Error ? error : new Error(String(error)));
			}
		}
	}
}
