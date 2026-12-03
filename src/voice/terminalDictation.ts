/**
 * Dictation into a terminal (issue #199): the same mic and recording bar as
 * the prompt box, on a terminal surface. The words so far show in the bar,
 * and the text is pasted into the program's input when the take is done.
 * Nothing is submitted. Works with every backend and every agent.
 *
 * Shared by both halves (ADR-0012): nothing here needs Node.
 */

import { Notice, type App } from 'obsidian';
import { voiceOf } from './service';
import { VoiceInput } from './voiceInput';

export interface TerminalDictationOptions {
	app: App;
	/** Pastes into the program's input; false when the terminal takes no input now. */
	paste(text: string): boolean;
	/** The terminal, for the dictation command; null while another surface is up. */
	focusRoot(): HTMLElement | null;
	focus?(): void;
}

export function terminalDictation(options: TerminalDictationOptions): VoiceInput {
	return new VoiceInput({
		voice: () => voiceOf(options.app),
		host: {
			insert: (text) => {
				if (options.paste(text)) return;
				void navigator.clipboard.writeText(text).then(
					() => new Notice('The terminal takes no input now. The dictated text is on the clipboard.'),
					() => new Notice(`The terminal takes no input now. The dictated text:\n\n${text}`, 0),
				);
			},
			...(options.focus ? { focus: () => options.focus?.() } : {}),
		},
		stopLabel: 'Stop and put the text in the terminal',
		destination: () => ({ kind: 'prompt' }),
		focusRoot: () => options.focusRoot(),
	});
}

/** Text as a program takes it when pasted: bracketed where it asks for that, else on one line, so no line break submits it. */
export function pasteBytes(text: string, bracketed: boolean): string {
	// eslint-disable-next-line no-control-regex -- control characters are what must not reach the program
	const clean = text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '');
	return bracketed ? `\u001b[200~${clean}\u001b[201~` : clean.replace(/\s*\n\s*/g, ' ');
}
