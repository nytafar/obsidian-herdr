/**
 * A PowerShell window of its own, for "Run in a PowerShell window" in Get
 * started on Windows (ADR-0008): Windows has no `script(1)` for a terminal
 * tab, but it has its own console, which the user watches, can stop, and
 * closes; the plugin keeps no handle on it.
 *
 * Measured in Obsidian on pakkesel (2026-11-29): a `powershell.exe` spawned
 * straight from Obsidian, detached or not, gets its stdin from NUL, so
 * `-NoExit` reads end of input and the window is gone at once (exit 0, no
 * installer run). A console window of its own comes from `start`, so the
 * window is opened with `cmd.exe /d /c start "<title>" "<powershell>" …`.
 * That command line is the plugin's own, fixed text: the command to run
 * travels as `-EncodedCommand` (UTF-16LE in base64), so `cmd.exe` parses no
 * character that came from anywhere else. `cmd.exe` exits 0 once `start` has
 * opened the window and non-zero when it could not.
 */

import { nodeChildProcess, nodePath } from '../nodeOnDemand';

/** The window's title. */
const WINDOW_TITLE = 'Gjetr';

/** Windows PowerShell's fixed place, which every Windows has. */
export function powershellPath(env: NodeJS.ProcessEnv): string {
	const root = env.SystemRoot?.trim() || env.SYSTEMROOT?.trim() || 'C:\\Windows';
	return nodePath().win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/** `cmd.exe` in the same fixed place. */
function cmdPath(env: NodeJS.ProcessEnv): string {
	const root = env.SystemRoot?.trim() || env.SYSTEMROOT?.trim() || 'C:\\Windows';
	return nodePath().win32.join(root, 'System32', 'cmd.exe');
}

/**
 * What the window runs: it says the command first, so the user sees what
 * runs, then runs it. A single quote in the command is doubled for the
 * PowerShell string it is shown in.
 */
export function powershellWindowScript(command: string): string {
	return `Write-Host 'Gjetr runs: ${command.replace(/'/g, "''")}'; ${command}`;
}

/** PowerShell's `-EncodedCommand`: the script as UTF-16LE, in base64. */
export function encodePowerShell(script: string): string {
	return Buffer.from(script, 'utf16le').toString('base64');
}

/**
 * `cmd.exe`'s arguments, verbatim: `start` with a title, PowerShell quoted
 * (its folder may hold a space), staying open (`-NoExit`), no profile, and the
 * encoded command.
 */
export function powershellWindowCommandLine(command: string, env: NodeJS.ProcessEnv): string {
	const encoded = encodePowerShell(powershellWindowScript(command));
	return `/d /c start "${WINDOW_TITLE}" "${powershellPath(env)}" -NoExit -NoProfile -EncodedCommand ${encoded}`;
}

/**
 * Opens the window in `folder`, running `command`. Resolves once `start` has
 * opened it, and rejects when it could not, so the caller never says it runs
 * when it does not.
 */
export function openPowerShellWindow(
	command: string,
	folder: string,
	env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		const child = nodeChildProcess().spawn(cmdPath(env), [powershellWindowCommandLine(command, env)], {
			cwd: folder || undefined,
			env,
			stdio: 'ignore',
			windowsHide: true,
			windowsVerbatimArguments: true,
		});
		child.once('error', reject);
		child.once('exit', (code) => {
			if (code === 0) resolve();
			else reject(new Error(`the window did not open (cmd.exe exited with ${code})`));
		});
	});
}
