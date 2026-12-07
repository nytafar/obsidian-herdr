/**
 * What runs on one protocol 2 link (spec-relay-v2, sections 4.2 to 4.7 and
 * 7): a control channel and up to four hc pipes.
 *
 * - **Pipes** are `HcProcess`es, so the hc client and the terminal session
 *   ride them unchanged: a pipe is one `hc connect` on the host, its bytes
 *   untouched. Opening one costs no dial, and its end leaves the link up.
 * - **Codex pipes** (capability `codex`) are pipes to a managed Codex App
 *   Server's socket instead, named by binding and generation and checked by
 *   the relay on its own core ({@link RelayMux.openCodex}); a `ByteDuplex`
 *   once the relay says the pipe is open. Built in 0.12.0 without the
 *   tails, file reads and early block below being used by the phone.
 * - **Requests** on the control channel (`tail.before`, `file.read`,
 *   `file.list`) are answered by `rid`, in one message or in several that
 *   each stand alone; the caller gets the whole.
 * - **Tails** are the relay following a transcript for this phone and
 *   pushing what is appended. The ones named in message 1 are already
 *   running when the mux is made; their data waits for whoever adopts them.
 * - **Calls** are read-only core calls the relay makes for the phone. The
 *   ones in message 1 are answered right behind the handshake; when the
 *   relay did not run them (a `ts` it had seen, or early data turned off)
 *   they are asked again here in the first flight, one round trip later.
 *
 * One writer, four classes (4.7): pipe opens, closes and pongs first, then
 * pipe data taken round robin in pieces of 16 KiB, then tail control, then
 * bulk requests. It stops while the socket holds more than it has sent, so a
 * keystroke waits behind at most one piece of anything else.
 *
 * Incoming pipe data is delivered as it arrives. Control messages are
 * handled in the order they came; one whose body is being inflated holds the
 * control messages behind it, never a pipe.
 *
 * The mux also watches the link: when something was sent and nothing has
 * come back for a while it pings, and a ping that gets no answer means the
 * socket is dead without having said so (a phone back from the background).
 * The holder then drops the link, and what rode on it starts again.
 *
 * No Node and no DOM: the link is "send a message", and whoever holds the
 * mux hands it each message received and tells it when the link ended.
 */

import { clearTimer, setTimer, type HostTimer } from '../hostTimers';
import type { HcProcess } from '../hc/connection';
import {
	decodeRelayMessage,
	encodeControl,
	encodePipe,
	inflateRaw,
	RELAY_BODY_LIMIT,
	RELAY_CAP,
	RELAY_CLOSE,
	RELAY_FLAG_DEFLATE,
	RELAY_FLAG_MORE,
	relayCloseKind,
	type RelayEarly,
	type RelayHeader,
	type RelayHello2,
	type RelayTailRequest,
} from './protocol';
import type { RelayClose, RelayExit } from './socket';
import type { ByteDuplex, DuplexEnd } from '../codex/duplex';

/** A managed Codex agent, as the phone names it to the relay: never a path or an address. */
export interface RelayCodexTarget {
	bindingId: string;
	/** The App Server's generation, from 1. */
	generation: number;
}

/**
 * A Codex pipe the relay would not open. `kind`: `unsupported` (no `codex`
 * capability), `bad_target`, `not_found`, `remote`, `stale`, `not_managed`,
 * `unavailable`, `unreachable` (the relay's checks, `relay/README.md`),
 * `limit` (every pipe in use), `closed` (the link ended first).
 */
export class RelayCodexError extends Error {
	constructor(
		readonly kind: string,
		message: string,
	) {
		super(message);
		this.name = 'RelayCodexError';
	}
}

/** The part of a link the mux writes to. */
export interface MuxLink {
	/** One transport message. */
	send(plain: Uint8Array): void;
	/** Bytes sent that have not left the socket yet. */
	bufferedAmount(): number;
}

export interface RelayMuxOptions {
	link: MuxLink;
	/** The relay's answer to the handshake: its capabilities, limits, and what it did with the early block. */
	hello: RelayHello2;
	/** The early block message 1 carried, so its answers find their way; null when it carried none. */
	early: RelayEarly | null;
	/** The relay sent something that is not protocol 2: the holder ends the link with 4400. */
	onViolation: (why: string) => void;
	/** A ping went unanswered: the socket is dead without having said so. */
	onDead?: () => void;
	/** `inflateRaw` by default. */
	inflate?: (data: Uint8Array) => Promise<Uint8Array>;
	/** `Date.now` by default. */
	now?: () => number;
}

/** A request the relay refused, or that ended with the link. Switch on {@link kind}. */
export class RelayRequestError extends Error {
	constructor(
		/** `forbidden`, `not_found`, `io`, `not_early`, `unsupported`, `stale`, `off`, `closed`, … */
		readonly kind: string,
		message?: string,
	) {
		super(message && message.length > 0 ? message : `the relay answered ${kind}`);
		this.name = 'RelayRequestError';
	}
}

/** A control message with its whole body, inflated. */
export interface RelayReply {
	header: RelayHeader;
	body: Uint8Array;
}

/** One `tail.data` message: bytes `start` to `end` of the file, whole lines unless `cont`. */
export interface RelayTailData {
	epoch: string;
	start: number;
	end: number;
	/** The index of the first line in this message. */
	line: number;
	/** The cursor did not fit: this starts the newest window, and what the phone held is void. */
	restart: boolean;
	/** The last line continues in the next message. */
	cont: boolean;
	/** This message reached the end of the file as it was. */
	eof: boolean;
	/**
	 * Not file content to keep: the body is the unterminated last line as it
	 * stands (its first 16 KiB), from byte `start`. It does not move the
	 * cursor, replaces the one before, and an empty body clears it.
	 */
	partial: boolean;
	/** Every field as sent, for the ones this build does not name. */
	header: RelayHeader;
}

export interface RelayTailHandlers {
	onData(data: RelayTailData, bytes: Uint8Array): void;
	/** `forbidden`, `not_found`, `io`, `unsupported`, or `closed` when the link ended under it. */
	onError(kind: string): void;
}

/** A tail the relay is following for this phone. */
export interface RelayTail {
	readonly id: number;
	/** A hidden view stops the pushes; {@link resume} looks at the file at once. */
	pause(): void;
	resume(): void;
	close(): void;
	/** Whole lines ending at byte `before`, at least `bytes` of them (`tail.before`). */
	before(before: number, bytes: number): Promise<RelayReply>;
}

/** Bytes of a pipe taken per turn of the writer. */
export const MUX_PIPE_CHUNK = 16 * 1024;
/** The writer waits while the socket holds more than this unsent. */
export const MUX_HIGH_WATER = 64 * 1024;
/** How soon the writer looks again when the socket was full. */
const PUMP_RETRY_MS = 8;
/** After a send with nothing heard for this long, the link is probed. */
export const MUX_PROBE_AFTER_MS = 2000;
/** A probe unanswered for this long means the socket is dead (spec section 7). */
export const MUX_PONG_MS = 1500;
/** How long a closed pipe's number waits for the relay's `pipe.closed` before it is used again. */
export const MUX_PIPE_CLOSE_WAIT_MS = 5000;
/** How long an early tail nobody adopted is kept before it is closed. */
export const MUX_EARLY_TAIL_WAIT_MS = 15_000;
/** Requests sent and not yet answered at one time; the relay refuses a seventeenth. */
export const MUX_REQUESTS_MAX = 12;

type PipePhase = 'waiting' | 'open' | 'closing' | 'done';

interface Pipe {
	/** The pipe's number once it has one. */
	n: number;
	phase: PipePhase;
	/** Writes not yet sent, cut to {@link MUX_PIPE_CHUNK}. */
	queue: Uint8Array[];
	/** `end` was called: `pipe.close` follows the queue. */
	ending: boolean;
	exited: boolean;
	stdout: ((chunk: Uint8Array) => void)[];
	exits: ((exit: RelayExit) => void)[];
	onClose?: (close: RelayClose) => void;
	/** The message that opens it, without its number: `pipe.open`, or `codex.open` with its target. */
	open: RelayHeader;
	/** Called on the relay's `pipe.opened`. */
	onOpened?: () => void;
	/** The relay's `pipe.closed`, when that is what ended it. */
	closedBy: RelayHeader | null;
}

interface TailEntry {
	id: number;
	handlers: RelayTailHandlers | null;
	/** What arrived before anyone adopted the tail. */
	held: ({ data: RelayTailData; bytes: Uint8Array } | { error: string })[];
	closed: boolean;
	timer: HostTimer | null;
}

interface Pending {
	t: string;
	resolve: (reply: RelayReply) => void;
	reject: (error: Error) => void;
	/** The first message's header and the bodies so far, of an answer that comes in several. */
	first: RelayHeader | null;
	chunks: Uint8Array[];
	total: number;
}

interface Call {
	promise: Promise<unknown>;
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
}

interface Part {
	header: RelayHeader;
	chunks: Uint8Array[];
	total: number;
	deflate: boolean;
	next: number;
}

function num(value: unknown, fallback = 0): number {
	return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function str(value: unknown): string {
	return typeof value === 'string' ? value : '';
}

/** An `id` or `rid` as text, for a key; empty for anything that is neither a number nor a string. */
function scalar(value: unknown): string {
	return typeof value === 'number' || typeof value === 'string' ? String(value) : '';
}

function concat(chunks: Uint8Array[], total: number): Uint8Array {
	if (chunks.length === 1) return chunks[0] as Uint8Array;
	const out = new Uint8Array(total);
	let at = 0;
	for (const chunk of chunks) {
		out.set(chunk, at);
		at += chunk.length;
	}
	return out;
}

const decoder = new TextDecoder();

export class RelayMux {
	readonly hello: RelayHello2;
	private readonly link: MuxLink;
	private readonly options: RelayMuxOptions;
	private readonly now: () => number;
	private over = false;

	// --- the writer ---
	private readonly urgent: Uint8Array[] = [];
	private readonly control: Uint8Array[] = [];
	private readonly bulk: Uint8Array[] = [];
	/** Pipes with something to send, in the order they take turns. */
	private readonly turns: Pipe[] = [];
	private pumpTimer: HostTimer | null = null;
	/** While the mux is being made nothing is sent. */
	private corked = false;

	// --- pipes ---
	private readonly pipes = new Map<number, Pipe>();
	/** Numbers whose `pipe.close` was sent and whose `pipe.closed` has not come. */
	private readonly closing = new Map<number, HostTimer>();
	/** Pipes opened while every number was taken by a closing one. */
	private readonly waiting: Pipe[] = [];

	// --- control ---
	private nextRid = 1;
	private readonly pending = new Map<number, Pending>();
	private readonly tails = new Map<number, TailEntry>();
	private nextTail = 1;
	private readonly calls = new Map<string, Call>();
	private nextCall = 1;
	/** Requests held back while {@link MUX_REQUESTS_MAX} are out. */
	private readonly held: (() => void)[] = [];
	private out = 0;
	private readonly parts = new Map<string, Part>();
	/** The control messages being handled in order behind an inflate; null when none is. */
	private chain: Promise<void> | null = null;

	// --- liveness ---
	private lastHeard: number;
	private watch: HostTimer | null = null;
	private probing = false;
	private nextPing = 1;
	private readonly probes = new Map<number, (alive: boolean) => void>();

	constructor(options: RelayMuxOptions) {
		this.options = options;
		this.link = options.link;
		this.hello = options.hello;
		this.now = options.now ?? Date.now;
		this.lastHeard = this.now();
		// What message 1 asked for is queued, not sent: the pipes opened in this same turn go ahead of it.
		this.corked = true;
		this.startEarly(options.early);
		this.corked = false;
		void Promise.resolve().then(() => this.pump());
	}

	/** Whether the relay offers `cap`. */
	has(cap: string): boolean {
		return this.hello.caps.includes(cap);
	}

	/** Whether the link under this mux has ended. */
	get ended(): boolean {
		return this.over;
	}

	/** Milliseconds since anything came from the relay. */
	get quietFor(): number {
		return this.now() - this.lastHeard;
	}

	// ------------------------------------------------------------------ pipes

	/** How many more pipes can be opened right now. */
	get pipesFree(): number {
		return this.over ? 0 : Math.max(0, this.hello.limits.pipes - this.pipes.size - this.waiting.length);
	}

	/**
	 * Opens a pipe: an `hc connect` on the host, as a process. Bytes may be
	 * written at once. With every pipe in use the process exits right away
	 * as one the relay refused for being one too many (4029).
	 */
	openPipe(onClose?: (close: RelayClose) => void): HcProcess {
		return this.pipeOf({ t: 'pipe.open' }, onClose);
	}

	/**
	 * Opens a Codex pipe (capability `codex`): the App Server socket of the
	 * managed Codex agent `target` names, which the relay finds and checks on
	 * its own core; the phone never names a path. Resolves with the bytes of
	 * that socket once the relay says the pipe is open, rejects with a
	 * {@link RelayCodexError} when it refuses or the link ends first. The
	 * phone speaks the WebSocket upgrade and its frames itself.
	 */
	openCodex(target: RelayCodexTarget): Promise<ByteDuplex> {
		if (this.over) return Promise.reject(new RelayCodexError('closed', 'the relay link has ended'));
		if (!this.has(RELAY_CAP.codex)) return Promise.reject(new RelayCodexError('unsupported', 'this relay does not open Codex pipes'));
		if (!Number.isInteger(target.generation) || target.generation < 1 || typeof target.bindingId !== 'string' || target.bindingId === '') {
			return Promise.reject(new RelayCodexError('bad_target', 'not a managed Codex binding and generation'));
		}
		return new Promise((resolve, reject) => {
			let opened = false;
			let pipe: Pipe | null = null;
			/** Why it ended, from the close; said once the exit comes. */
			let why = 'the Codex pipe ended';
			let ended: DuplexEnd | null = null;
			const data: ((bytes: Uint8Array) => void)[] = [];
			/** What came before anyone listened. */
			const held: Uint8Array[] = [];
			const ends: ((end: DuplexEnd) => void)[] = [];
			const process = this.pipeOf(
				{ t: 'codex.open', binding: target.bindingId, gen: target.generation },
				(close) => {
					if (opened) {
						why = close.byUs ? 'closed' : close.reason || 'the relay link ended';
						return;
					}
					const kind = str(pipe?.closedBy?.kind) || (close.code === RELAY_CLOSE.tooMany ? 'limit' : 'closed');
					reject(new RelayCodexError(kind, close.reason || `the relay refused the Codex pipe (${kind})`));
				},
				(made) => {
					pipe = made;
					made.onOpened = () => {
						if (opened || made.exited) return;
						opened = true;
						resolve(duplex);
					};
				},
			);
			process.onStdout((chunk) => {
				if (data.length === 0) held.push(chunk);
				else for (const handler of data) handler(chunk);
			});
			process.onExit(() => {
				if (!opened || ended) return;
				ended = { reason: why };
				for (const handler of ends.splice(0)) handler(ended);
			});
			const duplex: ByteDuplex = {
				write: (bytes) => process.write(bytes),
				onData: (handler) => {
					data.push(handler);
					for (const chunk of held.splice(0)) handler(chunk);
				},
				onEnd: (handler) => {
					if (ended) handler(ended);
					else ends.push(handler);
				},
				close: () => {
					// As the desktop's adapters do: the end is said now, once.
					if (!ended) {
						ended = { reason: 'closed' };
						for (const handler of ends.splice(0)) handler(ended);
					}
					process.kill();
				},
			};
		});
	}

	private pipeOf(open: RelayHeader, onClose?: (close: RelayClose) => void, made?: (pipe: Pipe) => void): HcProcess {
		const pipe: Pipe = { n: 0, phase: 'waiting', queue: [], ending: false, exited: false, stdout: [], exits: [], onClose, open, closedBy: null };
		made?.(pipe);
		if (this.over) {
			pipe.phase = 'done';
			this.exitLater(pipe, { code: null, signal: null, error: new Error('the relay link has ended') }, {
				code: null,
				kind: 'network',
				reason: 'the link has ended',
				byUs: false,
			});
		} else if (this.pipes.size + this.waiting.length >= this.hello.limits.pipes) {
			pipe.phase = 'done';
			this.exitLater(pipe, { code: RELAY_CLOSE.tooMany, signal: null }, {
				code: RELAY_CLOSE.tooMany,
				kind: 'too-many',
				reason: 'every pipe of this socket is in use',
				byUs: false,
			});
		} else {
			const n = this.freeNumber();
			if (n > 0) this.start(pipe, n);
			else this.waiting.push(pipe);
		}
		return {
			write: (data) => this.pipeWrite(pipe, data),
			end: () => this.pipeEnd(pipe, false),
			kill: () => this.pipeEnd(pipe, true),
			onStdout: (handler) => {
				pipe.stdout.push(handler);
			},
			onStderr: () => undefined,
			onExit: (handler) => {
				pipe.exits.push(handler);
			},
		};
	}

	/** The lowest pipe number that is neither open nor waiting for its `pipe.closed`; 0 when none. */
	private freeNumber(): number {
		for (let n = 1; n <= this.hello.limits.pipes; n++) {
			if (!this.pipes.has(n) && !this.closing.has(n)) return n;
		}
		return 0;
	}

	private start(pipe: Pipe, n: number): void {
		pipe.n = n;
		pipe.phase = 'open';
		this.pipes.set(n, pipe);
		this.urgent.push(encodeControl({ ...pipe.open, pipe: n }));
		if (pipe.queue.length > 0 || pipe.ending) this.turns.push(pipe);
		this.pump();
	}

	private pipeWrite(pipe: Pipe, data: Uint8Array): void {
		if (pipe.exited || pipe.ending || pipe.phase === 'closing' || pipe.phase === 'done' || data.length === 0) return;
		const idle = pipe.queue.length === 0;
		// Copies: the caller may reuse its array, and a piece may wait for its turn.
		for (let at = 0; at < data.length; at += MUX_PIPE_CHUNK) pipe.queue.push(data.slice(at, Math.min(at + MUX_PIPE_CHUNK, data.length)));
		if (pipe.phase !== 'open') return;
		if (idle) this.turns.push(pipe);
		this.pump();
	}

	/** `end` sends what was written and then closes; `kill` closes at once. Either way the exit is ours. */
	private pipeEnd(pipe: Pipe, now: boolean): void {
		if (pipe.exited || pipe.phase === 'closing' || pipe.phase === 'done') return;
		if (pipe.phase === 'waiting') {
			const at = this.waiting.indexOf(pipe);
			if (at >= 0) this.waiting.splice(at, 1);
			pipe.phase = 'done';
			this.exitLater(pipe, { code: 0, signal: null }, { code: null, kind: 'normal', reason: 'closed before it opened', byUs: true });
			return;
		}
		if (pipe.ending && !now) return;
		pipe.ending = true;
		if (now) {
			pipe.queue.length = 0;
			this.closePipe(pipe, true);
			return;
		}
		if (pipe.queue.length === 0) this.closePipe(pipe, true);
	}

	/** Sends `pipe.close`, holds the number until the relay confirms, and says the exit. */
	private closePipe(pipe: Pipe, urgent: boolean): void {
		if (pipe.phase !== 'open') return;
		pipe.phase = 'closing';
		const at = this.turns.indexOf(pipe);
		if (at >= 0) this.turns.splice(at, 1);
		const n = pipe.n;
		this.pipes.delete(n);
		// Data of this pipe still on its way must not reach whoever gets the number next.
		this.closing.set(
			n,
			setTimer(() => this.released(n), MUX_PIPE_CLOSE_WAIT_MS),
		);
		const message = encodeControl({ t: 'pipe.close', pipe: n });
		if (urgent) this.urgent.push(message);
		else this.link.send(message);
		this.exitLater(pipe, { code: 0, signal: null }, { code: RELAY_CLOSE.normal, kind: 'normal', reason: '', byUs: true });
		if (urgent) this.pump();
	}

	/** The relay confirmed a pipe is gone, or was given long enough: its number is free. */
	private released(n: number): void {
		const timer = this.closing.get(n);
		if (timer === undefined) return;
		clearTimer(timer);
		this.closing.delete(n);
		const next = this.waiting.shift();
		if (next && !this.over) this.start(next, n);
	}

	private pipeClosed(header: RelayHeader): void {
		const n = num(header.pipe);
		if (this.closing.has(n)) {
			this.released(n);
			return;
		}
		const pipe = this.pipes.get(n);
		if (!pipe) return;
		this.pipes.delete(n);
		const at = this.turns.indexOf(pipe);
		if (at >= 0) this.turns.splice(at, 1);
		pipe.phase = 'done';
		pipe.queue.length = 0;
		pipe.closedBy = header;
		const code = num(header.code, RELAY_CLOSE.hcExited);
		this.exit(pipe, { code, signal: null }, { code, kind: relayCloseKind(code), reason: str(header.reason), byUs: false });
		const next = this.waiting.shift();
		if (next) this.start(next, n);
	}

	private exitLater(pipe: Pipe, exit: RelayExit, close: Omit<RelayClose, 'opened' | 'handshaken'>): void {
		// After the caller has had the chance to listen, as a spawn failure is.
		void Promise.resolve().then(() => this.exit(pipe, exit, close));
	}

	private exit(pipe: Pipe, exit: RelayExit, close: Omit<RelayClose, 'opened' | 'handshaken'>): void {
		if (pipe.exited) return;
		pipe.exited = true;
		try {
			pipe.onClose?.({ ...close, opened: true, handshaken: true });
		} catch {
			// A listener's failure must not keep the exit from being said.
		}
		for (const handler of pipe.exits) handler(exit);
	}

	// ---------------------------------------------------------------- writer

	private pump(): void {
		if (this.over || this.corked) return;
		for (;;) {
			if (this.link.bufferedAmount() > MUX_HIGH_WATER) {
				if (this.pumpTimer === null) {
					this.pumpTimer = setTimer(() => {
						this.pumpTimer = null;
						this.pump();
					}, PUMP_RETRY_MS);
				}
				return;
			}
			const message = this.urgent.shift() ?? this.pipeTurn() ?? this.control.shift() ?? this.bulk.shift();
			if (!message) return;
			this.link.send(message);
			this.sent();
		}
	}

	/** The next piece of the next pipe in turn; its `pipe.close` once an ended pipe has nothing left. */
	private pipeTurn(): Uint8Array | undefined {
		const pipe = this.turns.shift();
		if (!pipe) return undefined;
		const piece = pipe.queue.shift();
		if (piece) {
			if (pipe.queue.length > 0 || pipe.ending) this.turns.push(pipe);
			return encodePipe(pipe.n, piece);
		}
		if (pipe.ending) this.closePipe(pipe, false);
		return this.urgent.shift() ?? this.pipeTurn();
	}

	private enqueue(queue: Uint8Array[], header: RelayHeader): void {
		if (this.over) return;
		queue.push(encodeControl(header));
		this.pump();
	}

	// -------------------------------------------------------------- liveness

	private sent(): void {
		if (this.watch !== null || this.over) return;
		this.watch = setTimer(() => this.check(), MUX_PROBE_AFTER_MS);
	}

	private check(): void {
		this.watch = null;
		if (this.over || this.now() - this.lastHeard < MUX_PROBE_AFTER_MS) return;
		void this.probe(MUX_PONG_MS).then((alive) => {
			if (!alive && !this.over) this.options.onDead?.();
		});
	}

	/**
	 * Asks the relay for a sign of life now. True as soon as anything comes
	 * from it, false when nothing has within `timeoutMs`.
	 */
	probe(timeoutMs: number = MUX_PONG_MS): Promise<boolean> {
		if (this.over) return Promise.resolve(false);
		const n = this.nextPing++;
		return new Promise((resolve) => {
			const timer = setTimer(() => {
				this.probes.delete(n);
				resolve(false);
			}, timeoutMs);
			this.probes.set(n, (alive) => {
				clearTimer(timer);
				resolve(alive);
			});
			// Ahead of everything, and past a full socket: it is what tells whether the socket moves at all.
			this.link.send(encodeControl({ t: 'ping', n }));
		});
	}

	private heard(): void {
		this.lastHeard = this.now();
		if (this.probes.size === 0) return;
		const waiting = [...this.probes.values()];
		this.probes.clear();
		for (const resolve of waiting) resolve(true);
	}

	// -------------------------------------------------------------- receiving

	/** One message from the relay, as the link decrypted it. */
	receive(plain: Uint8Array): void {
		if (this.over) return;
		let message;
		try {
			message = decodeRelayMessage(plain);
		} catch (error) {
			this.violation(error instanceof Error ? error.message : String(error));
			return;
		}
		this.heard();
		if (message.kind === 'pipe') {
			const pipe = this.pipes.get(message.pipe);
			// A closed pipe's last bytes, still on their way when it was closed, are dropped.
			if (pipe && !pipe.exited) for (const handler of pipe.stdout) handler(message.data);
			return;
		}
		const whole = this.assemble(message.header, message.body, message.flags);
		if (!whole) return;
		if (whole.deflate) {
			const inflate = this.options.inflate ?? inflateRaw;
			this.queue(async () => {
				let body: Uint8Array;
				try {
					body = await inflate(whole.body);
				} catch (error) {
					this.violation(error instanceof Error ? error.message : String(error));
					return;
				}
				this.dispatch(whole.header, body);
			});
		} else if (this.chain) {
			this.queue(() => this.dispatch(whole.header, whole.body));
		} else {
			try {
				this.dispatch(whole.header, whole.body);
			} catch (error) {
				this.handlerFailed(error);
			}
		}
	}

	/** A handler above threw: the stream it belongs to is its own business, the link is not broken. */
	private handlerFailed(error: unknown): void {
		console.error('Gjetr: a relay message could not be handled', error);
	}

	/** Runs `step` after the control messages already waiting. */
	private queue(step: () => void | Promise<void>): void {
		const run = async (): Promise<void> => {
			if (this.over) return;
			try {
				await step();
			} catch (error) {
				this.handlerFailed(error);
			}
		};
		const next: Promise<void> = (this.chain ?? Promise.resolve()).then(run);
		this.chain = next;
		void next.then(() => {
			if (this.chain === next) this.chain = null;
		});
	}

	/**
	 * Puts a split body together (4.2): the parts of one stream, named by
	 * `t` and `id` or `rid`, in order, the last one without the flag. Null
	 * while more are to come.
	 */
	private assemble(header: RelayHeader, body: Uint8Array, flags: number): { header: RelayHeader; body: Uint8Array; deflate: boolean } | null {
		const more = (flags & RELAY_FLAG_MORE) !== 0;
		const deflate = (flags & RELAY_FLAG_DEFLATE) !== 0;
		const key = `${header.t}\u0000${scalar(header.id)}\u0000${scalar(header.rid)}`;
		const open = this.parts.get(key);
		if (!open && !more) return { header, body, deflate };
		const part = open ?? { header, chunks: [], total: 0, deflate: false, next: 0 };
		if (num(header.part, part.next) !== part.next) {
			this.violation(`part ${String(header.part)} of ${header.t} out of order`);
			return null;
		}
		part.next++;
		part.chunks.push(body);
		part.total += body.length;
		part.deflate ||= deflate;
		if (part.total > RELAY_BODY_LIMIT) {
			this.violation(`a ${header.t} body past ${RELAY_BODY_LIMIT} bytes`);
			return null;
		}
		if (more) {
			this.parts.set(key, part);
			return null;
		}
		this.parts.delete(key);
		// The first part's fields, with what a later part added; `part` is the wire's, not the message's.
		const merged: RelayHeader = { ...part.header, ...header };
		delete merged.part;
		return { header: merged, body: concat(part.chunks, part.total), deflate: part.deflate };
	}

	private dispatch(header: RelayHeader, body: Uint8Array): void {
		if (this.over) return;
		switch (header.t) {
			case 'pipe.opened':
				this.pipes.get(num(header.pipe))?.onOpened?.();
				return;
			case 'pong':
				return;
			case 'pipe.closed':
				this.pipeClosed(header);
				return;
			case 'ping':
				// `n` goes back exactly as it came.
				this.urgent.push(encodeControl({ t: 'pong', n: header.n }));
				this.pump();
				return;
			case 'call.result':
			case 'call.error':
				this.callAnswered(header, body);
				return;
			case 'tail.data':
				this.tailData(header, body);
				return;
			case 'tail.error':
				this.tailError(num(header.id), str(header.kind) || 'io');
				return;
			case 'unsupported':
				this.unsupported(header);
				return;
			default:
				this.answered(header, body);
		}
	}

	private violation(why: string): void {
		if (this.over) return;
		this.options.onViolation(why);
	}

	// --------------------------------------------------------------- requests

	/**
	 * A request on the control channel, answered by `rid`: `<t>.data` resolves
	 * with the header and the whole body, `<t>.error` rejects with a
	 * {@link RelayRequestError}. `bulk` puts it behind everything else.
	 */
	request(t: string, fields: Record<string, unknown> = {}, bulk = true): Promise<RelayReply> {
		if (this.over) return Promise.reject(new RelayRequestError('closed', 'the relay link has ended'));
		const rid = this.nextRid++;
		return new Promise((resolve, reject) => {
			const send = (): void => {
				if (this.over) {
					reject(new RelayRequestError('closed', 'the relay link ended'));
					return;
				}
				this.out++;
				this.pending.set(rid, { t, resolve, reject, first: null, chunks: [], total: 0 });
				this.enqueue(bulk ? this.bulk : this.control, { ...fields, t, rid });
			};
			if (this.out < MUX_REQUESTS_MAX) send();
			else this.held.push(send);
		});
	}

	/** A request was answered: the next one held back goes out. */
	private settled(rid: number): void {
		if (!this.pending.delete(rid)) return;
		this.out--;
		this.held.shift()?.();
	}

	/** A byte range of a file under the relay's transcript roots (`file.read`). */
	async fileRead(path: string, offset: number, len: number): Promise<Uint8Array> {
		return (await this.request('file.read', { path, offset, len })).body;
	}

	/** The names in a folder under the roots (`file.list`), as the relay answered. */
	fileList(dir: string): Promise<RelayReply> {
		return this.request('file.list', { dir });
	}

	private answered(header: RelayHeader, body: Uint8Array): void {
		const rid = typeof header.rid === 'number' ? header.rid : null;
		const pending = rid === null ? undefined : this.pending.get(rid);
		const reply = header.t.endsWith('.data') || header.t.endsWith('.error');
		if (!pending || rid === null) {
			// An answer nobody waits for any more is dropped; anything else is a message this build does not know.
			if (!reply) {
				this.enqueue(this.urgent, {
					t: 'unsupported',
					of: header.t,
					...(header.id !== undefined ? { id: header.id } : {}),
					...(header.rid !== undefined ? { rid: header.rid } : {}),
				});
			}
			return;
		}
		if (header.t.endsWith('.error')) {
			this.settled(rid);
			pending.reject(new RelayRequestError(str(header.kind) || 'io', str(header.message)));
			return;
		}
		// A range of a file comes cut at the relay's chunk, each message on its own; `eof` marks the last.
		if (header.eof === false || pending.first) {
			pending.first ??= header;
			pending.chunks.push(body);
			pending.total += body.length;
			if (pending.total > RELAY_BODY_LIMIT) {
				this.settled(rid);
				pending.reject(new RelayRequestError('too_large', `a ${pending.t} answer past ${RELAY_BODY_LIMIT} bytes`));
				return;
			}
			if (header.eof === false) return;
			this.settled(rid);
			pending.resolve({
				header: { ...pending.first, end: header.end, eof: true, cont: false },
				body: concat(pending.chunks, pending.total),
			});
			return;
		}
		this.settled(rid);
		pending.resolve({ header, body });
	}

	/** The relay does not know a message this build sent: whatever waits on it fails as `unsupported`. */
	private unsupported(header: RelayHeader): void {
		const of = str(header.of);
		if (typeof header.rid === 'number') {
			const pending = this.pending.get(header.rid);
			if (pending) {
				this.settled(header.rid);
				pending.reject(new RelayRequestError('unsupported'));
			}
			return;
		}
		if (of === 'call') {
			this.calls.get(str(header.id))?.reject(new RelayRequestError('unsupported'));
			return;
		}
		// `tail.pause` and the like are hints: only an open the relay does not know ends the tail.
		if (of === 'tail.open' && typeof header.id === 'number') this.tailError(header.id, 'unsupported');
	}

	// ------------------------------------------------------------ early block

	private newCall(id: string): Call {
		let resolve: (value: unknown) => void = () => undefined;
		let reject: (error: Error) => void = () => undefined;
		const promise = new Promise<unknown>((res, rej) => {
			resolve = res;
			reject = rej;
		});
		// Nobody may ever ask for it; a refusal must not then count as unhandled.
		promise.catch(() => undefined);
		const call: Call = { promise, resolve, reject };
		this.calls.set(id, call);
		return call;
	}

	/**
	 * A read-only core call made by the relay (`terminal.list`, `doc.get`,
	 * `server.status`): the core's `result`. Rejects with the relay's error
	 * kind, `unsupported` when the relay has no `call`.
	 */
	call(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
		if (this.over) return Promise.reject(new RelayRequestError('closed', 'the relay link has ended'));
		if (!this.has(RELAY_CAP.call)) return Promise.reject(new RelayRequestError('unsupported'));
		const id = `c${this.nextCall++}`;
		const call = this.newCall(id);
		this.enqueue(this.control, { t: 'call', id, method, params });
		return call.promise.finally(() => this.calls.delete(id));
	}

	private startEarly(early: RelayEarly | null): void {
		if (!early) return;
		const status = this.hello.early;
		for (const asked of early.calls ?? []) {
			const call = this.newCall(asked.id);
			if (status === 'ok') continue;
			// Not run (a `ts` the relay had seen, or early data is off): asked again in the first flight.
			if (this.has(RELAY_CAP.call)) {
				this.enqueue(this.control, { t: 'call', id: asked.id, method: asked.method, params: asked.params ?? {} });
			} else {
				call.reject(new RelayRequestError(status, `the relay did not run the early calls (${status})`));
			}
		}
		for (const request of early.tails ?? []) {
			const entry = this.tailEntry(request.id);
			this.nextTail = Math.max(this.nextTail, request.id + 1);
			if (!this.has(RELAY_CAP.tail)) entry.held.push({ error: 'unsupported' });
			// Refused as a replay, or early data is off: asked again in the first flight, one round trip later.
			else if (status !== 'ok') this.enqueue(this.control, { ...request, t: 'tail.open' });
			entry.timer = setTimer(() => {
				entry.timer = null;
				if (!entry.handlers) this.closeTail(entry);
			}, MUX_EARLY_TAIL_WAIT_MS);
		}
	}

	/**
	 * The answer to an early call of message 1, by its `id`: the core's
	 * `result`, whether it came with the handshake or was asked again after
	 * it. Rejects with the relay's error kind, or with `stale` or `off` when
	 * the relay neither ran the block nor takes a `call`; undefined when
	 * message 1 carried no such call.
	 */
	earlyCall(id: string): Promise<unknown> | undefined {
		return this.calls.get(id)?.promise;
	}

	private callAnswered(header: RelayHeader, body: Uint8Array): void {
		const call = this.calls.get(str(header.id));
		if (!call) return;
		if (header.t === 'call.error') {
			call.reject(new RelayRequestError(str(header.kind) || 'io', str(header.message)));
			return;
		}
		try {
			call.resolve(JSON.parse(decoder.decode(body)) as unknown);
		} catch {
			call.reject(new RelayRequestError('io', 'the relay passed on an answer that is not JSON'));
		}
	}

	// ------------------------------------------------------------------ tails

	private tailEntry(id: number): TailEntry {
		const entry: TailEntry = { id, handlers: null, held: [], closed: false, timer: null };
		this.tails.set(id, entry);
		return entry;
	}

	/** Follows a file (`tail.open`): the relay sends what lies after the cursor, then what is appended. */
	openTail(request: Omit<RelayTailRequest, 'id'>, handlers: RelayTailHandlers): RelayTail {
		const id = this.nextTail++;
		const entry = this.tailEntry(id);
		entry.handlers = handlers;
		if (this.over) void Promise.resolve().then(() => this.tailError(id, 'closed'));
		else if (!this.has(RELAY_CAP.tail)) void Promise.resolve().then(() => this.tailError(id, 'unsupported'));
		else this.enqueue(this.control, { ...request, t: 'tail.open', id });
		return this.tailHandle(entry);
	}

	/**
	 * Takes over a tail that message 1 opened, by the `id` it was given
	 * there. What the relay has sent for it since is handed over at once, in
	 * order. Null when there is no such tail, or it was given up for lack of
	 * anyone to adopt it.
	 */
	adoptTail(id: number, handlers: RelayTailHandlers): RelayTail | null {
		const entry = this.tails.get(id);
		if (!entry || entry.closed || entry.handlers) return null;
		entry.handlers = handlers;
		clearTimer(entry.timer);
		entry.timer = null;
		for (const item of entry.held.splice(0)) {
			if ('error' in item) {
				this.tailError(id, item.error);
				break;
			}
			handlers.onData(item.data, item.bytes);
		}
		return this.tailHandle(entry);
	}

	private tailHandle(entry: TailEntry): RelayTail {
		const control = (t: string): void => {
			if (!entry.closed) this.enqueue(this.control, { t, id: entry.id });
		};
		return {
			id: entry.id,
			pause: () => control('tail.pause'),
			resume: () => control('tail.resume'),
			close: () => this.closeTail(entry),
			before: (before, bytes) => this.request('tail.before', { id: entry.id, before, bytes }),
		};
	}

	private closeTail(entry: TailEntry): void {
		if (entry.closed) return;
		entry.closed = true;
		clearTimer(entry.timer);
		entry.timer = null;
		entry.held.length = 0;
		this.tails.delete(entry.id);
		this.enqueue(this.control, { t: 'tail.close', id: entry.id });
	}

	private tailData(header: RelayHeader, bytes: Uint8Array): void {
		const entry = this.tails.get(num(header.id));
		if (!entry || entry.closed) return;
		const start = num(header.start);
		const data: RelayTailData = {
			epoch: str(header.epoch),
			start,
			end: num(header.end, start + bytes.length),
			line: num(header.line),
			restart: header.restart === true,
			cont: header.cont === true,
			eof: header.eof === true,
			partial: header.partial === true,
			header,
		};
		if (entry.handlers) entry.handlers.onData(data, bytes);
		else entry.held.push({ data, bytes });
	}

	/** A tail the relay refused, or that ended: said once, and the tail is gone. */
	private tailError(id: number, kind: string): void {
		const entry = this.tails.get(id);
		if (!entry || entry.closed) return;
		if (!entry.handlers) {
			entry.held.push({ error: kind });
			return;
		}
		entry.closed = true;
		clearTimer(entry.timer);
		entry.timer = null;
		this.tails.delete(id);
		entry.handlers.onError(kind);
	}

	// -------------------------------------------------------------------- end

	/**
	 * The link ended, as `close` says: every pipe exits with it, every
	 * request fails as `closed`, every tail is told. Nothing is sent after.
	 */
	closed(close: RelayClose, exit: RelayExit): void {
		if (this.over) return;
		this.over = true;
		clearTimer(this.pumpTimer);
		clearTimer(this.watch);
		this.pumpTimer = null;
		this.watch = null;
		for (const timer of this.closing.values()) clearTimer(timer);
		this.closing.clear();
		this.urgent.length = 0;
		this.control.length = 0;
		this.bulk.length = 0;
		this.turns.length = 0;
		this.parts.clear();
		const probes = [...this.probes.values()];
		this.probes.clear();
		for (const resolve of probes) resolve(false);
		const pipes = [...this.pipes.values(), ...this.waiting.splice(0)];
		this.pipes.clear();
		for (const pipe of pipes) {
			pipe.phase = 'done';
			pipe.queue.length = 0;
			this.exit(pipe, exit, { code: close.code, kind: close.kind, reason: close.reason, byUs: close.byUs });
		}
		const ended = new RelayRequestError('closed', 'the relay link ended');
		for (const pending of [...this.pending.values()]) pending.reject(ended);
		this.pending.clear();
		for (const send of this.held.splice(0)) send();
		for (const call of this.calls.values()) call.reject(ended);
		for (const entry of [...this.tails.values()]) {
			clearTimer(entry.timer);
			entry.timer = null;
			if (entry.closed) continue;
			entry.closed = true;
			entry.handlers?.onError('closed');
		}
		this.tails.clear();
	}
}
