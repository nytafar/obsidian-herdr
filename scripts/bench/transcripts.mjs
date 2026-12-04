/**
 * Synthetic Claude Code transcripts for the herdr-core benchmark.
 *
 * Shaped like a real session (`tests/fixtures/transcripts/`): user prompts,
 * assistant messages with text and `tool_use` blocks, `tool_result` lines,
 * attachments. Line sizes follow what this machine's recent transcripts
 * showed (2026-12-03, 20 sessions over 5 MB): about 3 KB on average, ~2% of
 * lines over 20 KB, a few over 200 KB. Deterministic for a given seed, so a
 * re-run after a fix reads the same bytes. No real session content.
 */

import { writeFileSync } from 'node:fs';

/** A small seeded PRNG (mulberry32): the same file for the same seed. */
function rng(seed) {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const WORDS =
	'the agent reads a file and writes a test then runs the build which fails because a type is missing so it edits the module again and the suite passes now review notes follow with links to code paths in src hc client connection frames scope model'.split(
		' ',
	);

function words(random, chars) {
	let out = '';
	while (out.length < chars) out += WORDS[Math.floor(random() * WORDS.length)] + ' ';
	return out.slice(0, chars);
}

function uuid(random) {
	const hex = () => Math.floor(random() * 16).toString(16);
	const part = (n) => Array.from({ length: n }, hex).join('');
	return `${part(8)}-${part(4)}-4${part(3)}-a${part(3)}-${part(12)}`;
}

const SESSION = 'oh-test-0000-4000-a000-perf00000000';

function envelope(random, parent, type, extra, at) {
	return {
		parentUuid: parent,
		isSidechain: false,
		...extra,
		type,
		uuid: uuid(random),
		timestamp: new Date(Date.UTC(2026, 11, 3, 10, 0, 0) + at * 1000).toISOString(),
		userType: 'external',
		entrypoint: 'cli',
		cwd: '/home/user/project',
		sessionId: SESSION,
		version: '2.1.332',
	};
}

/** The size of one tool result: mostly small, sometimes large, rarely huge. */
function resultSize(random) {
	const roll = random();
	if (roll < 0.002) return 200_000 + Math.floor(random() * 200_000);
	if (roll < 0.03) return 20_000 + Math.floor(random() * 60_000);
	if (roll < 0.3) return 2_000 + Math.floor(random() * 6_000);
	return 200 + Math.floor(random() * 1_500);
}

/** One turn: a prompt, then a few tool calls and results, then a closing text. */
function* turn(random, state) {
	const prompt = envelope(
		random,
		state.parent,
		'user',
		{ message: { role: 'user', content: words(random, 40 + Math.floor(random() * 400)) }, permissionMode: 'auto', promptSource: 'typed' },
		state.at++,
	);
	state.parent = prompt.uuid;
	yield prompt;
	const calls = 1 + Math.floor(random() * 6);
	for (let i = 0; i < calls; i++) {
		const id = `toolu_${uuid(random).replace(/-/g, '').slice(0, 24)}`;
		const assistant = envelope(
			random,
			state.parent,
			'assistant',
			{
				message: {
					model: 'claude-opus-5-5',
					id: `msg_${uuid(random).replace(/-/g, '').slice(0, 24)}`,
					type: 'message',
					role: 'assistant',
					content: [
						{ type: 'text', text: words(random, 80 + Math.floor(random() * 600)) },
						{ type: 'tool_use', id, name: random() < 0.5 ? 'Read' : 'Bash', input: { command: words(random, 60) } },
					],
					stop_reason: 'tool_use',
					usage: { input_tokens: 12, output_tokens: 345, cache_read_input_tokens: 45678 },
				},
			},
			state.at++,
		);
		state.parent = assistant.uuid;
		yield assistant;
		const result = envelope(
			random,
			state.parent,
			'user',
			{
				message: {
					role: 'user',
					content: [{ type: 'tool_result', tool_use_id: id, content: words(random, resultSize(random)), is_error: false }],
				},
				toolUseResult: { stdout: '', stderr: '', interrupted: false },
			},
			state.at++,
		);
		state.parent = result.uuid;
		yield result;
	}
	const closing = envelope(
		random,
		state.parent,
		'assistant',
		{
			message: {
				model: 'claude-opus-5-5',
				id: `msg_${uuid(random).replace(/-/g, '').slice(0, 24)}`,
				type: 'message',
				role: 'assistant',
				content: [{ type: 'text', text: words(random, 200 + Math.floor(random() * 1500)) }],
				stop_reason: 'end_turn',
			},
		},
		state.at++,
	);
	state.parent = closing.uuid;
	yield closing;
}

/** JSONL text of about `bytes` bytes, whole lines, every line ending in a newline. */
export function transcriptText(bytes, seed = 1) {
	const random = rng(seed);
	const state = { parent: null, at: 0 };
	const out = [];
	let size = 0;
	while (size < bytes) {
		for (const record of turn(random, state)) {
			const line = JSON.stringify(record) + '\n';
			out.push(line);
			size += line.length;
		}
	}
	return out.join('');
}

/** A few more lines to append, as a working agent would: one small turn. */
export function appendText(seed = 99) {
	const random = rng(seed);
	const state = { parent: null, at: 100_000 };
	let text = '';
	for (const record of turn(random, state)) text += JSON.stringify(record) + '\n';
	return text;
}

/** One tool call and its result, continuing a turn from `state`. */
function toolPair(random, state) {
	const id = `toolu_${uuid(random).replace(/-/g, '').slice(0, 24)}`;
	const assistant = envelope(
		random,
		state.parent,
		'assistant',
		{
			message: {
				model: 'claude-opus-5-5',
				id: `msg_${uuid(random).replace(/-/g, '').slice(0, 24)}`,
				type: 'message',
				role: 'assistant',
				content: [{ type: 'tool_use', id, name: random() < 0.5 ? 'Read' : 'Bash', input: { command: words(random, 60) } }],
				stop_reason: 'tool_use',
			},
		},
		state.at++,
	);
	state.parent = assistant.uuid;
	const result = envelope(
		random,
		state.parent,
		'user',
		{
			message: {
				role: 'user',
				content: [{ type: 'tool_result', tool_use_id: id, content: words(random, 200 + Math.floor(random() * 800)), is_error: false }],
			},
			toolUseResult: { stdout: '', stderr: '', interrupted: false },
		},
		state.at++,
	);
	state.parent = result.uuid;
	return `${JSON.stringify(assistant)}\n${JSON.stringify(result)}\n`;
}

/**
 * A session whose last turn is still open with `calls` tool calls in it, as
 * an agent deep in a long task leaves it. `more()` is the next call and its
 * result in that same turn, for timing what one more line costs the view.
 */
export function openToolTurn(calls, seed = 7) {
	const random = rng(seed);
	const state = { parent: null, at: 0 };
	const prompt = envelope(
		random,
		null,
		'user',
		{ message: { role: 'user', content: words(random, 200) }, permissionMode: 'auto', promptSource: 'typed' },
		state.at++,
	);
	state.parent = prompt.uuid;
	let text = `${JSON.stringify(prompt)}\n`;
	for (let i = 0; i < calls; i++) text += toolPair(random, state);
	return { text, more: () => toolPair(random, state) };
}

export function writeTranscript(path, bytes, seed) {
	const text = transcriptText(bytes, seed);
	writeFileSync(path, text);
	return { bytes: Buffer.byteLength(text), lines: text.split('\n').length - 1 };
}
