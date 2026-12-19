/**
 * The answer of a turn (#206, ADR-0017): what read aloud reads. Here, with no
 * Obsidian, so a server that reads answers aloud for another device takes the
 * same rule from `src/packages/turns.ts`; `copyActions.ts` re-exports it.
 */

import type { TextEntry, Turn } from './conversation';

/**
 * The answer of a turn: its prose blocks after its last tool call. Narrower
 * than the reply (`replyMarkdown` in `copyActions.ts`): prose between tool
 * calls is the agent working, not answering. A turn with no tool call is all
 * answer; one that ends on a tool call has none yet.
 */
export function answerEntries(turn: Turn): TextEntry[] {
	let lastTool = -1;
	turn.entries.forEach((entry, index) => {
		if (entry.kind === 'tool') lastTool = index;
	});
	return turn.entries
		.slice(lastTool + 1)
		.filter((entry): entry is TextEntry => entry.kind === 'text' && entry.text.trim() !== '');
}

/** The answer of a turn as Markdown, its blocks a blank line apart; empty when there is none. */
export function answerMarkdown(turn: Turn): string {
	return answerEntries(turn)
		.map((entry) => entry.text.trim())
		.join('\n\n');
}
