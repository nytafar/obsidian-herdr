// The wrapper as one POSIX sh line (no helper file on the host): tty to raw-ish
// mode, stdin through `cat` (claude -p refuses a tty stdin), stdout through an
// awk status reporter that emits OSC 7501 on stream transitions, and an
// OSC 7577 resume report naming the same wrapper with `--resume <id>`.
const q = s => `'${s.replace(/'/g, `'\\''`)}'`;

/** awk: pass every line through, report working/blocked/done to hc. */
const AWK = [
	'function st(s,k){ if(s==cur) return; cur=s; printf "\\033]7501;state=%s%s:app=claude-code\\033\\\\", s, (k==""?"":":kind=" k) }',
	// Key order is not stable (a result line starts with "duration_api_ms"), so
	// match the turn's end anywhere, but only on lines that are not content.
	'{ c = index($0,"{\\"type\\":\\"stream_event\\"")==1 || index($0,"{\\"type\\":\\"assistant\\"")==1 || index($0,"{\\"type\\":\\"user\\"")==1;',
	'  if (!c && index($0,"\\"subtype\\":\\"can_use_tool\\"")) st("blocked", index($0,"\\"tool_name\\":\\"AskUserQuestion\\"")||index($0,"\\"tool_name\\":\\"ExitPlanMode\\"") ? "question" : "permission");',
	'  else if (!c && index($0,"\\"type\\":\\"result\\"")) st("done","");',
	'  else if (c) st("working","");',
	'  print; fflush() }',
].join(' ');

/** sh that publishes an OSC 7577 resume report for $$ (needs OSC7577_TOKEN). */
function resumeReport(resumeArgv, cwd) {
	const b64 = s => `$(printf %s ${q(s)} | base64 | tr -d '\\n')`;
	const argv = resumeArgv.map(b64).join(',');
	return `if [ -n "$OSC7577_TOKEN" ]; then b="pid=$$:time=$(date +%s):argv=${argv}:cwd=${b64(cwd)}"; m=$(printf '%s:%s' "$b" "$OSC7577_TOKEN" | sha256sum | cut -c1-64); printf '\\033]7577;%s:mac=%s\\033\\\\' "$b" "$m"; fi`;
}

/** The terminal's argv for a program that speaks stream-json on stdio. */
/** awk on stdin: only whole lines the plugin's writer could have made reach Claude. */
const GATE = '/^\\{"type":"(user|control_request|control_response)",/ && /\\}$/ { print; fflush() }';

export function wrap({ program, resumeProgram, cwd, status = true, resume = true, gate = false }) {
	const run = program.map(q).join(' ');
	const pieces = [gate ? 'stty -icanon -echo -isig' : 'stty -icanon -echo'];
	if (resume && resumeProgram) pieces.push(resumeReport(['sh', '-c', wrapLine({ program: resumeProgram, cwd, status, resume: false, gate })], cwd));
	const input = gate ? `awk ${q(GATE)}` : 'cat';
	pieces.push(status ? `${input} | ${run} | awk ${q(AWK)}` : `${input} | ${run}`);
	return ['sh', '-c', pieces.join('; ')];
}
export const wrapLine = o => wrap(o)[2];
