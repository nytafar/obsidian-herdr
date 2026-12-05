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
 *   reaches it.
 * - **Claude in stream-json mode**, the argv of {@link claudeArgv}, its stdio
 *   on pipes (it refuses a console on stdin as it refuses a tty).
 * - **Status and resume.** Each stdout line is written to the console after
 *   an OSC 7501 report on a transition (idle as it starts, then working, blocked, done), matching the
 *   sh reporter. With `resume`, an OSC 7577 report names this same command
 *   line with `--resume` in place of `--session-id`, read back from the
 *   process's own command line, so a resumed wrapper reports again.
 *
 * The command line holds no double quote and no control character: the C#
 * travels base64-encoded, every word PowerShell reads is single-quoted, and
 * a 7577 argv entry may not hold a control character. Nothing here needs
 * Node.
 */
import { argIssue, windowsCommandIssue } from '../agents/catalog';
import { WINDOWS_PATH_PREFIX } from '../hc/windowsPath';
import { claudeArgv, type ClaudeArgvOptions } from './protocol';

/** The C# pump (`GjetrW.Run(program, arguments, resume)`), ASCII only. */
export const WINDOWS_PUMP_SOURCE = [
	'using System;using System.Diagnostics;using System.IO;using System.Linq;using System.Text;using System.Threading;',
	'using System.Runtime.InteropServices;using System.Security.Cryptography;using System.Text.RegularExpressions;',
	'public static class GjetrW{',
	'[DllImport("kernel32")]static extern IntPtr GetStdHandle(int n);',
	'[DllImport("kernel32")]static extern bool GetConsoleMode(IntPtr h,out uint m);',
	'[DllImport("kernel32")]static extern bool SetConsoleMode(IntPtr h,uint m);',
	'[DllImport("kernel32")]static extern bool SetConsoleCtrlHandler(IntPtr h,bool a);',
	'[DllImport("kernel32",CharSet=CharSet.Unicode)]static extern bool ReadConsoleW(IntPtr h,char[] b,int n,out int r,IntPtr c);',
	'[DllImport("kernel32",CharSet=CharSet.Unicode)]static extern bool WriteConsoleW(IntPtr h,string s,int n,out int w,IntPtr r);',
	'static IntPtr O;static string S="";',
	'static void W(string s){int w;WriteConsoleW(O,s,s.Length,out w,IntPtr.Zero);}',
	'static void St(string s,string k){if(s==S)return;S=s;W("\\x1b]7501;state="+s+(k==""?"":":kind="+k)+":app=claude-code\\x1b\\\\");}',
	'static string B(string s){return Convert.ToBase64String(Encoding.UTF8.GetBytes(s));}',
	'static bool T(string x,string t){return x.StartsWith("{\\"type\\":\\""+t+"\\"");}',
	'public static int Run(string exe,string args,bool resume){',
	'SetConsoleCtrlHandler(IntPtr.Zero,true);',
	// Input: no processed input, line input or echo (7), and VT input (0x200), which keeps LF.
	'IntPtr I=GetStdHandle(-10);O=GetStdHandle(-11);uint m;',
	'GetConsoleMode(I,out m);SetConsoleMode(I,(m&~7u)|0x200);GetConsoleMode(O,out m);SetConsoleMode(O,m|5);',
	'string t=Environment.GetEnvironmentVariable("OSC7577_TOKEN");',
	'if(resume&&!String.IsNullOrEmpty(t)){var a=Environment.GetCommandLineArgs();',
	'a[a.Length-1]=a[a.Length-1].Replace(" --session-id "," --resume ");',
	'string b="pid="+Process.GetCurrentProcess().Id+":time="+DateTimeOffset.UtcNow.ToUnixTimeSeconds()+":argv="+String.Join(",",a.Select(B))+":cwd="+B(Environment.CurrentDirectory);',
	'W("\\x1b]7577;"+b+":mac="+BitConverter.ToString(SHA256.Create().ComputeHash(Encoding.UTF8.GetBytes(b+":"+t))).Replace("-","").ToLowerInvariant()+"\\x1b\\\\");}',
	'var p=new Process{StartInfo=new ProcessStartInfo(exe,args){UseShellExecute=false,RedirectStandardInput=true,RedirectStandardOutput=true,CreateNoWindow=true,StandardOutputEncoding=new UTF8Encoding(false)}};',
	'p.Start();var i=new StreamWriter(p.StandardInput.BaseStream,new UTF8Encoding(false));',
	'var g=new Regex("^\\\\{\\"type\\":\\"(user|control_request|control_response)\\",.*\\\\}$",RegexOptions.Singleline);',
	'new Thread(()=>{var c=new char[65536];var l=new StringBuilder();int r;',
	'try{while(ReadConsoleW(I,c,c.Length,out r,IntPtr.Zero)&&r>0)for(int j=0;j<r;j++){char h=c[j];',
	'if(h==13||h==10){var s=l.ToString();l.Clear();if(g.IsMatch(s)){i.Write(s+"\\n");i.Flush();}}else l.Append(h);}}catch{}',
	'}){IsBackground=true}.Start();',
	// Idle as it starts, as the sh reporter: the row's first status, and what a client waits for before it writes.
	'St("idle","");',
	'string x;while((x=p.StandardOutput.ReadLine())!=null){',
	'bool n=T(x,"stream_event")||T(x,"assistant")||T(x,"user");',
	'if(!n&&x.Contains("\\"subtype\\":\\"can_use_tool\\""))St("blocked",x.Contains("\\"tool_name\\":\\"AskUserQuestion\\"")||x.Contains("\\"tool_name\\":\\"ExitPlanMode\\"")?"question":"permission");',
	'else if(!n&&x.Contains("\\"type\\":\\"result\\""))St("done","");else if(n)St("working","");',
	'W(x+"\\n");}',
	'p.WaitForExit();return p.ExitCode;}}',
].join('\n');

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
				`Add-Type -TypeDefinition ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${base64(WINDOWS_PUMP_SOURCE)}')));`,
				`exit [GjetrW]::Run($c,'${args.join(' ')}',$${resume})`,
			].join(' '),
		);
	const argv = build(options.resume7577);
	if (options.resume7577 && resumeFrameBytes(argv, options.cwd) > RESUME_FRAME_LIMIT) return build(false);
	return argv;
}
