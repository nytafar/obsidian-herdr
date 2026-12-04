/**
 * Finding the vault on an SSH runtime's host (issue #124): the id and its
 * marker, the search command for each OS, its answer, and what the plugin
 * makes of it, with the search cached per runtime. Nothing here runs ssh:
 * the POSIX script is run by this machine's `sh` against a home folder made
 * for the test, and the runner the cache uses is a fake.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	foundPathOf,
	isVaultId,
	isWindowsHostBinary,
	newVaultId,
	parseVaultSearch,
	pinnablePathOf,
	POSIX_VAULT_SEARCH_SCRIPT,
	posixVaultSearchCommand,
	powershellEncoded,
	readVaultMarker,
	settleVaultId,
	vaultMarkerText,
	vaultSearchArgs,
	vaultStateLine,
	vaultStateOf,
	windowsVaultSearchCommand,
	windowsVaultSearchScript,
	type RemoteVaultState,
	type VaultSearchInput,
} from '../src/remoteVault';
import { RemoteVaults, VaultIdentity } from '../src/runtime/remoteVaults';
import { endpointOf } from '../src/connection';
import type { RunCommand } from '../src/herdr/ssh';
import { newRuntime, type RuntimeConfig } from '../src/runtimes';

const ID = 'gv-0123456789abcdef';
const OTHER = 'gv-zzzzzzzzzzzzzzzz';

describe('the vault id and its marker', () => {
	it('makes ids that every shell quotes the same way', () => {
		const id = newVaultId();
		expect(isVaultId(id)).toBe(true);
		expect(id).toMatch(/^gv-[a-z0-9]{16}$/);
		expect(newVaultId(() => 0)).toBe('gv-0000000000000000');
		expect(isVaultId('gv-short')).toBe(false);
		expect(isVaultId(undefined)).toBe(false);
	});

	it('reads back the id it writes, past the comment lines', () => {
		expect(readVaultMarker(vaultMarkerText(ID))).toBe(ID);
		expect(readVaultMarker(`# hand-edited\r\n  ${ID}  \r\n`)).toBe(ID);
		expect(readVaultMarker('nothing here')).toBeNull();
	});

	it('lets the file win, and says what each side has to be told', () => {
		expect(settleVaultId(ID, ID)).toEqual({ id: ID, writeFile: false, writeSettings: false });
		// Two machines made an id each: the one that travels with the notes wins.
		expect(settleVaultId(ID, OTHER)).toEqual({ id: ID, writeFile: false, writeSettings: true });
		expect(settleVaultId(null, OTHER)).toEqual({ id: OTHER, writeFile: true, writeSettings: false });
		expect(settleVaultId(null, null, () => 0)).toEqual({ id: 'gv-0000000000000000', writeFile: true, writeSettings: true });
	});

	it('settles once, writes only what lacks the id, and tries a failed write again', async () => {
		const writes: string[] = [];
		let stored: string | null = null;
		let fail = true;
		const identity = new VaultIdentity({
			readMarker: () => Promise.resolve(null),
			writeMarker: (text) => {
				if (fail) return Promise.reject(new Error('read-only'));
				writes.push(text);
				return Promise.resolve();
			},
			settingsId: () => stored,
			saveSettingsId: (id) => {
				stored = id;
				return Promise.resolve();
			},
			random: () => 0.5,
		});
		await expect(identity.id()).rejects.toThrow('read-only');
		fail = false;
		const id = await identity.id();
		expect(id).toBe(stored);
		expect(writes).toEqual([vaultMarkerText(id)]);
		await identity.id();
		expect(writes).toHaveLength(1);
	});

	it('adopts the marker a sync brought, into the settings', async () => {
		let stored: string | null = OTHER;
		const identity = new VaultIdentity({
			readMarker: () => Promise.resolve(vaultMarkerText(ID)),
			writeMarker: () => Promise.reject(new Error('not expected')),
			settingsId: () => stored,
			saveSettingsId: (id) => {
				stored = id;
				return Promise.resolve();
			},
		});
		expect(await identity.id()).toBe(ID);
		expect(stored).toBe(ID);
	});
});

describe('the search command', () => {
	const input: VaultSearchInput = { id: ID, path: '', name: 'hvelv', configDir: '.obsidian' };

	it('keeps the POSIX script readable by fish and nu: no single quote, no backslash', () => {
		expect(POSIX_VAULT_SEARCH_SCRIPT).not.toMatch(/['\\]/);
	});

	it('passes the id, path, name, pattern and config folder as arguments', () => {
		const command = posixVaultSearchCommand({ ...input, path: ' ~/Vaults/hvelv ' });
		expect(command.startsWith(`sh -c '`)).toBe(true);
		expect(command.endsWith(` sh ${ID} '~/Vaults/hvelv' hvelv hvelv .obsidian`)).toBe(true);
		// A name holding a pattern character is not handed to `find -name`.
		expect(posixVaultSearchCommand({ ...input, name: 'notes*' }).endsWith(` 'notes*' '' .obsidian`)).toBe(true);
	});

	it('runs ssh without a prompt, and PowerShell on a Windows host', () => {
		const posix = vaultSearchArgs(' lasse@xl ', input, false);
		expect(posix.slice(0, 6)).toEqual(['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', 'lasse@xl']);
		expect(posix[6]).toBe(posixVaultSearchCommand(input));
		const windows = vaultSearchArgs('marti@pakkesel', input, true);
		expect(windows[6]).toBe(windowsVaultSearchCommand(input));
		expect(windows[6]).toMatch(/^powershell -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand [A-Za-z0-9+/=]+$/);
	});

	it('encodes the Windows script as UTF-16LE base64, its literals quoted for PowerShell', () => {
		expect(powershellEncoded('ab')).toBe(Buffer.from('ab', 'utf16le').toString('base64'));
		expect(powershellEncoded('æ')).toBe(Buffer.from('æ', 'utf16le').toString('base64'));
		const script = windowsVaultSearchScript({ ...input, path: `C:\\Users\\o'neil\\Vault`, name: 'it’s' });
		expect(script).toContain(`$w='C:\\Users\\o''neil\\Vault'`);
		expect(script).toContain(`$n='it’’s'`);
		const command = windowsVaultSearchCommand(input);
		const decoded = Buffer.from(command.split(' ').at(-1) ?? '', 'base64').toString('utf16le');
		expect(decoded).toBe(windowsVaultSearchScript(input));
	});

	it('tells a Windows host by its hc program', () => {
		expect(isWindowsHostBinary('hc.exe')).toBe(true);
		expect(isWindowsHostBinary('C:\\Users\\marti\\hc.exe')).toBe(true);
		expect(isWindowsHostBinary('C:/tools/hc')).toBe(true);
		expect(isWindowsHostBinary('')).toBe(false);
		expect(isWindowsHostBinary('~/.local/bin/hc')).toBe(false);
	});
});

describe.skipIf(process.platform === 'win32')('the POSIX search, run by sh against a made-up home', () => {
	let home = '';
	const vault = (path: string, marker: string | null, settingsId: string | null = null): void => {
		mkdirSync(join(home, path, '.obsidian', 'plugins', 'gjetr'), { recursive: true });
		if (marker) writeFileSync(join(home, path, '.gjetr'), vaultMarkerText(marker));
		if (settingsId) writeFileSync(join(home, path, '.obsidian', 'plugins', 'gjetr', 'data.json'), JSON.stringify({ vaultId: settingsId }));
	};
	const search = (path: string, id = ID, name = 'hvelv'): string =>
		execFileSync('sh', ['-c', POSIX_VAULT_SEARCH_SCRIPT, 'sh', id, path, name, name, '.obsidian'], {
			env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home },
			encoding: 'utf8',
		});

	beforeAll(() => {
		home = mkdtempSync(join(tmpdir(), 'oh-test-vault-'));
		vault('Documents/Old/hvelv', OTHER);
		vault('Vaults/hvelv', ID);
		vault('Vaults/notes', null, 'gv-1111111111111111');
		mkdirSync(join(home, 'code', 'hvelv'), { recursive: true });
		// Hidden folders and node_modules are not walked.
		vault('.cache/hvelv', 'gv-2222222222222222');
		vault('proj/node_modules/x', 'gv-3333333333333333');
	});
	afterAll(() => {
		if (home) rmSync(home, { recursive: true, force: true });
	});

	it('finds the vault by its marker and stops there', () => {
		const answer = parseVaultSearch(search(''));
		expect(answer?.marked).toBe(join(home, 'Vaults/hvelv'));
	});

	it('finds a vault whose id is only in the plugin settings', () => {
		expect(parseVaultSearch(search('', 'gv-1111111111111111', 'notes'))?.marked).toBe(join(home, 'Vaults/notes'));
	});

	it('lists vaults and folders named like it when no marker holds the id, and skips what it prunes', () => {
		const answer = parseVaultSearch(search('', 'gv-4444444444444444'));
		expect(answer?.marked).toBeNull();
		expect(answer?.vaults.sort()).toEqual([join(home, 'Documents/Old/hvelv'), join(home, 'Vaults/hvelv')]);
		expect(answer?.named).toEqual([join(home, 'code/hvelv')]);
		expect(parseVaultSearch(search('', 'gv-2222222222222222'))?.marked).toBeNull();
		expect(parseVaultSearch(search('', 'gv-3333333333333333'))?.marked).toBeNull();
	});

	it('checks a typed path, ~ for the home, without searching when it is right', () => {
		expect(search('~/Vaults/hvelv')).toBe('check id\nend\n');
		expect(search(join(home, 'code/hvelv'))).toBe('check none\nend\n');
	});

	it('says a typed path is wrong, and where the vault is (the 2026-11-06 case)', () => {
		const missing = parseVaultSearch(search('/home/lasse/vaults/hvelv'));
		expect(missing).toMatchObject({ check: 'missing', marked: join(home, 'Vaults/hvelv') });
		const other = parseVaultSearch(search('~/Documents/Old/hvelv'));
		expect(other).toMatchObject({ check: 'other', marked: join(home, 'Vaults/hvelv') });
	});
});

describe('reading the answer', () => {
	it('takes the lines it knows, without duplicates, CRLF or not', () => {
		const answer = parseVaultSearch(
			'vault C:\\Users\\m\\Documents\\V\r\nvault C:\\Users\\m\\Documents\\V\r\nname C:\\Users\\m\\V\r\nnoise\r\nend\r\n',
		);
		expect(answer).toEqual({ check: null, marked: null, vaults: ['C:\\Users\\m\\Documents\\V'], named: ['C:\\Users\\m\\V'] });
	});

	it('counts a cut-off answer only when it already names the vault', () => {
		expect(parseVaultSearch('vault /a/hvelv\n')).toBeNull();
		expect(parseVaultSearch('')).toBeNull();
		expect(parseVaultSearch('id /Users/lasse/Vaults/hvelv\n')?.marked).toBe('/Users/lasse/Vaults/hvelv');
	});

	it('keeps a path with spaces whole', () => {
		const answer = parseVaultSearch('id /Users/l/Library/Mobile Documents/iCloud~md~obsidian/Documents/My vault\nend\n');
		expect(answer?.marked).toBe('/Users/l/Library/Mobile Documents/iCloud~md~obsidian/Documents/My vault');
	});
});

describe('what an answer means', () => {
	const answer = (text: string) => parseVaultSearch(text);

	it('uses the marked folder, then the one vault named like it, then the one folder', () => {
		expect(vaultStateOf('', answer('id /m\nvault /a\nend\n'), 'h')).toEqual({ kind: 'found', path: '/m', by: 'marker' });
		expect(vaultStateOf('', answer('vault /a\nname /b\nend\n'), 'h')).toEqual({ kind: 'found', path: '/a', by: 'name' });
		expect(vaultStateOf('', answer('name /b\nend\n'), 'h')).toEqual({ kind: 'found', path: '/b', by: 'name' });
	});

	it('picks nothing among several, and says not found or no answer', () => {
		expect(vaultStateOf('', answer('vault /a\nvault /b\nname /c\nend\n'), 'h')).toEqual({ kind: 'ambiguous', paths: ['/a', '/b'] });
		expect(vaultStateOf('', answer('end\n'), 'h')).toEqual({ kind: 'not-found' });
		expect(vaultStateOf('', null, ' xl ')).toEqual({ kind: 'failed', error: 'ssh xl did not answer' });
	});

	it('flags a wrong typed path, with where the vault is, and lets a right one stand', () => {
		const wrong = vaultStateOf('/home/lasse/vaults/hvelv', answer('check missing\nid /Users/lasse/Vaults/hvelv\nend\n'), 'lasse@mac');
		expect(wrong).toEqual({
			kind: 'wrong',
			path: '/home/lasse/vaults/hvelv',
			reason: 'missing',
			suggestion: '/Users/lasse/Vaults/hvelv',
		});
		expect(vaultStateLine(wrong, 'lasse@mac')).toEqual({
			text: 'Remote vault path /home/lasse/vaults/hvelv does not exist on lasse@mac. This vault is at /Users/lasse/Vaults/hvelv.',
			warning: true,
		});
		expect(foundPathOf(wrong)).toBeNull();
		expect(pinnablePathOf(wrong)).toBe('/Users/lasse/Vaults/hvelv');
		const other = vaultStateOf('/v', answer('check other\nend\n'), 'h');
		expect(other).toEqual({ kind: 'wrong', path: '/v', reason: 'other', suggestion: null });
		expect(vaultStateLine(other, 'h').text).toBe('Remote vault path /v on h is another vault: its .gjetr marker holds another id.');
		expect(vaultStateOf('/v', answer('check id\nend\n'), 'h')).toEqual({ kind: 'checked', path: '/v', marker: true });
		expect(vaultStateOf('/v', answer('check none\nend\n'), 'h')).toEqual({ kind: 'checked', path: '/v', marker: false });
	});

	it('words every state in a sentence, warning only where something needs doing', () => {
		const states: RemoteVaultState[] = [
			{ kind: 'searching' },
			{ kind: 'found', path: '/a', by: 'marker' },
			{ kind: 'found', path: '/a', by: 'name' },
			{ kind: 'checked', path: '/a', marker: true },
			{ kind: 'checked', path: '/a', marker: false },
		];
		for (const state of states) expect(vaultStateLine(state, 'h').warning, state.kind).toBe(false);
		const warnings: RemoteVaultState[] = [
			{ kind: 'ambiguous', paths: ['/a', '/b'] },
			{ kind: 'not-found' },
			{ kind: 'failed', error: 'ssh h did not answer' },
		];
		for (const state of warnings) expect(vaultStateLine(state, 'h').warning, state.kind).toBe(true);
		expect(vaultStateLine({ kind: 'found', path: '/a', by: 'marker' }, 'h').text).toBe('Remote vault: found at /a.');
	});
});

describe('RemoteVaults: once per runtime', () => {
	const sshRuntime = (fields: Partial<RuntimeConfig> = {}): RuntimeConfig => ({
		...newRuntime('herdr-core', 'ssh', [], () => 0.25),
		id: 'rt-mac',
		host: 'lasse@mac',
		...fields,
	});

	function rig(answers: string[]) {
		const calls: string[][] = [];
		const changes: [string, RemoteVaultState][] = [];
		const pending: ((value: string) => void)[] = [];
		const run: RunCommand = (_file, args) => {
			calls.push(args);
			const next = answers.shift();
			if (next !== undefined) return Promise.resolve(next);
			return new Promise<string>((resolve) => pending.push(resolve));
		};
		const vaults = new RemoteVaults({
			run,
			vaultId: () => Promise.resolve(ID),
			vaultName: () => 'hvelv',
			configDir: () => '.obsidian',
			changed: (id, state) => changes.push([id, state]),
		});
		return { vaults, calls, changes, pending };
	}

	it('fills an empty path with the one found, and asks the host once', async () => {
		const { vaults, calls } = rig(['id /Users/lasse/Vaults/hvelv\nend\n']);
		const runtime = sshRuntime();
		const first = await vaults.prepare(endpointOf(runtime));
		expect(first.runtime.remoteVaultPath).toBe('/Users/lasse/Vaults/hvelv');
		const again = await vaults.prepare(endpointOf(runtime));
		expect(again.runtime.remoteVaultPath).toBe('/Users/lasse/Vaults/hvelv');
		expect(calls).toHaveLength(1);
		expect(vaults.apply(runtime).remoteVaultPath).toBe('/Users/lasse/Vaults/hvelv');
		expect(vaults.state(runtime)).toEqual({ kind: 'found', path: '/Users/lasse/Vaults/hvelv', by: 'marker' });
	});

	it('shares one search between two connections asking at once', async () => {
		const { vaults, calls, pending } = rig([]);
		const runtime = sshRuntime();
		const a = vaults.prepare(endpointOf(runtime));
		const b = vaults.prepare(endpointOf(runtime));
		await Promise.resolve();
		await Promise.resolve();
		expect(calls).toHaveLength(1);
		pending[0]?.('id /v\nend\n');
		expect((await a).runtime.remoteVaultPath).toBe('/v');
		expect((await b).runtime.remoteVaultPath).toBe('/v');
	});

	it('does not hold up a typed path: checks it in the background and reports a wrong one', async () => {
		const { vaults, calls, changes, pending } = rig([]);
		const runtime = sshRuntime({ remoteVaultPath: '/home/lasse/vaults/hvelv' });
		const endpoint = endpointOf(runtime);
		// The search has not answered, and connecting goes on regardless.
		expect(await vaults.prepare(endpoint)).toBe(endpoint);
		await new Promise((resolve) => setImmediate(resolve));
		expect(calls).toHaveLength(1);
		expect(calls[0]?.at(-1)).toContain(`/home/lasse/vaults/hvelv`);
		pending[0]?.('check missing\nid /Users/lasse/Vaults/hvelv\nend\n');
		await new Promise((resolve) => setImmediate(resolve));
		expect(changes.at(-1)).toEqual([
			'rt-mac',
			{ kind: 'wrong', path: '/home/lasse/vaults/hvelv', reason: 'missing', suggestion: '/Users/lasse/Vaults/hvelv' },
		]);
		// An explicit path wins: the suggestion is offered, never used.
		expect(vaults.apply(runtime).remoteVaultPath).toBe('/home/lasse/vaults/hvelv');
		// Checked once per path.
		await vaults.prepare(endpoint);
		expect(calls).toHaveLength(1);
	});

	it('asks again after no answer or nothing found, and when the host or path changes', async () => {
		const { vaults, calls } = rig(['', 'end\n', 'id /a\nend\n', 'id /b\nend\n']);
		const runtime = sshRuntime();
		expect((await vaults.prepare(endpointOf(runtime))).runtime.remoteVaultPath).toBe('');
		expect(vaults.state(runtime)).toEqual({ kind: 'failed', error: 'ssh lasse@mac did not answer' });
		expect((await vaults.prepare(endpointOf(runtime))).runtime.remoteVaultPath).toBe('');
		expect(vaults.state(runtime)).toEqual({ kind: 'not-found' });
		expect((await vaults.prepare(endpointOf(runtime))).runtime.remoteVaultPath).toBe('/a');
		const moved = sshRuntime({ host: 'lasse@xl' });
		expect(vaults.state(moved)).toBeNull();
		expect(vaults.apply(moved).remoteVaultPath).toBe('');
		expect((await vaults.prepare(endpointOf(moved))).runtime.remoteVaultPath).toBe('/b');
		expect(calls.map((args) => args[5])).toEqual(['lasse@mac', 'lasse@mac', 'lasse@mac', 'lasse@xl']);
	});

	it('searches again on request, past a kept answer', async () => {
		const { vaults, calls } = rig(['id /a\nend\n', 'id /c\nend\n']);
		const runtime = sshRuntime();
		await vaults.prepare(endpointOf(runtime));
		expect(await vaults.check(runtime, true)).toEqual({ kind: 'found', path: '/c', by: 'marker' });
		expect(calls).toHaveLength(2);
		expect(vaults.apply(runtime).remoteVaultPath).toBe('/c');
	});

	it('searches a Windows host with PowerShell', async () => {
		const { vaults, calls } = rig(['vault C:\\Users\\marti\\Documents\\GjetrTest\r\nend\r\n']);
		const runtime = sshRuntime({ host: 'marti@pakkesel', binary: 'hc.exe' });
		const ready = await vaults.prepare(endpointOf(runtime));
		expect(calls[0]?.at(-1)).toMatch(/^powershell /);
		expect(ready.runtime.remoteVaultPath).toBe('C:\\Users\\marti\\Documents\\GjetrTest');
	});

	it('leaves local and WSL runtimes alone, and forgets removed runtimes', async () => {
		const { vaults, calls } = rig(['id /a\nend\n']);
		const local = newRuntime('herdr', 'local', []);
		const wsl = newRuntime('herdr-core', 'wsl', []);
		expect(await vaults.prepare(endpointOf(local))).toEqual(endpointOf(local));
		expect(await vaults.prepare(endpointOf(wsl))).toEqual(endpointOf(wsl));
		expect(calls).toHaveLength(0);
		const runtime = sshRuntime();
		await vaults.prepare(endpointOf(runtime));
		vaults.retain([]);
		expect(vaults.state(runtime)).toBeNull();
	});

	it('reports a vault id it could not settle instead of searching', async () => {
		const changes: RemoteVaultState[] = [];
		const vaults = new RemoteVaults({
			run: () => Promise.reject(new Error('not expected')),
			vaultId: () => Promise.reject(new Error('read-only vault')),
			vaultName: () => 'hvelv',
			configDir: () => '.obsidian',
			changed: (_id, state) => changes.push(state),
		});
		const endpoint = endpointOf(sshRuntime());
		expect(await vaults.prepare(endpoint)).toBe(endpoint);
		expect(changes).toEqual([{ kind: 'failed', error: "the vault's id could not be written: read-only vault" }]);
	});
});
