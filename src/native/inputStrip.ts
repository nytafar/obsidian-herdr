/**
 * The input strip over the prompt box (spec 0.12.0, §10.1, §11.2, phase D1):
 * for an agent whose input has an owner (managed Codex), who has it when it
 * is not this window, and the way to take it here.
 *
 * - "The terminal has input.", "Another window has input." or "Cannot
 *   confirm who has input.", with **Take over here** (E6). While the pane's
 *   queue waits for the input, the button says how many of its rows go once
 *   it is taken: "Take over here (2 queued prompts will be sent)" (E7).
 * - What moved the input without this window asking (E10, §21.4) is said in
 *   place of the reason: "Something was typed in the terminal. The terminal
 *   has input now." A note while this window still has the input is a line
 *   alone, with nothing to take.
 * - Nothing while this window has the input, and for every other pane.
 *
 * What it draws is the local copy (`InputOwnership.state`), which is only
 * ever drawn from; the core decides every send (E1). Guidelines: no
 * `innerHTML`, no inline styles, every listener on a `Component`.
 */

import { Component } from 'obsidian';
import type { InputOwnership, InputState } from './agentControls';
import type { PaneQueue } from './promptQueue';

/** Who has the input, as the strip and the prompt box say it (§10.1). */
export const INPUT_TERMINAL = 'The terminal has input.';
export const INPUT_OTHER_WINDOW = 'Another window has input.';
export const INPUT_UNKNOWN = 'Cannot confirm who has input.';

/** What the strip says, and whether it offers to take the input; null for no strip. */
export function inputStripLine(state: InputState | null): { text: string; take: boolean } | null {
	if (!state) return null;
	if (state.owner === 'native' && state.mine) return state.note ? { text: state.note, take: false } : null;
	if (state.note) return { text: state.note, take: true };
	if (state.owner === 'terminal') return { text: INPUT_TERMINAL, take: true };
	if (state.owner === 'native') return { text: INPUT_OTHER_WINDOW, take: true };
	return { text: INPUT_UNKNOWN, take: true };
}

/** "Take over here", with the rows that go once it is taken (E7). */
export function takeOverLabel(queued: number): string {
	if (queued <= 0) return 'Take over here';
	return queued === 1 ? 'Take over here (1 queued prompt will be sent)' : `Take over here (${queued} queued prompts will be sent)`;
}

/** The rows of a paused queue that go by themselves once the input is here: not the failed ones. */
export function queuedToSend(queue: PaneQueue | null): number {
	if (!queue || queue.pausedReason === null) return 0;
	return queue.rows.filter((row) => row.error === null).length;
}

export interface InputStripOptions {
	/** The input ownership of the pane's runtime, or null for one with none. */
	input: () => InputOwnership | null;
	paneId: () => string;
	/** The pane's queue, for how many rows go once the input is taken. */
	queue: () => PaneQueue | null;
	/** How a failed take reaches the user. */
	notify: (message: string) => void;
}

export class InputStrip {
	private readonly el: HTMLElement;
	private drawn: Component | null = null;
	/** What the last draw showed, so an unchanged state draws nothing. */
	private shown = '';
	private taking = false;

	constructor(
		parentEl: HTMLElement,
		private readonly options: InputStripOptions,
	) {
		this.el = parentEl.createDiv({ cls: ['herdr-native-input-strip', 'herdr-native-sizer', 'herdr-is-hidden'] });
	}

	/** Draws the strip for the pane's input as the local copy has it now. */
	render(): void {
		const line = inputStripLine(this.options.input()?.state(this.options.paneId()) ?? null);
		const label = line?.take ? takeOverLabel(queuedToSend(this.options.queue())) : '';
		const shown = JSON.stringify([line, label, this.taking]);
		if (shown === this.shown) return;
		this.shown = shown;
		this.drawn?.unload();
		this.drawn = null;
		this.el.empty();
		this.el.toggleClass('herdr-is-hidden', line === null);
		if (!line) return;
		const component = new Component();
		component.load();
		this.drawn = component;
		this.el.createSpan({ cls: 'herdr-native-input-strip-text', text: line.text, attr: { role: 'status' } });
		if (!line.take) return;
		const buttonEl = this.el.createEl('button', { cls: 'herdr-native-input-strip-take', text: label });
		buttonEl.disabled = this.taking;
		component.registerDomEvent(buttonEl, 'click', () => {
			void this.take();
		});
	}

	/** E6: the input to this window, one versioned write in the core. */
	private async take(): Promise<void> {
		const input = this.options.input();
		if (!input || this.taking) return;
		this.taking = true;
		this.render();
		try {
			await input.take(this.options.paneId(), 'native');
		} catch (error) {
			this.options.notify(`Gjetr: could not take the input here. ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			this.taking = false;
			this.render();
		}
	}

	destroy(): void {
		this.drawn?.unload();
		this.drawn = null;
		this.el.remove();
	}
}
