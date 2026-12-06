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
 * - **A lost reply** (the write's answer never came: `set` threw) gives no
 *   permit. The document is read again, and the permit is ours only if the
 *   lease shows our intent id and our session (§21.2).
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
	permit,
	readLeaseDoc,
	sameLease,
	withLease,
	type InputLease,
	type LeaseDoc,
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

export type PermitResult = { granted: true; lease: InputLease } | { granted: false; code: RejectCode };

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
		let answer: 'ok' | 'conflict';
		try {
			answer = await port.set(withLease(current.doc, bindingId, next), current.version);
		} catch {
			// The reply was lost: only the lease itself can say whether the permit is ours.
			const again = await read(port, bindingId);
			if (!again || 'unreadable' in again.doc) return { granted: false, code: 'owner-unknown' };
			if (again.lease && holdsPermit(again.lease, ask.intentId, ask)) return { granted: true, lease: again.lease };
			const verdict = permit(again.lease, ask);
			return { granted: false, code: isRejected(verdict) ? verdict : 'owner-unknown' };
		}
		if (answer === 'ok') return { granted: true, lease: next };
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
