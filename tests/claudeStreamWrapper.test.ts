/**
 * The stream wrapper for controlled Claude agents on herdr-core (ADR-0021,
 * `src/claude/streamWrapper.ts`): its argv and limits, the stdin gate and the
 * status reporter run through the real `awk`, the resume report's mac
 * against herdr-core's own test vectors (`resume/protocol.rs` at v0.1.23),
 * and the whole wrapper run with a fake `claude`, its OSC 7577 frame checked
 * the way hc checks it.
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
	sessionControlRequest,
	userMessage,
} from '../src/claude/protocol';
import {
	claudeWrapperArgv,
	cleanStreamLine,
	coreTakesResumeReport,
	OSC7577_FRAME_LIMIT,
	RESUME_MAC_SH,
	resumeFrameBytes,
	STATUS_REPORTER_AWK,
	STDIN_GATE_AWK,
	WRAPPER_NAME,
	type ClaudeWrapperOptions,
} from '../src/claude/streamWrapper';

const SESSION = '3b3ad50c-0000-4000-8000-000000000001';
const ESC = '\x1b';
const ST = `${ESC}\\`;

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
		expect(total).toBeLessThan(4096);
		expect(resumeFrameBytes(argv)).toBeLessThan(OSC7577_FRAME_LIMIT / 2);
		expect(argv.length).toBeLessThan(32);
	});

	it('leaves the report out unless asked, and then nothing in it names the token', () => {
		const script = claudeWrapperArgv(options({ resumeReport: false }))[4] ?? '';
		expect(script).not.toContain('OSC7577_TOKEN');
		expect(claudeWrapperArgv(options())[4]).toContain('OSC7577_TOKEN');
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

describe('the stdin gate', () => {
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

describe('the status reporter', () => {
	const status = (state: string, kind?: string): string =>
		`${ESC}]7501;state=${state}${kind ? `:kind=${kind}` : ''}:app=claude-code${ST}`;
	const permission = (tool: string): string =>
		JSON.stringify({
			type: 'control_request',
			request_id: 'r1',
			request: { subtype: 'can_use_tool', tool_name: tool, input: {} },
		});

	it('reports idle, working, blocked and done on transitions, and passes every line', () => {
		const lines = [
			'{"type":"system","subtype":"init","session_id":"s"}',
			'{"type":"stream_event","event":{}}',
			'{"type":"stream_event","event":{}}',
			'{"type":"assistant","message":{"content":[{"type":"text","text":"\\"type\\":\\"result\\""}]}}',
			permission('Write'),
			'{"type":"user","message":{}}',
			// Claude's key order is not stable: a result starts with its timing.
			'{"duration_api_ms":120,"type":"result","subtype":"success","is_error":false}',
			permission('AskUserQuestion'),
			'{"type":"stream_event","event":{}}',
			permission('ExitPlanMode'),
		];
		const { out, status: code } = awk(STATUS_REPORTER_AWK, lines);
		expect(code).toBe(0);
		expect(out).toBe(
			[
				status('idle'),
				lines[0],
				'\n',
				status('working'),
				lines[1],
				'\n',
				lines[2],
				'\n',
				lines[3],
				'\n',
				status('blocked', 'permission'),
				lines[4],
				'\n',
				status('working'),
				lines[5],
				'\n',
				status('done'),
				lines[6],
				'\n',
				status('blocked', 'question'),
				lines[7],
				'\n',
				status('working'),
				lines[8],
				'\n',
				status('blocked', 'question'),
				lines[9],
				'\n',
			].join(''),
		);
	});

	it('opens with the resume report when it has one', () => {
		const { out } = awk(STATUS_REPORTER_AWK, [], { b: 'pid=5:time=7:argv=Yg==', k: 'f'.repeat(64) });
		expect(out).toBe(`${ESC}]7577;pid=5:time=7:argv=Yg==:mac=${'f'.repeat(64)}${ST}${status('idle')}`);
	});

	it("exits with Claude's code when the wrapper says it", () => {
		expect(awk(STATUS_REPORTER_AWK, ['claude exited with code 3']).status).toBe(3);
	});
});

describe("the resume report's mac", () => {
	// herdr-core `src/resume/protocol.rs`, `authenticates_the_published_reports`.
	const TOKEN = 'dummy-token-replace-me';
	const VECTORS = [
		'pid=74877:time=1795543200:argv=bnZpbQ==,LVM=,L2hvbWUvdXNlci8ubG9jYWwvc3RhdGUvbnZpbS9zZXNzaW9ucy84ZjJjMWQudmlt:mac=9dbb99bfb856749a87563839d7ce9062818d78cf25909db93f309e0cd3b1909b',
		'pid=74877:time=1795543200:argv=bGF6eWdpdA==:cwd=L2hvbWUvdXNlci9zcmMvcHJvamVjdA==:mac=35cb909805c380336efd3689a125acc774a9dec8422a1d21492ebec06ca758e1',
		'pid=90412:time=1795543200:argv=cmVzdW1lLXdyYXA=,c3No,ZGV2Ym94:mac=e76149d0ba54a83570ffab0583867dacdfa23928ba9d18604f0badea88b62b65',
		'pid=74877:time=1795543200:clear=1:mac=c30603369f98fef581a4098be889175b0c74f0641e49f8b25f4326cb38f97c93',
	];

	const macOf = (body: string, path?: string): string => {
		const run = spawnSync('/bin/sh', ['-c', `${RESUME_MAC_SH}; printf %s "$k"`], {
			env: { ...process.env, ...(path ? { PATH: path } : {}), b: body, OSC7577_TOKEN: TOKEN },
		});
		return run.stdout.toString('utf8');
	};

	it('matches the vectors with sha256sum', () => {
		for (const vector of VECTORS) {
			const [body, mac] = vector.split(':mac=') as [string, string];
			expect(macOf(body)).toBe(mac);
		}
	});

	const shasum = spawnSync('/bin/sh', ['-c', 'command -v shasum']).stdout.toString('utf8').trim();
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

describe('the whole wrapper with a fake claude', () => {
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
			'state=idle:app=claude-code',
			'state=done:app=claude-code',
		]);
		expect(result.out).toContain('claude exited with code 3\n');
	});

	it('finds claude in ~/.local/bin when the PATH does not have it', async () => {
		const home = mkdtempSync(join(tmpdir(), 'oh-home-'));
		mkdirSync(join(home, '.local', 'bin'), { recursive: true });
		const claude = fakeClaude(join(home, '.local', 'bin'), 0);
		expect(claude).toBe(join(home, '.local', 'bin', 'claude'));
		// A PATH with the wrapper's tools and no claude of this machine's.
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
