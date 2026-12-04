/**
 * The herdr-core half of the agent probe (`./probe.ts`): the probe script,
 * its answer, and asking it with `machine.exec` and hc's `templates.list` over
 * a connection. Its own module, with nothing that needs Node at load, because
 * the mobile half asks the same over its relay connection (ADR-0012).
 */

import { utf8Text } from '../bytes';
import { readWindowsPathFacts, WINDOWS_PATH_FACTS_LINE, windowsLaunchDirs } from '../hc/windowsPath';
import type { AgentProbe, HcTemplate } from './catalog';

/** `machine.exec`'s own timeout for the probe, in seconds. */
export const HC_PROBE_TIMEOUT_S = 15;

/**
 * The probe, as `sh -c` runs it with the vault root as `$1` (empty for none,
 * which is the home directory) and the programs as `$2…`.
 *
 * A program found as a mise or asdf shim is asked of its manager from the
 * vault root (`mise which <name>`): a shim for a tool that is not active
 * there would not run where agents start, so it is not found. When the
 * manager is missing, times out (124, or killed) or cannot run (126 and up),
 * the file counts as found, as before; after one timeout no further shim is
 * asked, so the shims together add at most one `timeout 3` to the budget.
 */
export const PROBE_SCRIPT =
	't=; u=; if command -v timeout >/dev/null 2>&1; then t="timeout 10"; u="timeout 3"; fi; ' +
	'x=; if [ -n "${SHELL:-}" ]; then ' +
	'x=$($t "$SHELL" -l -i -c "printenv PATH" </dev/null 2>/dev/null | tail -n 1); fi; ' +
	'case $x in /*) PATH=$x:$PATH ;; esac; ' +
	'v=${1:-}; shift; case $v in "~/"*) v=$HOME/${v#??} ;; esac; [ -n "$v" ] || v=$HOME; ' +
	'cd "$v" 2>/dev/null || cd "$HOME" 2>/dev/null; s=1; ' +
	'i=0; for p in "$@"; do i=$((i+1)); f=; ' +
	'case $p in ' +
	'"~/"*) f=$HOME/${p#??} ;; ' +
	'/*) f=$p ;; ' +
	'*) f=$(command -v "$p" 2>/dev/null) || f=; ' +
	'[ -n "$f" ] || for d in /opt/homebrew/bin /usr/local/bin "$HOME/.local/bin"; do ' +
	'[ -x "$d/$p" ] && { f=$d/$p; break; }; done ;; ' +
	'esac; ' +
	'[ -n "$f" ] && [ -x "$f" ] || continue; ' +
	'w=; case $f in */mise/shims/*) w=mise ;; */.asdf/shims/*) w=asdf ;; esac; ' +
	'if [ -n "$w" ] && [ -n "$s" ]; then b=$(command -v $w 2>/dev/null) || b=; ' +
	'[ -n "$b" ] || for d in /opt/homebrew/bin /usr/local/bin "$HOME/.local/bin" "$HOME/.asdf/bin"; do ' +
	'[ -x "$d/$w" ] && { b=$d/$w; break; }; done; ' +
	'if [ -n "$b" ]; then $u "$b" which "${f##*/}" </dev/null >/dev/null 2>&1; r=$?; ' +
	'if [ $r -eq 124 ] || [ $r -gt 128 ]; then s=; fi; ' +
	'if [ $r -ne 0 ] && [ $r -lt 124 ]; then continue; fi; fi; fi; ' +
	'echo $i; ' +
	'done; echo ok';

/**
 * The programs the probe found, from its output: the indices it printed,
 * mapped back to the list it was given. Null when the answer did not end in
 * `ok`, which is a failed or cut-off probe, not an empty machine.
 */
export function parseProbeOutput(stdout: string, programs: readonly string[]): Set<string> | null {
	const lines = stdout
		.split('\n')
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
	if (lines.at(-1) !== 'ok') return null;
	const found = new Set<string>();
	for (const line of lines.slice(0, -1)) {
		const index = Number(line);
		const program = Number.isInteger(index) ? programs[index - 1] : undefined;
		if (program !== undefined) found.add(program);
	}
	return found;
}

/** What follows `sh -c <script>`: `$0`, the vault root (`$1`), the programs. */
export function probeScriptArgs(programs: readonly string[], vaultRoot = ''): string[] {
	return ['sh', vaultRoot.trim(), ...programs];
}

/** The slice of `HcClient` the herdr-core probe asks through. */
export interface HcProbeRequester {
	request<T>(method: string, params: unknown): Promise<T>;
}

/** hc's `templates.list` answer as templates; anything unreadable is left out. */
export function parseTemplates(value: unknown): HcTemplate[] {
	const list = (value as { templates?: unknown } | null)?.templates;
	if (!Array.isArray(list)) return [];
	const templates: HcTemplate[] = [];
	for (const entry of list) {
		if (typeof entry !== 'object' || entry === null) continue;
		const record = entry as Record<string, unknown>;
		if (typeof record.name !== 'string' || record.name.trim() === '') continue;
		templates.push({
			name: record.name.trim(),
			...(typeof record.description === 'string' ? { description: record.description } : {}),
			...(typeof record.error === 'string' && record.error.trim() ? { error: record.error } : {}),
		});
	}
	return templates;
}

/** hc's templates, or none on a core without the method or on any failure. */
export async function readHcTemplates(requester: HcProbeRequester): Promise<HcTemplate[]> {
	try {
		return parseTemplates(await requester.request<unknown>('templates.list', {}));
	} catch {
		return [];
	}
}

/** What a Windows shell runs a bare name as (PowerShell's and cmd's own lookup, by `PATHEXT`). */
const WINDOWS_RUNNABLE = ['.exe', '.cmd', '.bat', '.com', '.ps1'];

/** `C:\dir\x.exe` or `C:/dir/x.exe`. */
function windowsPath(program: string): { dir: string; file: string } | null {
	const match = /^([A-Za-z]:[\\/].*)[\\/]([^\\/]+)$/.exec(program.trim());
	return match ? { dir: match[1] ?? '', file: match[2] ?? '' } : null;
}

/**
 * The programs `where.exe` found, from its stdout (one full path per line):
 * a bare name counts when a match is that name with an extension Windows
 * runs (`codex.cmd`; npm's extensionless `codex` beside it is for sh), a
 * name with such an extension when it matches as it stands.
 */
export function parseWhereOutput(stdout: string, programs: readonly string[]): Set<string> {
	const files = new Set(
		stdout
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter((line) => line.length > 0)
			.map((line) => (line.split(/[\\/]/).at(-1) ?? '').toLowerCase()),
	);
	const found = new Set<string>();
	for (const program of programs) {
		const name = program.trim().toLowerCase();
		if (!name || /[\\/]/.test(name)) continue;
		const hasExtension = WINDOWS_RUNNABLE.some((extension) => name.endsWith(extension));
		const hit = hasExtension ? files.has(name) : WINDOWS_RUNNABLE.some((extension) => files.has(`${name}${extension}`));
		if (hit) found.add(program);
	}
	return found;
}

/** Bare names per `where.exe`: its time grows with names times folders, and framed calls run side by side. */
export const WHERE_GROUP = 6;

/**
 * The probe on a Windows core, which has no `sh` (`machine.exec sh` fails
 * with `spawn_failed`, "cannot start sh: program not found"; measured
 * 2026-12-03 on hc 0.1.22). It searches what the launcher searches
 * (`../hc/windowsPath.ts`). `where.exe` with the bare names in groups of
 * {@link WHERE_GROUP}, sent together, searches hc's own PATH (it answers
 * the ones it found and says nothing about the rest on stdout); beside them
 * one `cmd.exe` line reads the core's environment and the registry's Path,
 * and the folders the launch adds to hc's PATH (`%USERPROFILE%\.local\bin`,
 * where Claude's installer puts `claude.exe`, and what an install added to
 * the registry since the core started) are searched with one `where.exe
 * <dir>;<dir>:<name>…`. One `where.exe /Q <dir>:<file>` per Windows path. A
 * `~/` or POSIX path is not a Windows program. When the launch's folders
 * cannot be read, the probe has no answer rather than a "missing" a start
 * would contradict.
 */
async function probeWindowsOverHc(requester: HcProbeRequester, programs: readonly string[]): Promise<AgentProbe> {
	type Exec = { code?: unknown; stdout?: unknown; truncated?: boolean; timed_out?: boolean } | null;
	const exec = (params: { argv: string[] } | { line: string }): Promise<Exec> =>
		requester.request<Exec>('machine.exec', { ...params, timeout: HC_PROBE_TIMEOUT_S });
	/** The output of a run that finished, or null. */
	const output = (result: Exec): string | null =>
		!result || result.truncated || result.timed_out || typeof result.stdout !== 'string' ? null : base64Text(result.stdout);
	const names = programs.filter((program) => program.trim() && !/[\\/~]/.test(program.trim())).map((name) => name.trim());
	const asks: Promise<string | null>[] = [];
	for (let i = 0; i < names.length; i += WHERE_GROUP) {
		asks.push(exec({ argv: ['where.exe', ...names.slice(i, i + WHERE_GROUP)] }).then(output));
	}
	if (names.length > 0) {
		asks.push(
			exec({ line: WINDOWS_PATH_FACTS_LINE }).then(async (result) => {
				const text = output(result);
				const facts = text === null ? null : readWindowsPathFacts(text);
				if (!facts) return null;
				const added = windowsLaunchDirs(facts, false);
				if (added.length === 0) return '';
				const dirs = added.join(';');
				return output(await exec({ argv: ['where.exe', ...names.map((name) => `${dirs}:${name}`)] }));
			}),
		);
	}
	const paths = programs.flatMap((program) => {
		const path = windowsPath(program);
		if (!path) return [];
		return [exec({ argv: ['where.exe', '/Q', `${path.dir}:${path.file}`] }).then((result) => (result?.code === 0 ? program : null))];
	});
	const [texts, pathsFound] = await Promise.all([Promise.all(asks), Promise.all(paths)]);
	if (texts.some((text) => text === null)) return { found: null, error: 'herdr-core did not finish the check' };
	const found = parseWhereOutput(texts.join('\n'), names);
	for (const program of pathsFound) if (program !== null) found.add(program);
	return { found };
}

/**
 * The answer of a promise that has settled already, without waiting for one
 * that has not: a settled promise's reaction is queued ahead of the resolved
 * sentinel's, so it wins the race.
 */
async function ifSettled(answer: Promise<boolean> | undefined): Promise<boolean | undefined> {
	if (!answer) return undefined;
	try {
		return await Promise.race([answer, Promise.resolve(undefined)]);
	} catch {
		return undefined;
	}
}

/**
 * Which programs exist on the core's machine, in one `machine.exec`: the
 * `sh` script, or on a Windows core, which has no `sh`, `where.exe`. Either
 * answers, so the catalog does not ask again on every reconnect (it does for
 * a probe that failed). `windows`: whether the core runs Windows, as the
 * connection's prime asked it (`primeCoreIsWindows`); used only when it has
 * answered already, so a POSIX core's probe never waits on it, and a Windows
 * core is spared the `sh` that fails.
 */
export async function probeOverHc(
	requester: HcProbeRequester,
	programs: readonly string[],
	vaultRoot = '',
	windows?: Promise<boolean>,
): Promise<AgentProbe> {
	if (programs.length === 0) return { found: new Set() };
	if ((await ifSettled(windows)) === true) {
		try {
			return await probeWindowsOverHc(requester, programs);
		} catch (error) {
			return { found: null, error: error instanceof Error ? error.message : String(error) };
		}
	}
	try {
		const result = await requester.request<{ stdout?: unknown; truncated?: boolean; timed_out?: boolean } | null>(
			'machine.exec',
			{ argv: ['sh', '-c', PROBE_SCRIPT, ...probeScriptArgs(programs, vaultRoot)], timeout: HC_PROBE_TIMEOUT_S },
		);
		if (!result || result.truncated || result.timed_out || typeof result.stdout !== 'string') {
			return { found: null, error: 'herdr-core did not finish the check' };
		}
		const found = parseProbeOutput(base64Text(result.stdout), programs);
		return found ? { found } : { found: null, error: 'herdr-core did not finish the check' };
	} catch (error) {
		// No `sh` on the core's machine: Windows.
		if ((error as { kind?: unknown } | null)?.kind === 'spawn_failed') {
			try {
				return await probeWindowsOverHc(requester, programs);
			} catch (windowsError) {
				return { found: null, error: windowsError instanceof Error ? windowsError.message : String(windowsError) };
			}
		}
		return { found: null, error: error instanceof Error ? error.message : String(error) };
	}
}

/** Base64 read as UTF-8, without `Buffer`. */
function base64Text(value: string): string {
	const binary = atob(value);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return utf8Text(bytes);
}
