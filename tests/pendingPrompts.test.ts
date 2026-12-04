/**
 * Prompts sent from the native view that the transcript does not show yet
 * (ADR-0003, amended for 0.11.0): a row at once, gone when the prompt lands,
 * when the send fails, or after a timeout with a notice.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PENDING_TIMEOUT_MS, PendingPrompts, promptKey, type PendingPrompt } from '../src/native/pendingPrompts';
import type { Turn } from '../src/native/conversation';

function turn(id: string, prompt: string, steers: string[] = []): Turn {
	return { id, prompt, entries: steers.map((text) => ({ kind: 'steer' as const, text })), headings: [] };
}

function setup() {
	const timedOut: PendingPrompt[] = [];
	let changes = 0;
	const pending = new PendingPrompts({
		onChange: () => {
			changes++;
		},
		onTimeout: (prompt) => timedOut.push(prompt),
	});
	return { pending, timedOut, changes: () => changes };
}

const texts = (pending: PendingPrompts): string[] => pending.rows.map((row) => row.text);

describe('PendingPrompts', () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('shows a prompt at once, sending, then sent', () => {
		const { pending, changes } = setup();
		const handle = pending.add('Summarise the design', 0, [turn('t1', 'Earlier')]);
		expect(handle).not.toBeNull();
		expect(pending.rows).toEqual([{ id: 1, text: 'Summarise the design', images: 0, sending: true }]);
		handle?.sent();
		expect(pending.rows[0]?.sending).toBe(false);
		expect(changes()).toBe(2);
	});

	it('goes when its own turn lands, not on a turn that was there already', () => {
		const { pending } = setup();
		const before = [turn('t1', 'Summarise the design')];
		pending.add('Summarise the design', 0, before)?.sent();
		// The same words in a turn drawn before the send are not this prompt.
		pending.settle(before, []);
		expect(texts(pending)).toEqual(['Summarise the design']);

		pending.settle([...before, turn('t2', 'Summarise  the design\n')], []);
		expect(pending.rows).toEqual([]);
	});

	it('lands while its request is still out, and stays gone when the request answers', () => {
		const { pending } = setup();
		const handle = pending.add('Fix the test', 0, []);
		pending.settle([turn('t1', 'Fix the test')], []);
		expect(pending.rows).toEqual([]);
		handle?.sent();
		vi.advanceTimersByTime(PENDING_TIMEOUT_MS * 2);
		expect(pending.rows).toEqual([]);
	});

	it('matches a steer in the running turn and a prompt Claude holds', () => {
		const { pending } = setup();
		const running = turn('t1', 'Start', ['First steer']);
		pending.add('Second steer', 0, [running])?.sent();
		pending.add('Held one', 0, [running])?.sent();
		pending.settle([turn('t1', 'Start', ['First steer', 'Second steer'])], ['Held one']);
		expect(pending.rows).toEqual([]);
	});

	it('does not take an earlier steer with the same words for the new one', () => {
		const { pending } = setup();
		const running = turn('t1', 'Start', ['again']);
		pending.add('again', 0, [running])?.sent();
		pending.settle([running], []);
		expect(texts(pending)).toEqual(['again']);
	});

	it('ignores pasted image stand-ins and whitespace', () => {
		expect(promptKey('[Image #1] look at\nthis ')).toBe(promptKey('look at this'));
		const { pending } = setup();
		pending.add('look at this', 1, [])?.sent();
		pending.settle([turn('t1', '[Image #1] look at\nthis')], []);
		expect(pending.rows).toEqual([]);
	});

	it('settles the oldest sent row with a new turn whose words match none', () => {
		const { pending } = setup();
		pending.add('first', 0, [])?.sent();
		pending.add('second', 0, [])?.sent();
		pending.settle([turn('t1', 'something the format wrote instead')], []);
		expect(texts(pending)).toEqual(['second']);
		// That turn is spent: it settles nothing more.
		pending.settle([turn('t1', 'something the format wrote instead')], []);
		expect(texts(pending)).toEqual(['second']);
	});

	it('settles with a new turn that came with earlier turns loaded, and with none of the old ones', () => {
		const { pending, timedOut } = setup();
		const known = [turn('t3', 'Third'), turn('t4', 'Fourth')];
		pending.add('Summarise the design', 0, known)?.sent();
		pending.add('Next one', 0, known)?.sent();
		// Old turns above, one with the same words as a row and more turns than rows: none of them is a send.
		const older = [turn('t1', 'Summarise the design'), turn('t2', 'Second')];
		pending.earlier([...older, ...known], []);
		expect(texts(pending)).toEqual(['Summarise the design', 'Next one']);
		// The read that loaded them caught up past the end: the new turn settles its row.
		pending.earlier([...older, ...known, turn('t5', 'Summarise the design')], []);
		expect(texts(pending)).toEqual(['Next one']);
		// Known now: the next settle does not take it again for the other row.
		pending.settle([...older, ...known, turn('t5', 'Summarise the design')], []);
		expect(texts(pending)).toEqual(['Next one']);
		vi.advanceTimersByTime(PENDING_TIMEOUT_MS);
		expect(timedOut.map((prompt) => prompt.text)).toEqual(['Next one']);
	});

	it('matches another session by the words alone', () => {
		const { pending } = setup();
		pending.add('mine', 0, [])?.sent();
		pending.settle([turn('o1', 'old prompt of a resumed session')], [], false);
		expect(texts(pending)).toEqual(['mine']);
		pending.settle([turn('o1', 'old prompt of a resumed session'), turn('o2', 'mine')], [], false);
		expect(pending.rows).toEqual([]);
	});

	it('goes when the send fails', () => {
		const { pending, timedOut } = setup();
		const handle = pending.add('Fix the test', 0, []);
		handle?.failed();
		expect(pending.rows).toEqual([]);
		vi.advanceTimersByTime(PENDING_TIMEOUT_MS * 2);
		expect(timedOut).toEqual([]);
	});

	it('goes with a timeout when nothing lands, counted from when it was sent', () => {
		const { pending, timedOut } = setup();
		const handle = pending.add('Fix the test', 0, []);
		vi.advanceTimersByTime(PENDING_TIMEOUT_MS * 2);
		// Still out: a slow request is not a prompt that went missing.
		expect(texts(pending)).toEqual(['Fix the test']);
		handle?.sent();
		vi.advanceTimersByTime(PENDING_TIMEOUT_MS - 1);
		expect(texts(pending)).toEqual(['Fix the test']);
		vi.advanceTimersByTime(1);
		expect(pending.rows).toEqual([]);
		expect(timedOut.map((prompt) => prompt.text)).toEqual(['Fix the test']);
	});

	it('gives a command no row', () => {
		const { pending, changes } = setup();
		expect(pending.add('/compact', 0, [])).toBeNull();
		expect(pending.add('  /model sonnet', 0, [])).toBeNull();
		expect(pending.rows).toEqual([]);
		expect(changes()).toBe(0);
	});

	it('drops every row and its timer on clear', () => {
		const { pending, timedOut } = setup();
		pending.add('one', 0, [])?.sent();
		pending.clear();
		expect(pending.rows).toEqual([]);
		vi.advanceTimersByTime(PENDING_TIMEOUT_MS * 2);
		expect(timedOut).toEqual([]);
	});
});
