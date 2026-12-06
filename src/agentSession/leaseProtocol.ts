/**
 * The lease document's protocol over a versioned store (spec 0.12.0, §10.1
 * E1–E2, §21.2): read, apply one of `./inputLease.ts`'s transitions, write
 * back at the version read.
 *
 * The store is a port: `get` and a versioned `set`, as Herdr Core's
 * `doc.get` and `doc.set` are (a write lands only at the version read, and a
 * missing document has version 0). The caller adapts its core to it
 * (`src/hc/leaseStore.ts`); nothing here knows hc.
 *
 * - **E2, the permit.** One read, one write at its version. On a conflict
 *   the document is read again; when our binding's lease changed, exactly
 *   once: if the requirements do not hold then, the intent is turned down
 *   and nothing is sent. A conflict from another binding's write is read
 *   again and tried again, at most three writes in all (§10.1).
 * - **A lost reply** (the write's answer never came: `set` threw, a call
 *   past its deadline too) gives no permit. The document is read again, and
 *   the permit is ours only if the lease shows our intent id and our session
 *   (§21.2). When that read fails, or still shows the version the write was
 *   made at (a write past its deadline may land after it), the permit may
 *   stand in the core for an intent nothing was sent for: the port owes its
 *   withdrawal, pays it once the core answers, and withdraws it wherever it
 *   sees it later, since a late write can land after the debt was paid.
 * - **Owed writes.** A settle, an unconfirm or a withdrawal the core could
 *   not take (unreachable) is kept and written again on the next fresh copy
 *   and before the next permit, so a `pending` this client owes a write to
 *   never locks the agent once the core is back. The calls for one intent
 *   are numbered in the order they were made: an older call's answer, ok or
 *   not, never drops or replaces a newer call's debt. The debts live in
 *   memory: after Obsidian restarts, its own `pending` from before is
 *   another session's, unconfirmed (§21.2), and evidence or the user's
 *   "Send anyway" settles it.
 * - **Known outcomes.** A settle, and evidence the sender passes on
 *   (`outcome`), are remembered: a withdrawal judges what it restores on
 *   the lease as read, so a send with a known outcome is never brought back,
 *   and a write that leaves such a send in the core (evidence came while it
 *   waited) settles it next. An unconfirm of an intent with a known outcome
 *   is a settle.
 * - **Every other write** (settle, unconfirmed, take over, yield) is read,
 *   step, write, with a conflict or a lost reply read again and the step run
 *   again, at most three writes. A step with nothing to change writes
 *   nothing.
 *
 * Import rule 2 (§6.0): nothing from `src/codex/`, `src/hc/`, `src/claude/`
 * or `src/voice/`.
 */

import type { RejectCode } from './intent';
import {
	holdsPermit,
	isRejected,
	leaseOf,
	markUnconfirmed,
	permit,
	readLeaseDoc,
	sameLease,
	settle,
	stopCheck,
	withdraw,
	withLease,
	type InputLease,
	type LeaseClient,
	type LeaseDoc,
	type PendingSend,
	type PermitAsk,
} from './inputLease';

/** A versioned document in the agent's core. */
export interface VersionedDocPort {
	/** The document now: its value (null when it does not exist) and its version (0 then). Throws when the core cannot be asked. */
	get(): Promise<{ value: unknown; version: number }>;
	/**
	 * Writes the document if it is still at `version`. `conflict` when it is
	 * not. Throws when the answer did not come: the write may or may not have
	 * landed.
	 */
	set(value: unknown, version: number): Promise<'ok' | 'conflict'>;
}

/** At most this many writes per change (§10.1). */
export const LEASE_WRITE_ATTEMPTS = 3;

/** How many intents and requests with a known outcome a port remembers: far more than are ever in flight. */
const REMEMBERED_OUTCOMES = 256;

export type PermitResult =
	/** `replaced`: the unconfirmed `pending` the permit took the place of (same-key answer, "Send anyway"), else null. */
	| { granted: true; lease: InputLease; replaced: PendingSend | null }
	/**
	 * `maybeWritten` when the permit's write may have landed and nothing could
	 * say so: its reply was lost and the core could not be read again. Nothing
	 * is sent for it, so it is to be withdrawn, back to `replaced`.
	 */
	| { granted: false; code: RejectCode; maybeWritten?: { replaced: PendingSend | null } };

export type LeaseWrite =
	/** The lease the core holds now, with the step's change in it. */
	| { status: 'written'; lease: InputLease }
	/** The step had nothing to change; nothing was written. */
	| { status: 'unchanged'; lease: InputLease | null }
	| { status: 'rejected'; code: RejectCode };

interface Read {
	doc: LeaseDoc;
	version: number;
	lease: InputLease | null;
}

async function read(port: VersionedDocPort, bindingId: string): Promise<Read | null> {
	let got: { value: unknown; version: number };
	try {
		got = await port.get();
	} catch {
		return null;
	}
	const doc = readLeaseDoc(got.value);
	return { doc, version: got.version, lease: leaseOf(doc, bindingId) };
}

/** One binding's lease as the core holds it now; `unreachable` when the core cannot be asked. */
export async function readLease(port: VersionedDocPort, bindingId: string): Promise<InputLease | null | 'unreachable'> {
	const got = await read(port, bindingId);
	return got ? got.lease : 'unreachable';
}

/** E2 over the store: see the module comment. */
export async function requestPermit(port: VersionedDocPort, bindingId: string, ask: PermitAsk): Promise<PermitResult> {
	let current = await read(port, bindingId);
	let rereads = 0;
	for (let attempt = 0; ; attempt++) {
		if (!current || 'unreadable' in current.doc) return { granted: false, code: 'owner-unknown' };
		const next = permit(current.lease, ask);
		if (isRejected(next)) return { granted: false, code: next };
		const replaced = current.lease?.pending ?? null;
		let answer: 'ok' | 'conflict';
		try {
			answer = await port.set(withLease(current.doc, bindingId, next), current.version);
		} catch {
			// The reply was lost: only the lease itself can say whether the permit is ours.
			const again = await read(port, bindingId);
			if (!again || 'unreadable' in again.doc) return { granted: false, code: 'owner-unknown', maybeWritten: { replaced } };
			if (again.lease && holdsPermit(again.lease, ask.intentId, ask)) return { granted: true, lease: again.lease, replaced };
			const verdict = permit(again.lease, ask);
			const code = isRejected(verdict) ? verdict : 'owner-unknown';
			// Still at the version written at: the write may land yet, so nothing is sent and it is to be withdrawn.
			return again.version === current.version ? { granted: false, code, maybeWritten: { replaced } } : { granted: false, code };
		}
		if (answer === 'ok') return { granted: true, lease: next, replaced };
		if (attempt + 1 >= LEASE_WRITE_ATTEMPTS) return { granted: false, code: 'owner-unknown' };
		const again = await read(port, bindingId);
		if (again && !('unreadable' in again.doc) && !sameLease(again.lease, current.lease)) {
			// Our binding's lease moved under us: one more look, and no more.
			if (++rereads > 1) {
				const verdict = permit(again.lease, ask);
				return { granted: false, code: isRejected(verdict) ? verdict : 'send-pending' };
			}
		}
		current = again;
	}
}

/**
 * Any other change over the store: `step` is run on the lease as read, and
 * what it gives is written at that version. A step that gives back the lease
 * it was given writes nothing. A conflict or a lost reply reads again and
 * runs the step again, at most {@link LEASE_WRITE_ATTEMPTS} writes.
 */
export async function updateLease(
	port: VersionedDocPort,
	bindingId: string,
	step: (lease: InputLease | null) => InputLease | RejectCode,
): Promise<LeaseWrite> {
	for (let attempt = 0; attempt < LEASE_WRITE_ATTEMPTS; attempt++) {
		const current = await read(port, bindingId);
		if (!current || 'unreadable' in current.doc) return { status: 'rejected', code: 'owner-unknown' };
		const next = step(current.lease);
		if (isRejected(next)) return { status: 'rejected', code: next };
		if (next === current.lease) return { status: 'unchanged', lease: current.lease };
		try {
			if ((await port.set(withLease(current.doc, bindingId, next), current.version)) === 'ok') {
				return { status: 'written', lease: next };
			}
		} catch {
			// Lost reply: the next read says whether it landed (the step then has nothing to change).
		}
	}
	return { status: 'rejected', code: 'owner-unknown' };
}

/**
 * What a sender needs of one binding's lease, for one client in one process:
 * the permit (E2), settling and marking unconfirmed (E3, E4) by intent id,
 * and the stop check (E5), each against the core; and the local copy, which
 * is only ever for drawing and for matching evidence, never for sending
 * (E1).
 */
export interface LeasePort {
	permit(ask: Omit<PermitAsk, 'clientId' | 'session' | 'at'>): Promise<PermitResult>;
	/** E3: clears `pending` if it is still this intent. */
	settle(intentId: string): Promise<void>;
	/** E4: marks `pending` unconfirmed if it is still this intent. */
	unconfirm(intentId: string): Promise<void>;
	/**
	 * A permit not used, or a send Codex refused: if `pending` is still this
	 * intent, it goes back to `restore`, what the permit replaced (§21.2);
	 * to nothing when evidence of `restore`'s outcome is known, before the
	 * write or while it waits on the core.
	 */
	withdraw(intentId: string, restore: PendingSend | null): Promise<void>;
	/**
	 * Evidence of an outcome (§21.2), for one intent, or for every answer to
	 * a request (its `requestKeyId`): a withdrawal never brings it back, and
	 * a `pending` it names is settled when this port next writes or sees it.
	 * Writes nothing by itself. {@link settle} counts as evidence too.
	 */
	outcome(of: { intentId: string } | { request: string }): void;
	/**
	 * E3 on evidence about the `pending` the core holds now, read afresh:
	 * cleared, by CAS on its intent id, when `gone` says the thread shows its
	 * outcome. For a `pending` this client may never have held (§10.3).
	 */
	settleWhere(gone: (pending: PendingSend) => boolean): Promise<void>;
	/** E5, read from the core now: null when this client may send Stop. */
	stop(generation: number): Promise<RejectCode | null>;
	/** The local copy's `pending`. */
	pending(): PendingSend | null;
}

/**
 * A {@link LeasePort} over a versioned document; `observe` takes the
 * document's value from a doc event. `changed` hears every move of the
 * local copy, whatever moved it: a doc event, a write of a call, or one the
 * port makes by itself (a late permit withdrawn, an owed write paid), which
 * no caller is waiting on to tell the views.
 */
export function leasePort(
	doc: VersionedDocPort,
	bindingId: string,
	client: LeaseClient,
	now: () => number = () => Date.now(),
	changed: () => void = () => undefined,
): LeasePort & { observe(value: unknown): void; lease(): InputLease | null; readonly client: LeaseClient } {
	let current: InputLease | null = null;
	const setLocal = (next: InputLease | null): void => {
		const moved = !sameLease(current, next);
		current = next;
		if (moved) changed();
	};
	type Step = (lease: InputLease) => InputLease;
	/**
	 * Writes the core could not take, by intent id: the newest call's step,
	 * with that call's place in {@link order}, run again once the core
	 * answers. An older call never drops or replaces a newer call's debt.
	 */
	const owed = new Map<string, { seq: number; step: Step }>();
	/** Every call that writes for an intent takes the next number, in the order the calls were made. */
	let order = 0;
	let paying: Promise<void> | null = null;
	/** Intents (`i:`) and requests (`r:`) with evidence of their outcome, oldest first. */
	const outcomes = new Set<string>();
	const remember = (key: string): void => {
		outcomes.delete(key);
		outcomes.add(key);
		if (outcomes.size > REMEMBERED_OUTCOMES) outcomes.delete(outcomes.values().next().value as string);
	};
	/**
	 * Permits whose write may have landed with nothing sent for them, and
	 * what each replaced: withdrawn wherever this port sees them, for a write
	 * past its deadline can land after its owed withdrawal found nothing.
	 */
	const unsent = new Map<string, PendingSend | null>();
	const unsentHere = (pending: PendingSend | null | undefined): pending is PendingSend =>
		!!pending && unsent.has(pending.intentId) && pending.by === client.clientId && pending.session === client.session;
	/** Whether evidence of this send's outcome is known here: it is settled, never brought back. */
	const finished = (pending: PendingSend): boolean =>
		outcomes.has(`i:${pending.intentId}`) || (pending.request !== undefined && outcomes.has(`r:${pending.request}`));
	const keep = (write: LeaseWrite): void => {
		if (write.status !== 'rejected') setLocal(write.lease);
	};
	const settleStep =
		(intentId: string): Step =>
		(lease) =>
			settle(lease, intentId);
	/** A withdrawal, its `restore` judged on the lease as read: a send with a known outcome is not brought back. */
	const withdrawStep =
		(intentId: string, restore: PendingSend | null): Step =>
		(lease) =>
			withdraw(lease, intentId, restore && !finished(restore) ? restore : null);
	/**
	 * One intent's write, call number `seq`; owed while the core cannot be
	 * asked. When the lease it leaves names a send whose outcome is known
	 * (evidence came while the write waited on the core), that one is settled
	 * next, so a withdrawal never brings back a block that was lifted.
	 */
	const write = async (intentId: string, step: Step, seq = ++order, follow = true): Promise<void> => {
		const result = await updateLease(doc, bindingId, (lease) => (lease ? step(lease) : 'owner-unknown'));
		keep(result);
		const debt = owed.get(intentId);
		if (result.status === 'rejected' && result.code === 'owner-unknown') {
			if (!debt || debt.seq <= seq) owed.set(intentId, { seq, step });
		} else if (debt && debt.seq <= seq) owed.delete(intentId);
		const left = result.status === 'rejected' ? null : result.lease?.pending;
		if (follow && left && finished(left)) await write(left.intentId, settleStep(left.intentId), ++order, false);
	};
	/**
	 * A permit nothing was sent for, in the core as read now: back to what it
	 * replaced, and forgotten once it is gone. True when one was withdrawn.
	 */
	const withdrawUnsent = async (): Promise<boolean> => {
		let withdrawn: string | null = null;
		const result = await updateLease(doc, bindingId, (lease) => {
			if (!lease) return 'owner-unknown';
			const pending = lease.pending;
			if (!unsentHere(pending)) return lease;
			withdrawn = pending.intentId;
			return withdrawStep(pending.intentId, unsent.get(pending.intentId) ?? null)(lease);
		});
		keep(result);
		if (result.status !== 'written' || withdrawn === null) return false;
		unsent.delete(withdrawn);
		return true;
	};
	/** Runs every owed write once more, as the call it came from; each is a compare-and-set on its intent, so a stale one changes nothing. */
	const pay = (): Promise<void> => {
		if (paying) return paying;
		if (owed.size === 0) return Promise.resolve();
		paying = (async () => {
			for (const [intentId, { seq, step }] of [...owed]) await write(intentId, step, seq);
		})().finally(() => {
			paying = null;
		});
		return paying;
	};
	return {
		client,
		async permit(ask) {
			await pay();
			const seq = ++order;
			let result = await requestPermit(doc, bindingId, { ...ask, ...client, at: now() });
			// The block may be an earlier permit of ours nothing was sent for, landed late: it goes, and the permit is asked once more.
			if (!result.granted && result.code === 'send-pending' && unsent.size > 0 && (await withdrawUnsent())) {
				result = await requestPermit(doc, bindingId, { ...ask, ...client, at: now() });
			}
			if (result.granted) {
				setLocal(result.lease);
				unsent.delete(ask.intentId);
			} else if (result.maybeWritten) {
				// Nothing was sent for it: once the core answers, the permit goes back to what it replaced.
				const debt = owed.get(ask.intentId);
				if (!debt || debt.seq <= seq) owed.set(ask.intentId, { seq, step: withdrawStep(ask.intentId, result.maybeWritten.replaced) });
				unsent.set(ask.intentId, result.maybeWritten.replaced);
				if (unsent.size > REMEMBERED_OUTCOMES) unsent.delete(unsent.keys().next().value as string);
			}
			return result;
		},
		settle: (intentId) => {
			remember(`i:${intentId}`);
			return write(intentId, settleStep(intentId));
		},
		// An intent whose outcome is known is settled, never marked unconfirmed after it.
		unconfirm: (intentId) =>
			write(intentId, outcomes.has(`i:${intentId}`) ? settleStep(intentId) : (lease) => markUnconfirmed(lease, intentId)),
		withdraw: (intentId, restore) => write(intentId, withdrawStep(intentId, restore)),
		outcome(of) {
			remember('intentId' in of ? `i:${of.intentId}` : `r:${of.request}`);
		},
		async settleWhere(gone) {
			// Not owed when the core cannot be asked: the next snapshot is the same evidence again.
			keep(
				await updateLease(doc, bindingId, (lease) => {
					if (!lease) return 'owner-unknown';
					const pending = lease.pending;
					if (!pending || !(finished(pending) || gone(pending))) return lease;
					remember(`i:${pending.intentId}`);
					return settle(lease, pending.intentId);
				}),
			);
		},
		async stop(generation) {
			const lease = await readLease(doc, bindingId);
			if (lease === 'unreachable') return 'owner-unknown';
			setLocal(lease);
			return stopCheck(lease, client.clientId, generation);
		},
		pending: () => current?.pending ?? null,
		observe(value) {
			setLocal(leaseOf(readLeaseDoc(value), bindingId));
			// A fresh copy: the core answers again, so what is owed is paid.
			if (owed.size > 0) void pay();
			// A send whose outcome is known here, back in the core (another writer brought it back): settled.
			const pending = current?.pending;
			if (pending && finished(pending)) void write(pending.intentId, settleStep(pending.intentId), ++order, false);
			// A permit nothing was sent for, landed after its reply was lost: withdrawn.
			else if (unsentHere(pending)) void withdrawUnsent();
		},
		lease: () => current,
	};
}
