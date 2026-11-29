/**
 * What differs between the operating systems this plugin runs on, in one
 * place (issue #121): the PATH variable and its delimiter, where programs
 * are installed, which file names a program has, how a fresh install's PATH
 * is read without restarting Obsidian, and how a Windows command shim is run
 * without a shell.
 *
 * Pure: the OS, the environment, the home folder, the filesystem and the
 * process runner are all passed in, so every branch is tested on every OS.
 * Callers pass `process.platform` and friends; nothing here reads a global.
 *
 * The facts behind the lists are in the vault finding `platform-paths`
 * (sources and dates there), and the measured Windows ones in
 * `docs/architecture.md`, "Windows".
 */

import type { PlatformPath } from 'node:path';

/**
 * `node:path`, required on first use rather than imported: `runtimes.ts`
 * loads this module, and Obsidian mobile (the `gjetr-mobile` line) cannot run
 * a `require` of a Node built-in when a module loads.
 */
function nodePath(): typeof import('node:path') {
	// eslint-disable-next-line @typescript-eslint/no-require-imports -- loaded on first use, as described above
	return require('node:path') as typeof import('node:path');
}

/** The OS the plugin runs on, as Node names it. */
export type HostOs = NodeJS.Platform;

export function isWindows(os: HostOs): boolean {
	return os === 'win32';
}

/** The `node:path` flavour of an OS. */
export function pathApi(os: HostOs): PlatformPath {
	return isWindows(os) ? nodePath().win32 : nodePath().posix;
}

/** What separates PATH entries: `;` on Windows, `:` elsewhere. */
export function pathDelimiter(os: HostOs): string {
	return isWindows(os) ? ';' : ':';
}

/**
 * The name of the PATH variable in an environment. Windows spells it `Path`
 * and treats names case-insensitively, but a copied `process.env` is a plain
 * object, so the key that is there is the one to read and write.
 */
export function pathKey(env: NodeJS.ProcessEnv, os: HostOs): string {
	if (!isWindows(os)) return 'PATH';
	return Object.keys(env).find((name) => name.toUpperCase() === 'PATH') ?? 'Path';
}

/** The PATH of an environment, whatever its key's case on Windows. */
export function readPath(env: NodeJS.ProcessEnv, os: HostOs): string {
	return env[pathKey(env, os)] ?? '';
}

/**
 * A copy of `env` with exactly one PATH variable set to `value`. On Windows
 * every other spelling is dropped: Node hands a child only the first of
 * several case-insensitive matches, in sorted order, so a stray `PATH`
 * beside `Path` would win.
 */
export function withPath(env: NodeJS.ProcessEnv, os: HostOs, value: string): NodeJS.ProcessEnv {
	const key = pathKey(env, os);
	const copy: NodeJS.ProcessEnv = { ...env };
	if (isWindows(os)) {
		for (const name of Object.keys(copy)) if (name.toUpperCase() === 'PATH') delete copy[name];
	}
	copy[key] = value;
	return copy;
}

/** PATH entries, trimmed, empty ones dropped. */
export function splitPathList(value: string, os: HostOs): string[] {
	return value
		.split(pathDelimiter(os))
		.map((part) => part.trim())
		.filter((part) => part.length > 0);
}

/**
 * Prepends `extra` (a PATH-style list in the OS's delimiter) to the
 * environment's PATH, deduplicated with order kept. Windows compares
 * entries case-insensitively.
 */
export function prependPath(env: NodeJS.ProcessEnv, os: HostOs, extra: string): NodeJS.ProcessEnv {
	const add = splitPathList(extra, os);
	if (add.length === 0) return { ...env };
	const seen = new Set<string>();
	const parts: string[] = [];
	for (const part of [...add, ...splitPathList(readPath(env, os), os)]) {
		const key = isWindows(os) ? part.toLowerCase() : part;
		if (seen.has(key)) continue;
		seen.add(key);
		parts.push(part);
	}
	return withPath(env, os, parts.join(pathDelimiter(os)));
}

/** Expands `%NAME%` from the environment, case-insensitively; unknown names stay. */
export function expandWindowsVariables(value: string, env: NodeJS.ProcessEnv): string {
	return value.replace(/%([^%;]+)%/g, (whole, name: string) => {
		const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === name.toUpperCase());
		const found = key ? env[key] : undefined;
		return found ?? whole;
	});
}

/** A Windows environment variable, case-insensitively; empty when unset. */
function winVar(env: NodeJS.ProcessEnv, name: string): string {
	const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === name.toUpperCase());
	return (key ? env[key] : undefined)?.trim() ?? '';
}

/**
 * The folders on macOS and Linux searched before anything else, in this
 * order, since 0.1: Homebrew on Apple silicon, Homebrew on Intel and most
 * install scripts, then `~/.local/bin` (herdr, hc, Claude's native
 * installer, Codex, Cursor and others). `~` is the home folder.
 */
export const UNIX_FIRST_DIRECTORIES = ['/opt/homebrew/bin', '/usr/local/bin', '~/.local/bin'] as const;

/**
 * More places install methods put programs on macOS and Linux, searched after
 * the first three and the settings' extra PATH: Claude's old local install,
 * Volta, Bun, Nix profiles, fnm's default alias, an npm prefix in the home
 * folder, the opencode and amp scripts, cargo. Version-manager shim folders
 * (mise, asdf) are left out on purpose: running a shim can install the tool,
 * and the login shell's PATH brings them in when they are active.
 */
const UNIX_MORE_DIRECTORIES = [
	'~/.claude/local',
	'~/.volta/bin',
	'~/.bun/bin',
	'~/.nix-profile/bin',
	'/etc/profiles/per-user/$USER/bin',
	'/run/current-system/sw/bin',
	'~/.local/share/fnm/aliases/default/bin',
	'~/.npm-global/bin',
	'~/.opencode/bin',
	'~/.amp/bin',
	'~/.cargo/bin',
] as const;

const DARWIN_DIRECTORIES = ['~/Library/pnpm/bin', '~/Library/pnpm'] as const;

const LINUX_DIRECTORIES = ['/home/linuxbrew/.linuxbrew/bin', '~/.local/share/pnpm/bin', '/snap/bin'] as const;

function expandUnix(dir: string, env: NodeJS.ProcessEnv, home: string): string | null {
	let path = dir;
	if (path === '~') path = home;
	else if (path.startsWith('~/')) path = `${home}/${path.slice(2)}`;
	if (path.includes('$USER')) {
		const user = env.USER?.trim() || env.LOGNAME?.trim();
		if (!user) return null;
		path = path.replace('$USER', user);
	}
	return path;
}

/**
 * Where install methods put programs on Windows, in search order: Claude's
 * native installer (`.local\bin`, which it does not add to PATH), herdr-core,
 * herdr's stable alias and its `current` junction, Codex, WinGet's links,
 * npm's global prefix, pnpm, Volta, Scoop, Chocolatey, and Node's own folder
 * (where nvm-windows links npm's globals). Folders whose variable is unset
 * are skipped.
 */
function windowsDirectories(env: NodeJS.ProcessEnv, home: string): string[] {
	const profile = winVar(env, 'USERPROFILE') || home;
	const local = winVar(env, 'LOCALAPPDATA') || (profile ? nodePath().win32.join(profile, 'AppData', 'Local') : '');
	const roaming = winVar(env, 'APPDATA') || (profile ? nodePath().win32.join(profile, 'AppData', 'Roaming') : '');
	const programFiles = winVar(env, 'ProgramFiles') || 'C:\\Program Files';
	const scoop = winVar(env, 'SCOOP') || (profile ? nodePath().win32.join(profile, 'scoop') : '');
	const choco = winVar(env, 'ChocolateyInstall') || 'C:\\ProgramData\\chocolatey';
	const dirs: string[] = [];
	const add = (base: string, ...rest: string[]): void => {
		if (base) dirs.push(nodePath().win32.join(base, ...rest));
	};
	add(profile, '.local', 'bin');
	add(local, 'Programs', 'herdr-core');
	add(local, 'Programs', 'Herdr', 'bin');
	add(profile, '.herdr', 'packages', 'standalone', 'current');
	add(local, 'Programs', 'OpenAI', 'Codex', 'bin');
	add(local, 'Microsoft', 'WinGet', 'Links');
	add(programFiles, 'WinGet', 'Links');
	add(roaming, 'npm');
	add(local, 'pnpm', 'bin');
	add(local, 'pnpm');
	add(local, 'Volta', 'bin');
	add(scoop, 'shims');
	add(choco, 'bin');
	add(programFiles, 'nodejs');
	return dirs;
}

/** One folder {@link binaryDirectories} returns. */
export interface BinaryDirectory {
	path: string;
	source: 'directory' | 'extra-path';
	/** Searched only after the login shell's PATH (macOS and Linux). */
	fallback?: true;
}

/**
 * The fixed folders searched for a program on an OS, absolute. On macOS and
 * Linux the first three (`UNIX_FIRST_DIRECTORIES`) come first, then
 * `extra` (the settings' extra PATH), then the rest, which are marked
 * `fallback`: callers search those only after the login shell's PATH, so a
 * user whose herdr or claude was found through the login shell before keeps
 * that one (review of the platforms branch). On Windows `extra` comes first,
 * then the install folders, none of them a fallback: Obsidian's PATH there is
 * the user's own, and Claude's installer leaves its folder off it.
 */
export function binaryDirectories(
	os: HostOs,
	env: NodeJS.ProcessEnv,
	home: string,
	extra: readonly string[] = [],
): BinaryDirectory[] {
	const out: BinaryDirectory[] = [];
	const seen = new Set<string>();
	const push = (path: string | null, source: 'directory' | 'extra-path', fallback = false): void => {
		if (!path) return;
		const key = isWindows(os) ? path.toLowerCase() : path;
		if (seen.has(key)) return;
		seen.add(key);
		out.push(fallback ? { path, source, fallback: true } : { path, source });
	};
	if (isWindows(os)) {
		for (const dir of extra) push(expandHomeFor(os, dir, home), 'extra-path');
		for (const dir of windowsDirectories(env, home)) push(dir, 'directory');
		return out;
	}
	for (const dir of UNIX_FIRST_DIRECTORIES) push(expandUnix(dir, env, home), 'directory');
	for (const dir of extra) push(expandUnix(dir, env, home), 'extra-path');
	for (const dir of UNIX_MORE_DIRECTORIES) push(expandUnix(dir, env, home), 'directory', true);
	for (const dir of os === 'darwin' ? DARWIN_DIRECTORIES : LINUX_DIRECTORIES)
		push(expandUnix(dir, env, home), 'directory', true);
	return out;
}

/** Expands a leading `~` (`~/` or `~\` on Windows) to the home folder. */
export function expandHomeFor(os: HostOs, path: string, home: string): string {
	if (path === '~') return home;
	if (path.startsWith('~/') || (isWindows(os) && path.startsWith('~\\'))) {
		return isWindows(os) ? nodePath().win32.join(home, path.slice(2)) : `${home}/${path.slice(2)}`;
	}
	return path;
}

/**
 * The extensions a program may have on Windows, in the order they are tried:
 * a native `.exe` first, `.cmd` and `.bat` shims last. `.ps1` and
 * extensionless files (npm writes both beside its `.cmd`) are never run.
 */
export const WINDOWS_EXECUTABLE_EXTENSIONS = ['.exe', '.com', '.cmd', '.bat'] as const;

/**
 * The file names a program may have on an OS. On Windows a name that already
 * ends in one of the extensions is taken as it is.
 */
export function executableNames(name: string, os: HostOs): string[] {
	if (!isWindows(os)) return [name];
	const lower = name.toLowerCase();
	if (WINDOWS_EXECUTABLE_EXTENSIONS.some((ext) => lower.endsWith(ext))) return [name];
	return WINDOWS_EXECUTABLE_EXTENSIONS.map((ext) => `${name}${ext}`);
}

/**
 * Whether a program reference is a path rather than a bare name: it holds a
 * slash, starts with `~`, and on Windows also a backslash or a drive letter.
 */
export function isPathLike(program: string, os: HostOs): boolean {
	if (program.startsWith('~') || program.includes('/')) return true;
	return isWindows(os) && (program.includes('\\') || /^[A-Za-z]:/.test(program));
}

/** Runs a program and resolves with what it printed; never throws. */
export type PlatformRunner = (
	file: string,
	args: string[],
	options: { timeoutMs: number; env?: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; code: number | null; failed?: boolean }>;

/** `reg.exe query … /v Path`'s value, or null when the output holds none. */
export function parseRegistryPath(stdout: string): string | null {
	for (const line of stdout.split(/\r?\n/)) {
		const match = /^\s+Path\s+REG_(?:EXPAND_)?SZ\s+(.*)$/i.exec(line);
		if (match) {
			const value = (match[1] ?? '').trim();
			return value.length > 0 ? value : null;
		}
	}
	return null;
}

const REGISTRY_MACHINE = 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment';
const REGISTRY_USER = 'HKCU\\Environment';

/**
 * The PATH a new Windows process would get now: the machine's, then the
 * user's, read from the registry through PowerShell (UTF-8), else `reg.exe`,
 * and expanded. This is the
 * Windows stand-in for asking a login shell: Obsidian keeps the PATH it was
 * started with, so a program installed afterwards (herdr, hc and Codex add
 * themselves to the user's Path) is only seen this way. Null when neither
 * key could be read.
 */
export async function windowsRegistryPath(
	env: NodeJS.ProcessEnv,
	run: PlatformRunner,
	timeoutMs = 5000,
): Promise<string | null> {
	const root = winVar(env, 'SystemRoot') || 'C:\\Windows';
	const reg = nodePath().win32.join(root, 'System32', 'reg.exe');
	const read = async (key: string): Promise<string | null> => {
		try {
			const result = await run(reg, ['query', key, '/v', 'Path'], { timeoutMs });
			if (result.failed || result.code !== 0) return null;
			const value = parseRegistryPath(result.stdout);
			return value ? expandWindowsVariables(value, env) : null;
		} catch {
			return null;
		}
	};
	const fromPowerShell = await powerShellPaths(env, run, timeoutMs);
	const [machine, user] = fromPowerShell ?? (await Promise.all([read(REGISTRY_MACHINE), read(REGISTRY_USER)]));
	const parts = [machine, user].filter((part): part is string => Boolean(part));
	return parts.length > 0 ? parts.join(';') : null;
}

/** The one timer {@link registryPathForPanes} sets: `window`'s in the plugin. */
export interface PaneTimers {
	setTimeout(handler: () => void, ms: number): number;
	clearTimeout(id: number | undefined): void;
}

/**
 * The registry's Path for new panes ({@link windowsPanePath}): one answer
 * serves every pane for `ttlMs`, a read in flight is shared, and no caller
 * waits longer than `budgetMs`, however long the read takes. Without this
 * every new pane paid a PowerShell cold start, and a hung PowerShell held it
 * for its timeout and then `reg.exe`'s. A late answer still serves the panes
 * after it; a failed or empty one is not kept. `timers` is `window` in the
 * plugin.
 */
export function registryPathForPanes(
	read: () => Promise<string | null>,
	now: () => number,
	ttlMs: number,
	budgetMs: number,
	timers: PaneTimers,
): () => Promise<string | null> {
	let kept: { at: number; value: string } | null = null;
	let inFlight: Promise<string | null> | null = null;
	return async () => {
		if (kept && now() - kept.at < ttlMs) return kept.value;
		if (!inFlight) {
			inFlight = read()
				.catch(() => null)
				.then((value) => {
					if (value) kept = { at: now(), value };
					return value;
				})
				.finally(() => {
					inFlight = null;
				});
		}
		let timer: number | undefined;
		const late = new Promise<null>((resolve) => {
			timer = timers.setTimeout(() => resolve(null), budgetMs);
		});
		try {
			return await Promise.race([inFlight, late]);
		} finally {
			timers.clearTimeout(timer);
		}
	};
}

/** What separates the two values in {@link POWERSHELL_PATH_SCRIPT}'s output. */
const POWERSHELL_PATH_END = '<gjetr-end>';

/**
 * The machine's and the user's `Path` from the registry, written as UTF-8.
 * `reg.exe` writes the OEM code page when piped (850 on a Norwegian Windows,
 * where `ø` is byte 0x9b, measured on pakkesel 2026-11-29), which Node cannot
 * decode, so a folder like `C:\Users\Jørgen\bin` would never match.
 */
export const POWERSHELL_PATH_SCRIPT =
	"[Console]::OutputEncoding=[Text.Encoding]::UTF8; foreach ($t in 'Machine','User') " +
	`{ [Environment]::GetEnvironmentVariable('Path', $t); '${POWERSHELL_PATH_END}' }`;

/** {@link POWERSHELL_PATH_SCRIPT}'s two values, or null when it did not answer in full. */
export function parsePowerShellPaths(stdout: string): [string | null, string | null] | null {
	const parts = stdout.split(POWERSHELL_PATH_END);
	if (parts.length !== 3) return null;
	const value = (part: string | undefined): string | null => part?.trim() || null;
	return [value(parts[0]), value(parts[1])];
}

async function powerShellPaths(
	env: NodeJS.ProcessEnv,
	run: PlatformRunner,
	timeoutMs: number,
): Promise<[string | null, string | null] | null> {
	const root = winVar(env, 'SystemRoot') || 'C:\\Windows';
	const powershell = nodePath().win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
	try {
		const result = await run(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', POWERSHELL_PATH_SCRIPT], {
			timeoutMs,
		});
		if (result.failed || result.code !== 0) return null;
		const values = parsePowerShellPaths(result.stdout);
		if (!values) return null;
		return [
			values[0] ? expandWindowsVariables(values[0], env) : null,
			values[1] ? expandWindowsVariables(values[1], env) : null,
		];
	} catch {
		return null;
	}
}

/** What spawning a resolved program takes: the file to run and the arguments before the caller's. */
export interface SpawnCommand {
	file: string;
	args: string[];
}

/** The filesystem a shim is read through. */
export interface ShimFs {
	readFile(path: string): string | null;
	exists(path: string): boolean;
}

/**
 * The target an npm cmd-shim runs: `"%dp0%\node_modules\…\bin\x.exe" %*`, or
 * `"%_prog%" "%dp0%\node_modules\…\x.js" %*` for a Node script, where
 * `_prog` is `node.exe` beside the shim or `node`. A shim whose `_prog` is
 * another interpreter (cmd-shim writes `bash` or `python` for those shebangs)
 * is not one this can run, so null, as for a file that is no shim. pnpm's
 * shims spell the folder `%~dp0` and call `node` directly; read the same way
 * (from pnpm's cmd-shim fork, not measured on a machine).
 */
export function parseNpmCmdShim(text: string): { target: string; node: boolean } | null {
	const prog = /"%_prog%"\s+"%dp0%\\([^"]+)"/i.exec(text);
	if (prog?.[1]) {
		const programs = [...text.matchAll(/SET\s+"_prog=([^"]*)"/gi)].map((match) => (match[1] ?? '').trim());
		const isNode = (value: string): boolean => /^(?:%dp0%\\)?node(?:\.exe)?$/i.test(value);
		if (programs.length === 0 || !programs.every(isNode)) return null;
		return { target: prog[1], node: true };
	}
	const pnpmNode = /(?:^|[\s@])"?(?:%~dp0\\)?node(?:\.exe)?"?\s+"%~dp0\\([^"]+)"/im.exec(text);
	if (pnpmNode?.[1]) return { target: pnpmNode[1], node: true };
	const direct = /"%~?dp0%?\\([^"]+\.(?:exe|com))"/i.exec(text);
	if (direct?.[1] && !/\\node\.exe$/i.test(`\\${direct[1]}`)) return { target: direct[1], node: false };
	return null;
}

/** Whether a `.cmd` is Volta's shim (`volta run %~n0 %*`). */
export function isVoltaShim(text: string): boolean {
	return /\bvolta(?:\.exe)?"?\s+run\s+%~n0/i.test(text);
}

/**
 * How to start a program without a shell. Anything but a Windows `.cmd` or
 * `.bat` runs as it is. Node refuses those without a shell (EINVAL since the
 * April 2024 security release, measured on Node 26), and a shell would parse
 * the arguments, so a shim is read instead:
 *
 * - npm's cmd-shim: its `.exe` target is run directly, or `node <script>`
 *   with the `node.exe` beside the shim, else `node` found by the caller's
 *   `findNode`;
 * - Volta's: `volta run <tool>`;
 * - anything else: an error that names the `.exe` to set instead.
 */
export function spawnCommand(
	file: string,
	os: HostOs,
	fs: ShimFs,
	findNode: () => string | null = () => null,
): SpawnCommand {
	if (!isWindows(os) || !/\.(?:cmd|bat)$/i.test(file)) return { file, args: [] };
	const text = fs.readFile(file);
	const dir = nodePath().win32.dirname(file);
	if (text !== null) {
		const shim = parseNpmCmdShim(text);
		if (shim) {
			const target = nodePath().win32.join(dir, shim.target);
			if (!shim.node) return { file: target, args: [] };
			const beside = nodePath().win32.join(dir, 'node.exe');
			const node = fs.exists(beside) ? beside : findNode();
			if (!node) throw new Error(`${file} runs a Node script, and node.exe was not found`);
			return { file: node, args: [target] };
		}
		if (isVoltaShim(text)) {
			const tool = nodePath().win32.basename(file).replace(/\.(?:cmd|bat)$/i, '');
			const volta = findVolta(fs);
			if (volta) return { file: volta, args: ['run', tool] };
		}
	}
	throw new Error(
		`${file} is a command script, which cannot be run without a shell; set the path to the program's .exe instead`,
	);
}

function findVolta(fs: ShimFs, env: NodeJS.ProcessEnv = {}): string | null {
	const programFiles = winVar(env, 'ProgramFiles') || 'C:\\Program Files';
	const candidate = nodePath().win32.join(programFiles, 'Volta', 'volta.exe');
	return fs.exists(candidate) ? candidate : null;
}

/** `%SystemRoot%\System32\wsl.exe`, where WSL's launcher always is. */
export function wslExecutable(env: NodeJS.ProcessEnv): string {
	return nodePath().win32.join(winVar(env, 'SystemRoot') || 'C:\\Windows', 'System32', 'wsl.exe');
}

const WSL_SHARE = /^[\\/]{2}(?:wsl\$|wsl\.localhost)[\\/]([^\\/]+)([\\/].*)?$/i;

/**
 * The distribution a `\\wsl.localhost\<distro>\…` (or `\\wsl$\<distro>\…`)
 * path lies in, or null for any other path.
 */
export function wslShareDistro(windowsPath: string): string | null {
	return WSL_SHARE.exec(windowsPath)?.[1] ?? null;
}

/**
 * A Windows path as WSL mounts it by default: `C:\Users\me\Vault` →
 * `/mnt/c/Users/me/Vault`. A path inside a distribution,
 * `\\wsl.localhost\Ubuntu\home\me`, maps to its distro path only when
 * `distro` names that distribution: with none named `wsl.exe` uses the default
 * one, which this cannot tell, and the same folder in another distro would
 * silently be other files (review F5). Null for anything else (a network
 * share). A changed `[automount] root` is the user's to set.
 */
export function wslPathOf(windowsPath: string, distro = ''): string | null {
	const unc = WSL_SHARE.exec(windowsPath);
	if (unc) {
		const wanted = distro.trim();
		if (!wanted || unc[1]?.toLowerCase() !== wanted.toLowerCase()) return null;
		return (unc[2] ?? '/').replace(/\\/g, '/') || '/';
	}
	const drive = /^([A-Za-z]):(?:[\\/](.*))?$/.exec(windowsPath);
	if (!drive?.[1]) return null;
	const rest = (drive[2] ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
	return `/mnt/${drive[1].toLowerCase()}${rest ? `/${rest}` : ''}`;
}

/**
 * What `net.connect` takes for herdr's socket path. On Windows herdr's
 * "socket" is a marker file and the API listens on the named pipe
 * `\\.\pipe\` followed by that exact path (measured on herdr 0.9.5,
 * 2026-11-29); a path that already names a pipe is passed through. Elsewhere
 * the path is the Unix socket itself.
 */
export function ipcPath(socketPath: string, os: HostOs): string {
	if (!isWindows(os)) return socketPath;
	if (/^[\\/]{2}[.?][\\/]pipe[\\/]/i.test(socketPath)) return socketPath;
	return `\\\\.\\pipe\\${socketPath}`;
}

/** The first file named `name` (with the OS's extensions) on an environment's PATH. */
export function findOnPath(
	name: string,
	env: NodeJS.ProcessEnv,
	os: HostOs,
	exists: (path: string) => boolean,
): string | null {
	for (const dir of splitPathList(readPath(env, os), os)) {
		for (const file of executableNames(name, os)) {
			const path = pathApi(os).join(dir, file);
			if (exists(path)) return path;
		}
	}
	return null;
}

/**
 * The `Path` a pane on a local Windows herdr is created with, so the agent
 * herdr types into it is found: the settings' extra PATH, then
 * `%USERPROFILE%\.local\bin` (Claude's installer puts `claude.exe` there and
 * leaves it off the PATH; measured on pakkesel, where herdr's `& claude` was
 * not found), then the registry's current machine and user Path when it could
 * be read (`registry`, from {@link windowsRegistryPath}: npm, Node, herdr and
 * hc add their folders there, which a running Obsidian does not see; review
 * F4), then Obsidian's own Path. The same order as an hc agent's PowerShell
 * launch (`WINDOWS_PATH_PREFIX`), the `.local\bin` aside. Null where there
 * is nothing to add to Obsidian's own.
 */
export function windowsPanePath(
	env: NodeJS.ProcessEnv,
	extra: readonly string[] = [],
	registry: string | null = null,
): string | null {
	const profile = winVar(env, 'USERPROFILE');
	const head = [
		...extra,
		...(profile ? [nodePath().win32.join(profile, '.local', 'bin')] : []),
		...(registry?.trim() ? [registry.trim()] : []),
	];
	if (head.length === 0) return null;
	const rest = readPath(env, 'win32');
	return [...head, ...(rest ? [rest] : [])].join(';');
}
