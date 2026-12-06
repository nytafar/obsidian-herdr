/**
 * Intents and what Gjetr knows of them (spec 0.12.0, §6.2, §10.3, §21.2,
 * §21.4): one thing the user wants the agent to do, with its own id, and the
 * receipt that says how far it got.
 *
 * The ground rule (B15): an intent is sent once. A receipt is `unconfirmed`
 * until there is positive evidence, and absence is not evidence. The user
 * decides whether anything is sent again.
 *
 * {@link IntentLedger} keeps each intent with the generation and epoch it was
 * sent in. It never sends anything itself; whoever sends tells it what
 * happened, and what the evidence says later.
 *
 * Every message Gjetr sends carries `gjetr:<clientId>:<intentId>` as the
 * agent's client message id ({@link gjetrMessageId}, §21.4), so every Gjetr
 * client tells a Gjetr message from one typed elsewhere without shared state.
 *
 * Pure data and functions. Import rule 2 (§6.0): nothing from `src/codex/`,
 * `src/hc/`, `src/claude/` or `src/voice/`.
 */

import type { WaitingAnswer } from '../native/pendingRequest';
import { sameRequestKey, type RequestKey } from './ref';

/** One thing the user wants the agent to do. */
export type AgentIntent =
	| { type: 'prompt'; intentId: string; text: string }
	| { type: 'steer'; intentId: string; turnId: string; text: string }
	| { type: 'interrupt'; intentId: string; turnId: string }
	| { type: 'answer'; intentId: string; request: RequestKey; answer: WaitingAnswer };

/** Why an intent was turned down, here or by the agent. */
export type RejectCode =
	| 'not-owner'
	| 'owner-unknown'
	| 'send-pending'
	| 'stale-generation'
	| 'stale-epoch'
	| 'stale-turn'
	/** A held queue row found a turn running right before it went (§21.5): it waits for the next one. */
	| 'turn-running'
	| 'request-gone'
	| 'unsupported'
	| 'not-connected'
	| 'agent-refused';

export type IntentReceipt =
	/**
	 * The agent took it: the call gave a result. `merged` when a prompt was
	 * folded into a turn that was already running (§21.5): the message is in,
	 * and nothing is sent again.
	 */
	| { status: 'accepted'; turnId?: string; merged?: boolean }
	/** Answers only: the request is resolved. Says nothing of whose answer resolved it. */
	| { status: 'settled' }
	| { status: 'rejected'; code: RejectCode; message: string }
	/** The outcome is not known, and stays so until there is positive evidence. */
	| { status: 'unconfirmed'; message: string };

export type IntentState = 'sent' | 'accepted' | 'settled' | 'rejected' | 'unconfirmed';

/** One intent as the ledger holds it. */
export interface LedgerEntry {
	intent: AgentIntent;
	/** The server generation it was sent to. */
	generation: number;
	/** The connection it was sent on. */
	epoch: number;
	state: IntentState;
	/** The last receipt; null while `sent`. */
	receipt: IntentReceipt | null;
	/** The turn it landed in, once known. */
	turnId: string | null;
}

/** The prefix of every client message id Gjetr writes. */
export const GJETR_MESSAGE_PREFIX = 'gjetr:';

/**
 * The client message id of an intent: `gjetr:<clientId>:<intentId>` (§21.4).
 * The client id is percent-encoded, so the first `:` after it is always the
 * separator and the intent id may hold anything.
 */
export function gjetrMessageId(clientId: string, intentId: string): string {
	return `${GJETR_MESSAGE_PREFIX}${encodeURIComponent(clientId)}:${intentId}`;
}

/** The client and intent behind a {@link gjetrMessageId}; null for any other id. */
export function parseGjetrMessageId(id: string | null | undefined): { clientId: string; intentId: string } | null {
	if (!id?.startsWith(GJETR_MESSAGE_PREFIX)) return null;
	const body = id.slice(GJETR_MESSAGE_PREFIX.length);
	const colon = body.indexOf(':');
	if (colon <= 0) return null;
	let clientId: string;
	try {
		clientId = decodeURIComponent(body.slice(0, colon));
	} catch {
		return null;
	}
	const intentId = body.slice(colon + 1);
	return intentId ? { clientId, intentId } : null;
}

/**
 * Where a user message came from, by its client message id (§21.4):
 * `gjetr` for one a Gjetr client sent, `elsewhere` for one with an id of its
 * own (the TUI writes a UUID), `unknown` for none (`null`), which never moves
 * the owner.
 */
export function messageOrigin(clientId: string | null | undefined): 'gjetr' | 'elsewhere' | 'unknown' {
	if (clientId === null || clientId === undefined) return 'unknown';
	return clientId.startsWith(GJETR_MESSAGE_PREFIX) ? 'gjetr' : 'elsewhere';
}

/** States an intent never leaves. */
const FINAL: readonly IntentState[] = ['accepted', 'settled', 'rejected'];

/**
 * What Gjetr knows of each intent it sent (§6.2). It records, and it is
 * told; it never sends.
 *
 * - {@link record} enters an intent as `sent`, with its generation and epoch.
 * - {@link receipt} applies what the call said: `accepted`, `settled`,
 *   `rejected` or `unconfirmed`. Only a `sent` intent takes a call's receipt;
 *   an `unconfirmed` one is resolved by evidence alone.
 * - {@link broken} makes every `sent` intent of an epoch `unconfirmed` (§9.5).
 * - {@link delivered} and {@link resolved} are the evidence of §21.2: a user
 *   message carrying the intent's id accepts a prompt or a steer, and a
 *   resolved request (or its item's outcome) settles every answer to it.
 */
export class IntentLedger {
	private readonly entries = new Map<string, LedgerEntry>();
	private readonly listeners = new Set<(entry: LedgerEntry) => void>();

	/** Enters an intent as `sent`. An id already held is not entered again. */
	record(intent: AgentIntent, generation: number, epoch: number): LedgerEntry {
		const held = this.entries.get(intent.intentId);
		if (held) return held;
		const entry: LedgerEntry = { intent, generation, epoch, state: 'sent', receipt: null, turnId: null };
		this.entries.set(intent.intentId, entry);
		this.emit(entry);
		return entry;
	}

	get(intentId: string): LedgerEntry | undefined {
		return this.entries.get(intentId);
	}

	/** Every entry, oldest first. */
	all(): LedgerEntry[] {
		return [...this.entries.values()];
	}

	/**
	 * Applies a call's receipt to a `sent` intent. An `unconfirmed` or final
	 * intent is left alone: after a lost receipt only evidence decides.
	 * Returns whether anything changed.
	 */
	receipt(intentId: string, receipt: IntentReceipt): boolean {
		const entry = this.entries.get(intentId);
		if (!entry || entry.state !== 'sent') return false;
		this.set(entry, receipt);
		return true;
	}

	/**
	 * The connection of `epoch` broke: every intent still `sent` on it is
	 * `unconfirmed`. Returns the ones that changed.
	 */
	broken(epoch: number, message: string | ((entry: LedgerEntry) => string)): LedgerEntry[] {
		const changed: LedgerEntry[] = [];
		for (const entry of this.entries.values()) {
			if (entry.state !== 'sent' || entry.epoch !== epoch) continue;
			this.set(entry, { status: 'unconfirmed', message: typeof message === 'string' ? message : message(entry) });
			changed.push(entry);
		}
		return changed;
	}

	/**
	 * Evidence for a prompt or a steer (§10.3, §21.2): a user message whose
	 * client id names the intent, in `turnId`, or Codex's word that the
	 * thread of a first message has its turn (§21.1), with no turn id.
	 * Accepts it whether it was `sent` or `unconfirmed`. Returns the entry
	 * when it changed.
	 */
	delivered(intentId: string, turnId?: string): LedgerEntry | null {
		const entry = this.entries.get(intentId);
		if (!entry || FINAL.includes(entry.state)) return null;
		if (entry.intent.type !== 'prompt' && entry.intent.type !== 'steer') return null;
		if (turnId !== undefined) entry.turnId = turnId;
		this.set(entry, { status: 'accepted', ...(turnId !== undefined ? { turnId } : {}) });
		return entry;
	}

	/**
	 * Evidence for answers (§21.2): the request `key` is resolved, or its item
	 * has its outcome. Settles every answer to it that is not final. Returns
	 * the entries that changed.
	 */
	resolved(key: RequestKey): LedgerEntry[] {
		const changed: LedgerEntry[] = [];
		for (const entry of this.entries.values()) {
			if (entry.intent.type !== 'answer' || FINAL.includes(entry.state)) continue;
			if (!sameRequestKey(entry.intent.request, key)) continue;
			this.set(entry, { status: 'settled' });
			changed.push(entry);
		}
		return changed;
	}

	/** The answers to `key` not final yet: what a card says while one is out. */
	openAnswers(key: RequestKey): LedgerEntry[] {
		return this.all().filter(
			(entry) =>
				entry.intent.type === 'answer' && !FINAL.includes(entry.state) && sameRequestKey(entry.intent.request, key),
		);
	}

	/**
	 * Forgets every intent of `generation`: the server it was sent to is gone,
	 * and nothing on the next one can be evidence for it. Returns what was
	 * still unconfirmed, for the user to be told.
	 */
	endGeneration(generation: number): LedgerEntry[] {
		const open: LedgerEntry[] = [];
		for (const [id, entry] of this.entries) {
			if (entry.generation !== generation) continue;
			if (!FINAL.includes(entry.state)) open.push(entry);
			this.entries.delete(id);
		}
		return open;
	}

	/** Hears every change to an entry. */
	on(listener: (entry: LedgerEntry) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private set(entry: LedgerEntry, receipt: IntentReceipt): void {
		entry.receipt = receipt;
		entry.state = receipt.status;
		if (receipt.status === 'accepted' && receipt.turnId) entry.turnId = receipt.turnId;
		this.emit(entry);
	}

	private emit(entry: LedgerEntry): void {
		for (const listener of [...this.listeners]) listener(entry);
	}
}
