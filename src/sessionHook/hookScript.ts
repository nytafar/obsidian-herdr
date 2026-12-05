/**
 * The Claude Code `SessionStart` hook that names a herdr-core terminal's
 * Claude session (ADR-0006), and the one settings entry that runs it.
 *
 * The plugin ships only `main.js`, `manifest.json` and `styles.css`, so the
 * hook is generated here, on request, as herdr's own integration does it
 * (`~/.claude/hooks/herdr-agent-state.sh`). It is plain POSIX `sh` and `awk`:
 * no python3 or jq, and nothing that has to be installed first.
 *
 * What it does, in order (each measured against Claude Code 2.1.318 and hc
 * 0.1.18, `docs/architecture.md` "herdr-core: the Claude session hook"):
 *
 * - **Only inside an hc terminal**: `HC_TERMINAL_ID` is set (hc's
 *   `terminal_env`), else it exits.
 * - **Claude's pid** is `CLAUDE_PID`, which Claude sets for every hook and
 *   which equals the terminal's `foreground.pid` when Claude runs from its
 *   shell. `$PPID` is the fallback for a Claude without it.
 * - **Only the terminal's own agent.** `CLAUDE_CODE_CHILD_SESSION` cannot tell
 *   a child: Claude sets it in every hook's environment, a top-level session
 *   included. What does tell is the process group: a Claude started from
 *   another one's tool shell runs in a new session with no terminal, so its
 *   group is not the terminal's foreground group (`/proc/<pid>/stat`, else
 *   `ps -o pgid= -o tpgid=`). Unknown counts as the terminal's own; the
 *   plugin's pid check (ADR-0006) still decides.
 * - **Subagents** (`agent_id` in the hook input) are skipped, as herdr does.
 * - **The input** is read by a small JSON reader in awk: top-level string
 *   fields only, `\"`, `\\` and `\/` decoded, nested values skipped whole,
 *   and a value with a control character or a `\u` escape refused rather
 *   than guessed. No regex over the raw text, so a cwd that contains
 *   `"session_id":` cannot fool it.
 * - **The label** is `obsidian-herdr.session` = {@link SessionLabel}'s JSON,
 *   written with `hc label` (which finds its own core through
 *   `HC_TERMINAL_SOCKET`). Nothing goes to stdout: a `SessionStart` hook's
 *   stdout becomes context for the model.
 */

import { shellQuote } from '../remoteLaunch';
import { SESSION_LABEL_KEY } from './label';

/**
 * Bumped whenever the script or the entry changes; an older one installed
 * reads as outdated and is replaced in place.
 */
export const SESSION_HOOK_VERSION = 1;

/** The script's file name, under the Claude config dir's `hooks/`. */
export const SESSION_HOOK_FILE = 'obsidian-herdr-session.sh';

/** The Windows script's file name, beside it: a herdr-core on Windows has no `sh`. */
export const SESSION_HOOK_FILE_WINDOWS = 'obsidian-herdr-session.ps1';

/** Whether a script path is the Windows one, which picks its text and its command. */
export function isWindowsHookScript(scriptPath: string): boolean {
	return scriptPath.toLowerCase().endsWith('.ps1');
}

/** The line that carries {@link SESSION_HOOK_VERSION} in the script. */
export const SESSION_HOOK_VERSION_MARKER = 'OBSIDIAN_HERDR_HOOK_VERSION';

/** Every start of a session, as herdr's own hook matches them. */
export const SESSION_HOOK_MATCHER = '^(startup|resume|clear|compact|fork)$';

/** Seconds Claude waits for it; `hc label` takes milliseconds. */
export const SESSION_HOOK_TIMEOUT_S = 10;

/** One command hook, as Claude's settings hold it. */
export interface ClaudeCommandHook {
	type: 'command';
	command: string;
	timeout: number;
}

/** One `SessionStart` matcher group. */
export interface ClaudeHookGroup {
	matcher: string;
	hooks: ClaudeCommandHook[];
}

/**
 * The command line in the settings entry: run by `sh`, so no exec bit is
 * needed. The Windows script by `powershell -File`, its path with forward
 * slashes in PowerShell single quotes, any `'` doubled. Claude Code on
 * Windows runs a hook's command in PowerShell (measured: Claude Code 2.1.332
 * wraps it in `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy
 * Bypass -Command "<command>; if (-not $?) { … }"`), where a double-quoted
 * path would expand `$Data` in `C:\Claude$Data` and read a backtick as an
 * escape (review F3); a single-quoted one is literal, spaces and all, and
 * reaches the nested `powershell -File` as written. Windows allows no double
 * quote in a path.
 */
export function sessionHookCommand(scriptPath: string): string {
	if (isWindowsHookScript(scriptPath)) {
		if (scriptPath.includes('"')) throw new Error(`the hook's path cannot hold a double quote: ${scriptPath}`);
		const path = scriptPath.replace(/\\/g, '/').replace(/'/g, "''");
		return `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File '${path}'`;
	}
	return `sh ${shellQuote(scriptPath)}`;
}

/** The one `SessionStart` entry the installer adds. */
export function sessionHookEntry(scriptPath: string): ClaudeHookGroup {
	return {
		matcher: SESSION_HOOK_MATCHER,
		hooks: [{ type: 'command', command: sessionHookCommand(scriptPath), timeout: SESSION_HOOK_TIMEOUT_S }],
	};
}

/** The version a script says it is, or null when it carries no marker. */
export function sessionHookScriptVersion(text: string): number | null {
	const match = new RegExp(`^# ${SESSION_HOOK_VERSION_MARKER}=(\\d+)$`, 'm').exec(text);
	return match ? Number(match[1]) : null;
}

/** The script for a path: the Windows one for a `.ps1`, else the POSIX one. */
export function sessionHookScriptFor(scriptPath: string): string {
	return isWindowsHookScript(scriptPath) ? sessionHookScriptWindows() : sessionHookScript();
}

/**
 * The hook for a herdr-core on Windows, in Windows PowerShell 5.1, which
 * every Windows has. The same steps as {@link sessionHookScript}, measured on
 * pakkesel (Claude Code 2.1.332, hc 0.1.22, 2026-11-29): `HC_TERMINAL_ID`
 * and `CLAUDE_PID` are set, and `CLAUDE_PID` is the terminal's
 * `foreground.pid`. Windows has no process groups to tell a Claude started
 * from another one's tool shell, so the script asks hc for the terminal's
 * foreground pid and labels only when it is this Claude (unknown counts as
 * yes; the plugin's pid check still holds).
 *
 * - The input is parsed by `ConvertFrom-Json`: strings only, no control
 *   characters, a subagent (`agent_id`) skipped.
 * - The label is built by `ConvertTo-Json`, which escapes what JSON needs.
 * - `hc` gets its arguments through .NET's `ProcessStartInfo`, quoted by the
 *   C runtime's rules here: Windows PowerShell 5.1 passes a native
 *   argument's inner double quotes through unescaped, which would cut the
 *   JSON apart.
 * - Nothing reaches stdout, which Claude would hand the model as context;
 *   any failure exits 0 quietly.
 */
export function sessionHookScriptWindows(): string {
	return String.raw`# obsidian-herdr session hook, written by the Gjetr plugin for Obsidian.
# ${SESSION_HOOK_VERSION_MARKER}=${SESSION_HOOK_VERSION}
# Claude Code runs it on SessionStart. Inside a herdr-core terminal it labels
# the terminal with this session: ${SESSION_LABEL_KEY}={"v":1,"session":...,
# "pid":...,"transcript":...}. The plugin's remove deletes this file and its
# settings entry, and reinstalling overwrites it: add your own hooks beside it.
$ErrorActionPreference = 'Stop'
try {
	$raw = [Console]::In.ReadToEnd()
	# Only in a herdr-core terminal.
	if (-not $env:HC_TERMINAL_ID) { exit 0 }
	# Claude's own pid. The plugin accepts the label only while it is the
	# terminal's foreground pid.
	$claudePid = [long]0
	if (-not [long]::TryParse([string]$env:CLAUDE_PID, [ref]$claudePid) -or $claudePid -le 0) { exit 0 }
	$in = $raw | ConvertFrom-Json
	if ($in.hook_event_name -ne 'SessionStart') { exit 0 }
	# A subagent, skipped the way herdr skips it.
	if ($null -ne $in.agent_id -and $in.agent_id -ne $false -and [string]$in.agent_id -ne '') { exit 0 }
	$session = $in.session_id
	$transcript = $in.transcript_path
	if (-not ($session -is [string]) -or $session -eq '') { exit 0 }
	if (-not ($transcript -is [string]) -or $transcript -eq '') { exit 0 }
	if ($session -match '[\x00-\x1f\x7f]' -or $transcript -match '[\x00-\x1f\x7f]') { exit 0 }
	$hc = $null
	foreach ($name in 'hc.exe', 'herdr-core.exe') {
		$found = Get-Command $name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
		if ($found) { $hc = $found.Source; break }
	}
	if (-not $hc) {
		$installed = Join-Path $env:LOCALAPPDATA 'Programs\herdr-core\hc.exe'
		if (Test-Path -LiteralPath $installed) { $hc = $installed } else { exit 0 }
	}
	function Invoke-Hc([string[]]$words) {
		$quoted = foreach ($word in $words) { '"' + (($word -replace '(\\*)"', '$1$1\"') -replace '(\\+)$', '$1$1') + '"' }
		$start = New-Object System.Diagnostics.ProcessStartInfo
		$start.FileName = $hc
		$start.Arguments = $quoted -join ' '
		$start.UseShellExecute = $false
		$start.CreateNoWindow = $true
		$start.RedirectStandardOutput = $true
		$start.RedirectStandardError = $true
		$process = [System.Diagnostics.Process]::Start($start)
		$out = $process.StandardOutput.ReadToEnd()
		[void]$process.StandardError.ReadToEnd()
		[void]$process.WaitForExit(8000)
		return $out
	}
	# Only the terminal's own agent: a Claude started by another one, from its
	# tool shell, is not the terminal's foreground program.
	try {
		$terminal = (Invoke-Hc @('get', $env:HC_TERMINAL_ID, '--json')) | ConvertFrom-Json
		$foreground = $terminal.foreground.pid
		if ($null -ne $foreground -and [long]$foreground -ne $claudePid) { exit 0 }
	} catch { }
	$label = [ordered]@{ v = 1; session = $session; pid = $claudePid; transcript = $transcript } | ConvertTo-Json -Compress
	[void](Invoke-Hc @('label', $env:HC_TERMINAL_ID, ('${SESSION_LABEL_KEY}=' + $label)))
} catch { }
exit 0
`;
}

/** The hook script, exactly as it is written to disk. */
export function sessionHookScript(): string {
	// String.raw keeps every backslash as the shell and awk read it. The
	// script has no `${` of its own, so the only interpolations are these.
	return String.raw`#!/bin/sh
# obsidian-herdr session hook, written by the Herdr plugin for Obsidian.
# ${SESSION_HOOK_VERSION_MARKER}=${SESSION_HOOK_VERSION}
# Claude Code runs it on SessionStart. Inside a herdr-core terminal it labels
# the terminal with this session: ${SESSION_LABEL_KEY}={"v":1,"session":...,
# "pid":...,"transcript":...}. The plugin's remove deletes this file and its
# settings entry, and reinstalling overwrites it: add your own hooks beside it.

input=$(cat 2>/dev/null)

# Only in a herdr-core terminal.
[ -n "$HC_TERMINAL_ID" ] || exit 0

# Claude's own pid. The plugin accepts the label only while it is the
# terminal's foreground pid.
pid=$CLAUDE_PID
[ -n "$pid" ] || pid=$PPID
case $pid in '' | *[!0-9]*) exit 0 ;; esac

# Only the terminal's own agent: a Claude started by another one, from its
# tool shell, has no terminal and so is not in the foreground process group.
# Unknown counts as yes, and the plugin's pid check still holds.
if [ -r "/proc/$pid/stat" ]; then
	groups=$(awk '{ sub(/.*\) /, ""); print $3, $6 }' "/proc/$pid/stat" 2>/dev/null)
else
	groups=$(ps -o pgid= -o tpgid= -p "$pid" 2>/dev/null)
fi
set -f
set -- $groups
set +f
if [ $# -eq 2 ] && [ "$1" != "$2" ]; then exit 0; fi

hc=$(command -v hc 2>/dev/null || command -v herdr-core 2>/dev/null) || hc=$HOME/.local/bin/herdr-core
[ -x "$hc" ] || exit 0

# A small JSON reader: top-level string fields, escapes decoded, nested values
# skipped whole. A value with a control character or a \u escape is refused.
label=$(printf '%s\n' "$input" | LC_ALL=C awk -v pid="$pid" '
function ws() { while (i <= n && index(" \t\r\n", substr(s, i, 1)) > 0) i++ }
function str(   c, out) {
	i++; out = ""
	while (i <= n) {
		c = substr(s, i, 1)
		if (c == "\"") { i++; return out }
		if (c == "\\") {
			i++; c = substr(s, i, 1)
			if (c == "\"" || c == "\\" || c == "/") out = out c
			else bad = 1
			i++; continue
		}
		if (c < " ") bad = 1
		out = out c; i++
	}
	err = 1; return out
}
function skip(   c, d) {
	c = substr(s, i, 1)
	if (c == "\"") { str(); return }
	if (c == "{" || c == "[") {
		d = 0
		while (i <= n) {
			c = substr(s, i, 1)
			if (c == "\"") { str(); continue }
			if (c == "{" || c == "[") d++
			else if (c == "}" || c == "]") { d--; if (d == 0) { i++; return } }
			i++
		}
		err = 1; return
	}
	while (i <= n && index(",}] \t\r\n", substr(s, i, 1)) == 0) i++
}
function esc(v,   k, c, out) {
	out = ""
	for (k = 1; k <= length(v); k++) {
		c = substr(v, k, 1)
		if (c == "\"" || c == "\\") out = out "\\"
		out = out c
	}
	return out
}
{ s = s $0 "\n" }
END {
	n = length(s); i = 1; err = 0
	ws(); if (substr(s, i, 1) != "{") exit
	i++
	while (!err) {
		ws(); ch = substr(s, i, 1)
		if (ch == "}") break
		if (ch != "\"") exit
		key = str(); ws()
		if (substr(s, i, 1) != ":") exit
		i++; ws()
		if (substr(s, i, 1) == "\"") {
			bad = 0; got = str()
			if (bad) lit[key] = "?"; else val[key] = got
		} else { st = i; skip(); lit[key] = substr(s, st, i - st) }
		ws(); ch = substr(s, i, 1)
		if (ch == ",") { i++; continue }
		if (ch == "}") break
		exit
	}
	if (err) exit
	if (val["hook_event_name"] != "SessionStart") exit
	# A subagent, skipped the way herdr skips it.
	if (val["agent_id"] != "") exit
	if (("agent_id" in lit) && lit["agent_id"] != "null" && lit["agent_id"] != "false") exit
	if (val["session_id"] == "" || val["transcript_path"] == "") exit
	printf "{\"v\":1,\"session\":\"%s\",\"pid\":%s,\"transcript\":\"%s\"}", esc(val["session_id"]), pid, esc(val["transcript_path"])
}')
[ -n "$label" ] || exit 0

"$hc" label "$HC_TERMINAL_ID" "${SESSION_LABEL_KEY}=$label" >/dev/null 2>&1
exit 0
`;
}
