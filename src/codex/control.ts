/**
 * Codex control (spec 0.12.0, §10.2–§10.4, phase B-4, as §21.2–§21.5
 * sharpen it): an {@link AgentIntent} to JSON-RPC over the open link, behind
 * the input lease.
 *
 * - **prompt**: `turn/start` with `clientUserMessageId`
 *   `gjetr:<clientId>:<intentId>` (§21.4). A `turn/start` while a turn runs
 *   is folded into it and answers with that turn (§21.5): the receipt says
 *   `merged`, and nothing is sent again. A queue row (`held`) is checked for
 *   a running turn after its permit, right before the bytes, and held back
 *   with `turn-running` instead.
 * - **steer**: `turn/steer`, behind a capability. A turn that has ended is
 *   `stale-turn`; nothing is sent as a new prompt here.
 * - **interrupt**: `turn/interrupt` after the stop check (E5), which writes
 *   nothing and needs no empty `pending`.
 * - **answer**: command approvals only, with the id exactly as delivered:
 *   `accept`, `decline` (announced, or the server is a tested version) or
 *   `acceptForSession` (announced). Anything else is `unsupported`, and for
 *   any other request nothing at all is sent back (B20).
 *
 * The rules that hold every byte:
 *
 * - no byte without a permit (E2) for prompt, steer and answer, and none
 *   without the stop check for interrupt;
 * - an answer to another generation's request is `stale-generation` before
 *   anything is asked or sent (§10.3);
 * - an answer goes only to a request delivered on the epoch open now, with
 *   no tombstone, checked again right before the bytes go out, after the
 *   permit (§21.3); otherwise the permit is settled and nothing is sent;
 * - an intent is sent once (B15). A lost receipt is `unconfirmed` until the
 *   thread's evidence settles it: a user message carrying the intent's id
 *   accepts a prompt or steer, the request resolved or its item ended
 *   settles an answer (§21.2). The lease's `pending` follows the same
 *   evidence, by compare-and-set on the intent id.
 *
 * It knows the link, the conversation's requests and the lease only through
 * the small ports below; no hc, no Obsidian.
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
import type { PendingSend } from '../agentSession/inputLease';
import type { LeasePort } from '../agentSession/leaseProtocol';
import { parseRequestKeyId, requestKeyId, type RequestKey, type WireId } from '../agentSession/ref';
import { clearTimer, setTimer, type HostTimer } from '../hostTimers';
import type { WaitingAnswer } from '../native/pendingRequest';
import { TESTED_CODEX_VERSIONS } from './managed';
import { RpcCallError } from './rpc';
import type { ThreadEvidence } from './threadConversation';
import { WireError, type CodexServerRequest, type CommandApprovalRequest, type CommandDecision, type WireThreadStatus, type WireTurn } from './wire';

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
	startTurn(text: string, clientUserMessageId: string): Promise<WireTurn>;
	steerTurn(expectedTurnId: string, text: string, clientUserMessageId: string): Promise<string>;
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
	lease: LeasePort;
	ledger: IntentLedger;
	/** What is measured on this server: steer and interrupt are behind these (§10.2). */
	capabilities: { steer: boolean; interrupt: boolean };
	/** How long a sent answer waits for evidence before it is unconfirmed. */
	answerConfirmMs?: number;
}

export interface SendOptions {
	/** "Send anyway" on the unconfirmed prompt with this intent id (§21.2). */
	sendAnyway?: string;
	/**
	 * A row of the plugin's queue (B16, E7): checked for a running turn right
	 * before its bytes, after the permit (§21.5), and held back with
	 * `turn-running` if one runs, so a row never joins a turn it was not
	 * typed for.
	 */
	held?: boolean;
}

const REJECT_TEXT: Record<RejectCode, string> = {
	'not-owner': 'Another window or the terminal has input.',
	'owner-unknown': 'Cannot confirm who has input.',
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

	/** Where the answers to `key` stand: one sent and not settled makes a replayed card say so (§21.2). */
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
		const { thread, lease, ledger, clientId } = this.options;
		if (intent.type === 'steer' && !this.options.capabilities.steer) return rejected('unsupported');
		if (!thread.link()) return rejected('not-connected');
		const generation = thread.generation;
		const permit = await lease.permit({
			intentId: intent.intentId,
			type: intent.type,
			generation,
			...(sendOptions.sendAnyway !== undefined ? { sendAnyway: sendOptions.sendAnyway } : {}),
		});
		if (!permit.granted) return rejected(permit.code);
		// What the permit took the place of ("Send anyway"): it comes back if this one goes nowhere.
		const replaced = permit.replaced;
		// Right before the bytes: a link open now, on the generation the permit was for.
		const link = thread.link();
		const gone = !link ? 'not-connected' : thread.generation !== generation ? 'stale-generation' : null;
		if (!link || gone) {
			await lease.withdraw(intent.intentId, this.restoreOf(replaced));
			return rejected(gone ?? 'not-connected');
		}
		const before = thread.runningTurnId();
		// The queue's last status check (§21.5) comes here, after E2: a turn the TUI started meanwhile holds the row back.
		// The thread goes `active` before `turn/started` names the turn, and `idle` before `turn/completed` ends it
		// (0.174.0 recording): either one saying a turn runs holds the row.
		if (sendOptions.held && intent.type === 'prompt' && (before !== null || thread.threadStatus()?.type === 'active')) {
			await lease.withdraw(intent.intentId, this.restoreOf(replaced));
			return rejected('turn-running');
		}
		ledger.record(intent, generation, link.epoch);
		const messageId = gjetrMessageId(clientId, intent.intentId);
		let receipt: IntentReceipt;
		try {
			if (intent.type === 'prompt') {
				const turn = await link.startTurn(intent.text, messageId);
				receipt = { status: 'accepted', turnId: turn.id, ...(before !== null && turn.id === before ? { merged: true } : {}) };
			} else {
				receipt = { status: 'accepted', turnId: await link.steerTurn(intent.turnId, intent.text, messageId) };
			}
		} catch (error) {
			receipt = this.failure(error, intent.type);
		}
		return this.conclude(intent.intentId, receipt, replaced);
	}

	// ---------------------------------------------------------------- interrupt ---

	private async interrupt(intent: Extract<AgentIntent, { type: 'interrupt' }>): Promise<IntentReceipt> {
		const { thread, lease, ledger } = this.options;
		if (!this.options.capabilities.interrupt) return rejected('unsupported');
		if (!thread.link()) return rejected('not-connected');
		const generation = thread.generation;
		const refused = await lease.stop(generation);
		if (refused) return rejected(refused);
		const link = thread.link();
		if (!link) return rejected('not-connected');
		if (thread.generation !== generation) return rejected('stale-generation');
		ledger.record(intent, generation, link.epoch);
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

	private async answer(intent: Extract<AgentIntent, { type: 'answer' }>): Promise<IntentReceipt> {
		const { thread, lease, ledger, bindingId } = this.options;
		const key = intent.request;
		if (key.bindingId !== bindingId || key.generation !== thread.generation) return rejected('stale-generation');
		const goneOrCarried = (): RejectCode | null =>
			thread.tombstoned(key) || !thread.request(key) ? 'request-gone' : thread.delivered(key) ? null : 'stale-epoch';
		const before = goneOrCarried();
		if (before) return rejected(before);
		const held = thread.delivered(key) as ControlRequest;
		if (held.request.type !== 'commandApproval') return rejected('unsupported');
		const decision = commandDecision(intent.answer, held.request, thread.codexVersion());
		if (!decision) return rejected('unsupported');
		const epoch = held.epoch;
		const permit = await lease.permit({
			intentId: intent.intentId,
			type: 'answer',
			generation: key.generation,
			request: requestKeyId(key),
			// What settles it in a client that never holds the request: their outcome in a snapshot (§9.3).
			turn: held.request.turnId,
			item: held.request.itemId,
		});
		if (!permit.granted) return rejected(permit.code);
		// An earlier answer to the same request the permit took the place of may still arrive: its block comes back if this one goes nowhere (§21.2).
		const replaced = permit.replaced;
		// Right before the bytes (§21.3): still delivered, on the same open epoch, with no tombstone.
		const link = thread.link();
		const now = goneOrCarried() ?? (!link || link.epoch !== epoch || thread.delivered(key)?.epoch !== epoch ? 'stale-epoch' : null);
		if (now || !link) {
			await lease.withdraw(intent.intentId, now === 'request-gone' ? null : this.restoreOf(replaced));
			return rejected(now ?? 'not-connected');
		}
		ledger.record(intent, key.generation, link.epoch);
		if (!link.answerCommandApproval(key.requestId, decision)) {
			return this.conclude(intent.intentId, rejected('request-gone'), replaced);
		}
		// A JSON-RPC answer has no receipt of its own: only evidence settles it.
		return new Promise<IntentReceipt>((resolve) => {
			const entry = ledger.get(intent.intentId);
			if (entry && entry.state !== 'sent') {
				resolve(entry.receipt ?? { status: 'unconfirmed', message: UNCONFIRMED_ANSWER });
				return;
			}
			const timer = setTimer(() => {
				const wait = this.waiting.get(intent.intentId);
				if (wait) wait.timer = null;
				if (ledger.receipt(intent.intentId, { status: 'unconfirmed', message: UNCONFIRMED_ANSWER })) {
					void lease.unconfirm(intent.intentId);
				}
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

	/**
	 * What a withdrawn permit gives back: the `pending` it replaced, unless
	 * evidence for that one's outcome came meanwhile (its settle found the
	 * successor's `pending` and changed nothing), so a settled send never
	 * blocks again.
	 */
	private restoreOf(replaced: PendingSend | null): PendingSend | null {
		if (!replaced) return null;
		const state = this.options.ledger.get(replaced.intentId)?.state;
		return state === 'accepted' || state === 'settled' || state === 'rejected' ? null : replaced;
	}

	/**
	 * Records a prompt's or steer's receipt, and settles or marks the lease by
	 * it. A refusal gives the permit back to what it `replaced`: the send
	 * before it is as possible as it was (§21.2).
	 */
	private async conclude(intentId: string, receipt: IntentReceipt, replaced: PendingSend | null): Promise<IntentReceipt> {
		const { ledger, lease } = this.options;
		const entry = ledger.get(intentId);
		// Evidence may have come first: a user message with our id is acceptance whatever the call says.
		if (entry && entry.state === 'accepted' && receipt.status === 'unconfirmed') receipt = entry.receipt ?? receipt;
		ledger.receipt(intentId, receipt);
		if (receipt.status === 'unconfirmed') await lease.unconfirm(intentId);
		else if (receipt.status === 'rejected') await lease.withdraw(intentId, this.restoreOf(replaced));
		else await lease.settle(intentId);
		return receipt;
	}

	private onLedger(entry: LedgerEntry): void {
		const wait = this.waiting.get(entry.intent.intentId);
		if (!wait || entry.state === 'sent' || !entry.receipt) return;
		clearTimer(wait.timer);
		this.waiting.delete(entry.intent.intentId);
		wait.resolve(entry.receipt);
	}

	/**
	 * §9.3 points 2 and 3 for a pending answer the conversation does not hold
	 * as a request (sent before Obsidian or the tab was closed): its turn has
	 * an outcome, or its item ended, so it is settled. On a snapshot the core
	 * is read for it; on a live end, only when the local copy shows one.
	 */
	private settleByOutcome(read: boolean): void {
		const { thread, lease, ledger } = this.options;
		const gone = (pending: PendingSend): boolean =>
			pending.type === 'answer' &&
			pending.generation === thread.generation &&
			thread.ended({ turnId: pending.turn ?? null, itemId: pending.item ?? null });
		const local = lease.pending();
		const known = local !== null && gone(local);
		if (known && local.request !== undefined) {
			const key = parseRequestKeyId(local.request);
			if (key) ledger.resolved(key);
		}
		if (read || known) void lease.settleWhere(gone);
	}

	private onEvidence(evidence: ThreadEvidence): void {
		const { ledger, lease } = this.options;
		switch (evidence.type) {
			case 'userMessage': {
				const ours = parseGjetrMessageId(evidence.clientId);
				if (!ours) return;
				ledger.delivered(ours.intentId, evidence.turnId);
				// Known to the lease port first, so that no withdrawal waiting on the core brings it back (§21.2).
				lease.outcome({ intentId: ours.intentId });
				// Evidence settles a pending with this intent id, whoever set it (E3).
				const known = ledger.get(ours.intentId);
				if (known || lease.pending()?.intentId === ours.intentId) void lease.settle(ours.intentId);
				return;
			}
			case 'requestGone': {
				if (evidence.reason !== 'resolved' && evidence.reason !== 'item') return;
				lease.outcome({ request: requestKeyId(evidence.key) });
				for (const entry of ledger.resolved(evidence.key)) void lease.settle(entry.intent.intentId);
				const pending = lease.pending();
				if (pending?.type === 'answer' && pending.request === requestKeyId(evidence.key)) void lease.settle(pending.intentId);
				return;
			}
			case 'snapshot':
				// A fresh look at the thread: the answer the core holds may have its outcome in it, read afresh from the core.
				this.settleByOutcome(true);
				return;
			case 'ended':
				this.settleByOutcome(false);
				return;
			case 'linkEnded':
				for (const entry of ledger.broken(evidence.epoch, (entry) => (entry.intent.type === 'answer' ? UNCONFIRMED_ANSWER : UNCONFIRMED_PROMPT))) {
					if (entry.intent.type !== 'interrupt') void lease.unconfirm(entry.intent.intentId);
				}
				return;
			default:
				return;
		}
	}
}
