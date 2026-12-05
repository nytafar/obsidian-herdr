/**
 * The stream wrapper for controlled Claude agents on herdr-core (ADR-0021,
 * `src/claude/streamWrapper.ts`): its argv and limits, the stdin gate and the
 * status reporter run through the real `awk`, the resume report's mac
 * against herdr-core's own test vectors (`resume/protocol.rs` at v0.1.23),
 * and the whole wrapper run with a fake `claude`, its OSC 7577 frame checked
 * the way hc checks it, once on a real tty (#216: Claude off the tty and
 * without the token, working while an answered tool runs, a new session
 * reported again, Claude ended with the terminal).
 */

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
	controlError,
	controlRequest,
	controlResponse,
	contextUsageRequest,
	encodeLine,
	interruptRequest,
	parseStreamLine,
	sessionControlRequest,
	userMessage,
} from '../src/claude/protocol';
import {
	claudeWrapperArgv,
	cleanStreamLine,
	coreTakesResumeReport,
	OSC7577_FRAME_LIMIT,
	isWrapperRecord,
	RESUME_HASHER_SH,
	resumeFrameBytes,
	STATUS_REPORTER_AWK,
	STDIN_GATE_AWK,
	WRAPPER_NAME,
	type ClaudeWrapperOptions,
} from '../src/claude/streamWrapper';

const SESSION = '3b3ad50c-0000-4000-8000-000000000001';
const ESC = '\x1b';
const ST = `${ESC}\\`;
/** The byte the gate frames an answer's request id with. */
const RS = '\x1e';
/**
 * These run the wrapper's awk and sh, which on Windows run in WSL behind hc,
 * not on the host (ADR-0016): there is no /bin/sh to run them with.
 */
const WINDOWS = process.platform === 'win32';

function options(overrides: Partial<ClaudeWrapperOptions> = {}): ClaudeWrapperOptions {
	return {
		binary: 'claude',
		sessionId: SESSION,
		resume: false,
		permissionMode: 'manual',
		extraArgs: ['--model', 'haiku'],
		resumeReport: true,
		...overrides,
	};
}

/** Runs `awk <program>` over `lines`, as the wrapper does. */
function awk(program: string, lines: string[], vars: Record<string, string> = {}): { out: string; status: number | null } {
	const args = Object.entries(vars).flatMap(([key, value]) => ['-v', `${key}=${value}`]);
	const run = spawnSync('awk', [...args, program], { input: lines.map((line) => `${line}\n`).join('') });
	return { out: run.stdout.toString('utf8'), status: run.status };
}

/** hc's `authenticate` and `parse` (`resume/protocol.rs`), as far as a set report goes. */
function authenticate(body: string, token: string, now: number): { pid: number; argv: string[] } | null {
	const at = body.length - ':mac='.length - 64;
	if (at < 0 || body.slice(at, at + 5) !== ':mac=') return null;
	const signed = body.slice(0, at);
	const mac = createHash('sha256').update(`${signed}:${token}`).digest('hex');
	if (mac !== body.slice(at + 5)) return null;
	const fields = new Map(signed.split(':').map((pair) => pair.split('=', 2) as [string, string]));
	const time = Number(fields.get('time'));
	if (!Number.isInteger(time) || Math.abs(now - time) > 60) return null;
	const pid = Number(fields.get('pid'));
	const argvField = signed.slice(signed.indexOf(':argv=') + 6).split(':')[0] ?? '';
	const argv = argvField.split(',').map((word) => {
		const text = Buffer.from(word, 'base64').toString('utf8');
		// hc refuses a word that does not round-trip or holds a control character.
		if (Buffer.from(text, 'utf8').toString('base64') !== word) throw new Error(`not canonical: ${word}`);
		if (/\p{Cc}/u.test(text)) throw new Error('control character');
		return text;
	});
	return { pid, argv };
}

/** The OSC frames of `kind` in `text`, bodies only. */
function oscBodies(text: string, kind: string): string[] {
	const out: string[] = [];
	const open = `${ESC}]${kind};`;
	for (let at = text.indexOf(open); at !== -1; at = text.indexOf(open, at + 1)) {
		const end = text.indexOf(ST, at);
		out.push(text.slice(at + open.length, end));
	}
	return out;
}

describe('the wrapper argv', () => {
	it('runs the script as $1 under sh, with the gate, the reporter and the session flag before Claude', () => {
		const argv = claudeWrapperArgv(options());
		expect(argv.slice(0, 4)).toEqual(['sh', '-c', 'eval "$1"', WRAPPER_NAME]);
		expect(argv[5]).toBe(STDIN_GATE_AWK);
		expect(argv[6]).toBe(STATUS_REPORTER_AWK);
		expect(argv.slice(7, 9)).toEqual(['--session-id', SESSION]);
		expect(argv.slice(9)).toEqual([
			'claude',
			'-p',
			'--input-format',
			'stream-json',
			'--output-format',
			'stream-json',
			'--verbose',
			'--include-partial-messages',
			'--permission-prompt-tool',
			'stdio',
			'--permission-mode',
			'manual',
			'--model',
			'haiku',
		]);
		expect(claudeWrapperArgv(options({ resume: true }))[7]).toBe('--resume');
	});

	it('refuses a session id that is not one', () => {
		expect(() => claudeWrapperArgv(options({ sessionId: 'x; rm -rf /' }))).toThrow(/session id/);
	});

	it('keeps every word free of what a shell or hc would read differently', () => {
		for (const word of claudeWrapperArgv(options())) {
			expect(word).not.toMatch(/\p{Cc}/u);
		}
		// The script itself survives being put in single quotes for sh, fish or nu.
		const script = claudeWrapperArgv(options())[4] ?? '';
		expect(script).not.toMatch(/['\\]/);
	});

	it('stays well under 8 KB, its resume report included', () => {
		const argv = claudeWrapperArgv(options({ binary: '/Users/someone/.local/bin/claude' }));
		const total = argv.reduce((sum, word) => sum + Buffer.byteLength(word) + 1, 0);
		expect(total).toBeLessThan(4608);
		// Room left for a longer binary path and extra arguments.
		expect(resumeFrameBytes(argv)).toBeLessThan(OSC7577_FRAME_LIMIT - 2048);
		expect(argv.length).toBeLessThan(32);
	});

	it('leaves the report out unless asked, and never hands Claude the token', () => {
		const plain = claudeWrapperArgv(options({ resumeReport: false }))[4] ?? '';
		expect(plain).not.toContain('"$OSC7577_TOKEN"');
		expect(claudeWrapperArgv(options())[4]).toContain('"$OSC7577_TOKEN"');
		for (const script of [plain, claudeWrapperArgv(options())[4] ?? '']) {
			expect(script).toContain('unset OSC7577_TOKEN');
		}
	});

	it('refuses arguments a resume report could not carry, and takes them without one', () => {
		const long = ['--append-system-prompt', 'x'.repeat(6000)];
		expect(() => claudeWrapperArgv(options({ extraArgs: long }))).toThrow(/8192/);
		expect(() => claudeWrapperArgv(options({ extraArgs: long, resumeReport: false }))).not.toThrow();
		const many = Array.from({ length: 50 }, () => '--verbose');
		expect(() => claudeWrapperArgv(options({ extraArgs: many }))).toThrow(/64/);
		expect(() => claudeWrapperArgv(options({ extraArgs: ['--append-system-prompt', 'one\ntwo'] }))).toThrow(
			/control character/,
		);
	});

	it('reports resume only to cores from 0.1.23', () => {
		expect(coreTakesResumeReport('0.1.21')).toBe(false);
		expect(coreTakesResumeReport('0.1.22')).toBe(false);
		expect(coreTakesResumeReport('0.1.23')).toBe(true);
		expect(coreTakesResumeReport('v0.2.0')).toBe(true);
		expect(coreTakesResumeReport('1.0.0')).toBe(true);
		expect(coreTakesResumeReport('dev')).toBe(false);
		expect(coreTakesResumeReport(null)).toBe(false);
	});
});

describe.skipIf(WINDOWS)('the stdin gate', () => {
	const writerLines = [
		userMessage('Reply with just the word: pong'),
		userMessage('two\nlines, "quoted", and ü and 日本 and a tab\t', [], 'a1b2c3'),
		userMessage('a picture', [{ mediaType: 'image/png', data: 'iVBORw0KGgo='.repeat(800), name: 'a.png' }]),
		userMessage('', [{ mediaType: 'image/png', data: 'AAAA', name: 'b.png' }]),
		interruptRequest('oh-interrupt-1'),
		sessionControlRequest('oh-model-2', { setting: 'model', model: 'haiku' }),
		sessionControlRequest('oh-effort-3', { setting: 'effort', effort: 'high' }),
		sessionControlRequest('oh-mode-4', { setting: 'mode', mode: 'plan' }),
		contextUsageRequest('oh-context-5'),
		controlRequest('oh-x-6', { subtype: 'interrupt' }),
		controlResponse('req-1', { behavior: 'allow', updatedInput: { file_path: '/tmp/a}', content: '{' } }),
		controlResponse('req-2', { behavior: 'deny', message: 'The user denied permission to use Write.' }),
		controlError('req-3', 'not handled'),
	].map((message) => encodeLine(message).slice(0, -1));

	it('passes every line the writer makes, byte for byte', () => {
		const { out } = awk(STDIN_GATE_AWK, writerLines);
		expect(out).toBe(writerLines.map((line) => `${line}\n`).join(''));
	});

	it('drops what a person or another program could type', () => {
		const stray = [
			'',
			'hello there',
			'\x03',
			'/clear',
			'{"type":"user"',
			'{"type":"user","message":{"role":"user","content":"unfinished"',
			' {"type":"user","message":{"role":"user","content":"x"}}',
			'{"type":"user","message":{"role":"user","content":"x"}} ',
			'{"type": "user","message":{"role":"user","content":"x"}}',
			'{"type":"assistant","message":{}}',
			'{"type":"control_cancel_request","request_id":"x"}',
			'{"type":"user"}',
			'[{"type":"user"}]',
			'x{"type":"user","message":{"role":"user","content":"x"}}',
		];
		expect(awk(STDIN_GATE_AWK, stray).out).toBe('');
		// A stray partial line ends at the newline every write starts with.
		const mixed = ['typed but not sent', writerLines[0] ?? ''];
		expect(awk(STDIN_GATE_AWK, mixed).out).toBe(`${writerLines[0]}\n`);
	});
});


describe.skipIf(WINDOWS)("the stdin gate's answers", () => {
	it("tells the reporter each answer's request id on stderr, and nothing else", () => {
		const lines = [
			encodeLine(userMessage('hi')).slice(0, -1),
			encodeLine(controlResponse('req-7', { behavior: 'allow', updatedInput: { request_id: 'inner' } })).slice(0, -1),
			encodeLine(sessionControlRequest('oh-model-2', { setting: 'model', model: 'haiku' })).slice(0, -1),
			encodeLine(controlError('req-8', 'not handled')).slice(0, -1),
			'{"type":"control_response","response":{"request_id":"typed"',
		];
		const run = spawnSync('awk', [STDIN_GATE_AWK], { input: lines.map((line) => `${line}\n`).join('') });
		expect(run.stdout.toString('utf8')).toBe(lines.slice(0, 4).map((line) => `${line}\n`).join(''));
		expect(run.stderr.toString('utf8')).toBe(`${RS}areq-7${RS}\n${RS}areq-8${RS}\n`);
	});
});

describe.skipIf(WINDOWS)('the status reporter', () => {
	const status = (state: string, kind?: string): string =>
		`${ESC}]7501;state=${state}${kind ? `:kind=${kind}` : ''}:app=claude-code${ST}`;
	const RECORD = `${ESC}]7501;state=idle:id=gjetr:app=gjetr-stream${ST}`;
	const start = (session = ''): string => `{"type":"gjetr_wrapper","event":"start","session_id":"${session}"}\n`;
	const answered = (id: string): string => `{"type":"gjetr_wrapper","event":"answered","request_id":"${id}"}\n`;
	const permission = (tool: string, id = 'r1'): string =>
		JSON.stringify({
			type: 'control_request',
			request_id: id,
			request: { subtype: 'can_use_tool', tool_name: tool, input: { request_id: 'not-this' } },
		});
	const answer = (id: string): string => `${RS}a${id}${RS}`;

	it('opens with its own record, a start line and idle, which the stream parser reads', () => {
		const { out } = awk(STATUS_REPORTER_AWK, [], { s: SESSION });
		expect(out).toBe(`${RECORD}${start(SESSION)}${status('idle')}`);
		expect(oscBodies(out, '7501').filter((body) => isWrapperRecord(body))).toHaveLength(1);
		expect(parseStreamLine(start(SESSION).trim())).toEqual({ type: 'wrapper-start', sessionId: SESSION });
		expect(parseStreamLine(answered('r1').trim())).toEqual({ type: 'wrapper-answered', requestId: 'r1' });
		expect(isWrapperRecord('state=idle:app=claude-code')).toBe(false);
	});

	it('reports working as an answer goes in, not at the tool result, and says the answer in a line', () => {
		const lines = [
			'{"type":"system","subtype":"init","session_id":"s"}',
			'{"type":"stream_event","event":{}}',
			'{"type":"stream_event","event":{}}',
			'{"type":"assistant","message":{"content":[{"type":"text","text":"\\"type\\":\\"result\\""}]}}',
			permission('Write'),
			answer('r1'),
			'{"type":"user","message":{}}',
			// Claude's key order is not stable: a result starts with its timing.
			'{"duration_api_ms":120,"type":"result","subtype":"success","is_error":false}',
			permission('AskUserQuestion', 'r2'),
			answer('r2'),
			'{"type":"stream_event","event":{}}',
			permission('ExitPlanMode', 'r3'),
			'{"type":"control_cancel_request","request_id":"r3"}',
			answer('r3'),
			'{"duration_api_ms":1,"type":"result","subtype":"error_during_execution"}',
		];
		const { out, status: code } = awk(STATUS_REPORTER_AWK, lines);
		expect(code).toBe(0);
		const line = (n: number): string => `${lines[n]}\n`;
		expect(out).toBe(
			[
				RECORD,
				start(),
				status('idle'),
				line(0),
				status('working'),
				line(1),
				line(2),
				line(3),
				status('blocked', 'permission'),
				line(4),
				answered('r1'),
				status('working'),
				line(6),
				status('done'),
				line(7),
				status('blocked', 'question'),
				line(8),
				answered('r2'),
				status('working'),
				line(10),
				status('blocked', 'question'),
				line(11),
				// Withdrawn: a late answer to it says nothing; the result ends the turn.
				line(12),
				status('done'),
				line(14),
			].join(''),
		);
	});

	it("stays done through a settings change's replayed command, which starts no turn", () => {
		// Measured on 2.1.334 (pakkesel, 2026-12-05): `set_model` between
		// turns writes the `/model` command back as a replayed `user` line,
		// and no result follows it.
		const lines = [
			'{"type":"system","subtype":"init","session_id":"s"}',
			'{"type":"stream_event","event":{}}',
			'{"duration_api_ms":1,"type":"result","subtype":"success"}',
			'{"type":"user","message":{"role":"user","content":"<local-command-stdout>Set model to haiku</local-command-stdout>"},"isReplay":true,"local_command_run":{}}',
			'{"type":"control_response","response":{"subtype":"success","request_id":"m1"}}',
		];
		const { out } = awk(STATUS_REPORTER_AWK, lines);
		const line = (n: number): string => `${lines[n]}\n`;
		expect(out).toBe(
			[RECORD, start(), status('idle'), line(0), status('working'), line(1), status('done'), line(2), line(3), line(4)].join(
				'',
			),
		);
	});

	it('stays blocked while a parallel request waits, and says each answer once', () => {
		const lines = [
			permission('Bash', 'r1'),
			permission('Bash', 'r2'),
			answer('r1'),
			'{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1"}]}}',
			answer('r1'),
			answer('nobody'),
			answer('r2'),
			'{"type":"stream_event","event":{}}',
		];
		const { out } = awk(STATUS_REPORTER_AWK, lines);
		expect(out).toBe(
			[
				RECORD,
				start(),
				status('idle'),
				status('blocked', 'permission'),
				`${lines[0]}\n`,
				`${lines[1]}\n`,
				answered('r1'),
				`${lines[3]}\n`,
				answered('r2'),
				status('working'),
				`${lines[7]}\n`,
			].join(''),
		);
	});

	it("puts back together a line of Claude's the gate's answer landed inside", () => {
		const input = `${permission('Bash')}\n{"type":"stream_event","x":"aaa${answer('r1')}\n${answer('nobody')}\nbbb"}\n`;
		const run = spawnSync('awk', [STATUS_REPORTER_AWK], { input });
		expect(run.stdout.toString('utf8')).toBe(
			[
				RECORD,
				start(),
				status('idle'),
				status('blocked', 'permission'),
				`${permission('Bash')}\n`,
				answered('r1'),
				status('working'),
				'{"type":"stream_event","x":"aaabbb"}\n',
			].join(''),
		);
	});

	it("exits with Claude's code when the script says it, saying it only when it is not 0", () => {
		const failed = awk(STATUS_REPORTER_AWK, ['', 'claude exited with code 3', '{"type":"stream_event"}']);
		expect(failed.status).toBe(3);
		expect(failed.out.endsWith(`${status('idle')}claude exited with code 3\n`)).toBe(true);
		const fine = awk(STATUS_REPORTER_AWK, ['{"partial', '', 'claude exited with code 0']);
		expect(fine.status).toBe(0);
		expect(fine.out.endsWith(`{"partial\n`)).toBe(true);
	});

	it('publishes the resume report hc takes as it starts, and again for a new session', () => {
		const TOKEN = 'secret-token';
		const prefix = ['sh', '-c', 'eval "$1"', 'gjetr-claude', 'script', 'gate', 'reporter', '--resume'];
		const after = ['claude', '-p'];
		const b64 = (word: string): string => Buffer.from(word).toString('base64');
		const other = '3b3ad50c-0000-4000-8000-000000000002';
		const run = spawnSync(
			'awk',
			[
				...['-v', `a=${prefix.map(b64).join(',')}`, '-v', `z=,${after.map(b64).join(',')}`],
				...['-v', `s=${SESSION}`, '-v', 'h=sha256sum', '-v', 'p=4242', STATUS_REPORTER_AWK],
			],
			{
				input: [
					`{"type":"system","subtype":"init","session_id":"${SESSION}"}`,
					`{"type":"system","subtype":"init","session_id":"${other}"}`,
					`{"type":"system","subtype":"init","session_id":"${other}"}`,
				]
					.map((line) => `${line}\n`)
					.join(''),
				env: { ...process.env, OSC7577_TOKEN: TOKEN },
			},
		);
		const out = run.stdout.toString('utf8');
		const frames = oscBodies(out, '7577');
		expect(frames).toHaveLength(2);
		const now = Math.floor(Date.now() / 1000);
		expect(authenticate(frames[0] ?? '', TOKEN, now)).toEqual({ pid: 4242, argv: [...prefix, SESSION, ...after] });
		expect(authenticate(frames[1] ?? '', TOKEN, now)).toEqual({ pid: 4242, argv: [...prefix, other, ...after] });
		// The first frame comes before anything else, the second right before the init that named the session.
		expect(out.startsWith(`${ESC}]7577;`)).toBe(true);
		expect(out.indexOf(`${ESC}]7577;`, 1)).toBeLessThan(out.indexOf(other));
	});

	it('makes no report without a token, or for a session id that is not one', () => {
		const run = spawnSync('awk', ['-v', 'a=YQ==', '-v', 'h=sha256sum', '-v', 'p=1', '-v', 's=x;touch', STATUS_REPORTER_AWK], {
			input: '',
			env: { ...process.env, OSC7577_TOKEN: 'secret' },
		});
		expect(oscBodies(run.stdout.toString('utf8'), '7577')).toEqual([]);
	});
});

describe.skipIf(WINDOWS)("the resume report's mac", () => {
	// herdr-core `src/resume/protocol.rs`, `authenticates_the_published_reports`.
	const TOKEN = 'dummy-token-replace-me';
	const VECTORS = [
		'pid=74877:time=1795543200:argv=bnZpbQ==,LVM=,L2hvbWUvdXNlci8ubG9jYWwvc3RhdGUvbnZpbS9zZXNzaW9ucy84ZjJjMWQudmlt:mac=9dbb99bfb856749a87563839d7ce9062818d78cf25909db93f309e0cd3b1909b',
		'pid=74877:time=1795543200:argv=bGF6eWdpdA==:cwd=L2hvbWUvdXNlci9zcmMvcHJvamVjdA==:mac=35cb909805c380336efd3689a125acc774a9dec8422a1d21492ebec06ca758e1',
		'pid=90412:time=1795543200:argv=cmVzdW1lLXdyYXA=,c3No,ZGV2Ym94:mac=e76149d0ba54a83570ffab0583867dacdfa23928ba9d18604f0badea88b62b65',
		'pid=74877:time=1795543200:clear=1:mac=c30603369f98fef581a4098be889175b0c74f0641e49f8b25f4326cb38f97c93',
	];

	/** The reporter's mac pipeline (`rep` in its program), the body unquoted as it runs it. */
	const macOf = (body: string, path?: string): string => {
		const run = spawnSync('/bin/sh', ['-c', `${RESUME_HASHER_SH}; printf %s:%s ${body} "$OSC7577_TOKEN" | $h | cut -c1-64`], {
			env: { ...process.env, ...(path ? { PATH: path } : {}), OSC7577_TOKEN: TOKEN },
		});
		// awk's getline drops the newline `cut` ends with.
		return run.stdout.toString('utf8').replace(/\n$/, '');
	};

	it('matches the vectors with sha256sum', () => {
		expect(STATUS_REPORTER_AWK).toContain('" \\"$OSC7577_TOKEN\\" | " h " | cut -c1-64"');
		for (const vector of VECTORS) {
			const [body, mac] = vector.split(':mac=') as [string, string];
			expect(macOf(body)).toBe(mac);
		}
	});

	const shasum = WINDOWS ? '' : spawnSync('/bin/sh', ['-c', 'command -v shasum']).stdout.toString('utf8').trim();
	it.runIf(shasum !== '')('matches them with shasum -a 256, as on macOS', () => {
		// A PATH with the tools the snippet needs and no sha256sum.
		const bin = mkdtempSync(join(tmpdir(), 'oh-shasum-'));
		for (const tool of ['shasum', 'cut', 'printf']) {
			const found = spawnSync('/bin/sh', ['-c', `command -v ${tool}`]).stdout.toString('utf8').trim();
			if (found.startsWith('/')) symlinkSync(found, join(bin, tool));
		}
		const perl = spawnSync('/bin/sh', ['-c', 'command -v perl']).stdout.toString('utf8').trim();
		if (perl) symlinkSync(perl, join(bin, 'perl'));
		for (const vector of VECTORS) {
			const [body, mac] = vector.split(':mac=') as [string, string];
			expect(macOf(body, bin)).toBe(mac);
		}
	});

	it('is what this test checks reports with', () => {
		for (const vector of VECTORS.slice(0, 3)) {
			expect(authenticate(vector, TOKEN, 1795543200)?.pid).toBeGreaterThan(0);
			expect(authenticate(vector, 'other-token', 1795543200)).toBeNull();
			expect(authenticate(vector, TOKEN, 1795543200 + 61)).toBeNull();
		}
	});
});

describe.skipIf(WINDOWS)('the whole wrapper with a fake claude', () => {
	/** A `claude` that prints its arguments, one line per input line, a result, and exits with `code`. */
	function fakeClaude(dir: string, code: number): string {
		const path = join(dir, 'claude');
		writeFileSync(
			path,
			[
				'#!/bin/sh',
				'printf \'{"type":"system","subtype":"init","argv":"%s"}\\n\' "$*"',
				'while IFS= read -r l; do printf \'{"type":"stream_event","len":%s}\\n\' "${#l}"; done',
				'echo \'{"duration_api_ms":1,"type":"result","subtype":"success"}\'',
				'echo "a warning" >&2',
				`exit ${code}`,
				'',
			].join('\n'),
		);
		chmodSync(path, 0o755);
		return path;
	}

	/** Runs `argv` in a session of its own (no tty, as the gate then reads nothing). */
	function run(argv: string[], env: Record<string, string | undefined>): Promise<{ out: string; code: number | null }> {
		return new Promise((resolve, reject) => {
			const child = spawn(argv[0] ?? 'sh', argv.slice(1), {
				env,
				detached: true,
				stdio: ['ignore', 'pipe', 'ignore'],
			});
			const chunks: Buffer[] = [];
			child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
			child.on('error', reject);
			child.on('close', (code) => resolve({ out: Buffer.concat(chunks).toString('utf8'), code }));
		});
	}

	it('publishes a report hc accepts, naming itself with --resume, and resumes into the same report', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'oh-wrapper-'));
		const claude = fakeClaude(dir, 0);
		const argv = claudeWrapperArgv(options({ binary: claude }));
		const env = { ...process.env, OSC7577_TOKEN: 'secret-token' };
		const first = await run(argv, env);
		expect(first.code).toBe(0);
		const [frame] = oscBodies(first.out, '7577');
		const report = authenticate(frame ?? '', 'secret-token', Math.floor(Date.now() / 1000));
		expect(report).not.toBeNull();
		const resumed = argv.map((word, index) => (index === 7 ? '--resume' : word));
		expect(report?.argv).toEqual(resumed);
		expect(first.out).toContain(`"argv":"-p --input-format stream-json`);
		expect(first.out).toContain(`--session-id ${SESSION}"}`);
		expect(first.out).toContain('a warning');

		// The resumed wrapper runs Claude with --resume and reports the same argv again.
		const second = await run(report?.argv ?? [], env);
		expect(second.out).toContain(`--resume ${SESSION}"}`);
		const again = authenticate(oscBodies(second.out, '7577')[0] ?? '', 'secret-token', Math.floor(Date.now() / 1000));
		expect(again?.argv).toEqual(resumed);
	});

	it('reports nothing without a token, and passes on what Claude exits with', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'oh-wrapper-'));
		const claude = fakeClaude(dir, 3);
		const env = { ...process.env, OSC7577_TOKEN: undefined };
		const result = await run(claudeWrapperArgv(options({ binary: claude })), env);
		expect(result.code).toBe(3);
		expect(oscBodies(result.out, '7577')).toEqual([]);
		expect(oscBodies(result.out, '7501')).toEqual([
			'state=idle:id=gjetr:app=gjetr-stream',
			'state=idle:app=claude-code',
			'state=done:app=claude-code',
		]);
		expect(result.out).toContain(`{"type":"gjetr_wrapper","event":"start","session_id":"${SESSION}"}\n`);
		expect(result.out).toContain('claude exited with code 3\n');
	});

	it('finds claude in ~/.local/bin when the PATH does not have it', async () => {
		const home = mkdtempSync(join(tmpdir(), 'oh-home-'));
		mkdirSync(join(home, '.local', 'bin'), { recursive: true });
		const claude = fakeClaude(join(home, '.local', 'bin'), 0);
		expect(claude).toBe(join(home, '.local', 'bin', 'claude'));
		// A PATH with the wrapper's tools and no claude of this machine's (nor perl or setsid: Claude stays on the terminal).
		const bin = mkdtempSync(join(tmpdir(), 'oh-bin-'));
		for (const tool of ['sh', 'awk', 'stty']) {
			const found = spawnSync('/bin/sh', ['-c', `command -v ${tool}`]).stdout.toString('utf8').trim();
			if (found.startsWith('/')) symlinkSync(found, join(bin, tool));
		}
		const env = { ...process.env, HOME: home, PATH: bin, OSC7577_TOKEN: undefined };
		const result = await run(claudeWrapperArgv(options({ binary: 'claude' })), env);
		expect(result.code).toBe(0);
		expect(result.out).toContain(`--session-id ${SESSION}"}`);
	});
});

/**
 * The wrapper on a real tty, through util-linux `script` (Linux only): what
 * the plugin writes, what Claude and its tools can reach, and how it ends.
 */
const linuxScript =
	process.platform === 'linux' && spawnSync('/bin/sh', ['-c', 'script --version']).stdout.toString('utf8').includes('util-linux');

describe.runIf(linuxScript)('the wrapper on a tty', () => {
	/**
	 * A `claude` that says whether it can open the tty and whether it has the
	 * token, asks one permission, takes a while over the "tool" once answered,
	 * starts a new session, then waits for input until it is ended.
	 */
	function fakeClaude(dir: string): string {
		const path = join(dir, 'claude');
		writeFileSync(
			path,
			[
				'#!/bin/sh',
				// What it was started with, read before the shell forks anything.
				'while IFS= read -r x; do case $x in SigIgn:*) i=${x#SigIgn:};; esac; done </proc/$$/status',
				'eval "s=\\${$#}"',
				'printf \'{"type":"system","subtype":"init","session_id":"%s"}\\n\' "$s"',
				'IFS= read -r l',
				'if (: </dev/tty) 2>/dev/null; then t=open; else t=none; fi',
				'printf \'{"type":"stream_event","tty":"%s","token":"%s","pid":%s,"sid":%s,"ignored":"%s"}\\n\' "$t" "${OSC7577_TOKEN:-}" $$ $(ps -o sid= -p $PPID) $i',
				'echo \'{"type":"control_request","request_id":"r1","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{}}}\'',
				'IFS= read -r l',
				'sleep 1',
				'echo \'{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1"}]}}\'',
				'echo \'{"type":"result","subtype":"success"}\'',
				'printf \'{"type":"system","subtype":"init","session_id":"%s"}\\n\' 3b3ad50c-0000-4000-8000-0000000000ff',
				'while IFS= read -r l; do :; done',
				'',
			].join('\n'),
		);
		chmodSync(path, 0o755);
		return path;
	}

	const quote = (word: string): string => `'${word.replace(/'/g, `'\\''`)}'`;
	const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
	const alive = (pid: number): boolean => {
		try {
			process.kill(pid, 0);
			return true;
		} catch {
			return false;
		}
	};

	/** A PATH with what the wrapper and the fake need, and perl only when asked. */
	function toolPath(perl: boolean): string {
		const bin = mkdtempSync(join(tmpdir(), 'oh-tty-bin-'));
		const tools = ['sh', 'awk', 'stty', 'base64', 'tr', 'cut', 'sha256sum', 'date', 'ps', 'sleep', 'setsid'];
		for (const tool of perl ? [...tools, 'perl'] : tools) {
			const found = spawnSync('/bin/sh', ['-c', `command -v ${tool}`]).stdout.toString('utf8').trim();
			if (found.startsWith('/')) symlinkSync(found, join(bin, tool));
		}
		return bin;
	}

	const hasSetsid = spawnSync('/bin/sh', ['-c', 'command -v setsid']).status === 0;
	const hasPerl = spawnSync('/bin/sh', ['-c', 'command -v perl']).status === 0;
	it.each([
		{ how: 'perl', run: hasPerl },
		{ how: 'setsid', run: hasSetsid },
	])('keeps Claude off the tty ($how) and without the token, reports working while the tool runs, and ends Claude with it', async ({ how, run }) => {
		if (!run) return;
		const dir = mkdtempSync(join(tmpdir(), 'oh-tty-'));
		const argv = claudeWrapperArgv(options({ binary: fakeClaude(dir) }));
		const child = spawn('/usr/bin/script', ['-qfec', argv.map(quote).join(' '), '/dev/null'], {
			env: { ...process.env, PATH: toolPath(how === 'perl'), SHELL: '/bin/sh', OSC7577_TOKEN: 'secret-token' },
			stdio: ['pipe', 'pipe', 'ignore'],
			detached: true,
		});
		let out = '';
		child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')));
		const waitFor = async (text: string): Promise<number> => {
			for (let i = 0; i < 500 && !out.includes(text); i++) await sleep(20);
			if (!out.includes(text)) throw new Error(`no ${text} in ${JSON.stringify(out.slice(-400))}`);
			return out.indexOf(text);
		};
		const send = (message: object): void => {
			child.stdin.write(`\n${encodeLine(message)}`);
		};
		try {
			await waitFor('"event":"start"');
			send(userMessage('hi'));
			await waitFor('"tty":');
			const facts = JSON.parse(/\{"type":"stream_event","tty".*\}/.exec(out)?.[0] ?? '{}') as {
				tty: string;
				ignored: string;
				token: string;
				pid: number;
				sid: number;
			};
			expect(facts.tty).toBe('none');
			expect(facts.token).toBe('');
			// perl puts SIGINT back for Claude and its tools (util-linux setsid cannot); SIGQUIT is not
			// read here, since bash, this fake, ignores it itself as it starts.
			if (how === 'perl') expect(Number.parseInt(facts.ignored.trim(), 16) & 0x2).toBe(0);
			await waitFor('"can_use_tool"');
			send(controlResponse('r1', { behavior: 'allow', updatedInput: {} }));
			const working = await waitFor(`"answered","request_id":"r1"}\r\n${ESC}]7501;state=working`);
			// The tool takes a second; the status says working all through it.
			const result = await waitFor('"tool_result"');
			expect(working).toBeLessThan(result);
			expect(out.slice(working, result)).not.toContain('state=blocked');
			// The new session is reported again for resume.
			await waitFor('0000000000ff"}');
			const reports = oscBodies(out, '7577').map((body) => authenticate(body, 'secret-token', Math.floor(Date.now() / 1000)));
			expect(reports.map((report) => report?.argv[8])).toEqual([SESSION, '3b3ad50c-0000-4000-8000-0000000000ff']);
			// hc ends a terminal by signalling its session: that reaches Claude too.
			expect(alive(facts.pid)).toBe(true);
			process.kill(-facts.sid, 'SIGHUP');
			for (let i = 0; i < 100 && alive(facts.pid); i++) await sleep(20);
			expect(alive(facts.pid)).toBe(false);
		} finally {
			if (child.pid) {
				try {
					process.kill(-child.pid, 'SIGKILL');
				} catch {
					// Gone already.
				}
			}
		}
	}, 20_000);
});


describe('a stream line, cleaned', () => {
	it('loses the CR and the wrapper reports in front of it', () => {
		const json = '{"type":"result","result":"\\u001b[31m ok"}';
		expect(cleanStreamLine(`${json}\r`)).toBe(json);
		expect(cleanStreamLine(`${ESC}]7501;state=done:app=claude-code${ST}${json}\r`)).toBe(json);
		expect(cleanStreamLine(`${ESC}]7577;pid=1:mac=00${ST}${ESC}]7501;state=idle\x07${json}`)).toBe(json);
	});

	it('loses colours and other escapes, and an unfinished one at the end', () => {
		expect(cleanStreamLine(`${ESC}[1;31mError:${ESC}[0m not logged in`)).toBe('Error: not logged in');
		expect(cleanStreamLine(`text${ESC}]7501;state=wor`)).toBe('text');
		expect(cleanStreamLine(`a${ESC}=b${ESC}`)).toBe('ab');
		expect(cleanStreamLine('plain')).toBe('plain');
	});
});
