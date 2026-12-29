import { describe, expect, it } from 'vitest';
import { claudeSubagentFacts, claudeSubagents } from '../src/agents/claude/subagents';
import { backgroundJobs, jobCalls, jobIdOf, jobsSummary } from '../src/native/backgroundJobs';
import type { ToolEntry, Turn } from '../src/native/conversation';
import { jobRows, subagentTimeText } from '../src/native/jobsList';

const AGENT = 'a71ba456ff3f362b8';
const call = (id: string, name: string, over: Partial<ToolEntry> = {}): ToolEntry => ({
	kind: 'tool', id, name, input: {}, result: null, status: 'running', notification: null, report: null, ...over,
});
const turn = (id: string, ...entries: ToolEntry[]): Turn => ({ id, prompt: 'go', entries, headings: [] });
const started = call('c1', 'Agent', { input: { description: 'Read the docs' }, result: `Async agent launched successfully.\nagentId: ${AGENT} (internal ID)`, startTs: '2026-12-29T20:00:00Z' });
const command = call('c2', 'Bash', { input: { command: 'npm run watch\n# more' }, result: 'Command running in background with ID: b797gop8j. Output is being written to: /tmp/x/b797gop8j.output.', startTs: '2026-12-29T19:00:00Z' });

describe('backgroundJobs', () => {
	it('knows each job by the call that started it', () => {
		expect(jobIdOf(started)).toBe(AGENT);
		expect(jobIdOf(command)).toBe('b797gop8j');
		expect(backgroundJobs([{ id: AGENT, title: 'Read the docs' }, { id: 'b797gop8j', title: 'Watch' }], [turn('t1', started, command)])).toEqual([
			{ id: AGENT, kind: 'agent', title: 'Read the docs', callId: 'c1', startedAt: '2026-12-29T20:00:00Z' },
			{ id: 'b797gop8j', kind: 'command', title: 'Watch', callId: 'c2', startedAt: '2026-12-29T19:00:00Z' },
		]);
	});

	it('takes the message that set a subagent working again as its newest call', () => {
		const resumed = call('c3', 'SendMessage', { result: `{"success":true,"message":"Resuming agent","resumedAgentId":"${AGENT}"}`, status: 'done' });
		const turns = [turn('t1', started), turn('t2', resumed)];
		expect(jobCalls(turns, AGENT).map((c) => c.id)).toEqual(['c3', 'c1']);
		expect(backgroundJobs([{ id: AGENT, title: 'Read the docs' }], turns)[0]).toMatchObject({ kind: 'agent', callId: 'c3' });
	});

	it('finds a subagent the agent waits for by what it is for, and leaves one it does not hold without a call', () => {
		const waited = call('c4', 'Agent', { input: { description: 'Check it' }, status: 'pending' });
		expect(backgroundJobs([{ id: AGENT, title: 'Check it' }], [turn('t1', waited)])[0]).toMatchObject({ callId: 'c4' });
		expect(backgroundJobs([{ id: AGENT, title: 'Old' }, { id: 'b1', title: 'Older' }], [])).toEqual([
			{ id: AGENT, kind: 'agent', title: 'Old' },
			{ id: 'b1', kind: 'command', title: 'Older' },
		]);
	});

	it('does not take a command that only printed such a line for one left running', () => {
		expect(jobIdOf(call('c5', 'Bash', { status: 'done', result: 'log: Command running in background with ID: b1.' }))).toBe('');
	});

	it('says how many, and what each does now', () => {
		const jobs = backgroundJobs([{ id: 'b797gop8j', title: 'Watch' }, { id: AGENT, title: 'Read the docs' }], [turn('t1', started, command)]);
		expect(jobsSummary(jobs)).toBe('1 subagent, 1 command');
		const busy = { ...started, subagent: { running: true, calls: 3, facts: { model: 'claude-haiku-5-5', effort: 'high', tokens: 26263 }, latest: call('s1', 'Read', { input: { file_path: '/w/a.md' } }) } };
		const rows = jobRows(jobs, { call: (id) => (id === 'c1' ? busy : command), vaultPath: '' }, Date.parse('2026-12-29T20:05:00Z'), 'en-GB');
		expect(rows.map((r) => [r.job.title, r.activity, r.facts])).toEqual([
			['Read the docs', 'Read /w/a.md', 'Haiku 5.5 · high · 26.3k tokens · 3 calls'],
			['Watch', 'npm run watch', ''],
		]);
		expect(rows[0]?.since).toMatch(/\d\d:\d\d$/);
	});

	it('says since when a subagent works, and how long it worked', () => {
		const facts = { startedAt: '2026-12-29T20:00:00Z', at: '2026-12-29T20:02:22Z' };
		expect(subagentTimeText(true, facts, Date.parse('2026-12-29T20:05:00Z'), 'en-GB')).toMatch(/^Working since .*\d\d:\d\d$/);
		expect(subagentTimeText(false, facts, 0)).toBe('Worked 2m 22s');
		expect(subagentTimeText(true, undefined, 0)).toBe('Working…');
		expect(subagentTimeText(false, undefined, 0)).toBe('Not working');
	});
});

describe('claudeSubagentFacts', () => {
	const at = (s: number): string => `2026-12-29T20:00:0${s}Z`;
	const reply = (s: number, output: number, model = 'claude-haiku-5-5'): string =>
		JSON.stringify({ type: 'assistant', timestamp: at(s), effort: 'high', message: { model, usage: { input_tokens: 2, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: output } } });
	const user = (s: number, content: unknown): string => JSON.stringify({ type: 'user', timestamp: at(s), message: { content } });
	const read = (...lines: string[]) => lines.reduce(claudeSubagentFacts, {});

	it('takes the newest reply’s model, effort and tokens', () => {
		expect(read(user(0, 'go'), reply(1, 10), user(2, [{ type: 'tool_result', tool_use_id: 'x' }]), reply(3, 30))).toEqual({ startedAt: at(0), at: at(3), model: 'claude-haiku-5-5', effort: 'high', tokens: 1132 });
	});

	it('counts the time anew at a message from the agent that started it', () => {
		const sent = JSON.stringify({ type: 'user', isMeta: true, origin: { kind: 'coordinator' }, timestamp: at(5), message: { content: 'The coordinator sent a message' } });
		const reminder = JSON.stringify({ type: 'user', isMeta: true, timestamp: at(6), message: { content: '<system-reminder>x</system-reminder>' } });
		expect(read(user(0, 'go'), reply(1, 10), sent, reminder, reply(7, 20))).toMatchObject({ startedAt: at(5), at: at(7) });
	});

	it('counts the time anew when a message sets it to work again, and nothing from an answer no model gave', () => {
		expect(read(user(0, 'go'), reply(1, 10), user(5, [{ type: 'text', text: 'and this' }]), reply(6, 0, '<synthetic>'))).toMatchObject({ startedAt: at(5), at: at(6), model: 'claude-haiku-5-5', tokens: 1112 });
		expect(read('not json')).toEqual({});
	});
});

describe('claudeSubagents, over a session that holds its newest turns only', () => {
	const resumed = (id: string, agent: string, startTs: string, more: Partial<ToolEntry> = {}): ToolEntry =>
		call(id, 'SendMessage', { input: { to: agent }, status: 'done', result: `{"success":true,"resumedAgentId":"${agent}"}`, startTs, ...more });

	it('finds a subagent by the message that set it working again', () => {
		const other = 'ac43507f3fc297504';
		const turns = [turn('t1', resumed('m1', AGENT, '2026-12-29T22:00:00Z')), turn('t2', started, resumed('m2', other, '2026-12-29T22:30:00Z'))];
		// One that started among the turns held keeps its own line.
		expect(claudeSubagents(turns.slice(1), '/p/s.jsonl').map((r) => [r.callId, r.path])).toEqual([
			['c1', `/p/s/subagents/agent-${AGENT}.jsonl`],
			['m2', `/p/s/subagents/agent-${other}.jsonl`],
		]);
		expect(claudeSubagents(turns.slice(0, 1), '/p/s.jsonl')).toEqual([
			{ callId: 'm1', path: `/p/s/subagents/agent-${AGENT}.jsonl`, search: null, running: false, stoppedAt: Date.parse('2026-12-29T22:00:00Z'), resumed: true },
		]);
	});

	it('takes it to have stopped at its last word of that', () => {
		const at = '2026-12-29T22:36:33Z';
		const done = resumed('m1', AGENT, '2026-12-29T22:00:00Z', { notification: { kind: 'agent', taskId: AGENT, outputFile: '', at } });
		expect(claudeSubagents([turn('t1', done)], '/p/s.jsonl')).toMatchObject([{ callId: 'm1', stoppedAt: Date.parse(at), resumed: false }]);
	});

	it('leaves a message that names none alone', () => {
		expect(claudeSubagents([turn('t1', call('m1', 'SendMessage', { input: { to: 'someone' }, status: 'done', result: 'Sent.' }))], '/p/s.jsonl')).toEqual([]);
	});
});
