/**
 * Read aloud's follower on screen (#206, ADR-0017 layer 5): the sentence
 * being read, and the word estimated in it, marked in the rendered answer
 * through the CSS Custom Highlight API, which never touches the rendered
 * Markdown. Where the API is missing (`CSS.highlights`), nothing is marked.
 *
 * The answer's text is read from its elements' text nodes, leaving out what
 * is not read: code blocks, tables, buttons, math. It is read again when the
 * sentence changes, so an answer redrawn under the reading is followed.
 *
 * Shared by both halves: DOM only.
 */

import type { SpeechScript, TextRange } from './script';
import { alignRanges, offsetIn, wordAt, type ScriptPosition } from './timeline';

export const SENTENCE_HIGHLIGHT = 'herdr-read-aloud-sentence';
export const WORD_HIGHLIGHT = 'herdr-read-aloud-word';

/** What is never read, so never part of the text lined up. */
const UNREAD = 'pre, table, button, svg, style, script, .math, .copy-code-button, .callout-icon, .frontmatter';

interface HighlightWindow {
	CSS?: { highlights?: Map<string, unknown> };
	Highlight?: new (...ranges: Range[]) => unknown;
	NodeFilter?: typeof NodeFilter;
}

/** The answer's text nodes, their text end to end, and where each starts in it. */
interface TextIndex {
	nodes: Text[];
	starts: number[];
	text: string;
}

function textIndex(elements: readonly HTMLElement[]): TextIndex | null {
	const doc = elements[0]?.ownerDocument;
	const win = doc?.defaultView as (Window & HighlightWindow) | null | undefined;
	if (!doc || !win?.NodeFilter) return null;
	const filter = win.NodeFilter;
	const nodes: Text[] = [];
	const starts: number[] = [];
	let text = '';
	for (const element of elements) {
		const walker = doc.createTreeWalker(element, filter.SHOW_TEXT, {
			acceptNode: (node) =>
				node.parentElement?.closest(UNREAD) ? filter.FILTER_REJECT : filter.FILTER_ACCEPT,
		});
		for (let node = walker.nextNode(); node; node = walker.nextNode()) {
			const data = (node as Text).data;
			if (!data) continue;
			nodes.push(node as Text);
			starts.push(text.length);
			text += data;
		}
		// Blocks apart, so a word never runs into the next block's.
		text += '\n';
	}
	return { nodes, starts, text };
}

/** The text node holding character `offset`, and where in it. */
function locate(index: TextIndex, offset: number): { node: Text; at: number } | null {
	for (let at = index.nodes.length - 1; at >= 0; at -= 1) {
		const start = index.starts[at] as number;
		const node = index.nodes[at] as Text;
		if (offset >= start && offset <= start + node.data.length) return { node, at: offset - start };
	}
	return null;
}

function domRange(index: TextIndex, range: TextRange): Range | null {
	const start = locate(index, range.start);
	const end = locate(index, range.end);
	if (!start || !end) return null;
	const dom = start.node.ownerDocument.createRange();
	try {
		dom.setStart(start.node, start.at);
		dom.setEnd(end.node, end.at);
	} catch {
		return null;
	}
	return dom;
}

export class Highlighter {
	private index: TextIndex | null = null;
	private aligned: (TextRange | null)[] = [];
	private piece = -1;
	private word = '';

	constructor(
		private readonly elements: () => HTMLElement[],
		private readonly script: SpeechScript,
	) {}

	/** Marks the sentence and word at `position`; nothing where it cannot. */
	show(position: ScriptPosition | null): void {
		const registry = this.registry();
		if (!registry || !position) return;
		if (position.piece !== this.piece || !this.index?.nodes[0]?.isConnected) {
			this.piece = position.piece;
			this.word = '';
			const elements = this.elements().filter((element) => element.isConnected);
			this.index = elements.length > 0 ? textIndex(elements) : null;
			this.aligned = this.index
				? alignRanges(this.script.shown, this.script.pieces.map((piece) => piece.range), this.index.text)
				: [];
		}
		const index = this.index;
		const range = this.aligned[position.piece] ?? null;
		if (!index || !range) {
			this.clear();
			return;
		}
		const word = wordAt(index.text, offsetIn(range, position.fraction), range);
		const key = `${range.start}:${word?.start ?? -1}`;
		if (key === this.word) return;
		this.word = key;
		const win = index.nodes[0]?.ownerDocument.defaultView as (Window & HighlightWindow) | null | undefined;
		const Highlight = win?.Highlight;
		if (!Highlight) return;
		const sentence = domRange(index, range);
		const spoken = word ? domRange(index, word) : null;
		if (sentence) registry.set(SENTENCE_HIGHLIGHT, new Highlight(sentence));
		else registry.delete(SENTENCE_HIGHLIGHT);
		if (spoken) registry.set(WORD_HIGHLIGHT, new Highlight(spoken));
		else registry.delete(WORD_HIGHLIGHT);
	}

	clear(): void {
		this.word = '';
		const registry = this.registry();
		registry?.delete(SENTENCE_HIGHLIGHT);
		registry?.delete(WORD_HIGHLIGHT);
	}

	private registry(): Map<string, unknown> | null {
		const win = (this.elements()[0]?.ownerDocument?.defaultView ?? (typeof window === 'undefined' ? null : window)) as
			| (Window & HighlightWindow)
			| null;
		return win?.CSS?.highlights ?? null;
	}
}
