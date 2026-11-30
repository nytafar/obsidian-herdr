/**
 * herdr-core in a WSL distribution, from Obsidian on Windows (ADR-0016).
 *
 * WSL 2 does not let a Windows process reach a Unix socket inside the
 * distribution, but `hc connect` speaks over stdin and stdout, and
 * `wsl.exe --exec` carries those as plain pipes. So the transport is the SSH
 * one with `wsl.exe` in place of `ssh -T <host>`: the same script finds hc
 * (on the PATH, else `~/.local/bin`, since `--exec` starts no login shell),
 * and everything above the connection follows the SSH code path, the vault
 * path included, in its Linux form.
 *
 * `--exec` runs the program itself, with no shell in between on either side,
 * so the script travels as one argv word and is never re-quoted.
 */

import { isWindows, wslExecutable, type HostOs } from '../platform';
import { remoteConnectScript } from './client';
import { nodeFs } from '../nodeOnDemand';

/**
 * `wsl.exe [-d <distro>] --exec sh -c '<find hc> connect'`; an empty distro
 * is WSL's default one.
 */
export function wslConnectArgv(distro: string, binary: string, env: NodeJS.ProcessEnv): string[] {
	const name = distro.trim();
	return [wslExecutable(env), ...(name ? ['-d', name] : []), '--exec', 'sh', '-c', remoteConnectScript(binary)];
}

/**
 * Why a WSL runtime cannot run here, or null when it can: WSL is a Windows
 * feature, and its launcher is always `%SystemRoot%\System32\wsl.exe`.
 */
export function wslUnavailable(
	os: HostOs,
	env: NodeJS.ProcessEnv,
	exists: (path: string) => boolean = (path) => nodeFs().existsSync(path),
): string | null {
	if (!isWindows(os)) return 'WSL runtimes run only when Obsidian is on Windows';
	if (!exists(wslExecutable(env))) return 'WSL is not installed on this machine (wsl.exe was not found)';
	return null;
}
