/**
 * The session tab's soft keyboard class (`src/mobile/softKeyboard.ts`), which
 * stands in for `:has(> .mobile-navbar)` in styles.css: it follows the
 * Capacitor keyboard's window events, on which Obsidian also takes its
 * navigation bar out of the page and puts it back.
 */
import { describe, expect, it } from 'vitest';
import { FakeElement } from './fixtures/dom';
import { followSoftKeyboard, KEYBOARD_UP_CLASS, softKeyboardVisible } from '../src/mobile/softKeyboard';

describe('the session tab’s soft keyboard class', () => {
	it('starts from Obsidian’s flag, then follows the keyboard’s show and hide', () => {
		const tab = new FakeElement('div');
		const win = new FakeElement('div');
		const stop = followSoftKeyboard(tab, win, true);
		expect(tab.hasClass(KEYBOARD_UP_CLASS)).toBe(true);
		win.dispatch('keyboardWillHide');
		expect(tab.hasClass(KEYBOARD_UP_CLASS)).toBe(false);
		win.dispatch('keyboardWillShow');
		expect(tab.hasClass(KEYBOARD_UP_CLASS)).toBe(true);

		stop();
		win.dispatch('keyboardWillHide');
		expect(tab.hasClass(KEYBOARD_UP_CLASS)).toBe(true);
		expect(win.listeners).toEqual([]);
	});

	it('reads no keyboard where Obsidian keeps no flag', () => {
		expect(softKeyboardVisible()).toBe(false);
		const tab = new FakeElement('div');
		followSoftKeyboard(tab, new FakeElement('div'));
		expect(tab.hasClass(KEYBOARD_UP_CLASS)).toBe(false);
	});
});
