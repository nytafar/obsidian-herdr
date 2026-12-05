import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	binaryDirectories,
	executableNames,
	expandWindowsVariables,
	findOnPath,
	ipcPath,
	isPathLike,
	parseNpmCmdShim,
	parseRegistryPath,
	pathKey,
	prependPath,
	spawnCommand,
	splitPathList,
	windowsRegistryPath,
	windowsPanePath,
	parsePowerShellPaths,
	withPath,
	wslPathOf,
	type PlatformRunner,
	registryPathForPanes,
	type PaneTimers,
} from '../src/platform';
import { discoverHerdr, resolveHerdrBinary, resolveSocketPath, type DiscoveryDeps } from '../src/herdr/binary';
import { probeLocal } from '../src/agents/probe';

/** pakkesel's environment (Windows 11 26H2), measured 2026-11-29. */
const WIN_ENV: NodeJS.ProcessEnv = {
	APPDATA: 'C:\\Users\\marti\\AppData\\Roaming',
	LOCALAPPDATA: 'C:\\Users\\marti\\AppData\\Local',
	USERPROFILE: 'C:\\Users\\marti',
	SystemRoot: 'C:\\WINDOWS',
	ProgramFiles: 'C:\\Program Files',
	Path: 'C:\\WINDOWS\\system32;C:\\WINDOWS;C:\\Program Files\\nodejs\\',
};
const WIN_HOME = 'C:\\Users\\marti';

/** `reg.exe query` output from pakkesel, after herdr, hc and npm installs. */
const REG_USER = `
HKEY_CURRENT_USER\\Environment
    Path    REG_EXPAND_SZ    C:\\Users\\marti\\.herdr\\packages\\standalone\\releases\\0.9.5-x86_64-pc-windows-msvc;%USERPROFILE%\\AppData\\Local\\Microsoft\\WindowsApps;C:\\Users\\marti\\AppData\\Local\\Programs\\herdr-core;C:\\Users\\marti\\AppData\\Roaming\\npm

`;
const REG_MACHINE = `
HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment
    Path    REG_EXPAND_SZ    %SystemRoot%\\system32;%SystemRoot%;%SYSTEMROOT%\\System32\\OpenSSH\\;C:\\Program Files\\nodejs\\

`;

/** npm 12's `codex.cmd`, as written on pakkesel. */
const CODEX_CMD = `@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0

IF EXIST "%dp0%\\node.exe" (
  SET "_prog=%dp0%\\node.exe"
) ELSE (
  SET "_prog=node"
  SET PATHEXT=%PATHEXT:;.JS;=;%
)

endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*
`;

/** npm's shim for a package whose bin is an exe (claude, opencode, amp). */
const CLAUDE_CMD = `@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0
"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*
`;

const regRunner: PlatformRunner = async (_file, args) => {
	const key = args[1] ?? '';
	if (key.startsWith('HKCU')) return { stdout: REG_USER, code: 0 };
	if (key.startsWith('HKLM')) return { stdout: REG_MACHINE, code: 0 };
	return { stdout: '', code: 1 };
};

function winDeps(executables: string[], run: DiscoveryDeps['run'] = regRunner as DiscoveryDeps['run']): DiscoveryDeps {
	const set = new Set(executables.map((path) => path.toLowerCase()));
	return {
		os: 'win32',
		env: WIN_ENV,
		home: WIN_HOME,
		isExecutable: (path) => set.has(path.toLowerCase()),
		run,
	};
}

describe('PATH handling', () => {
	it('finds the Path key whatever its case on Windows, and PATH elsewhere', () => {
		expect(pathKey({ Path: 'x' }, 'win32')).toBe('Path');
		expect(pathKey({ PATH: 'x' }, 'win32')).toBe('PATH');
		expect(pathKey({}, 'win32')).toBe('Path');
		expect(pathKey({ Path: 'x' }, 'linux')).toBe('PATH');
	});

	it('leaves exactly one PATH key on Windows', () => {
		expect(withPath({ Path: 'a', PATH: 'b', Other: '1' }, 'win32', 'c')).toEqual({ Path: 'c', Other: '1' });
		expect(withPath({ PATH: 'a' }, 'darwin', 'b')).toEqual({ PATH: 'b' });
	});

	it('splits on the OS delimiter and prepends without duplicates', () => {
		expect(splitPathList('C:\\a; C:\\b ;', 'win32')).toEqual(['C:\\a', 'C:\\b']);
		expect(splitPathList('/a::/b', 'linux')).toEqual(['/a', '/b']);
		expect(prependPath({ PATH: '/b:/c' }, 'linux', '/a:/c')).toEqual({ PATH: '/a:/c:/b' });
	});

	it('expands %VARIABLES% case-insensitively and leaves unknown ones', () => {
		expect(expandWindowsVariables('%SYSTEMROOT%\\x;%Nope%', WIN_ENV)).toBe('C:\\WINDOWS\\x;%Nope%');
	});
});

describe('the Windows registry PATH', () => {
	it('reads the value line of reg.exe query', () => {
		expect(parseRegistryPath(REG_USER)).toMatch(/^C:\\Users\\marti\\\.herdr/);
		expect(parseRegistryPath('ERROR: The system was unable to find the specified registry key or value.')).toBeNull();
	});

	it('reads both values through PowerShell as UTF-8, expanded', async () => {
		const calls: string[] = [];
		const run: PlatformRunner = async (file) => {
			calls.push(file);
			return {
				stdout: 'C:\\WINDOWS\\system32;C:\\WINDOWS\r\n<gjetr-end>\r\nC:\\Users\\Jørgen\\bin;%USERPROFILE%\\x\r\n<gjetr-end>\r\n',
				code: 0,
			};
		};
		const path = await windowsRegistryPath(WIN_ENV, run);
		expect(calls).toEqual(['C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe']);
		expect(path).toBe(`C:\\WINDOWS\\system32;C:\\WINDOWS;C:\\Users\\Jørgen\\bin;${WIN_ENV.USERPROFILE}\\x`);
	});

	it('falls back to reg.exe when PowerShell does not answer in full', async () => {
		expect(parsePowerShellPaths('C:\\WINDOWS\r\n<gjetr-end>\r\n')).toBeNull();
		expect(parsePowerShellPaths('\r\n<gjetr-end>\r\nC:\\u\r\n<gjetr-end>\r\n')).toEqual([null, 'C:\\u']);
	});

	it('joins machine then user, expanded, from reg.exe in System32', async () => {
		const calls: string[] = [];
		const run: PlatformRunner = async (file, args, options) => {
			calls.push(file);
			if (file.endsWith('powershell.exe')) return { stdout: '', code: 1 };
			return regRunner(file, args, options);
		};
		const path = await windowsRegistryPath(WIN_ENV, run);
		expect(calls.filter((file) => !file.endsWith('powershell.exe')).every((file) => file === 'C:\\WINDOWS\\System32\\reg.exe')).toBe(true);
		const parts = (path ?? '').split(';');
		expect(parts[0]).toBe('C:\\WINDOWS\\system32');
		expect(parts).toContain('C:\\Users\\marti\\AppData\\Local\\Programs\\herdr-core');
		expect(parts).toContain('C:\\Users\\marti\\AppData\\Local\\Microsoft\\WindowsApps');
	});

	it('is null when neither key answers', async () => {
		expect(await windowsRegistryPath(WIN_ENV, async () => ({ stdout: '', code: 1 }))).toBeNull();
	});
});

describe('where programs are looked for', () => {
	it('keeps the first three macOS and Linux folders first, then the extras, then the rest', () => {
		const dirs = binaryDirectories('darwin', { USER: 'me' }, '/Users/me', ['/opt/mine']).map((d) => d.path);
		expect(dirs.slice(0, 4)).toEqual(['/opt/homebrew/bin', '/usr/local/bin', '/Users/me/.local/bin', '/opt/mine']);
		expect(dirs).toContain('/etc/profiles/per-user/me/bin');
		expect(dirs).toContain('/Users/me/Library/pnpm/bin');
		expect(dirs.some((dir) => dir.includes('mise') || dir.includes('asdf'))).toBe(false);
	});

	it('skips a folder whose variable is unset', () => {
		const dirs = binaryDirectories('linux', {}, '/home/me').map((d) => d.path);
		expect(dirs.some((dir) => dir.includes('$USER'))).toBe(false);
		expect(dirs).toContain('/home/linuxbrew/.linuxbrew/bin');
	});

	it('lists the Windows install folders, Claude’s .local\\bin first', () => {
		const dirs = binaryDirectories('win32', WIN_ENV, WIN_HOME).map((d) => d.path);
		expect(dirs[0]).toBe('C:\\Users\\marti\\.local\\bin');
		expect(dirs).toContain('C:\\Users\\marti\\AppData\\Local\\Programs\\herdr-core');
		expect(dirs).toContain('C:\\Users\\marti\\AppData\\Local\\Programs\\Herdr\\bin');
		expect(dirs).toContain('C:\\Users\\marti\\.herdr\\packages\\standalone\\current');
		expect(dirs).toContain('C:\\Users\\marti\\AppData\\Local\\Microsoft\\WinGet\\Links');
		expect(dirs).toContain('C:\\Users\\marti\\AppData\\Roaming\\npm');
	});

	it('tries .exe, .com, .cmd and .bat on Windows, never .ps1', () => {
		expect(executableNames('claude', 'win32')).toEqual(['claude.exe', 'claude.com', 'claude.cmd', 'claude.bat']);
		expect(executableNames('hc.exe', 'win32')).toEqual(['hc.exe']);
		expect(executableNames('claude', 'darwin')).toEqual(['claude']);
	});

	it('tells a path from a name by the OS’s rules', () => {
		expect(isPathLike('C:\\tools\\x.exe', 'win32')).toBe(true);
		expect(isPathLike('tools\\x', 'win32')).toBe(true);
		expect(isPathLike('tools\\x', 'linux')).toBe(false);
		expect(isPathLike('codex', 'win32')).toBe(false);
	});

	it('finds a program on an environment’s PATH', () => {
		const exists = (path: string): boolean => path === 'C:\\Program Files\\nodejs\\node.exe';
		expect(findOnPath('node', WIN_ENV, 'win32', exists)).toBe('C:\\Program Files\\nodejs\\node.exe');
	});
});

describe('discovery on Windows', () => {
	it('finds Claude’s native install in .local\\bin, which its installer leaves off PATH', async () => {
		const found = await resolveHerdrBinary(
			{ binaryName: 'claude' },
			winDeps(['C:\\Users\\marti\\.local\\bin\\claude.exe']),
		);
		expect(found).toEqual({ path: 'C:\\Users\\marti\\.local\\bin\\claude.exe', source: 'directory' });
	});

	it('finds hc.exe in herdr-core’s install folder', async () => {
		const found = await resolveHerdrBinary(
			{ binaryName: 'hc' },
			winDeps(['C:\\Users\\marti\\AppData\\Local\\Programs\\herdr-core\\hc.exe']),
		);
		expect(found?.path).toBe('C:\\Users\\marti\\AppData\\Local\\Programs\\herdr-core\\hc.exe');
	});

	it('finds herdr through the registry PATH, without a login shell', async () => {
		const herdr = 'C:\\Users\\marti\\.herdr\\packages\\standalone\\releases\\0.9.5-x86_64-pc-windows-msvc\\herdr.exe';
		const calls: string[] = [];
		const deps = winDeps([herdr], async (file, args, options) => {
			calls.push(file);
			const result = await regRunner(file, args, options);
			return { ...result, stderr: '' };
		});
		expect(await resolveHerdrBinary({}, deps)).toEqual({ path: herdr, source: 'login-shell' });
		// PowerShell first (its answer here is not one), then reg.exe; no login shell.
		expect(calls.every((file) => file.endsWith('reg.exe') || file.endsWith('powershell.exe'))).toBe(true);
	});

	it('finds gjetr-relay.exe where install.ps1 puts it, ~\\.local\\bin, off the PATH', async () => {
		const relay = 'C:\\Users\\marti\\.local\\bin\\gjetr-relay.exe';
		expect(await resolveHerdrBinary({ binaryName: 'gjetr-relay' }, winDeps([relay]))).toMatchObject({ path: relay });
	});

	it('finds an npm .cmd shim as installed, after an .exe elsewhere', async () => {
		const probe = await probeLocal(
			['codex', 'claude'],
			{ skipLoginShell: true },
			winDeps(['C:\\Users\\marti\\AppData\\Roaming\\npm\\codex.cmd', 'C:\\Users\\marti\\.local\\bin\\claude.exe']),
		);
		expect([...(probe.found ?? [])].sort()).toEqual(['claude', 'codex']);
	});

	it('finds a custom Windows program path as it is, either separator, spaces and all (review F2)', async () => {
		const probe = await probeLocal(
			['C:\\Tools\\agent.exe', 'C:/Program Files/My Agent/agent.exe', 'C:\\Nowhere\\agent.exe'],
			{ skipLoginShell: true },
			{
				...winDeps(['C:\\Tools\\agent.exe', 'C:\\Program Files\\My Agent\\agent.exe']),
				// Windows' file system takes either separator.
				isExecutable: (path) =>
					['c:\\tools\\agent.exe', 'c:\\program files\\my agent\\agent.exe'].includes(path.replace(/\//g, '\\').toLowerCase()),
			},
		);
		expect([...(probe.found ?? [])].sort()).toEqual(['C:/Program Files/My Agent/agent.exe', 'C:\\Tools\\agent.exe']);
	});

	it('says what was searched, in Windows terms', async () => {
		const found = await discoverHerdr({ skipLoginShell: true }, winDeps([]));
		expect(found.error).toMatch(/PATH in the registry|registry's PATH/);
		expect(found.error).not.toMatch(/homebrew/i);
	});
});

describe('herdr’s socket on Windows', () => {
	it('defaults to %APPDATA%\\herdr\\herdr.sock, and the stored POSIX default means the default', () => {
		const deps = { env: WIN_ENV, home: WIN_HOME, os: 'win32' as const };
		expect(resolveSocketPath({}, deps)).toBe('C:\\Users\\marti\\AppData\\Roaming\\herdr\\herdr.sock');
		expect(resolveSocketPath({ override: '~/.config/herdr/herdr.sock' }, deps)).toBe(
			'C:\\Users\\marti\\AppData\\Roaming\\herdr\\herdr.sock',
		);
		expect(resolveSocketPath({}, { ...deps, env: { ...WIN_ENV, HERDR_SESSION: 'work' } })).toBe(
			'C:\\Users\\marti\\AppData\\Roaming\\herdr\\sessions\\work\\herdr.sock',
		);
		expect(resolveSocketPath({}, { ...deps, env: { ...WIN_ENV, XDG_CONFIG_HOME: 'D:\\cfg' } })).toBe(
			'D:\\cfg\\herdr\\herdr.sock',
		);
	});

	it('connects to the pipe named after the marker file (measured on herdr 0.9.5)', () => {
		expect(ipcPath('C:\\Users\\marti\\AppData\\Roaming\\herdr\\herdr.sock', 'win32')).toBe(
			'\\\\.\\pipe\\C:\\Users\\marti\\AppData\\Roaming\\herdr\\herdr.sock',
		);
		expect(ipcPath('\\\\.\\pipe\\custom', 'win32')).toBe('\\\\.\\pipe\\custom');
		expect(ipcPath('/home/u/.config/herdr/herdr.sock', 'linux')).toBe('/home/u/.config/herdr/herdr.sock');
	});
});

describe('running a .cmd without a shell', () => {
	const files = (map: Record<string, string>, exists: string[] = []) => ({
		readFile: (path: string) => map[path] ?? null,
		exists: (path: string) => exists.includes(path),
	});

	it('reads npm’s shim for a Node script and runs node with it', () => {
		expect(parseNpmCmdShim(CODEX_CMD)).toEqual({ target: 'node_modules\\@openai\\codex\\bin\\codex.js', node: true });
		const shim = 'C:\\Users\\marti\\AppData\\Roaming\\npm\\codex.cmd';
		expect(spawnCommand(shim, 'win32', files({ [shim]: CODEX_CMD }), () => 'C:\\Program Files\\nodejs\\node.exe')).toEqual({
			file: 'C:\\Program Files\\nodejs\\node.exe',
			args: ['C:\\Users\\marti\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js'],
		});
	});

	it('refuses a shim whose program is not node (a bash or python shebang)', () => {
		const bash = CODEX_CMD.replace('SET "_prog=%dp0%\\node.exe"', 'SET "_prog=%dp0%\\bash.exe"').replace(
			'SET "_prog=node"',
			'SET "_prog=bash"',
		);
		expect(bash).not.toEqual(CODEX_CMD);
		expect(parseNpmCmdShim(bash)).toBeNull();
		const shim = 'C:\\npm\\tool.cmd';
		expect(() => spawnCommand(shim, 'win32', files({ [shim]: bash }), () => 'C:\\node.exe')).toThrow(/\.exe instead/);
	});

	it('reads pnpm’s shim, which spells the folder %~dp0', () => {
		const pnpm = [
			'@SETLOCAL',
			'@IF EXIST "%~dp0\\node.exe" (',
			'  "%~dp0\\node.exe"  "%~dp0\\..\\pnpm\\global\\5\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
			') ELSE (',
			'  @SET PATHEXT=%PATHEXT:;.JS;=;%',
			'  node  "%~dp0\\..\\pnpm\\global\\5\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
			')',
		].join('\r\n');
		expect(parseNpmCmdShim(pnpm)).toEqual({
			target: '..\\pnpm\\global\\5\\node_modules\\@openai\\codex\\bin\\codex.js',
			node: true,
		});
		const exe = '@SETLOCAL\r\n"%~dp0\\..\\pnpm\\global\\5\\node_modules\\opencode-ai\\bin\\opencode.exe"   %*\r\n';
		expect(parseNpmCmdShim(exe)).toEqual({
			target: '..\\pnpm\\global\\5\\node_modules\\opencode-ai\\bin\\opencode.exe',
			node: false,
		});
	});

	it('prefers a node.exe beside the shim', () => {
		const shim = 'C:\\nvm\\codex.cmd';
		expect(spawnCommand(shim, 'win32', files({ [shim]: CODEX_CMD }, ['C:\\nvm\\node.exe'])).file).toBe('C:\\nvm\\node.exe');
	});

	it('runs the exe an npm shim points at directly', () => {
		const shim = 'C:\\Users\\marti\\AppData\\Roaming\\npm\\claude.cmd';
		expect(spawnCommand(shim, 'win32', files({ [shim]: CLAUDE_CMD }))).toEqual({
			file: 'C:\\Users\\marti\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe',
			args: [],
		});
	});

	it('refuses a script it cannot read, naming what to set instead', () => {
		expect(() => spawnCommand('C:\\x\\tool.bat', 'win32', files({ 'C:\\x\\tool.bat': 'echo hi' }))).toThrow(/\.exe/);
		expect(() => spawnCommand('C:\\x\\codex.cmd', 'win32', files({ 'C:\\x\\codex.cmd': CODEX_CMD }))).toThrow(/node/);
	});

	it('leaves everything else alone', () => {
		expect(spawnCommand('C:\\x\\claude.exe', 'win32', files({}))).toEqual({ file: 'C:\\x\\claude.exe', args: [] });
		expect(spawnCommand('/usr/bin/x.cmd', 'linux', files({}))).toEqual({ file: '/usr/bin/x.cmd', args: [] });
	});
});

describe('WSL paths', () => {
	it('maps a drive path to its default mount, and a WSL share to the distro path', () => {
		expect(wslPathOf('C:\\Users\\me\\Vault')).toBe('/mnt/c/Users/me/Vault');
		expect(wslPathOf('d:/notes/')).toBe('/mnt/d/notes');
		expect(wslPathOf('C:\\')).toBe('/mnt/c');
		expect(wslPathOf('\\\\wsl.localhost\\Ubuntu\\home\\me\\vault', 'Ubuntu')).toBe('/home/me/vault');
		expect(wslPathOf('\\\\wsl$\\Ubuntu', 'ubuntu')).toBe('/');
		expect(wslPathOf('/home/me')).toBeNull();
		expect(wslPathOf('\\\\server\\share\\x')).toBeNull();
	});

	it('maps a vault inside a distro only when that distro is named (review F5)', () => {
		// Ubuntu's vault, Debian the default, no distribution set: wsl.exe would
		// connect to Debian, so nothing is mapped.
		expect(wslPathOf('\\\\wsl.localhost\\Ubuntu\\home\\alice\\Vault')).toBeNull();
		expect(wslPathOf('\\\\wsl$\\Ubuntu\\home\\alice\\Vault', '  ')).toBeNull();
		expect(wslPathOf('\\\\wsl.localhost\\Ubuntu\\home\\alice\\Vault', 'Debian')).toBeNull();
		expect(wslPathOf('\\\\wsl.localhost\\Ubuntu\\home\\alice\\Vault', 'Ubuntu')).toBe('/home/alice/Vault');
		// A drive path is the same in every distro.
		expect(wslPathOf('C:\\Users\\alice\\Vault')).toBe('/mnt/c/Users/alice/Vault');
	});
});

describe('the Path of a pane on a local Windows herdr', () => {
	it('puts the extras and Claude’s folder before Obsidian’s Path', () => {
		const env = { USERPROFILE: 'C:\\Users\\marti', Path: 'C:\\WINDOWS\\system32;C:\\WINDOWS' };
		expect(windowsPanePath(env, ['D:\\tools'])).toBe(
			'D:\\tools;C:\\Users\\marti\\.local\\bin;C:\\WINDOWS\\system32;C:\\WINDOWS',
		);
		expect(windowsPanePath({ Path: 'C:\\WINDOWS' })).toBeNull();
		// The registry's current Path after the extras, before Obsidian's own (review F4).
		expect(windowsPanePath(env, [], 'C:\\Program Files\\nodejs\\;C:\\Users\\marti\\AppData\\Roaming\\npm')).toBe(
			'C:\\Users\\marti\\.local\\bin;C:\\Program Files\\nodejs\\;C:\\Users\\marti\\AppData\\Roaming\\npm;C:\\WINDOWS\\system32;C:\\WINDOWS',
		);
		expect(windowsPanePath(env, [], '  ')).toBe('C:\\Users\\marti\\.local\\bin;C:\\WINDOWS\\system32;C:\\WINDOWS');
	});
});

describe('registryPathForPanes (review of F4)', () => {
	/** Node's timers, looked up when called so fake timers take effect. */
	const timers: PaneTimers = {
		setTimeout: (handler, ms) => setTimeout(handler, ms) as unknown as number,
		clearTimeout: (id) => clearTimeout(id as unknown as NodeJS.Timeout),
	};
	afterEach(() => {
		vi.useRealTimers();
	});

	/** A read the test answers by hand, counting how often it was started. */
	function controlled() {
		const started: Array<(value: string | null) => void> = [];
		return {
			started,
			read: () => new Promise<string | null>((resolve) => started.push(resolve)),
		};
	}

	it('serves one answer to every pane within its time, and reads again after', async () => {
		let clock = 0;
		let reads = 0;
		const get = registryPathForPanes(async () => `P${++reads}`, () => clock, 30_000, 3000, timers);
		expect(await get()).toBe('P1');
		clock = 29_999;
		expect(await get()).toBe('P1');
		clock = 30_000;
		expect(await get()).toBe('P2');
		expect(reads).toBe(2);
	});

	it('shares a read in flight', async () => {
		const c = controlled();
		const get = registryPathForPanes(c.read, () => 0, 30_000, 3000, timers);
		const a = get();
		const b = get();
		expect(c.started).toHaveLength(1);
		c.started[0]?.('P');
		expect(await Promise.all([a, b])).toEqual(['P', 'P']);
	});

	it('never waits past its budget, and keeps a late answer for the next pane', async () => {
		vi.useFakeTimers();
		const c = controlled();
		const get = registryPathForPanes(c.read, () => 0, 30_000, 3000, timers);
		const first = get();
		await vi.advanceTimersByTimeAsync(3000);
		expect(await first).toBeNull();
		c.started[0]?.('LATE');
		await vi.advanceTimersByTimeAsync(0);
		expect(await get()).toBe('LATE');
		expect(c.started).toHaveLength(1);
	});

	it('keeps no failed or empty answer', async () => {
		const answers: Array<() => Promise<string | null>> = [
			async () => Promise.reject(new Error('powershell hung')),
			async () => null,
			async () => 'P',
		];
		const get = registryPathForPanes(() => (answers.shift() as () => Promise<string | null>)(), () => 0, 30_000, 3000, timers);
		expect(await get()).toBeNull();
		expect(await get()).toBeNull();
		expect(await get()).toBe('P');
	});
});

describe('prependPath, the spawn environment', () => {
	it('leaves the environment alone when there is no extra path', () => {
		expect(prependPath({ PATH: '/usr/bin' }, 'linux', '')).toEqual({ PATH: '/usr/bin' });
		expect(prependPath({ PATH: '/usr/bin' }, 'linux', '   ')).toEqual({ PATH: '/usr/bin' });
	});

	it('prepends the extra directories, in order, without duplicates', () => {
		expect(prependPath({ PATH: '/usr/bin:/bin' }, 'linux', '~/.local/bin: /opt/homebrew/bin :/usr/bin')).toEqual(
			{ PATH: '~/.local/bin:/opt/homebrew/bin:/usr/bin:/bin' },
		);
	});

	it('copies the environment rather than mutating it, and copes with no PATH', () => {
		const env = { HOME: '/Users/lasse' };
		const result = prependPath(env, 'linux', '/opt/homebrew/bin');
		expect(result).toEqual({ HOME: '/Users/lasse', PATH: '/opt/homebrew/bin' });
		expect(env).toEqual({ HOME: '/Users/lasse' });
	});

	it('uses Windows\' delimiter and keeps the one Path key it finds', () => {
		expect(prependPath({ Path: 'C:\\Windows;C:\\Tools' }, 'win32', 'C:\\Mine; c:\\tools')).toEqual({
			Path: 'C:\\Mine;c:\\tools;C:\\Windows',
		});
		expect(prependPath({ Path: 'C:\\A', PATH: 'C:\\B' }, 'win32', 'C:\\X')).toEqual({ Path: 'C:\\X;C:\\A' });
	});
});
