/**
 * The thread reducer (spec 0.12.0, §9.1, §9.2, §21.5, phase C1): Codex's
 * items into the neutral model, the monotone merge of snapshot and events,
 * and both phase S recordings folded to the state they must give, whatever
 * point of the event stream the snapshot was taken at.
 */

import { describe, expect, it } from 'vitest';
import { CODEX_VOCABULARY } from '../src/agents/codex/vocabulary';
import { offersNativeView, toolKindOf } from '../src/agents/format';
import type { ConversationState, Turn } from '../src/native/conversation';
import {
	COMMAND_OUTPUT_TAIL,
	emptyThread,
	reduceEarlier,
	reduceEvent,
	reduceSnapshot,
	type ThreadState,
} from '../src/codex/threadReducer';
import { parseNotification, type CodexEvent, type WireItem, type WireTurn } from '../src/codex/wire';
import { RECORDED_VERSIONS, recordedConnections } from './fixtures/codexRecording';
import { eventsOf, recordedEpoch, serverView, type RecordedEpoch } from './fixtures/codexThread';

const T = 'thread-1';

const user = (id: string, text: string, clientId: string | null = null): WireItem => ({
	type: 'userMessage',
	id,
	clientId,
	content: [{ type: 'text', text }],
});
const agent = (id: string, text: string, phase: 'final_answer' | 'commentary' | null = 'final_answer'): WireItem => ({
	type: 'agentMessage',
	id,
	text,
	phase,
});
const command = (id: string, status: 'inProgress' | 'completed' | 'failed' | 'declined', output: string | null = null): WireItem => ({
	type: 'commandExecution',
	id,
	command: 'ls',
	cwd: '/w',
	status,
	aggregatedOutput: output,
	exitCode: status === 'completed' ? 0 : null,
});
const turn = (id: string, status: WireTurn['status'], items: WireItem[], error: string | null = null): WireTurn => ({
	id,
	status,
	itemsView: 'full',
	items,
	error,
});

const started = (turnId: string): CodexEvent => ({ type: 'turnStarted', threadId: T, turn: turn(turnId, 'inProgress', []) });
const completed = (t: WireTurn): CodexEvent => ({ type: 'turnCompleted', threadId: T, turn: { ...t, itemsView: 'summary' } });
const itemStarted = (turnId: string, item: WireItem): CodexEvent => ({ type: 'itemStarted', threadId: T, turnId, item });
const itemCompleted = (turnId: string, item: WireItem): CodexEvent => ({ type: 'itemCompleted', threadId: T, turnId, item });
const delta = (turnId: string, itemId: string, text: string): CodexEvent => ({
	type: 'agentMessageDelta',
	threadId: T,
	turnId,
	itemId,
	delta: text,
});
const output = (turnId: string, itemId: string, text: string): CodexEvent => ({
	type: 'commandOutputDelta',
	threadId: T,
	turnId,
	itemId,
	delta: text,
});

function fold(snapshot: WireTurn[], events: CodexEvent[], epoch = 1, state: ThreadState = emptyThread()): ThreadState {
	reduceSnapshot(state, epoch, snapshot);
	for (const event of events) reduceEvent(state, epoch, event);
	return state;
}

/** What the view sees of a state: turns, prompts, entries, outcomes. */
const view = (state: ConversationState): unknown => JSON.parse(JSON.stringify(state.turns)) as unknown;

describe('§9.1: Codex items in the neutral model', () => {
	it('a turn: prompt, steer, phased text, thought, command, file change, search, MCP, compaction', () => {
		const state = fold(
			[
				turn('t1', 'completed', [
					user('u1', 'first'),
					{ type: 'reasoning', id: 'r1', summary: ['a', 'b'] },
					agent('a1', 'working', 'commentary'),
					user('u2', 'also this'),
					command('c1', 'completed', 'out\n'),
					{
						type: 'fileChange',
						id: 'f1',
						status: 'completed',
						changes: [{ path: '/w/a.md', kind: 'add', movePath: null, diff: '+a' }],
					},
					{ type: 'webSearch', id: 'w1', query: 'q' },
					{ type: 'mcpToolCall', id: 'm1', server: 's', tool: 't', status: 'failed' },
					{ type: 'contextCompaction', id: 'k1' },
					agent('a2', '# Done\nall good', 'final_answer'),
					agent('a3', 'plain', null),
				]),
			],
			[],
		);
		const t1 = state.turns[0] as Turn;
		expect(t1).toMatchObject({ id: 't1', prompt: 'first', outcome: 'completed', headings: [{ level: 1, text: 'Done' }] });
		expect(t1.entries).toEqual([
			{ kind: 'thinking', messageId: 'r1', text: 'a\n\nb' },
			{ kind: 'text', messageId: 'a1', text: 'working', phase: 'commentary' },
			{ kind: 'steer', text: 'also this' },
			{
				kind: 'tool',
				id: 'c1',
				name: 'commandExecution',
				input: { command: 'ls', cwd: '/w', exitCode: 0 },
				result: 'out\n',
				status: 'done',
				notification: null,
				report: null,
				row: { kind: 'command', exitCode: 0 },
			},
			{
				kind: 'tool',
				id: 'f1',
				name: 'fileChange',
				input: { changes: [{ path: '/w/a.md', kind: 'add', movePath: null, diff: '+a' }], path: '/w/a.md' },
				result: '+a',
				status: 'done',
				notification: null,
				report: null,
			},
			{ kind: 'tool', id: 'w1', name: 'webSearch', input: { query: 'q' }, result: null, status: 'done', notification: null, report: null },
			{ kind: 'tool', id: 'm1', name: 'mcpToolCall', input: { server: 's', tool: 't' }, result: null, status: 'error', notification: null, report: null },
			{ kind: 'compaction', summary: '' },
			{ kind: 'text', messageId: 'a2', text: '# Done\nall good', phase: 'final' },
			{ kind: 'text', messageId: 'a3', text: 'plain' },
		]);
		expect(toolKindOf('commandExecution', CODEX_VOCABULARY)).toBe('bash');
		expect(toolKindOf('fileChange', CODEX_VOCABULARY)).toBe('edit');
		expect(toolKindOf('webSearch', CODEX_VOCABULARY)).toBe('websearch');
		expect(toolKindOf('mcpToolCall', CODEX_VOCABULARY)).toBe('other');
	});

	it('command statuses: running, done, error, declined', () => {
		const state = fold(
			[turn('t1', 'inProgress', [command('c1', 'inProgress'), command('c2', 'completed'), command('c3', 'failed'), command('c4', 'declined')])],
			[],
		);
		expect(state.turns[0]?.entries.map((e) => (e.kind === 'tool' ? e.status : e.kind))).toEqual(['running', 'done', 'error', 'declined']);
	});

	it('an unknown item is a generic call named by its type, with its raw JSON', () => {
		const raw = { type: 'hookPrompt', id: 'h1', fragments: [{ text: 'x' }] };
		const state = fold([turn('t1', 'completed', [{ type: 'other', id: 'h1', itemType: 'hookPrompt', raw }])], []);
		const entry = state.turns[0]?.entries[0];
		expect(entry).toMatchObject({ kind: 'tool', id: 'h1', name: 'hookPrompt', status: 'unknown' });
		expect(entry?.kind === 'tool' && JSON.parse(entry.result ?? '')).toEqual(raw);
		expect(toolKindOf('hookPrompt', CODEX_VOCABULARY)).toBe('other');
	});

	it('outcomes: completed, interrupted as aborted, failed with its message once; a running turn has none', () => {
		const state = fold(
			[
				turn('t1', 'completed', [user('u1', 'a')]),
				turn('t2', 'interrupted', [user('u2', 'b')]),
				turn('t3', 'failed', [user('u3', 'c')], 'model unavailable'),
				turn('t4', 'inProgress', [user('u4', 'd')]),
			],
			[completed(turn('t3', 'failed', [], 'model unavailable'))],
		);
		expect(state.turns.map((t) => t.outcome ?? null)).toEqual(['completed', 'aborted', 'failed', null]);
		expect(state.turns[2]?.entries).toEqual([{ kind: 'notice', text: 'model unavailable', at: '', tone: 'warn' }]);
	});

	it('the vocabulary is not a format: the native view is still not offered for Codex by kind', () => {
		expect(CODEX_VOCABULARY).toMatchObject({ agent: 'codex', name: 'Codex', efforts: [], modes: ['ask', 'auto-review', 'full-access', 'read-only'] });
		expect(CODEX_VOCABULARY.commands.builtin()).toEqual([]);
		for (const kind of ['herdr', 'herdr-core', 'claude'] as const) expect(offersNativeView(kind, 'codex')).toBe(false);
	});
});

describe('§9.2: the merge rule (B22)', () => {
	it('turn/started: a turn that exists is left alone; an unknown one goes last', () => {
		const state = fold([turn('t1', 'completed', [user('u1', 'a')])], [started('t1'), started('t2')]);
		expect(state.turns.map((t) => [t.id, t.outcome ?? null, t.prompt])).toEqual([
			['t1', 'completed', 'a'],
			['t2', null, ''],
		]);
	});

	it('turn/completed always applies, and an outcome is never taken back', () => {
		const state = fold([turn('t1', 'inProgress', [user('u1', 'a')])], [completed(turn('t1', 'interrupted', []))]);
		expect(state.turns[0]?.outcome).toBe('aborted');
		// A later snapshot that still saw it running, and a late turn/started.
		reduceSnapshot(state, 2, [turn('t1', 'inProgress', [user('u1', 'a')])]);
		reduceEvent(state, 2, started('t1'));
		reduceEvent(state, 2, completed(turn('t1', 'completed', [])));
		expect(state.turns[0]?.outcome).toBe('aborted');
	});

	it('turn/completed is a summary: its items never replace or remove the turn\'s', () => {
		const state = fold([turn('t1', 'inProgress', [user('u1', 'a'), command('c1', 'completed', 'x')])], []);
		const before = view(state);
		reduceEvent(state, 1, completed(turn('t1', 'completed', [agent('zz', 'summary only')])));
		expect(state.turns[0]?.entries).toEqual((before as Turn[])[0]?.entries);
		expect(state.items.has('zz')).toBe(false);
	});

	it('item/started: an item that exists is left alone, whether from the snapshot or an event', () => {
		const state = fold([turn('t1', 'inProgress', [user('u1', 'a'), command('c1', 'completed', 'done')])], []);
		reduceEvent(state, 1, itemStarted('t1', command('c1', 'inProgress')));
		expect(state.turns[0]?.entries[0]).toMatchObject({ status: 'done', result: 'done' });
		reduceEvent(state, 1, itemStarted('t1', agent('a1', 'x')));
		reduceEvent(state, 1, itemStarted('t1', agent('a1', 'y')));
		expect(state.turns[0]?.entries[1]).toMatchObject({ kind: 'text', text: 'x' });
	});

	it('item/completed replaces what is there unless that has ended', () => {
		const state = fold([turn('t1', 'inProgress', [user('u1', 'a'), command('c1', 'inProgress')])], []);
		reduceEvent(state, 1, itemCompleted('t1', command('c1', 'completed', 'full')));
		expect(state.turns[0]?.entries[0]).toMatchObject({ status: 'done', result: 'full' });
		reduceEvent(state, 1, itemCompleted('t1', command('c1', 'failed', 'other')));
		expect(state.turns[0]?.entries[0]).toMatchObject({ status: 'done', result: 'full' });
	});

	it('deltas only for an item this epoch started, absent from the snapshot, not ended', () => {
		const state = fold([turn('t1', 'inProgress', [user('u1', 'a'), command('c1', 'inProgress', 'snap')])], []);
		// In the snapshot: frozen.
		reduceEvent(state, 1, output('t1', 'c1', '+more'));
		expect(state.turns[0]?.entries[0]).toMatchObject({ result: 'snap' });
		// Started in this epoch: previewed.
		reduceEvent(state, 1, itemStarted('t1', agent('a1', '')));
		reduceEvent(state, 1, delta('t1', 'a1', 'Hel'));
		reduceEvent(state, 1, delta('t1', 'a1', 'lo'));
		expect(state.turns[0]?.entries[1]).toMatchObject({ text: 'Hello' });
		// A delta for an item never started is dropped.
		reduceEvent(state, 1, delta('t1', 'a9', 'stray'));
		expect(state.items.has('a9')).toBe(false);
		// Ended: the completed item is the truth, and later deltas are dropped.
		reduceEvent(state, 1, itemCompleted('t1', agent('a1', 'Hello, world.')));
		reduceEvent(state, 1, delta('t1', 'a1', '!!'));
		expect(state.turns[0]?.entries[1]).toMatchObject({ text: 'Hello, world.' });
	});

	it('a delta of the previous epoch\'s item is dropped after a resync, and the item jumps to full text when it completes', () => {
		const state = fold([turn('t1', 'inProgress', [user('u1', 'a')])], [itemStarted('t1', agent('a1', '')), delta('t1', 'a1', 'par')]);
		// The next snapshot does not hold the streaming message (finding S1).
		reduceSnapshot(state, 2, [turn('t1', 'inProgress', [user('u1', 'a')])]);
		reduceEvent(state, 2, delta('t1', 'a1', 'tial'));
		expect(state.turns[0]?.entries[0]).toMatchObject({ text: 'par' });
		reduceEvent(state, 2, itemCompleted('t1', agent('a1', 'partial and done')));
		expect(state.turns[0]?.entries[0]).toMatchObject({ text: 'partial and done' });
	});

	it('reasoning summary deltas stream into the thinking entry under the same guard, and the completed item replaces them', () => {
		// Raw notifications as the server sends them (schema of Codex 0.178.0), through the parser.
		const note = (method: string, params: Record<string, unknown>): CodexEvent => {
			const event = parseNotification(method, { threadId: T, turnId: 't1', ...params });
			if (!event) throw new Error(`${method} did not parse`);
			return event;
		};
		const thought = (itemId: string, delta: string, summaryIndex = 0): CodexEvent =>
			note('item/reasoning/summaryTextDelta', { itemId, delta, summaryIndex });
		const reasoning = (id: string, summary: string[]): WireItem => ({ type: 'reasoning', id, summary });
		const state = fold([turn('t1', 'inProgress', [user('u1', 'a'), reasoning('r0', ['snap'])])], []);
		// In the snapshot: frozen.
		reduceEvent(state, 1, thought('r0', '+more'));
		expect(state.turns[0]?.entries[0]).toMatchObject({ kind: 'thinking', text: 'snap' });
		// Started in this epoch: streamed.
		reduceEvent(state, 1, note('item/started', { item: { type: 'reasoning', id: 'r1', summary: [], content: [] } }));
		reduceEvent(state, 1, thought('r1', '**Plan'));
		reduceEvent(state, 1, thought('r1', 'ning**'));
		expect(state.turns[0]?.entries[1]).toMatchObject({ kind: 'thinking', messageId: 'r1', text: '**Planning**' });
		// A delta for an item never started is dropped, and adds nothing.
		reduceEvent(state, 1, thought('r9', 'stray'));
		expect(state.items.has('r9')).toBe(false);
		// An agent-message delta does not write into a thought, nor a thought delta into a message.
		reduceEvent(state, 1, delta('t1', 'r1', 'wrong'));
		reduceEvent(state, 1, itemStarted('t1', agent('a1', '')));
		reduceEvent(state, 1, thought('a1', 'wrong'));
		expect(state.turns[0]?.entries[1]).toMatchObject({ text: '**Planning**' });
		expect(state.turns[0]?.entries[2]).toMatchObject({ kind: 'text', text: '' });
		// Another epoch's delta is dropped.
		reduceEvent(state, 2, thought('r1', 'late'));
		expect(state.turns[0]?.entries[1]).toMatchObject({ text: '**Planning**' });
		// Completed: the item is the truth, and later deltas are dropped.
		reduceEvent(state, 1, note('item/completed', { item: { type: 'reasoning', id: 'r1', summary: ['**Planning**', 'Then more.'], content: [] } }));
		reduceEvent(state, 1, thought('r1', '!!', 1));
		expect(state.turns[0]?.entries[1]).toMatchObject({ kind: 'thinking', text: '**Planning**\n\nThen more.' });
	});

	it('a summary section streamed after another starts after a blank line, as the completed item has it', () => {
		const note = (method: string, params: Record<string, unknown>): CodexEvent => {
			const event = parseNotification(method, { threadId: T, turnId: 't1', ...params });
			if (!event) throw new Error(`${method} did not parse`);
			return event;
		};
		const thought = (delta: string, summaryIndex: number): CodexEvent =>
			note('item/reasoning/summaryTextDelta', { itemId: 'r1', delta, summaryIndex });
		const state = fold([turn('t1', 'inProgress', [user('u1', 'a')])], []);
		reduceEvent(state, 1, note('item/started', { item: { type: 'reasoning', id: 'r1', summary: [], content: [] } }));
		reduceEvent(state, 1, thought('**Reading**\n\nAll ', 0));
		reduceEvent(state, 1, thought('done', 0));
		reduceEvent(state, 1, thought('**Checking', 1));
		reduceEvent(state, 1, thought(' tests**', 1));
		reduceEvent(state, 1, thought('**Last**', 2));
		const streamed = state.turns[0]?.entries[0];
		const summary = ['**Reading**\n\nAll done', '**Checking tests**', '**Last**'];
		reduceEvent(state, 1, note('item/completed', { item: { type: 'reasoning', id: 'r1', summary, content: [] } }));
		const final = state.turns[0]?.entries[0];
		expect(final).toMatchObject({ kind: 'thinking', text: summary.join('\n\n') });
		expect(streamed?.kind === 'thinking' && streamed.text).toBe(final?.kind === 'thinking' && final.text);
	});

	it('a prompt is spoken only when the whole message is the delegation envelope', () => {
		const said = (text: string): Turn | undefined => fold([turn('t1', 'completed', [user('u1', text)])], []).turns[0];
		// An example inside a typed prompt stays a typed prompt, verbatim.
		const example = 'explain this XML: <realtime_delegation>\n  <input>do it</input>\n</realtime_delegation>';
		expect(said(example)).toMatchObject({ prompt: example });
		expect(said(example)?.promptFacts?.spoken).toBeUndefined();
		const trailing = '<realtime_delegation>\n  <input>do it</input>\n</realtime_delegation>\nwhat does this mean?';
		expect(said(trailing)).toMatchObject({ prompt: trailing });
		// Everything Codex emits: a source before the input, a transcript after it, surrounding whitespace.
		const flushed =
			'\n<realtime_delegation>\n  <source>transcript_tail_flush</source>\n  <input>do it</input>\n  <transcript_delta>user: do it</transcript_delta>\n</realtime_delegation>\n';
		expect(said(flushed)).toMatchObject({ prompt: 'do it', promptFacts: { spoken: true } });
	});

	it('a spoken prompt comes back with exactly the escapes Codex’s envelope put in, each undone once', () => {
		const said = (text: string): Turn | undefined => fold([turn('t1', 'completed', [user('u1', text)])], []).turns[0];
		const escaped = '<realtime_delegation>\n  <input>use a &lt; b &amp;&amp; c &gt; d, &amp;lt; &quot;x&quot; &#39;</input>\n</realtime_delegation>';
		expect(said(escaped)).toMatchObject({ prompt: 'use a < b && c > d, &lt; &quot;x&quot; &#39;', promptFacts: { spoken: true } });
	});

	it('a running command keeps the last 64 KB of its output', () => {
		const state = fold([turn('t1', 'inProgress', [user('u1', 'a')])], [itemStarted('t1', command('c1', 'inProgress'))]);
		reduceEvent(state, 1, output('t1', 'c1', 'x'.repeat(COMMAND_OUTPUT_TAIL)));
		reduceEvent(state, 1, output('t1', 'c1', 'tail'));
		const entry = state.turns[0]?.entries[0];
		expect(entry?.kind === 'tool' && entry.result?.length).toBe(COMMAND_OUTPUT_TAIL);
		expect(entry?.kind === 'tool' && entry.result?.endsWith('tail')).toBe(true);
	});

	it('anything of another epoch is dropped', () => {
		const state = fold([turn('t1', 'inProgress', [user('u1', 'a')])], [], 2);
		reduceEvent(state, 1, itemCompleted('t1', agent('a1', 'old link')));
		reduceEvent(state, 3, started('t9'));
		expect(state.turns).toHaveLength(1);
		expect(state.turns[0]?.entries).toEqual([]);
	});

	it('a snapshot keeps what it lacks, adds what it has, and places it among what is held', () => {
		const state = fold([turn('t2', 'completed', [user('u2', 'b'), agent('a2', 'B')])], []);
		// A later snapshot: an older turn appears before, an item the state lacked goes where the snapshot has it.
		reduceSnapshot(state, 2, [
			turn('t1', 'completed', [user('u1', 'a')]),
			turn('t2', 'completed', [user('u2', 'b'), command('c2', 'completed'), agent('a2', 'B')]),
			turn('t3', 'inProgress', [user('u3', 'c')]),
		]);
		expect(state.turns.map((t) => t.id)).toEqual(['t1', 't2', 't3']);
		expect(state.turns[1]?.entries.map((e) => (e.kind === 'tool' ? e.id : e.kind))).toEqual(['c2', 'text']);
		// A snapshot that lacks turns and items removes nothing.
		reduceSnapshot(state, 3, [turn('t3', 'inProgress', [user('u3', 'c')])]);
		expect(state.turns.map((t) => t.id)).toEqual(['t1', 't2', 't3']);
		expect(state.turns[1]?.entries).toHaveLength(2);
	});

	it('an earlier page goes before the held turns', () => {
		const state = fold([turn('t3', 'completed', [user('u3', 'c')])], []);
		const result = reduceEarlier(state, [turn('t1', 'completed', [user('u1', 'a')]), turn('t2', 'completed', [user('u2', 'b')])]);
		expect(state.turns.map((t) => t.id)).toEqual(['t1', 't2', 't3']);
		expect(result.changedTurnIds).toEqual(['t1', 't2']);
	});

	it('plan and diff are kept per turn, each update replacing the last', () => {
		const state = fold([turn('t1', 'inProgress', [user('u1', 'a')])], []);
		reduceEvent(state, 1, { type: 'turnPlanUpdated', threadId: T, turnId: 't1', explanation: null, plan: [{ step: 'one', status: 'pending' }] });
		reduceEvent(state, 1, {
			type: 'turnPlanUpdated',
			threadId: T,
			turnId: 't1',
			explanation: 'why',
			plan: [{ step: 'one', status: 'completed' }],
		});
		reduceEvent(state, 1, { type: 'turnDiffUpdated', threadId: T, turnId: 't1', diff: 'd1' });
		reduceEvent(state, 1, { type: 'turnDiffUpdated', threadId: T, turnId: 't1', diff: 'd2' });
		expect(state.plans.get('t1')).toEqual({ explanation: 'why', steps: [{ step: 'one', status: 'completed' }] });
		expect(state.diffs.get('t1')).toBe('d2');
	});

	it('§11.4: the plan is one to-do entry in its turn, replaced in place, and the diff is the turn\'s', () => {
		const state = fold([turn('t1', 'inProgress', [user('u1', 'a'), agent('a1', 'first', 'commentary')])], []);
		const planned = reduceEvent(state, 1, {
			type: 'turnPlanUpdated',
			threadId: T,
			turnId: 't1',
			explanation: null,
			plan: [
				{ step: 'one', status: 'inProgress' },
				{ step: 'two', status: 'pending' },
			],
		});
		expect(planned.changedTurnIds).toEqual(['t1']);
		reduceEvent(state, 1, itemCompleted('t1', agent('a2', 'later', 'commentary')));
		reduceEvent(state, 1, {
			type: 'turnPlanUpdated',
			threadId: T,
			turnId: 't1',
			explanation: 'because',
			plan: [
				{ step: 'one', status: 'completed' },
				{ step: 'two', status: 'other' },
			],
		});
		const t1 = state.turns[0] as Turn;
		expect(t1.entries.map((entry) => entry.kind)).toEqual(['text', 'tool', 'text']);
		expect(t1.entries[1]).toMatchObject({
			id: 'plan:t1',
			name: 'plan',
			input: {
				explanation: 'because',
				todos: [
					{ content: 'one', status: 'completed' },
					{ content: 'two', status: 'pending' },
				],
			},
		});
		expect(toolKindOf('plan', CODEX_VOCABULARY)).toBe('todo');
		const diffed = reduceEvent(state, 1, { type: 'turnDiffUpdated', threadId: T, turnId: 't1', diff: 'd1' });
		expect(diffed.changedTurnIds).toEqual(['t1']);
		reduceEvent(state, 1, { type: 'turnDiffUpdated', threadId: T, turnId: 't1', diff: 'd2' });
		expect(t1.diff).toBe('d2');
	});

	it('§11.2: a command row carries its exit code, an unknown item opens to its raw JSON', () => {
		const state = fold(
			[turn('t1', 'completed', [user('u1', 'a'), command('c1', 'failed', 'boom'), { type: 'other', id: 'x1', itemType: 'imageView', raw: { a: 1 } }])],
			[],
		);
		const t1 = state.turns[0] as Turn;
		expect(t1.entries[0]).toMatchObject({ row: { kind: 'command', exitCode: null }, status: 'error', result: 'boom' });
		expect(t1.entries[1]).toMatchObject({ name: 'imageView', row: { kind: 'item' }, result: '{\n  "a": 1\n}' });
	});

	it('says which user messages it saw first, with their client ids, and what ended', () => {
		const state = emptyThread();
		const snap = reduceSnapshot(state, 1, [turn('t1', 'inProgress', [user('u1', 'a', 'gjetr:c:i1'), command('c1', 'inProgress')])]);
		expect(snap.messages).toEqual([{ itemId: 'u1', turnId: 't1', clientId: 'gjetr:c:i1', live: false }]);
		expect(snap.endedItems).toEqual(['u1']);
		const live = reduceEvent(state, 1, itemStarted('t1', user('u2', 'b', 'tui-uuid')));
		expect(live.messages).toEqual([{ itemId: 'u2', turnId: 't1', clientId: 'tui-uuid', live: true }]);
		expect(reduceEvent(state, 1, itemCompleted('t1', user('u2', 'b', 'tui-uuid'))).messages).toEqual([]);
		expect(reduceEvent(state, 1, itemCompleted('t1', command('c1', 'declined'))).endedItems).toEqual(['c1']);
		expect(reduceEvent(state, 1, completed(turn('t1', 'completed', []))).endedTurns).toEqual(['t1']);
	});
});

// ---------------------------------------------------------------------------
// The recordings

/** Every recorded epoch that opened a thread, per version. */
function epochs(version: string): RecordedEpoch[] {
	return recordedConnections(version)
		.map(recordedEpoch)
		.filter((epoch): epoch is RecordedEpoch => epoch !== null);
}

/** What must never go backwards (§6.1, §9.2): per turn, its outcome, prompt, entry count and finished calls. */
interface Marks {
	turns: { id: string; outcome: string | null; prompt: string; entries: number; finished: Map<string, string> }[];
}

function marks(state: ConversationState): Marks {
	return {
		turns: state.turns.map((turn) => {
			const finished = new Map<string, string>();
			for (const e of turn.entries) if (e.kind === 'tool' && e.status !== 'running' && e.status !== 'pending') finished.set(e.id, e.status);
			return { id: turn.id, outcome: turn.outcome ?? null, prompt: turn.prompt, entries: turn.entries.length, finished };
		}),
	};
}

function expectForward(before: Marks, state: ConversationState, where: string): void {
	const now = new Map(marks(state).turns.map((turn) => [turn.id, turn]));
	for (const turn of before.turns) {
		const after = now.get(turn.id);
		if (!after) throw new Error(`${where}: turn ${turn.id} went`);
		if (turn.outcome && after.outcome !== turn.outcome) throw new Error(`${where}: outcome of ${turn.id} went back`);
		if (turn.prompt && after.prompt !== turn.prompt) throw new Error(`${where}: prompt of ${turn.id} changed`);
		if (after.entries < turn.entries) throw new Error(`${where}: entries of ${turn.id} went`);
		for (const [id, status] of turn.finished) {
			if (after.finished.get(id) !== status) throw new Error(`${where}: call ${id} went from ${status} to ${after.finished.get(id)}`);
		}
	}
}

/**
 * `state` without the messages that never complete, after checking that what
 * it shows of one is a prefix of the same message in `reference`.
 */
function withoutStreaming(state: ThreadState, reference: ThreadState, completes: Set<string>, where: string): ConversationState {
	const full = new Map<string, string>();
	for (const turn of reference.turns) for (const e of turn.entries) if (e.kind === 'text') full.set(e.messageId, e.text);
	const streaming = (e: Turn['entries'][number]): boolean => e.kind === 'text' && !completes.has(e.messageId) && state.items.get(e.messageId)?.liveEpoch !== null;
	// The plan and the diff come only as events, never in a snapshot (§11.4): a resync misses what fell in its gap.
	return {
		raw: {},
		turns: state.turns.map(({ diff: _diff, ...turn }) => ({
			...turn,
			entries: turn.entries.filter((e) => {
				if (e.kind === 'tool' && e.id.startsWith('plan:')) return false;
				if (!streaming(e) || e.kind !== 'text') return true;
				expect(full.get(e.messageId)?.startsWith(e.text), `${where}: ${e.messageId}`).toBe(true);
				return false;
			}),
		})),
	};
}

describe.each(RECORDED_VERSIONS)('Codex %s recordings through the reducer', (version) => {
	const all = epochs(version);

	it('every recorded epoch folds forward at every step', () => {
		expect(all.length).toBeGreaterThan(5);
		for (const epoch of all) {
			const state = emptyThread();
			reduceSnapshot(state, 1, epoch.turns);
			for (const [at, event] of eventsOf(epoch).entries()) {
				const before = marks(state);
				reduceEvent(state, 1, event);
				expectForward(before, state, `${epoch.connection.client} event ${at}`);
			}
		}
	});

	it('every point the snapshot could have been taken at gives the same end state, going forward all the way', () => {
		for (const epoch of all) {
			const events = eventsOf(epoch);
			const reference = view(fold(epoch.turns, events));
			for (let k = 0; k <= events.length; k++) {
				// The server computed the snapshot after k events; all of them still come after it.
				const state = emptyThread();
				reduceSnapshot(state, 1, serverView(epoch.turns, events.slice(0, k)));
				for (const event of events) {
					const before = marks(state);
					reduceEvent(state, 1, event);
					expectForward(before, state, `${epoch.connection.client} k=${k}`);
				}
				expect(view(state), `${epoch.connection.client} snapshot after ${k} of ${events.length}`).toEqual(reference);
			}
		}
	});

	it('a resync at every point of an epoch ends where the unbroken epoch ends', () => {
		for (const epoch of all) {
			const events = eventsOf(epoch);
			// A message that never completes (an interrupted turn's, finding S1) is only ever its deltas: after a
			// resync it stands where the old epoch left it, or is not there at all (§9.2).
			const completes = new Set(events.flatMap((e) => (e.type === 'itemCompleted' ? [e.item.id] : [])));
			const reference = fold(epoch.turns, events);
			for (let k = 0; k <= events.length; k++) {
				// Epoch 1 saw k events, then broke. Epoch 2's snapshot came after j more; it gets the events from
				// the snapshot on, and up to three from just before it, which the snapshot already holds.
				for (const j of new Set([0, 1, Math.floor((events.length - k) / 2), events.length - k])) {
					if (k + j > events.length) continue;
					for (let overlap = 0; overlap <= Math.min(3, j); overlap++) {
						const state = fold(epoch.turns, events.slice(0, k));
						const before = marks(state);
						reduceSnapshot(state, 2, serverView(epoch.turns, events.slice(0, k + j)));
						expectForward(before, state, `${epoch.connection.client} resync k=${k} j=${j}`);
						for (const event of events.slice(k + j - overlap)) reduceEvent(state, 2, event);
						const where = `${epoch.connection.client} resync after ${k}, snapshot after ${k + j}, overlap ${overlap}`;
						expect(view(withoutStreaming(state, reference, completes, where)), where).toEqual(
							view(withoutStreaming(reference, reference, completes, where)),
						);
					}
				}
			}
		}
	});

	it('G3, strictly: snapshot plus events equals a fresh thread/read, page, content and order', () => {
		const withRead = all.filter((epoch) => epoch.read);
		expect(withRead.map((epoch) => epoch.connection.client)).toEqual(['native-g3', 'native-brk']);
		for (const epoch of withRead) {
			const read = epoch.read!;
			const events = epoch.deliveries.slice(0, read.at).flatMap((d) => (d.type === 'event' ? [d.event] : []));
			const state = fold(epoch.turns, events);
			const fresh = fold(read.turns, []);
			const held = new Set(state.turns.map((t) => t.id));
			expect(state.turns.length).toBeGreaterThan(0);
			expect(view(state)).toEqual(view({ turns: fresh.turns.filter((t) => held.has(t.id)), raw: {} }));
			// The page is the newest turns of the thread.
			expect(fresh.turns.slice(-state.turns.length).map((t) => t.id)).toEqual(state.turns.map((t) => t.id));
		}
	});

	it('the interrupt, steer and file-change epoch gives the expected conversation', () => {
		const epoch = all.find((e) => e.connection.client === 'native-brk2')!;
		const state = fold(epoch.turns, eventsOf(epoch));
		const shape = state.turns.map((t) => ({
			prompt: t.prompt,
			outcome: t.outcome ?? null,
			entries: t.entries.map((e) =>
				e.kind === 'tool' ? `${e.name}:${e.status}` : e.kind === 'text' ? `text:${e.phase ?? '-'}` : e.kind === 'steer' ? `steer:${e.text}` : e.kind,
			),
		}));
		// The rig's stub writes no phase. 0.172.0's history leaves out the declined command (finding: S1).
		const n1d = version === '0.172.0' ? ['text:-'] : ['commandExecution:declined', 'text:-'];
		expect(shape).toEqual([
			{ prompt: 'typed in tui after n1a', outcome: 'completed', entries: ['text:-'] },
			{ prompt: 'run n1d', outcome: 'completed', entries: n1d },
			{ prompt: 'typed in tui after n1d', outcome: 'completed', entries: ['text:-'] },
			{ prompt: 'run brk', outcome: 'completed', entries: ['commandExecution:done', 'text:-'] },
			{ prompt: 'run brk2', outcome: 'completed', entries: ['commandExecution:done', 'text:-'] },
			{ prompt: 'slow s1', outcome: 'aborted', entries: ['text:-'] },
			{ prompt: 'slow s2', outcome: 'completed', entries: ['text:-', 'steer:steered text', 'text:-'] },
			{ prompt: 'slow s3', outcome: 'completed', entries: ['text:-', 'steer:second while running', 'text:-'] },
			{ prompt: 'patch pf', outcome: 'completed', entries: ['fileChange:done', 'text:-'] },
		]);
		// The file change kept its path and diff; the diff of its turn is there for the later UI.
		const patch = state.turns.at(-1)!;
		expect(patch.entries[0]).toMatchObject({ input: { path: expect.stringContaining('pf.txt') as unknown } });
		expect(state.diffs.get(patch.id)).toContain('+hello pf');
	});
});
