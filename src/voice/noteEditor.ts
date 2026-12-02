/**
 * A take in a note's editor (#204): its landing place, its live text as a
 * widget, and the landing itself. Reached through a `require` on the first
 * press (`./noteDictation.ts`), so neither half evaluates it, or asks for
 * CodeMirror, until a note take starts; it imports no Node.
 *
 * - A `StateField` holds the landing place and the live text. It maps the
 *   place through every change, so typing anywhere, also at the place,
 *   moves it exactly; a selection edited inside is no longer replaced.
 * - The field, its decorations and a `ViewPlugin` go into the one editor
 *   that has the take, in a `Compartment` of the take's own, through
 *   `StateEffect.appendConfig`, and the compartment is emptied when the
 *   take ends. No editor extension is registered globally: an editor
 *   without a take runs nothing of ours.
 * - Live text is an effect, never a change, so the note's text, its file
 *   and the undo history are untouched until the take is final. The landing
 *   is one transaction (`input.dictation`), one undo step; with a final
 *   text stage that changed the text, two: the raw text, then the cleaned
 *   text over it, so one undo gives back the raw transcript and a second
 *   removes the take.
 * - The plugin's `destroy` is the editor letting go: the tab opened another
 *   note or closed. The host stops the take, and its text lands through
 *   `Vault.process` (`./noteLanding.ts`'s `landInFile`).
 */

import { Compartment, EditorState, RangeSet, StateEffect, StateField, type Extension, type Range, type TransactionSpec } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet } from '@codemirror/view';
import type { LiveText } from './pendingSpan';
import { landingAt, placeFor, type NotePlace, type NoteSelectionMode } from './noteLanding';

/** What the take's field holds. */
export interface TakeValue {
	place: NotePlace;
	/** The take's text so far, trimmed; '' shows the marker alone. */
	live: string;
}

/** Sets the take's live text. */
export const setLive = StateEffect.define<string>();

/** Where a caret place, or a selection's ends, go through a change. */
export function mapPlace(place: NotePlace, changes: { mapPos(pos: number, assoc?: number): number; iterChangedRanges(f: (fromA: number, toA: number) => void): void }): NotePlace {
	let edited = place.edited;
	const range = place.from < place.to;
	if (range && !edited) {
		changes.iterChangedRanges((fromA, toA) => {
			if (fromA < place.to && toA > place.from) edited = true;
		});
	}
	// A caret place moves past text typed at it, so the take lands after
	// what was typed; a selection keeps text typed at either end outside.
	const from = changes.mapPos(place.from, 1);
	const to = range ? Math.max(from, changes.mapPos(place.to, -1)) : from;
	return { ...place, from, to, edited };
}

/** The take's field; each take adds it to its editor with its own place, through {@link takeExtension}. */
export const takeField = StateField.define<TakeValue | null>({
	create: () => null,
	update(value, tr) {
		if (!value) return value;
		let next = value;
		if (tr.docChanged) next = { ...next, place: mapPlace(next.place, tr.changes) };
		for (const effect of tr.effects) if (effect.is(setLive)) next = { ...next, live: effect.value };
		return next;
	},
});

/** Whether the take replaces its range when it lands. */
function replacing(place: NotePlace): boolean {
	return place.replace && !place.edited && place.from < place.to;
}

/** Where the live text and the marker show. */
export function markerAt(state: EditorState, place: NotePlace): number {
	return place.append ? state.doc.length : place.to;
}

/** The live text, or the marker alone: faint, at the landing place. */
class LiveWidget extends WidgetType {
	constructor(
		readonly text: string,
		readonly paragraph: boolean,
	) {
		super();
	}

	eq(other: LiveWidget): boolean {
		return other.text === this.text && other.paragraph === this.paragraph;
	}

	toDOM(): HTMLElement {
		const classes = ['herdr-note-dictation'];
		if (this.paragraph) classes.push('herdr-is-paragraph');
		if (this.text === '') classes.push('herdr-is-marker');
		return createSpan({
			cls: classes,
			text: this.text,
			attr: { 'aria-label': this.text === '' ? 'Dictation lands here' : 'Dictation so far' },
		});
	}

	ignoreEvent(): boolean {
		return true;
	}
}

/** The marker and live text, and the selection a take replaces struck through. */
export function takeDecorations(state: EditorState): DecorationSet {
	const value = state.field(takeField, false);
	if (!value) return Decoration.none;
	const { place, live } = value;
	const ranges: Range<Decoration>[] = [];
	if (replacing(place)) ranges.push(Decoration.mark({ class: 'herdr-note-dictation-replaced' }).range(place.from, place.to));
	ranges.push(Decoration.widget({ widget: new LiveWidget(live, place.append), side: 1 }).range(markerAt(state, place)));
	return RangeSet.of(ranges, true);
}

/** Everything a take adds to its editor: the field with its place, the decorations, and `more` (the plugin). */
export function takeExtension(place: NotePlace, more: Extension = []): Extension {
	return [takeField.init(() => ({ place, live: '' })), EditorView.decorations.compute([takeField], takeDecorations), more];
}

/**
 * Lands `text` in the take's editor: one transaction, or, with `raw` from a
 * final text stage that changed it, two (the raw text, then the final text
 * over it). `apply` dispatches a transaction and returns the state after
 * it; `end` are the effects that take the take out of the editor, sent with
 * the last one. The caret goes to the end of the text when it was still at
 * the landing place. False when the state has no take.
 */
export function landTake(state: EditorState, text: string, raw: string | undefined, end: StateEffect<unknown>[], apply: (spec: TransactionSpec) => EditorState): boolean {
	const value = state.field(takeField, false);
	if (!value) return false;
	const { place } = value;
	const selection = state.selection.main;
	const following = place.append
		? selection.empty && selection.head === 0
		: selection.empty
			? selection.head === place.to
			: replacing(place) && selection.from === place.from && selection.to === place.to;
	const steps = raw !== undefined && raw.trim() !== '' && raw.trim() !== text.trim() ? [raw, text] : [text];
	const first = landingAt((from, to) => state.doc.sliceString(from, to), state.doc.length, place, steps[0] ?? '');
	if (!first) {
		apply({ effects: end });
		return true;
	}
	const last = steps.length === 1;
	const next = apply({
		changes: { from: first.from, to: first.to, insert: first.insert },
		...(following ? { selection: { anchor: first.end } } : {}),
		userEvent: 'input.dictation',
		...(last ? { effects: end } : {}),
	});
	if (last) return true;
	// The final text over the raw words, a step of its own in the history.
	const words = (steps[0] ?? '').trim();
	const from = first.end - words.length;
	const final = text.trim();
	const caret = next.selection.main;
	const stillThere = caret.empty && caret.head === first.end;
	apply({
		changes: { from, to: first.end, insert: final },
		...(stillThere ? { selection: { anchor: from + final.length } } : {}),
		userEvent: 'input.dictation',
		effects: end,
	});
	return true;
}

/** What a take in a note tells its host. */
export interface NoteTakeHost {
	/** The editor let go of the take: its tab opened another note or closed. */
	left(): void;
	/** Lands `text` through the vault, for a take whose editor let go; `remembered` is the note's text then. */
	landInFile(remembered: string, place: NotePlace, text: string): void;
}

/** How much text before the landing place a final text stage is given. */
const BEFORE_CHARS = 1000;

/** One take in one note's editor, as the voice input's live text. */
export class NoteTake implements LiveText {
	private view: EditorView | null;
	private readonly compartment = new Compartment();
	/** The take is taking itself out: the plugin's `destroy` is then not the editor letting go. */
	private ending = false;
	private finished = false;
	/** The note's text and the place when the editor let go. */
	private kept: { text: string; place: NotePlace } | null = null;

	constructor(
		view: EditorView,
		mode: NoteSelectionMode,
		private readonly host: NoteTakeHost,
	) {
		this.view = view;
		const { from, to } = view.state.selection.main;
		const place = placeFor(view.state.doc.length, { from, to, focused: view.hasFocus }, mode);
		const plugin = ViewPlugin.define((editor) => {
			let last = editor.state;
			return {
				update: (update) => {
					last = update.state;
				},
				destroy: () => this.letGo(last),
			};
		});
		view.dispatch({ effects: StateEffect.appendConfig.of(this.compartment.of(takeExtension(place, plugin))) });
	}

	/** Whether the take still has its place: until it lands or is removed. */
	get active(): boolean {
		return !this.finished;
	}

	/** Whether the editor let go and the take now lands through the vault. */
	get detached(): boolean {
		return this.kept !== null;
	}

	/** The text just before the landing place, for a final text stage. */
	before(): string {
		const state = this.view?.state;
		const value = state?.field(takeField, false);
		if (state && value) {
			const at = markerAt(state, value.place);
			return state.doc.sliceString(Math.max(0, at - BEFORE_CHARS), at);
		}
		if (this.kept) return this.kept.text.slice(Math.max(0, this.kept.place.to - BEFORE_CHARS), this.kept.place.to);
		return '';
	}

	show(text: string): void {
		const view = this.view;
		if (!view || this.finished) return;
		const value = view.state.field(takeField, false);
		if (!value) return;
		const live = text.trim();
		if (live === value.live) return;
		const effects: StateEffect<unknown>[] = [setLive.of(live)];
		// Followed only while the place is in view: a user who scrolled away is left alone.
		const at = markerAt(view.state, value.place);
		if (view.visibleRanges.some((range) => at >= range.from && at <= range.to)) effects.push(EditorView.scrollIntoView(at, { y: 'nearest' }));
		view.dispatch({ effects });
	}

	finish(text: string, raw?: string): void {
		if (this.finished) return;
		this.finished = true;
		const view = this.view;
		if (view) {
			this.ending = true;
			this.view = null;
			landTake(view.state, text, raw, [this.compartment.reconfigure([])], (spec) => {
				view.dispatch(spec);
				return view.state;
			});
			return;
		}
		const kept = this.kept;
		if (kept) this.host.landInFile(kept.text, kept.place, text);
	}

	remove(): void {
		if (this.finished) return;
		this.finished = true;
		const view = this.view;
		this.view = null;
		if (!view) return;
		this.ending = true;
		view.dispatch({ effects: this.compartment.reconfigure([]) });
	}

	/**
	 * The editor let go (the take's plugin was destroyed: the tab opened
	 * another note or closed), with the last state it had: remember the
	 * note's text and the place, and tell the host.
	 */
	letGo(state: EditorState): void {
		if (this.ending || this.finished || !this.view) return;
		this.view = null;
		const value = state.field(takeField, false);
		if (!value) return;
		this.kept = { text: state.doc.toString(), place: value.place };
		this.host.left();
	}
}

/** The take's compartment and field, for a test that checks an editor carries nothing of ours after a take. */
export function takeOf(state: EditorState): TakeValue | null {
	return state.field(takeField, false) ?? null;
}
