/**
 * What the reducers read out of the records beyond the conversation's words
 * (issue #224): how and when a turn ended and how long it took, the mode a
 * prompt was sent in, a call's times, a refused call, the runtime's own
 * words (an API error, a recap, a compaction's cause), a background
 * command's exit code, and a spoken prompt.
 *
 * Each rule was found by running gjetr-live's reducers and these on the same
 * transcripts (gjetr-live's finding `reducer-comparison`, rows C1 to X2); it
 * is named by its row. The transcripts are the fixtures both repos share.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CLAUDE_FORMAT } from '../src/agents/claude/format';
import { emptyTranscript, reduce, type TranscriptState } from '../src/agents/claude/transcript';
import { toolKindOf } from '../src/agents/format';
import { emptyThread, reduceEvent, reduceSnapshot } from '../src/codex/threadReducer';
import { parseItem, parseTurn } from '../src/codex/wire';
import type { NoticeEntry, ToolEntry, Turn, TurnEntry } from '../src/native/conversation';
import { RECORDED_VERSIONS, recordedConnections } from './fixtures/codexRecording';
import { eventsOf, recordedEpoch } from './fixtures/codexThread';

function fixtureLines(name: string): string[] {
	return readFileSync(join(__dirname, 'fixtures', 'transcripts', `${name}.jsonl`), 'utf8')
		.split('\n')
		.filter((line) => line !== '');
}

function cold(lines: string[]): TranscriptState {
	return reduce(emptyTranscript(), lines).state;
}

/** The same lines one at a time, as a tail delivers them. */
function live(lines: string[]): TranscriptState {
	let state = emptyTranscript();
	for (const line of lines) state = reduce(state, [line]).state;
	return state;
}

const tools = (turn: Turn | undefined): ToolEntry[] => (turn?.entries ?? []).filter((e): e is ToolEntry => e.kind === 'tool');
const notices = (state: TranscriptState): NoticeEntry[] =>
	state.turns.flatMap((turn) => turn.entries.filter((e): e is NoticeEntry => e.kind === 'notice'));
const jsonl = (...records: object[]): string[] => records.map((record) => JSON.stringify(record));

describe('Claude: how a turn ended (C1, C2)', () => {
	it('a turn_duration record ends the turn as completed, with when and how long it worked', () => {
		const state = cold(fixtureLines('array-prompt'));

		expect(state.turns.map((turn) => turn.outcome)).toEqual(['completed', 'completed', 'completed']);
		expect(state.turns[1]?.workedMs).toBe(16112);
		expect(state.turns[1]?.endedTs).toBe('2026-09-30T10:53:29.833Z');
		// The last reply's time stays what it was: the prompt's answer, not the record that closed the turn.
		expect(state.turns[1]?.endTs).toBe('2026-09-30T10:53:29.788Z');
		// A turn that never stood still has no waiting time.
		expect(state.turns.every((turn) => turn.waitedMs === undefined)).toBe(true);
		expect(live(fixtureLines('array-prompt'))).toEqual(state);
	});

	it('wall time the agent did not count as work is time it waited, past ten seconds', () => {
		const prompt = (uuid: string, timestamp: string): object => ({
			type: 'user',
			uuid,
			timestamp,
			promptSource: 'typed',
			message: { role: 'user', content: 'go' },
		});
		const state = cold(
			jsonl(
				prompt('u1', '2026-12-16T10:00:00.000Z'),
				// A minute of wall time, 20 s of work: 40 s spent waiting on the human.
				{ type: 'system', subtype: 'turn_duration', durationMs: 20_000, timestamp: '2026-12-16T10:01:00.000Z' },
				prompt('u2', '2026-12-16T10:02:00.000Z'),
				// 25 s of wall time, 20 s of work: under the threshold, so no waiting is claimed.
				{ type: 'system', subtype: 'turn_duration', durationMs: 20_000, timestamp: '2026-12-16T10:02:25.000Z' },
			),
		);

		expect(state.turns.map((turn) => [turn.workedMs, turn.waitedMs])).toEqual([
			[20_000, 40_000],
			[20_000, undefined],
		]);
	});

	it("the interruption marker ends the turn as aborted, and a turn Claude wrote no end for has no outcome", () => {
		const state = cold(fixtureLines('queued-own-turn'));

		expect(state.turns.map((turn) => turn.outcome)).toEqual(['aborted', undefined, 'aborted', undefined, undefined]);
		expect(state.turns[0]?.endedTs).toBe('2026-11-06T16:36:58.099Z');
		// The marker is still nobody's prompt.
		expect(state.turns.map((turn) => turn.prompt).some((prompt) => prompt.includes('Request interrupted'))).toBe(false);
		expect(live(fixtureLines('queued-own-turn'))).toEqual(state);
	});

	it('a turn the human stopped stays stopped when its duration is written after', () => {
		const state = cold(
			jsonl(
				{ type: 'user', uuid: 'u1', timestamp: '2026-12-16T10:00:00.000Z', promptSource: 'typed', message: { role: 'user', content: 'go' } },
				{
					type: 'user',
					uuid: 'u2',
					timestamp: '2026-12-16T10:00:05.000Z',
					message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] },
				},
				{ type: 'system', subtype: 'turn_duration', durationMs: 4000, timestamp: '2026-12-16T10:00:05.100Z' },
			),
		);

		expect(state.turns).toHaveLength(1);
		expect(state.turns[0]?.outcome).toBe('aborted');
		expect(state.turns[0]?.workedMs).toBe(4000);
	});
});

describe('Claude: the mode a prompt was sent in (C4)', () => {
	it('is kept per turn, so a later switch does not rewrite the earlier prompts', () => {
		const state = cold(fixtureLines('session-settings'));
		const modes = state.turns.filter((turn) => turn.promptFacts).map((turn) => turn.promptFacts?.mode);

		expect(modes).toEqual(['default', 'default', 'default', 'default', 'default', 'default', 'acceptEdits']);
		// A slash command's line carries no mode, and none is made up for it.
		expect(state.turns.find((turn) => turn.prompt === '/model haiku')?.promptFacts).toBeUndefined();
	});
});

describe('Claude: a call (C5, C6, C15, C22)', () => {
	it('carries when it was made and when its answer came (C5)', () => {
		const [call] = tools(cold(fixtureLines('tool-results')).turns[0]);

		expect(call?.startTs).toBe('2026-09-15T09:30:02.000Z');
		expect(call?.endTs).toBe('2026-09-15T09:30:09.000Z');
	});

	it('is declined when the human refused it, and an error when it failed (C6)', () => {
		const [refused] = tools(cold(fixtureLines('tool-status')).turns[0]);
		expect(refused?.status).toBe('declined');

		// A failure under the same `is_error` flag, without the refusal's words.
		const failed = tools(cold(fixtureLines('array-prompt')).turns[2]).map((call) => call.status);
		expect(failed).toEqual(['error', 'done']);
	});

	it("is shown as its kind: a tool search is a search, a background command's reader a command (C15)", () => {
		const names = tools(cold(fixtureLines('plan-feedback')).turns[0]).map((call) => call.name);
		expect(names).toContain('ToolSearch');

		const kinds = (name: string): string => toolKindOf(name, CLAUDE_FORMAT);
		expect(kinds('ToolSearch')).toBe('grep');
		expect(['BashOutput', 'KillShell', 'KillBash', 'PowerShell'].map(kinds)).toEqual(['bash', 'bash', 'bash', 'bash']);
		expect(['LS', 'View', 'NotebookRead'].map(kinds)).toEqual(['read', 'read', 'read']);
		// Not a to-do list and not a subagent's call: their rows would say something untrue.
		expect(['TaskCreate', 'TaskUpdate', 'SendMessage'].map(kinds)).toEqual(['other', 'other', 'other']);
	});

	it("keeps the exit code a background command's notification gives (C22)", () => {
		const background = tools(cold(fixtureLines('background-command')).turns[0]).filter((call) => call.notification);

		expect(background.map((call) => call.notification?.exitCode)).toEqual([0]);

		const failed = cold(
			jsonl(
				{ type: 'user', uuid: 'u1', promptSource: 'typed', message: { role: 'user', content: 'run it' } },
				{
					type: 'assistant',
					uuid: 'a1',
					message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'make', run_in_background: true } }] },
				},
				{
					type: 'user',
					uuid: 'u2',
					message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'Command running in background with ID: b1' }] },
				},
				{
					type: 'queue-operation',
					operation: 'enqueue',
					timestamp: '2026-12-16T10:00:09.000Z',
					content:
						'<task-notification>\n<task-id>b1</task-id>\n<tool-use-id>t1</tool-use-id>\n<output-file>/tmp/b1.output</output-file>\n<status>failed</status>\n<summary>Background command "make" failed with exit code 2</summary>\n</task-notification>',
				},
			),
		);
		const [call] = tools(failed.turns[0]);
		expect(call?.status).toBe('error');
		expect(call?.notification?.exitCode).toBe(2);
	});
});

describe("Claude: the runtime's own words (C7, C8, C9)", () => {
	it('an API error written in the agent’s place is a warning notice, not the agent’s prose (C7)', () => {
		const state = cold(fixtureLines('usage-limit'));
		const [limit, ...rest] = notices(state);

		expect(limit).toEqual({
			kind: 'notice',
			text: "You've hit your session limit · resets 3:10am (Europe/Oslo)",
			at: '2026-10-10T23:19:17.055Z',
			tone: 'warn',
		});
		// The informational lines written a moment later are their own notice: a different tone never joins.
		expect(rest.map((notice) => notice.tone)).toEqual([undefined, undefined]);
		const prose = state.turns.flatMap((turn) => turn.entries.flatMap((e: TurnEntry) => (e.kind === 'text' ? [e.text] : [])));
		expect(prose.some((text) => text.includes('session limit'))).toBe(false);
		expect(live(fixtureLines('usage-limit'))).toEqual(state);
	});

	it('the summary of the time away is a recap notice, without the advice about the setting (C8)', () => {
		const recaps = notices(cold(fixtureLines('background-command'))).filter((notice) => notice.tone === 'recap');

		expect(recaps.map((notice) => notice.text)).toEqual(['Waiting on the other session.']);
	});

	it('a compaction says what set it off and how much it folded, and the summary fills the same divider (C9)', () => {
		const state = cold(
			jsonl(
				{ type: 'user', uuid: 'u1', promptSource: 'typed', message: { role: 'user', content: 'go on' } },
				{
					type: 'system',
					subtype: 'compact_boundary',
					uuid: 's1',
					compactMetadata: { trigger: 'auto', preTokens: 167_000, postTokens: 9000 },
				},
				{ type: 'user', uuid: 'u2', isCompactSummary: true, message: { role: 'user', content: 'What happened so far.' } },
			),
		);

		expect(state.turns).toHaveLength(1);
		expect(state.turns[0]?.entries).toEqual([
			{ kind: 'compaction', summary: 'What happened so far.', trigger: 'auto', preTokens: 167_000, postTokens: 9000 },
		]);

		// The recorded compaction's boundary carries no metadata: one divider all the same, with its summary.
		const recorded = cold(fixtureLines('compaction')).turns[0]?.entries.filter((e) => e.kind === 'compaction');
		expect(recorded).toHaveLength(1);
		expect(recorded?.[0]).toMatchObject({ kind: 'compaction' });
		expect(recorded?.[0]?.kind === 'compaction' && recorded[0].summary.length).toBeGreaterThan(0);
	});
});

describe.each(RECORDED_VERSIONS)('Codex %s: times (X1)', (version) => {
	it('a turn carries when it started and ended and how long it ran, a command how long it took', () => {
		let turnsChecked = 0;
		let commandsChecked = 0;
		for (const connection of recordedConnections(version)) {
			const epoch = recordedEpoch(connection);
			if (!epoch) continue;
			const state = emptyThread();
			reduceSnapshot(state, 1, epoch.turns);
			for (const event of eventsOf(epoch)) reduceEvent(state, 1, event);
			for (const event of eventsOf(epoch)) {
				if (event.type === 'turnCompleted' && event.turn.rootTurnId === undefined && event.turn.completedAt) {
					const turn = state.turns.find((held) => held.id === event.turn.id);
					expect(turn?.endedTs).toBe(event.turn.completedAt);
					expect(turn?.workedMs).toBe(event.turn.durationMs);
					if (event.turn.startedAt) expect(turn?.ts).toBe(event.turn.startedAt);
					turnsChecked++;
				}
				if (event.type === 'itemCompleted' && event.item.type === 'commandExecution' && event.item.durationMs !== undefined) {
					const call = state.turns.flatMap((turn) => tools(turn)).find((held) => held.id === event.item.id);
					expect(call?.durationMs).toBe(event.item.durationMs);
					expect(call?.startTs).toBe(new Date(event.item.startedAtMs ?? Number.NaN).toISOString());
					expect(call?.endTs).toBe(new Date(event.item.completedAtMs ?? Number.NaN).toISOString());
					commandsChecked++;
				}
			}
		}
		expect(turnsChecked).toBeGreaterThan(0);
		expect(commandsChecked).toBeGreaterThan(0);
	});
});

describe('Codex: times and a spoken prompt (X1, X2)', () => {
	it('reads the server’s seconds and milliseconds as ISO timestamps, and leaves out what it sent as null', () => {
		const turn = parseTurn({ id: 't1', status: 'completed', itemsView: 'full', items: [], startedAt: 1_796_583_418, completedAt: 1_796_583_422, durationMs: 4113 });
		expect(turn).toMatchObject({ startedAt: '2026-12-06T18:56:58.000Z', completedAt: '2026-12-06T18:57:02.000Z', durationMs: 4113 });

		const running = parseTurn({ id: 't2', status: 'inProgress', itemsView: 'full', items: [], startedAt: null, completedAt: null, durationMs: null });
		expect(running && 'startedAt' in running).toBe(false);
		expect(running && 'durationMs' in running).toBe(false);
	});

	it('a turn that ends without the server’s own count has worked from its start to its end', () => {
		const state = emptyThread();
		const wire = parseTurn({ id: 't1', status: 'interrupted', itemsView: 'full', items: [], startedAt: 1_796_583_418, completedAt: 1_796_583_421, durationMs: null });
		reduceSnapshot(state, 1, wire ? [wire] : []);

		expect(state.turns[0]).toMatchObject({ outcome: 'aborted', ts: '2026-12-06T18:56:58.000Z', endedTs: '2026-12-06T18:57:01.000Z', workedMs: 3000 });
	});

	it('a prompt a voice session handed over is the words that were said, marked as spoken (X2)', () => {
		const params = JSON.parse(
			readFileSync(join(__dirname, 'fixtures', 'codex-app-server', 'delegation-0.174.0', 'item-completed.json'), 'utf8'),
		) as { item: unknown; turnId: string };
		const item = parseItem(params.item);
		expect(item?.type).toBe('userMessage');
		if (!item) return;

		const state = emptyThread();
		reduceSnapshot(state, 1, []);
		reduceEvent(state, 1, { type: 'itemCompleted', threadId: 'th', turnId: params.turnId, item });

		expect(state.turns[0]?.prompt).toBe(
			'Hi, please ask Codex to count how many files are in the current folder and tell me the number',
		);
		expect(state.turns[0]?.promptFacts).toEqual({ spoken: true });

		// A typed prompt says nothing of the kind.
		const typed = emptyThread();
		const typedItem = parseItem({ type: 'userMessage', id: 'u1', content: [{ type: 'text', text: 'count the files' }] });
		if (typedItem) reduceEvent(typed, 0, { type: 'itemCompleted', threadId: 'th', turnId: 't1', item: typedItem });
		expect(typed.turns[0]?.prompt).toBe('count the files');
		expect(typed.turns[0]?.promptFacts).toBeUndefined();
	});
});
