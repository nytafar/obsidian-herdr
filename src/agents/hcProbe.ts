/**
 * The herdr-core half of the agent probe (`./probe.ts`): the probe script,
 * its answer, and asking it with `machine.exec` and hc's `templates.list` over
 * a connection. Its own module, with nothing that needs Node at load, because
 * the mobile half asks the same over its relay connection (ADR-0012).
 */

import { utf8Text } from '../bytes';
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

/** Which programs exist on the core's machine, in one `machine.exec`. */
export async function probeOverHc(
	requester: HcProbeRequester,
	programs: readonly string[],
	vaultRoot = '',
): Promise<AgentProbe> {
	if (programs.length === 0) return { found: new Set() };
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
