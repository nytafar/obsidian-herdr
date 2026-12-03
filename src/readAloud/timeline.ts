/**
 * Read aloud's follower, the pure half (#206, ADR-0017 layer 5): playback
 * time as a place in the script, and a place in the script as a stretch of
 * the rendered answer's text.
 *
 * Timing is exact per piece, since each sentence is its own request. Within
 * a piece it is exact where the provider timed each character (ElevenLabs),
 * and otherwise estimated by the share of characters. The rendered text is found by lining up
 * the script's shown text with the text of the answer's elements, ignoring
 * whitespace, so what Obsidian's renderer did to spacing does not matter
 * and a sentence it shows differently is left unmarked rather than marked
 * wrongly.
 *
 * Pure, shared by both halves.
 */

import type { ScriptPiece, TextRange } from './script';

/** Where one piece was set to play on the audio clock, in seconds. */
export interface Scheduled {
	when: number;
	duration: number;
	/** When each character of its text starts, from the piece's start; left out where the provider does not say. */
	times?: readonly number[];
}

/** A place in the script: which piece, and how far through it (0 to 1). */
export interface ScriptPosition {
	piece: number;
	fraction: number;
}

/**
 * The place being heard at `now`: the last piece that has started, and how
 * far through it. Before the first starts, its start; past the end of the
 * last one scheduled (waiting for the next to come), the end of that one.
 * Null when nothing is scheduled.
 */
export function positionAt(schedule: readonly Scheduled[], now: number): ScriptPosition | null {
	if (schedule.length === 0) return null;
	let piece = 0;
	for (let index = 0; index < schedule.length; index += 1) {
		if ((schedule[index] as Scheduled).when <= now) piece = index;
		else break;
	}
	const { when, duration, times } = schedule[piece] as Scheduled;
	if (times && times.length > 0) return { piece, fraction: spokenFraction(times, now - when) };
	const fraction = duration > 0 ? Math.min(1, Math.max(0, (now - when) / duration)) : 1;
	return { piece, fraction };
}

/** How far through its text a piece is at `elapsed`: the middle of the last character that has started. */
function spokenFraction(times: readonly number[], elapsed: number): number {
	let low = 0;
	let high = times.length - 1;
	while (low < high) {
		const middle = Math.ceil((low + high) / 2);
		if ((times[middle] as number) <= elapsed) low = middle;
		else high = middle - 1;
	}
	return (low + 0.5) / times.length;
}

/** How far through the whole script `position` is (0 to 1), by the share of spoken characters. */
export function progressAt(pieces: readonly ScriptPiece[], position: ScriptPosition | null): number {
	if (!position || pieces.length === 0) return 0;
	let total = 0;
	let before = 0;
	pieces.forEach((piece, index) => {
		total += piece.text.length;
		if (index < position.piece) before += piece.text.length;
	});
	if (total === 0) return 0;
	const current = pieces[position.piece]?.text.length ?? 0;
	return Math.min(1, (before + current * position.fraction) / total);
}

/** `text` without whitespace, and where each character it kept stood in `text`. */
function compact(text: string): { chars: string; at: number[] } {
	let chars = '';
	const at: number[] = [];
	for (let index = 0; index < text.length; index += 1) {
		const char = text[index] as string;
		if (/\s/.test(char)) continue;
		chars += char;
		at.push(index);
	}
	return { chars, at };
}

/** How many characters at each end of a sentence locate it when the whole does not match. */
const EDGE = 8;

/**
 * Each range of the shown text as a range of `rendered`, in order; null for
 * a range that is null or could not be found. Matching ignores whitespace,
 * and moves forward only, so a repeated sentence is found where it comes.
 * Where the whole sentence is not found (the renderer showed part of it
 * differently), its first characters are looked for, then its last ones
 * near where it should end; without them its length is assumed.
 */
export function alignRanges(
	shown: string,
	ranges: readonly (TextRange | null)[],
	rendered: string,
): (TextRange | null)[] {
	const target = compact(rendered);
	let cursor = 0;
	return ranges.map((range) => {
		if (!range) return null;
		const needle = compact(shown.slice(range.start, range.end)).chars;
		if (!needle) return null;
		let found = target.chars.indexOf(needle, cursor);
		let length = needle.length;
		if (found < 0) {
			found = target.chars.indexOf(needle.slice(0, EDGE), cursor);
			if (found < 0) return null;
			const tail = needle.slice(-EDGE);
			const end = target.chars.indexOf(tail, found + Math.min(EDGE, needle.length - tail.length));
			length =
				end >= 0 && end + tail.length - found <= needle.length * 1.5 + EDGE
					? end + tail.length - found
					: Math.min(needle.length, target.chars.length - found);
		}
		cursor = found + length;
		const start = target.at[found] as number;
		const end = (target.at[found + length - 1] as number) + 1;
		return { start, end };
	});
}

/** The character `fraction` of the way through `range`. */
export function offsetIn(range: TextRange, fraction: number): number {
	const span = range.end - range.start;
	return range.start + Math.min(span - 1, Math.max(0, Math.floor(span * fraction)));
}

/**
 * The word of `text` at `offset`, kept inside `range`: the run of
 * non-space characters around it, or the next one where `offset` is on space.
 */
export function wordAt(text: string, offset: number, range: TextRange): TextRange | null {
	let at = Math.max(range.start, Math.min(offset, range.end - 1));
	while (at < range.end && /\s/.test(text[at] ?? '')) at += 1;
	if (at >= range.end) return null;
	let start = at;
	let end = at;
	while (start > range.start && !/\s/.test(text[start - 1] ?? '')) start -= 1;
	while (end < range.end && !/\s/.test(text[end] ?? '')) end += 1;
	return { start, end };
}
