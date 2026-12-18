/**
 * The images an agent looked at through a call (gjetr-live ADR-0018): a
 * screenshot tool's or an image file `Read` gave back. They are entries of the
 * turn that holds the call, addressed as `transcriptImage` reads them; images
 * next to each other, or those one run of calls looked at, draw as one row;
 * and a view given URLs fetches them by URL.
 */

import { describe, expect, it, vi } from 'vitest';
import { emptyTranscript, reduce, transcriptImage } from '../src/agents/claude/transcript';
import type { ImageEntry, ToolEntry, TurnEntry } from '../src/native/conversation';
import { turnItems } from '../src/native/toolCalls';
import { TurnRenderer, type ShownImage } from '../src/native/turnRenderer';
import { hostEl } from './fixtures/dom';

const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const image = (mediaType = 'image/png', data = PIXEL) => ({ type: 'image', source: { type: 'base64', media_type: mediaType, data } });

const LINES = [
	JSON.stringify({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'Look at both' } }),
	JSON.stringify({
		type: 'assistant',
		message: {
			id: 'm1',
			content: [
				{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: '/tmp/a.png' } },
				{ type: 'tool_use', id: 'toolu_2', name: 'mcp__playwright__browser_take_screenshot', input: {} },
			],
		},
	}),
	JSON.stringify({
		type: 'user',
		uuid: 'r1',
		message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [image()] }] },
	}),
	JSON.stringify({
		type: 'user',
		uuid: 'r2',
		message: {
			role: 'user',
			content: [
				{
					type: 'tool_result',
					tool_use_id: 'toolu_2',
					content: [{ type: 'text', text: 'Took a screenshot' }, image('image/jpeg', 'AAAA'), image('image/webp', 'BBBB')],
				},
			],
		},
	}),
	JSON.stringify({ type: 'assistant', message: { id: 'm2', content: [{ type: 'text', text: 'Both are red.' }] } }),
];
const TEXT = LINES.join('\n');

function entriesOf(lines: readonly string[]): TurnEntry[] {
	return reduce(emptyTranscript(), lines).state.turns[0]?.entries ?? [];
}

describe('images in a tool result', () => {
	it('are entries of the turn, after the calls, addressed by record and place', () => {
		const entries = entriesOf(LINES);
		expect(entries.map((e) => e.kind)).toEqual(['tool', 'tool', 'image', 'image', 'image', 'text']);
		expect(entries.filter((e): e is ImageEntry => e.kind === 'image')).toEqual([
			{ kind: 'image', id: 'r1#0', record: 'r1', index: 0, mediaType: 'image/png' },
			{ kind: 'image', id: 'r2#0', record: 'r2', index: 0, mediaType: 'image/jpeg' },
			{ kind: 'image', id: 'r2#1', record: 'r2', index: 1, mediaType: 'image/webp' },
		]);
	});

	it('keep the result text', () => {
		const call = entriesOf(LINES).find((e): e is ToolEntry => e.kind === 'tool' && e.id === 'toolu_2');
		expect(call?.result).toBe('Took a screenshot');
	});

	it('are read back from the transcript by their address', () => {
		expect(transcriptImage(TEXT, 'r1', 0)).toEqual({ mediaType: 'image/png', data: PIXEL });
		expect(transcriptImage(TEXT, 'r2', 1)).toEqual({ mediaType: 'image/webp', data: 'BBBB' });
		expect(transcriptImage(TEXT, 'r2', 2)).toBeNull();
	});

	it('are counted across every tool result of the record', () => {
		const lines = [
			LINES[0]!,
			LINES[1]!,
			JSON.stringify({
				type: 'user',
				uuid: 'r3',
				message: {
					role: 'user',
					content: [
						{ type: 'tool_result', tool_use_id: 'toolu_1', content: [image('image/png', 'ONE')] },
						{ type: 'tool_result', tool_use_id: 'toolu_2', content: [image('image/png', 'TWO')] },
					],
				},
			}),
		];
		const shown = entriesOf(lines).filter((e): e is ImageEntry => e.kind === 'image');
		expect(shown.map((e) => [e.record, e.index])).toEqual([
			['r3', 0],
			['r3', 1],
		]);
		expect(transcriptImage(lines.join('\n'), 'r3', 1)?.data).toBe('TWO');
	});

	it('are not added twice when the record is folded again', () => {
		const first = reduce(emptyTranscript(), LINES);
		const again = reduce(first.state, [LINES[2]!]);
		expect(again.state.turns[0]?.entries.filter((e) => e.kind === 'image')).toHaveLength(3);
	});

	it('leave a result without images as it was', () => {
		const lines = [
			LINES[0]!,
			LINES[1]!,
			JSON.stringify({ type: 'user', uuid: 'r4', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] } }),
		];
		expect(entriesOf(lines).map((e) => e.kind)).toEqual(['tool', 'tool']);
	});
});

describe('a row of images', () => {
	const img = (id: string): ImageEntry => ({ kind: 'image', id, record: id, index: 0, mediaType: 'image/png' });
	const tool = (id: string): ToolEntry => ({ kind: 'tool', id, name: 'Read', input: {}, status: 'done', result: '' }) as ToolEntry;
	const text = (id: string): TurnEntry => ({ kind: 'text', messageId: id, text: id });
	const shape = (entries: TurnEntry[]) =>
		turnItems(entries, 'highlight').map((item) =>
			item.kind === 'image' ? `image:${item.entries.map((e) => e.id).join(',')}` : item.kind === 'group' ? `group:${item.tools.length}` : item.kind,
		);

	it('holds images next to each other', () => {
		expect(shape([img('a'), img('b'), text('t')])).toEqual(['image:a,b', 'text']);
	});

	it('holds what one run of calls looked at, after the run', () => {
		expect(shape([tool('1'), img('a'), tool('2'), img('b'), text('t')])).toEqual(['group:2', 'image:a,b', 'text']);
	});

	it('ends where something visible comes between', () => {
		expect(shape([img('a'), text('t'), img('b')])).toEqual(['image:a', 'text', 'image:b']);
	});

	it('keeps a prompt’s images apart from those its calls looked at', () => {
		expect(shape([img('p'), tool('1'), img('a')])).toEqual(['image:p', 'group:1', 'image:a']);
	});
});

describe('images by URL', () => {
	function renderer(url: (entry: ImageEntry) => string | null) {
		const { el, host } = hostEl();
		const opened: [ShownImage, ImageEntry][] = [];
		const read = vi.fn(async () => null);
		const turns = new TurnRenderer(host, {
			presentation: () => 'highlight',
			vaultPath: () => '/vault',
			renderMarkdown: async () => {},
			resolveUri: () => null,
			readImage: read,
			imageUrl: url,
			openImage: (image, entry) => opened.push([image, entry]),
		});
		return { el, turns, opened, read };
	}
	const a: ImageEntry = { kind: 'image', id: 'r1#0', record: 'r1', index: 0, mediaType: 'image/png' };
	const b: ImageEntry = { kind: 'image', id: 'r2#0', record: 'r2', index: 0, mediaType: 'image/jpeg' };

	it('draws each thumbnail from its URL, side by side, and opens the one clicked', async () => {
		const { el, turns, opened, read } = renderer((entry) => `/gjetr-image/s/${entry.record}/${entry.index}`);

		turns.render({ id: 'u1', prompt: 'Look', entries: [a, b], headings: [] });
		await vi.waitFor(() => expect(el.findAll('herdr-native-image-thumb')).toHaveLength(2));

		expect(el.findAll('herdr-native-images')).toHaveLength(1);
		expect(el.findAll('herdr-native-image-thumb').map((t) => t.getAttribute('src'))).toEqual([
			'/gjetr-image/s/r1/0',
			'/gjetr-image/s/r2/0',
		]);
		el.findAll('herdr-native-image')[1]!.dispatch('click');
		await vi.waitFor(() => expect(opened).toEqual([[{ src: '/gjetr-image/s/r2/0', label: 'Image (JPEG)' }, b]]));
		expect(read).not.toHaveBeenCalled();
	});

	it('goes back to its label when the URL cannot be loaded', async () => {
		const { el, turns } = renderer(() => '/gjetr-image/s/gone/0');

		turns.render({ id: 'u1', prompt: 'Look', entries: [a], headings: [] });
		await vi.waitFor(() => expect(el.findAll('herdr-native-image-thumb')).toHaveLength(1));
		el.find('herdr-native-image-thumb').dispatch('error');

		expect(el.findAll('herdr-native-image-thumb')).toHaveLength(0);
		expect(el.find('herdr-native-image').textContent).toBe('Image (PNG)');
	});
});
