/**
 * The input lease (spec 0.12.0, §6.2, §10.1 E1–E10, sharpened by §21.2 and
 * §21.4): who may write to a managed agent, which Gjetr client holds the
 * native right, and whether a send from the native view is still open.
 *
 * Only the pure transitions are here. Each takes the lease as read from the
 * core and gives the lease to write back, or a {@link RejectCode}; a
 * transition that has nothing to change gives back the very lease it was
 * given, so the caller writes nothing. Storage (one versioned document in the
 * agent's core, E1) is `./leaseProtocol.ts` over a port, and the core itself is
 * the caller's.
 *
 * - {@link permit}: E2, the send permit, with the same-key re-answer
 *   exception and the user's "Send anyway" override of §21.2.
 * - {@link settle}: E3, a compare-and-set on the intent id: a late receipt
 *   never clears its successor's `pending`.
 * - {@link withdraw}: a permit that was not used, or whose send was refused,
 *   gives back the `pending` it replaced, so a re-answer or "Send anyway"
 *   that came to nothing never lifts the block of the send before it.
 * - {@link markUnconfirmed}: E4.
 * - {@link stopCheck}: E5, which needs no empty `pending` and writes nothing.
 * - {@link takeOver}: E6, `pending` carried unchanged; also creates or
 *   repairs a missing entry (E8).
 * - {@link yieldToTerminal}: E10 with the conditions of §21.4.
 * - {@link advanceGeneration}: a new server; the old `pending` goes only when
 *   the old server is confirmed ended (§21.2).
 *
 * Import rule 2 (§6.0): nothing from `src/codex/`, `src/hc/`, `src/claude/`
 * or `src/voice/`.
 */

import { messageOrigin, type RejectCode } from './intent';

export type InputOwner = 'native' | 'terminal';

export interface InputLease {
	owner: InputOwner;
	/** The client whose native view may write. Null when the terminal owns input. */
	holder: string | null;
	/** Bumped at every change of owner or holder. */
	term: number;
	/** The server generation the lease is for; a permit needs it to be the link's (§21.2). */
	generation: number;
	/** A send from the native view that is not settled. */
	pending: PendingSend | null;
}

export interface PendingSend {
	intentId: string;
	type: 'prompt' | 'steer' | 'answer';
	/** The client that sent it. */
	by: string;
	/**
	 * The Obsidian process that sent it, random per process (§21.2). A
	 * `pending` with this client's `by` but another session is the client's
	 * own from before a restart, and its outcome is unknown (E4).
	 */
	session: string;
	generation: number;
	/** When the permit was written, ms since the epoch. */
	at: number;
	state: 'sent' | 'unconfirmed';
	/**
	 * For an answer: the request it answers, as `requestKeyId` writes it.
	 * What the same-key exception of §21.2 compares.
	 */
	request?: string;
	/**
	 * For an answer: the turn and item the request is about, so that their
	 * outcome in a later snapshot settles it, also in a client that never held
	 * the request (§9.3 points 2 and 3, after Obsidian or the tab was closed).
	 */
	turn?: string;
	item?: string;
}

/** Who asks: one client, in one Obsidian process. */
export interface LeaseClient {
	clientId: string;
	session: string;
}

/** What a permit is asked for. */
export interface PermitAsk extends LeaseClient {
	intentId: string;
	type: PendingSend['type'];
	/** The generation of the link the intent goes out on. */
	generation: number;
	/** For an answer, the request's `requestKeyId`. */
	request?: string;
	/** For an answer, the turn and item the request is about. */
	turn?: string;
	item?: string;
	at: number;
	/**
	 * The user pressed "Send anyway" on the unconfirmed prompt with this
	 * intent id (§21.2): it is sent again, accepting that it may arrive twice.
	 */
	sendAnyway?: string;
}

/** Whether a lease transition was turned down. */
export function isRejected(result: InputLease | RejectCode): result is RejectCode {
	return typeof result === 'string';
}

/**
 * Whether a `pending` counts as unconfirmed for `client`: marked so, or
 * written by another Obsidian process of the same client, whose outcome this
 * one cannot know (§21.2).
 */
export function pendingUnconfirmed(pending: PendingSend, client: LeaseClient): boolean {
	return pending.state === 'unconfirmed' || (pending.by === client.clientId && pending.session !== client.session);
}

/**
 * E2: the send permit. Requires the native view as owner, this client as
 * holder, no `pending`, and the lease at the link's generation. Gives the
 * lease with `pending` set to this intent, as `sent`.
 *
 * Two exceptions to "no `pending`" (§21.2), each only for an unconfirmed
 * `pending`:
 *
 * - another answer to the same request: the server takes the first answer
 *   per id and drops the rest, so a second one cannot run anything twice;
 * - "Send anyway" on that very prompt, which the user chose knowing it may
 *   arrive twice.
 */
export function permit(lease: InputLease | null, ask: PermitAsk): InputLease | RejectCode {
	if (!lease) return 'owner-unknown';
	if (lease.generation !== ask.generation) return 'stale-generation';
	if (lease.owner !== 'native' || lease.holder !== ask.clientId) return 'not-owner';
	const held = lease.pending;
	if (held) {
		if (held.generation !== lease.generation) return 'send-pending';
		if (!pendingUnconfirmed(held, ask)) return 'send-pending';
		const sameKey =
			held.type === 'answer' &&
			ask.type === 'answer' &&
			held.request !== undefined &&
			held.request === ask.request;
		const anyway = held.type === 'prompt' && ask.type === 'prompt' && ask.sendAnyway === held.intentId;
		if (!sameKey && !anyway) return 'send-pending';
	}
	const pending: PendingSend = {
		intentId: ask.intentId,
		type: ask.type,
		by: ask.clientId,
		session: ask.session,
		generation: ask.generation,
		at: ask.at,
		state: 'sent',
		...(ask.request !== undefined ? { request: ask.request } : {}),
		...(ask.turn !== undefined ? { turn: ask.turn } : {}),
		...(ask.item !== undefined ? { item: ask.item } : {}),
	};
	return { ...lease, pending };
}

/** Whether the lease shows exactly this permit: the intent, by this client, in this process. */
export function holdsPermit(lease: InputLease | null, intentId: string, client: LeaseClient): boolean {
	const pending = lease?.pending;
	return !!pending && pending.intentId === intentId && pending.by === client.clientId && pending.session === client.session;
}

/**
 * E3: settles the intent, as a compare-and-set on its id. Any other
 * `pending`, or none, is left as it is: a late receipt never clears its
 * successor's (§21.2). The caller is the client that sent it, or one with
 * evidence of its outcome (§10.3).
 */
export function settle(lease: InputLease, intentId: string): InputLease {
	if (lease.pending?.intentId !== intentId) return lease;
	return { ...lease, pending: null };
}

/**
 * A permit given back: the intent was not sent, or Codex refused it. A
 * compare-and-set on its id, like {@link settle}, but what it replaced comes
 * back instead of nothing: an unconfirmed answer to the same request, or the
 * unconfirmed prompt "Send anyway" was pressed on, may still arrive, and its
 * block stands (§21.2).
 */
export function withdraw(lease: InputLease, intentId: string, restore: PendingSend | null): InputLease {
	if (lease.pending?.intentId !== intentId) return lease;
	return { ...lease, pending: restore };
}

/** E4: the intent's receipt is unconfirmed. Compare-and-set on its id, like {@link settle}. */
export function markUnconfirmed(lease: InputLease, intentId: string): InputLease {
	const pending = lease.pending;
	if (pending?.intentId !== intentId || pending.state === 'unconfirmed') return lease;
	return { ...lease, pending: { ...pending, state: 'unconfirmed' } };
}

/**
 * E5: whether this client may send Stop, read from the core as it is sent.
 * Needs the native view as owner and this client as holder at the link's
 * generation; not an empty `pending`, and nothing is written. Null when it
 * may.
 */
export function stopCheck(lease: InputLease | null, clientId: string, generation: number): RejectCode | null {
	if (!lease) return 'owner-unknown';
	if (lease.generation !== generation) return 'stale-generation';
	if (lease.owner !== 'native' || lease.holder !== clientId) return 'not-owner';
	return null;
}

/**
 * E6: "Take over here", the switch, and "Open in terminal": a new owner and
 * holder, `term + 1`, `pending` carried unchanged. An explicit action always
 * goes through. With no entry (E8), it creates one at `generation`.
 */
export function takeOver(
	lease: InputLease | null,
	to: { surface: InputOwner; clientId: string; generation: number },
): InputLease {
	const holder = to.surface === 'native' ? to.clientId : null;
	if (!lease) return { owner: to.surface, holder, term: 1, generation: to.generation, pending: null };
	if (lease.owner === to.surface && lease.holder === holder) return lease;
	return { ...lease, owner: to.surface, holder, term: lease.term + 1 };
}

/** What a client saw that may be input from outside (E10, §21.4). */
export interface OutsideInput {
	/** The user message's client id, as it came. */
	clientId: string | null;
	/** Received in the lease's generation, on the epoch open now. */
	current: boolean;
	/** The lease term the client had seen when the message came. */
	seenTerm: number;
}

/**
 * E10 as §21.4 sharpens it: while the native view owns input, a user message
 * from elsewhere moves the owner to the terminal. Only a message received in
 * the current generation and epoch, after the client saw the lease's current
 * term, whose client id is neither null (unknown origin, a note only) nor
 * Gjetr's own. Otherwise the lease is given back unchanged.
 */
export function yieldToTerminal(lease: InputLease, input: OutsideInput): InputLease {
	if (lease.owner !== 'native') return lease;
	if (!input.current || input.seenTerm !== lease.term) return lease;
	if (messageOrigin(input.clientId) !== 'elsewhere') return lease;
	return { ...lease, owner: 'terminal', holder: null, term: lease.term + 1 };
}

/**
 * A new server generation. The old `pending` is dropped only when the old
 * server is confirmed ended (§21.2); otherwise it stays, and keeps blocking
 * sends, since the old server may still act on it.
 */
export function advanceGeneration(lease: InputLease, generation: number, oldServerEnded: boolean): InputLease {
	if (generation <= lease.generation) return lease;
	const pending = lease.pending && oldServerEnded && lease.pending.generation < generation ? null : lease.pending;
	return { ...lease, generation, pending };
}

// ---------------------------------------------------------------------------
// The document

/** The lease document's name in the agent's core: one for every binding (§10.1). */
export const LEASE_DOC = 'gjetr-codex';
export const LEASE_DOC_VERSION = 1;

/** The document as read: every binding's lease, or `unreadable` for a format this build does not know. */
export type LeaseDoc = ReadableLeaseDoc | { unreadable: true };
export interface ReadableLeaseDoc {
	v: 1;
	leases: Record<string, unknown>;
}

function record(value: unknown): Record<string, unknown> | null {
	return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0;

/**
 * The document's value as the core holds it. A missing document (null, or
 * nothing) is an empty one; another `v` is unreadable, and nothing is
 * written over it (E8).
 */
export function readLeaseDoc(value: unknown): LeaseDoc {
	if (value === null || value === undefined) return { v: 1, leases: {} };
	const doc = record(value);
	if (!doc || doc.v !== LEASE_DOC_VERSION) return { unreadable: true };
	return { v: 1, leases: { ...(record(doc.leases) ?? {}) } };
}

function readPending(value: unknown): PendingSend | null | undefined {
	if (value === null) return null;
	const p = record(value);
	if (!p) return undefined;
	const type = p.type;
	const state = p.state;
	if (
		typeof p.intentId !== 'string' ||
		(type !== 'prompt' && type !== 'steer' && type !== 'answer') ||
		typeof p.by !== 'string' ||
		typeof p.session !== 'string' ||
		!isCount(p.generation) ||
		typeof p.at !== 'number' ||
		(state !== 'sent' && state !== 'unconfirmed') ||
		(p.request !== undefined && typeof p.request !== 'string') ||
		(p.turn !== undefined && typeof p.turn !== 'string') ||
		(p.item !== undefined && typeof p.item !== 'string')
	) {
		return undefined;
	}
	return {
		intentId: p.intentId,
		type,
		by: p.by,
		session: p.session,
		generation: p.generation,
		at: p.at,
		state,
		...(typeof p.request === 'string' ? { request: p.request } : {}),
		...(typeof p.turn === 'string' ? { turn: p.turn } : {}),
		...(typeof p.item === 'string' ? { item: p.item } : {}),
	};
}

/**
 * One binding's lease out of the document; null when the document is
 * unreadable, or the entry is missing or malformed: the owner is unknown
 * (E8), and "Take over here" writes a fresh one.
 */
export function leaseOf(doc: LeaseDoc, bindingId: string): InputLease | null {
	if ('unreadable' in doc) return null;
	const l = record(doc.leases[bindingId]);
	if (!l) return null;
	const owner = l.owner;
	if (owner !== 'native' && owner !== 'terminal') return null;
	const holder = l.holder;
	if (holder !== null && typeof holder !== 'string') return null;
	if (owner === 'terminal' && holder !== null) return null;
	if (!isCount(l.term) || !isCount(l.generation)) return null;
	const pending = readPending(l.pending ?? null);
	if (pending === undefined) return null;
	return { owner, holder, term: l.term, generation: l.generation, pending };
}

/** The document with one binding's lease put in, or taken out for null. */
export function withLease(doc: ReadableLeaseDoc, bindingId: string, lease: InputLease | null): ReadableLeaseDoc {
	const leases = { ...doc.leases };
	if (lease) leases[bindingId] = lease;
	else delete leases[bindingId];
	return { v: 1, leases };
}

/** Whether two leases say the same thing (what a re-read compares). */
export function sameLease(a: InputLease | null, b: InputLease | null): boolean {
	return JSON.stringify(a) === JSON.stringify(b);
}
