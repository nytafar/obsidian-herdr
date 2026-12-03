/**
 * Dictation into a terminal (issue #199): the same mic and recording bar as
 * the prompt box, on a terminal surface. The words so far show in the bar,
 * and the text is pasted into the program's input when the take is done.
 * Nothing is submitted. Works with every backend and every agent.
 *
 * The text belongs to the pane the take started in. Where that pane is no
 * longer behind the surface, or takes no input, the text goes to the
 * clipboard with a notice, never into another agent's input.
 *
 * Shared by both halves (ADR-0012): nothing here needs Node.
 */

import { Notice, type App } from 'obsidian';
import { voiceOf } from './service';
import { VoiceInput } from './voiceInput';

export interface TerminalDictationOptions {
	app: App;
	/** What the terminal shows now: its pane and endpoint. */
	target(): string;
	/** Pastes into the program's input; false when the terminal takes no input now. */
	paste(text: string): boolean;
	/** The terminal, for the dictation command; null while another surface is up. */
	focusRoot(): HTMLElement | null;
}

export interface TerminalDictation {
	input: VoiceInput;
	/** The surface goes: a running take stops as Stop would, and its text goes to the clipboard. */
	leave(): void;
}

/** The text has nowhere to land. */
function toClipboard(text: string): void {
	const shown = (): Notice => new Notice(`The dictated text did not reach its terminal:\n\n${text}`, 0);
	navigator.clipboard.writeText(text).then(() => new Notice('The dictated text did not reach its terminal. It is on the clipboard.', 10_000), shown);
}

export function terminalDictation(options: TerminalDictationOptions): TerminalDictation {
	let target = '';
	let left = false;
	const input = new VoiceInput({
		voice: () => voiceOf(options.app),
		host: {
			insert: (text) => {
				if (left || options.target() !== target || !options.paste(text)) toClipboard(text);
			},
		},
		stopLabel: 'Stop and put the text in the terminal',
		destination: () => ({ kind: 'prompt' }),
		focusRoot: () => (left ? null : options.focusRoot()),
	});
	input.controller.subscribe((state) => {
		if (state.phase === 'starting') target = options.target();
	});
	return {
		input,
		leave: () => {
			if (left) return;
			left = true;
			const { controller } = input;
			const { phase } = controller.state;
			if (phase !== 'recording' && phase !== 'held' && phase !== 'transcribing') {
				input.destroy();
				return;
			}
			controller.subscribe((state) => {
				if (controller.busy && state.phase !== 'failed') return;
				if (state.phase === 'failed') new Notice(`The dictation was lost when its terminal closed: ${state.message}`, 0);
				// After the result has been heard.
				void Promise.resolve().then(() => input.destroy());
			});
			void controller.stop('insert');
		},
	};
}

/** Text as a program takes it when pasted: bracketed where it asks for that, else on one line, so no line break submits it. */
export function pasteBytes(text: string, bracketed: boolean): string {
	// eslint-disable-next-line no-control-regex -- control characters are what must not reach the program
	const clean = text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '');
	return bracketed ? `\u001b[200~${clean}\u001b[201~` : clean.replace(/\s*\n\s*/g, ' ');
}
