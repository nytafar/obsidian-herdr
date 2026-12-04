/**
 * The PATH an agent on a Windows core starts with, defined once
 * ({@link WINDOWS_LAUNCH_PATH}): the launcher (`windowsAgentArgv` in
 * `./actions.ts`) sets it in PowerShell before it runs the program
 * ({@link WINDOWS_PATH_PREFIX}), and the agent probe
 * (`../agents/hcProbe.ts`) searches the same folders
 * ({@link windowsLaunchDirs}), so the menu never calls missing what a start
 * would find. Nothing here needs Node.
 *
 * The PATH is the one a new terminal gets, the machine's and the user's from
 * the registry (the core may be older than an install), plus
 * `%USERPROFILE%\.local\bin`, where Claude's installer puts `claude.exe`
 * without adding it to the PATH (measured: `& 'claude'` was not found there
 * until this). The core's own PATH stays after them.
 */

/** One part of the launch PATH. */
export type WindowsPathPart =
	| { readonly registry: 'Machine' | 'User' }
	| { readonly profile: string }
	| { readonly own: true };

/** The launch PATH, in order. */
export const WINDOWS_LAUNCH_PATH: readonly WindowsPathPart[] = [
	{ registry: 'Machine' },
	{ registry: 'User' },
	{ profile: '.local\\bin' },
	{ own: true },
];

function powerShellPart(part: WindowsPathPart): string {
	if ('registry' in part) return `[Environment]::GetEnvironmentVariable('Path','${part.registry}')`;
	if ('profile' in part) return `$env:USERPROFILE + '\\${part.profile}'`;
	return '$env:Path';
}

/** The launch PATH as a PowerShell statement: no double quote, so nothing depends on how the line is re-split. */
export const WINDOWS_PATH_PREFIX = `$env:Path = ${WINDOWS_LAUNCH_PATH.map(powerShellPart).join(" + ';' + ")};`;

/** Where Windows keeps the registry's Path values that PowerShell reads above. */
export const WINDOWS_REGISTRY_PATH_KEYS: Readonly<Record<'Machine' | 'User', string>> = {
	Machine: 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
	User: 'HKCU\\Environment',
};

/**
 * A `cmd.exe` line (what hc runs a `line` with on Windows) that prints the
 * core's environment and the registry's Path values, for
 * {@link readWindowsPathFacts}: in UTF-8, so a folder with `ø` in it stays one.
 */
export const WINDOWS_PATH_FACTS_LINE =
	'chcp 65001>nul & set & ' +
	(['Machine', 'User'] as const).map((which) => `reg query "${WINDOWS_REGISTRY_PATH_KEYS[which]}" /v Path`).join(' & ');

/** What the launch PATH is made of on one machine. */
export interface WindowsPathFacts {
	/** The core's environment, by upper-cased name. */
	readonly env: ReadonlyMap<string, string>;
	/** The registry's Path values as stored, expanded or not; null where there is none. */
	readonly registry: Readonly<Record<'Machine' | 'User', { value: string; expand: boolean } | null>>;
}

/** {@link WINDOWS_PATH_FACTS_LINE}'s output read; null when it is not that output (no `PATH` in it). */
export function readWindowsPathFacts(output: string): WindowsPathFacts | null {
	const env = new Map<string, string>();
	const registry: Record<'Machine' | 'User', { value: string; expand: boolean } | null> = { Machine: null, User: null };
	let key: 'Machine' | 'User' | null = null;
	for (const line of output.split(/\r?\n/)) {
		if (/^HKEY_LOCAL_MACHINE\\/i.test(line)) key = 'Machine';
		else if (/^HKEY_CURRENT_USER\\/i.test(line)) key = 'User';
		const value = /^\s+Path\s+REG_(EXPAND_)?SZ\s+(.*)$/i.exec(line);
		if (value && key) {
			registry[key] = { value: (value[2] ?? '').trim(), expand: value[1] !== undefined };
			continue;
		}
		if (key) continue;
		const at = line.indexOf('=');
		if (at > 0) env.set(line.slice(0, at).toUpperCase(), line.slice(at + 1));
	}
	return env.has('PATH') ? { env, registry } : null;
}

/** `%NAME%` replaced from `env`, as Windows expands a stored value; an unknown name stays as it is. */
function expand(value: string, env: ReadonlyMap<string, string>): string {
	return value.replace(/%([^%;]+)%/g, (whole, name: string) => env.get(name.toUpperCase()) ?? whole);
}

/** The folders of a PATH value, trimmed, with no empty ones. */
function folders(value: string): string[] {
	return value
		.split(';')
		.map((dir) => dir.trim())
		.filter((dir) => dir.length > 0);
}

/** A folder as Windows compares it: case and a trailing separator do not matter. */
function folderKey(dir: string): string {
	return dir.replace(/[\\/]+$/, '').toLowerCase();
}

/**
 * The folders of the launch PATH on the machine `facts` describe, in order,
 * each once; `ownToo` false leaves out the ones the core's own PATH has
 * already, which is what a search of that PATH has looked through.
 */
export function windowsLaunchDirs(facts: WindowsPathFacts, ownToo = true): string[] {
	const own = folders(facts.env.get('PATH') ?? '');
	const skip = new Set(ownToo ? [] : own.map(folderKey));
	const dirs: string[] = [];
	for (const part of WINDOWS_LAUNCH_PATH) {
		if ('registry' in part) {
			const stored = facts.registry[part.registry];
			if (stored) dirs.push(...folders(stored.expand ? expand(stored.value, facts.env) : stored.value));
		} else if ('profile' in part) {
			const profile = facts.env.get('USERPROFILE');
			if (profile) dirs.push(`${profile.replace(/[\\/]+$/, '')}\\${part.profile}`);
		} else {
			dirs.push(...own);
		}
	}
	const seen = new Set<string>();
	return dirs.filter((dir) => {
		const key = folderKey(dir);
		if (seen.has(key) || skip.has(key)) return false;
		seen.add(key);
		return true;
	});
}
