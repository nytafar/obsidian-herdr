/**
 * Where Claude's terminal takes what is typed: its main conversation, a
 * subagent's, or a window over both. Text sent to the terminal goes to
 * whatever it shows (measured 2026-12-29, 2.1.348): in a subagent's view the
 * subagent gets it, and `esc` stops the subagent; the background tasks window
 * takes it as keys, where `x` stops a task. So whoever types for the session
 * goes back to the main conversation first ({@link toMainView}).
 */

import type { ScreenAccess } from '../../native/screenAccess';

/** What the terminal shows, as far as typing goes. */
export type ClaudePlace =
	/** The main conversation, or a screen that shows no sign of another. */
	| 'main'
	/** A subagent's conversation. `selected`: the row of the agent list under the box that `enter` opens. */
	| { agent: true; selected: 'main' | 'other' | null }
	/** A window that only shows something (the tasks, one task): `esc` closes it. */
	| 'window';

const RULE = /^\s*─{20,}\s*$/;
/** A row of the agent list: whether it is selected, whether it is the one shown, its name. */
const ROW = /^\s*(❯\s*)?([●◯])\s+(\S.*)$/;
const CLOSES = /\besc to close$/;

/** Reads a terminal's text. Only what is under the last rule counts: above it is the conversation, which may show anything. */
export function claudePlace(text: string): ClaudePlace {
	const lines = text.split('\n').map((line) => line.trimEnd());
	let rule = -1;
	lines.forEach((line, index) => {
		if (RULE.test(line)) rule = index;
	});
	if (rule < 0) return 'main';
	const under = lines.slice(rule + 1).filter((line) => line !== '');
	if (CLOSES.test(under[under.length - 1] ?? '')) return 'window';
	const rows = under.flatMap((line) => {
		const row = ROW.exec(line);
		return row ? [{ selected: row[1] !== undefined, shown: row[2] === '●', name: row[3] ?? '' }] : [];
	});
	const main = rows[0];
	if (main?.name !== 'main' || main.shown || !rows.some((row) => row.shown)) return 'main';
	return { agent: true, selected: main.selected ? 'main' : rows.some((row) => row.selected) ? 'other' : null };
}

/** The most keys the way back takes: the list's rows, and the windows over them. */
const MAX_KEYS = 24;
/** How long one key has to show. */
const KEY_MS = 1500;
/** Keys in a row that show nothing before it gives up. */
const MAX_DEAD = 3;
const POLL_MS = 60;

/** Said when the way back did not work out. */
export const NOT_MAIN = 'The terminal shows a subagent or a window, and its main conversation did not come back. Open it there and try again.';

/**
 * Brings the terminal to its main conversation, a key at a time, each after
 * the screen showed what the last one did. Presses nothing on a screen that is
 * there already, and `enter` only on the list's own `main`. Throws
 * {@link NOT_MAIN} when it does not get there; then nothing may be typed.
 */
export async function toMainView(screen: Pick<ScreenAccess, 'read' | 'press'>, paneId: string, sleep: (ms: number) => Promise<void>): Promise<void> {
	let text = await screen.read(paneId);
	for (let keys = 0, dead = 0; keys < MAX_KEYS && dead < MAX_DEAD; keys++) {
		const place = claudePlace(text);
		if (place === 'main') return;
		const key = place === 'window' ? 'esc' : place.selected === 'main' ? 'enter' : place.selected === 'other' ? 'up' : 'down';
		await screen.press(paneId, key);
		// Until the part under the box moved: the conversation over it moves by itself.
		const was = typing(text);
		for (let waited = 0; waited < KEY_MS; waited += POLL_MS) {
			await sleep(POLL_MS);
			text = await screen.read(paneId);
			if (typing(text) !== was) break;
		}
		dead = typing(text) === was ? dead + 1 : 0;
	}
	throw new Error(NOT_MAIN);
}

/** What says where the keys go: the place, and the line that offers them. */
function typing(text: string): string {
	return JSON.stringify([claudePlace(text), /enter to view tasks/.test(text.slice(-2000)), text.split('\n').filter((line) => /^\s*❯/.test(line)).slice(-1)]);
}
