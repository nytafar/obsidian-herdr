/**
 * The controlled-Claude wrapper for a Windows herdr-core host (ADR-0021,
 * slice 6 of #216). The live checks on pakkesel are in the finding
 * `stream-json-in-hc` ("Windows hosts"); these hold the command line to the
 * shape those checks measured.
 */

import { describe, expect, it } from 'vitest';
import { CLAUDE_STREAM_ARGS } from '../src/claude/protocol';
import {
	RESUME_FRAME_LIMIT,
	WINDOWS_PUMP_SOURCE,
	resumeFrameBytes,
	windowsClaudeWrapperArgv,
	type WindowsWrapperOptions,
} from '../src/claude/windowsWrapper';

const SESSION = '3b3ad50c-0000-4000-8000-000000000001';

function options(over: Partial<WindowsWrapperOptions> = {}): WindowsWrapperOptions {
	return {
		binary: 'claude',
		sessionId: SESSION,
		resume: false,
		permissionMode: 'acceptEdits',
		extraArgs: ['--model', 'haiku'],
		resume7577: true,
		cwd: 'C:\\Users\\marti\\Documents\\Vault\\project',
		...over,
	};
}

function command(over: Partial<WindowsWrapperOptions> = {}): string {
	const argv = windowsClaudeWrapperArgv(options(over));
	return argv[argv.length - 1] ?? '';
}

/** The C# the command line carries, as PowerShell turns it back. */
function pumpIn(text: string): string {
	const quoted = /-TypeDefinition \('([^']*)'\.Replace\(\[char\]96,\[char\]34\)\);/.exec(text)?.[1] ?? '';
	return quoted.replace(/`/g, '"');
}

describe('windowsClaudeWrapperArgv', () => {
	it('runs Windows PowerShell with one -Command word and no profile', () => {
		const argv = windowsClaudeWrapperArgv(options());
		expect(argv.slice(0, -1)).toEqual([
			'powershell.exe',
			'-NoLogo',
			'-NoProfile',
			'-NonInteractive',
			'-ExecutionPolicy',
			'Bypass',
			'-Command',
		]);
		expect(argv).toHaveLength(8);
	});

	it('holds no double quote, no control character and nothing but ASCII', () => {
		for (const word of windowsClaudeWrapperArgv(options())) {
			expect(word).not.toContain('"');
			expect(word).toMatch(/^[\x20-\x7e]*$/);
		}
	});

	it('carries the pump source unchanged', () => {
		expect(pumpIn(command())).toBe(WINDOWS_PUMP_SOURCE);
	});

	it('passes Claude the stream-json argv on one line, the session flag between spaces', () => {
		const text = command();
		const args = /\[GjetrW\]::Run\(\$c,'([^']*)',\$(true|false)\)$/.exec(text);
		expect(args?.[1]).toBe(
			[...CLAUDE_STREAM_ARGS, '--permission-mode', 'acceptEdits', '--session-id', SESSION, '--model', 'haiku'].join(' '),
		);
		expect(args?.[2]).toBe('true');
		// The pump's resume report swaps exactly this, once.
		expect(text.split(` --session-id ${SESSION}`)).toHaveLength(2);
		expect(command({ resume: true })).toContain(` --resume ${SESSION} `);
	});

	it('finds the program as the agent launch does', () => {
		expect(command()).toContain(
			"$c=(Get-Command 'claude' -CommandType Application | Select-Object -First 1).Source;",
		);
		expect(command()).toContain("$env:Path = [Environment]::GetEnvironmentVariable('Path','Machine')");
		expect(command({ binary: 'C:\\Tools\\Claude Code\\claude.exe' })).toContain("$c='C:\\Tools\\Claude Code\\claude.exe';");
		expect(command({ binary: '~\\.local\\bin\\claude.exe' })).toContain("$c=(Join-Path $HOME '.local\\bin\\claude.exe');");
	});

	it('refuses a program or an argument the line cannot hold plainly', () => {
		expect(() => windowsClaudeWrapperArgv(options({ binary: "claude'; rm" }))).toThrow(/not a plain command/);
		expect(() => windowsClaudeWrapperArgv(options({ extraArgs: ['--append-system-prompt', "it's"] }))).toThrow(
			/not a plain argument/,
		);
		expect(() => windowsClaudeWrapperArgv(options({ extraArgs: ['two words'] }))).toThrow(/not a plain argument/);
		expect(() => windowsClaudeWrapperArgv(options({ sessionId: 'nope' }))).toThrow(/not a session id/);
	});

	it('leaves the resume report out when asked, or when it would not fit hc frame', () => {
		expect(command({ resume7577: false })).toMatch(/,\$false\)$/);
		const deep = `C:\\${'folder\\'.repeat(400)}`;
		expect(command({ cwd: deep })).toMatch(/,\$false\)$/);
	});
});

describe('resumeFrameBytes', () => {
	it('keeps the report of an ordinary start well inside the frame limit', () => {
		const argv = windowsClaudeWrapperArgv(options());
		const bytes = resumeFrameBytes(argv, options().cwd);
		expect(bytes).toBeLessThan(RESUME_FRAME_LIMIT - 1000);
	});

	it('counts PowerShell as named by its full path, whatever the argv says', () => {
		// .NET's GetCommandLineArgs gave this full path on pakkesel.
		const full = 'C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
		const short = resumeFrameBytes(['powershell.exe', 'x'], 'C:\\a');
		expect(short).toBe(resumeFrameBytes([full, 'x'], 'C:\\a'));
		const exact = '\x1b]7577;'.length + 'pid=4294967295:time=99999999999:argv='.length;
		expect(short).toBeGreaterThan(exact + Math.ceil(full.length / 3) * 4);
	});
});

describe('the pump', () => {
	it('travels in a single-quoted string: no single quote, backtick or control character of its own', () => {
		expect(WINDOWS_PUMP_SOURCE).not.toMatch(/['`\p{Cc}]/u);
	});

	it('makes the console transparent and ignores interrupts', () => {
		// Line input, echo and processed input off; VT input on, which keeps LF.
		expect(WINDOWS_PUMP_SOURCE).toContain('SetConsoleMode(I,(m&~7u)|0x200)');
		expect(WINDOWS_PUMP_SOURCE).toContain('SetConsoleCtrlHandler(IntPtr.Zero,true)');
		expect(WINDOWS_PUMP_SOURCE).toContain('CreateNoWindow=true');
		// No tool Claude runs can sign a resume report.
		expect(WINDOWS_PUMP_SOURCE).toContain('f.EnvironmentVariables.Remove("OSC7577_TOKEN")');
	});

	it('opens with its own record and a start line, as the sh reporter does (#216)', () => {
		const record = WINDOWS_PUMP_SOURCE.indexOf('state=idle:id=gjetr:app=gjetr-stream');
		expect(record).toBeGreaterThan(-1);
		expect(record).toBeLessThan(WINDOWS_PUMP_SOURCE.indexOf('p.Start();'));
		expect(WINDOWS_PUMP_SOURCE).toContain('Y("start","session_id",Q);');
		expect(WINDOWS_PUMP_SOURCE).toContain('{\\"type\\":\\"gjetr_wrapper\\",\\"event\\":\\""+e+"\\",');
	});

	it('goes working as the gate passes an answer to a waiting request, saying so in a line, before Claude has it', () => {
		const answer = WINDOWS_PUMP_SOURCE.indexOf('if(P.Remove(d)){Y("answered","request_id",d);if(P.Count==0)St("working","");}');
		expect(answer).toBeGreaterThan(-1);
		expect(answer).toBeLessThan(WINDOWS_PUMP_SOURCE.indexOf('i.Write(s+"\\n")'));
		// A request is kept until answered, withdrawn, or the turn ends; content keeps blocked while one waits.
		expect(WINDOWS_PUMP_SOURCE).toContain('if(d!="")P.Add(d);');
		expect(WINDOWS_PUMP_SOURCE).toContain('P.Remove(V(x,"request_id"))');
		expect(WINDOWS_PUMP_SOURCE).toContain('else if(n&&P.Count==0)St("working","");');
	});

	it('reports idle as it starts, before the first line, as the sh reporter does (#216)', () => {
		const idle = WINDOWS_PUMP_SOURCE.indexOf('St("idle","");');
		expect(idle).toBeGreaterThan(WINDOWS_PUMP_SOURCE.indexOf('p.Start();'));
		expect(idle).toBeLessThan(WINDOWS_PUMP_SOURCE.indexOf('while((x=p.StandardOutput.ReadLine())!=null)'));
	});

	it('gates stdin to the lines the strict writer makes, as the sh gate does', () => {
		expect(WINDOWS_PUMP_SOURCE).toContain(
			'new Regex("^\\\\{\\"type\\":\\"(user|control_request|control_response)\\",.*\\\\}$",RegexOptions.Singleline)',
		);
	});

	it('reports status with the keys the sh reporter matches', () => {
		for (const key of [
			'\\"subtype\\":\\"can_use_tool\\"',
			'\\"tool_name\\":\\"AskUserQuestion\\"',
			'\\"tool_name\\":\\"ExitPlanMode\\"',
			'\\"type\\":\\"result\\"',
			':app=claude-code',
		]) {
			expect(WINDOWS_PUMP_SOURCE).toContain(key);
		}
	});

	it("counts a replayed command (a settings change's) as no turn, as the sh reporter does", () => {
		expect(WINDOWS_PUMP_SOURCE).toContain('(Ty(x,"user")&&!x.Contains("\\"isReplay\\":true"))');
	});

	it('signs the resume report as hc checks it, and again for a new session', () => {
		expect(WINDOWS_PUMP_SOURCE).toContain('Environment.GetEnvironmentVariable("OSC7577_TOKEN")');
		expect(WINDOWS_PUMP_SOURCE).toContain('Replace(" --session-id "+Q," --resume "+d).Replace(" --resume "+Q," --resume "+d)');
		expect(WINDOWS_PUMP_SOURCE).toContain('Encoding.UTF8.GetBytes(b+":"+T)');
		expect(WINDOWS_PUMP_SOURCE).toContain('if(d!=""&&d!=C){C=d;R(d);}');
	});

	it('is ASCII, so the base64 the command line holds is the source byte for byte', () => {
		const outside = [...WINDOWS_PUMP_SOURCE].filter((c) => c < ' ' || c > '~');
		expect(outside).toEqual([]);
	});
});
