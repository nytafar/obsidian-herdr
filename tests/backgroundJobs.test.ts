import { describe, expect, it } from 'vitest';
import { backgroundJobs, jobCalls, jobIdOf, jobsSummary } from '../src/native/backgroundJobs';
import type { ToolEntry, Turn } from '../src/native/conversation';
import { jobRows } from '../src/native/jobsList';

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
		const busy = { ...started, subagent: { running: true, calls: 3, latest: call('s1', 'Read', { input: { file_path: '/w/a.md' } }) } };
		const rows = jobRows(jobs, { call: (id) => (id === 'c1' ? busy : command), vaultPath: '' }, Date.parse('2026-12-29T20:05:00Z'), 'en-GB');
		expect(rows.map((r) => [r.job.title, r.activity, r.calls])).toEqual([
			['Read the docs', 'Read /w/a.md', '3 calls'],
			['Watch', 'npm run watch', ''],
		]);
		expect(rows[0]?.since).toMatch(/\d\d:\d\d$/);
	});
});
