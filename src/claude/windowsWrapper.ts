/**
 * The controlled-Claude wrapper for a Windows herdr-core host (ADR-0021,
 * slice 6 of #216): the same four duties as the POSIX sh wrapper, as one
 * Windows PowerShell 5.1 command line, with nothing installed on the host.
 *
 * PowerShell compiles a small C# pump with `Add-Type` (the .NET Framework
 * compiler every Windows 11 ships) and runs it:
 *
 * - **Terminal transparency.** The console input mode loses line input, echo
 *   and processed input (ctrl+c is a character, not a signal), and gains
 *   virtual-terminal input: without it ConPTY drops every LF byte, so only CR
 *   would end a line. Input is read with `ReadConsoleW`. Measured on
 *   pakkesel (hc 0.1.22, its bundled OpenConsole): 5 KB and 70 KB lines,
 *   escaped newlines and non-ASCII text arrive byte-identical, and output
 *   lines up to 314 KB and OSC 7501 pass through ConPTY unchanged.
 * - **The stdin gate.** Only whole lines the plugin's writer
 *   (`./protocol.ts`) could have made reach Claude, as in the sh wrapper.
 *   The wrapper also ignores console control events, and Claude runs with no
 *   window on a console of its own, so an interrupt in the terminal never
 *   reaches it, and nothing Claude starts can read the terminal's console
 *   (the race the sh wrapper's `setsid` closes on `/dev/tty`). Claude gets
 *   no `OSC7577_TOKEN`.
 * - **Claude in stream-json mode**, the argv of {@link claudeArgv}, its stdio
 *   on pipes (it refuses a console on stdin as it refuses a tty).
 * - **Status and resume.** Each stdout line is written to the console after
 *   an OSC 7501 report on a transition, as the sh reporter does: its own
 *   record and a start line as it starts, then idle, working, blocked,
 *   working again as an answer goes in (with an answered line), done. With
 *   `resume`, an OSC 7577 report names this same command line with
 *   `--resume` in place of `--session-id`, read back from the process's own
 *   command line, so a resumed wrapper reports again; a new session
 *   (`/clear`) is reported again under its own id.
 *
 * The command line holds no double quote and no control character: the C#
 * travels in a single-quoted string with its double quotes as backticks,
 * every word PowerShell reads is single-quoted, and a 7577 argv entry may
 * not hold a control character. Nothing here needs Node.
 */
import { argIssue, windowsCommandIssue } from '../agents/catalog';
import { WINDOWS_PATH_PREFIX } from '../hc/windowsPath';
import { claudeArgv, WRAPPER_LINE_TYPE, type ClaudeArgvOptions } from './protocol';
import { WRAPPER_RECORD_APP, WRAPPER_RECORD_ID } from './streamWrapper';

/**
 * The C# pump (`GjetrW.Run(program, arguments, resume)`), ASCII only, C# 5
 * (what `Add-Type` compiles in Windows PowerShell 5.1). The sh reporter's
 * rules (`./streamWrapper.ts`, `STATUS_REPORTER_AWK`), in one process, so
 * one lock (`L`) keeps every console write whole and the pending requests
 * (`P`) shared between the gate thread and the reporter:
 *
 * - **Start.** The resume report, the wrapper's own record
 *   (`WRAPPER_RECORD_ID`), the start line, idle.
 * - **Answers.** The gate thread, passing a `control_response` for a
 *   request still waiting, writes the answered line and goes working once
 *   none waits, before Claude has it; a later answer to it writes nothing.
 * - **A new session.** An `init` naming another session publishes the
 *   resume report again with that id in place of the one on its command
 *   line (`Q`).
 * - **Claude's process** gets no `OSC7577_TOKEN`. It runs with no window,
 *   so on a console of its own: nothing it starts reaches this terminal's
 *   console, as `/dev/tty` would on a POSIX host.
 */
export const WINDOWS_PUMP_SOURCE = [
	'using System;using System.Collections.Generic;using System.Diagnostics;using System.IO;using System.Linq;using System.Text;using System.Threading;',
	'using System.Runtime.InteropServices;using System.Security.Cryptography;using System.Text.RegularExpressions;',
	'public static class GjetrW{',
	'[DllImport("kernel32")]static extern IntPtr GetStdHandle(int n);',
	'[DllImport("kernel32")]static extern bool GetConsoleMode(IntPtr h,out uint m);',
	'[DllImport("kernel32")]static extern bool SetConsoleMode(IntPtr h,uint m);',
	'[DllImport("kernel32")]static extern bool SetConsoleCtrlHandler(IntPtr h,bool a);',
	'[DllImport("kernel32",CharSet=CharSet.Unicode)]static extern bool ReadConsoleW(IntPtr h,char[] b,int n,out int r,IntPtr c);',
	'[DllImport("kernel32",CharSet=CharSet.Unicode)]static extern bool WriteConsoleW(IntPtr h,string s,int n,out int w,IntPtr r);',
	'static IntPtr O;static string S="",K="",Q="",C="",T;static bool Rs;static object L=new object();static HashSet<string> P=new HashSet<string>();',
	'static void W(string s){lock(L){int w;WriteConsoleW(O,s,s.Length,out w,IntPtr.Zero);}}',
	'static void St(string s,string k){lock(L){if(s==S&&k==K)return;S=s;K=k;W("\\x1b]7501;state="+s+(k==""?"":":kind="+k)+":app=claude-code\\x1b\\\\");}}',
	'static string V(string x,string k){var m=Regex.Match(x,"\\""+k+"\\":\\"([^\\"]*)\\"");return m.Success?m.Groups[1].Value:"";}',
	`static void Y(string e,string k,string v){W("{\\"type\\":\\"${WRAPPER_LINE_TYPE}\\",\\"event\\":\\""+e+"\\",\\""+k+"\\":\\""+v+"\\"}\\n");}`,
	'static string B(string s){return Convert.ToBase64String(Encoding.UTF8.GetBytes(s));}',
	'static bool Ty(string x,string t){return x.StartsWith("{\\"type\\":\\""+t+"\\"");}',
	// The resume report, naming session `d`: this command line, `--resume d` in place of the session flag.
	'static void R(string d){if(!Rs||String.IsNullOrEmpty(T)||!Regex.IsMatch(d,"^[0-9a-fA-F-]+$"))return;var a=Environment.GetCommandLineArgs();',
	'a[a.Length-1]=a[a.Length-1].Replace(" --session-id "+Q," --resume "+d).Replace(" --resume "+Q," --resume "+d);',
	'string b="pid="+Process.GetCurrentProcess().Id+":time="+DateTimeOffset.UtcNow.ToUnixTimeSeconds()+":argv="+String.Join(",",a.Select(B))+":cwd="+B(Environment.CurrentDirectory);',
	'W("\\x1b]7577;"+b+":mac="+BitConverter.ToString(SHA256.Create().ComputeHash(Encoding.UTF8.GetBytes(b+":"+T))).Replace("-","").ToLowerInvariant()+"\\x1b\\\\");}',
	'public static int Run(string exe,string args,bool resume){',
	'SetConsoleCtrlHandler(IntPtr.Zero,true);',
	// Input: no processed input, line input or echo (7), and VT input (0x200), which keeps LF.
	'IntPtr I=GetStdHandle(-10);O=GetStdHandle(-11);uint m;',
	'GetConsoleMode(I,out m);SetConsoleMode(I,(m&~7u)|0x200);GetConsoleMode(O,out m);SetConsoleMode(O,m|5);',
	'T=Environment.GetEnvironmentVariable("OSC7577_TOKEN");Rs=resume;Q=C=Regex.Match(args,"--(?:session-id|resume) (\\\\S+)").Groups[1].Value;',
	'R(Q);',
	`W("\\x1b]7501;state=idle:id=${WRAPPER_RECORD_ID}:app=${WRAPPER_RECORD_APP}\\x1b\\\\");Y("start","session_id",Q);`,
	'var f=new ProcessStartInfo(exe,args){UseShellExecute=false,RedirectStandardInput=true,RedirectStandardOutput=true,CreateNoWindow=true,StandardOutputEncoding=new UTF8Encoding(false)};',
	'f.EnvironmentVariables.Remove("OSC7577_TOKEN");var p=new Process{StartInfo=f};',
	'p.Start();var i=new StreamWriter(p.StandardInput.BaseStream,new UTF8Encoding(false));',
	'var g=new Regex("^\\\\{\\"type\\":\\"(user|control_request|control_response)\\",.*\\\\}$",RegexOptions.Singleline);',
	'new Thread(()=>{var c=new char[65536];var l=new StringBuilder();int r;',
	'try{while(ReadConsoleW(I,c,c.Length,out r,IntPtr.Zero)&&r>0)for(int j=0;j<r;j++){char h=c[j];',
	'if(h==13||h==10){var s=l.ToString();l.Clear();if(g.IsMatch(s)){',
	'if(Ty(s,"control_response")){var d=V(s,"request_id");lock(L){if(P.Remove(d)){Y("answered","request_id",d);if(P.Count==0)St("working","");}}}',
	'i.Write(s+"\\n");i.Flush();}}else l.Append(h);}}catch{}',
	'}){IsBackground=true}.Start();',
	// Idle as it starts, as the sh reporter: the row's first status.
	'St("idle","");',
	'string x;while((x=p.StandardOutput.ReadLine())!=null){lock(L){',
	'bool n=Ty(x,"stream_event")||Ty(x,"assistant")||(Ty(x,"user")&&!x.Contains("\\"isReplay\\":true"));',
	'if(!n&&x.Contains("\\"subtype\\":\\"can_use_tool\\"")){var d=V(x,"request_id");if(d!="")P.Add(d);',
	'St("blocked",x.Contains("\\"tool_name\\":\\"AskUserQuestion\\"")||x.Contains("\\"tool_name\\":\\"ExitPlanMode\\"")?"question":"permission");}',
	'else if(!n&&Ty(x,"control_cancel_request"))P.Remove(V(x,"request_id"));',
	'else if(!n&&x.Contains("\\"type\\":\\"result\\"")){P.Clear();St("done","");}',
	'else if(!n&&x.Contains("\\"subtype\\":\\"init\\"")){P.Clear();var d=V(x,"session_id");if(d!=""&&d!=C){C=d;R(d);}}',
	'else if(n&&P.Count==0)St("working","");',
	'W(x+"\\n");}}',
	'p.WaitForExit();return p.ExitCode;}}',
].join('');

/**
 * The pump as the command line carries it: in a PowerShell single-quoted
 * string, its double quotes as backticks, which the line turns back. The
 * source holds no single quote, backtick or control character
 * (`tests/claudeWindowsWrapper.test.ts`), so nothing else changes. Not
 * base64: the resume report base64s the whole line again, and hc takes a
 * report of at most 8,192 bytes.
 */
const PUMP_IN_LINE = `('${WINDOWS_PUMP_SOURCE.replace(/"/g, '`')}'.Replace([char]96,[char]34))`;

/** The most an OSC 7577 frame may hold, in bytes (hc's `LIMIT`). */
export const RESUME_FRAME_LIMIT = 8192;

/**
 * The longest program name `GetCommandLineArgs` may give back for
 * PowerShell, which the report names first: its full path, with room.
 */
const POWERSHELL_PATH_ROOM = 96;

export interface WindowsWrapperOptions extends ClaudeArgvOptions {
	/**
	 * Publish an OSC 7577 resume report (cores from 0.1.23, run with `keep`;
	 * a 0.1.22 core on Windows gives its terminals no `OSC7577_TOKEN`, and the
	 * pump then sends nothing). Dropped when the report would not fit hc's
	 * frame for this `cwd`.
	 */
	resume7577: boolean;
	/** The terminal's folder, which the report names. */
	cwd: string;
}

function base64(text: string): string {
	const bytes = new TextEncoder().encode(text);
	let binary = '';
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary);
}

/** The program as a PowerShell expression giving its path. */
function programExpression(program: string): string {
	if (/^~[\\/]/.test(program)) return `(Join-Path $HOME '${program.slice(2)}')`;
	if (/^[A-Za-z]:[\\/]/.test(program)) return `'${program}'`;
	return `(Get-Command '${program}' -CommandType Application | Select-Object -First 1).Source`;
}

function powerShellArgv(command: string): string[] {
	return ['powershell.exe', '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command];
}

/** The bytes of the OSC 7577 frame the wrapper would publish for `argv` in `cwd`. */
export function resumeFrameBytes(argv: readonly string[], cwd: string): number {
	const entries = argv.map((arg, i) => (i === 0 ? 'x'.repeat(POWERSHELL_PATH_ROOM) : arg));
	const body =
		`pid=4294967295:time=99999999999:argv=${entries.map(base64).join(',')}:cwd=${base64(cwd)}` + `:mac=${'0'.repeat(64)}`;
	return '\x1b]7577;'.length + body.length + '\x1b\\'.length;
}

/**
 * The terminal argv that runs Claude in stream-json mode on a Windows core,
 * for `terminal.run`. Throws on a program or argument the command line cannot
 * hold plainly, as the PowerShell agent launch does.
 */
export function windowsClaudeWrapperArgv(options: WindowsWrapperOptions): string[] {
	const [program, ...args] = claudeArgv(options);
	if (program === undefined) throw new Error('no program');
	const programIssue = windowsCommandIssue(program);
	if (programIssue) throw new Error(programIssue);
	for (const arg of args) {
		const issue = argIssue(arg);
		if (issue) throw new Error(issue);
	}
	const build = (resume: boolean): string[] =>
		powerShellArgv(
			[
				"$ErrorActionPreference='Stop';",
				WINDOWS_PATH_PREFIX,
				`$c=${programExpression(program)};`,
				`Add-Type -TypeDefinition ${PUMP_IN_LINE};`,
				`exit [GjetrW]::Run($c,'${args.join(' ')}',$${resume})`,
			].join(' '),
		);
	const argv = build(options.resume7577);
	if (options.resume7577 && resumeFrameBytes(argv, options.cwd) > RESUME_FRAME_LIMIT) return build(false);
	return argv;
}
