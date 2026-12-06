/**
 * The input lease (spec 0.12.0, §6.2, §10.1 E2–E10, §21.2, §21.4): the pure
 * transitions, and the protocol over a versioned store with its conflicts and
 * lost replies.
 */

import { describe, expect, it } from 'vitest';
import {
	advanceGeneration,
	holdsPermit,
	isRejected,
	leaseOf,
	markUnconfirmed,
	pendingUnconfirmed,
	permit,
	readLeaseDoc,
	settle,
	stopCheck,
	takeOver,
	withdraw,
	withLease,
	yieldToTerminal,
	type InputLease,
	type PendingSend,
	type PermitAsk,
} from '../src/agentSession/inputLease';
import { leasePort, readLease, requestPermit, updateLease } from '../src/agentSession/leaseProtocol';
import { MemoryDoc } from './fixtures/versionedDoc';

const A = { clientId: 'client-a', session: 'proc-a1' };
const B = { clientId: 'client-b', session: 'proc-b1' };

const nativeLease = (holder = A.clientId, generation = 1): InputLease => ({
	owner: 'native',
	holder,
	term: 4,
	generation,
	pending: null,
});

const ask = (intentId: string, over: Partial<PermitAsk> = {}, who = A): PermitAsk => ({
	...who,
	intentId,
	type: 'prompt',
	generation: 1,
	at: 1000,
	...over,
});

function granted(result: ReturnType<typeof permit>): InputLease {
	if (isRejected(result)) throw new Error(`rejected: ${result}`);
	return result;
}

describe('E2: the permit', () => {
	it('is given to the holder of the native view, with nothing pending, at the lease generation', () => {
		const next = granted(permit(nativeLease(), ask('i1')));
		expect(next.pending).toEqual({
			intentId: 'i1',
			type: 'prompt',
			by: A.clientId,
			session: A.session,
			generation: 1,
			at: 1000,
			state: 'sent',
		});
		expect(next.term).toBe(4);
	});

	it('is not given when the owner is unknown (E8)', () => {
		expect(permit(null, ask('i1'))).toBe('owner-unknown');
	});

	it('is not given when the terminal owns input, or another client holds it', () => {
		expect(permit({ ...nativeLease(), owner: 'terminal', holder: null }, ask('i1'))).toBe('not-owner');
		expect(permit(nativeLease(B.clientId), ask('i1'))).toBe('not-owner');
	});

	it('is not given at another generation (§21.2)', () => {
		expect(permit(nativeLease(A.clientId, 2), ask('i1'))).toBe('stale-generation');
	});

	it('is not given while a send is pending, sent or unconfirmed (E4)', () => {
		const sent = granted(permit(nativeLease(), ask('i1')));
		expect(permit(sent, ask('i2'))).toBe('send-pending');
		expect(permit(markUnconfirmed(sent, 'i1'), ask('i2'))).toBe('send-pending');
		// Another kind of intent is blocked as well.
		expect(permit(markUnconfirmed(sent, 'i1'), ask('i2', { type: 'answer', request: 'b:1:n:0' }))).toBe('send-pending');
	});

	it('the same-key exception: another answer to the same request goes past an unconfirmed answer (§21.2)', () => {
		const first = granted(permit(nativeLease(), ask('a1', { type: 'answer', request: 'b:1:n:0' })));
		// While the first is only sent, nothing goes past.
		expect(permit(first, ask('a2', { type: 'answer', request: 'b:1:n:0' }))).toBe('send-pending');
		const unsure = markUnconfirmed(first, 'a1');
		const second = granted(permit(unsure, ask('a2', { type: 'answer', request: 'b:1:n:0' })));
		expect(second.pending).toMatchObject({ intentId: 'a2', request: 'b:1:n:0', state: 'sent' });
		// Other keys, prompts and steers stay blocked.
		expect(permit(unsure, ask('a3', { type: 'answer', request: 'b:1:s:0' }))).toBe('send-pending');
		expect(permit(unsure, ask('p1'))).toBe('send-pending');
		expect(permit(unsure, ask('s1', { type: 'steer' }))).toBe('send-pending');
	});

	it('"Send anyway" re-sends over that unconfirmed prompt only (§21.2)', () => {
		const unsure = markUnconfirmed(granted(permit(nativeLease(), ask('p1'))), 'p1');
		expect(permit(unsure, ask('p2'))).toBe('send-pending');
		expect(permit(unsure, ask('p2', { sendAnyway: 'other' }))).toBe('send-pending');
		const again = granted(permit(unsure, ask('p2', { sendAnyway: 'p1' })));
		expect(again.pending).toMatchObject({ intentId: 'p2', state: 'sent' });
		// Not over a prompt that is only sent, and not over an answer.
		const sent = granted(permit(nativeLease(), ask('p3')));
		expect(permit(sent, ask('p4', { sendAnyway: 'p3' }))).toBe('send-pending');
		const answerUnsure = markUnconfirmed(granted(permit(nativeLease(), ask('a1', { type: 'answer', request: 'k' }))), 'a1');
		expect(permit(answerUnsure, ask('p5', { sendAnyway: 'a1' }))).toBe('send-pending');
	});

	it('a pending of this client from another Obsidian process is unconfirmed (§21.2)', () => {
		const before = granted(permit(nativeLease(), ask('p1', {}, { clientId: A.clientId, session: 'old-process' })));
		expect(before.pending?.state).toBe('sent');
		expect(pendingUnconfirmed(before.pending!, A)).toBe(true);
		expect(pendingUnconfirmed(before.pending!, { clientId: A.clientId, session: 'old-process' })).toBe(false);
		expect(permit(before, ask('p2'))).toBe('send-pending');
		expect(granted(permit(before, ask('p2', { sendAnyway: 'p1' }))).pending?.intentId).toBe('p2');
	});

	it('a pending of an older generation blocks until it is dropped', () => {
		const old = { ...granted(permit(nativeLease(), ask('p1'))) };
		const moved = advanceGeneration(old, 2, false);
		expect(moved.generation).toBe(2);
		expect(moved.pending?.intentId).toBe('p1');
		expect(permit(moved, ask('p2', { generation: 2 }))).toBe('send-pending');
		expect(permit(markUnconfirmed(moved, 'p1'), ask('p2', { generation: 2, sendAnyway: 'p1' }))).toBe('send-pending');
		const ended = advanceGeneration(old, 2, true);
		expect(ended.pending).toBeNull();
		expect(granted(permit(ended, ask('p2', { generation: 2 }))).pending?.intentId).toBe('p2');
		expect(advanceGeneration(ended, 2, true)).toBe(ended);
	});

	it('holdsPermit names exactly this intent, client and process', () => {
		const next = granted(permit(nativeLease(), ask('i1')));
		expect(holdsPermit(next, 'i1', A)).toBe(true);
		expect(holdsPermit(next, 'i2', A)).toBe(false);
		expect(holdsPermit(next, 'i1', { clientId: A.clientId, session: 'other' })).toBe(false);
		expect(holdsPermit(null, 'i1', A)).toBe(false);
	});
});

describe('E3 and E4: settle and unconfirmed are compare-and-set on the intent id', () => {
	it('settles its own pending', () => {
		const next = granted(permit(nativeLease(), ask('i1')));
		expect(settle(next, 'i1').pending).toBeNull();
	});

	it('a late receipt never clears its successor', () => {
		const first = granted(permit(nativeLease(), ask('i1')));
		const cleared = settle(first, 'i1');
		const second = granted(permit(cleared, ask('i2')));
		expect(settle(second, 'i1')).toBe(second);
		expect(markUnconfirmed(second, 'i1')).toBe(second);
	});

	it('marks its own pending unconfirmed, once', () => {
		const next = granted(permit(nativeLease(), ask('i1')));
		const unsure = markUnconfirmed(next, 'i1');
		expect(unsure.pending?.state).toBe('unconfirmed');
		expect(markUnconfirmed(unsure, 'i1')).toBe(unsure);
	});

	it('with nothing pending, there is nothing to settle', () => {
		const lease = nativeLease();
		expect(settle(lease, 'i1')).toBe(lease);
	});

	it('a withdrawn permit gives back the unconfirmed pending it replaced, by CAS on its own id (§21.2)', () => {
		const first = markUnconfirmed(granted(permit(nativeLease(), ask('a1', { type: 'answer', request: 'b:1:n:8' }))), 'a1');
		const again = granted(permit(first, ask('a2', { type: 'answer', request: 'b:1:n:8' })));
		expect(again.pending?.intentId).toBe('a2');
		expect(withdraw(again, 'a2', first.pending).pending).toEqual(first.pending);
		// Not its own any more: nothing changes.
		expect(withdraw(first, 'a2', null)).toBe(first);
		// Nothing replaced: withdrawn to nothing.
		expect(withdraw(granted(permit(nativeLease(), ask('i1'))), 'i1', null).pending).toBeNull();
	});
});

describe('E5: stop', () => {
	it('needs the native view and this client as holder, at the generation; not an empty pending', () => {
		const unsure = markUnconfirmed(granted(permit(nativeLease(), ask('i1'))), 'i1');
		expect(stopCheck(unsure, A.clientId, 1)).toBeNull();
		expect(stopCheck(unsure, B.clientId, 1)).toBe('not-owner');
		expect(stopCheck({ ...unsure, owner: 'terminal', holder: null }, A.clientId, 1)).toBe('not-owner');
		expect(stopCheck(unsure, A.clientId, 2)).toBe('stale-generation');
		expect(stopCheck(null, A.clientId, 1)).toBe('owner-unknown');
	});
});

describe('E6: take over', () => {
	it('moves owner and holder, bumps the term, and carries pending unchanged', () => {
		const unsure = markUnconfirmed(granted(permit(nativeLease(), ask('i1'))), 'i1');
		const toB = takeOver(unsure, { surface: 'native', clientId: B.clientId, generation: 1 });
		expect(toB).toMatchObject({ owner: 'native', holder: B.clientId, term: 5 });
		expect(toB.pending).toEqual(unsure.pending);
		// The new holder may stop at once, but sends nothing until pending is settled.
		expect(stopCheck(toB, B.clientId, 1)).toBeNull();
		expect(permit(toB, ask('j1', {}, B))).toBe('send-pending');
		const toTerminal = takeOver(toB, { surface: 'terminal', clientId: B.clientId, generation: 1 });
		expect(toTerminal).toMatchObject({ owner: 'terminal', holder: null, term: 6 });
		expect(toTerminal.pending).toEqual(unsure.pending);
	});

	it('a permit taken before the take-over is the previous holder\'s, settled by that intent id', () => {
		const sent = granted(permit(nativeLease(), ask('i1')));
		const toB = takeOver(sent, { surface: 'native', clientId: B.clientId, generation: 1 });
		const settled = settle(toB, 'i1');
		expect(settled.pending).toBeNull();
		expect(granted(permit(settled, ask('j1', {}, B))).pending?.by).toBe(B.clientId);
	});

	it('creates the entry when there is none (E8), and changes nothing when it already says so', () => {
		const made = takeOver(null, { surface: 'native', clientId: A.clientId, generation: 3 });
		expect(made).toEqual({ owner: 'native', holder: A.clientId, term: 1, generation: 3, pending: null });
		expect(takeOver(made, { surface: 'native', clientId: A.clientId, generation: 3 })).toBe(made);
	});
});

describe('E10: input from elsewhere (§21.4)', () => {
	const lease = nativeLease();
	it('moves the owner to the terminal on a current user message with a foreign client id', () => {
		const next = yieldToTerminal(lease, { clientId: '2b9f-tui-uuid', current: true, seenTerm: 4 });
		expect(next).toMatchObject({ owner: 'terminal', holder: null, term: 5 });
	});

	it('not on a Gjetr id, a null id, an old epoch, or before this client saw the current term', () => {
		expect(yieldToTerminal(lease, { clientId: 'gjetr:client-b:i9', current: true, seenTerm: 4 })).toBe(lease);
		expect(yieldToTerminal(lease, { clientId: null, current: true, seenTerm: 4 })).toBe(lease);
		expect(yieldToTerminal(lease, { clientId: 'uuid', current: false, seenTerm: 4 })).toBe(lease);
		expect(yieldToTerminal(lease, { clientId: 'uuid', current: true, seenTerm: 3 })).toBe(lease);
		const terminal = { ...lease, owner: 'terminal' as const, holder: null };
		expect(yieldToTerminal(terminal, { clientId: 'uuid', current: true, seenTerm: 4 })).toBe(terminal);
	});
});

describe('the lease document', () => {
	it('a missing document is empty, another version unreadable', () => {
		expect(readLeaseDoc(null)).toEqual({ v: 1, leases: {} });
		expect(readLeaseDoc({ v: 2, leases: {} })).toEqual({ unreadable: true });
		expect(leaseOf(readLeaseDoc({ v: 2, leases: { b: nativeLease() } }), 'b')).toBeNull();
	});

	it('reads a lease back as written, and a malformed one as unknown', () => {
		const lease = granted(permit(nativeLease(), ask('a1', { type: 'answer', request: 'b:1:n:0' })));
		const doc = withLease({ v: 1, leases: {} }, 'b', lease);
		expect(leaseOf(readLeaseDoc(JSON.parse(JSON.stringify(doc))), 'b')).toEqual(lease);
		expect(leaseOf(readLeaseDoc({ v: 1, leases: { b: { ...lease, owner: 'tui' } } }), 'b')).toBeNull();
		expect(leaseOf(readLeaseDoc({ v: 1, leases: { b: { ...lease, term: -1 } } }), 'b')).toBeNull();
		expect(leaseOf(readLeaseDoc({ v: 1, leases: { b: { ...lease, pending: { intentId: 1 } } } }), 'b')).toBeNull();
		expect(leaseOf(readLeaseDoc({ v: 1, leases: { b: { ...lease, owner: 'terminal' } } }), 'b')).toBeNull();
		expect(leaseOf(readLeaseDoc({ v: 1, leases: {} }), 'b')).toBeNull();
	});

	it('keeps other bindings when one is written or removed', () => {
		const doc = withLease(withLease({ v: 1, leases: {} }, 'x', nativeLease()), 'y', nativeLease(B.clientId));
		expect(Object.keys(withLease(doc, 'x', null).leases)).toEqual(['y']);
	});
});

// ---------------------------------------------------------------------------
// The protocol over a versioned store

const Store = MemoryDoc;

describe('E2 over the store', () => {
	it('one read and one write at its version give the permit', async () => {
		const store = new Store();
		store.put(nativeLease());
		const result = await requestPermit(store, 'b', ask('i1'));
		expect(result).toMatchObject({ granted: true });
		expect(store.lease()?.pending?.intentId).toBe('i1');
		expect([store.gets, store.sets]).toEqual([1, 1]);
	});

	it('turns down without writing when the lease says no', async () => {
		const store = new Store();
		store.put({ ...nativeLease(), owner: 'terminal', holder: null });
		expect(await requestPermit(store, 'b', ask('i1'))).toEqual({ granted: false, code: 'not-owner' });
		expect(store.sets).toBe(0);
		const empty = new Store();
		expect(await requestPermit(empty, 'b', ask('i1'))).toEqual({ granted: false, code: 'owner-unknown' });
		expect(empty.sets).toBe(0);
	});

	it('exactly one winner when two clients race for the same lease', async () => {
		const store = new Store();
		store.put({ ...nativeLease(), holder: A.clientId });
		// B believes it holds the lease too (a stale copy), and writes first.
		store.beforeSet = () => {
			const lease = store.lease();
			store.put(lease && { ...lease, pending: { intentId: 'x', type: 'prompt', by: B.clientId, session: B.session, generation: 1, at: 0, state: 'sent' } });
		};
		const result = await requestPermit(store, 'b', ask('i1'));
		expect(result).toEqual({ granted: false, code: 'send-pending' });
		expect(store.lease()?.pending?.intentId).toBe('x');
		// One re-read after the conflict, no second write.
		expect([store.gets, store.sets]).toEqual([2, 1]);
	});

	it('a conflict from a take-over is read again once, and turned down as not-owner', async () => {
		const store = new Store();
		store.put(nativeLease());
		store.beforeSet = () => store.put(takeOver(store.lease(), { surface: 'native', clientId: B.clientId, generation: 1 }));
		expect(await requestPermit(store, 'b', ask('i1'))).toEqual({ granted: false, code: 'not-owner' });
		expect(store.lease()?.pending).toBeNull();
	});

	it('a conflict from another binding is tried again, at most three writes', async () => {
		const store = new Store();
		store.put(nativeLease());
		store.beforeSet = () => {
			store.put(nativeLease(B.clientId), 'other');
		};
		expect(await requestPermit(store, 'b', ask('i1'))).toMatchObject({ granted: true });
		expect(store.sets).toBe(2);

		const busy = new Store();
		busy.put(nativeLease());
		let bumps = 0;
		const bump = (): void => {
			busy.put({ ...nativeLease(B.clientId), term: ++bumps }, 'other');
			busy.beforeSet = bump;
		};
		busy.beforeSet = bump;
		expect(await requestPermit(busy, 'b', ask('i1'))).toEqual({ granted: false, code: 'owner-unknown' });
		expect(busy.sets).toBe(3);
		expect(busy.lease()?.pending).toBeNull();
	});

	it('our binding moved twice: no third look', async () => {
		const store = new Store();
		store.put(nativeLease());
		// Each write of ours meets a change to our binding's lease that keeps A the holder.
		const touch = (): void => {
			const lease = store.lease();
			store.put(lease && { ...lease, term: lease.term + 1 });
			store.beforeSet = touch;
		};
		store.beforeSet = touch;
		expect(await requestPermit(store, 'b', ask('i1'))).toEqual({ granted: false, code: 'send-pending' });
		expect(store.sets).toBe(2);
		expect(store.lease()?.pending).toBeNull();
	});

	it('a lost reply gives no permit unless the lease shows our intent and session (§21.2)', async () => {
		const landed = new Store();
		landed.put(nativeLease());
		landed.lose = 'landed';
		expect(await requestPermit(landed, 'b', ask('i1'))).toMatchObject({ granted: true });
		expect(landed.sets).toBe(1);

		const dropped = new Store();
		dropped.put(nativeLease());
		dropped.lose = 'dropped';
		// The read after it still shows the version written at: the write may yet land, and is to be withdrawn.
		expect(await requestPermit(dropped, 'b', ask('i1'))).toEqual({ granted: false, code: 'owner-unknown', maybeWritten: { replaced: null } });
		expect(dropped.lease()?.pending).toBeNull();
		expect(dropped.sets).toBe(1);

		// Our intent id written by another process of this client is not ours.
		const otherProcess = new Store();
		otherProcess.put(nativeLease());
		otherProcess.lose = 'dropped';
		otherProcess.beforeSet = () =>
			otherProcess.put({
				...nativeLease(),
				pending: { intentId: 'i1', type: 'prompt', by: A.clientId, session: 'other', generation: 1, at: 0, state: 'sent' },
			});
		expect(await requestPermit(otherProcess, 'b', ask('i1'))).toEqual({ granted: false, code: 'send-pending' });

		const unreachable = new Store();
		unreachable.put(nativeLease());
		unreachable.lose = 'dropped';
		unreachable.beforeSet = () => {
			unreachable.failGet = true;
		};
		// The write may have landed and nothing can say: no permit, and it is to be withdrawn (to nothing it replaced).
		expect(await requestPermit(unreachable, 'b', ask('i1'))).toEqual({
			granted: false,
			code: 'owner-unknown',
			maybeWritten: { replaced: null },
		});
	});

	it('an unreachable core or an unreadable document gives owner-unknown', async () => {
		const down = new Store();
		down.failGet = true;
		expect(await requestPermit(down, 'b', ask('i1'))).toEqual({ granted: false, code: 'owner-unknown' });
		expect(await readLease(down, 'b')).toBe('unreachable');
		const newer = new Store();
		newer.write({ v: 2, leases: {} });
		expect(await requestPermit(newer, 'b', ask('i1'))).toEqual({ granted: false, code: 'owner-unknown' });
		expect(await updateLease(newer, 'b', (l) => takeOver(l, { surface: 'native', clientId: A.clientId, generation: 1 }))).toEqual({
			status: 'rejected',
			code: 'owner-unknown',
		});
		expect(newer.value).toEqual({ v: 2, leases: {} });
	});
});

describe('other writes over the store', () => {
	it('settle is a CAS: a successor\'s pending stays, and nothing is written', async () => {
		const store = new Store();
		store.put(granted(permit(nativeLease(), ask('i2'))));
		const sets = store.sets;
		expect(await updateLease(store, 'b', (l) => (l ? settle(l, 'i1') : l ?? 'owner-unknown'))).toMatchObject({ status: 'unchanged' });
		expect(store.sets).toBe(sets);
		expect(store.lease()?.pending?.intentId).toBe('i2');
		expect(await updateLease(store, 'b', (l) => (l ? settle(l, 'i2') : 'owner-unknown'))).toMatchObject({ status: 'written' });
		expect(store.lease()?.pending).toBeNull();
	});

	it('a conflict or a lost reply runs the step again on what is there', async () => {
		const store = new Store();
		store.put(granted(permit(nativeLease(), ask('i1'))));
		store.beforeSet = () => store.put({ ...store.lease()!, term: 9 });
		const result = await updateLease(store, 'b', (l) => (l ? markUnconfirmed(l, 'i1') : 'owner-unknown'));
		expect(result).toMatchObject({ status: 'written' });
		expect(store.lease()).toMatchObject({ term: 9, pending: { state: 'unconfirmed' } });

		const lost = new Store();
		lost.put(granted(permit(nativeLease(), ask('i1'))));
		lost.lose = 'landed';
		expect(await updateLease(lost, 'b', (l) => (l ? settle(l, 'i1') : 'owner-unknown'))).toMatchObject({ status: 'unchanged' });
		expect(lost.lease()?.pending).toBeNull();
		expect(lost.sets).toBe(1);
	});

	it('"Take over here" creates the missing entry (E8)', async () => {
		const store = new Store();
		const result = await updateLease(store, 'b', (l) => takeOver(l, { surface: 'native', clientId: A.clientId, generation: 2 }));
		expect(result).toMatchObject({ status: 'written' });
		expect(store.lease()).toEqual({ owner: 'native', holder: A.clientId, term: 1, generation: 2, pending: null });
		expect(await readLease(store, 'b')).toEqual(store.lease());
	});
});

describe('the lease port a sender uses', () => {
	it('permits, settles and marks unconfirmed against the core, by intent id', async () => {
		const store = new Store();
		store.put(nativeLease());
		const port = leasePort(store, 'b', A, () => 7);
		expect(await port.permit({ intentId: 'i1', type: 'prompt', generation: 1 })).toMatchObject({ granted: true });
		expect(store.lease()?.pending).toMatchObject({ intentId: 'i1', by: A.clientId, session: A.session, at: 7, state: 'sent' });
		expect(port.pending()).toMatchObject({ intentId: 'i1' });
		await port.unconfirm('other');
		expect(store.lease()?.pending?.state).toBe('sent');
		await port.unconfirm('i1');
		expect(store.lease()?.pending?.state).toBe('unconfirmed');
		await port.settle('other');
		expect(store.lease()?.pending).not.toBeNull();
		await port.settle('i1');
		expect(store.lease()?.pending).toBeNull();
		expect(port.pending()).toBeNull();
	});

	it('settling with no entry writes nothing; stop reads the core, not the local copy', async () => {
		const store = new Store();
		const port = leasePort(store, 'b', A);
		await port.settle('i1');
		expect(store.sets).toBe(0);
		expect(await port.stop(1)).toBe('owner-unknown');
		store.put(nativeLease());
		expect(await port.stop(1)).toBeNull();
		expect(await port.stop(2)).toBe('stale-generation');
		store.failGet = true;
		expect(await port.stop(1)).toBe('owner-unknown');
	});

	it('observe takes the document from a doc event as the local copy', () => {
		const store = new Store();
		store.put(granted(permit(nativeLease(B.clientId), ask('x', {}, B))));
		const port = leasePort(store, 'b', A);
		expect(port.lease()).toBeNull();
		port.observe(store.value);
		expect(port.pending()).toMatchObject({ intentId: 'x', by: B.clientId });
		port.observe({ v: 9 });
		expect(port.lease()).toBeNull();
	});
});

describe('the lease port keeps its writes in order (review round 3)', () => {
	/** A held write: the core takes it only when the test lets it through. */
	const hold = (store: MemoryDoc): (() => void) => {
		let release = (): void => {};
		store.holdSet = () => new Promise<void>((resolve) => (release = resolve));
		return () => release();
	};
	const settled = async (): Promise<void> => {
		for (let i = 0; i < 10; i++) await Promise.resolve();
		await new Promise((resolve) => setTimeout(resolve, 0));
	};
	/** X: an unconfirmed prompt of this client, then "Send anyway" on it as Y. */
	const sendAnyway = async (store: MemoryDoc, port: ReturnType<typeof leasePort>): Promise<PendingSend | null> => {
		store.put(markUnconfirmed(granted(permit(nativeLease(), ask('x'))), 'x'));
		const result = await port.permit({ intentId: 'y', type: 'prompt', generation: 1, sendAnyway: 'x' });
		if (!result.granted) throw new Error(`no permit: ${result.code}`);
		expect(result.replaced?.intentId).toBe('x');
		return result.replaced;
	};

	it('a withdrawal never brings back a pending whose evidence came while it waited on the core', async () => {
		const store = new Store();
		const port = leasePort(store, 'b', A);
		const replaced = await sendAnyway(store, port);
		const release = hold(store);
		const withdrawing = port.withdraw('y', replaced);
		await settled();
		// Evidence for X: its settle finds Y in the core, and has nothing to change.
		await port.settle('x');
		expect(store.lease()?.pending?.intentId).toBe('y');
		release();
		await withdrawing;
		await settled();
		expect(store.lease()?.pending).toBeNull();
	});

	it('evidence for a request keeps a withdrawal from bringing back an earlier answer to it', async () => {
		const store = new Store();
		const port = leasePort(store, 'b', A);
		store.put(markUnconfirmed(granted(permit(nativeLease(), ask('a1', { type: 'answer', request: 'b:1:n:8' }))), 'a1'));
		const result = await port.permit({ intentId: 'a2', type: 'answer', generation: 1, request: 'b:1:n:8' });
		if (!result.granted) throw new Error(`no permit: ${result.code}`);
		const release = hold(store);
		const withdrawing = port.withdraw('a2', result.replaced);
		await settled();
		port.outcome({ request: 'b:1:n:8' });
		release();
		await withdrawing;
		await settled();
		expect(store.lease()?.pending).toBeNull();
	});

	it('a withdrawal owed after a lost permit reply does not bring back a pending settled meanwhile', async () => {
		const store = new Store();
		const port = leasePort(store, 'b', A);
		store.put(markUnconfirmed(granted(permit(nativeLease(), ask('x'))), 'x'));
		store.lose = 'landed';
		store.beforeSet = () => {
			store.failGet = true;
		};
		const result = await port.permit({ intentId: 'y', type: 'prompt', generation: 1, sendAnyway: 'x' });
		expect(result).toMatchObject({ granted: false, maybeWritten: { replaced: { intentId: 'x' } } });
		store.failGet = false;
		await port.settle('x');
		expect(store.lease()?.pending?.intentId).toBe('y');
		port.observe(store.value);
		await settled();
		expect(store.lease()?.pending).toBeNull();
	});

	it('a timed-out permit write that lands after the read again saw the old version is withdrawn when it is seen', async () => {
		const store = new Store();
		const port = leasePort(store, 'b', A);
		store.put(nativeLease());
		store.lose = 'late';
		expect(await port.permit({ intentId: 'i1', type: 'prompt', generation: 1 })).toMatchObject({ granted: false, maybeWritten: { replaced: null } });
		// The core answers again before the write lands: the withdrawal finds nothing yet.
		port.observe(store.value);
		await settled();
		expect(store.landLate()).toBe(true);
		expect(store.lease()?.pending).toMatchObject({ intentId: 'i1', state: 'sent' });
		// The doc event for the late write: nothing was sent for it, so it goes.
		port.observe(store.value);
		await settled();
		expect(store.lease()?.pending).toBeNull();
		expect(await port.permit({ intentId: 'i2', type: 'prompt', generation: 1 })).toMatchObject({ granted: true });
	});

	it('... and the next permit is not turned down by it when the late write lands before any doc event', async () => {
		const store = new Store();
		const port = leasePort(store, 'b', A);
		store.put(nativeLease());
		store.lose = 'late';
		expect(await port.permit({ intentId: 'i1', type: 'prompt', generation: 1 })).toMatchObject({ granted: false });
		port.observe(store.value);
		await settled();
		store.landLate();
		const next = await port.permit({ intentId: 'i2', type: 'prompt', generation: 1 });
		expect(next).toMatchObject({ granted: true });
		expect(store.lease()?.pending?.intentId).toBe('i2');
	});

	it('an older write\'s ok never drops a newer debt for the same intent', async () => {
		const store = new Store();
		const port = leasePort(store, 'b', A);
		store.put(granted(permit(nativeLease(), ask('x'))));
		const release = hold(store);
		const unconfirming = port.unconfirm('x');
		await settled();
		// The settle comes after it, and the core cannot be asked: it is owed.
		store.failGet = true;
		await port.settle('x');
		store.failGet = false;
		release();
		await unconfirming;
		port.observe(store.value);
		await settled();
		expect(store.lease()?.pending).toBeNull();
	});

	it('... by the order of the calls alone: a withdrawal owed after an unconfirm is still paid when the unconfirm lands', async () => {
		const store = new Store();
		const port = leasePort(store, 'b', A);
		store.put(granted(permit(nativeLease(), ask('x'))));
		const release = hold(store);
		const unconfirming = port.unconfirm('x');
		await settled();
		store.failGet = true;
		await port.withdraw('x', null);
		store.failGet = false;
		release();
		await unconfirming;
		expect(store.lease()?.pending?.state).toBe('unconfirmed');
		port.observe(store.value);
		await settled();
		expect(store.lease()?.pending).toBeNull();
	});

	it('an older write that fails never replaces a newer debt for the same intent', async () => {
		const store = new Store();
		const port = leasePort(store, 'b', A);
		store.put(granted(permit(nativeLease(), ask('x'))));
		const release = hold(store);
		const unconfirming = port.unconfirm('x');
		await settled();
		store.failGet = true;
		await port.settle('x');
		// The unconfirm's reply is lost too, and the reads after it fail.
		store.lose = 'dropped';
		release();
		await unconfirming;
		store.failGet = false;
		port.observe(store.value);
		await settled();
		expect(store.lease()?.pending).toBeNull();
	});

	it('an intent whose outcome is known is never marked unconfirmed after it', async () => {
		const store = new Store();
		const port = leasePort(store, 'b', A);
		store.put(granted(permit(nativeLease(), ask('x'))));
		store.failGet = true;
		await port.settle('x');
		store.failGet = false;
		await port.unconfirm('x');
		expect(store.lease()?.pending).toBeNull();
	});
});
