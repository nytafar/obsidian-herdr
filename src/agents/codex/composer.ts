/**
 * Codex's composer, read off its TUI's visible screen as plain text: what a
 * rename typed into the terminal would be sent after (finding `agent-names`).
 * Measured on Codex 0.174.0 in Herdr Core (run n5, fixtures
 * `tests/fixtures/screens/codex-0.174.0/`): the composer is the last line
 * starting `›`, followed by the status line (`model · folder · thread name`)
 * and, on a fresh screen, the shortcuts hint. Empty, it shows a grey
 * suggestion (`› Ask Codex to do anything`); a draft is the text after `› `.
 *
 * A text read cannot tell the suggestion from the same words typed, so a
 * draft that reads exactly like one is taken for it, as for Claude on hc.
 * Anything else, a dialog's `› 1. Yes` row or a `/` popup included, is a
 * draft, and nothing is typed.
 *
 * Pure: no Node, no Obsidian.
 */

/**
 * The suggestions Codex draws in an empty composer: 0.174.0's two (from its
 * binary, the first measured), and the examples earlier versions rotated.
 */
export const CODEX_COMPOSER_PLACEHOLDERS: readonly string[] = [
	'Ask Codex to do anything',
	'Ask a follow-up question',
	'Explain this codebase',
	'Summarize recent commits',
	'Implement {feature}',
	'Find and fix a bug in @filename',
	'Write tests for @filename',
	'Improve documentation in @filename',
	'Run /review on my current changes',
	'Use /skills to list available skills',
];

const PROMPT = '›';

/** The status line under the composer: indented, with Codex's ` · ` between model, folder and name. */
const STATUS_LINE = /^ {2}\S.* · /;

/** What Codex's composer holds, or null when the screen shows no composer it can read. */
export function codexComposerInput(screen: string): 'empty' | 'placeholder' | 'draft' | null {
	const lines = screen
		.split('\n')
		.map((line) => line.replace(/\s+$/, ''))
		.filter((line) => line !== '');
	let at = -1;
	for (let i = lines.length - 1; i >= 0; i--) {
		if ((lines[i] ?? '').startsWith(PROMPT)) {
			at = i;
			break;
		}
	}
	if (at < 0) return null;
	// The status line right under it: anything between is the draft's next lines, or a popup.
	if (!STATUS_LINE.test(lines[at + 1] ?? '')) return 'draft';
	const text = (lines[at] ?? '').slice(PROMPT.length).trim();
	if (!text) return 'empty';
	return CODEX_COMPOSER_PLACEHOLDERS.includes(text) ? 'placeholder' : 'draft';
}
