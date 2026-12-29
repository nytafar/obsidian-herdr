/** When the empty rounded prompt box folds (`src/native/boxFold.ts`): what counts as using it, and as going elsewhere. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BoxFold, LET_GO_MS } from '../src/native/boxFold';

/** A box, and a user of it: a press, where the focus goes with it, and what is drawn. */
function boxFold() {
	const state = { focused: false, enabled: true };
	const draws: boolean[] = [];
	const fold = new BoxFold({ enabled: () => state.enabled, focused: () => state.focused, draw: (folded) => draws.push(folded) });
	fold.sync();
	const focus = (typing = true): void => {
		state.focused = true;
		fold.entered(typing);
	};
	const blur = (away = false): void => {
		state.focused = false;
		fold.left(away);
	};
	return {
		fold,
		state,
		draws,
		focus,
		blur,
		/** The text area pressed: the focus comes with it. */
		open: () => {
			fold.pressed(true);
			focus();
			fold.released(false);
		},
		press: (inside: boolean, takesFocus = false, scrolled = false) => {
			fold.pressed(inside);
			fold.released(scrolled);
			if (takesFocus) blur();
		},
		later: (ms = LET_GO_MS) => vi.advanceTimersByTime(ms),
	};
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe('the empty prompt box', () => {
	it('is folded until the text area is focused, and again after a press elsewhere', () => {
		const box = boxFold();
		expect(box.fold.folded).toBe(true);
		box.open();
		expect(box.fold.folded).toBe(false);
		box.press(false, true);
		expect(box.fold.folded).toBe(false);
		box.later();
		expect(box.draws).toEqual([true, false, true]);
	});

	it.each([
		['Send, a picker or a menu that takes the focus', (box: ReturnType<typeof boxFold>) => box.press(true, true)],
		['a menu opened, read for a while and picked from', (box: ReturnType<typeof boxFold>) => (box.press(true, true), box.later(5000), box.press(true))],
		['iOS taking the focus a while after the press', (box: ReturnType<typeof boxFold>) => (box.press(true), box.later(300), box.blur())],
		['another window or app', (box: ReturnType<typeof boxFold>) => box.blur(true)],
		['a scroll of the conversation', (box: ReturnType<typeof boxFold>) => box.press(false, false, true)],
		['a press elsewhere that leaves the focus where it is', (box: ReturnType<typeof boxFold>) => box.press(false)],
		['the focus gone and back at once', (box: ReturnType<typeof boxFold>) => (box.later(1000), box.blur(), box.later(50), box.focus())],
	])('stays open through %s', (_what, act) => {
		const box = boxFold();
		box.open();
		act(box);
		box.later(5000);
		expect(box.fold.folded).toBe(false);
	});

	it('folds after a press elsewhere also when a button had taken the focus before', () => {
		const box = boxFold();
		box.open();
		box.press(true, true);
		box.later(5000);
		box.press(false);
		box.later();
		expect(box.fold.folded).toBe(true);
	});

	it('folds when the keyboard is put away or a key moves the focus out', () => {
		const box = boxFold();
		box.open();
		box.later(1000);
		box.blur();
		box.later();
		expect(box.fold.folded).toBe(true);
	});

	it('never moves under a press: not on a control of the folded box, and not before a press elsewhere is over', () => {
		const box = boxFold();
		// A mouse press on a button gives it the focus.
		box.fold.pressed(true);
		box.focus(false);
		box.fold.released(false);
		box.later(5000);
		expect(box.draws).toEqual([true]);
		// A tap does once the finger is up.
		box.press(true);
		box.focus(false);
		box.later(5000);
		expect(box.draws).toEqual([true]);

		box.open();
		box.fold.pressed(false);
		box.blur();
		box.later(5000);
		expect(box.fold.folded).toBe(false);
		box.fold.released(false);
		box.later();
		expect(box.fold.folded).toBe(true);
	});

	it('still folds when the keyboard was put away just before a scroll', () => {
		const box = boxFold();
		box.open();
		box.later(1000);
		box.blur();
		box.press(false, false, true);
		box.later();
		expect(box.fold.folded).toBe(true);
	});

	it('opens for a key that moves the focus to one of its controls', () => {
		const box = boxFold();
		box.focus(false);
		expect(box.fold.folded).toBe(false);
	});

	it('is open with something in it or kept open, and at once folded when neither, if not in use', () => {
		const box = boxFold();
		box.fold.setEmpty(false);
		box.fold.keep(true);
		box.fold.setEmpty(true);
		expect(box.fold.folded).toBe(false);
		box.fold.keep(false);
		expect(box.draws).toEqual([true, false, true]);
	});

	it('starts anew after the waiting card stood in for it', () => {
		const box = boxFold();
		box.open();
		box.fold.cover(true);
		box.blur(true);
		expect(box.fold.folded).toBe(false);
		box.fold.cover(false);
		expect(box.fold.folded).toBe(true);
	});

	it('never folds with the setting off', () => {
		const box = boxFold();
		box.state.enabled = false;
		box.fold.sync();
		expect(box.fold.folded).toBe(false);
		box.open();
		box.press(false, true);
		box.later();
		expect(box.draws).toEqual([true, false]);
	});
});
