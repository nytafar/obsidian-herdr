/**
 * Whether the phone's soft keyboard is up, as a class on the session tab.
 *
 * While it is, Obsidian takes its navigation bar out of the page, and the tab
 * keeps no room for the bar (styles.css, `herdr-is-keyboard-up`). Obsidian
 * keeps that state in `Platform.mobileSoftKeyboardVisible`, which is not in
 * its typings, and flips it on the Capacitor keyboard's `keyboardWillShow`
 * and `keyboardWillHide` window events, on which it also takes the bar out and
 * puts it back. The tab follows the same two events.
 *
 * A class the plugin sets rather than `:has(> .mobile-navbar)`, which
 * Obsidian's community review flags.
 */

import { Platform } from 'obsidian';

export const KEYBOARD_UP_CLASS = 'herdr-is-keyboard-up';

/** Obsidian's own flag; false where it has none (desktop, or a build without it). */
export function softKeyboardVisible(): boolean {
	return (Platform as { mobileSoftKeyboardVisible?: unknown }).mobileSoftKeyboardVisible === true;
}

/** What {@link followSoftKeyboard} listens on: the tab's window. */
export interface KeyboardEvents {
	addEventListener(type: string, listener: () => void): void;
	removeEventListener(type: string, listener: () => void): void;
}

/**
 * Keeps {@link KEYBOARD_UP_CLASS} on `el` while the soft keyboard is up, from
 * `visible` now. Returns what stops it.
 */
export function followSoftKeyboard(
	el: Pick<HTMLElement, 'toggleClass'>,
	win: KeyboardEvents,
	visible: boolean = softKeyboardVisible(),
): () => void {
	el.toggleClass(KEYBOARD_UP_CLASS, visible);
	const up = (): void => el.toggleClass(KEYBOARD_UP_CLASS, true);
	const down = (): void => el.toggleClass(KEYBOARD_UP_CLASS, false);
	win.addEventListener('keyboardWillShow', up);
	win.addEventListener('keyboardWillHide', down);
	return () => {
		win.removeEventListener('keyboardWillShow', up);
		win.removeEventListener('keyboardWillHide', down);
	};
}
