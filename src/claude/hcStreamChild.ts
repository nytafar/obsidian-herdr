/**
 * A controlled Claude agent's process as {@link ClaudeProcess} drives it,
 * when it runs inside an hc terminal behind the stream wrapper
 * (`./streamWrapper.ts`, ADR-0021) instead of as the plugin's own child.
 * One attach channel, not an observer, on the runtime's terminal link
 * (`../hc/terminalLink.ts`, ADR-0020), never painted.
 *
 * - **In.** The attach starts with a paint: the terminal's screen, where
 *   JSON lines shorter than the grid sit whole and would be read again as
 *   if new. It is skipped up to its end, the `ESC[?9001l` (or `h`) hc
 *   writes after the screen in every paint since 0.1.11
 *   (`viewers.rs`, `paint_state`); only the status records and an
 *   unfinished escape follow it. When the paint left the cursor inside a
 *   line, the rest of that line is dropped too. The live bytes after it are
 *   split into lines, CR and escape sequences (the wrapper's OSC 7501 and
 *   7577) removed ({@link cleanStreamLine}); a line starting with `{` goes
 *   to stdout, anything else (Claude's own errors) to stderr, which is where
 *   {@link ClaudeProcess} takes an exit's reason from.
 * - **Out.** A write is one line from `encodeLine` and nothing else; it goes
 *   out as one frame with a newline in front, which ends whatever a person
 *   or another program left on the line (the wrapper's stdin gate then drops
 *   that). The frame is AUTOMATIC_INPUT where the core takes it, else DATA:
 *   hc counts DATA as a person typing, which takes the terminal's size and,
 *   since a line ending in LF never "sends" the draft hc thinks it sees,
 *   holds every `hc send` to the agent for up to 60 s (measured on 0.1.23,
 *   `input.rs` `Gate`). AUTOMATIC_INPUT reaches the program the same way
 *   and counts as neither. Writes made before the attach, or while it is
 *   being made again, wait and go in order.
 * - **Stop.** There is no stdin EOF through a non-canonical tty, so ending
 *   stdin, like any `kill`, is `terminal.kill`: hc hangs up, terminates and
 *   kills. {@link ClaudeProcess} sends the `interrupt` request first when a
 *   turn runs. The terminal is not removed: the caller decides that.
 * - **Lost lines.** The agent outlives this connection. When the link
 *   drops, the core closes the stream without a reason, or the program is
 *   lost and hc restarts it (a kept terminal resumes on its session through
 *   OSC 7577), the child attaches again with backoff and says so through
 *   `onResync`: lines went by meanwhile, so the caller reads
 *   {@link HcStreamChild.readTail}. The same goes when hc replaces a
 *   backlog with a repaint. Only an exit (`exited`, `killed`, a finished or
 *   removed terminal) ends the child.
 * - **Still the agent?** A kept terminal lost again within 10 s of a resume
 *   comes back as a shell (hc's rapid-loss guard), and so does one whose
 *   report hc could not use; a JSON line typed into a shell is a command
 *   line, `$(…)` in a prompt included. So no write goes out on an attach
 *   until its bytes have shown the wrapper's own OSC 7501 report
 *   (`app=claude-code`, which the paint repeats and the reporter writes as
 *   it starts); without one within {@link WRAPPER_REPORT_MS} the child
 *   exits, saying so on stderr, and leaves the terminal alone.
 *
 * No Node and no Obsidian: the link and the timers are injected (ADR-0012).
 */

import { LineSplitter } from '../herdr/lineSplitter';
import { HcError, HcTimeoutError, type HcConnection, type HcTimers } from '../hc/connection';
import { HC_HEADLESS_SIZE, attachTerminal, type HcAttachStream, type HcCloseReason } from '../hc/streams';
import type { HcTerminalLink } from '../hc/terminalLink';
import { clearTimer as clearHostTimer, setTimer as setHostTimer, type HostTimer } from '../hostTimers';
import { utf8Bytes } from '../bytes';
import type { ClaudeChild, ClaudeSpawn } from './process';
import { cleanStreamLine } from './streamWrapper';

/** First and longest wait before attaching again. */
export const STREAM_RETRY_INITIAL_MS = 1000;
export const STREAM_RETRY_MAX_MS = 30_000;
/** How long the core may take to answer `terminal.attach`. */
const ATTACH_TIMEOUT_MS = 15_000;
/**
 * History lines asked of `terminal.read`: everything it has. hc keeps about
 * 600 KB of it (measured in the spike), so this is the tail, not the session.
 */
export const TAIL_LINES = 1_000_000;
/** A paint that has not ended by this many bytes is given up on (a 200x120 screen is ~30 KB). */
const MAX_PAINT_BYTES = 8 * 1024 * 1024;
/**
 * How long an attach may take to show the wrapper's status report before the
 * terminal counts as no longer running the agent. The reporter writes one
 * the moment it starts, and the paint repeats it.
 */
export const WRAPPER_REPORT_MS = 10_000;
/** What the child says (as Claude's stderr would) when the terminal runs something else now. */
export const NOT_THE_AGENT = 'the terminal no longer runs the agent: herdr-core gave it a shell in its place';
const STATUS_OPEN = '\x1b]7501;';
const WRAPPER_APP = ':app=claude-code';
/** A status report longer than this is not the wrapper's. */
const MAX_STATUS_BYTES = 1024;
/** Error kinds that say "not now" rather than "never". */
const TRANSIENT_KINDS = new Set(['unavailable', 'unreachable', 'busy']);

const CAN = 0x18;
const ESC = 0x1b;
/** The end of every paint: `ESC [ ? 9 0 0 1`, then `l` or `h`. */
const PAINT_END = [ESC, 0x5b, 0x3f, 0x39, 0x30, 0x30, 0x31];

const defaultTimers: HcTimers = {
	setTimeout: (callback, ms) => setHostTimer(callback, ms),
	clearTimeout: (handle) => clearHostTimer(handle as HostTimer),
};

/** Why the child attached again: lines may have gone by unseen. */
export type StreamResync = 'reattached' | 'repaint';

/** What `terminal.read` still holds of the stream, oldest first. */
export interface StreamTail {
	/** Whole JSON lines, cleaned as live ones are; a line cut off at the front is left out. */
	lines: string[];
	/** hc's own word: false when part of what was asked may be missing. */
	complete: boolean;
}

export interface HcStreamChildOptions {
	link: HcTerminalLink;
	/** The terminal to attach to (an address or a name); with `run`, the name it is started under. */
	terminal: string;
	/**
	 * `terminal.run` params to start it with first (the wrapper's `argv`,
	 * `cwd`, `name`, `labels`, `keep`); without, the child attaches to a
	 * terminal that runs already.
	 */
	run?: Record<string, unknown>;
	timers?: HcTimers;
	/** The child attached again, or hc repainted: read {@link HcStreamChild.readTail}. */
	onResync?(reason: StreamResync): void;
}

type ExitHandler = (code: number | null, signal: string | null) => void;
type ErrorHandler = (error: Error) => void;
type DataHandler = (chunk: Uint8Array) => void;

/** Where the reader is in an attach's bytes. */
type ReadState =
	/** Waiting for the paint's first byte. */
	| 'start'
	/** Inside a paint, looking for its end. */
	| 'paint'
	/** After a paint that left the cursor inside a line: dropping through its newline. */
	| 'line'
	| 'live';

export class HcStreamChild implements ClaudeChild {
	readonly pid = undefined;
	readonly stdin: NonNullable<ClaudeChild['stdin']>;
	readonly stdout: NonNullable<ClaudeChild['stdout']>;
	readonly stderr: NonNullable<ClaudeChild['stderr']>;

	private readonly timers: HcTimers;
	private readonly releaseLink: () => void;
	private readonly outHandlers: DataHandler[] = [];
	private readonly errHandlers: DataHandler[] = [];
	private readonly exitHandlers: ExitHandler[] = [];
	private readonly errorHandlers: ErrorHandler[] = [];
	private stream: HcAttachStream | null = null;
	private connection: HcConnection | null = null;
	private unwatch: (() => void) | null = null;
	/** The terminal's address once an attach named it: later calls never follow the name elsewhere. */
	private terminalAddress: string | null = null;
	private queued: string[] = [];
	private everAttached = false;
	private ended = false;
	private killing = false;
	private retryTimer: unknown = null;
	private backoff = STREAM_RETRY_INITIAL_MS;
	private token = 0;
	private state: ReadState = 'start';
	private paint: number[] = [];
	private splitter = new LineSplitter(Number.POSITIVE_INFINITY);
	/** This attach has shown the wrapper's own status report: writes may go. */
	private verified = false;
	/** Raw bytes kept while a status report may be cut between frames. */
	private seen = '';
	private verifyTimer: unknown = null;

	constructor(private readonly options: HcStreamChildOptions) {
		this.timers = options.timers ?? defaultTimers;
		this.releaseLink = options.link.hold();
		this.stdin = {
			write: (chunk) => this.write(chunk),
			end: () => this.terminate(),
			on: () => undefined,
		};
		this.stdout = { on: (_event, handler) => this.outHandlers.push(handler) };
		this.stderr = { on: (_event, handler) => this.errHandlers.push(handler) };
		void this.begin();
	}

	/** The terminal's address (`t7`), once the first attach has named it. */
	get address(): string | null {
		return this.terminalAddress;
	}

	on(event: 'exit', handler: ExitHandler): this;
	on(event: 'error', handler: ErrorHandler): this;
	on(event: 'exit' | 'error', handler: ExitHandler | ErrorHandler): this {
		if (event === 'exit') this.exitHandlers.push(handler as ExitHandler);
		else this.errorHandlers.push(handler as ErrorHandler);
		return this;
	}

	/** Any signal is `terminal.kill`: hc escalates from a hangup on its own. */
	kill(): boolean {
		if (this.ended) return false;
		this.terminate();
		return true;
	}

	/**
	 * What the terminal's scrollback holds, through `terminal.read` and never
	 * the attach paint, which cuts lines at the grid's width. Pending requests
	 * are at the end of it: a request is the last thing Claude writes before
	 * it waits.
	 */
	async readTail(): Promise<StreamTail> {
		const connection = await this.options.link.open();
		const result = await connection.request<{ text?: unknown; complete?: unknown }>('terminal.read', {
			terminal: this.target,
			lines: TAIL_LINES,
		});
		const text = typeof result?.text === 'string' ? result.text : '';
		const lines: string[] = [];
		for (const raw of text.split('\n')) {
			const line = cleanStreamLine(raw).trim();
			if (line.startsWith('{') && isJsonObject(line)) lines.push(line);
		}
		return { lines, complete: result?.complete === true };
	}

	/**
	 * Lets go of the terminal without stopping it (Obsidian closing, the view
	 * going): the attach is closed, the agent runs on, no exit is reported.
	 */
	detach(): void {
		if (this.ended) return;
		this.ended = true;
		this.clearRetry();
		this.clearVerify();
		this.unwatch?.();
		this.unwatch = null;
		this.stream?.detach();
		this.stream = null;
		this.queued = [];
		this.releaseLink();
	}

	private get target(): string {
		return this.terminalAddress ?? this.options.terminal;
	}

	private async begin(): Promise<void> {
		if (this.options.run) {
			try {
				const connection = await this.options.link.open();
				const result = await connection.request<{ terminal?: { address?: unknown }; address?: unknown }>(
					'terminal.run',
					{ ...this.options.run, name: this.options.terminal },
				);
				const address = result?.terminal?.address ?? result?.address;
				if (typeof address === 'string' && address) this.terminalAddress = address;
			} catch (error) {
				this.failStart(error);
				return;
			}
		}
		await this.connect();
	}

	private async connect(): Promise<void> {
		if (this.ended) return;
		const token = ++this.token;
		let connection: HcConnection;
		try {
			connection = await this.options.link.open();
		} catch (error) {
			if (token === this.token) this.attachFailed(error);
			return;
		}
		if (this.ended || token !== this.token) return;
		if (this.connection !== connection) {
			this.unwatch?.();
			this.connection = connection;
			this.unwatch = this.options.link.onEnded(connection, () => this.connectionEnded(connection));
		}
		let stream: HcAttachStream;
		this.state = 'start';
		this.paint = [];
		this.splitter = new LineSplitter(Number.POSITIVE_INFINITY);
		this.verified = false;
		this.seen = '';
		try {
			stream = await attachTerminal(
				connection,
				{
					terminal: this.target,
					cols: HC_HEADLESS_SIZE.cols,
					rows: HC_HEADLESS_SIZE.rows,
					history: 0,
					// Never the size leader on attaching; a write takes the size,
					// which is the headless one hc goes back to anyway.
					resumed: true,
					timeoutMs: ATTACH_TIMEOUT_MS,
				},
				{
					data: (bytes) => {
						if (token !== this.token) return;
						this.onData(bytes);
						this.stream?.credit(bytes.length);
					},
					closed: (reason, error) => {
						if (token === this.token) this.streamClosed(reason, error);
					},
				},
			);
		} catch (error) {
			if (token === this.token) this.attachFailed(error);
			return;
		}
		if (this.ended || token !== this.token) {
			stream.detach();
			return;
		}
		// Frames that came with the reply were read before the stream was
		// known; credit them now.
		const early = this.earlyCredit;
		this.earlyCredit = 0;
		this.stream = stream;
		if (early > 0) stream.credit(early);
		const record = stream.terminal as { address?: unknown } | null;
		if (typeof record?.address === 'string' && record.address) this.terminalAddress = record.address;
		const resynced = this.everAttached;
		this.everAttached = true;
		this.backoff = STREAM_RETRY_INITIAL_MS;
		if (this.verified) this.flush();
		else this.awaitWrapper(token);
		if (resynced) this.tell('reattached');
	}

	/**
	 * Gives the terminal {@link WRAPPER_REPORT_MS} to show it runs the
	 * wrapper; otherwise it is not the agent any more.
	 */
	private awaitWrapper(token: number): void {
		this.clearVerify();
		this.verifyTimer = this.timers.setTimeout(() => {
			this.verifyTimer = null;
			if (token !== this.token || this.verified || this.ended) return;
			this.line(NOT_THE_AGENT);
			this.exit(null, null);
		}, WRAPPER_REPORT_MS);
	}

	private clearVerify(): void {
		if (this.verifyTimer === null) return;
		this.timers.clearTimeout(this.verifyTimer);
		this.verifyTimer = null;
	}

	/** Writes what waited, once the stream is up and shown to be the wrapper's. */
	private flush(): void {
		const stream = this.stream;
		if (!stream || !this.verified) return;
		for (const line of this.queued.splice(0)) stream.reply(line);
	}

	/**
	 * Looks for the wrapper's status report in this attach's raw bytes: the
	 * paint repeats the terminal's current record after its end, and the
	 * reporter writes one as it starts. A shell that took a lost wrapper's
	 * place reports nothing (hc clears the record on a loss).
	 */
	private watchForWrapper(bytes: Uint8Array): void {
		let text = this.seen;
		for (const byte of bytes) text += String.fromCharCode(byte);
		let at = text.indexOf(STATUS_OPEN);
		while (at !== -1) {
			const end = statusEnd(text, at + STATUS_OPEN.length);
			if (end === -1) break;
			if (text.slice(at, end).includes(WRAPPER_APP)) {
				this.verified = true;
				this.seen = '';
				this.clearVerify();
				// Inside the attach's own reply the stream is not known yet; connect flushes then.
				this.flush();
				return;
			}
			at = text.indexOf(STATUS_OPEN, end);
		}
		// Keep an unfinished report, or a tail where one may be starting.
		const open = text.lastIndexOf(STATUS_OPEN);
		this.seen = open !== -1 && statusEnd(text, open + STATUS_OPEN.length) === -1 ? text.slice(open) : text.slice(-STATUS_OPEN.length);
		if (this.seen.length > MAX_STATUS_BYTES) this.seen = '';
	}

	/** Bytes read before {@link connect} had the stream to credit them on. */
	private earlyCredit = 0;

	private onData(bytes: Uint8Array): void {
		if (!this.stream) this.earlyCredit += bytes.length;
		if (!this.verified) this.watchForWrapper(bytes);
		if (this.state === 'live' && bytes[0] === CAN) {
			// hc dropped a backlog this reader fell behind on and repainted.
			this.state = 'start';
			this.paint = [];
			this.splitter = new LineSplitter(Number.POSITIVE_INFINITY);
			this.tell('repaint');
		}
		let at = 0;
		if (this.state === 'start') {
			if (bytes.length === 0) return;
			this.state = bytes[0] === CAN ? 'paint' : 'live';
		}
		if (this.state === 'paint') {
			at = this.readPaint(bytes);
			if (this.state === 'paint') return;
		}
		if (this.state === 'line') {
			const newline = bytes.indexOf(0x0a, at);
			if (newline === -1) return;
			at = newline + 1;
			this.state = 'live';
		}
		if (at >= bytes.length) return;
		for (const line of this.splitter.push(at === 0 ? bytes : bytes.subarray(at))) this.line(line);
	}

	/**
	 * Takes paint bytes until the paint's end; returns where the live bytes
	 * start in `bytes` (its length while the paint goes on).
	 */
	private readPaint(bytes: Uint8Array): number {
		const from = this.paint.length;
		for (const byte of bytes) this.paint.push(byte);
		const end = findPaintEnd(this.paint, Math.max(0, from - PAINT_END.length));
		if (end === -1) {
			if (this.paint.length > MAX_PAINT_BYTES) {
				// No end in sight: start reading at the next line, and say lines may be lost.
				this.paint = [];
				this.state = 'line';
				this.tell('repaint');
			}
			return bytes.length;
		}
		this.state = paintCursorColumn(this.paint, end) === 1 ? 'live' : 'line';
		this.paint = [];
		return end - from;
	}

	private line(raw: string): void {
		const line = cleanStreamLine(raw);
		if (!line.trim()) return;
		const bytes = utf8Bytes(`${line}\n`);
		for (const handler of line.startsWith('{') ? this.outHandlers : this.errHandlers) {
			try {
				handler(bytes);
			} catch {
				// A failing reader must not stop the stream.
			}
		}
	}

	private write(chunk: string): boolean {
		if (this.ended) return false;
		const newline = chunk.indexOf('\n');
		if (!chunk.startsWith('{') || newline !== chunk.length - 1 || !chunk.endsWith('}\n')) {
			throw new Error('a controlled agent takes one encoded line at a time');
		}
		const line = `\n${chunk}`;
		if (this.stream && this.verified) this.stream.reply(line);
		else this.queued.push(line);
		return true;
	}

	private terminate(): void {
		if (this.ended || this.killing) return;
		this.killing = true;
		this.queued = [];
		void this.killTerminal();
	}

	private async killTerminal(): Promise<void> {
		try {
			const connection = await this.options.link.open();
			await connection.request('terminal.kill', { terminal: this.target });
		} catch (error) {
			if (error instanceof HcError && (error.kind === 'not_found' || error.kind === 'finished')) {
				this.exit(null, null);
				return;
			}
			// Unreachable now: let a later kill try again.
			this.killing = false;
		}
		// The stream's CLOSE (`killed`) reports the exit.
	}

	private streamClosed(reason: HcCloseReason | null, error: Error | null): void {
		this.stream = null;
		if (this.ended) return;
		const why = reason?.reason ?? null;
		if (why === 'exited' || why === 'killed' || (why !== null && this.killing)) {
			this.exit(reason?.exitCode ?? null, signalName(reason?.signal ?? null));
			return;
		}
		// The connection went (its end handler redials), or the core closed the
		// stream: a loss of a kept terminal, or no reason given. Attach again.
		if (!error) this.scheduleRetry(why === null);
	}

	private connectionEnded(connection: HcConnection): void {
		if (connection !== this.connection) return;
		this.connection = null;
		this.unwatch = null;
		this.stream = null;
		if (this.ended) return;
		this.token++;
		// The first try after losing a link goes at once (ADR-0020).
		this.scheduleRetry(true);
	}

	private attachFailed(error: unknown): void {
		if (this.ended) return;
		if (error instanceof HcError && error.kind === 'not_found') {
			if (this.everAttached) this.exit(null, null);
			else this.failStart(error);
			return;
		}
		if (error instanceof HcError && error.kind === 'finished') {
			void this.finishedExit();
			return;
		}
		if (this.options.link.isDisposed) {
			// The runtime went: the agent runs on, nobody here reads it.
			this.detach();
			return;
		}
		if (this.everAttached || isTransient(error)) {
			this.scheduleRetry(false);
			return;
		}
		this.failStart(error);
	}

	/** The exit of a terminal that finished while nobody was attached. */
	private async finishedExit(): Promise<void> {
		let code: number | null = null;
		let signal: string | null = null;
		try {
			const connection = await this.options.link.open();
			const record = await connection.request<{ exit_code?: unknown; signal?: unknown }>('terminal.get', {
				terminal: this.target,
			});
			if (typeof record?.exit_code === 'number') code = record.exit_code;
			signal = signalName(typeof record?.signal === 'number' || typeof record?.signal === 'string' ? record.signal : null);
		} catch {
			// Gone already: no code to tell.
		}
		this.exit(code, signal);
	}

	private scheduleRetry(now: boolean): void {
		if (this.ended || this.retryTimer !== null) return;
		const delay = now ? 0 : this.backoff;
		if (!now) this.backoff = Math.min(this.backoff * 2, STREAM_RETRY_MAX_MS);
		this.retryTimer = this.timers.setTimeout(() => {
			this.retryTimer = null;
			void this.connect();
		}, delay);
	}

	private clearRetry(): void {
		if (this.retryTimer === null) return;
		this.timers.clearTimeout(this.retryTimer);
		this.retryTimer = null;
	}

	private tell(reason: StreamResync): void {
		try {
			this.options.onResync?.(reason);
		} catch {
			// The caller's trouble, not the stream's.
		}
	}

	private failStart(error: unknown): void {
		if (this.ended) return;
		this.ended = true;
		this.end();
		const failure = error instanceof Error ? error : new Error(String(error));
		for (const handler of this.errorHandlers) handler(failure);
	}

	private exit(code: number | null, signal: string | null): void {
		if (this.ended) return;
		this.ended = true;
		this.end();
		for (const handler of this.exitHandlers) handler(code, signal);
	}

	private end(): void {
		this.clearRetry();
		this.clearVerify();
		this.unwatch?.();
		this.unwatch = null;
		this.stream?.detach();
		this.stream = null;
		this.queued = [];
		this.releaseLink();
	}
}

/**
 * A {@link ClaudeSpawn} that starts the agent in an hc terminal: `argv` is
 * the wrapper's (`claudeWrapperArgv`), run with `terminal.run` under `name`
 * in `cwd`, plus whatever `run` adds (labels, `keep`). The environment is
 * the core's, not the plugin's, so `env` is not passed.
 */
export function hcStreamSpawn(
	options: Omit<HcStreamChildOptions, 'terminal' | 'run'> & { name: string; run?: Record<string, unknown> },
): ClaudeSpawn {
	return (argv, { cwd }) =>
		new HcStreamChild({
			...options,
			terminal: options.name,
			run: { ...options.run, argv: [...argv], cwd },
		});
}

/** Where the paint's end marker ends in `paint`, searching from `from`; -1 when not there yet. */
function findPaintEnd(paint: readonly number[], from: number): number {
	const last = paint.length - PAINT_END.length - 1;
	for (let i = from; i <= last; i++) {
		let match = true;
		for (let j = 0; j < PAINT_END.length; j++) {
			if (paint[i + j] !== PAINT_END[j]) {
				match = false;
				break;
			}
		}
		const mode = paint[i + PAINT_END.length];
		if (match && (mode === 0x6c || mode === 0x68)) return i + PAINT_END.length + 1;
	}
	return -1;
}

/**
 * The column the paint leaves the cursor in: its last cursor position
 * (`ESC [ row ; col H`) before `end`. 1 when it sets none.
 */
function paintCursorColumn(paint: readonly number[], end: number): number {
	for (let i = end - 1; i >= 1; i--) {
		if (paint[i] !== 0x48 /* H */) continue;
		// Walk back over digits and one `;` to the `ESC [`.
		let j = i - 1;
		while (j >= 0 && ((paint[j] ?? 0) >= 0x30 && (paint[j] ?? 0) <= 0x39 || paint[j] === 0x3b)) j--;
		if (j < 1 || paint[j] !== 0x5b || paint[j - 1] !== ESC) continue;
		const params = String.fromCharCode(...paint.slice(j + 1, i)).split(';');
		const column = Number(params[1] ?? '');
		return Number.isFinite(column) && column > 0 ? column : 1;
	}
	return 1;
}

/** Where the OSC starting before `from` ends (after BEL or ST); -1 when not yet. */
function statusEnd(text: string, from: number): number {
	for (let i = from; i < text.length; i++) {
		if (text[i] === '\x07') return i + 1;
		if (text[i] === '\x1b') return i + 1 < text.length ? i + 2 : -1;
	}
	return -1;
}

function isJsonObject(line: string): boolean {
	try {
		const value: unknown = JSON.parse(line);
		return typeof value === 'object' && value !== null && !Array.isArray(value);
	} catch {
		return false;
	}
}

function isTransient(error: unknown): boolean {
	if (error instanceof HcTimeoutError) return true;
	if (error instanceof HcError) return TRANSIENT_KINDS.has(error.kind);
	return false;
}

function signalName(signal: number | string | null): string | null {
	if (signal === null) return null;
	return typeof signal === 'number' ? `signal ${signal}` : signal;
}
