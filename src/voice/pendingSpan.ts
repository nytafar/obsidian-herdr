/**
 * The pending span (issue #201): a live take's text in the box while it
 * is not final, after whatever the box held, and only ever that text.
 *
 * - It starts at the end of the box's text, after a space where that text
 *   does not end in whitespace already; the space belongs to the span.
 * - Each update replaces the span's text and nothing else. The span is
 *   found where it was put; if text typed before it moved it, by its own
 *   text, the last place it occurs.
 * - Stop finalises it: the final text takes its place and the span is
 *   forgotten, so nothing touches that text again. Cancel removes it.
 * - If the user edited inside the span, it cannot be found: it is left as
 *   the user made it and the next text starts a new span at the end, so
 *   words are never lost, at the cost of some showing twice.
 *
 * Text the box held before the take, or typed during it outside the span,
 * is never changed.
 *
 * Shared by both halves: string handling only.
 */

/** The box's text, read and written. */
export interface TextBox {
	read(): string;
	/** `caret`, when given, is the end of the live text: the box may follow it there. */
	write(value: string, caret?: number): void;
}

export class PendingSpan {
	/** Where the span starts, and its text with its leading space; null with no span. */
	private start = 0;
	private text: string | null = null;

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

	/** Takes the span out of the box. */
	remove(): void {
		if (this.text === null) return;
		const value = this.box.read();
		const at = this.locate(value);
		if (at >= 0) this.box.write(value.slice(0, at) + value.slice(at + this.text.length));
		this.text = null;
	}

	private put(words: string): void {
		const value = this.box.read();
		const at = this.text === null ? -1 : this.locate(value);
		if (at >= 0 && this.text !== null) {
			const lead = this.text.startsWith(' ') ? ' ' : '';
			const next = lead + words;
			this.box.write(value.slice(0, at) + next + value.slice(at + this.text.length), at + next.length);
			this.start = at;
			this.text = next;
			return;
		}
		// A new span at the end.
		const lead = value === '' || /\s$/.test(value) ? '' : ' ';
		const next = lead + words;
		this.box.write(value + next, value.length + next.length);
		this.start = value.length;
		this.text = next;
	}

	/** Where the span is now, or -1 when it was edited away. */
	private locate(value: string): number {
		const text = this.text;
		if (text === null) return -1;
		if (value.slice(this.start, this.start + text.length) === text) return this.start;
		return value.lastIndexOf(text);
	}
}
