/**
 * Terminal session bridge (PRD M13, S16, S17; contract in PRD section 7).
 *
 * Spawns `<argv prefix> terminal session control|observe <target> …` with piped
 * stdio and speaks the newline-delimited JSON protocol herdr's
 * `src/client/terminal_sessions.rs` implements:
 *
 *   stdout  {"type":"terminal.frame","seq","encoding":"ansi","width","height","full","bytes":base64}
 *           {"type":"terminal.closed","reason"}
 *   stdin   {"type":"terminal.input","text"|"bytes"}
 *           {"type":"terminal.resize","cols","rows","cell_width_px"?,"cell_height_px"?}
 *           {"type":"terminal.scroll","direction","lines","source"?,"column"?,"row"?,"modifiers"?}
 *           {"type":"terminal.release"}
 *
 * The bridge knows nothing about how the herdr binary is found: callers pass the
 * whole argv prefix, so a remote profile (S17) is just
 * `['ssh', '-T', 'host', '/home/lasse/.local/bin/herdr']`.
 */


import { LineSplitter as SharedLineSplitter } from '../herdr/lineSplitter';
import { clearTimer, setTimer } from '../timers';
import { nodeChildProcess } from '../nodeOnDemand';

type ChildProcessWithoutNullStreams = import('node:child_process').ChildProcessWithoutNullStreams;

/** herdr caps a frame payload at 32 MiB; base64 inflates that by 4/3. */
export const MAX_FRAME_BYTES = 32 * 1024 * 1024;
/** Line budget for the NDJSON parser: a max-size frame plus envelope headroom. */
export const MAX_LINE_BYTES = Math.ceil((MAX_FRAME_BYTES * 4) / 3) + 64 * 1024;

const DEFAULT_RELEASE_GRACE_MS = 400;
const DEFAULT_KILL_GRACE_MS = 1000;

export type TerminalSessionMode = 'control' | 'observe';
export type ScrollDirection = 'up' | 'down';
export type ScrollSource = 'wheel' | 'page_key';

export interface TerminalSessionOptions {
	/**
	 * Full argv prefix ending in the herdr binary, e.g. `['/opt/homebrew/bin/herdr']`
	 * or `['ssh', '-T', 'xl', '/home/lasse/.local/bin/herdr']`. The bridge appends
	 * `terminal session <mode> <target> …` itself.
	 */
	command: string[];
	/**
	 * How to find the argv prefix when {@link command} is empty: a local
	 * runtime whose binary no discovery has found yet. Awaited by `start()`;
	 * a rejection is reported as `error`, then `exit`, like a failed spawn.
	 */
	resolveCommand?: () => Promise<string[]>;
	/** Pane id (`w4:p1`) or unique agent name. */
	target: string;
	mode: TerminalSessionMode;
	/** Control mode only: replace the current controller. */
	takeover?: boolean;
	cols: number;
	rows: number;
	/**
	 * `cols`/`rows` are a placeholder: the tab's host had no box to measure.
	 * herdr's bridge ignores it (herdr renders per viewer); a herdr-core
	 * session does not take the shared terminal's size with it.
	 */
	provisionalSize?: boolean;
	/**
	 * This start is a hidden tab shown again, not a person asking for the
	 * pane. herdr's bridge and herdr-core ignore it; a `claude` agent that
	 * was stopped stays stopped and the tab says so, since only an explicit
	 * act (a prompt, Resume, a Reconnect click) starts it again.
	 */
	revealed?: boolean;
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	/** How long `release()` waits for a clean exit before SIGTERM. */
	releaseGraceMs?: number;
	/** How long SIGTERM is given before SIGKILL. */
	killGraceMs?: number;
}

/**
 * What a terminal tab asks a kind for (`RuntimeKindAdapter.createTerminalSession`):
 * everything but the argv, which the kind builds or finds itself.
 */
export type TerminalStartOptions = Omit<TerminalSessionOptions, 'command' | 'resolveCommand'>;

export interface FrameMeta {
	seq: number;
	encoding: string;
	width: number;
	height: number;
	full: boolean;
}

/**
 * herdr forks a scroll server-side (`server/pane_input.rs::apply_scroll`): a
 * pane whose application enabled mouse reporting gets an SGR wheel report built
 * from these fields, one wanting alternate scroll gets `ESC[A`/`ESC[B`, and any
 * other pane has its viewport moved. So the client must not encode the wheel
 * itself; it only says where the pointer was.
 */
export interface ScrollOptions {
	source?: ScrollSource;
	/** 0-based cell; herdr adds the 1 the wire format wants. Defaults to 0. */
	column?: number;
	row?: number;
	/**
	 * crossterm `KeyModifiers` bits — shift 1, ctrl 2, alt 4, super 8 — not the
	 * xterm bits an SGR report carries. `herdrModifierBits` in
	 * `views/input/mouseEncoder.ts` builds it; unknown bits are truncated away.
	 */
	modifiers?: number;
}

export interface TerminalSessionEventMap {
	/** A decoded `terminal.frame`. `bytes` is the raw ANSI payload. */
	frame: [bytes: Uint8Array, meta: FrameMeta];
	/** `terminal.closed` from herdr. The process usually exits right after. */
	closed: [reason: string];
	/** Spawn failure, protocol violation, or an oversized line. Never fatal by itself. */
	error: [error: Error];
	/** One line of the child's stderr, verbatim. Non-JSON noise lands here. */
	stderr: [line: string];
	/** The child is gone. Always the last event. */
	exit: [code: number | null, signal: NodeJS.Signals | null];
	/**
	 * The shared terminal's grid, when it is not the size this session asked
	 * for (another viewer owns it, or this one only observes), and again with
	 * this session's own size once it has the grid back. herdr's bridge never
	 * emits it: herdr renders every frame at the size the viewer asked for.
	 * herdr-core streams the program's raw bytes at the terminal's one grid, so
	 * the renderer has to follow it (ADR-0005).
	 */
	grid: [cols: number, rows: number];
	/**
	 * The session attached again on its own after a `closed` (a restarted
	 * terminal, a redialled connection): what that close said no longer holds.
	 * Never emitted by herdr's bridge, whose process ends with its session.
	 */
	reopened: [];
	/**
	 * Why the session is not attached yet though nothing failed, or null once
	 * it is: a `claude` agent's terminal waits for the agent's turn to end
	 * before its process switches to the TUI (ADR-0007's D2). Never emitted
	 * by herdr's bridge or herdr-core's attach.
	 */
	waiting: [reason: string | null];
	/**
	 * The session's stream attached: from now on input reaches the program.
	 * Said on every attach, the first and any after a drop (herdr-core's
	 * control and observe attach). Never emitted by herdr's bridge, whose
	 * input reaches the program once its child is spawned.
	 */
	attached: [];
}

type Listener<K extends keyof TerminalSessionEventMap> = (
	...args: TerminalSessionEventMap[K]
) => void;

/** Storage type for the listener table; call sites re-narrow with `Listener<K>`. */
type AnyListener = (...args: unknown[]) => void;

/**
 * Splits a byte stream into NDJSON lines without quadratic re-concatenation and
 * without letting an unterminated (or completed) oversized line grow, or
 * decode, without bound. Framing itself lives in the shared
 * `../herdr/lineSplitter`; this re-export keeps the bridge's default budget
 * and its own overflow message, and stays the name callers already import.
 */
export class LineSplitter extends SharedLineSplitter {
	constructor(maxLineBytes: number = MAX_LINE_BYTES) {
		super(maxLineBytes);
	}
}

/** Builds the bridge's own overflow error message for a rejected record. */
function oversizedLineError(maxLineBytes: number, byteLength: number): Error {
	return new Error(`terminal bridge line exceeded ${maxLineBytes} bytes (${byteLength}); dropped`);
}

/** Builds the argv the bridge spawns. Exported so callers can log or test it. */
export function buildArgv(options: TerminalSessionOptions): string[] {
	if (options.command.length === 0) {
		throw new Error('terminal bridge needs a command (the herdr binary argv)');
	}
	const argv = [...options.command, 'terminal', 'session', options.mode, options.target];
	if (options.mode === 'control' && options.takeover) argv.push('--takeover');
	argv.push('--cols', String(clampDimension(options.cols)));
	argv.push('--rows', String(clampDimension(options.rows)));
	return argv;
}

function clampDimension(value: number): number {
	if (!Number.isFinite(value)) return 1;
	return Math.min(65535, Math.max(1, Math.trunc(value)));
}

/**
 * One bridge process. Create, listen, and always `dispose()` — the class owns the
 * child and guarantees it is not left running.
 */
export class TerminalSession {
	private child: ChildProcessWithoutNullStreams | null = null;
	private readonly listeners = new Map<string, Set<AnyListener>>();
	private readonly stdoutSplitter = new LineSplitter();
	private readonly stderrSplitter = new LineSplitter(1024 * 1024);
	private readonly timers = new Set<ReturnType<typeof setTimer>>();
	private readonly options: TerminalSessionOptions;
	private started = false;
	private exited = false;
	private disposed = false;
	private releasing: Promise<void> | null = null;
	private lastCols: number;
	private lastRows: number;
	/** The argv prefix: the given one, or what `resolveCommand` found. */
	private command: string[];
	/** Waiting on `resolveCommand`: no child yet, but one is coming. */
	private resolving = false;
	/**
	 * The latest resize asked for while resolving, cell metrics included,
	 * sent once the child exists. Its grid is also what the child spawns at.
	 */
	private pendingResize: Record<string, unknown> | null = null;

	constructor(options: TerminalSessionOptions) {
		this.options = options;
		this.command = options.command;
		this.lastCols = clampDimension(options.cols);
		this.lastRows = clampDimension(options.rows);
	}

	get mode(): TerminalSessionMode {
		return this.options.mode;
	}

	/** True while the child is alive and its stdin can take commands. */
	get writable(): boolean {
		return (
			this.options.mode === 'control' &&
			!this.exited &&
			!this.disposed &&
			this.child !== null &&
			this.child.stdin.writable
		);
	}

	get pid(): number | undefined {
		return this.child?.pid;
	}

	get argv(): string[] {
		// The grid asked for last, so a resize before the spawn is not lost.
		return buildArgv({
			...this.options,
			command: this.command,
			cols: this.lastCols,
			rows: this.lastRows,
		});
	}

	on<K extends keyof TerminalSessionEventMap>(event: K, listener: Listener<K>): this {
		let set = this.listeners.get(event);
		if (!set) {
			set = new Set<AnyListener>();
			this.listeners.set(event, set);
		}
		set.add(listener as unknown as AnyListener);
		return this;
	}

	off<K extends keyof TerminalSessionEventMap>(event: K, listener: Listener<K>): this {
		this.listeners.get(event)?.delete(listener as unknown as AnyListener);
		return this;
	}

	/**
	 * Spawns the child, once the argv prefix is known. Safe to call once;
	 * later calls are ignored.
	 */
	start(): this {
		if (this.started || this.disposed) return this;
		this.started = true;
		const resolve = this.options.resolveCommand;
		if (this.command.length === 0 && resolve) {
			this.resolving = true;
			resolve().then(
				(command) => {
					this.resolving = false;
					if (this.disposed) return;
					this.command = command;
					this.spawnChild();
					const resize = this.pendingResize;
					this.pendingResize = null;
					if (resize) this.send(resize);
				},
				(err: unknown) => {
					this.resolving = false;
					this.pendingResize = null;
					if (this.disposed) return;
					this.exited = true;
					this.emit('error', asError(err));
					this.emit('exit', null, null);
				},
			);
			return this;
		}
		this.spawnChild();
		return this;
	}

	private spawnChild(): void {
		let child: ChildProcessWithoutNullStreams;
		try {
			const [file, ...rest] = this.argv;
			if (file === undefined) throw new Error('terminal bridge has no command to spawn');
			child = nodeChildProcess().spawn(file, rest, {
				cwd: this.options.cwd,
				env: this.options.env,
				stdio: ['pipe', 'pipe', 'pipe'],
				windowsHide: true,
			});
		} catch (err) {
			this.exited = true;
			this.emit('error', asError(err));
			this.emit('exit', null, null);
			return;
		}
		this.child = child;

		child.stdout.on('data', (chunk: Buffer) => this.onStdout(chunk));
		child.stderr.on('data', (chunk: Buffer) => this.onStderr(chunk));
		// A dead controller must not take the plugin down with EPIPE.
		child.stdin.on('error', (err: Error) => this.emit('error', err));
		child.on('error', (err: Error) => this.emit('error', err));
		child.on('close', (code, signal) => {
			this.exited = true;
			this.child = null;
			this.clearTimers();
			const trailing = this.stdoutSplitter.flush();
			if (trailing) this.handleLine(trailing);
			const trailingErr = this.stderrSplitter.flush();
			if (trailingErr) this.emit('stderr', trailingErr);
			this.emit('exit', code, signal);
		});
	}

	/** Sends text (or raw bytes) as `terminal.input`. No-op outside control mode. */
	input(data: string | Uint8Array): boolean {
		if (typeof data === 'string') {
			if (data.length === 0) return this.writable;
			return this.send({ type: 'terminal.input', text: data });
		}
		if (data.byteLength === 0) return this.writable;
		return this.send({
			type: 'terminal.input',
			bytes: Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64'),
		});
	}

	/** Sends `terminal.resize`. Observers never resize (PRD section 7). */
	resize(cols: number, rows: number, cellWidthPx?: number, cellHeightPx?: number): boolean {
		const c = clampDimension(cols);
		const r = clampDimension(rows);
		this.lastCols = c;
		this.lastRows = r;
		const message: Record<string, unknown> = { type: 'terminal.resize', cols: c, rows: r };
		if (cellWidthPx !== undefined) message.cell_width_px = Math.max(0, Math.trunc(cellWidthPx));
		if (cellHeightPx !== undefined) message.cell_height_px = Math.max(0, Math.trunc(cellHeightPx));
		// No child yet because its binary is still being found: kept, and sent
		// as soon as it is spawned, exactly as a direct spawn would have had it.
		if (this.resolving && !this.disposed && this.options.mode === 'control') {
			// A later grid without cell metrics keeps the ones already asked for,
			// which a direct spawn would have delivered with the earlier resize.
			const earlier = this.pendingResize;
			this.pendingResize = {
				...(earlier?.cell_width_px !== undefined ? { cell_width_px: earlier.cell_width_px } : {}),
				...(earlier?.cell_height_px !== undefined ? { cell_height_px: earlier.cell_height_px } : {}),
				...message,
			};
			return true;
		}
		return this.send(message);
	}

	/** The size last requested, so a view can restore it after a restart. */
	get size(): { cols: number; rows: number } {
		return { cols: this.lastCols, rows: this.lastRows };
	}

	/** Sends `terminal.scroll`. */
	scroll(direction: ScrollDirection, lines: number, options: ScrollOptions = {}): boolean {
		const message: Record<string, unknown> = {
			type: 'terminal.scroll',
			direction,
			lines: clampDimension(lines),
		};
		if (options.source !== undefined) message.source = options.source;
		if (options.column !== undefined) message.column = Math.max(0, Math.trunc(options.column));
		if (options.row !== undefined) message.row = Math.max(0, Math.trunc(options.row));
		if (options.modifiers !== undefined) message.modifiers = Math.max(0, Math.trunc(options.modifiers));
		return this.send(message);
	}

	/**
	 * Hands the terminal back: writes `terminal.release`, waits a short grace for a
	 * clean exit, then SIGTERM, then SIGKILL. Resolves when the child is gone.
	 * Idempotent — concurrent calls share one attempt.
	 */
	release(): Promise<void> {
		if (this.releasing) return this.releasing;
		this.releasing = this.doRelease();
		return this.releasing;
	}

	/** Idempotent teardown. Releases the child, then drops all listeners. */
	async dispose(): Promise<void> {
		if (this.disposed) {
			await this.releasing;
			return;
		}
		this.disposed = true;
		try {
			await this.release();
		} finally {
			this.clearTimers();
			this.listeners.clear();
		}
	}

	private async doRelease(): Promise<void> {
		const child = this.child;
		if (!child || this.exited) {
			this.clearTimers();
			return;
		}
		const exited = this.waitForExit();
		if (this.options.mode === 'control' && child.stdin.writable) {
			this.writeLine({ type: 'terminal.release' });
		}
		try {
			child.stdin.end();
		} catch {
			/* already closed */
		}
		if (await raceTimeout(exited, this.options.releaseGraceMs ?? DEFAULT_RELEASE_GRACE_MS, this)) {
			return;
		}
		this.signal('SIGTERM');
		if (await raceTimeout(exited, this.options.killGraceMs ?? DEFAULT_KILL_GRACE_MS, this)) {
			return;
		}
		this.signal('SIGKILL');
		await exited;
	}

	private waitForExit(): Promise<void> {
		if (this.exited || !this.child) return Promise.resolve();
		const child = this.child;
		return new Promise<void>((resolve) => {
			if (this.exited) {
				resolve();
				return;
			}
			child.once('close', () => resolve());
		});
	}

	private signal(sig: NodeJS.Signals): void {
		const child = this.child;
		if (!child || this.exited) return;
		try {
			child.kill(sig);
		} catch (err) {
			this.emit('error', asError(err));
		}
	}

	private send(message: Record<string, unknown>): boolean {
		if (!this.writable) return false;
		return this.writeLine(message);
	}

	private writeLine(message: Record<string, unknown>): boolean {
		const child = this.child;
		if (!child) return false;
		try {
			// herdr reads stdin line by line; one compact object per line.
			child.stdin.write(`${JSON.stringify(message)}\n`);
			return true;
		} catch (err) {
			this.emit('error', asError(err));
			return false;
		}
	}

	private onStdout(chunk: Buffer): void {
		const lines = this.stdoutSplitter.push(chunk, (byteLength) => {
			this.emit('error', oversizedLineError(this.stdoutSplitter.maxLineBytes, byteLength));
		});
		for (const line of lines) this.handleLine(line);
	}

	private onStderr(chunk: Buffer): void {
		const lines = this.stderrSplitter.push(chunk, (byteLength) => {
			this.emit('error', oversizedLineError(this.stderrSplitter.maxLineBytes, byteLength));
		});
		// herdr logs plain text here; surface it, never try to parse it.
		for (const line of lines) {
			if (line.trim().length > 0) this.emit('stderr', line);
		}
	}

	private handleLine(line: string): void {
		if (line.trim().length === 0) return;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			// Tolerant parsing (PRD N-rules): a non-JSON stdout line is noise, not a crash.
			this.emit('error', new Error(`terminal bridge ignored non-JSON stdout line: ${clip(line)}`));
			return;
		}
		if (typeof parsed !== 'object' || parsed === null) return;
		const record = parsed as Record<string, unknown>;
		switch (record.type) {
			case 'terminal.frame': {
				const bytes = decodeBase64(record.bytes);
				if (!bytes) {
					this.emit('error', new Error('terminal bridge frame had no decodable bytes'));
					return;
				}
				this.emit('frame', bytes, {
					seq: numberOr(record.seq, 0),
					encoding: typeof record.encoding === 'string' ? record.encoding : 'ansi',
					width: numberOr(record.width, this.lastCols),
					height: numberOr(record.height, this.lastRows),
					full: record.full === true,
				});
				return;
			}
			case 'terminal.closed':
				this.emit('closed', typeof record.reason === 'string' ? record.reason : 'closed');
				return;
			default:
				// Unknown envelope types are ignored on purpose (forward compatibility).
				return;
		}
	}

	private emit<K extends keyof TerminalSessionEventMap>(
		event: K,
		...args: TerminalSessionEventMap[K]
	): void {
		const set = this.listeners.get(event);
		if (!set) return;
		for (const listener of [...set]) {
			try {
				(listener as unknown as Listener<K>)(...args);
			} catch (err) {
				if (event !== 'error') this.emit('error', asError(err));
			}
		}
	}

	private clearTimers(): void {
		for (const timer of this.timers) clearTimer(timer);
		this.timers.clear();
	}

	/** @internal used by raceTimeout so no timer outlives the session. */
	trackTimer(timer: ReturnType<typeof setTimer>): void {
		this.timers.add(timer);
	}

	/** @internal */
	untrackTimer(timer: ReturnType<typeof setTimer>): void {
		this.timers.delete(timer);
	}
}

/** Resolves true if `promise` settled within `ms`, false on timeout. */
function raceTimeout(promise: Promise<void>, ms: number, session: TerminalSession): Promise<boolean> {
	return new Promise<boolean>((resolve) => {
		const timer = setTimer(() => {
			session.untrackTimer(timer);
			resolve(false);
		}, ms);
		session.trackTimer(timer);
		void promise.then(() => {
			clearTimer(timer);
			session.untrackTimer(timer);
			resolve(true);
		});
	});
}

/**
 * A copy, never a view. Node allocates buffers under 4 KB out of one shared 8 KB
 * pool, so a `Uint8Array` view on `Buffer.from(...)` keeps the whole slab alive
 * for as long as anyone holds the frame — 8 KB pinned for an average 945 B frame
 * (notes/memory.md, suspect 3). Nothing retains frames today; the copy is what
 * keeps that true for the next consumer.
 */
function decodeBase64(value: unknown): Uint8Array | null {
	if (typeof value !== 'string') return null;
	const buf = Buffer.from(value, 'base64');
	const out = new Uint8Array(buf.byteLength);
	out.set(buf);
	return out;
}

function numberOr(value: unknown, fallback: number): number {
	return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function asError(err: unknown): Error {
	return err instanceof Error ? err : new Error(String(err));
}

function clip(line: string): string {
	return line.length > 200 ? `${line.slice(0, 200)}…` : line;
}
