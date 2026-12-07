/**
 * The native view's controller for one controlled Claude agent on herdr-core
 * (ADR-0021, #216): Claude in stream-json mode behind the wrapper in an hc
 * terminal, which this client attaches to but did not necessarily start and
 * never owns. The same machinery as the `claude` kind's (ADR-0007): a
 * {@link ClaudeProcess} over the terminal's attach channel
 * (`./hcStreamChild.ts`), every line through the strict writer, cards
 * answered with `control_response`, the session bar's settings and the
 * context breakdown by control requests, Stop by the `interrupt` request.
 * What differs is that the agent is shared and outlives this client:
 *
 * - **Status is not this client's.** The wrapper reports it to hc (OSC
 *   7501) and the hc watcher reads it; this controller adds only what the
 *   stream says and hc does not: the pending requests, the session id after
 *   a `/clear`, and the session's settings (#160).
 * - **No auto-deny.** A control request nothing here declared is left
 *   alone, and so is a request no view shows: another client may answer it.
 *   Detaching denies nothing either.
 * - **First answer wins.** Every client sees every request and answers
 *   whichever it likes; Claude takes the first and ignores the rest. The
 *   wrapper writes an answered line (`wrapper-answered`) as it passes the
 *   first answer on, before the tool runs, and moves its 7501 status out of
 *   `blocked` then. A request leaves the ledger when this client answers
 *   it, at that line, when Claude withdraws it, when the tool call it asked
 *   for ends (a `user` line with that call's `tool_result`), when the turn
 *   ends or a new one starts, and when a new wrapper starts
 *   (`wrapper-start`: a resumed process holds none of the old one's
 *   requests). These come in the stream's own order, so a status event that
 *   races on the other connection never clears a newer request, and a
 *   parallel request outlives its sibling's answer. When the 7501 status
 *   does leave `blocked` while a request is still held, the tail is read
 *   again (below) and decides; the answered line is in it.
 * - **The tail, not the paint.** On attach, on every resync the child
 *   reports, and on that status change, the ledger, the session and its
 *   settings are rebuilt from `terminal.read` (about 600 KB, where a pending
 *   request sits at the end); whatever the live stream said while the read
 *   was out is applied again on top, so the read never undoes a newer line.
 *   A request this client answered stays answered whatever the tail says.
 * - **Per-client request ids.** This client's control requests carry its own
 *   prefix, so an answer to another client's `get_context_usage` never
 *   settles one of ours.
 * - **Detach, not stop.** Closing the view or Obsidian lets go of the
 *   terminal; only {@link ControlledClaude.stop} ends the agent, with the
 *   `interrupt` request and then `terminal.kill`.
 *
 * No Obsidian and no Node at load: the child and the timers are injected.
 */

import type { SessionInfo } from '../native/conversation';
import type { PendingRequest, WaitingAnswer } from '../native/pendingRequest';
import type { PromptImage } from '../native/promptImages';
import { sessionControlToSend, CONTEXT_NOT_ANSWERED, SETTING_REFUSED } from './agents';
import { ClaudeProcess, type ClaudeChild, type ClaudeTimers } from './process';
import {
	controlResponse,
	parseStreamLine,
	pendingRequestOf,
	permissionResponse,
	SESSION_ID_RE,
	userMessage,
	type ContextUsage,
	type SessionControl,
	type StreamEvent,
	type ToolPermissionRequest,
} from './protocol';
import type { LocalSettingsTarget } from './projectRoot';
import { foldContextWindow, foldRuntimeInfo } from './sessionInfo';

/** What a controlled agent's child adds to a plain one: the scrollback, and letting go. */
export interface ControlledChild extends ClaudeChild {
	/** Whole JSON lines the terminal's scrollback still holds, oldest first. */
	readTail(): Promise<{ lines: string[] }>;
	detach(): void;
}

/** What changed about a controlled agent, for the watcher. */
export type ControlledChange = 'request' | 'info' | 'session' | 'ended';

export interface ControlledClaudeOptions {
	/**
	 * Attaches to the agent's terminal; `onResync` is called when lines may
	 * have gone by unseen (a reattach, a repaint).
	 */
	attach(onResync: () => void): ControlledChild;
	timers: ClaudeTimers;
	/** What this client's control request ids start with. */
	requestPrefix: string;
	/** Where Claude writes a project rule for this agent; null when not known (another machine). */
	settings: LocalSettingsTarget | null;
	onChange(change: ControlledChange): void;
}

/** Said when a card answers a request that is no longer waiting. */
export const REQUEST_GONE = 'that request is no longer waiting';
/** Said when an answer does not fit its request. */
export const ANSWER_UNFIT = 'that answer does not fit the request';
/** Said for anything asked of an agent this client has let go of or that has exited. */
export const NOT_ATTACHED = 'Obsidian is not attached to this agent';

/** How many answered request ids are remembered against a stale tail. */
const ANSWERED_KEPT = 256;
/** How many live events are kept while a tail read is out; more and the read is asked again. */
const SINCE_READ_KEPT = 10_000;

/**
 * What the stream says of the session, folded line by line: the requests
 * waiting (oldest first), the session id, and the settings it states. The
 * same fold rebuilds it from the tail and keeps it from live lines.
 */
export class StreamLedger {
	readonly pending = new Map<string, ToolPermissionRequest>();
	sessionId = '';
	info: SessionInfo = {};
	/** The session's name, from the newest `session_title_changed`; '' while none said one. */
	title = '';

	/** Folds one event in; true when the pending requests changed. */
	apply(event: StreamEvent): boolean {
		this.info = foldRuntimeInfo(this.info, event);
		switch (event.type) {
			case 'title':
				this.title = event.title;
				return false;
			case 'init':
				this.session(event.sessionId);
				// A turn starts only once the one before it ended.
				return this.clear();
			case 'result':
				this.session(event.sessionId);
				return this.clear();
			case 'permission':
				this.pending.set(event.request.requestId, event.request);
				return true;
			case 'wrapper-start':
				// A new process: what the scrollback shows of the one before no longer waits.
				this.session(event.sessionId);
				return this.clear();
			case 'cancel':
			case 'wrapper-answered':
				return this.pending.delete(event.requestId);
			case 'tool-results': {
				let moved = false;
				for (const [id, request] of this.pending) {
					if (request.toolUseId && event.toolUseIds.includes(request.toolUseId)) {
						this.pending.delete(id);
						moved = true;
					}
				}
				return moved;
			}
			default:
				return false;
		}
	}

	/** Takes Claude's session id; a different one is a new session (`/clear`), which the old one's name is not. */
	private session(id: string): void {
		if (!SESSION_ID_RE.test(id)) return;
		if (this.sessionId && id !== this.sessionId) this.title = '';
		this.sessionId = id;
	}

	private clear(): boolean {
		if (this.pending.size === 0) return false;
		this.pending.clear();
		return true;
	}
}

export class ControlledClaude {
	private readonly process: ClaudeProcess;
	private child: ControlledChild | null = null;
	private ledger = new StreamLedger();
	/** Requests this client answered, newest last: a tail read before Claude moved on still shows them. */
	private readonly answered = new Set<string>();
	/** Live events since the newest tail read went out, applied again on top of it; null while none is out. */
	private sinceRead: StreamEvent[] | null = null;
	private readSeq = 0;
	private ended = false;
	/** One card per request, so an unchanged request reads as the same object. */
	private readonly cards = new WeakMap<ToolPermissionRequest, PendingRequest>();

	constructor(private readonly options: ControlledClaudeOptions) {
		this.process = new ClaudeProcess({
			// The child attaches; nothing is started, so there is no argv to run.
			argv: [],
			cwd: '',
			env: {},
			spawn: () => {
				const child = options.attach(() => void this.readTail());
				this.child = child;
				return child;
			},
			timers: options.timers,
			requestPrefix: options.requestPrefix,
			onEvent: (event) => this.onEvent(event),
			onExit: () => this.end(),
		});
	}

	/** Attaches, and reads the tail for what waited before this client came. */
	start(): void {
		if (this.child || this.ended) return;
		this.process.start();
		if (this.process.alive) void this.readTail();
	}

	/** Attached and not let go of: the agent may be asked things. */
	get alive(): boolean {
		return !this.ended && this.process.alive;
	}

	/**
	 * The session the stream last named (an `init`, a `result`, the wrapper's
	 * start line), which after a `/clear` is no longer the one the terminal
	 * was started on and labelled with; empty before any said one. A change
	 * is told as `session`.
	 */
	get sessionId(): string {
		return this.ledger.sessionId;
	}

	/** The session's name as the stream last said it (`/rename`); '' while it said none. */
	get sessionTitle(): string {
		return this.ledger.title;
	}

	/** What the stream said of the session's settings (#160). The same object until a field changes. */
	get info(): SessionInfo {
		return this.ledger.info;
	}

	/** The oldest request waiting, as the waiting card shows it; null when none. */
	get request(): PendingRequest | null {
		const first = this.ledger.pending.values().next();
		if (first.done) return null;
		let card = this.cards.get(first.value);
		if (!card) {
			card = pendingRequestOf(first.value, this.options.settings);
			this.cards.set(first.value, card);
		}
		return card;
	}

	/** One prompt, as the `claude` kind writes it. Throws when it cannot be written. */
	prompt(text: string, images: readonly PromptImage[] = []): void {
		this.ensureAlive();
		this.process.send(userMessage(text, images));
	}

	/** The `interrupt` control request: ends the running turn, keeps the agent. */
	interrupt(): void {
		this.ensureAlive();
		this.process.interrupt();
	}

	/**
	 * Answers a waiting request with `control_response`. Another client may
	 * have answered first, which Claude keeps; this answer is then ignored.
	 */
	respond(requestId: string, answer: WaitingAnswer): void {
		const request = this.ledger.pending.get(requestId);
		if (!request || !this.alive) throw new Error(REQUEST_GONE);
		// The project grant is offered only where its file is known.
		const response = answer.type === 'allow-project' && !this.options.settings ? null : permissionResponse(request, answer);
		if (!response) throw new Error(ANSWER_UNFIT);
		this.process.send(controlResponse(requestId, response));
		this.remember(requestId);
		this.ledger.pending.delete(requestId);
		this.tell('request');
	}

	/**
	 * Changes the session's model, effort or permission mode (#162), as the
	 * `claude` kind does, and settles with Claude's answer. The model and mode
	 * come back in the answer, which the ledger folds; the effort is recorded
	 * from the request, since its answer is bare.
	 */
	async changeSetting(control: SessionControl): Promise<void> {
		this.ensureAlive();
		const answer = await this.process.sessionControl(sessionControlToSend(control));
		if (!answer.ok) throw new Error(answer.error || answer.errorCode || SETTING_REFUSED);
		if (control.setting === 'effort' && this.ledger.info.effort !== control.effort) {
			this.ledger.info = { ...this.ledger.info, effort: control.effort };
			this.tell('info');
		}
	}

	/** The context breakdown (#171), which writes nothing to the conversation. */
	async contextUsage(): Promise<ContextUsage> {
		this.ensureAlive();
		const answer = await this.process.contextUsage();
		if (!answer.ok) throw new Error(answer.error || answer.errorCode || CONTEXT_NOT_ANSWERED);
		const usage = answer.context;
		if (!usage) throw new Error(CONTEXT_NOT_ANSWERED);
		const windows = usage.model && usage.maxTokens > 0 ? { [usage.model]: usage.maxTokens } : {};
		const info = foldContextWindow(this.ledger.info, windows);
		if (info !== this.ledger.info) {
			this.ledger.info = info;
			this.tell('info');
		}
		return usage;
	}

	/**
	 * hc's status for the terminal moved: when it left `blocked` while a
	 * request is still held here, the request was answered somewhere (or the
	 * stream lags); the tail decides which.
	 */
	statusLeftBlocked(): void {
		if (this.alive && this.ledger.pending.size > 0) void this.readTail();
	}

	/** Lets go of the terminal; the agent runs on, and nothing is denied. */
	detach(): void {
		if (this.ended) return;
		this.process.detach();
		this.end();
	}

	/**
	 * Ends the agent: the `interrupt` request, then `terminal.kill`. Nothing
	 * waiting is denied first, since the kill ends it anyway.
	 */
	async stop(): Promise<void> {
		if (!this.alive) return;
		await this.process.stop({ busy: true, pending: [] });
	}

	private ensureAlive(): void {
		if (!this.alive) throw new Error(NOT_ATTACHED);
	}

	private onEvent(event: StreamEvent): void {
		if (this.ended) return;
		const before = { session: this.ledger.sessionId, info: this.ledger.info, title: this.ledger.title };
		const moved = this.ledger.apply(event);
		if (this.sinceRead) {
			this.sinceRead.push(event);
			// A read that takes this long is asked again rather than kept up with.
			if (this.sinceRead.length > SINCE_READ_KEPT) void this.readTail();
		}
		this.report(before, moved);
	}

	/**
	 * Rebuilds the ledger from the terminal's scrollback, then applies what
	 * came live meanwhile. The newest read wins; a failed one changes nothing.
	 */
	private async readTail(): Promise<void> {
		const child = this.child;
		if (!child || this.ended) return;
		const seq = ++this.readSeq;
		const since: StreamEvent[] = [];
		this.sinceRead = since;
		let lines: string[];
		try {
			lines = (await child.readTail()).lines;
		} catch {
			if (seq === this.readSeq) this.sinceRead = null;
			return;
		}
		if (this.ended || seq !== this.readSeq) return;
		this.sinceRead = null;
		const rebuilt = new StreamLedger();
		for (const line of lines) {
			const event = parseStreamLine(line);
			if (event) rebuilt.apply(event);
		}
		for (const event of since) rebuilt.apply(event);
		for (const id of this.answered) rebuilt.pending.delete(id);
		// A request still waiting keeps its object, and so its card.
		for (const id of rebuilt.pending.keys()) {
			const known = this.ledger.pending.get(id);
			if (known) rebuilt.pending.set(id, known);
		}
		// Kept where the tail says nothing newer: an effort set here, a window asked for.
		if (!rebuilt.sessionId) rebuilt.sessionId = this.ledger.sessionId;
		if (!rebuilt.title && rebuilt.sessionId === this.ledger.sessionId) rebuilt.title = this.ledger.title;
		rebuilt.info = mergeInfo(this.ledger.info, rebuilt.info);
		const before = { session: this.ledger.sessionId, info: this.ledger.info, title: this.ledger.title };
		const moved = !samePending(this.ledger.pending, rebuilt.pending);
		this.ledger = rebuilt;
		this.report(before, moved);
	}

	private report(before: { session: string; info: SessionInfo; title: string }, moved: boolean): void {
		// A new name is the session's own news, as a new id is: what keeps the labels on it hears both.
		if (this.ledger.sessionId !== before.session || this.ledger.title !== before.title) this.tell('session');
		if (this.ledger.info !== before.info) this.tell('info');
		if (moved) this.tell('request');
	}

	private remember(requestId: string): void {
		this.answered.add(requestId);
		if (this.answered.size <= ANSWERED_KEPT) return;
		const oldest = this.answered.values().next();
		if (!oldest.done) this.answered.delete(oldest.value);
	}

	private end(): void {
		if (this.ended) return;
		this.ended = true;
		this.sinceRead = null;
		this.ledger.pending.clear();
		this.tell('ended');
	}

	private tell(change: ControlledChange): void {
		try {
			this.options.onChange(change);
		} catch {
			// The watcher's trouble, not the agent's.
		}
	}
}

/** `rebuilt`'s fields over `kept`'s, the same object when nothing differs. */
function mergeInfo(kept: SessionInfo, rebuilt: SessionInfo): SessionInfo {
	const merged: SessionInfo = { ...kept, ...rebuilt };
	// Small plain objects: the model and the window are compared by value.
	return JSON.stringify(merged) === JSON.stringify(kept) ? kept : merged;
}

function samePending(a: ReadonlyMap<string, ToolPermissionRequest>, b: ReadonlyMap<string, ToolPermissionRequest>): boolean {
	if (a.size !== b.size) return false;
	const left = [...a.keys()];
	const right = [...b.keys()];
	return left.every((id, index) => id === right[index]);
}
