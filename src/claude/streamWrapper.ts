/**
 * The wrapper that runs Claude in stream-json mode inside an hc terminal
 * (ADR-0021, finding `stream-json-in-hc`): one POSIX sh line in the
 * terminal's argv, nothing installed on the host.
 *
 * Its four duties, each measured in the spike:
 *
 * - **The tty.** `stty -icanon -echo -isig` so a line arrives byte-identical
 *   (cooked mode cuts lines at 4,095 bytes and echoes them back) and ctrl+c
 *   is a byte, not a signal. `-ixon` too, so a stray ctrl+s cannot freeze
 *   Claude's output; `-iexten` and `min 1 time 0` pin the rest of
 *   non-canonical input. `icrnl` and `onlcr` stay, so a typed Enter still
 *   ends a line and the screen does not staircase; the reader strips the CR.
 *   Claude itself runs off the tty, in a session of its own, so nothing it
 *   starts can open `/dev/tty` and take the plugin's lines (#216).
 * - **The stdin gate.** `claude -p` refuses a tty on stdin, and one stray
 *   line ends it, while the terminal is shared (a person typing in
 *   herdr-app, `hc send`, `hc interrupt`). So stdin goes through awk, which
 *   passes only lines the plugin's writer (`./protocol.ts`, `encodeLine`)
 *   can make: one object starting `{"type":"user",`, `control_request` or
 *   `control_response`, ending in `}`. The plugin starts every write with a
 *   newline, so a stray partial line ends there and is dropped.
 * - **Status.** Claude reports nothing to hc in `-p` mode, so an awk filter
 *   on stdout passes every line through and writes OSC 7501 on each
 *   transition: idle at start, working on a content line, blocked on a
 *   `can_use_tool` request (kind question for `AskUserQuestion` and
 *   `ExitPlanMode`), working again as soon as the gate passes its answer
 *   (not at the tool's result), done on a `result`. Keys are matched
 *   anywhere in the line, since Claude's key order is not stable. Among
 *   Claude's lines it writes its own ({@link WRAPPER_LINE_TYPE}): one as it
 *   starts and one for each answer, so every client, and the scrollback a
 *   client reads after a reload, knows which requests no longer wait.
 * - **Resume** (cores 0.1.23 and newer, {@link HC_RESUME_REPORT_VERSION}; 0.1.22 gives terminals no `OSC7577_TOKEN`).
 *   An OSC 7577 report naming the same wrapper with `--resume <id>`, so a
 *   kept terminal that is lost comes back on the same session. The resumed
 *   wrapper reports itself again, so a second loss resumes too, and a new
 *   session (`/clear`) is reported again under its own id.
 *
 * **Shape.** `sh -c 'eval "$1"' <name> <script> <gate> <reporter> <mode>
 * <session> <claude> <args…>`: the script, both awk programs and Claude's
 * argv are words of their own, never re-parsed by any shell, so nothing in
 * them needs quoting for sh, fish or nu. hc runs `argv` directly (no login
 * shell), and runs a resume report's argv directly too, through its own
 * launch helper. The script reads its own text as `$1`, which is how it
 * names itself in the report; only `<mode>` and `<session>` differ between
 * the two.
 *
 * **Limits.** hc takes a report of at most 8,192 bytes with at most 64 argv
 * words and no control characters in any of them; {@link claudeWrapperArgv}
 * refuses an argv whose report would break either, rather than start an
 * agent that cannot resume.
 *
 * **What the host needs.** POSIX `sh`, `stty`, `awk`, and for the report
 * `base64`, `date`, `tr`, `cut` and `sha256sum` or, on macOS, `shasum -a
 * 256`; `perl` (or util-linux `setsid`) to take Claude off the tty. `claude`
 * is looked for on the PATH, then in `~/.local/bin`,
 * `~/.claude/local`, `/opt/homebrew/bin` and `/usr/local/bin`, as
 * `remoteHerdrCommand` searches for herdr, because a core older than 0.1.23
 * hands its terminals the environment it was started with, not the login one.
 *
 * Pure: strings only, no Node, so it loads on both halves (ADR-0012).
 */

import { utf8Bytes } from '../bytes';
import { CLAUDE_STREAM_ARGS, SESSION_ID_RE, WRAPPER_LINE_TYPE } from './protocol';
import type { ClaudePermissionMode } from '../runtimes';

/** The first herdr-core whose kept terminals resume from an OSC 7577 report. */
export const HC_RESUME_REPORT_VERSION = '0.1.23';

/** hc's cap on one OSC 7577 frame, `ESC ] 7577 ;` and the terminator included (`resume/protocol.rs`). */
export const OSC7577_FRAME_LIMIT = 8192;

/** hc's cap on the argv words of one resume report. */
export const OSC7577_MAX_ARGV = 64;

/** The terminal's own `$0`: what sh names itself in its error messages. */
export const WRAPPER_NAME = 'gjetr-claude';

/** The bootstrap: the script is `$1`, so it can name itself in the resume report. */
const BOOT = 'eval "$1"';

/**
 * The 7501 record only the wrapper writes, as it starts: a child record
 * (`id`) of its own beside the root status, so it changes nothing that
 * reads the status, while hc keeps it, repeats it in every paint, lists it
 * in the terminal's `records` and drops it when the program ends. A Claude
 * TUI started by hand, or a shell that took a lost wrapper's place, never
 * writes it; `app=claude-code` alone would not tell them apart (#216).
 */
export const WRAPPER_RECORD_ID = 'gjetr';
export const WRAPPER_RECORD_APP = 'gjetr-stream';

/**
 * Whether one OSC 7501 body (what follows `ESC ] 7501 ;`) is the wrapper's
 * own record: its fields, in any order, name {@link WRAPPER_RECORD_ID} and
 * {@link WRAPPER_RECORD_APP}.
 */
export function isWrapperRecord(body: string): boolean {
	const fields = body.split(':');
	return fields.includes(`id=${WRAPPER_RECORD_ID}`) && fields.includes(`app=${WRAPPER_RECORD_APP}`);
}

/**
 * The stdin gate: a line passes when it starts like one of the writer's three
 * shapes and ends in a brace. Brackets rather than backslashes, which every
 * awk reads the same. Before an answer (`control_response`) goes on to
 * Claude, the gate tells the reporter its request id on stderr, which the
 * script points at the reporter's input: `RS a <id> RS` and a newline (RS
 * is byte 30, which JSON never holds raw). Claude writes nothing between
 * taking an answer and the tool's result, so this is how the reporter learns
 * that a request was answered while the tool runs.
 */
export const STDIN_GATE_AWK =
	'/^[{]"type":"(user|control_request|control_response)",/ && /[}]$/ { ' +
	'if (index($0, "{\\"type\\":\\"control_response\\",") == 1 && match($0, /"request_id":"[^"]*"/)) { ' +
	'printf "%ca%s%c\\n", 30, substr($0, RSTART + 14, RLENGTH - 15), 30 > "/dev/stderr"; fflush("/dev/stderr") } ' +
	'print; fflush() }';

/**
 * The stdout reporter, on Claude's output with the gate's answers mixed in.
 * Variables (`-v`): `s` the session, `p` the wrapper's pid, and for the
 * resume report `a` (the argv words before the session id, in base64, the
 * mode word turned into `--resume`), `z` (the words after it, each after a
 * comma) and `h` (the sha256 command); `a` is empty when there is no report
 * to make.
 *
 * - **Start.** The resume report (OSC 7577), the wrapper's own record
 *   ({@link WRAPPER_RECORD_ID}), a start line
 *   (`{"type":"gjetr_wrapper","event":"start","session_id":…}`, which tells
 *   a reader that a request the scrollback still shows died with the
 *   process before), then idle.
 * - **Status.** A content line (a partial message, an assistant or user
 *   message) means working, unless a request still waits; a user message
 *   with `"isReplay":true` is not one (a `set_model` between turns writes
 *   `/model` back that way, and no result follows); a `can_use_tool`
 *   request means blocked (kind question for `AskUserQuestion` and
 *   `ExitPlanMode`), and its id is kept; a `result` means done. Keys are
 *   matched anywhere in the line, since Claude's key order is not stable.
 * - **Answers.** The gate's `RS a <id> RS` for a request still waiting
 *   writes an answered line (`"event":"answered","request_id":…`), which
 *   every client sees live and in the scrollback, then working once nothing
 *   else waits. A later answer to the same request (another client's; Claude
 *   ignores it) writes nothing. Claude withdrawing a request, a result and an
 *   `init` let go of them too. The gate's write may land inside one of
 *   Claude's longer lines; what came before it is kept and joined to the
 *   rest.
 * - **A new session** (`/clear`): an `init` naming another session id
 *   publishes the resume report again, naming that session.
 * - **The end.** The script's `claude exited with code N` line: said again
 *   when N is not 0, and the reporter exits with N. The gate holds the pipe
 *   open, so the reporter cannot wait for its end.
 */
export const STATUS_REPORTER_AWK = [
	'function st(x, y) { if (x == cur && y == kd) return; cur = x; kd = y;',
	'printf "%c]7501;state=%s%s:app=claude-code%c%c", 27, x, (y == "" ? "" : ":kind=" y), 27, 92; fflush() }',
	'function out(l) { print l; fflush() }',
	'function val(l, k) { return match(l, "\\"" k "\\":\\"[^\\"]*\\"") ? substr(l, RSTART + length(k) + 4, RLENGTH - length(k) - 5) : "" }',
	'function run(c, v) { v = ""; c | getline v; close(c); return v }',
	'function rep(i, q) { if (a == "" || i !~ /^[0-9a-fA-F-]+$/) return;',
	'q = "pid=" p ":time=" run("date +%s") ":argv=" a "," run("printf %s " i " | base64") z;',
	'printf "%c]7577;%s:mac=%s%c%c", 27, q, run("printf %s:%s " q " \\"$OSC7577_TOKEN\\" | " h " | cut -c1-64"), 27, 92; fflush() }',
	'function clr(i) { for (i in P) delete P[i]; n = 0 }',
	`function say(t, v) { out("{\\"type\\":\\"${WRAPPER_LINE_TYPE}\\",\\"event\\":\\"" t "\\"," v "}") }`,
	`BEGIN { R = sprintf("%c", 30); rep(s); printf "%c]7501;state=idle:id=${WRAPPER_RECORD_ID}:app=${WRAPPER_RECORD_APP}%c%c", 27, 27, 92;`,
	'say("start", "\\"session_id\\":\\"" s "\\""); st("idle", "") }',
	'{ $0 = f $0; f = ""; j = length($0) }',
	'j && substr($0, j, 1) == R { do j--; while (j > 0 && substr($0, j, 1) != R);',
	'if (j > 0) { f = substr($0, 1, j - 1); m = substr($0, j + 2, length($0) - j - 2);',
	'if (substr($0, j + 1, 1) == "a" && (m in P)) { delete P[m]; n--; say("answered", "\\"request_id\\":\\"" m "\\""); if (!n) st("working", "") }',
	'next } }',
	'/^claude exited with code [0-9]+$/ { e = $5 + 0; if (e) out($0); exit e }',
	'$0 == "" { next }',
	'{ c = index($0, "{\\"type\\":\\"stream_event\\"") == 1 || index($0, "{\\"type\\":\\"assistant\\"") == 1 || (index($0, "{\\"type\\":\\"user\\"") == 1 && !index($0, "\\"isReplay\\":true"));',
	'if (!c && index($0, "\\"subtype\\":\\"can_use_tool\\"")) { i = val($0, "request_id"); if (i != "" && !(i in P)) { P[i] = 1; n++ }',
	'st("blocked", index($0, "\\"tool_name\\":\\"AskUserQuestion\\"") || index($0, "\\"tool_name\\":\\"ExitPlanMode\\"") ? "question" : "permission") }',
	'else if (!c && index($0, "{\\"type\\":\\"control_cancel_request\\"") == 1) { i = val($0, "request_id"); if (i in P) { delete P[i]; n-- } }',
	'else if (!c && index($0, "\\"type\\":\\"result\\"")) { clr(); st("done", "") }',
	'else if (!c && index($0, "\\"subtype\\":\\"init\\"")) { clr(); i = val($0, "session_id"); if (i != "" && i != s) { s = i; rep(s) } }',
	'else if (c && !n) st("working", "");',
	'out($0) }',
	'END { if (f != "") out(f); exit e }',
].join(' ');

/**
 * How the reporter hashes the resume report's mac: `sha256sum`, or on
 * macOS `shasum -a 256`, into `h`; the mac is `sha256(body ":" token)` in
 * hex (hc `resume/protocol.rs`). Exported for the tests, which run the
 * reporter's mac against hc's own test vectors.
 */
export const RESUME_HASHER_SH = 'h=sha256sum; command -v $h >/dev/null 2>&1 || h="shasum -a 256"';

/**
 * The resume report's argv in base64 words around the session id, into `a`
 * and `z` for the reporter, and the hasher into `h`; run only when the core
 * gave the terminal a token. The mode word becomes `--resume`, so the report
 * names a wrapper that continues the session; the session word is left out,
 * since the reporter names whichever session runs now.
 */
function resumeReportSh(prefix: string): string {
	return (
		'if [ -n "$OSC7577_TOKEN" ]; then ' +
		`a=${prefix}; i=0; ` +
		'for w in "$@"; do i=$((i+1)); [ $i = 5 ] && continue; [ $i = 4 ] && w=--resume; ' +
		'w=$(printf %s "$w" | base64 | tr -dc A-Za-z0-9+/=); ' +
		'if [ $i -lt 5 ]; then a=$a,$w; else z=$z,$w; fi; done; ' +
		`${RESUME_HASHER_SH}; fi`
	);
}

/**
 * How Claude leaves the terminal's session, into `x`: perl's
 * `POSIX::setsid` where there is perl (macOS has no setsid program), which
 * also puts back SIGINT and SIGQUIT, ignored in a background command; else
 * util-linux `setsid`. With neither, Claude stays on the terminal as before.
 * `$x` is split by the shell, so the perl program holds no space.
 */
const DETACH_SH =
	'if command -v perl >/dev/null 2>&1; then x="perl -MPOSIX -e setsid;@SIG{INT,QUIT}=(DEFAULT,DEFAULT);exec(@ARGV);exit(127) --"; ' +
	'elif command -v setsid >/dev/null 2>&1; then x=setsid; fi';

/**
 * The script (`$1`). The stdin gate reads the tty and the pipeline runs in
 * the background with `wait` on its last command: sh waits for every member
 * of a foreground pipeline, and the gate, blocked on the tty, would outlive
 * Claude and keep the terminal open. The gate's stderr goes to the
 * reporter's input too (fd 4), for the answers it passes, so the reporter
 * cannot wait for the pipe's end: Claude's stage ends with a `claude exited
 * with code N` line, which the reporter exits on. Then sh exits, and the
 * hangup of its tty ends the gate.
 *
 * Claude runs in a session of its own ({@link DETACH_SH}), its stdin the
 * gate's pipe and without `OSC7577_TOKEN`, so no tool it runs can open the
 * tty or sign a resume report. hc ends a terminal by signalling the
 * terminal's session (hangup, terminate, then kill: `runtime.rs` `kill`,
 * `platform/unix.rs` `signal`), which no longer reaches Claude, so its stage
 * runs Claude in the background and passes a hangup or terminate on to
 * Claude's own process group. Where Claude cannot leave the session it runs
 * in the foreground as before, SIGINT and SIGQUIT put back (a background
 * list starts with them ignored). Claude's stderr shares its stdout's path,
 * so a warning cannot land inside a JSON line on the tty.
 */
function wrapperScript(resumeReport: boolean): string {
	const parts = [
		'stty -icanon -echo -isig -ixon -iexten min 1 time 0 2>/dev/null',
		'g=$2 r=$3 m=$4 s=$5 a= z= h= x=',
	];
	if (resumeReport) parts.push(resumeReportSh(base64Words(['sh', '-c', BOOT, WRAPPER_NAME])));
	parts.push(
		'shift 5',
		'c=$1',
		'shift',
		'case $c in */*) ;; *) command -v "$c" >/dev/null 2>&1 || ' +
			'for d in "$HOME/.local/bin" "$HOME/.claude/local" /opt/homebrew/bin /usr/local/bin; do ' +
			'[ -x "$d/$c" ] && { c=$d/$c; break; }; done;; esac',
		DETACH_SH,
		'{ awk "$g" </dev/tty 2>&4 4>&- | { exec 3<&0 4>&-; trap - INT QUIT; unset OSC7577_TOKEN; ' +
			'if [ -n "$x" ]; then $x "$c" "$@" "$m" "$s" <&3 3<&- 2>&1 & p=$!; ' +
			'trap "kill -s TERM -- -$p 2>/dev/null || kill -s TERM $p" HUP TERM; wait $p; ' +
			'else "$c" "$@" "$m" "$s" <&3 3<&- 2>&1; fi; ' +
			'e=$?; echo; echo "claude exited with code $e"; }; } 4>&1 | ' +
			'awk -v a="$a" -v z="$z" -v s="$s" -v h="$h" -v p=$$ "$r" & wait $!',
	);
	return parts.join('; ');
}


/** What starts one controlled agent. */
export interface ClaudeWrapperOptions {
	/** The `claude` executable on the core's host: absolute, or a name searched for there. */
	binary: string;
	/** The session to start (`--session-id`) or to continue (`--resume`). */
	sessionId: string;
	/** True to continue an existing conversation; false starts the given id. */
	resume: boolean;
	permissionMode: ClaudePermissionMode;
	/** Extra arguments after the fixed ones (a probe's `--model haiku`). */
	extraArgs?: readonly string[];
	/**
	 * Publish an OSC 7577 resume report: only on cores that take one
	 * ({@link coreTakesResumeReport}), and only for a terminal run with `keep`.
	 */
	resumeReport: boolean;
}

/**
 * The terminal's argv for one controlled agent: the wrapper, then Claude's
 * stream-json argv with the session flag last. Throws for a session id that
 * is not one, and, with a resume report, for an argv hc would refuse to
 * resume (over {@link OSC7577_FRAME_LIMIT} bytes, over
 * {@link OSC7577_MAX_ARGV} words, or a word with a control character).
 */
export function claudeWrapperArgv(options: ClaudeWrapperOptions): string[] {
	if (!SESSION_ID_RE.test(options.sessionId)) {
		throw new Error(`not a session id: ${options.sessionId}`);
	}
	const program = [
		options.binary,
		...CLAUDE_STREAM_ARGS,
		'--permission-mode',
		options.permissionMode,
		...(options.extraArgs ?? []),
	];
	const argv = [
		'sh',
		'-c',
		BOOT,
		WRAPPER_NAME,
		wrapperScript(options.resumeReport),
		STDIN_GATE_AWK,
		STATUS_REPORTER_AWK,
		options.resume ? '--resume' : '--session-id',
		options.sessionId,
		...program,
	];
	if (options.resumeReport) {
		const resumed = argv.map((word, index) => (index === 7 ? '--resume' : word));
		if (resumed.length > OSC7577_MAX_ARGV) {
			throw new Error(`the agent's argv has ${resumed.length} words; a resume report takes ${OSC7577_MAX_ARGV}`);
		}
		const control = resumed.find((word) => hasControl(word));
		if (control !== undefined) {
			throw new Error('an argument holds a control character, which a resume report cannot carry');
		}
		const size = resumeFrameBytes(resumed);
		if (size > OSC7577_FRAME_LIMIT) {
			throw new Error(`the agent's resume report would be ${size} bytes; hc takes ${OSC7577_FRAME_LIMIT}`);
		}
	}
	return argv;
}

/**
 * The largest OSC 7577 frame the wrapper can write for `argv` (the resumed
 * one): `ESC ] 7577 ;`, the body with a 10-digit pid and time, the mac and
 * the two-byte terminator.
 */
export function resumeFrameBytes(argv: readonly string[]): number {
	const body = `pid=4294967295:time=9999999999:argv=${base64Words(argv)}:mac=${'0'.repeat(64)}`;
	return '\x1b]7577;'.length + body.length + 2;
}

/** Whether a core of `version` resumes kept terminals from an OSC 7577 report. */
export function coreTakesResumeReport(version: string | null | undefined): boolean {
	const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec((version ?? '').trim());
	if (!match) return false;
	const have = [Number(match[1]), Number(match[2]), Number(match[3])];
	const need = HC_RESUME_REPORT_VERSION.split('.').map(Number);
	for (let i = 0; i < 3; i++) {
		const a = have[i] ?? 0;
		const b = need[i] ?? 0;
		if (a !== b) return a > b;
	}
	return true;
}

/**
 * One line of the wrapper's output as the stream-json reader takes it:
 * terminal control sequences removed (the wrapper's own OSC 7501 and 7577
 * reports land at the start of the next line, and a colour on a stderr
 * line), and a trailing CR from the tty's `onlcr`. JSON escapes every
 * control character inside its strings, so a raw ESC or CR is never part of
 * a stream-json line.
 */
export function cleanStreamLine(line: string): string {
	const text = line.endsWith('\r') ? line.slice(0, -1) : line;
	if (!text.includes('\x1b')) return text;
	let out = '';
	let at = 0;
	while (at < text.length) {
		const escape = text.indexOf('\x1b', at);
		if (escape === -1) {
			out += text.slice(at);
			break;
		}
		out += text.slice(at, escape);
		at = skipEscape(text, escape);
	}
	return out;
}

/** The index right after the escape sequence starting at `at` (an ESC). */
function skipEscape(text: string, at: number): number {
	const kind = text[at + 1];
	if (kind === undefined) return text.length;
	// OSC, DCS, SOS, PM, APC: a string ended by BEL (OSC) or ST (ESC \).
	if (kind === ']' || kind === 'P' || kind === 'X' || kind === '^' || kind === '_') {
		for (let i = at + 2; i < text.length; i++) {
			if (text[i] === '\x07') return i + 1;
			if (text[i] === '\x1b') return text[i + 1] === '\\' ? i + 2 : i;
		}
		return text.length;
	}
	// CSI: parameters and intermediates, then one final byte in @..~.
	if (kind === '[') {
		for (let i = at + 2; i < text.length; i++) {
			const code = text.charCodeAt(i);
			if (code >= 0x40 && code <= 0x7e) return i + 1;
		}
		return text.length;
	}
	// Any other escape is ESC and one byte.
	return at + 2;
}

function hasControl(word: string): boolean {
	for (let i = 0; i < word.length; i++) {
		const code = word.charCodeAt(i);
		if (code < 0x20 || (code >= 0x7f && code < 0xa0)) return true;
	}
	return false;
}

/** The words in base64 (UTF-8, padded), comma-joined, as a report's `argv=` takes them. */
function base64Words(words: readonly string[]): string {
	return words.map((word) => base64Of(word)).join(',');
}

function base64Of(text: string): string {
	let binary = '';
	for (const byte of utf8Bytes(text)) binary += String.fromCharCode(byte);
	return btoa(binary);
}
