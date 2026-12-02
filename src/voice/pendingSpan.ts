/**
 * The pending span (issue #201): a live take's text in the box while it
 * is not final, after whatever the box held, and only ever that text.
 *
 * - It starts at the end of the box's text, after a space where that text
 *   does not end in whitespace already; the space belongs to the span.
 * - Each update replaces the span's text and nothing else. The span owns a
 *   range, never a text: it is never looked for by its words, which the box
 *   may hold already (the draft said "hello", and so did the take).
 * - Edits the user makes move the range: the host reports each one
 *   ({@link PendingSpan.sync}, on the text area's `input` event), and an
 *   edit wholly before the span shifts it, one wholly after it leaves it.
 *   A change the host did not report is read the same way, as one edit
 *   between what the span last saw and what the box holds now.
 * - Stop finalises it: the final text takes its place and the span is
 *   forgotten, so nothing touches that text again. Cancel removes it.
 * - When an edit touches the span, or a change cannot be read as one edit
 *   outside it, the span is the user's: it is left as it is, and the next
 *   text starts a new span at the end, so words are never lost, at the cost
 *   of some showing twice.
 *
 * Text the box held before the take, or typed during it outside the span,
 * is never changed.
 *
 * Shared by both halves: string handling only.
 */

/**
 * A take's live text where the user writes (#204): shown while the take
 * runs, made final when it lands, taken away on Cancel or Discard. The
 * prompt box's is the {@link PendingSpan} below; a note's is a widget in
 * its editor (`./noteEditor.ts`).
 */
export interface LiveText {
	/** Whether live text is showing. */
	readonly active: boolean;
	/** Shows `text` as the take's text so far; empty takes it away. */
	show(text: string): void;
	/**
	 * The final text in the live text's place. `raw`, when a final text
	 * stage replaced it, is the text as transcribed, for a host that lands it
	 * first so one undo gives it back.
	 */
	finish(text: string, raw?: string): void;
	/** Takes the live text away: Cancel, Discard, nothing heard. */
	remove(): void;
}

/** The box's text, read and written. */
export interface TextBox {
	read(): string;
	/** `caret`, when given, is the end of the live text: the box may follow it there. */
	write(value: string, caret?: number): void;
}

export class PendingSpan implements LiveText {
	/** Where the span starts, and its text with its leading space; null with no span. */
	private start = 0;
	private text: string | null = null;
	/** The box's text as the span last saw it: its own write, or an edit it followed since. */
	private seen = '';

	constructor(private readonly box: TextBox) {}

	/** Whether a span is in the box. */
	get active(): boolean {
		return this.text !== null;
	}

	/** Shows `text` as the span: a new one at the end, or the current one replaced. Empty removes it. */
	show(text: string): void {
		const words = text.trim();
		if (words === '') {
			this.remove();
			return;
		}
		this.put(words);
	}

	/** The final text in the span's place, or at the end with no span; the span is then forgotten. */
	finish(text: string): void {
		const words = text.trim();
		if (words === '') this.remove();
		else this.put(words);
		this.text = null;
	}

	/** Takes the span out of the box; a span the user edited stays as they left it. */
	remove(): void {
		if (this.text === null) return;
		const value = this.box.read();
		const at = this.locate(value);
		if (at >= 0) this.box.write(value.slice(0, at) + value.slice(at + this.text.length));
		this.text = null;
	}

	/**
	 * The user edited the box (the text area's `input` event): the span
	 * follows an edit outside it, and is let go after one that touches it.
	 */
	sync(): void {
		if (this.text === null) return;
		if (this.locate(this.box.read()) < 0) this.text = null;
	}

	private put(words: string): void {
		const value = this.box.read();
		const at = this.text === null ? -1 : this.locate(value);
		if (at >= 0 && this.text !== null) {
			const lead = this.text.startsWith(' ') ? ' ' : '';
			const next = lead + words;
			const written = value.slice(0, at) + next + value.slice(at + this.text.length);
			this.box.write(written, at + next.length);
			this.start = at;
			this.text = next;
			this.seen = written;
			return;
		}
		// A new span at the end.
		const lead = value === '' || /\s$/.test(value) ? '' : ' ';
		const next = lead + words;
		const written = value + next;
		this.box.write(written, written.length);
		this.start = value.length;
		this.text = next;
		this.seen = written;
	}

	/**
	 * Where the span is in `value`, or -1 when it is the user's now. The
	 * change since the span last saw the box is read as one edit, the
	 * stretch between what the two share at the start and at the end; the
	 * span moves with an edit wholly before it and stays with one wholly
	 * after it. Anything else touches the span or is more than one edit,
	 * and the span is not guessed at.
	 */
	private locate(value: string): number {
		const text = this.text;
		if (text === null) return -1;
		const before = this.seen;
		if (value !== before) {
			const { from, to } = changed(before, value);
			if (to <= this.start) this.start += value.length - before.length;
			else if (from < this.start + text.length) return -1;
			this.seen = value;
		}
		return value.slice(this.start, this.start + text.length) === text ? this.start : -1;
	}
}

/**
 * The stretch of `before` one edit replaced to make `after`: from the end
 * of what the two share at the start to the start of what they share at
 * the end.
 */
function changed(before: string, after: string): { from: number; to: number } {
	const most = Math.min(before.length, after.length);
	let from = 0;
	while (from < most && before.charCodeAt(from) === after.charCodeAt(from)) from++;
	let same = 0;
	while (same < most - from && before.charCodeAt(before.length - 1 - same) === after.charCodeAt(after.length - 1 - same)) same++;
	return { from, to: before.length - same };
}
