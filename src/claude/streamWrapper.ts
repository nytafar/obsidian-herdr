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
 *   `ExitPlanMode`), done on a `result`. Keys are matched anywhere in the
 *   line, since Claude's key order is not stable.
 * - **Resume** (cores 0.1.23 and newer, {@link HC_RESUME_REPORT_VERSION}; 0.1.22 gives terminals no `OSC7577_TOKEN`).
 *   An OSC 7577 report naming the same wrapper with `--resume <id>`, so a
 *   kept terminal that is lost comes back on the same session. The resumed
 *   wrapper reports itself again, so a second loss resumes too.
 *
 * **Shape.** `sh -c 'eval "$1"' <name> <script> <gate> <reporter> <mode>
 * <session> <claude> <args…>`: the script, both awk programs and Claude's
 * argv are words of their own, never re-parsed by any shell, so nothing in
 * them needs quoting for sh, fish or nu. hc runs `argv` directly (no login
 * shell), and runs a resume report's argv directly too, through its own
 * launch helper. The script reads its own text as `$1`, which is how it
 * names itself in the report; only `<mode>` differs between the two.
 *
 * **Limits.** hc takes a report of at most 8,192 bytes with at most 64 argv
 * words and no control characters in any of them; {@link claudeWrapperArgv}
 * refuses an argv whose report would break either, rather than start an
 * agent that cannot resume.
 *
 * **What the host needs.** POSIX `sh`, `stty`, `awk`, and for the report
 * `base64`, `date`, `tr`, `cut` and `sha256sum` or, on macOS, `shasum -a
 * 256`. `claude` is looked for on the PATH, then in `~/.local/bin`,
 * `~/.claude/local`, `/opt/homebrew/bin` and `/usr/local/bin`, as
 * `remoteHerdrCommand` searches for herdr, because a core older than 0.1.23
 * hands its terminals the environment it was started with, not the login one.
 *
 * Pure: strings only, no Node, so it loads on both halves (ADR-0012).
 */

import { utf8Bytes } from '../bytes';
import { CLAUDE_STREAM_ARGS, SESSION_ID_RE } from './protocol';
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
 * The stdin gate: a line passes when it starts like one of the writer's three
 * shapes and ends in a brace. Brackets rather than backslashes, which every
 * awk reads the same.
 */
export const STDIN_GATE_AWK = '/^[{]"type":"(user|control_request|control_response)",/ && /[}]$/ { print; fflush() }';

/**
 * The stdout reporter. `b` and `k` (set with `-v`) are the 7577 report's body
 * and mac, empty when there is none. A content line (a partial message,
 * an assistant or user message) means working; anything else is looked at
 * for a permission request or a turn's end.
 */
export const STATUS_REPORTER_AWK = [
	'function st(s, x) { if (s == cur) return; cur = s;',
	'printf "%c]7501;state=%s%s:app=claude-code%c%c", 27, s, (x == "" ? "" : ":kind=" x), 27, 92; fflush() }',
	'BEGIN { if (k != "") printf "%c]7577;%s:mac=%s%c%c", 27, b, k, 27, 92; st("idle", "") }',
	'{ c = index($0, "{\\"type\\":\\"stream_event\\"") == 1 || index($0, "{\\"type\\":\\"assistant\\"") == 1 || index($0, "{\\"type\\":\\"user\\"") == 1;',
	'if (!c && index($0, "\\"subtype\\":\\"can_use_tool\\"")) st("blocked", index($0, "\\"tool_name\\":\\"AskUserQuestion\\"") || index($0, "\\"tool_name\\":\\"ExitPlanMode\\"") ? "question" : "permission");',
	'else if (!c && index($0, "\\"type\\":\\"result\\"")) st("done", "");',
	'else if (c) st("working", "");',
	'else if (index($0, "claude exited with code ") == 1) e = $5 + 0;',
	'print; fflush() }',
	'END { exit e }',
].join(' ');

/**
 * The resume report's body and mac, into `b` and `k`: every word of the
 * wrapper's own argv in base64, the mode word turned into `--resume`, and
 * the mac `sha256(body ":" token)` in hex (hc `resume/protocol.rs`). Run
 * only when the core gave the terminal a token. Exported for the tests,
 * which run the mac part against hc's own test vectors.
 */
export const RESUME_MAC_SH =
	'h=sha256sum; command -v $h >/dev/null 2>&1 || h="shasum -a 256"; ' +
	'k=$(printf %s:%s "$b" "$OSC7577_TOKEN" | $h | cut -c1-64)';

function resumeReportSh(prefix: string): string {
	return (
		'if [ -n "$OSC7577_TOKEN" ]; then ' +
		`a=${prefix}; i=0; ` +
		'for w in "$@"; do i=$((i+1)); [ $i = 4 ] && w=--resume; ' +
		'a=$a,$(printf %s "$w" | base64 | tr -dc A-Za-z0-9+/=); done; ' +
		'b=pid=$$:time=$(date +%s):argv=$a; ' +
		`${RESUME_MAC_SH}; fi`
	);
}

/**
 * The script (`$1`). The stdin gate reads the tty and the pipeline runs in
 * the background with `wait` on its last command: sh waits for every member
 * of a foreground pipeline, and the gate, blocked on the tty, would outlive
 * Claude and keep the terminal open. Once the reporter has drained Claude's
 * output, sh exits, and the hangup of its tty ends the gate. A background
 * list starts with SIGINT and SIGQUIT ignored, which Claude's tools would
 * inherit, so Claude's stage puts them back. Claude's stderr shares its
 * stdout's path, so a warning cannot land inside a JSON line on the tty,
 * and an exit other than 0 is said in a line of its own and becomes the
 * terminal's exit code.
 */
function wrapperScript(resumeReport: boolean): string {
	const parts = [
		'stty -icanon -echo -isig -ixon -iexten min 1 time 0 2>/dev/null',
		'g=$2 r=$3 m=$4 s=$5 b= k=',
	];
	if (resumeReport) parts.push(resumeReportSh(base64Words(['sh', '-c', BOOT, WRAPPER_NAME])));
	parts.push(
		'shift 5',
		'c=$1',
		'shift',
		'case $c in */*) ;; *) command -v "$c" >/dev/null 2>&1 || ' +
			'for d in "$HOME/.local/bin" "$HOME/.claude/local" /opt/homebrew/bin /usr/local/bin; do ' +
			'[ -x "$d/$c" ] && { c=$d/$c; break; }; done;; esac',
		'awk "$g" </dev/tty | { trap - INT QUIT; "$c" "$@" "$m" "$s" 2>&1; e=$?; ' +
			'[ $e = 0 ] || echo "claude exited with code $e"; } | awk -v b="$b" -v k="$k" "$r" & wait $!',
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
