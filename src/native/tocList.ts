/**
 * The table of contents' list (#100, #118): a session's turns, each turn's
 * headings nested beneath it, and the line about the turns not loaded
 * (#152). Drawn by the desktop sidebar (`./tocView.ts`) and the mobile
 * modal (`../mobile/tocModal.ts`), which differ only in what a click
 * scrolls and where the list sits.
 *
 * Only `obsidian`'s `Component` and the model's state: nothing here may
 * pull the desktop views in, since the mobile half loads it too.
 */

import type { Component } from 'obsidian';
import { earlierTurnCount, earlierUnread, type Turn } from './conversation';
import { EarlierTurnsBar } from './earlierTurns';
import type { SessionModelView } from './sessionModel';

export interface TocListOptions {
	/** The model whose turns are listed. */
	model: SessionModelView;
	/** Owns the rows' listeners: the caller unloads it before the next draw. */
	component: Component;
	/** A row was chosen: the turn, and the heading's place in it for a heading row. */
	onActivate(turnId: string, heading?: number): void;
}

/** Draws the list into `listEl`, which the caller has emptied. */
export function drawTocList(listEl: HTMLElement, options: TocListOptions): void {
	const { model } = options;
	const turns = model.state.turns;
	// The turns the model does not hold, ahead of the ones it does (#152).
	const earlier = earlierTurnCount(model.state);
	const unread = earlierUnread(model.state);
	if (earlier > 0 || unread) {
		new EarlierTurnsBar(listEl, {
			component: options.component,
			onLoad: () => model.loadEarlier?.(),
			cls: 'herdr-toc-earlier',
		}).update(earlier, model.loadingEarlier ?? false, unread);
	}
	if (turns.length === 0 && earlier === 0 && !unread) {
		listEl.createDiv({ cls: 'herdr-toc-empty', text: 'Nothing in this session yet.' });
		return;
	}
	for (const turn of turns) drawTurn(listEl, turn, options);
}

/** One turn: its prompt, then the headings of its prose, nested under it. */
function drawTurn(listEl: HTMLElement, turn: Turn, options: TocListOptions): void {
	// A turn nobody prompted — what a compaction or the runtime's notices
	// open before the first prompt (#130, #133) — has no row of its own;
	// its headings, if it has any, still do.
	const label = turnLabel(turn);
	if (!label && turn.headings.length === 0) return;
	const turnEl = listEl.createDiv({ cls: 'herdr-toc-turn' });
	if (label) drawRow(turnEl, ['herdr-toc-item', 'herdr-toc-prompt'], label, options, turn.id);
	turn.headings.forEach((heading, index) => {
		drawRow(
			turnEl,
			['herdr-toc-item', 'herdr-toc-heading', `mod-level-${heading.level}`],
			heading.text,
			options,
			turn.id,
			// The heading's place in *this turn*, which is how the surface
			// addresses it (#118), not its place in the whole list.
			index,
		);
	});
}

/**
 * One clickable line. A prompt row scrolls to its turn; a heading row
 * scrolls to the heading itself (#118), by its place in the turn, which the
 * surface pairs with the elements it marked after Obsidian rendered them.
 *
 * A button in everything but tag: `role` and `tabindex` put it in the tab
 * order and tell a screen reader what it is, and enter and space activate
 * it, which is what a real button would have done for free. The tag stays a
 * `div` because the row is a truncated line of text, not a control, and a
 * `button` would need its own rules to stop being one (Obsidian
 * guidelines: no inline styles, keyboard and screen reader support).
 */
function drawRow(
	parentEl: HTMLElement,
	cls: string[],
	text: string,
	options: TocListOptions,
	turnId: string,
	heading?: number,
): void {
	const rowEl = parentEl.createDiv({ cls, text, attr: { role: 'button', tabindex: '0' } });
	options.component.registerDomEvent(rowEl, 'click', () => options.onActivate(turnId, heading));
	options.component.registerDomEvent(rowEl, 'keydown', (event: KeyboardEvent) => {
		if (event.key !== 'Enter' && event.key !== ' ') return;
		// Space would scroll the list under the reader otherwise.
		event.preventDefault();
		options.onActivate(turnId, heading);
	});
}

/**
 * What a turn's row says: its prompt's first line, for a bash-mode command
 * the command (#133), or for a prompt that was only a picture, that it was
 * one (#129). Empty for a turn nobody prompted.
 */
export function turnLabel(turn: Turn): string {
	const line = firstLine(turn.prompt);
	if (line) return line;
	const first = turn.entries[0];
	if (first?.kind === 'shell') return `! ${first.command}`;
	return first?.kind === 'image' ? 'Image' : '';
}

/** A prompt's first line, which is all a one-line row can say. */
function firstLine(text: string): string {
	return (text.split('\n', 1)[0] ?? '').trim();
}
