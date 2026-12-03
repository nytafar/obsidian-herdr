/**
 * One block's request on a pane's screen, from the first read to the receipt
 * (ADR-0009, #186): reading it and trying again, the trust prompt's wait, the
 * request it was matched to, the answer in flight, what stops that answer, and
 * what says it arrived. The waiting card (`./waitingCardView.ts`) draws this
 * and forwards the user's press; it decides none of it.
 *
 * The trust prompt's rules are here once, for the card and for "Trust new
 * folders automatically" (`./trustWatch.ts`): {@link TrustSettle} says when a
 * prompt has stayed up, {@link trustReceipt} that the press worked, and
 * {@link sentNothing} when another press may follow.
 *
 * No DOM and no Obsidian: `tests/screenRequest.test.ts` drives it against a
 * fake screen.
 */

import type { ScreenDialog } from '../agents/screenDialog';
import type { AgentStatus } from '../herdr/types.gen';
import { clearTimer, setTimer, type HostTimer } from '../hostTimers';
import type { ToolEntry } from './conversation';
import {
	withShown,
	type AnswerOutcome,
	type AnswerReceipt,
	type AnswerRun,
	type ScreenAnswer,
	type ScreenExpectation,
} from './screenAnswer';
import type { ScreenAnswering } from './screenAnswerers';
import {
	findReceipt,
	outcomeView,
	ownCall,
	screenRequests,
	transcriptMark,
	type CallKind,
	type FoundReceipt,
	type TranscriptMark,
} from './screenCard';
import type { SessionModelView } from './sessionModel';
import type { PaneSnapshot } from './sessionWatcher';
import { danglingToolUse } from './waitingCard';

// ---------------------------------------------------------- the trust prompt

/**
 * How long the prompt must have been on screen before a key goes. Measured
 * 2026-11-06 on hc 0.1.18 with Claude Code 2.1.318: Claude draws the trust
 * prompt, then within half a second draws it again with the cursor back on
 * "No, exit", so a `down` that showed can be undone before its `enter`, and
 * `enter` there exits Claude. A `down` sent a second after the prompt showed
 * stayed.
 */
const TRUST_SETTLE_MS = 1500;
/** Between looks at the pane while the answer waits for the session to start. */
const STARTED_POLL_MS = 250;

/**
 * Whether the trust prompt has stayed up. Only `ScreenAnswerer.inspect`'s word
 * counts, which has matched the folder, the options and the runtime's message,
 * so a prompt for another folder never does; one look without it starts the
 * wait again.
 */
export class TrustSettle {
	private since: number | null = null;

	constructor(
		private readonly ms: number = TRUST_SETTLE_MS,
		private readonly now: () => number = Date.now,
	) {}

	/** One look at the screen: true once the prompt has been there long enough. */
	saw(prompt: boolean): boolean {
		if (!prompt) {
			this.since = null;
			return false;
		}
		const now = this.now();
		this.since ??= now;
		return now - this.since >= this.ms;
	}
}

const STARTED: readonly AgentStatus[] = ['idle', 'working', 'done'];

/** Whether the agent is past the trust prompt: a session, or a status Claude only reports once trusted. */
export function sessionStarted(pane: Pick<PaneSnapshot, 'agentSession' | 'agentStatus'>): boolean {
	return pane.agentSession !== '' || STARTED.includes(pane.agentStatus);
}

/**
 * The trust prompt's receipt (ADR-0009 §4): `started` once the pane is past
 * it, `exited` once the pane is gone. Polls `pane` until then, or until the
 * driver stops waiting.
 */
export function trustReceipt(
	pane: () => Pick<PaneSnapshot, 'agentSession' | 'agentStatus'> | null,
	signal: AbortSignal,
	pollMs = STARTED_POLL_MS,
): Promise<AnswerReceipt> {
	return new Promise((resolve) => {
		const look = (): void => {
			if (signal.aborted) return;
			const now = pane();
			if (!now) return resolve({ kind: 'exited' });
			if (sessionStarted(now)) return resolve({ kind: 'started' });
			setTimer(look, pollMs);
		};
		look();
	});
}

/**
 * Whether an answer's outcome says nothing reached the terminal, so the trust
 * claim may go back for another press: another answer was in flight, or it
 * was refused or cancelled before any key. Anything else keeps the claim.
 */
export function sentNothing(outcome: AnswerOutcome): boolean {
	switch (outcome.kind) {
		case 'busy':
			return true;
		case 'refused':
		case 'cancelled':
			return outcome.pressed === 0;
		default:
			return false;
	}
}

// --------------------------------------------------------------- the request

/** How many times a screen that shows no dialog yet is read before the request says so. */
const READ_ATTEMPTS = 5;
/** Between reads: Claude draws its dialog shortly after it reports the block. */
const READ_RETRY_MS = 700;
/** After an answer went through, how long before what the terminal shows next is read. */
const NEXT_READ_MS = 1500;

/** Which block the agent is in, as far as a request on its screen is concerned. */
export interface ScreenBlock {
	/** The session and its transcript; a change stops an answer before its next key. */
	session: string;
	/** The block without its dangling call: the session, the plan, the block kind. */
	block: string;
	/** The transcript's newest call without a result, or null. */
	dangling: ToolEntry | null;
}

export function screenBlock(model: SessionModelView | null): ScreenBlock {
	const session = `${model?.agentSession ?? ''}\n${model?.path ?? ''}`;
	return {
		session,
		block: [session, model?.plan ?? '', model?.blockKind ?? ''].join('\n'),
		dangling: danglingToolUse(model?.state.turns ?? []),
	};
}

export interface ScreenRequestOptions {
	/** The block it is read for. */
	block: ScreenBlock;
	/** Reading and answering the pane's screen. */
	screen: ScreenAnswering;
	/** What kind of call a dangling one is, by the agent's format. */
	callKind: CallKind;
	paneId: () => string;
	/** The pane's session model, or null while none is held. */
	model: () => SessionModelView | null;
	/** A read ended: {@link ScreenRequest.phase} is no longer `reading`. */
	changed: () => void;
	/** An answer went through, and what the terminal shows next may be read. */
	next: () => void;
	/** The clock; tests drive it. */
	now?: () => number;
}

export class ScreenRequest {
	phase: 'reading' | 'ready' | 'none' = 'reading';
	/** Why no answer is offered, while `none`. */
	reason = '';
	/** The request, completed with what its read showed, once `ready`. */
	expectation: ScreenExpectation | null = null;
	/** That read's dialog: what there is to show and offer. */
	dialog: ScreenDialog | null = null;
	/** The transcript line the last outcome was judged by. */
	found: FoundReceipt | null = null;

	/** The newest dangling call now known to be this request's, or the one it was read with. */
	private dangling: string;
	/** The last answer's outcome, unless it left the request as it was. */
	private outcome: AnswerOutcome | null = null;
	private run: AnswerRun | null = null;
	private stopped = false;
	private timer: HostTimer | null = null;
	private readonly settle: TrustSettle;
	/**
	 * Where the transcript stood when the last answer was pressed: only what
	 * Claude wrote after it (or a call open then) is that answer's receipt.
	 * Null before a press, and for a press made while the transcript was not
	 * read yet, whose receipt then never comes from the transcript.
	 */
	private mark: TranscriptMark | null = null;

	constructor(private readonly options: ScreenRequestOptions) {
		this.dangling = options.block.dangling?.id ?? '';
		this.settle = new TrustSettle(options.screen.settleMs, options.now);
	}

	/** An answer is on its way. */
	get answering(): boolean {
		return this.run !== null;
	}

	/** It was let go of: nothing it still had under way reads, draws or presses. */
	get gone(): boolean {
		return this.stopped;
	}

	/** Starts reading the screen. */
	start(): void {
		void this.read(0);
	}

	/**
	 * Whether the block as it is now is still this request's. While an answer
	 * runs it always is, and a new session or a newer request stops that answer
	 * before its next key (ADR-0009 §5); the request's own call landing late (a
	 * Bash or Write call lags its dialog) is the same request.
	 */
	holds(now: ScreenBlock): boolean {
		const { block } = this.options;
		const own =
			now.dangling !== null &&
			this.expectation !== null &&
			ownCall(now.dangling, this.expectation, this.options.callKind);
		if (this.run) {
			if (now.session !== block.session) this.run.cancel('the session changed');
			else if (now.dangling && now.dangling.id !== (block.dangling?.id ?? '') && this.expectation && !own) {
				this.run.cancel('Claude asked something new');
			}
			return true;
		}
		if (now.block !== block.block) return false;
		const id = now.dangling?.id ?? '';
		if (id === this.dangling) return true;
		if (!own || this.outcome !== null) return false;
		this.dangling = id;
		return true;
	}

	/** Lets go of it: an answer stops before its next key, and its reads and waits end. */
	stop(reason: string): void {
		this.stopped = true;
		this.run?.cancel(reason);
		clearTimer(this.timer);
		this.timer = null;
	}

	/**
	 * Answers it through the shared driver (ADR-0009 §2–§5). Null when there is
	 * nothing to answer or an answer is under way; `claimed` when the trust
	 * prompt was pressed once already, from here or anywhere else (§3).
	 * `screen` is the pane's as it is now.
	 */
	answer(answer: ScreenAnswer, screen: ScreenAnswering): Promise<AnswerOutcome> | 'claimed' | null {
		const expectation = this.expectation;
		if (!expectation || this.run || this.stopped) return null;
		// Taken before any key, kept unless nothing reached the terminal.
		if (answer.kind === 'trust' && !screen.claimTrust()) return 'claimed';
		const model = this.options.model();
		this.mark = model?.loaded ? transcriptMark(model.state.turns) : null;
		const run = screen.answerer.answer({
			paneId: this.options.paneId(),
			expectation,
			answer,
			statusMessage: screen.statusMessage,
			// A choice has no transcript to say what Claude received: the screen moving on is its answer.
			...(expectation.kind === 'choice'
				? {}
				: { receipt: (signal: AbortSignal) => this.receipt(expectation, screen, signal) }),
		});
		this.run = run;
		return this.finish(run, answer, expectation, screen);
	}

	private async finish(
		run: AnswerRun,
		answer: ScreenAnswer,
		expectation: ScreenExpectation,
		screen: ScreenAnswering,
	): Promise<AnswerOutcome> {
		const outcome = await run.done;
		if (answer.kind === 'trust' && sentNothing(outcome)) screen.releaseTrust();
		this.run = null;
		const view = outcomeView(outcome, expectation.kind);
		this.outcome = view.retry ? null : outcome;
		// The next dialog may follow without the block ending: read what is up then.
		if (view.tone === 'done') this.later(() => this.options.next(), screen.nextReadMs ?? NEXT_READ_MS);
		return outcome;
	}

	/** Runs `run` after `ms`, unless it was let go of meanwhile. One wait at a time. */
	private later(run: () => void, ms: number): void {
		if (this.stopped) return;
		clearTimer(this.timer);
		this.timer = setTimer(() => {
			this.timer = null;
			run();
		}, ms);
	}

	private end(phase: 'ready' | 'none', reason = ''): void {
		this.phase = phase;
		this.reason = reason;
		this.options.changed();
	}

	/**
	 * Reads the screen and finds the request on it (ADR-0009 §1): which dialog
	 * is up, the requests it may be (the dangling call's first), and the first
	 * one `ScreenAnswerer.inspect` finds, completed with what that read showed.
	 * That read is what there is to show, and what an answer must find again. A
	 * screen with no dialog yet is read again a few times: Claude reports the
	 * block a moment before it draws the dialog.
	 */
	private async read(attempt: number): Promise<void> {
		const { screen } = this.options;
		const paneId = this.options.paneId();
		const wait = (next: number): void => this.later(() => void this.read(next), screen.retryMs ?? READ_RETRY_MS);
		const again = (reason: string): void => {
			if (attempt + 1 >= READ_ATTEMPTS) this.end('none', reason);
			else wait(attempt + 1);
		};
		let raw: string;
		try {
			raw = await screen.screen.read(paneId);
		} catch (error) {
			if (this.stopped) return;
			this.end('none', `Could not read the terminal (${error instanceof Error ? error.message : String(error)}).`);
			return;
		}
		if (this.stopped) return;
		const dialog = screen.parse(raw);
		if (dialog.kind !== 'trust') this.settle.saw(false);
		const requests = screenRequests(dialog, raw, {
			dangling: danglingToolUse(this.options.model()?.state.turns ?? []),
			callKind: this.options.callKind,
			cwd: screen.cwd(),
			statusMessage: screen.statusMessage(),
		});
		if (!requests.ok) {
			if (dialog.kind === 'unknown') again(requests.reason);
			else this.end('none', requests.reason);
			return;
		}
		let detail = '';
		for (const expectation of requests.expectations) {
			const inspection = await screen.answerer.inspect(paneId, expectation, screen.statusMessage);
			if (this.stopped) return;
			if (expectation.kind === 'trust' && !this.settle.saw(inspection.ok) && inspection.ok) {
				// It is the prompt, and it has not stayed up yet: no failed read.
				wait(attempt);
				return;
			}
			if (inspection.ok) {
				this.expectation = withShown(expectation, inspection.dialog);
				this.dialog = inspection.dialog;
				this.end('ready');
				return;
			}
			detail = inspection.detail;
		}
		again(`The terminal changed while Gjetr read it (${detail}).`);
	}

	/**
	 * What Claude received (ADR-0009 §4): for the trust prompt, which writes no
	 * transcript, what the runtime reports of the pane; otherwise the session
	 * model's result for this request, once it holds one.
	 */
	private receipt(expectation: ScreenExpectation, screen: ScreenAnswering, signal: AbortSignal): Promise<AnswerReceipt> {
		if (expectation.kind === 'trust') return trustReceipt(screen.pane, signal);
		return new Promise((resolve) => {
			const model = this.options.model();
			const mark = this.mark;
			if (!model || !mark) return;
			let off: (() => void) | null = null;
			const done = (): void => {
				off?.();
				off = null;
			};
			const check = (): void => {
				const found = findReceipt(model.state.turns, expectation, mark, this.options.callKind);
				if (!found) return;
				done();
				this.found = found;
				resolve(found.receipt);
			};
			off = model.on(check);
			signal.addEventListener('abort', done);
			check();
		});
	}
}
