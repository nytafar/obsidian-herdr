/**
 * A PowerShell window of its own, for "Run in a PowerShell window" in Get
 * started on Windows (ADR-0008): Windows has no `script(1)` for a terminal
 * tab, but it has its own console. A detached `powershell.exe` started from
 * Obsidian opens a new console window, which the user watches, can stop,
 * and closes; the plugin keeps no handle on it. No shell on this side: the
 * command travels as one argument to `-Command`.
 */

import { spawn } from 'node:child_process';
import { win32 } from 'node:path';

/** Windows PowerShell's fixed place, which every Windows has. */
export function powershellPath(env: NodeJS.ProcessEnv): string {
	const root = env.SystemRoot?.trim() || env.SYSTEMROOT?.trim() || 'C:\\Windows';
	return win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/** The argv of the window: stays open (`-NoExit`), no profile, the command. */
export function powershellWindowArgs(command: string): string[] {
	return ['-NoExit', '-NoProfile', '-Command', command];
}

/** Opens the window in `folder`, running `command`. Throws when it cannot start. */
export function openPowerShellWindow(command: string, folder: string, env: NodeJS.ProcessEnv = process.env): void {
	const child = spawn(powershellPath(env), powershellWindowArgs(command), {
		cwd: folder || undefined,
		env,
		detached: true,
		stdio: 'ignore',
		windowsHide: false,
	});
	child.on('error', () => undefined);
	child.unref();
}
