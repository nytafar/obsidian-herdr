/**
 * A long prompt drawn folded: its first lines, a fade, and "Show full prompt".
 *
 * A pasted brief or log is screens of text on a phone, between the reader and
 * the answer they came for. The prompt is the user's own text, so its head is
 * enough to know which turn this is; the rest is one tap away, and the reader's
 * choice is kept per turn in the view's `FoldMemory`.
 *
 * Which prompts fold is decided from the text, so a prompt is drawn the same
 * on every width; whether the fold cuts anything is the drawing's to say, and
 * where it cuts nothing the button does not show (`TurnRenderer`).
 */

/** Lines a prompt may have before it folds; a folded prompt shows this many. */
export const PROMPT_FOLD_LINES = 12;

/** Characters a prompt may have before it folds, whatever its line breaks. */
export const PROMPT_FOLD_CHARS = 900;

/**
 * The name the prompt's fold is kept under in a turn's `FoldMemory` share.
 * Item names always hold a `:` or a `#` (`./itemKeys.ts`), so this is no item's.
 */
export const PROMPT_FOLD_KEY = 'prompt';

/** What the fold's button says, folded and unfolded. */
export const SHOW_FULL_PROMPT = 'Show full prompt';
export const SHOW_LESS = 'Show less';

/** Whether a prompt is long enough to be drawn folded. */
export function foldsPrompt(prompt: string): boolean {
	const text = prompt.trim();
	if (text === '') return false;
	return text.length > PROMPT_FOLD_CHARS || text.split('\n').length > PROMPT_FOLD_LINES;
}
