/**
 * Dictation into a note's editor (#204), on a real CodeMirror
 * `EditorState`: the landing place through edits before, at and after it
 * and through a replacement that covers it; the landing transaction and its
 * undo, one step, or two with a final text stage; the selection rules; the
 * spacing; and landing through `Vault.process` when the note's text is
 * unchanged and when it is not.
 */

import { describe, expect, it } from 'vitest';
import { Compartment, EditorSelection, EditorState, StateEffect, type TransactionSpec } from '@codemirror/state';
import { history, redo, undo } from '@codemirror/commands';
import { landTake, setLive, takeExtension, takeOf, takeDecorations } from '../src/voice/noteEditor';
import { landInFile, landInString, paragraphBreak, placeFor, spaced, type NotePlace, type NoteSelectionMode } from '../src/voice/noteLanding';

/** An editor's state with history, and the take started the way `NoteTake` starts it. */
function editor(doc: string, selection: { anchor: number; head?: number }, options: { focused?: boolean; mode?: NoteSelectionMode } = {}) {
	let state = EditorState.create({ doc, selection: EditorSelection.single(selection.anchor, selection.head ?? selection.anchor), extensions: [history()] });
	const compartment = new Compartment();
	const main = state.selection.main;
	const place = placeFor(state.doc.length, { from: main.from, to: main.to, focused: options.focused ?? true }, options.mode ?? 'replace');
	state = state.update({ effects: StateEffect.appendConfig.of(compartment.of(takeExtension(place))) }).state;
	const box = {
		get state() {
			return state;
		},
		apply(spec: TransactionSpec): EditorState {
			state = state.update(spec).state;
			return state;
		},
		/** The user types `insert` over `from`–`to`. */
		type(from: number, to: number, insert: string): void {
			state = state.update({ changes: { from, to, insert }, userEvent: 'input.type' }).state;
		},
		land(text: string, raw?: string): void {
			landTake(state, text, raw, [compartment.reconfigure([])], (spec) => box.apply(spec));
		},
		undo(): void {
			undo({ state, dispatch: (tr) => void (state = tr.state) });
		},
		redo(): void {
			redo({ state, dispatch: (tr) => void (state = tr.state) });
		},
		get text(): string {
			return state.doc.toString();
		},
		get place(): NotePlace | undefined {
			return takeOf(state)?.place;
		},
		compartment,
	};
	return box;
}

describe('the spacing around a take', () => {
	it('trims the transcript and adds a space before it only where one is needed', () => {
		expect(spaced('', '  hei  ', '')).toBe('hei');
		expect(spaced('ord', 'hei', '')).toBe(' hei');
		expect(spaced('d ', 'hei', '')).toBe('hei');
		expect(spaced('\n', 'hei', '')).toBe('hei');
		expect(spaced('a(', 'hei', '')).toBe('hei');
		expect(spaced('«', 'hei', '')).toBe('hei');
		expect(spaced(' "', 'hei', '')).toBe('hei');
		// A quote that closes: the take is a new word after it.
		expect(spaced('o"', 'hei', '')).toBe(' hei');
	});

	it('adds a space after it when a letter or digit follows, and nothing else', () => {
		expect(spaced(' ', 'hei', 'b')).toBe('hei ');
		expect(spaced(' ', 'hei', '7')).toBe('hei ');
		expect(spaced(' ', 'hei', 'æ')).toBe('hei ');
		expect(spaced(' ', 'hei', '.')).toBe('hei');
		expect(spaced(' ', 'hei', ' ')).toBe('hei');
		expect(spaced(' ', 'hei', '\n')).toBe('hei');
		// No casing, punctuation or Markdown is added.
		expect(spaced('- ', 'første punkt', '')).toBe('første punkt');
		expect(spaced(' ', '   ', 'a')).toBe('');
	});

	it('starts a new paragraph at the end of a note', () => {
		expect(paragraphBreak('')).toBe('');
		expect(paragraphBreak('ab')).toBe('\n\n');
		expect(paragraphBreak('b\n')).toBe('\n');
		expect(paragraphBreak('\n\n')).toBe('');
	});
});

describe('where a take lands', () => {
	it('replaces a selection, and one undo gives it back', () => {
		const box = editor('Det var en fin dag.', { anchor: 11, head: 14 });
		box.land('regnfull');
		expect(box.text).toBe('Det var en regnfull dag.');
		box.undo();
		expect(box.text).toBe('Det var en fin dag.');
		box.redo();
		expect(box.text).toBe('Det var en regnfull dag.');
	});

	it('goes after a selection with the setting set so', () => {
		const box = editor('Det var en fin dag.', { anchor: 11, head: 14 }, { mode: 'after' });
		box.land('og varm');
		expect(box.text).toBe('Det var en fin og varm dag.');
	});

	it('replaces nothing when the selection was edited inside during the take, and goes after it', () => {
		const box = editor('Det var en fin dag.', { anchor: 11, head: 14 });
		box.type(12, 12, 'e');
		box.land('og varm');
		expect(box.text).toBe('Det var en fein og varm dag.');
	});

	it('goes at a placed caret, with the spaces it needs', () => {
		const box = editor('Første.Tredje', { anchor: 7 });
		box.land('Andre.');
		expect(box.text).toBe('Første. Andre. Tredje');
	});

	it('goes at the end as a new paragraph when no caret was placed', () => {
		const box = editor('---\ntags: x\n---\nTekst', { anchor: 0 }, { focused: false });
		box.land('Ny tanke.');
		expect(box.text).toBe('---\ntags: x\n---\nTekst\n\nNy tanke.');
	});

	it('takes a caret at the very start the user placed there as theirs', () => {
		const box = editor('Tekst', { anchor: 0 }, { focused: true });
		box.land('Før');
		expect(box.text).toBe('Før Tekst');
	});

	it('moves a caret still at the place to after the text, and leaves one the user moved', () => {
		const box = editor('a b', { anchor: 1 });
		box.land('hei');
		expect(box.state.selection.main.head).toBe(5);
		const moved = editor('a b', { anchor: 1 });
		moved.apply({ selection: { anchor: 3 } });
		moved.land('hei');
		expect(moved.text).toBe('a hei b');
		expect(moved.state.selection.main.head).toBe(7);
	});

	it('lands nothing for a transcript of only whitespace, and still lets the editor go', () => {
		const box = editor('a', { anchor: 1 });
		box.land('   ');
		expect(box.text).toBe('a');
		expect(box.place).toBeUndefined();
	});
});

describe('the landing place through edits', () => {
	it('moves with text typed before it, stays for text typed after it', () => {
		const box = editor('aaa bbb', { anchor: 4 });
		box.type(0, 0, 'xx');
		expect(box.place?.from).toBe(6);
		box.type(9, 9, 'yy');
		expect(box.place?.from).toBe(6);
		box.land('ny');
		expect(box.text).toBe('xxaaa ny bbbyy');
	});

	it('keeps text typed at the place itself before the take', () => {
		const box = editor('Hei ', { anchor: 4 });
		box.type(4, 4, 'du');
		box.type(6, 6, ',');
		box.land('hvordan går det');
		expect(box.text).toBe('Hei du, hvordan går det');
	});

	it('goes to the end of a replacement that covers it, as a change from Sync does', () => {
		const box = editor('one two three', { anchor: 5 });
		// One replacement from the first differing character to the last.
		box.type(2, 10, 'E TWO TH');
		expect(box.place?.from).toBe(10);
		box.land('x');
		expect(box.text).toBe('onE TWO TH x ree');
	});

	it('maps a selection through edits outside it', () => {
		const box = editor('ab cd ef', { anchor: 3, head: 5 });
		box.type(0, 0, '>>');
		box.type(10, 10, '!');
		expect(box.place).toMatchObject({ from: 5, to: 7, edited: false });
		box.land('XY');
		expect(box.text).toBe('>>ab XY ef!');
	});
});

describe('live text and its undo', () => {
	it('shows live text without changing the note or its history', () => {
		const box = editor('Notat', { anchor: 5 });
		box.apply({ effects: setLive.of('noe') });
		expect(box.text).toBe('Notat');
		expect(takeOf(box.state)?.live).toBe('noe');
		expect(takeDecorations(box.state).size).toBe(1);
		box.land('noe mer');
		expect(box.text).toBe('Notat noe mer');
		box.undo();
		expect(box.text).toBe('Notat');
	});

	it('strikes a selection the take replaces through, besides the marker', () => {
		const box = editor('ab cd', { anchor: 0, head: 2 });
		expect(takeDecorations(box.state).size).toBe(2);
	});

	it('removes exactly the take with one undo and keeps what was typed during it', () => {
		const box = editor('Start', { anchor: 5 });
		box.type(0, 0, 'Ny ');
		box.land('slutt');
		expect(box.text).toBe('Ny Start slutt');
		box.undo();
		expect(box.text).toBe('Ny Start');
	});

	it('is two undo steps with a final text stage: first the raw text comes back, then the take goes', () => {
		const box = editor('Notat', { anchor: 5 });
		box.land('Renset tekst.', 'eh renset tekst');
		expect(box.text).toBe('Notat Renset tekst.');
		expect(box.state.selection.main.head).toBe(box.text.length);
		box.undo();
		expect(box.text).toBe('Notat eh renset tekst');
		box.undo();
		expect(box.text).toBe('Notat');
	});

	it('is one step when the stage gave the text back unchanged', () => {
		const box = editor('Notat', { anchor: 5 });
		box.land('samme', 'samme');
		box.undo();
		expect(box.text).toBe('Notat');
	});
});

describe('our extensions in the editor', () => {
	it('are none in an editor without a take, and an empty compartment after one', () => {
		const plain = EditorState.create({ doc: 'x' });
		expect(takeOf(plain)).toBeNull();
		const box = editor('x', { anchor: 1 });
		expect(takeOf(box.state)).not.toBeNull();
		box.land('y');
		expect(takeOf(box.state)).toBeNull();
		expect(box.compartment.get(box.state)).toEqual([]);
	});
});

describe('landing through the vault', () => {
	const place: NotePlace = { from: 4, to: 4, replace: false, append: false, edited: false };

	it('lands at the remembered place when the note is as the editor left it', () => {
		expect(landInFile('Hei du', 'Hei du', place, 'der')).toBe('Hei der du');
	});

	it('lands as a new paragraph at the end when the note changed since', () => {
		expect(landInFile('Hei du\nmer', 'Hei du', place, 'der')).toBe('Hei du\nmer\n\nder');
	});

	it('replaces a remembered selection', () => {
		expect(landInString('Hei du', { from: 4, to: 6, replace: true, append: false, edited: false }, 'dere')).toBe('Hei dere');
	});
});
