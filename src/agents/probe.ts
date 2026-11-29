/**
 * The probes behind the agent catalog (issue #125): which of a list of
 * programs exist on a runtime's machine, asked once per connection.
 *
 * - **This machine:** the binary search herdr's own discovery does
 *   (`herdr/binary.ts`): Homebrew, `/usr/local/bin`, `~/.local/bin`, the
 *   settings' extra PATH entries, then the login shell's PATH, which is asked
 *   once for the whole list and only when the fixed directories missed one.
 *   Filesystem checks otherwise; nothing else is spawned.
 * - **An SSH host:** one `ssh -T <host> sh -c '<script>' sh <vault> <program>…`, in
 *   the shape of `remoteHerdrCommand`. The script first asks the user's own
 *   shell there (`$SHELL -l -i -c 'printenv PATH'`) for its PATH, because
 *   that is where agents start: herdr runs them in an interactive pane
 *   shell, herdr-core in `"$SHELL" -ic` (`hc/actions.ts`). An nvm, bun or
 *   npm-global install is on that PATH and not on the non-interactive one.
 *   Then the non-interactive PATH, then the same three directories there.
 * - **herdr-core over SSH:** the same script in one `machine.exec` over the
 *   runtime's own connection, and hc's `templates.list`.
 *
 * The script prints the 1-based index of every program it found, then `ok`,
 * so a cut-off answer is told from "nothing installed", and a `~` the remote
 * login shell might expand never has to be matched back. It holds no single
 * quote or backslash, so a fish or nu login shell reads the quoted script the
 * way `sh` does (the same rule as `remoteHerdrCommand`).
 *
 * The user's shell is asked with `printenv PATH`, an external program in
 * every shell, so bash, zsh, fish and nu all answer in the colon form
 * without the script quoting a `$` for them. Its stdin is `/dev/null`, its
 * stderr dropped (an interactive shell without a terminal complains about
 * job control), only its last line kept (an rc file may print), and only a
 * line starting with `/` used. It runs under `timeout` where the machine has
 * one; where it has none, a shell that hangs runs into the probe's own
 * timeout, which is a failed, unverified probe rather than a wrong answer.
 *
 * Version-manager shims (mise's `~/.local/share/mise/shims/`, asdf's
 * `~/.asdf/shims/`) are executable for every tool the manager ever
 * installed, active or not, and whether one runs depends on the working
 * directory. Agents start in the vault (or a folder in it), so a shim counts
 * only when `mise which <name>` (or `asdf which`) answers from the runtime's
 * vault root: the local vault path, or `remoteVaultPath` on a remote. Measured
 * 2026-11-06: 11 of 16 programs found on one Linux machine were mise shims
 * for tools not active there. If the manager cannot answer (missing, cannot
 * run, timed out), the shim counts, as before.
 */

import { shellQuote } from '../hc/client';
import { depsOs, userPath, type DiscoveryDeps } from '../herdr/binary';
import {
	binaryDirectories,
	executableNames,
	expandHomeFor,
	isPathLike,
	pathApi,
	readPath,
	splitPathList,
	type HostOs,
} from '../platform';
import type { RunCommand } from '../herdr/ssh';
import type { AgentProbe } from './catalog';
import { PROBE_SCRIPT, probeScriptArgs, parseProbeOutput } from './hcProbe';

// The herdr-core probe and the script live in `./hcProbe.ts`, loadable without Node.
export {
	HC_PROBE_TIMEOUT_S,
	PROBE_SCRIPT,
	parseProbeOutput,
	parseTemplates,
	probeOverHc,
	probeScriptArgs,
	readHcTemplates,
	type HcProbeRequester,
} from './hcProbe';

/** How long the SSH probe may take before it counts as failed. */
export const SSH_PROBE_TIMEOUT_MS = 15_000;
/** How long one local `mise which` or `asdf which` may take. */
export const SHIM_TIMEOUT_MS = 3_000;

/** The remote command of the SSH probe: the script, the vault root and the programs, quoted. */
export function sshProbeCommand(programs: readonly string[], vaultRoot = ''): string {
	return ['sh', '-c', PROBE_SCRIPT, ...probeScriptArgs(programs, vaultRoot)].map(shellQuote).join(' ');
}

/** The SSH probe's argv for `ssh`, non-interactive like every other ssh here. */
export function sshProbeArgs(host: string, programs: readonly string[], vaultRoot = ''): string[] {
	return ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', host, sshProbeCommand(programs, vaultRoot)];
}

/**
 * Which programs exist on an SSH host, in one `ssh`. `run` is `ssh.ts`'s
 * runner: no shell on this side, killed on timeout, empty on failure.
 */
export async function probeOverSsh(
	host: string,
	programs: readonly string[],
	run: RunCommand,
	options: { sshBinary?: string; timeoutMs?: number; vaultRoot?: string } = {},
): Promise<AgentProbe> {
	if (programs.length === 0) return { found: new Set() };
	const trimmed = host.trim();
	if (!trimmed) return { found: null, error: 'the runtime has no SSH host' };
	const controller = new AbortController();
	const stdout = await run(options.sshBinary ?? 'ssh', sshProbeArgs(trimmed, programs, options.vaultRoot), {
		signal: controller.signal,
		timeoutMs: options.timeoutMs ?? SSH_PROBE_TIMEOUT_MS,
	});
	const found = parseProbeOutput(stdout, programs);
	return found ? { found } : { found: null, error: `ssh ${trimmed} did not answer` };
}

/** A version manager whose shims resolve per working directory. */
export type ShimManager = 'mise' | 'asdf';

/**
 * The manager behind a shim, or null for an ordinary program. mise's shims
 * are symlinks to `mise` itself, in `…/mise/shims/`; asdf's are scripts in
 * `~/.asdf/shims/`, or `$ASDF_DATA_DIR/shims/`.
 */
export function shimManagerOf(
	path: string,
	realPath: string | null,
	env: NodeJS.ProcessEnv = {},
	os: HostOs = 'linux',
): ShimManager | null {
	const paths = pathApi(os);
	const slashed = path.replace(/\\/g, '/');
	const stem = (file: string): string => paths.basename(file).replace(/\.exe$/i, '');
	if (slashed.includes('/mise/shims/')) return 'mise';
	if (realPath && stem(realPath) === 'mise' && stem(path) !== 'mise') return 'mise';
	if (slashed.includes('/.asdf/shims/')) return 'asdf';
	const asdfData = env.ASDF_DATA_DIR?.trim();
	if (asdfData && paths.dirname(path) === paths.join(asdfData, 'shims')) return 'asdf';
	return null;
}

/**
 * Which programs exist on this machine. A path (absolute or `~/`) is checked
 * as it is; a name in the fixed directories and the extras, then on the
 * login shell's PATH, asked once and only when needed.
 *
 * A program found as a mise or asdf shim is asked of its manager, `mise which
 * <name>` with the vault root as working directory and no shell: a tool that
 * is not active there would not run where agents start, so it is not found.
 * When the manager cannot be found, cannot be spawned or times out, the file
 * counts as found, as it did before.
 */
export async function probeLocal(
	programs: readonly string[],
	options: { extraPath?: string; vaultRoot?: string; skipLoginShell?: boolean; loginShellTimeoutMs?: number },
	deps: DiscoveryDeps,
): Promise<AgentProbe> {
	const os = depsOs(deps);
	const paths = pathApi(os);
	const hits = new Map<string, string>();
	const missing: string[] = [];
	const allDirectories = binaryDirectories(os, deps.env, deps.home, splitPathList(options.extraPath ?? '', os));
	const directories = allDirectories.filter((entry) => !entry.fallback).map((entry) => entry.path);
	// Searched only after the login shell's PATH (macOS and Linux), so a program
	// it finds keeps winning over a copy in a folder added later.
	const fallbackDirectories = allDirectories.filter((entry) => entry.fallback).map((entry) => entry.path);
	const inAny = (program: string, dirs: readonly string[]): string | null => {
		for (const dir of dirs) {
			for (const file of executableNames(program, os)) {
				const path = paths.join(expandHomeFor(os, dir, deps.home), file);
				if (deps.isExecutable(path)) return path;
			}
		}
		return null;
	};
	for (const program of programs) {
		if (isPathLike(program, os)) {
			const path = expandHomeFor(os, program, deps.home);
			if (deps.isExecutable(path)) hits.set(program, path);
			continue;
		}
		const path = inAny(program, directories);
		if (path) hits.set(program, path);
		else missing.push(program);
	}
	let shellDirs: string[] = [];
	if (missing.length > 0 && !options.skipLoginShell) {
		const shellPath = await userPath(deps, options.loginShellTimeoutMs);
		shellDirs = splitPathList(shellPath ?? '', os).map((dir) => expandHomeFor(os, dir, deps.home));
		for (const program of missing) {
			const path = inAny(program, shellDirs);
			if (path) hits.set(program, path);
		}
	}
	for (const program of missing) {
		if (hits.has(program)) continue;
		const path = inAny(program, fallbackDirectories);
		if (path) hits.set(program, path);
	}
	// Where a manager is looked for when the shim does not name it.
	const managerDirs = (manager: ShimManager): string[] => [
		...(manager === 'asdf'
			? [paths.join(expandHomeFor(os, deps.env.ASDF_DIR?.trim() || '~/.asdf', deps.home), 'bin')]
			: []),
		...directories,
		...fallbackDirectories,
		...splitPathList(readPath(deps.env, os), os),
		...shellDirs,
	];
	const cwd = options.vaultRoot?.trim() || deps.home;
	const active = async (path: string): Promise<boolean> => {
		const real = deps.realPath?.(path) ?? null;
		const manager = shimManagerOf(path, real, deps.env, os);
		if (!manager) return true;
		const stem = (file: string): string => paths.basename(file).replace(/\.exe$/i, '');
		const binary =
			manager === 'mise' && real && stem(real) === 'mise' ? real : inAny(manager, managerDirs(manager));
		if (!binary) return true;
		const result = await deps.run(binary, ['which', stem(path)], {
			timeoutMs: SHIM_TIMEOUT_MS,
			env: deps.env,
			cwd,
		});
		return result.failed === true || result.code === 0;
	};
	const entries = [...hits];
	const answers = await Promise.all(entries.map(([, path]) => active(path)));
	const found = new Set<string>();
	entries.forEach(([program], index) => {
		if (answers[index]) found.add(program);
	});
	return { found };
}
