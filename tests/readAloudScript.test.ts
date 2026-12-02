/**
 * Read aloud's script (#206, ADR-0017): Markdown as the pieces the speech
 * model is sent, each with its range in the shown text, and a turn's answer
 * as the prose after its last tool call.
 */

import { describe, expect, it } from 'vitest';
import { sentenceSpans, skipPhrasesFor, speechScript, type SpeechScript } from '../src/readAloud/script';
import { answerEntries, answerMarkdown } from '../src/native/copyActions';
import type { ToolEntry, Turn, TurnEntry } from '../src/native/conversation';

/** Each piece's spoken text, and what its range covers in the shown text. */
function shownOf(script: SpeechScript): (string | null)[] {
	return script.pieces.map((piece) => (piece.range ? script.shown.slice(piece.range.start, piece.range.end) : null));
}

describe('sentenceSpans', () => {
	it('splits at sentence ends and keeps offsets', () => {
		const text = 'First one. Second one! Third?';
		const spans = sentenceSpans(text);
		expect(spans.map((span) => text.slice(span.start, span.end))).toEqual(['First one.', 'Second one!', 'Third?']);
	});

	it('does not split where a lower-case word follows', () => {
		const text = 'See e.g. this one. Then go.';
		expect(sentenceSpans(text).map((span) => text.slice(span.start, span.end))).toEqual([
			'See e.g. this one.',
			'Then go.',
		]);
	});

	it('keeps a closing quote or bracket with its sentence', () => {
		const text = 'He said "stop." (Then left.) Done';
		expect(sentenceSpans(text).map((span) => text.slice(span.start, span.end))).toEqual([
			'He said "stop."',
			'(Then left.)',
			'Done',
		]);
	});
});

describe('speechScript', () => {
	it('reads prose as sentences whose ranges cover their shown text', () => {
		const script = speechScript('This is **bold**. And a [link](https://example.com) here.\n\nNext paragraph.');
		expect(script.pieces.map((piece) => piece.text)).toEqual(['This is bold.', 'And a link here.', 'Next paragraph.']);
		expect(shownOf(script)).toEqual(['This is bold.', 'And a link here.', 'Next paragraph.']);
	});

	it('joins a paragraph’s soft-wrapped lines with a space', () => {
		const script = speechScript('One line\ncontinues here.');
		expect(script.pieces.map((piece) => piece.text)).toEqual(['One line continues here.']);
	});

	it('reads headings and list items as pieces of their own, without their marks', () => {
		const script = speechScript('## Plan\n\n- first item\n- second `code` item\n1. numbered');
		expect(script.pieces.map((piece) => piece.text)).toEqual(['Plan', 'first item', 'second code item', 'numbered']);
		expect(shownOf(script)).toEqual(['Plan', 'first item', 'second code item', 'numbered']);
	});

	it('puts a short phrase in place of a code block and a table, with no shown range', () => {
		const markdown = [
			'Before.',
			'',
			'```ts',
			'const x = 1. Not read.',
			'```',
			'',
			'| a | b |',
			'| - | - |',
			'| 1 | 2 |',
			'',
			'After.',
		].join('\n');
		const script = speechScript(markdown, { phrases: { code: 'Code block.', table: 'Table.' } });
		expect(script.pieces.map((piece) => piece.text)).toEqual(['Before.', 'Code block.', 'Table.', 'After.']);
		expect(shownOf(script)).toEqual(['Before.', null, null, 'After.']);
		expect(script.shown).not.toContain('const');
	});

	it('leaves a skipped block out when its phrase is empty', () => {
		const script = speechScript('A.\n\n```\nx\n```\n\nB.', { phrases: { code: '', table: '' } });
		expect(script.pieces.map((piece) => piece.text)).toEqual(['A.', 'B.']);
	});

	it('reads a wikilink as its alias and drops embeds and footnote marks', () => {
		const script = speechScript('See [[Design|the design]] now[^1]. ![[diagram.png]]');
		expect(script.pieces.map((piece) => piece.text)).toEqual(['See the design now.']);
	});

	it('says "link" for a bare URL but keeps the URL as its shown range', () => {
		const script = speechScript('Open https://example.com/x now.');
		expect(script.pieces[0]?.text).toBe('Open link now.');
		expect(shownOf(script)[0]).toBe('Open https://example.com/x now.');
	});

	it('reads a callout’s title and body without its marks', () => {
		const script = speechScript('> [!note] Heads up\n> Body text.');
		expect(script.pieces.map((piece) => piece.text)).toEqual(['Heads up', 'Body text.']);
	});

	it('keeps the first piece short, cutting at a comma', () => {
		const long =
			'This opening sentence goes on for quite a while, with a clause here and another clause there, and then even more words so that it is long.';
		const script = speechScript(long, { firstPieceMax: 60 });
		const first = script.pieces[0];
		expect(first?.text.length).toBeLessThanOrEqual(60);
		expect(first?.text.endsWith(',')).toBe(true);
		// Together the pieces still cover the sentence, in order.
		expect(shownOf(script).join(' ')).toBe(long);
	});

	it('cuts a very long later sentence into pieces under the limit', () => {
		const words = Array.from({ length: 120 }, (_, index) => `Word${index}`).join(' ');
		const script = speechScript(`Short. ${words}.`, { pieceMax: 100 });
		for (const piece of script.pieces) expect(piece.text.length).toBeLessThanOrEqual(100);
		expect(shownOf(script).join(' ')).toBe(`Short. ${words}.`);
	});

	it('gives an empty script for nothing readable', () => {
		expect(speechScript('').pieces).toEqual([]);
		expect(speechScript('---\n\n![[x.png]]').pieces).toEqual([]);
	});
});

describe('skipPhrasesFor', () => {
	it('speaks Norwegian phrases for a Norwegian voice, English otherwise', () => {
		expect(skipPhrasesFor('nb-NO-IselinNeural').code).toBe('Kodeblokk.');
		expect(skipPhrasesFor('alloy').code).toBe('Code block.');
	});
});

function tool(id: string): ToolEntry {
	return { kind: 'tool', id, name: 'Read', input: {}, result: 'ok', status: 'done', notification: null, report: null };
}

function turnOf(entries: TurnEntry[]): Turn {
	return { id: 't', prompt: 'p', entries, headings: [] };
}

describe('answerMarkdown', () => {
	it('is the prose after the last tool call only', () => {
		const turn = turnOf([
			{ kind: 'text', messageId: 'a', text: 'Let me look.' },
			tool('1'),
			{ kind: 'text', messageId: 'b', text: 'Still looking.' },
			tool('2'),
			{ kind: 'thinking', text: 'hmm' } as TurnEntry,
			{ kind: 'text', messageId: 'c', text: 'The answer.' },
			{ kind: 'text', messageId: 'd', text: 'More of it.' },
		]);
		expect(answerMarkdown(turn)).toBe('The answer.\n\nMore of it.');
		expect(answerEntries(turn).map((entry) => entry.messageId)).toEqual(['c', 'd']);
	});

	it('is all the prose of a turn without tool calls', () => {
		const turn = turnOf([
			{ kind: 'text', messageId: 'a', text: 'One.' },
			{ kind: 'text', messageId: 'b', text: 'Two.' },
		]);
		expect(answerMarkdown(turn)).toBe('One.\n\nTwo.');
	});

	it('is empty while the turn ends on a tool call', () => {
		expect(answerMarkdown(turnOf([{ kind: 'text', messageId: 'a', text: 'Looking.' }, tool('1')]))).toBe('');
	});
});
