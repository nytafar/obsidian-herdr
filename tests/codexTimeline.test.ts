/**
 * The native view's timeline for managed Codex (spec 0.12.0, §11.2, §11.4,
 * phases D2 and D3): command rows with their exit code and folded output,
 * which streams; an unknown item as a generic row over its raw JSON; a file
 * change as a line per file with what was done to it; the turn's outcome;
 * the plan as the to-do list with its explanation; the diff as one folded
 * block per turn, each update replacing the last.
 */

import { describe, expect, it } from 'vitest';
import { hostEl, type FakeElement } from './fixtures/dom';
import { CODEX_VOCABULARY } from '../src/agents/codex/vocabulary';
import { TurnRenderer, DIFF_TITLE, diffMarkdown, outcomeText } from '../src/native/turnRenderer';
import { FoldMemory } from '../src/native/foldMemory';
import { emptyThread, reduceEvent, reduceSnapshot } from '../src/codex/threadReducer';
import type { CodexEvent, WireItem, WireTurn } from '../src/codex/wire';
import type { ToolEntry, Turn } from '../src/native/conversation';
import { fileChangeLine, toolLabel } from '../src/native/toolCalls';

const T = 'thread-1';
const VAULT = '/vault';

const user = (id: string, text: string): WireItem => ({ type: 'userMessage', id, clientId: null, content: [{ type: 'text', text }] });
const command = (
	id: string,
	status: 'inProgress' | 'completed' | 'failed',
	output: string | null,
	exitCode: number | null,
): WireItem => ({
	type: 'commandExecution',
	id,
	command: 'npm test',
	cwd: '/w',
	status,
	aggregatedOutput: output,
	exitCode,
});
const wireTurn = (id: string, status: WireTurn['status'], items: WireItem[], error: string | null = null): WireTurn => ({
	id,
	status,
	itemsView: 'full',
	items,
	error,
});

function setup(folds = new FoldMemory()) {
	const { el, host } = hostEl();
	const rendered: string[] = [];
	const renderer = new TurnRenderer(host, {
		presentation: () => 'highlight',
		vaultPath: () => VAULT,
		renderMarkdown: (markdown, target) => {
			rendered.push(markdown);
			(target as unknown as FakeElement).appendText(markdown);
			return Promise.resolve();
		},
		resolveUri: () => null,
		folds,
		toolTable: () => CODEX_VOCABULARY,
	});
	return { el, renderer, rendered };
}

/** The reader clicking a disclosure's summary: the browser flips it, then fires `toggle`. */
function click(details: FakeElement): void {
	details.open = !details.open;
	details.dispatch('toggle');
}

describe('§11.2: command rows, unknown items and outcomes', () => {
	it('a command reads as a command with its exit code, folded over its output', () => {
		const state = emptyThread();
		reduceSnapshot(state, 1, [wireTurn('t1', 'completed', [user('u1', 'go'), command('c1', 'failed', 'one\ntwo\n', 1)])]);
		const { el, renderer } = setup();
		renderer.render(state.turns[0] as Turn, null);
		const row = el.find('herdr-native-tool-opens');
		expect(row.find('herdr-native-tool-text').textContent).toBe('Command npm test');
		expect(row.find('herdr-native-tool-exit').textContent).toBe('exit 1');
		expect(row.find('herdr-native-tool-output').textContent).toBe('one\ntwo\n');
		expect(row.open).toBe(false);
		expect(row.hasClass('is-error')).toBe(true);
		expect(el.find('herdr-native-tools-counts').textContent).toContain('1 command');
	});

	it('streams a running command’s output into its row, which stays open as the reader opened it', () => {
		const state = emptyThread();
		reduceSnapshot(state, 1, [wireTurn('t1', 'inProgress', [user('u1', 'go')])]);
		reduceEvent(state, 1, { type: 'itemStarted', threadId: T, turnId: 't1', item: command('c1', 'inProgress', null, null) });
		reduceEvent(state, 1, { type: 'commandOutputDelta', threadId: T, turnId: 't1', itemId: 'c1', delta: 'first\n' });
		const { el, renderer } = setup();
		renderer.render(state.turns[0] as Turn, 'working');
		const row = el.find('herdr-native-tool-opens');
		expect(row.findAll('herdr-native-tool-exit')).toHaveLength(0);
		click(row);
		reduceEvent(state, 1, { type: 'commandOutputDelta', threadId: T, turnId: 't1', itemId: 'c1', delta: 'second\n' });
		renderer.render(state.turns[0] as Turn, 'working');
		const again = el.find('herdr-native-tool-opens');
		expect(again).not.toBe(row);
		expect(again.open).toBe(true);
		expect(again.find('herdr-native-tool-output').textContent).toBe('first\nsecond\n');
		reduceEvent(state, 1, {
			type: 'itemCompleted',
			threadId: T,
			turnId: 't1',
			item: command('c1', 'completed', 'first\nsecond\n', 0),
		});
		renderer.render(state.turns[0] as Turn, 'working');
		expect(el.find('herdr-native-tool-exit').textContent).toBe('exit 0');
	});

	it('a command without output is one line, like any other row', () => {
		const state = emptyThread();
		reduceSnapshot(state, 1, [wireTurn('t1', 'completed', [user('u1', 'go'), command('c1', 'completed', '', 0)])]);
		const { el, renderer } = setup();
		renderer.render(state.turns[0] as Turn, null);
		expect(el.findAll('herdr-native-tool-opens')).toHaveLength(0);
		expect(el.find('herdr-native-tool').textContent).toBe('Command npm test');
	});

	it('an item Gjetr does not read is a generic row over its raw JSON', () => {
		const state = emptyThread();
		reduceSnapshot(state, 1, [
			wireTurn('t1', 'completed', [user('u1', 'go'), { type: 'other', id: 'x1', itemType: 'imageView', raw: { path: '/a.png' } }]),
		]);
		const { el, renderer } = setup();
		renderer.render(state.turns[0] as Turn, null);
		const row = el.find('herdr-native-tool-opens');
		expect(row.find('herdr-native-tool-text').textContent).toBe('imageView');
		expect(row.find('herdr-native-tool-output').textContent).toContain('"path": "/a.png"');
	});

	it('says "Interrupted" under a turn the user stopped, and a failure once', () => {
		const state = emptyThread();
		reduceSnapshot(state, 1, [
			wireTurn('t1', 'interrupted', [user('u1', 'go')]),
			wireTurn('t2', 'failed', [user('u2', 'again')], 'model overloaded'),
			wireTurn('t3', 'failed', [user('u3', 'once more')]),
			wireTurn('t4', 'completed', [user('u4', 'fine')]),
		]);
		expect(state.turns.map(outcomeText)).toEqual(['Interrupted', '', 'Failed', '']);
		const { el, renderer } = setup();
		for (const turn of state.turns) renderer.render(turn, null);
		expect(el.findAll('herdr-native-outcome').map((line) => line.textContent)).toEqual(['Interrupted', 'Failed']);
		expect(el.find('herdr-native-notice').textContent).toBe('model overloaded');
	});
});

describe('§11.2: file changes, a line per file', () => {
	it('names each file with what was done to it, the vault’s as links', () => {
		const state = emptyThread();
		reduceSnapshot(state, 1, [
			wireTurn('t1', 'completed', [
				user('u1', 'go'),
				{
					type: 'fileChange',
					id: 'f1',
					status: 'completed',
					changes: [
						{ path: `${VAULT}/notes/a.md`, kind: 'add', movePath: null, diff: '+a' },
						{ path: '/elsewhere/b.ts', kind: 'delete', movePath: null, diff: '-b' },
						{ path: `${VAULT}/c.md`, kind: 'update', movePath: `${VAULT}/d.md`, diff: '' },
					],
				},
			]),
		]);
		const { el, renderer } = setup();
		renderer.render(state.turns[0] as Turn, null);
		const lines = el.findAll('herdr-native-change-file').map((line) => line.textContent);
		expect(lines).toEqual(['Created notes/a', 'Deleted /elsewhere/b.ts', 'Moved c to d']);
	});

	it('words a change that has not landed as any change', () => {
		expect(fileChangeLine('running', { path: 'a', kind: 'add', movePath: null })).toEqual({ lead: 'Updating ', trail: '…' });
		expect(fileChangeLine('declined', { path: 'a', kind: 'delete', movePath: null }).lead).toBe('Declined to update ');
	});

	it('calls the item types by words, and an unknown one by its type', () => {
		const entry: ToolEntry = { kind: 'tool', id: 'x', name: 'mcpToolCall', input: {}, result: null, status: 'done', notification: null, report: null };
		expect(toolLabel(entry, CODEX_VOCABULARY)).toBe('MCP tool');
		expect(toolLabel({ ...entry, name: 'imageView' }, CODEX_VOCABULARY)).toBe('imageView');
		expect(toolLabel({ ...entry, name: 'Bash' })).toBe('Bash');
	});
});

describe('§11.4: the plan and the diff', () => {
	const planned = (explanation: string | null, steps: [string, 'pending' | 'inProgress' | 'completed'][]): CodexEvent => ({
		type: 'turnPlanUpdated',
		threadId: T,
		turnId: 't1',
		explanation,
		plan: steps.map(([step, status]) => ({ step, status })),
	});

	it('draws the plan as the to-do list in its turn, its explanation over it, each update in its place', () => {
		const state = emptyThread();
		reduceSnapshot(state, 1, [wireTurn('t1', 'inProgress', [user('u1', 'go')])]);
		reduceEvent(state, 1, planned(null, [['Read', 'inProgress'], ['Write', 'pending']]));
		const { el, renderer } = setup();
		renderer.render(state.turns[0] as Turn, 'working');
		expect(el.find('herdr-native-todo-summary').textContent).toBe('Updated the to-do list · 0 of 2 done');
		expect(el.findAll('herdr-native-todo-explanation')).toHaveLength(0);
		reduceEvent(state, 1, planned('Reading first', [['Read', 'completed'], ['Write', 'inProgress']]));
		renderer.render(state.turns[0] as Turn, 'working');
		expect(el.findAll('herdr-native-todo')).toHaveLength(1);
		expect(el.find('herdr-native-todo-summary').textContent).toBe('Updated the to-do list · 1 of 2 done');
		expect(el.find('herdr-native-todo-explanation').textContent).toBe('Reading first');
		expect(el.findAll('herdr-native-checklist-item').map((item) => item.hasClass('is-in-progress'))).toEqual([false, true]);
	});

	it('draws the diff as one folded block at the end of the turn, rendered when opened, replaced by each update', () => {
		const state = emptyThread();
		reduceSnapshot(state, 1, [wireTurn('t1', 'inProgress', [user('u1', 'go')])]);
		reduceEvent(state, 1, { type: 'turnDiffUpdated', threadId: T, turnId: 't1', diff: '+one\n' });
		const { el, renderer, rendered } = setup();
		renderer.render(state.turns[0] as Turn, 'working');
		const block = el.find('herdr-native-diff');
		expect(block.find('herdr-native-diff-summary').textContent).toBe(DIFF_TITLE);
		expect(block.open).toBe(false);
		expect(rendered).toEqual([]);
		click(block);
		expect(rendered).toEqual(['```diff\n+one\n```']);
		renderer.render(state.turns[0] as Turn, 'working');
		expect(el.find('herdr-native-diff')).toBe(block);
		reduceEvent(state, 1, { type: 'turnDiffUpdated', threadId: T, turnId: 't1', diff: '+two\n' });
		renderer.render(state.turns[0] as Turn, 'working');
		const next = el.find('herdr-native-diff');
		expect(next).not.toBe(block);
		expect(next.open).toBe(true);
		expect(rendered.at(-1)).toBe('```diff\n+two\n```');
		expect(el.findAll('herdr-native-diff')).toHaveLength(1);
	});

	it('fences a diff longer than any backticks in it', () => {
		expect(diffMarkdown('+ ```js\n')).toBe('````diff\n+ ```js\n````');
	});
});
