/**
 * The pure part of managed Codex (spec 0.12.0, §7, §8.1, §8.2, §8.4): scope
 * key, labels, names, the two command lines, the platform rule as one table,
 * and the preflight, both its answer and the script itself run by `sh`
 * against a stand-in Codex.
 */

import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
	commitLabels,
	compareVersions,
	isManagedServer,
	managedPlatform,
	MANAGED_UNAVAILABLE,
	parseCodexVersion,
	parsePreflight,
	parseScopeKey,
	PREFLIGHT_SCRIPT,
	preflightArgs,
	readCodexLabels,
	scopeKey,
	serverArgv,
	serverLabels,
	serverTerminalName,
	socketPath,
	socketPathIssue,
	tuiArgv,
	tuiLabels,
	tuiTerminalName,
	UNTESTED_VERSION,
	type ManagedBinding,
} from '../src/codex/managed';
import { appServerAnswers } from '../src/codex/probe';
import { FakeWebSocketServer, memoryDuplex } from './fixtures/codexServer';
import { preflightOutput } from './fixtures/fakeManagedHc';

const ID = '9f2c4b1a-7e3d-4c5b-8a6f-0d1e2f3a4b5c';

describe('scope key', () => {
	it('names a space by id and a cwd scope by its root, spaces in paths and all', () => {
		expect(scopeKey({ kind: 'space', id: 'sp1' })).toBe('space:sp1');
		expect(scopeKey({ kind: 'cwd', root: '/home/lasse/My Vault' })).toBe('cwd:/home/lasse/My Vault');
		expect(parseScopeKey('cwd:/home/lasse/My Vault')).toEqual({ kind: 'cwd', root: '/home/lasse/My Vault' });
		expect(parseScopeKey('space:sp1')).toEqual({ kind: 'space', id: 'sp1' });
	});

	it('is null for a scope that is missing, none or empty', () => {
		expect(scopeKey(null)).toBeNull();
		expect(scopeKey({ kind: 'space', id: '' })).toBeNull();
		expect(scopeKey({ kind: 'cwd', root: '' })).toBeNull();
		expect(parseScopeKey('space:')).toBeNull();
		expect(parseScopeKey('sp1')).toBeNull();
	});
});

describe('labels', () => {
	const start = { bindingId: ID, scope: 'space:sp1', generation: 1, socket: `/run/user/1000/gjetr/codex/${ID}.1.sock`, codex: { path: '/usr/bin/codex', version: '0.174.0' } };

	it('starts the server with binding, role, scope, generation, socket and program, and no thread or space', () => {
		const labels = serverLabels(start);
		expect(labels).toEqual({
			'gjetr.codex': ID,
			'gjetr.codex.role': 'server',
			'gjetr.codex.scope': 'space:sp1',
			'gjetr.codex.gen': '1',
			'gjetr.codex.sock': start.socket,
			'gjetr.codex.bin': '/usr/bin/codex',
			'gjetr.codex.ver': '0.174.0',
		});
		expect(labels['gjetr.codex.thread']).toBeUndefined();
		expect(labels['herdr.space']).toBeUndefined();
		expect(isManagedServer(labels)).toBe(true);
		expect(commitLabels('th-1')).toEqual({ 'gjetr.codex.thread': 'th-1' });
	});

	it('reads them back, and the TUI carries binding, role, scope, thread and generation', () => {
		expect(readCodexLabels({ ...serverLabels(start), ...commitLabels('th-1') })).toEqual({
			bindingId: ID,
			role: 'server',
			scope: 'space:sp1',
			thread: 'th-1',
			generation: 1,
			socket: start.socket,
			bin: '/usr/bin/codex',
			version: '0.174.0',
			startedAt: null,
			first: null,
			name: null,
		});
		expect(readCodexLabels(serverLabels({ ...start, startedAt: 1_765_000_000_123 }))?.startedAt).toBe(1_765_000_000_123);
		// The agent's terminal name rides on the server, for its TUI (agent-names).
		expect(serverLabels({ ...start, name: 'hvelv-13' })['gjetr.codex.name']).toBe('hvelv-13');
		expect(readCodexLabels(serverLabels({ ...start, name: 'hvelv-13' }))?.name).toBe('hvelv-13');
		expect(serverLabels({ ...start, startedAt: 5 })['gjetr.codex.started']).toBe('5');
		expect(readCodexLabels({ ...serverLabels(start), 'gjetr.codex.started': 'soon' })?.startedAt).toBeNull();
		const binding: ManagedBinding = {
			session: { agent: 'codex', endpointId: 'e', scope: 'space:sp1', bindingId: ID, sessionId: 'th-1', generation: 2 },
			socket: start.socket,
			codex: start.codex,
			server: 't1',
			tui: null,
		};
		expect(tuiLabels(binding)).toEqual({
			'gjetr.codex': ID,
			'gjetr.codex.role': 'tui',
			'gjetr.codex.scope': 'space:sp1',
			'gjetr.codex.thread': 'th-1',
			'gjetr.codex.gen': '2',
		});
		expect(isManagedServer(tuiLabels(binding))).toBe(false);
		expect(readCodexLabels({ 'herdr.seen': '0' })).toBeNull();
		expect(readCodexLabels({ 'gjetr.codex': ID, 'gjetr.codex.gen': '0', 'gjetr.codex.role': 'x' })).toMatchObject({ generation: null, role: null });
	});
});

describe('names and command lines', () => {
	it('names both terminals deterministically, within what hc takes', () => {
		expect(serverTerminalName(ID)).toBe('gjetr-codex-9f2c4b1a');
		expect(tuiTerminalName(ID)).toBe('gjetr-codex-9f2c4b1a-t');
		for (const name of [serverTerminalName(ID), tuiTerminalName(ID)]) {
			expect(name).toMatch(/^[a-z0-9_.-]{1,32}$/);
			expect(name).not.toMatch(/^t\d+$/);
		}
	});

	it('runs the server as phase S did, and the TUI on the same program, socket and thread', () => {
		expect(serverArgv('/run/user/1000/gjetr/codex', '/usr/bin/codex', ID, 1)).toEqual([
			'sh',
			'-c',
			'umask 077; mkdir -p "$1" && exec "$2" app-server --listen "unix://$1/$3"',
			'sh',
			'/run/user/1000/gjetr/codex',
			'/usr/bin/codex',
			`${ID}.1.sock`,
		]);
		const socket = socketPath('/run/user/1000/gjetr/codex/', ID, 1);
		expect(socket).toBe(`/run/user/1000/gjetr/codex/${ID}.1.sock`);
		expect(tuiArgv('/usr/bin/codex', socket, 'th-1')).toEqual(['/usr/bin/codex', 'resume', '--remote', `unix://${socket}`, 'th-1']);
	});

	it('keeps the socket path absolute and under 100 bytes', () => {
		expect(socketPathIssue(socketPath('/run/user/1000/gjetr/codex', ID, 12))).toBeNull();
		expect(socketPathIssue('run/x.sock')).toContain('not absolute');
		expect(socketPathIssue(`/${'a'.repeat(60)}/gjetr/codex/${ID}.1.sock`)).toContain('more than a Unix socket takes');
	});
});

describe('platform rule', () => {
	it('offers managed Codex for a local core on Linux or macOS, and a Linux host over SSH from either', () => {
		expect(managedPlatform({ target: 'local', device: 'desktop', clientOs: 'linux' })).toBeNull();
		expect(managedPlatform({ target: 'local', device: 'desktop', clientOs: 'darwin' })).toBeNull();
		expect(managedPlatform({ target: 'ssh', device: 'desktop', clientOs: 'linux' })).toBeNull();
		expect(managedPlatform({ target: 'ssh', device: 'desktop', clientOs: 'darwin' })).toBeNull();
		for (const query of [
			{ target: 'local', device: 'desktop', clientOs: 'win32' },
			{ target: 'ssh', device: 'desktop', clientOs: 'win32' },
			{ target: 'ssh', device: 'desktop', clientOs: 'linux', hostOs: 'Darwin' },
			{ target: 'wsl', device: 'desktop', clientOs: 'win32' },
			{ target: 'local', device: 'phone', clientOs: 'linux' },
			{ target: 'ssh', device: 'phone', clientOs: null },
			{ target: 'local', device: 'desktop', clientOs: null },
		] as const) {
			expect(managedPlatform(query), JSON.stringify(query)).toBe(MANAGED_UNAVAILABLE);
		}
	});

	it('offers it on a phone only where its transport carries App Server streams (§13.3)', () => {
		expect(managedPlatform({ target: 'ssh', device: 'phone', clientOs: null, appServerStreams: true })).toBeNull();
		expect(managedPlatform({ target: 'ssh', device: 'phone', clientOs: null, appServerStreams: true, hostOs: 'Darwin' })).toBeNull();
		expect(managedPlatform({ target: 'ssh', device: 'phone', clientOs: null, appServerStreams: true, hostOs: 'Windows_NT' })).toBe(MANAGED_UNAVAILABLE);
		expect(managedPlatform({ target: 'ssh', device: 'phone', clientOs: null, appServerStreams: false })).toBe(MANAGED_UNAVAILABLE);
		// A desktop is offered it by its platform row, never by a stream.
		expect(managedPlatform({ target: 'ssh', device: 'desktop', clientOs: 'win32', appServerStreams: true })).toBe(MANAGED_UNAVAILABLE);
	});
});

describe('preflight answer', () => {
	it('takes a good Linux host, and notes a version phase S did not run', () => {
		expect(parsePreflight(preflightOutput(), 'codex')).toEqual({
			ok: true,
			codex: '/usr/bin/codex',
			version: '0.174.0',
			dir: '/run/user/1000/gjetr/codex',
			note: null,
		});
		expect(parsePreflight(preflightOutput({ ver: 'codex-cli 0.180.1' }), 'codex')).toMatchObject({ ok: true, note: UNTESTED_VERSION });
	});

	it('says why for each step that fails', () => {
		const reason = (fields: Parameters<typeof preflightOutput>[0]): string => {
			const result = parsePreflight(preflightOutput(fields), 'codex');
			return result.ok ? 'ok' : result.reason;
		};
		expect(reason({ os: 'Darwin' })).toBe('ok');
		expect(reason({ os: 'FreeBSD' })).toContain('needs a Linux or macOS host');
		expect(reason({ bin: '' })).toBe('codex was not found on the agent host');
		expect(reason({ bin: '', shim: '/home/u/.local/share/mise/shims/codex' })).toContain("version manager's shim");
		expect(reason({ ver: '' })).toContain('did not say its version');
		expect(reason({ ver: 'codex-cli 0.171.9' })).toContain('older than 0.172.0');
		expect(reason({ listen: '0' })).toContain('Unix socket');
		expect(reason({ remote: '0' })).toContain('remote session');
		expect(reason({ dir: 'gjetr/codex' })).toContain('not an absolute path');
		expect(parsePreflight('os=Linux\n', 'codex')).toEqual({ ok: false, reason: 'the check on the agent host did not finish' });
	});

	it('compares versions by number', () => {
		expect(parseCodexVersion('codex-cli 0.174.0')).toBe('0.174.0');
		expect(compareVersions('0.172.0', '0.172.0')).toBe(0);
		expect(compareVersions('0.99.0', '0.172.0')).toBe(-1);
		expect(compareVersions('1.0.0', '0.172.0')).toBe(1);
	});
});

// A POSIX host's script: managed Codex never runs on a Windows host. The folder is under /tmp, not the
// platform's temp folder: macOS's is long enough to make the socket path too long for a Unix socket.
describe.skipIf(process.platform === 'win32')('preflight script under sh', () => {
	const dir = mkdtempSync(path.join(process.platform === 'win32' ? tmpdir() : '/tmp', 'gjetr-preflight-'));
	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	/** A stand-in Codex: its version and the two help texts the preflight greps. */
	function fakeCodex(file: string, version: string): void {
		mkdirSync(path.dirname(file), { recursive: true });
		writeFileSync(
			file,
			[
				'#!/bin/sh',
				`case "$1" in --version) echo "codex-cli ${version}" ;;`,
				'app-server) echo "  --listen <URL>  Supported values: stdio://, unix://, unix://PATH" ;;',
				'resume) echo "      --remote <ADDR>" ;;',
				'esac',
			].join('\n'),
		);
		chmodSync(file, 0o755);
	}

	function run(program: string, env: Record<string, string>): string {
		return execFileSync('sh', ['-c', PREFLIGHT_SCRIPT, ...preflightArgs(dir, program)], {
			encoding: 'utf8',
			env: { HOME: dir, PATH: '/usr/bin:/bin', ...env },
		});
	}

	it('finds Codex on the PATH and resolves the socket folder', () => {
		const bin = path.join(dir, 'bin');
		fakeCodex(path.join(bin, 'codex'), '0.174.0');
		const result = parsePreflight(run('codex', { PATH: `${bin}:/usr/bin:/bin`, XDG_RUNTIME_DIR: '/run/user/4242' }), 'codex');
		expect(result).toEqual({ ok: true, codex: path.join(bin, 'codex'), version: '0.174.0', dir: '/run/user/4242/gjetr/codex', note: null });
		// Without XDG_RUNTIME_DIR, under the home folder's cache.
		expect(parsePreflight(run('codex', { PATH: `${bin}:/usr/bin:/bin` }), 'codex')).toMatchObject({ dir: `${dir}/.cache/gjetr/codex` });
	});

	it('resolves a mise shim to the program it runs here, never running the shim', () => {
		const real = path.join(dir, 'installs', 'codex', '0.172.0', 'codex');
		fakeCodex(real, '0.172.0');
		const shims = path.join(dir, 'share', 'mise', 'shims');
		mkdirSync(shims, { recursive: true });
		// The shim would "install" when run: the test fails if anything runs it.
		writeFileSync(path.join(shims, 'codex'), `#!/bin/sh\ntouch "${dir}/shim-ran"\n`);
		chmodSync(path.join(shims, 'codex'), 0o755);
		const tools = path.join(dir, 'tools');
		mkdirSync(tools, { recursive: true });
		writeFileSync(path.join(tools, 'mise'), `#!/bin/sh\n[ "$1" = which ] && [ "$2" = codex ] && echo "${real}"\n`);
		chmodSync(path.join(tools, 'mise'), 0o755);
		const out = run('codex', { PATH: `${shims}:${tools}:/usr/bin:/bin` });
		expect(parsePreflight(out, 'codex')).toMatchObject({ ok: true, codex: real, version: '0.172.0' });
		expect(() => execFileSync('test', ['-e', path.join(dir, 'shim-ran')])).toThrow();
	});

	it('says not found for a program that is not there', () => {
		const result = parsePreflight(run('codex-missing', {}), 'codex-missing');
		expect(result).toEqual({ ok: false, reason: 'codex-missing was not found on the agent host' });
	});
});

describe('App Server probe', () => {
	it('answers once the WebSocket upgrade is taken, and closes the channel again', async () => {
		const { duplex, peer } = memoryDuplex();
		new FakeWebSocketServer(peer);
		await expect(appServerAnswers(() => duplex)).resolves.toBeUndefined();
		// The client's close frame went out after the upgrade request.
		expect(peer.written.length).toBeGreaterThan(1);
	});

	it('fails while nothing listens', async () => {
		const { duplex, peer } = memoryDuplex();
		const answered = appServerAnswers(() => duplex);
		peer.end('ENOENT');
		await expect(answered).rejects.toThrow();
	});
});
