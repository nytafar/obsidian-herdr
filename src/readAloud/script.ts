/**
 * Read aloud's script (#206, ADR-0017 layer 2): Markdown as the pieces a
 * speech model is sent, one sentence each, every piece with its range in the
 * shown text — the Markdown's words without their marks, which is what the
 * follower lines up with the rendered answer to highlight the sentence.
 *
 * Code blocks and tables are not read: a short phrase stands in for each,
 * with no shown range. Links read as their text, a bare URL as "link". The
 * first piece is kept short so the first audio comes quickly, and a very
 * long sentence is cut at a clause, so no one request is large.
 *
 * Pure, shared by both halves. No regex lookbehind (older iOS).
 */

import { plainInline } from '../native/copyActions';

/** A stretch of the shown text, `end` exclusive. */
export interface TextRange {
	start: number;
	end: number;
}

/** One request's worth of speech. */
export interface ScriptPiece {
	/** What the speech model is sent. */
	text: string;
	/** Where it stands in {@link SpeechScript.shown}; null for a phrase standing in for a block. */
	range: TextRange | null;
}

export interface SpeechScript {
	/** The readable text, one block a line: what the pieces' ranges point into. */
	shown: string;
	pieces: ScriptPiece[];
}

/** What is said in place of a block that is not read; an empty phrase says nothing. */
export interface SkipPhrases {
	code: string;
	table: string;
}

export interface ScriptOptions {
	phrases?: SkipPhrases;
	/** The longest the first piece may be, in characters. */
	firstPieceMax?: number;
	/** The longest any other piece may be. */
	pieceMax?: number;
}

export const ENGLISH_PHRASES: SkipPhrases = { code: 'Code block.', table: 'Table.' };
const NORWEGIAN_PHRASES: SkipPhrases = { code: 'Kodeblokk.', table: 'Tabell.' };

/** The phrases for a voice: Norwegian for a voice named by a Norwegian locale (`nb-NO-…`), English otherwise. */
export function skipPhrasesFor(voice: string): SkipPhrases {
	return /^(nb|nn|no)([-_]|$)/i.test(voice.trim()) ? NORWEGIAN_PHRASES : ENGLISH_PHRASES;
}

const FIRST_PIECE_MAX = 120;
const PIECE_MAX = 300;

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const TABLE_DELIMITER = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
const THEMATIC_BREAK = /^ {0,3}([-*_])( *\1){2,} *$/;
const HEADING = /^ {0,3}#{1,6}[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/;
const LIST_ITEM = /^\s*(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/;
const QUOTE = /^ {0,3}> ?/;
const CALLOUT = /^\[!\w+\][+-]?[ \t]*/;

/** A block of the answer: prose to read, or a block that a phrase stands in for. */
type Block = { kind: 'prose'; text: string } | { kind: 'skip'; what: 'code' | 'table' | 'silent' };

/** The answer's blocks, in order. */
function blocks(markdown: string): Block[] {
	const out: Block[] = [];
	const lines = markdown.split('\n');
	let current: string[] = [];
	let currentDepth = 0;
	const flush = (): void => {
		if (current.length > 0) out.push({ kind: 'prose', text: current.join(' ') });
		current = [];
	};
	for (let at = 0; at < lines.length; at += 1) {
		let line = lines[at] ?? '';
		let depth = 0;
		while (QUOTE.test(line)) {
			line = line.replace(QUOTE, '');
			depth += 1;
		}
		if (depth !== currentDepth) flush();
		currentDepth = depth;
		const fence = FENCE.exec(line);
		if (fence) {
			flush();
			const mark = fence[1] ?? '```';
			for (at += 1; at < lines.length; at += 1) {
				const close = FENCE.exec((lines[at] ?? '').replace(/^(?: {0,3}> ?)+/, ''));
				if (close && close[1]?.[0] === mark[0] && (close[1]?.length ?? 0) >= mark.length) break;
			}
			out.push({ kind: 'skip', what: 'code' });
			continue;
		}
		if (/^\s*\$\$/.test(line)) {
			flush();
			if (!/\$\$\s*$/.test(line.trim().slice(2))) {
				for (at += 1; at < lines.length; at += 1) if ((lines[at] ?? '').includes('$$')) break;
			}
			out.push({ kind: 'skip', what: 'silent' });
			continue;
		}
		const next = lines[at + 1] ?? '';
		if (line.includes('|') && TABLE_DELIMITER.test(next.replace(/^(?: {0,3}> ?)+/, '')) && next.includes('-')) {
			flush();
			for (at += 2; at < lines.length; at += 1) {
				const row = lines[at] ?? '';
				if (!row.trim() || !row.includes('|')) {
					at -= 1;
					break;
				}
			}
			out.push({ kind: 'skip', what: 'table' });
			continue;
		}
		if (!line.trim() || THEMATIC_BREAK.test(line) || /^\s*<!--.*-->\s*$/.test(line)) {
			flush();
			continue;
		}
		if (depth > 0 && CALLOUT.test(line)) {
			flush();
			const title = line.replace(CALLOUT, '').trim();
			if (title) out.push({ kind: 'prose', text: title });
			continue;
		}
		const heading = HEADING.exec(line);
		if (heading) {
			flush();
			out.push({ kind: 'prose', text: heading[1] ?? '' });
			continue;
		}
		const item = LIST_ITEM.exec(line);
		if (item) {
			flush();
			current.push(line.slice(item[0].length));
			continue;
		}
		current.push(line.trim());
	}
	flush();
	return out;
}

/** One block's inline Markdown as the words it shows. */
function shownInline(text: string): string {
	const stripped = text
		.replace(/!\[\[[^\]]*\]\]/g, '')
		.replace(/!\[[^\]]*\]\([^)]*\)/g, '')
		.replace(/\[\^[^\]]+\]/g, '')
		.replace(/<!--.*?-->/g, '')
		.replace(/<\/?[a-zA-Z][a-zA-Z0-9-]*(\s[^>]*)?\/?>/g, '');
	return plainInline(stripped).replace(/\s+/g, ' ').trim();
}

/** What a shown stretch is said as: a bare URL is "link". */
function spoken(shown: string): string {
	return shown.replace(/\bhttps?:\/\/[^\s)>\]]+/g, 'link');
}

/**
 * The sentences of one block as ranges in it, trimmed. A sentence ends at
 * `.`, `!`, `?` or `…` (and any closing quote or bracket after it) followed
 * by space, unless a lower-case letter comes next, which is an abbreviation
 * more often than a new sentence.
 */
export function sentenceSpans(text: string): TextRange[] {
	const spans: TextRange[] = [];
	const end = /[.!?…]+["'”’»)\]]*\s+/g;
	let start = 0;
	for (let match = end.exec(text); match; match = end.exec(text)) {
		const after = match.index + match[0].length;
		const next = text[after];
		if (next !== undefined && /\p{Ll}/u.test(next)) continue;
		pushTrimmed(spans, text, start, match.index + match[0].trimEnd().length);
		start = after;
	}
	pushTrimmed(spans, text, start, text.length);
	return spans;
}

function pushTrimmed(spans: TextRange[], text: string, start: number, end: number): void {
	let from = start;
	let to = end;
	while (from < to && /\s/.test(text[from] ?? '')) from += 1;
	while (to > from && /\s/.test(text[to - 1] ?? '')) to -= 1;
	if (to > from) spans.push({ start: from, end: to });
}

/**
 * A range longer than `max` cut into pieces no longer than it: after the
 * last clause mark (`,` `;` `:` or a dash) in the second half or more of the
 * window, else at its last space, else hard at `max`.
 */
function cutLong(text: string, range: TextRange, max: number): TextRange[] {
	const out: TextRange[] = [];
	let start = range.start;
	while (range.end - start > max) {
		const window = text.slice(start, start + max);
		let at = -1;
		const clause = /[,;:–—]\s/g;
		for (let match = clause.exec(window); match; match = clause.exec(window)) {
			if (match.index + 1 >= max * 0.4) at = match.index + 1;
		}
		if (at < 0) {
			const space = window.lastIndexOf(' ');
			at = space > 0 ? space : max;
		}
		pushTrimmed(out, text, start, start + at);
		start += at;
		while (start < range.end && /\s/.test(text[start] ?? '')) start += 1;
	}
	pushTrimmed(out, text, start, range.end);
	return out;
}

/** The answer as pieces to speak, with their ranges in its shown text. */
export function speechScript(markdown: string, options: ScriptOptions = {}): SpeechScript {
	const phrases = options.phrases ?? ENGLISH_PHRASES;
	const firstMax = options.firstPieceMax ?? FIRST_PIECE_MAX;
	const pieceMax = options.pieceMax ?? PIECE_MAX;
	let shown = '';
	const pieces: ScriptPiece[] = [];
	for (const block of blocks(markdown)) {
		if (block.kind === 'skip') {
			const phrase = block.what === 'silent' ? '' : phrases[block.what];
			if (phrase) pieces.push({ text: phrase, range: null });
			continue;
		}
		const text = shownInline(block.text);
		if (!text) continue;
		if (shown) shown += '\n';
		const base = shown.length;
		shown += text;
		for (const sentence of sentenceSpans(text)) {
			const max = pieces.length === 0 ? firstMax : pieceMax;
			const first = cutLong(text, sentence, max);
			// Only the very first piece is held to the short limit; the rest of its sentence to the usual one.
			const parts =
				pieces.length === 0 && first.length > 1
					? [first[0] as TextRange, ...cutLong(text, { start: (first[1] as TextRange).start, end: sentence.end }, pieceMax)]
					: first;
			for (const part of parts) {
				pieces.push({
					text: spoken(text.slice(part.start, part.end)),
					range: { start: base + part.start, end: base + part.end },
				});
			}
		}
	}
	return { shown, pieces };
}
