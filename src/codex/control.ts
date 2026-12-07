/**
 * Codex control (spec 0.12.0, §10.2–§10.4, as ADR-0023 has it): an
 * {@link AgentIntent} to JSON-RPC over the open link. The native view is
 * one client of the thread among others, the TUI one more: nothing here
 * asks who else is sending. Codex orders the turns, and the first answer to
 * a request wins.
 *
 * - **prompt**: `turn/start` with `clientUserMessageId`
 *   `gjetr:<clientId>:<intentId>` (§21.4). A `turn/start` while a turn runs
 *   is folded into it and answers with that turn (§21.5): the receipt says
 *   `merged`, and nothing is sent again. A queue row (`held`) is checked for
 *   a running turn right before the bytes, and held back with
 *   `turn-running` instead.
 * - **steer**: `turn/steer`, behind a capability. A turn that has ended is
 *   `stale-turn`; nothing is sent as a new prompt here.
 * - **interrupt**: `turn/interrupt`.
 * - **answer**: command approvals only, with the id exactly as delivered:
 *   `accept`, `decline` (announced, or the server is a tested version) or
 *   `acceptForSession` (announced). Anything else is `unsupported`, and for
 *   any other request nothing at all is sent back (B20).
 *
 * The rules that hold every byte:
 *
 * - an answer to another generation's request is `stale-generation` before
 *   anything is sent (§10.3): a restarted server reuses id 0;
 * - an answer goes only to a request delivered on the epoch open now, with
 *   no tombstone (§21.3);
 * - an intent is sent once (B15). A lost receipt is `unconfirmed` until the
 *   thread's evidence settles it: a user message carrying the intent's id
 *   accepts a prompt or steer, the request resolved or its item ended
 *   settles an answer (§21.2). What is unconfirmed is this client's own,
 *   kept in its ledger and shared with nobody (ADR-0023).
 *
 * It knows the link and the conversation's requests only through the small
 * ports below; no hc, no Obsidian.
 */

import {
	gjetrMessageId,
	parseGjetrMessageId,
	type AgentIntent,
	type IntentLedger,
	type IntentReceipt,
	type LedgerEntry,
	type RejectCode,
} from '../agentSession/intent';
import type { RequestKey, WireId } from '../agentSession/ref';
import { clearTimer, setTimer, type HostTimer } from '../hostTimers';
import type { WaitingAnswer } from '../native/pendingRequest';
import { TESTED_CODEX_VERSIONS } from './managed';
import { RpcCallError } from './rpc';
import type { ThreadEvidence } from './threadConversation';
import { WireError, type CodexServerRequest, type CommandApprovalRequest, type CommandDecision, type WireSkillInput, type WireThreadStatus, type WireTurn } from './wire';

/** The tested Codex versions, whose command approvals were measured to take `decline` unannounced (§21.5). One list, kept in `managed.ts`. */
export { TESTED_CODEX_VERSIONS };

/** The App Server's "Invalid request": no active turn to steer or interrupt (finding S2). */
const INVALID_REQUEST = -32600;

/** How long a sent answer waits for evidence before it is unconfirmed (§10.3). */
const DEFAULT_ANSWER_CONFIRM_MS = 5_000;

/** What control needs of the open link: `CodexLink` is one. */
export interface ControlLink {
	readonly epoch: number;
	readonly isLive: boolean;
	startTurn(text: string, clientUserMessageId: string, skills?: readonly WireSkillInput[]): Promise<WireTurn>;
	steerTurn(expectedTurnId: string, text: string, clientUserMessageId: string, skills?: readonly WireSkillInput[]): Promise<string>;
	interruptTurn(turnId: string): Promise<void>;
	answerCommandApproval(id: WireId, decision: CommandDecision): boolean;
}

/** A request as the conversation holds it. */
export interface ControlRequest {
	request: CodexServerRequest;
	/** The epoch it is delivered on; null while carried. */
	epoch: number | null;
}

/** What control needs of the thread conversation: `ThreadConversation` is one. */
export interface ControlThread {
	/** The binding's current server generation. */
	readonly generation: number;
	/** The open link, once its snapshot is in. */
	link(): ControlLink | null;
	/** The request if delivered on the open epoch and not resolved. */
	delivered(key: RequestKey): ControlRequest | null;
	/** The request if held at all, delivered or carried. */
	request(key: RequestKey): ControlRequest | null;
	tombstoned(key: RequestKey): boolean;
	/** Whether the item ended or the turn has an outcome, as the conversation knows it (§9.3). */
	ended(scope: { turnId: string | null; itemId: string | null }): boolean;
	/** The turn running now, as far as the conversation knows. */
	runningTurnId(): string | null;
	/** The thread's status as last heard; `active` comes before `turn/started` (§21.5). */
	threadStatus(): WireThreadStatus | null;
	codexVersion(): string | null;
	onEvidence(listener: (evidence: ThreadEvidence) => void): () => void;
}

export interface CodexControlOptions {
	/** This Gjetr client (one vault on one device). */
	clientId: string;
	bindingId: string;
	thread: ControlThread;
	ledger: IntentLedger;
	/** What is measured on this server: steer and interrupt are behind these (§10.2). */
	capabilities: { steer: boolean; interrupt: boolean };
	/** How long a sent answer waits for evidence before it is unconfirmed. */
	answerConfirmMs?: number;
}

export interface SendOptions {
	/**
	 * A row of the plugin's queue (B16): checked for a running turn right
	 * before its bytes (§21.5), and held back with `turn-running` if one
	 * runs, so a row never joins a turn it was not typed for.
	 */
	held?: boolean;
}

const REJECT_TEXT: Record<RejectCode, string> = {
	'send-pending': 'An earlier message is not confirmed.',
	'stale-generation': 'Codex was restarted since this was asked.',
	'stale-epoch': 'The connection to Codex changed. Check the conversation and answer again.',
	'stale-turn': 'That turn has ended.',
	'turn-running': 'A turn is running.',
	'request-gone': 'Codex is no longer asking this.',
	unsupported: 'This view cannot send that to Codex. Answer in the terminal.',
	'not-connected': 'Not connected to Codex.',
	'agent-refused': 'Codex refused it.',
};

/** What a prompt not confirmed as sent says (§10.3). */
export const UNCONFIRMED_PROMPT = 'Not confirmed as sent. Check the conversation before sending again.';
const UNCONFIRMED_ANSWER = 'Sent. Waiting for Codex to confirm.';

/** What a refusal says to the user, by its code. */
export function rejectText(code: RejectCode): string {
	return REJECT_TEXT[code];
}

function rejected(code: RejectCode, message = REJECT_TEXT[code]): IntentReceipt {
	return { status: 'rejected', code, message };
}

/**
 * The decision a card's answer is sent as, for a command approval (§10.2,
 * §21.5); null when it cannot be sent: a network approval, or a decision
 * the server neither offers nor is known to take.
 */
export function commandDecision(answer: WaitingAnswer, request: CommandApprovalRequest, serverVersion: string | null): CommandDecision | null {
	if (request.network) return null;
	const offered = request.availableDecisions;
	switch (answer.type) {
		case 'allow':
			return 'accept';
		case 'deny':
			return offered?.includes('decline') || (serverVersion !== null && TESTED_CODEX_VERSIONS.includes(serverVersion))
				? 'decline'
				: null;
		case 'allow-session':
			return offered?.includes('acceptForSession') ? 'acceptForSession' : null;
		default:
			return null;
	}
}

/** The answers a card may offer for a request: none for anything but a command approval (B20). */
export function offeredAnswers(request: CodexServerRequest, serverVersion: string | null): ('allow' | 'deny' | 'allow-session')[] {
	if (request.type !== 'commandApproval') return [];
	return (['allow', 'deny', 'allow-session'] as const).filter(
		(type) => commandDecision({ type }, request, serverVersion) !== null,
	);
}

export class CodexControl {
	private readonly offEvidence: () => void;
	private readonly offLedger: () => void;
	/** Answers waiting for evidence, by intent id. */
	private readonly waiting = new Map<string, { resolve(receipt: IntentReceipt): void; timer: HostTimer | null }>();
	private disposed = false;

	constructor(private readonly options: CodexControlOptions) {
		this.offEvidence = options.thread.onEvidence((evidence) => this.onEvidence(evidence));
		this.offLedger = options.ledger.on((entry) => this.onLedger(entry));
	}

	/** Sends one intent, once. Resolves with what is known of it; never rejects. */
	async send(intent: AgentIntent, sendOptions: SendOptions = {}): Promise<IntentReceipt> {
		if (this.disposed) return rejected('not-connected');
		switch (intent.type) {
			case 'prompt':
			case 'steer':
				return this.message(intent, sendOptions);
			case 'interrupt':
				return this.interrupt(intent);
			case 'answer':
				return this.answer(intent);
		}
	}

	/** Where this client's answers to `key` stand: one sent and not settled makes a replayed card say so (§21.2). */
	answerState(key: RequestKey): 'none' | 'sent' | 'unconfirmed' {
		const open = this.options.ledger.openAnswers(key);
		if (open.some((entry) => entry.state === 'sent')) return 'sent';
		return open.length ? 'unconfirmed' : 'none';
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.offEvidence();
		this.offLedger();
		for (const [, wait] of this.waiting) clearTimer(wait.timer);
		this.waiting.clear();
	}

	// ---------------------------------------------------------------- prompt and steer ---

	private async message(intent: Extract<AgentIntent, { type: 'prompt' | 'steer' }>, sendOptions: SendOptions): Promise<IntentReceipt> {
		const { thread, ledger, clientId } = this.options;
		if (intent.type === 'steer' && !this.options.capabilities.steer) return rejected('unsupported');
		const link = thread.link();
		if (!link) return rejected('not-connected');
		const before = thread.runningTurnId();
		// A queue row's last status check (§21.5): a turn the TUI started meanwhile holds the row back. The thread goes
		// `active` before `turn/started` names the turn (0.174.0 recording): either one saying a turn runs holds the row.
		if (sendOptions.held && intent.type === 'prompt' && (before !== null || thread.threadStatus()?.type === 'active')) {
			return rejected('turn-running');
		}
		ledger.record(intent, thread.generation, link.epoch);
		const messageId = gjetrMessageId(clientId, intent.intentId);
		let receipt: IntentReceipt;
		try {
			if (intent.type === 'prompt') {
				const turn = await link.startTurn(intent.text, messageId, intent.skills ?? []);
				receipt = { status: 'accepted', turnId: turn.id, ...(before !== null && turn.id === before ? { merged: true } : {}) };
			} else {
				receipt = { status: 'accepted', turnId: await link.steerTurn(intent.turnId, intent.text, messageId, intent.skills ?? []) };
			}
		} catch (error) {
			receipt = this.failure(error, intent.type);
		}
		return this.conclude(intent.intentId, receipt);
	}

	// ---------------------------------------------------------------- interrupt ---

	private async interrupt(intent: Extract<AgentIntent, { type: 'interrupt' }>): Promise<IntentReceipt> {
		const { thread, ledger } = this.options;
		if (!this.options.capabilities.interrupt) return rejected('unsupported');
		const link = thread.link();
		if (!link) return rejected('not-connected');
		ledger.record(intent, thread.generation, link.epoch);
		let receipt: IntentReceipt;
		try {
			await link.interruptTurn(intent.turnId);
			receipt = { status: 'accepted', turnId: intent.turnId };
		} catch (error) {
			receipt = this.failure(error, 'interrupt');
		}
		ledger.receipt(intent.intentId, receipt);
		return receipt;
	}

	// ---------------------------------------------------------------- answer ---

	private answer(intent: Extract<AgentIntent, { type: 'answer' }>): Promise<IntentReceipt> {
		const { thread, ledger, bindingId } = this.options;
		const key = intent.request;
		if (key.bindingId !== bindingId || key.generation !== thread.generation) return Promise.resolve(rejected('stale-generation'));
		if (thread.tombstoned(key) || !thread.request(key)) return Promise.resolve(rejected('request-gone'));
		const held = thread.delivered(key);
		const link = thread.link();
		if (!held || !link || link.epoch !== held.epoch) return Promise.resolve(rejected('stale-epoch'));
		if (held.request.type !== 'commandApproval') return Promise.resolve(rejected('unsupported'));
		const decision = commandDecision(intent.answer, held.request, thread.codexVersion());
		if (!decision) return Promise.resolve(rejected('unsupported'));
		ledger.record(intent, key.generation, link.epoch);
		if (!link.answerCommandApproval(key.requestId, decision)) {
			const gone = rejected('request-gone');
			ledger.receipt(intent.intentId, gone);
			return Promise.resolve(gone);
		}
		// A JSON-RPC answer has no receipt of its own: only evidence settles it. Another client's answer may have
		// come first; `serverRequest/resolved` closes the card either way.
		return new Promise<IntentReceipt>((resolve) => {
			const entry = ledger.get(intent.intentId);
			if (entry && entry.state !== 'sent') {
				resolve(entry.receipt ?? { status: 'unconfirmed', message: UNCONFIRMED_ANSWER });
				return;
			}
			const timer = setTimer(() => {
				const wait = this.waiting.get(intent.intentId);
				if (wait) wait.timer = null;
				ledger.receipt(intent.intentId, { status: 'unconfirmed', message: UNCONFIRMED_ANSWER });
			}, this.options.answerConfirmMs ?? DEFAULT_ANSWER_CONFIRM_MS);
			this.waiting.set(intent.intentId, { resolve, timer });
		});
	}

	// ---------------------------------------------------------------- receipts and evidence ---

	/** What a failed call says: refused by Codex, or not known. */
	private failure(error: unknown, type: AgentIntent['type']): IntentReceipt {
		if (error instanceof RpcCallError) {
			if (error.code === INVALID_REQUEST && (type === 'steer' || type === 'interrupt')) return rejected('stale-turn', error.message);
			return rejected('agent-refused', error.message);
		}
		if (error instanceof WireError) return { status: 'accepted' };
		// A closed link, a timeout or anything else: the outcome is not known.
		return { status: 'unconfirmed', message: UNCONFIRMED_PROMPT };
	}

	/** Records a prompt's or steer's receipt; evidence that came first wins over a call that said nothing. */
	private conclude(intentId: string, receipt: IntentReceipt): IntentReceipt {
		const { ledger } = this.options;
		const entry = ledger.get(intentId);
		// Evidence may have come first: a user message with our id is acceptance whatever the call says.
		if (entry && entry.state === 'accepted' && receipt.status === 'unconfirmed') receipt = entry.receipt ?? receipt;
		ledger.receipt(intentId, receipt);
		return receipt;
	}

	private onLedger(entry: LedgerEntry): void {
		const wait = this.waiting.get(entry.intent.intentId);
		if (!wait || entry.state === 'sent' || !entry.receipt) return;
		clearTimer(wait.timer);
		this.waiting.delete(entry.intent.intentId);
		wait.resolve(entry.receipt);
	}

	/** §9.3 points 2 and 3: an answer of this client's whose turn has an outcome, or whose item ended, is settled. */
	private settleByOutcome(): void {
		const { thread, ledger } = this.options;
		for (const entry of ledger.all()) {
			if (entry.intent.type !== 'answer' || entry.generation !== thread.generation) continue;
			if (entry.state !== 'sent' && entry.state !== 'unconfirmed') continue;
			const request = thread.request(entry.intent.request)?.request;
			if (request && thread.ended({ turnId: request.turnId, itemId: request.itemId })) ledger.resolved(entry.intent.request);
		}
	}

	private onEvidence(evidence: ThreadEvidence): void {
		const { ledger } = this.options;
		switch (evidence.type) {
			case 'userMessage': {
				const ours = parseGjetrMessageId(evidence.clientId);
				if (ours) ledger.delivered(ours.intentId, evidence.turnId);
				return;
			}
			case 'requestGone':
				// Resolved by whoever answered, or ended with its item or turn: every answer of ours to it is settled.
				if (evidence.reason !== 'generation') ledger.resolved(evidence.key);
				return;
			case 'snapshot':
			case 'ended':
				this.settleByOutcome();
				return;
			case 'linkEnded':
				ledger.broken(evidence.epoch, (entry) => (entry.intent.type === 'answer' ? UNCONFIRMED_ANSWER : UNCONFIRMED_PROMPT));
				return;
			default:
				return;
		}
	}
}
