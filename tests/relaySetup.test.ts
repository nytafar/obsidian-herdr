/**
 * "Set up phone access" (spec-relay-daemon, section 5): the CLI runner
 * against a fake `gjetr-relay` script, the remote lookup run by `sh`, and
 * the checklist's step states from faked `--json` answers.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterAll, describe, expect, it } from 'vitest';
import { spawnHcProcess } from '../src/hc/spawnProcess';
import {
	parseCliOutput,
	relayCliArgv,
	remoteRelayCommand,
	RelayCli,
	RelayCliError,
	type RelayCliStream,
} from '../src/relaySetup/cli';
import {
	LINGER_COMMAND,
	NO_FACTS,
	RELAY_INSTALL_COMMAND,
	RELAY_INSTALL_WINDOWS,
	RelaySetupFlow,
	askClaudeRelayPrompt,
	parseDevices,
	parseService,
	parseStatus,
	parseVersion,
	readReach,
	relaySetupModel,
	statusUrlOf,
	terminalCommandFor,
	type PairState,
	type RelayFacts,
	type RelaySetupHost,
	type StepId,
} from '../src/relaySetup/flow';
import { qrModules, qrPath } from '../src/relaySetup/qr';
import { relayCliTarget, relaySetupRuntime } from '../src/relaySetup/open';
import { relayVersionAtLeast } from '../src/relay/version';
import type { HcProcess } from '../src/hc/connection';
import { newRuntime } from '../src/runtimes';

const tmp = mkdtempSync(join(tmpdir(), 'gjetr-relay-setup-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const timers = {
	set: (callback: () => void, ms: number): unknown => setTimeout(callback, ms),
	clear: (handle: unknown): void => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * A `gjetr-relay` that prints `lines` and exits with `code`: a Node script,
 * so it runs on every OS. `spawn` runs it with this Node in place of the
 * binary the runner names, after checking that is the one it was given.
 */
function fakeRelay(name: string, lines: string[], code = 0): { path: string; spawn: typeof spawnHcProcess } {
	const path = join(tmp, `${name}.mjs`);
	writeFileSync(path, `${lines.map((line) => `console.log(${JSON.stringify(line)});`).join('\n')}\nprocess.exitCode = ${code};\n`);
	return {
		path,
		spawn: (argv, env) => {
			if (argv[0] !== path) throw new Error(`ran ${argv[0]}, not the fake`);
			return spawnHcProcess([process.execPath, path, ...argv.slice(1)], env);
		},
	};
}

const ok = <T>(value: T) => ({ ok: true as const, value });
const fail = (code: string, message = code) => ({ ok: false as const, error: new RelayCliError(code, message) });

const VERSION = parseVersion({ relay: 'gjetr-relay', version: '1.0.0', protocols: [1] });
const SERVICE = parseService({ manager: 'systemd', installed: true, enabled: true, running: true, unit_path: '/u', linger: true });
const TAILSCALE_OK = {
	installed: true,
	running: true,
	dns_name: 'oma.tail.ts.net',
	https_port: 18767,
	published: true,
	url: 'wss://oma.tail.ts.net:18767/',
	checks: [{ id: 'installed', ok: true, message: 'ok', fix: null, fix_url: null }],
};
const STATUS = parseStatus({
	version: '1.0.0',
	running: true,
	port: 18767,
	public_key: 'k',
	hc: { found: true, path: '/home/u/.local/bin/hc', version: '0.1.21', error: null },
	tailscale: TAILSCALE_OK,
	devices: { total: 0, active: 0 },
	sessions: 0,
});
const DEVICE = {
	id: 'd_0123456789ab',
	name: 'Pixel',
	public_key: 'pk',
	paired_at: '2026-11-29T10:00:00Z',
	last_seen: null,
	revoked_at: null,
	sessions: 0,
};

function facts(overrides: Partial<RelayFacts> = {}): RelayFacts {
	return {
		version: ok(VERSION),
		service: ok(SERVICE),
		status: ok(STATUS),
		reach: { ok: true, detail: 'gjetr-relay 1.0.0 answers from this machine.' },
		devices: ok([]),
		...overrides,
	};
}

function model(f: RelayFacts, pair: PairState = { state: 'idle' }, target: 'local' | 'ssh' = 'ssh') {
	return relaySetupModel({ runtimeName: 'oma', target, host: 'lasse@oma', facts: f, pair, busy: false });
}

function states(f: RelayFacts): Record<StepId, string> {
	return Object.fromEntries(model(f).steps.map((step) => [step.id, step.state])) as Record<StepId, string>;
}

function step(f: RelayFacts, id: StepId) {
	const found = model(f).steps.find((s) => s.id === id);
	if (!found) throw new Error(id);
	return found;
}

describe('the relay CLI runner', () => {
	it('runs the local binary with --json and returns its object', async () => {
		const relay = fakeRelay('ok', ['{"relay":"gjetr-relay","version":"1.2.3","protocols":[1]}']);
		const cli = new RelayCli({
			target: { target: 'local', host: '', binary: relay.path },
			spawn: relay.spawn,
			findLocal: () => Promise.resolve(null),
			timers,
		});
		await expect(cli.run(['version'])).resolves.toEqual({ relay: 'gjetr-relay', version: '1.2.3', protocols: [1] });
	});

	it('turns the error object into a RelayCliError with its code', async () => {
		const relay = fakeRelay('err', ['{"error":{"code":"daemon_not_running","message":"the relay is not running"}}'], 1);
		const cli = new RelayCli({
			target: { target: 'local', host: '', binary: relay.path },
			spawn: relay.spawn,
			findLocal: () => Promise.resolve(null),
			timers,
		});
		await expect(cli.run(['pair', '--name', 'x'])).rejects.toMatchObject({ code: 'daemon_not_running', message: 'the relay is not running' });
	});

	it('says not_installed when nothing was found locally', async () => {
		const cli = new RelayCli({
			target: { target: 'local', host: '', binary: '' },
			spawn: spawnHcProcess,
			findLocal: () => Promise.resolve(null),
			timers,
		});
		await expect(cli.run(['version'])).rejects.toMatchObject({ code: 'not_installed' });
	});

	it('streams pair --wait as events, the invite first', async () => {
		const relay = fakeRelay('pair', [
			'{"event":"invite","link":"obsidian://gjetr-pair?v=1","url":"wss://h/","public_key":"k","device_name":"Pixel","expires_at":"2026-11-29T10:10:00Z"}',
			`{"event":"paired","device":${JSON.stringify(DEVICE)}}`,
		]);
		const cli = new RelayCli({
			target: { target: 'local', host: '', binary: relay.path },
			spawn: relay.spawn,
			findLocal: () => Promise.resolve(null),
			timers,
		});
		const events: unknown[] = [];
		const stream = await cli.stream(['pair', '--name', 'Pixel', '--wait'], (event) => events.push(event.event));
		await stream.done;
		expect(events).toEqual(['invite', 'paired']);
	});

	it('reads exits without JSON: ssh 255, 127, ENOENT', () => {
		expect(() => parseCliOutput('', 'ssh: connect to host oma: refused\n', { code: 255 }, true)).toThrow(
			expect.objectContaining({ code: 'ssh_failed', message: 'ssh: connect to host oma: refused' }) as Error,
		);
		expect(() => parseCliOutput('', '', { code: 127 }, false)).toThrow(expect.objectContaining({ code: 'not_installed' }) as Error);
		const enoent = Object.assign(new Error('spawn x ENOENT'), { code: 'ENOENT' });
		expect(() => parseCliOutput('', '', { code: null, error: enoent }, false)).toThrow(
			expect.objectContaining({ code: 'not_installed' }) as Error,
		);
		expect(parseCliOutput('noise\n{"a":1}\n', '', { code: 0 }, false)).toEqual({ a: 1 });
	});

	it('reaches an SSH host with the hc client options', () => {
		const argv = relayCliArgv({ target: 'ssh', host: 'lasse@oma', binary: '' }, ['status', '--json'], null);
		expect(argv?.slice(0, 4)).toEqual(['ssh', '-T', '-o', 'BatchMode=yes']);
		expect(argv?.at(-2)).toBe('lasse@oma');
		expect(argv?.at(-1)).toMatch(/^sh -c /);
	});

	// The remote half runs under sh on a Linux or macOS host.
	it.skipIf(process.platform === 'win32')('the remote lookup finds ~/.local/bin/gjetr-relay, quotes the args, and says not_installed without it', () => {
		const home = join(tmp, 'home');
		mkdirSync(join(home, '.local', 'bin'), { recursive: true });
		const env = { HOME: home, PATH: '/usr/bin:/bin' };
		const run = (command: string) => spawnSync('sh', ['-c', command], { env, encoding: 'utf8' });

		const missing = run(remoteRelayCommand('', ['version', '--json']));
		expect(missing.status).toBe(127);
		expect(JSON.parse(missing.stdout)).toEqual({ error: { code: 'not_installed', message: 'gjetr-relay is not installed on this host' } });

		const bin = join(home, '.local', 'bin', 'gjetr-relay');
		writeFileSync(bin, '#!/bin/sh\nfor a in "$@"; do printf "[%s]" "$a"; done\n');
		chmodSync(bin, 0o755);
		expect(run(remoteRelayCommand('', ['pair', '--name', "Lasse's phone", '--json'])).stdout).toBe("[pair][--name][Lasse's phone][--json]");
		expect(run(remoteRelayCommand('~/.local/bin/gjetr-relay', ['version'])).stdout).toBe('[version]');
	});
});

describe('the checklist, from the CLI answers', () => {
	it('all done: every step done and pairing open', () => {
		expect(states(facts())).toEqual({
			installed: 'done',
			service: 'done',
			hc: 'done',
			tailscale: 'done',
			reach: 'done',
			pair: 'todo',
			devices: 'done',
		});
		expect(model(facts()).canPair).toBe(true);
	});

	it('not installed: the installer three ways, everything after it waits', () => {
		const f: RelayFacts = { ...NO_FACTS, version: fail('not_installed') };
		expect(states(f)).toMatchObject({ installed: 'todo', service: 'waiting', hc: 'waiting', tailscale: 'waiting', reach: 'waiting', pair: 'waiting' });
		const installed = step(f, 'installed');
		expect(installed.install).toEqual({
			command: RELAY_INSTALL_COMMAND,
			label: 'Install',
			terminalCommand: `ssh -t lasse@oma '${RELAY_INSTALL_COMMAND}'`,
		});
		expect(model(f).canPair).toBe(false);
	});

	it('an older relay is a warning with Update, never a block', () => {
		const f = facts({ version: ok(parseVersion({ version: '0.9.0', protocols: [1] })) });
		const installed = step(f, 'installed');
		expect(installed.state).toBe('warning');
		expect(installed.install?.label).toBe('Update');
		expect(model(f).canPair).toBe(true);
	});

	it('service not installed: Start the relay, and the rest waits', () => {
		const f = facts({ service: ok(parseService({ manager: 'systemd', installed: false, running: false, linger: true })) });
		expect(states(f)).toMatchObject({ installed: 'done', service: 'todo', hc: 'waiting', tailscale: 'waiting', pair: 'waiting' });
		expect(step(f, 'service').button).toEqual({ label: 'Start the relay', action: 'start-service' });
		expect(step(f, 'hc').button).toBeUndefined();
	});

	it('no linger on Linux: a warning to copy, not a blocker', () => {
		const f = facts({ service: ok(parseService({ ...SERVICE, manager: 'systemd', installed: true, running: true, linger: false })) });
		const service = step(f, 'service');
		expect(service.state).toBe('warning');
		expect(service.warning?.copy).toBe(LINGER_COMMAND);
		expect(model(f).canPair).toBe(true);
	});

	it('hc missing: points at Get started', () => {
		const f = facts({
			status: ok(parseStatus({ ...STATUS, tailscale: TAILSCALE_OK, hc: { found: false, path: '', version: null, error: 'hc not found' } })),
		});
		expect(step(f, 'hc')).toMatchObject({ state: 'todo', button: { action: 'open-get-started' } });
		expect(step(f, 'tailscale').state).toBe('waiting');
	});

	it('a failed Tailscale check: its fix to copy and its link', () => {
		const f = facts({
			status: ok(
				parseStatus({
					hc: { found: true, path: '/hc' },
					tailscale: {
						...TAILSCALE_OK,
						published: false,
						url: null,
						checks: [
							{ id: 'installed', ok: true, message: 'tailscale at /usr/bin/tailscale' },
							{ id: 'running', ok: true, message: 'tailscale is running' },
							{ id: 'https', ok: true, message: 'HTTPS certificates are enabled' },
							{ id: 'operator', ok: false, message: 'lasse is not the tailscale operator', fix: 'sudo tailscale set --operator=lasse', fix_url: null },
							{ id: 'port', ok: false, message: 'not checked: an earlier check failed' },
						],
					},
				}),
			),
			reach: null,
		});
		const tailscale = step(f, 'tailscale');
		expect(tailscale.state).toBe('todo');
		expect(tailscale.fixes?.[0]).toEqual({ message: 'lasse is not the tailscale operator', copy: 'sudo tailscale set --operator=lasse', url: null });
		expect(tailscale.button?.action).toBe('check-again');
		expect(step(f, 'reach').state).toBe('waiting');
	});

	it('every check passed but not published: Publish', () => {
		const f = facts({
			status: ok(parseStatus({ hc: { found: true, path: '/hc' }, tailscale: { ...TAILSCALE_OK, published: false, url: null } })),
			reach: null,
		});
		expect(step(f, 'tailscale').button).toEqual({ label: 'Publish', action: 'publish' });
	});

	it('unreachable from here: a todo with Check again; a local runtime says what the check proves', () => {
		const f = facts({ reach: { ok: false, detail: 'did not answer' } });
		expect(step(f, 'reach')).toMatchObject({ state: 'todo', button: { action: 'check-again' } });
		const local = relaySetupModel({ runtimeName: 'here', target: 'local', host: '', facts: facts(), pair: { state: 'idle' }, busy: false });
		expect(local.steps.find((s) => s.id === 'reach')?.lines.join(' ')).toContain('proves only');
		expect(local.where).toBe('this machine');
	});

	it('a paired device marks the pairing step done and lists it', () => {
		const f = facts({ devices: ok(parseDevices({ devices: [DEVICE, { ...DEVICE, id: 'd_2', revoked_at: '2026-11-29T11:00:00Z' }] })) });
		expect(step(f, 'pair').state).toBe('done');
		expect(model(f).devices.map((d) => d.id)).toEqual(['d_0123456789ab', 'd_2']);
	});

	it('reads /status: right relay and protocol, or why not', () => {
		expect(readReach({ relay: 'gjetr-relay', version: '1.0.0', protocols: [1] }).ok).toBe(true);
		expect(readReach({ relay: 'gjetr-relay', version: '1.1.0', protocols: [1, 2] }).ok).toBe(true);
		expect(readReach({ relay: 'gjetr-relay', version: '2.0.0', protocols: [3] })).toMatchObject({ ok: false });
		expect(readReach({ hello: 1 }).ok).toBe(false);
		expect(statusUrlOf('wss://oma.tail.ts.net:18767/')).toBe('https://oma.tail.ts.net:18767/status');
	});

	it('the terminal and Ask Claude commands name the host', () => {
		expect(terminalCommandFor('local', '', 'echo hi')).toBe('echo hi');
		expect(terminalCommandFor('ssh', 'oma', "echo 'hi'")).toBe(`ssh -t oma 'echo '\\''hi'\\'''`);
		expect(askClaudeRelayPrompt('ssh', 'oma')).toContain(`ssh -T oma '${RELAY_INSTALL_COMMAND}'`);
	});

	it('a local runtime on Windows offers install.ps1 in PowerShell; SSH keeps install.sh', () => {
		const f: RelayFacts = { ...NO_FACTS, version: fail('not_installed') };
		const windows = relaySetupModel({ runtimeName: 'here', target: 'local', host: '', facts: f, pair: { state: 'idle' }, busy: false, windows: true });
		expect(windows.steps[0]?.install).toEqual({ command: RELAY_INSTALL_WINDOWS, label: 'Install', terminalCommand: RELAY_INSTALL_WINDOWS });
		expect(RELAY_INSTALL_WINDOWS).toBe('irm https://raw.githubusercontent.com/nytafar/obsidian-herdr/main/relay/install.ps1 | iex');
		const ssh = relaySetupModel({ runtimeName: 'oma', target: 'ssh', host: 'oma', facts: f, pair: { state: 'idle' }, busy: false, windows: true });
		expect(ssh.steps[0]?.install?.command).toBe(RELAY_INSTALL_COMMAND);
		const prompt = askClaudeRelayPrompt('local', '', true);
		expect(prompt).toContain(RELAY_INSTALL_WINDOWS);
		expect(prompt).toContain('in PowerShell');
		expect(prompt).toContain('gjetr-relay.exe" version');
		expect(prompt).not.toContain('sudo');
	});

	it('a Windows service is a Task Scheduler task at logon', () => {
		const task = parseService({ manager: 'taskscheduler', installed: true, enabled: true, running: true, unit_path: '\\gjetr-relay', linger: null });
		expect(step(facts({ service: ok(task) }), 'service')).toMatchObject({ state: 'done', lines: ['Running as a Task Scheduler task, started at logon.'] });
		const byHand = facts({ service: ok({ ...task, installed: false, running: false }) });
		expect(step(byHand, 'service').lines.join(' ')).toContain('does not start at logon');
		expect(step(byHand, 'service').warning).toBeUndefined();
	});
});

describe('the flow', () => {
	/** A CLI that answers from a table, and a pair stream the test drives. */
	function fakeHost(answers: Record<string, unknown>) {
		const calls: string[] = [];
		let emit: (event: Record<string, unknown>) => void = () => undefined;
		let finish: (error?: Error) => void = () => undefined;
		let cancelled = false;
		const cli = {
			target: { target: 'ssh' as const, host: 'oma', binary: '' },
			run: (args: readonly string[]) => {
				const key = args.join(' ');
				calls.push(key);
				const answer = answers[key];
				if (answer instanceof RelayCliError) return Promise.reject(answer);
				if (answer === undefined) return Promise.reject(new RelayCliError('failed', `no answer for ${key}`));
				return Promise.resolve(answer as Record<string, unknown>);
			},
			stream: (args: readonly string[], onEvent: (event: Record<string, unknown>) => void): Promise<RelayCliStream> => {
				calls.push(args.join(' '));
				emit = onEvent;
				const done = new Promise<void>((resolve, reject) => {
					finish = (error) => (error ? reject(error) : resolve());
				});
				return Promise.resolve({
					done,
					cancel: () => {
						cancelled = true;
						finish();
					},
				});
			},
		};
		const notices: string[] = [];
		const host: RelaySetupHost = {
			cli: cli as unknown as RelaySetupHost['cli'],
			runtimeId: 'rt-1',
			runtimeName: () => 'oma',
			hostFacts: () => ({ vaultPath: '/home/lasse/my vault', space: '' }),
			fetchJson: () => Promise.resolve({ relay: 'gjetr-relay', version: '1.0.0', protocols: [1] }),
			copy: () => Promise.resolve(),
			runInTerminal: () => Promise.resolve(null),
			askClaude: () => Promise.resolve(null),
			offers: () => ({ terminal: null, askClaude: null }),
			openGetStarted: () => undefined,
			notice: (message) => notices.push(message),
			now: () => 0,
		};
		return { host, calls, notices, emit: (e: Record<string, unknown>) => emit(e), finish: (e?: Error) => finish(e), cancelled: () => cancelled };
	}

	const ANSWERS = {
		version: { relay: 'gjetr-relay', version: '1.0.0', protocols: [1] },
		'service status': { manager: 'systemd', installed: true, enabled: true, running: true, unit_path: '/u', linger: true },
		status: { ...STATUS, hc: { found: true, path: '/hc', version: '0.1.21', error: null }, tailscale: TAILSCALE_OK },
		devices: { devices: [] },
	};

	it('refresh asks each step in order and reaches /status', async () => {
		const fake = fakeHost(ANSWERS);
		const flow = new RelaySetupFlow(fake.host);
		await flow.refresh();
		expect(fake.calls[0]).toBe('version');
		expect(fake.calls.slice(1).sort()).toEqual(['devices', 'service status', 'status']);
		expect(flow.model().canPair).toBe(true);
		expect(flow.currentFacts.reach?.ok).toBe(true);
	});

	it('stops after version when the relay is missing', async () => {
		const fake = fakeHost({ version: new RelayCliError('not_installed', 'missing') });
		const flow = new RelaySetupFlow(fake.host);
		await flow.refresh();
		expect(fake.calls).toEqual(['version']);
		expect(flow.model().steps[0]?.state).toBe('todo');
	});

	it('Start the relay runs service install, then checks again', async () => {
		const fake = fakeHost({ ...ANSWERS, 'service install': ANSWERS['service status'] });
		const flow = new RelaySetupFlow(fake.host);
		await flow.startService();
		expect(fake.calls[0]).toBe('service install');
		expect(fake.calls).toContain('version');
	});

	it('pairing: the invite shows the link, paired ends it', async () => {
		const fake = fakeHost(ANSWERS);
		const flow = new RelaySetupFlow(fake.host);
		const pairing = flow.pair(' Pixel ');
		await Promise.resolve();
		await Promise.resolve();
		expect(fake.calls.at(-1)).toBe('pair --name Pixel --runtime rt-1 --wait');
		fake.emit({ event: 'invite', link: 'obsidian://gjetr-pair?v=1', device_name: 'Pixel', expires_at: '2026-11-29T10:10:00Z' });
		expect(flow.model().pair).toEqual({
			state: 'showing',
			deviceName: 'Pixel',
			// The desktop adds where the vault is on the host (ADR-0015).
			link: 'obsidian://gjetr-pair?v=1&p=%2Fhome%2Flasse%2Fmy%20vault',
			expiresAt: Date.parse('2026-11-29T10:10:00Z'),
		});
		fake.emit({ event: 'paired', device: DEVICE });
		fake.finish();
		await pairing;
		expect(flow.model().pair).toMatchObject({ state: 'paired', device: { name: 'Pixel' } });
	});

	it('pairing: an invite left unused expires; a refusal is said', async () => {
		const fake = fakeHost(ANSWERS);
		const flow = new RelaySetupFlow(fake.host);
		const first = flow.pair('');
		await Promise.resolve();
		await Promise.resolve();
		expect(fake.calls.at(-1)).toBe('pair --name Phone --runtime rt-1 --wait');
		fake.emit({ event: 'invite', link: 'l', expires_at: 'x' });
		fake.emit({ event: 'expired' });
		fake.finish();
		await first;
		expect(flow.model().pair).toEqual({ state: 'expired' });

		const second = flow.pair('Pixel');
		await Promise.resolve();
		await Promise.resolve();
		fake.finish(new RelayCliError('not_published', 'the relay is not published'));
		await second;
		expect(flow.model().pair).toEqual({ state: 'failed', message: 'the relay is not published' });
	});
});

describe('the QR code', () => {
	it('encodes a pairing link into a square of modules, drawn as one path', () => {
		const link = `obsidian://gjetr-pair?v=1&u=${encodeURIComponent('wss://oma.tail1234.ts.net:18767/')}&k=${'A'.repeat(43)}&s=${'B'.repeat(43)}&n=Pixel&r=rt-abc12345&h=oma`;
		const modules = qrModules(link);
		expect(modules.length).toBeGreaterThanOrEqual(21);
		expect(modules.every((row) => row.length === modules.length)).toBe(true);
		// The finder pattern's corner.
		expect(modules[0]?.[0]).toBe(true);
		const path = qrPath(modules, 4);
		expect(path.startsWith('M4 4h1v1h-1z')).toBe(true);
		expect(path).not.toContain('<');
	});
});

describe('which runtime the checklist is for', () => {
	it('the one asked for, else the active herdr-core one, else the first', () => {
		const local = { ...newRuntime('herdr', 'local', []), id: 'local' };
		const a = { ...newRuntime('herdr-core', 'ssh', []), id: 'a' };
		const b = { ...newRuntime('herdr-core', 'local', []), id: 'b' };
		expect(relaySetupRuntime({ runtimes: [local, a, b], activeRuntime: 'b' }, 'a')?.id).toBe('a');
		expect(relaySetupRuntime({ runtimes: [local, a, b], activeRuntime: 'b' })?.id).toBe('b');
		expect(relaySetupRuntime({ runtimes: [local, a, b], activeRuntime: 'local' })?.id).toBe('a');
		expect(relaySetupRuntime({ runtimes: [local], activeRuntime: 'local' })).toBeNull();
	});
});

describe('ending a pairing on the host (review of the relay line)', () => {
	it('--watch-stdin goes only to a relay that takes it: 1.0.0-beta.3 on, never a dev build', () => {
		expect(relayVersionAtLeast('1.0.0-beta.2', '1.0.0-beta.3')).toBe(false);
		expect(relayVersionAtLeast('1.0.0-beta.3', '1.0.0-beta.3')).toBe(true);
		expect(relayVersionAtLeast('1.0.0-beta.10', '1.0.0-beta.3')).toBe(true);
		expect(relayVersionAtLeast('1.0.0-rc.1', '1.0.0-beta.3')).toBe(true);
		expect(relayVersionAtLeast('1.0.0', '1.0.0-beta.3')).toBe(true);
		expect(relayVersionAtLeast('v1.2.0', '1.0.0-beta.3')).toBe(true);
		expect(relayVersionAtLeast('0.9.9', '1.0.0-beta.3')).toBe(false);
		expect(relayVersionAtLeast('0.0.0-dev', '1.0.0-beta.3')).toBe(false);
		expect(relayVersionAtLeast('dev', '1.0.0-beta.3')).toBe(false);
	});

	/** A process that records what was done to it. */
	function recordingSpawn() {
		const did: string[] = [];
		let exit: (code: number | null) => void = () => undefined;
		const spawn = (argv: readonly string[]): HcProcess => {
			did.push(`spawn ${argv.join(' ')}`);
			return {
				write: () => undefined,
				end: () => did.push('end'),
				kill: () => {
					did.push('kill');
					exit(null);
				},
				onStdout: () => undefined,
				onStderr: () => undefined,
				onExit: (handler) => {
					exit = (code) => handler({ code, signal: null });
				},
			};
		};
		return { did, spawn };
	}

	it('a held stream keeps stdin open until cancel, then ends it before the kill', async () => {
		const held = recordingSpawn();
		const cli = new RelayCli({ target: { target: 'ssh', host: 'oma', binary: '' }, spawn: held.spawn, findLocal: () => Promise.resolve(null), timers });
		const stream = await cli.stream(['pair', '--name', 'P', '--wait', '--watch-stdin'], () => undefined, { holdStdin: true });
		expect(held.did.slice(1)).toEqual([]);
		stream.cancel();
		await stream.done;
		expect(held.did.slice(1)).toEqual(['end', 'kill']);

		const plain = recordingSpawn();
		const old = new RelayCli({ target: { target: 'ssh', host: 'oma', binary: '' }, spawn: plain.spawn, findLocal: () => Promise.resolve(null), timers });
		const s2 = await old.stream(['pair', '--name', 'P', '--wait'], () => undefined);
		expect(plain.did.slice(1)).toEqual(['end']);
		s2.cancel();
		expect(plain.did.slice(1)).toEqual(['end', 'kill']);
	});

	/** A flow whose CLI answers `version` with `relayVersion` and whose stream resolves when the test says. */
	function pendingHost(relayVersion: string) {
		const streams: { args: string[]; holdStdin: boolean; cancelled: boolean; resolve: () => void }[] = [];
		const cli = {
			target: { target: 'ssh' as const, host: 'oma', binary: '' },
			run: (args: readonly string[]) => {
				const key = args.join(' ');
				if (key === 'version') return Promise.resolve({ relay: 'gjetr-relay', version: relayVersion, protocols: [1] });
				return Promise.reject(new RelayCliError('failed', key));
			},
			stream: (args: readonly string[], _onEvent: unknown, options: { holdStdin?: boolean } = {}): Promise<RelayCliStream> =>
				new Promise((resolveStream) => {
					const entry: (typeof streams)[number] = { args: [...args], holdStdin: options.holdStdin === true, cancelled: false, resolve: () => undefined };
					entry.resolve = () =>
						resolveStream({
							done: new Promise<void>(() => undefined),
							cancel: () => {
								entry.cancelled = true;
							},
						});
					streams.push(entry);
				}),
		};
		const host: RelaySetupHost = {
			cli: cli as unknown as RelaySetupHost['cli'],
			runtimeId: 'rt-1',
			runtimeName: () => 'oma',
			hostFacts: () => ({ vaultPath: '', space: '' }),
			fetchJson: () => Promise.reject(new Error('no')),
			copy: () => Promise.resolve(),
			runInTerminal: () => Promise.resolve(null),
			askClaude: () => Promise.resolve(null),
			offers: () => ({ terminal: null, askClaude: null }),
			openGetStarted: () => undefined,
			notice: () => undefined,
			now: () => 0,
		};
		return { host, streams };
	}

	it('pairs with --watch-stdin, stdin held, on a relay that takes it, and without on 1.0.0-beta.2', async () => {
		for (const [version, watch] of [
			['1.0.0-beta.3', true],
			['1.0.0-beta.2', false],
		] as const) {
			const fake = pendingHost(version);
			const flow = new RelaySetupFlow(fake.host);
			await flow.refresh();
			void flow.pair('Pixel');
			await Promise.resolve();
			expect(fake.streams[0]?.args.includes('--watch-stdin')).toBe(watch);
			expect(fake.streams[0]?.holdStdin).toBe(watch);
		}
	});

	it('closing while the pairing starts cancels the stream that comes after', async () => {
		const fake = pendingHost('1.0.0-beta.3');
		const flow = new RelaySetupFlow(fake.host);
		const pairing = flow.pair('Pixel');
		await Promise.resolve();
		flow.dispose();
		fake.streams[0]?.resolve();
		await pairing;
		expect(fake.streams[0]?.cancelled).toBe(true);
		expect(flow.model().pair).toEqual({ state: 'idle' });
	});

	it('a service still on the old binary after Update is a warning with Restart the relay, not a block', () => {
		const f = facts({
			version: ok(parseVersion({ version: '1.0.1', protocols: [1] })),
			status: ok({ ...STATUS, daemonVersion: '1.0.0' }),
		});
		const service = step(f, 'service');
		expect(service.state).toBe('warning');
		expect(service.lines.join(' ')).toContain('still runs gjetr-relay 1.0.0; 1.0.1 is installed');
		expect(service.button).toEqual({ label: 'Restart the relay', action: 'start-service' });
		expect(model(f).canPair).toBe(true);
		// The same version, or a relay that does not say, is done.
		expect(step(facts({ status: ok({ ...STATUS, daemonVersion: '1.0.0' }) }), 'service').state).toBe('done');
		expect(parseStatus({ ...STATUS }).daemonVersion).toBeNull();
	});

	it('a local target knows when this machine is Windows; an SSH one never says so', () => {
		const local = newRuntime('herdr-core', 'local', []);
		expect(relayCliTarget(local, '/home/lasse', 'win32').windows).toBe(true);
		expect(relayCliTarget(local, '/home/lasse', 'linux').windows).toBe(false);
		const ssh = { ...newRuntime('herdr-core', 'ssh', []), host: 'oma' };
		expect(relayCliTarget(ssh, '/home/lasse', 'win32').windows).toBeUndefined();
	});

	it('a local Relay binary of ~/… is this home, expanded; over SSH it is left to the host', () => {
		const local = { ...newRuntime('herdr-core', 'local', []), relayBinary: '~/.local/bin/gjetr-relay' };
		expect(relayCliTarget(local, '/home/lasse')).toMatchObject({ target: 'local', binary: '/home/lasse/.local/bin/gjetr-relay' });
		const ssh = { ...newRuntime('herdr-core', 'ssh', []), host: 'oma', relayBinary: '~/bin/gjetr-relay' };
		expect(relayCliTarget(ssh, '/home/lasse')).toMatchObject({ target: 'ssh', binary: '~/bin/gjetr-relay' });
	});
});
