/**
 * Where a take's text lands in a note, and with which spaces (#204): pure
 * functions over offsets and strings, shared by the editor
 * (`./noteEditor.ts`) and the landing through `Vault.process` for a note
 * whose editor let go of the take.
 *
 * - **A selection** is replaced by the take (or, with the setting, the text
 *   goes after it). Edited inside during the take, nothing is replaced and
 *   the text goes after it.
 * - **A caret the user placed:** at the caret.
 * - **No placed caret** (the caret is at the very start and the editor
 *   never had focus): at the end of the note, as a new paragraph.
 *
 * Spacing ({@link spaced}): the transcript is trimmed; a space goes before
 * it unless it starts a line or follows whitespace or an opening bracket or
 * quote, and after it when a letter or digit follows. Nothing else changes:
 * no casing, no punctuation, no Markdown continuation.
 *
 * Shared by both halves: string handling only, no CodeMirror.
 */

/** What a selection at the start of a take becomes: replaced by the take, or kept with the take after it. */
export type NoteSelectionMode = 'replace' | 'after';

/** Where a take lands, fixed when it starts and mapped through every edit after. */
export interface NotePlace {
	from: number;
	to: number;
	/** The take replaces `from`–`to` (a selection). */
	replace: boolean;
	/** The take goes at the end of the note as a new paragraph: no caret was placed. */
	append: boolean;
	/** The selection was edited inside during the take: nothing is replaced, the text goes after it. */
	edited: boolean;
}

/** The editor's selection when a take starts, and whether the user placed it. */
export interface StartSelection {
	from: number;
	to: number;
	/** The editor has focus, or had it in this tab: its caret is the user's. */
	focused: boolean;
}

/** Brackets and quotes after which a take's text starts without a space. */
const OPENERS = '([{<«‹„‚“‘¿¡';
/** Quotes that open when they follow whitespace or start a line, and close otherwise. */
const EITHER_QUOTES = '"\'`*_';

/** The place a take starts at, from the selection and the setting. */
export function placeFor(docLength: number, selection: StartSelection, mode: NoteSelectionMode): NotePlace {
	const { from, to } = selection;
	if (from === to && from === 0 && !selection.focused && docLength > 0) {
		return { from: docLength, to: docLength, replace: false, append: true, edited: false };
	}
	if (from < to && mode === 'replace') return { from, to, replace: true, append: false, edited: false };
	return { from: to, to, replace: false, append: false, edited: false };
}

/** Whether a take's text that follows `before` needs a space first. */
function needsLeadingSpace(before: string): boolean {
	const last = before.slice(-1);
	if (last === '' || /\s/.test(last)) return false;
	if (OPENERS.includes(last)) return false;
	if (EITHER_QUOTES.includes(last)) {
		const prior = before.slice(-2, -1);
		return !(prior === '' || /\s/.test(prior) || OPENERS.includes(prior));
	}
	return true;
}

/**
 * The transcript with the spaces it needs: `before` is the text just before
 * the landing place (two characters are enough), `after` the character just
 * after it ('' at the end of the note). Empty for a transcript of only
 * whitespace.
 */
export function spaced(before: string, text: string, after: string): string {
	const words = text.trim();
	if (words === '') return '';
	const lead = needsLeadingSpace(before) ? ' ' : '';
	const trail = /^[\p{L}\p{N}]/u.test(after) ? ' ' : '';
	return lead + words + trail;
}

/** What goes before a new paragraph at the end of a note that ends with `tail`. */
export function paragraphBreak(tail: string): string {
	if (tail === '' || tail.endsWith('\n\n')) return '';
	return tail.endsWith('\n') ? '\n' : '\n\n';
}

/** One change that lands a take: replace `from`–`to` with `insert`; the take's own text ends at `end`. */
export interface Landing {
	from: number;
	to: number;
	insert: string;
	/** Where the inserted text ends, for the caret. */
	end: number;
}

/**
 * The change that lands `text` at `place` in a note whose text `slice`
 * reads (`slice(from, to)`, clamped by the caller to the note's length).
 * Null for a transcript of only whitespace.
 */
export function landingAt(slice: (from: number, to: number) => string, length: number, place: NotePlace, text: string): Landing | null {
	if (text.trim() === '') return null;
	if (place.append) {
		const tail = slice(Math.max(0, length - 2), length);
		const insert = paragraphBreak(tail) + text.trim();
		return { from: length, to: length, insert, end: length + insert.length };
	}
	const replacing = place.replace && !place.edited && place.from < place.to;
	const from = replacing ? place.from : place.to;
	const to = place.to;
	const insert = spaced(slice(Math.max(0, from - 2), from), text, slice(to, Math.min(length, to + 1)));
	// The caret goes after the words, before a space added for the word that follows.
	const trail = insert.endsWith(' ') ? 1 : 0;
	return { from, to, insert, end: from + insert.length - trail };
}

/** Lands `text` in a string: what `Vault.process` writes, and what the editor's landing is checked against. */
export function landInString(current: string, place: NotePlace, text: string): string {
	const landing = landingAt((from, to) => current.slice(from, to), current.length, place, text);
	if (!landing) return current;
	return current.slice(0, landing.from) + landing.insert + current.slice(landing.to);
}

/**
 * A take that ended after its editor let go of it (the tab opened another
 * note, or closed), landed through `Vault.process`: at its place when the
 * note's text is what it was when the editor let go, otherwise as a new
 * paragraph at the end, since the place cannot be trusted.
 */
export function landInFile(current: string, remembered: string, place: NotePlace, text: string): string {
	if (current === remembered) return landInString(current, place, text);
	return landInString(current, { from: current.length, to: current.length, replace: false, append: true, edited: false }, text);
}
