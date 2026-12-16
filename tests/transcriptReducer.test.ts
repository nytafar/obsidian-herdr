/**
 * The transcript reducer (issue #93, ADR-0003).
 *
 * `reduce(state, lines)` does no I/O, so every case here is a fixture transcript
 * under `tests/fixtures/transcripts/` reduced from the empty state: the shapes
 * are trimmed copies of real Claude Code lines (`docs/architecture.md`,
 * "Agent prompts and session identity"), never invented ones.
 *
 * The last test is the live corpus: the transcript of the session running the
 * tests, found through `CLAUDE_CODE_SESSION_ID`, skipped when the tests are not
 * run from inside a session. It grows with every session, which is the point —
 * it is the case nobody wrote by hand.
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { emptyTranscript, forkTranscript, reduce, type TranscriptState } from '../src/agents/claude/transcript';

/** A fixture transcript's lines, newline-split the way a tail delivers them. */
function fixtureLines(name: string): string[] {
	const path = join(__dirname, 'fixtures', 'transcripts', `${name}.jsonl`);
	return readFileSync(path, 'utf8').split('\n').filter(Boolean);
}

/** The fixture reduced in one go from nothing. */
function reduceFixture(name: string): { state: TranscriptState; changedTurnIds: string[] } {
	return reduce(emptyTranscript(), fixtureLines(name));
}

describe('reduce: a plain turn', () => {
	it('starts a turn at the human prompt and hangs the assistant text off it', () => {
		const { state, changedTurnIds } = reduceFixture('plain-turn');

		expect(state.turns).toEqual([
			{
				id: 'u1',
				prompt: 'Summarise [[native-view-design]] for me',
				entries: [{ kind: 'text', messageId: 'msg_1', text: 'The design settles two seams.' }],
				// Prose with no `#` line has no headings; the TOC shows the turn alone.
				headings: [],
				// When it was prompted and when the answer was last written (#139).
				ts: '2026-09-15T09:00:00.000Z',
				endTs: '2026-09-15T09:00:02.000Z',
			},
		]);
		expect(changedTurnIds).toEqual(['u1']);
	});
});

describe('reduce: assistant blocks merged by message id', () => {
	it('concatenates the text of one message and keeps the next message apart', () => {
		const { state } = reduceFixture('merged-blocks');

		expect(state.turns).toHaveLength(1);
		expect(state.turns[0]?.entries).toEqual([
			// The thinking text rides along: the view shows it in a collapsed
			// disclosure (#95), and only the signature is dropped.
			{ kind: 'thinking', messageId: 'msg_2', text: 'weighing the rule' },
			{
				kind: 'text',
				messageId: 'msg_2',
				text: 'A turn starts at a human prompt.\n\nEverything after it belongs to that turn.',
			},
			{ kind: 'text', messageId: 'msg_3', text: 'A second message stays its own block.' },
		]);
	});
});

/**
 * Headings per turn, for the table of contents (#100). The reducer computes
 * them so the TOC parses nothing; the expected list is read off the fixture's
 * Markdown by hand.
 */
describe('reduce: headings in a turn', () => {
	it('lists the headings of the turn\u2019s assistant prose with their levels', () => {
		const { state } = reduceFixture('headings');

		expect(state.turns[0]?.headings).toEqual([
			{ level: 1, text: 'The seam' },
			{ level: 2, text: 'What it costs' },
			// The `#` inside the fenced block is a shell comment, not a heading.
			{ level: 3, text: 'Details' },
			// A thought is not prose, so its `##` line is not a heading either.
			{ level: 2, text: 'After the thought' },
		]);
	});
});

describe('reduce: unknown lines', () => {
	it('keeps every line it does not render as raw, counted by type, and opens no turn', () => {
		const { state, changedTurnIds } = reduceFixture('unknown-lines');

		expect(state.turns).toEqual([]);
		expect(changedTurnIds).toEqual([]);
		expect(state.raw).toEqual({
			mode: 1,
			'atis-latch': 1,
			'file-history-snapshot': 1,
			system: 1,
			// No `compact_boundary` line exists on this machine, so its shape is
			// unverified and it is raw until one is seen (native-view-design.md).
			compact_boundary: 1,
			// A meta `user` line is Claude talking to itself, not a prompt.
			user: 1,
			// The last fixture line is half-written, as a tail can deliver it.
			'(unparsed)': 1,
		});
	});
});

describe('reduce: tool results', () => {
	it('attaches a tool result to the tool use it answers', () => {
		const { state } = reduceFixture('tool-results');

		expect(state.turns).toHaveLength(1);
		expect(state.turns[0]?.entries).toEqual([
			{ kind: 'text', messageId: 'msg_5', text: 'Running them.' },
			// The call's input rides along too: what a tool line and a vault
			// change say comes out of it (#95), and only the surface knows how.
			{
				kind: 'tool',
				id: 'toolu_1',
				name: 'Bash',
				input: { command: 'npm test' },
				result: '3 passed',
				status: 'done',
				notification: null,
				report: null,
				// When it was called and when its answer came, as the lines say.
				startTs: '2026-09-15T09:30:02.000Z',
				endTs: '2026-09-15T09:30:09.000Z',
			},
			{ kind: 'text', messageId: 'msg_6', text: 'All green.' },
		]);
	});
});

describe('reduce: a tool call’s status (#91)', () => {
	it('is pending until a result answers, declined when the human refused it', () => {
		// A rejected edit carries `is_error: true` on the result block, as a
		// failed call does; Claude's fixed words for a refusal tell the two apart.
		const { state } = reduceFixture('tool-status');

		expect(state.turns[0]?.entries).toEqual([
			{
				kind: 'tool',
				id: 'toolu_e1',
				name: 'Edit',
				input: {
					file_path: '/home/lasse/hvelv/notes/b.md',
					old_string: 'one',
					new_string: 'two',
				},
				result:
					"The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file)",
				status: 'declined',
				notification: null,
				report: null,
				startTs: '2026-09-15T12:00:01.000Z',
				endTs: '2026-09-15T12:00:05.000Z',
			},
			{
				kind: 'tool',
				id: 'toolu_e2',
				name: 'Write',
				input: { file_path: '/home/lasse/hvelv/notes/c.md', content: 'A new note.' },
				result: null,
				status: 'pending',
				notification: null,
				report: null,
				startTs: '2026-09-15T12:00:06.000Z',
			},
		]);
	});

	it('is running while an async subagent is in the background, and done when it reports', () => {
		const lines = fixtureLines('steer-and-notification');
		// Up to and including the launch notice, but before the notification.
		const launched = reduce(emptyTranscript(), lines.slice(0, 4));
		const running = launched.state.turns[0]?.entries[1];
		expect(running?.kind === 'tool' && running.status).toBe('running');

		const finished = reduce(launched.state, lines.slice(4));
		const done = finished.state.turns[0]?.entries[1];
		expect(done?.kind === 'tool' && done.status).toBe('done');
	});
});

describe('reduce: steers and task notifications', () => {
	it('renders a human steer inline in the running turn and opens no turn for it', () => {
		const { state } = reduceFixture('steer-and-notification');

		expect(state.turns).toHaveLength(1);
		expect(state.turns[0]?.prompt).toBe('Start the long job');
		expect(state.turns[0]?.entries).toEqual([
			{ kind: 'text', messageId: 'msg_7', text: 'Starting it.' },
			{
				kind: 'tool',
				id: 'toolu_a1',
				name: 'Agent',
				input: {
					description: 'Check the styles',
					subagent_type: 'general-purpose',
					prompt: 'Check the styles',
				},
				// The launch result is internal metadata, never the report; the
				// report is read from the notification's output file (#96).
				result: 'Async agent launched successfully. agentId: a1f2',
				// The notification says the background work finished (#91).
				status: 'done',
				notification: {
					taskId: 'a1f2',
					// Its summary names an agent (#135).
					kind: 'agent',
					outputFile: '/tmp/claude-1000/-home-lasse-hvelv/s1/tasks/a1f2.output',
					// When its first record was written (#147).
					at: '2026-09-15T09:40:02.000Z',
				},
				report: null,
				// The call, and its launch notice: the work's own end is the notification's `at`.
				startTs: '2026-09-15T09:40:01.500Z',
				endTs: '2026-09-15T09:40:01.800Z',
			},
			{ kind: 'steer', text: 'also check the styles' },
			{ kind: 'text', messageId: 'msg_8', text: 'Styles checked too.' },
		]);
	});

	it('attaches a task notification to the tool call it names, and starts no turn for it', () => {
		const { state } = reduceFixture('steer-and-notification');

		const entries = state.turns[0]?.entries ?? [];
		const call = entries.find((entry) => entry.kind === 'tool');
		expect(call?.kind === 'tool' && call.notification?.taskId).toBe('a1f2');
		// It is not a turn of its own, and it renders nothing by itself.
		expect(state.turns).toHaveLength(1);
		expect(state.raw.user).toBe(1);
	});

	it('does not read a subagent task notification as a human turn', () => {
		const { state } = reduceFixture('steer-and-notification');

		// The notification arrives as an enqueue and then a string `user` line;
		// only the enqueue pairing tells it apart from a prompt (ADR-0003).
		expect(state.turns.map((turn) => turn.prompt)).toEqual(['Start the long job']);
		expect(state.raw.user).toBe(1);
	});
});

describe('reduce: a prompt that repeats an earlier steer', () => {
	it('opens a turn for it, because the steer consumed its own enqueue', () => {
		// A steer is enqueued and then rendered from its `queued_command`
		// attachment; no `user` line ever carries it (ADR-0003, and measured on
		// this machine's transcripts: the enqueue always precedes the
		// attachment). The enqueue must be consumed with it, or the next prompt
		// of the same words is taken for injected content and vanishes.
		const { state } = reduceFixture('steer-repeated-prompt');

		expect(state.pendingQueue).toEqual([]);
		expect(state.turns.map((turn) => turn.prompt)).toEqual(['Start the long job', 'again']);
		expect(state.turns[0]?.entries).toEqual([
			{ kind: 'text', messageId: 'msg_1', text: 'Starting it.' },
			{ kind: 'steer', text: 'again' },
			{ kind: 'text', messageId: 'msg_2', text: 'Done twice.' },
		]);
	});
});

describe('reduce: a slash command run at the keyboard', () => {
	it('shows the command the human ran, and not the caveat or the output around it', () => {
		const { state } = reduceFixture('local-command');

		expect(state.turns).toHaveLength(1);
		expect(state.turns[0]?.prompt).toBe('/model opus');
		expect(state.turns[0]?.entries).toEqual([]);
		// The caveat is `isMeta`; the stdout line is the command answering, not
		// the human speaking, so neither opens a turn.
		expect(state.raw.user).toBe(2);
	});
});

describe('reduce: incremental', () => {
	it('reports only the turns a batch of lines changed, folding into the state it was given', () => {
		const lines = fixtureLines('tool-results');
		const first = reduce(emptyTranscript(), lines.slice(0, 2));
		expect(first.changedTurnIds).toEqual(['u4']);
		expect(first.state.turns[0]?.entries).toEqual([
			{ kind: 'text', messageId: 'msg_5', text: 'Running them.' },
		]);

		const second = reduce(first.state, lines.slice(2));

		expect(second.changedTurnIds).toEqual(['u4']);
		// In place (#138): the batch folds into the state, and copies none of it.
		expect(second.state).toBe(first.state);
		expect(second.state.turns[0]?.entries).toHaveLength(3);
	});

	it('names the turn that owns a tool call when its result lands late', () => {
		// A background command answers after the next prompt has opened a turn.
		// What the result changed is the turn holding the call, and that is the
		// turn the view must redraw (#93, #94).
		const lines = fixtureLines('late-tool-result');
		const first = reduce(emptyTranscript(), lines.slice(0, -1));
		const second = reduce(first.state, lines.slice(-1));

		expect(first.state.turns.map((turn) => turn.id)).toEqual(['u1', 'u2']);
		expect(second.changedTurnIds).toEqual(['u1']);
		const call = second.state.turns[0]?.entries[0];
		expect(call?.kind === 'tool' && call.result).toBe('3 passed');
	});

	it('leaves the state it forked from untouched when text merges into a fork', () => {
		// A fork (#138) copies a turn entry by entry before its fold writes into
		// it, so merging more of one message's text into the fork's turn must not
		// reach back into the state it came from.
		const lines = fixtureLines('merged-blocks');
		const first = reduce(emptyTranscript(), lines.slice(0, 3));
		const firstJson = JSON.stringify(first.state);

		const second = reduce(forkTranscript(first.state), lines.slice(3));

		expect(JSON.stringify(first.state)).toBe(firstJson);
		expect(second.state.turns[0]?.entries).not.toEqual(first.state.turns[0]?.entries);
		expect(second.state.turns).toEqual(reduce(emptyTranscript(), lines).state.turns);
	});

	it('leaves the state it forked from without the tool result a fork took in', () => {
		const lines = fixtureLines('tool-results');
		const first = reduce(emptyTranscript(), lines.slice(0, 3));
		const second = reduce(forkTranscript(first.state), lines.slice(3));

		const before = first.state.turns[0]?.entries[1];
		const after = second.state.turns[0]?.entries[1];
		expect(before?.kind === 'tool' && before.result).toBeNull();
		expect(after?.kind === 'tool' && after.result).toBe('3 passed');
		// The turns a fork did not write into are still the state's own.
		expect(second.state.turns.slice(1)).toEqual(first.state.turns.slice(1));
	});

	it('reports a new turn once, however the lines are batched', () => {
		const lines = fixtureLines('merged-blocks');
		let state = emptyTranscript();
		const changed: string[][] = [];
		for (const line of lines) {
			const result = reduce(state, [line]);
			state = result.state;
			changed.push(result.changedTurnIds);
		}

		expect(changed).toEqual([['u2'], ['u2'], ['u2'], ['u2'], ['u2']]);
	});
});

describe('reduce: the live corpus', () => {
	const sessionId = process.env.CLAUDE_CODE_SESSION_ID;

	/**
	 * The running session's transcript. The project folder is the *session's*
	 * cwd encoded, which is not necessarily the directory vitest runs in (an
	 * agent working a worktree was started from the main checkout), so the file
	 * is looked up by name across the project folders.
	 */
	function liveTranscript(id: string): string | null {
		const projects = join(homedir(), '.claude', 'projects');
		for (const folder of readdirSync(projects)) {
			const path = join(projects, folder, `${id}.jsonl`);
			if (existsSync(path)) return path;
		}
		return null;
	}

	it.skipIf(!sessionId)('reduces the running session without throwing', () => {
		const path = liveTranscript(sessionId ?? '');
		expect(path).not.toBeNull();
		const lines = readFileSync(path ?? '', 'utf8')
			.split('\n')
			.filter(Boolean);

		const { state } = reduce(emptyTranscript(), lines);

		expect(state.turns.length).toBeGreaterThanOrEqual(1);
		for (const turn of state.turns) expect(typeof turn.prompt).toBe('string');
	});
});

describe('prompts sent over stream-json (the claude kind, ADR-0007)', () => {
	// Captured 2026-11-06 from `claude -p --input-format stream-json` (Claude
	// Code 2.1.318), trimmed: every prompt is enqueued and dequeued before its
	// `user` line, which carries `entrypoint: "sdk-cli"` and `promptSource: "sdk"`.
	const lines = [
		{ type: 'queue-operation', operation: 'enqueue', content: 'Reply with PONG.' },
		{ type: 'queue-operation', operation: 'dequeue' },
		{
			type: 'user',
			uuid: 'u-1',
			promptId: 'p-1',
			promptSource: 'sdk',
			entrypoint: 'sdk-cli',
			userType: 'external',
			message: { role: 'user', content: 'Reply with PONG.' },
		},
		{ type: 'assistant', message: { id: 'msg-1', role: 'assistant', content: [{ type: 'text', text: 'PONG' }] } },
		{ type: 'queue-operation', operation: 'enqueue', content: 'Again.' },
		{ type: 'queue-operation', operation: 'dequeue' },
		{ type: 'user', uuid: 'u-2', entrypoint: 'sdk-cli', message: { role: 'user', content: 'Again.' } },
		{ type: 'assistant', message: { id: 'msg-2', role: 'assistant', content: [{ type: 'text', text: 'PONG' }] } },
	].map((line) => JSON.stringify(line));

	it('opens a turn with each prompt, as a prompt typed in a terminal does', () => {
		const { state } = reduce(emptyTranscript(), lines);
		expect(state.turns.map((turn) => turn.prompt)).toEqual(['Reply with PONG.', 'Again.']);
		expect(state.turns.map((turn) => turn.entries.length)).toEqual([1, 1]);
	});

	it('still reads a task notification over stream-json as the notification it is', () => {
		const notification =
			'<task-notification>\n<task-id>t1</task-id>\n<tool-use-id>toolu_1</tool-use-id>\n<status>completed</status>\n</task-notification>';
		const { state } = reduce(emptyTranscript(), [
			...lines.slice(0, 4),
			JSON.stringify({ type: 'queue-operation', operation: 'enqueue', content: notification }),
			JSON.stringify({
				type: 'user',
				entrypoint: 'sdk-cli',
				origin: { kind: 'task-notification' },
				message: { role: 'user', content: notification },
			}),
		]);
		expect(state.turns.map((turn) => turn.prompt)).toEqual(['Reply with PONG.']);
	});
});
