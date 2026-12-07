/**
 * The herdr-core runtime client, kind, actions and senders against a fake
 * `hc connect` (ADR-0005): reconnect after the core or the line goes,
 * `missed`, heartbeats, the stall watchdog, the generation warning, the
 * transport argv, the connection driven by the real coordinator, and the
 * action mapping.
 */
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HcClient, remoteConnectCommand, sshConnectArgv, STALL_MS, type HcTimers } from '../src/hc/client';
import { HcActions, agentLaunchLine, hcCoreIsWindows, primeCoreIsWindows, windowsAgentArgv, WINDOWS_PATH_PREFIX, hcTerminalName } from '../src/hc/actions';
import { hcKeyName, hcKeySender, hcPromptSender } from '../src/hc/wire';
import { parseTerminal } from '../src/hc/model';
import { HcScope } from '../src/hc/scope';
import { ConnectionCoordinator, endpointOf, type Endpoint } from '../src/connection';
import { HcError } from '../src/hc/connection';
import { createHerdrCoreKind, hcStatusLines, loadSpaces } from '../src/runtime/herdrCoreKind';
import { SPACES_REQUEST } from '../src/hc/spaces';
import { HERDR_CORE_CAPABILITIES, type StatusContext } from '../src/runtime/kind';
import { newRuntime, type RuntimeConfig } from '../src/runtimes';
import { DEFAULT_SETTINGS, type HerdrSettings } from '../src/settings';
import type { ActionHost } from '../src/actions';
import { encodeFrame, FrameKind } from '../src/hc/frames';
import { fakeSpawner, HELLO_RESULT, RpcError, settle, type FakeCore } from './fixtures/fakeHc';

/** Timers the test fires by hand. */
function manualTimers() {
	const pending = new Map<number, { callback: () => void; ms: number }>();
	let next = 1;
	const timers: HcTimers = {
		set: (callback, ms) => {
			const id = next++;
			pending.set(id, { callback, ms });
			return id;
		},
		clear: (handle) => {
			pending.delete(handle as number);
		},
	};
	const fire = (ms?: number): number => {
		let fired = 0;
		for (const [id, entry] of [...pending]) {
			if (ms !== undefined && entry.ms !== ms) continue;
			pending.delete(id);
			entry.callback();
			fired++;
		}
		return fired;
	};
	return { timers, fire, pending };
}

function terminal(address: string, extra: Record<string, unknown> = {}) {
	return {
		address,
		argv: ['bash'],
		cwd: '/home/lasse/hvelv',
		state: 'live',
		labels: {},
		foreground: { name: 'claude', argv: ['claude'], cwd: '/home/lasse/hvelv', pid: 1 },
		status: { state: 'idle', app: 'claude-code' },
		reported: true,
		turn: 0,
		title: '',
		...extra,
	};
}

function coreWith(terminals: unknown[], seq = 10) {
	return (core: FakeCore): void => {
		core.handlers.set('events.subscribe', () => ({ seq, channel: 1, terminals }));
		core.handlers.set('doc.get', () => ({ value: { spaces: [] }, version: 1 }));
	};
}

describe('HcClient', () => {
	it('subscribes, then redials and resubscribes after the core goes away', async () => {
		const { spawn, cores } = fakeSpawner(coreWith([terminal('t1')]));
		const { timers, fire } = manualTimers();
		const client = new HcClient({ argv: ['hc', 'connect'], spawn, timers });
		const seen: string[] = [];
		client.on('connected', () => seen.push('connected'));
		client.on('disconnected', (error) => seen.push(`disconnected ${error?.message ?? ''}`));
		client.on('snapshot', (seq) => seen.push(`snapshot ${seq}`));
		await client.ping();
		client.subscribe();
		await settle();
		expect(seen).toEqual(['snapshot 10', 'connected']);
		expect(client.state).toBe('connected');

		cores[0]?.stderrText('core restarted\n');
		cores[0]?.exit(1);
		await settle();
		expect(seen.at(-1)).toContain('disconnected');
		expect(client.state).toBe('reconnecting');
		expect(fire(1000)).toBe(1);
		await settle();
		await settle();
		expect(cores).toHaveLength(2);
		expect(seen.slice(-2)).toEqual(['snapshot 10', 'connected']);
		client.dispose();
	});

	it('backs off while the core stays down', async () => {
		let attempt = 0;
		const { spawn, cores } = fakeSpawner((core) => {
			attempt++;
			coreWith([])(core);
			if (attempt > 1) core.silent = true;
		});
		const { timers, fire, pending } = manualTimers();
		const client = new HcClient({ argv: ['hc', 'connect'], spawn, timers });
		await client.ping();
		client.subscribe();
		await settle();
		cores[0]?.exit(1);
		await settle();
		fire();
		await settle();
		cores[1]?.exit(255);
		await settle();
		expect([...pending.values()].map((entry) => entry.ms)).toContain(2000);
		client.dispose();
		expect(pending.size).toBe(0);
	});

	it('redials at once after losing a connection that had been up, then backs off', async () => {
		let attempt = 0;
		const { spawn, cores } = fakeSpawner((core) => {
			attempt++;
			coreWith([])(core);
			if (attempt > 1) core.silent = true;
		});
		const { timers, fire, pending } = manualTimers();
		let clock = 0;
		const client = new HcClient({ argv: ['hc', 'connect'], spawn, timers, now: () => clock });
		client.subscribe();
		await settle();
		expect(client.state).toBe('connected');
		clock += 60_000;
		cores[0]?.exit(1);
		// No 1 s wait for the first redial.
		expect([...pending.values()].map((entry) => entry.ms)).toEqual([0]);
		fire(0);
		await settle();
		expect(cores).toHaveLength(2);
		cores[1]?.exit(255);
		await settle();
		// The redial failed: from here the backoff, starting at 1 s.
		expect([...pending.values()].map((entry) => entry.ms)).toEqual([1000]);
		client.dispose();
	});

	it('waits the backoff when a connection drops right after coming up', async () => {
		const { spawn, cores } = fakeSpawner(coreWith([]));
		const { timers, pending } = manualTimers();
		const client = new HcClient({ argv: ['hc', 'connect'], spawn, timers, now: () => 0 });
		client.subscribe();
		await settle();
		cores[0]?.exit(1);
		expect([...pending.values()].map((entry) => entry.ms)).toEqual([1000]);
		client.dispose();
	});

	it('treats a stream silent past the heartbeat window as dropped', async () => {
		const { spawn, cores } = fakeSpawner(coreWith([]));
		const { timers, fire } = manualTimers();
		const client = new HcClient({ argv: ['hc', 'connect'], spawn, timers });
		const seen: string[] = [];
		client.on('disconnected', (error) => seen.push(error?.message ?? ''));
		await client.ping();
		client.subscribe();
		await settle();
		// A heartbeat pushes the deadline out; nothing breaks.
		cores[0]?.write(cores[0].eventFrames(1, [{ method: 'heartbeat', params: { seq: 11 } }]));
		expect(seen).toEqual([]);
		expect(fire(STALL_MS)).toBe(1);
		expect(seen).toEqual(['herdr-core stopped sending heartbeats']);
		expect(cores[0]?.stdinEnded).toBe(true);
		client.dispose();
	});

	it('redials at once when told to, instead of waiting out the backoff', async () => {
		const { spawn, cores } = fakeSpawner(coreWith([]));
		const { timers, pending } = manualTimers();
		const client = new HcClient({ argv: ['hc', 'connect'], spawn, timers });
		await client.ping();
		client.subscribe();
		await settle();
		// Nothing is waiting while connected: the call is a no-op.
		client.retryNow();
		expect(cores).toHaveLength(1);

		cores[0]?.exit(1);
		await settle();
		expect(client.state).toBe('reconnecting');
		expect([...pending.values()].map((entry) => entry.ms)).toContain(1000);
		client.retryNow();
		await settle();
		await settle();
		expect(cores).toHaveLength(2);
		expect(client.state).toBe('connected');
		expect([...pending.values()].map((entry) => entry.ms)).not.toContain(1000);
		client.dispose();
	});

	it('drops a connection that does not answer a liveness check, and keeps one that does', async () => {
		const { spawn, cores } = fakeSpawner((core) => {
			coreWith([])(core);
			core.handlers.set('server.status', () => ({ ok: true }));
		});
		const { timers, fire } = manualTimers();
		const client = new HcClient({ argv: ['hc', 'connect'], spawn, timers });
		const seen: string[] = [];
		client.on('disconnected', (error) => seen.push(error?.message ?? ''));
		await client.ping();
		client.subscribe();
		await settle();

		await client.checkAlive(3000);
		expect(seen).toEqual([]);
		expect(client.state).toBe('connected');

		// The line is dead but nothing has said so: requests get no answer.
		const core = cores[0];
		if (core) core.manual = true;
		const check = client.checkAlive(3000);
		await settle();
		expect(fire(3000)).toBe(1);
		await check;
		expect(seen).toEqual(['herdr-core did not answer']);
		expect(client.state).toBe('reconnecting');
		client.dispose();
	});

	it('hands `missed` on as a snapshot that replaces state', async () => {
		const { spawn, cores } = fakeSpawner(coreWith([terminal('t1')]));
		const client = new HcClient({ argv: ['hc', 'connect'], spawn, timers: manualTimers().timers });
		const snapshots: number[] = [];
		client.on('snapshot', (seq) => snapshots.push(seq));
		await client.ping();
		client.subscribe();
		await settle();
		cores[0]?.write(cores[0].eventFrames(1, [{ method: 'missed', params: { seq: 900, terminals: [] } }]));
		expect(snapshots).toEqual([10, 900]);
		client.dispose();
	});

	it('reports a generation mismatch once and connects anyway', async () => {
		const { spawn } = fakeSpawner((core) => {
			coreWith([])(core);
			core.handlers.set('hello', (params) => {
				if (params.generation !== undefined) throw new RpcError('unsupported_generation', 'this core speaks generation 2');
				return { ...HELLO_RESULT, generation: 2, version: '0.2.0' };
			});
		});
		const mismatches: unknown[] = [];
		const client = new HcClient({ argv: ['hc', 'connect'], spawn, timers: manualTimers().timers, onMismatch: (m) => mismatches.push(m) });
		await client.ping();
		client.subscribe();
		await settle();
		expect(client.state).toBe('connected');
		expect(mismatches).toEqual([{ server: 2, expected: 1, version: '0.2.0' }]);
		client.dispose();
	});

	it('sends events.subscribe and the prime’s doc.get behind the hello, before its answer', async () => {
		const { spawn, cores } = fakeSpawner((core) => {
			coreWith([terminal('t1')])(core);
			core.holdHello = true;
		});
		const client = new HcClient({
			argv: ['hc', 'connect'],
			spawn,
			timers: manualTimers().timers,
			primeRequests: [SPACES_REQUEST],
			subscribeEagerly: true,
		});
		const scope = new HcScope({ space: '', vaultPath: '/home/lasse/hvelv', vaultName: 'hvelv' });
		const order: string[] = [];
		client.on('snapshot', (_seq, terminals) => {
			order.push('snapshot');
			scope.reset(10, terminals);
		});
		// What the coordinator does on the edge: prime from the document.
		client.on('connected', () => {
			order.push('connected');
			void loadSpaces(client, scope, () => false).then(() => order.push('primed'));
		});
		const pinged = client.ping();
		await settle();
		const core = cores[0] as FakeCore;
		// All three are on the wire while the hello is still unanswered.
		expect(core.calls.map((call) => call.method)).toEqual(['hello', 'events.subscribe', 'doc.get']);
		core.releaseHello();
		await pinged;
		client.subscribe();
		await settle();
		await settle();
		expect(order).toEqual(['snapshot', 'connected', 'primed']);
		expect(scope.spacesLoaded).toBe(true);
		// The prime took the answer that came with the subscribe; nothing was asked twice.
		expect(core.calls.map((call) => call.method)).toEqual(['hello', 'events.subscribe', 'doc.get']);
		// Later reads ask the core again: an answer from the connect is not served stale.
		await loadSpaces(client, scope, () => false);
		expect(core.calls.filter((call) => call.method === 'doc.get')).toHaveLength(2);
		client.dispose();
	});

	it('pipelines on a redial too, with no prime request when none is configured', async () => {
		const { spawn, cores } = fakeSpawner(coreWith([]));
		const { timers, fire } = manualTimers();
		const client = new HcClient({ argv: ['hc', 'connect'], spawn, timers });
		client.subscribe();
		await settle();
		expect(client.state).toBe('connected');
		cores[0]?.exit(1);
		fire();
		await settle();
		await settle();
		expect(client.state).toBe('connected');
		expect(cores[1]?.calls.map((call) => call.method)).toEqual(['hello', 'events.subscribe']);
		client.dispose();
	});

	it('dials again with hello alone when a core refuses the pipelined hello, and warns', async () => {
		const { spawn, cores } = fakeSpawner((core) => {
			coreWith([])(core);
			core.handlers.set('hello', (params) => {
				if (params.generation !== undefined) throw new RpcError('unsupported_generation', 'this core speaks generation 2');
				return { ...HELLO_RESULT, generation: 2, version: '0.2.0' };
			});
		});
		const mismatches: unknown[] = [];
		const client = new HcClient({
			argv: ['hc', 'connect'],
			spawn,
			timers: manualTimers().timers,
			onMismatch: (m) => mismatches.push(m),
			primeRequests: [SPACES_REQUEST],
			subscribeEagerly: true,
		});
		await client.ping();
		client.subscribe();
		await settle();
		expect(client.state).toBe('connected');
		expect(mismatches).toEqual([{ server: 2, expected: 1, version: '0.2.0' }]);
		// The first connection had frames behind its refused line and was dropped.
		expect(cores).toHaveLength(2);
		expect(cores[0]?.stdinEnded).toBe(true);
		expect(cores[1]?.calls.map((call) => call.method)).toEqual(['hello', 'hello', 'events.subscribe', 'doc.get']);
		client.dispose();
	});

	it('restarts the stream when the core closes the event channel', async () => {
		const { spawn, cores } = fakeSpawner(coreWith([]));
		const { timers, fire } = manualTimers();
		const client = new HcClient({ argv: ['hc', 'connect'], spawn, timers });
		await client.ping();
		client.subscribe();
		await settle();
		cores[0]?.write(encodeFrame(1, FrameKind.Close));
		expect(client.state).toBe('reconnecting');
		fire(1000);
		await settle();
		await settle();
		expect(client.state).toBe('connected');
		client.dispose();
	});
});

describe('transport argv', () => {
	it('runs hc connect over ssh with the core’s own fallbacks', () => {
		const argv = sshConnectArgv('asher', '');
		expect(argv.slice(0, 2)).toEqual(['ssh', '-T']);
		expect(argv).toContain('BatchMode=yes');
		expect(argv.at(-2)).toBe('asher');
		expect(argv.at(-1)).toContain('command -v hc || command -v herdr-core');
		expect(argv.at(-1)?.startsWith("sh -c '")).toBe(true);
		expect(remoteConnectCommand('~/.local/bin/hc')).toBe(`sh -c 'exec "$HOME"/.local/bin/hc connect'`);
		expect(() => sshConnectArgv('  ', '')).toThrow('no SSH host');
	});
});

const LOCAL_HC: RuntimeConfig = { ...newRuntime('herdr-core', 'local', [], () => 0.25), name: 'hc here' };
const ASHER: RuntimeConfig = {
	...newRuntime('herdr-core', 'ssh', [], () => 0.5),
	host: 'asher',
	remoteVaultPath: '/root/vault',
};

function kindHost(spawn: ReturnType<typeof fakeSpawner>['spawn'], timers: HcTimers) {
	return {
		extraPath: () => '',
		spawnEnv: () => ({}),
		vaultPath: () => '/home/lasse/hvelv',
		vaultName: () => 'hvelv',
		onMismatch: () => undefined,
		currentScope: () => null,
		spawn,
		timers,
	};
}

describe('the herdr-core kind', () => {
	it('connects through the coordinator and lists the vault’s agents', async () => {
		const { spawn, cores } = fakeSpawner((core) => {
			coreWith([terminal('t1'), terminal('t2', { foreground: { name: 'bash', argv: [], cwd: '/', pid: 1 }, status: null }), terminal('asher/t3')])(core);
			core.handlers.set('doc.get', () => ({ value: { spaces: [{ id: 'sp1', name: 'hvelv', tabs: [] }] }, version: 2 }));
		});
		const kind = createHerdrCoreKind(kindHost(spawn, manualTimers().timers));
		const driver = kind.connection;
		if (!driver) throw new Error('driver');
		const errors: (string | null)[] = [];
		const coordinator = new ConnectionCoordinator({
			endpoint: () => endpointOf(ASHER),
			driver: () => driver,
			notice: () => undefined,
			errorChanged: (message) => errors.push(message),
			onReplaced: () => undefined,
			onPrimed: () => undefined,
		});
		await coordinator.connect();
		await settle();
		await settle();
		const scope = coordinator.current?.scope;
		expect(cores[0]?.argv[0]).toBe('ssh');
		// t1 has no herdr.space label, so the space matched but holds nothing.
		expect(scope?.method).toBe('label');
		expect(scope?.list()).toEqual([]);
		cores[0]?.write(cores[0].eventFrames(1, [
			{ method: 'event', params: { seq: 11, type: 'labels', terminal: 't1', data: { labels: { 'herdr.space': 'sp1' } } } },
		]));
		expect(scope?.list().map((row) => row.paneId)).toEqual(['t1']);
		expect(errors.filter((e) => e !== null)).toEqual([]);
		const lines = hcStatusLines(coordinator.current as never).map((line) => line.text);
		expect(lines[0]).toBe('Transport: ssh -T asher hc connect');
		expect(lines[1]).toBe('Core: oma, version 0.1.18, generation 1');
		// A missing remote vault path is the page's Problems row, not a status line.
		const current = coordinator.current as unknown as { client: unknown; scope: unknown };
		const noVault = hcStatusLines({
			client: current.client,
			scope: current.scope,
			endpoint: { runtime: { ...ASHER, remoteVaultPath: '' } },
		} as never);
		expect(noVault.some((line) => /folder actions|vault path/i.test(line.text))).toBe(false);
		coordinator.dispose();
	});

	it('says when the space the setting names is missing, and when the spaces could not be read (G1, G2)', () => {
		const status = (scope: Record<string, unknown>) =>
			hcStatusLines({
				endpoint: { runtime: LOCAL_HC },
				client: { argv: ['hc', 'connect'], state: 'connected', hello: null, mismatch: null, lastError: null },
				scope: { workspaceId: null, workspaceLabel: null, method: 'none', size: 0, spacesLoaded: true, ...scope },
			} as never).at(-1);
		expect(status({ missingBinding: 'hvelv', method: 'setting' })).toEqual({
			text: 'Scope: the space "hvelv" set for this runtime is not on herdr-core. Open it in Herdr, or pick another in the settings.',
			warning: true,
		});
		expect(status({ spacesLoaded: false, spacesReadError: 'the holder is restarting' })).toEqual({
			text: 'Scope: could not read the herdr-app spaces: the holder is restarting',
			warning: true,
		});
	});

	it('says what it found and why it is not connected, in its own words (#187)', () => {
		const kind = createHerdrCoreKind(kindHost(fakeSpawner().spawn, manualTimers().timers));
		const binary = { path: '/home/u/.local/bin/hc', source: 'directory' as const };
		const found = { binary, status: null, identity: null, socketPath: '', error: null };
		const lines = (context: Partial<StatusContext>) =>
			kind.statusLines(null, { runtime: LOCAL_HC, discovery: null, error: null, ...context });
		expect(lines({})).toEqual([{ text: 'Not connected yet.' }]);
		expect(lines({ discovery: found })).toEqual([
			{ text: 'Binary: /home/u/.local/bin/hc (directory)' },
			{ text: 'Not connected yet.' },
		]);
		expect(lines({ discovery: found, error: 'the runtime has no SSH host' })).toEqual([
			{ text: 'Binary: /home/u/.local/bin/hc (directory)' },
			{ text: 'Not connected.', warning: true },
			{ text: 'The runtime has no SSH host.', warning: true },
		]);
	});

	it('names the machine the Claude session hook goes on, through its own client (#187)', async () => {
		const kind = createHerdrCoreKind(kindHost(fakeSpawner().spawn, manualTimers().timers));
		const asked: string[] = [];
		const client = {
			request: (method: string) => {
				asked.push(method);
				return Promise.resolve({ code: 0, stdout: Buffer.from('/home/u\n\n').toString('base64'), stderr: '' });
			},
		};
		await kind.sessionHookMachine?.({ client } as never).environment();
		expect(asked).toEqual(['machine.exec']);
	});

	it('needs the hc binary locally and a host over ssh', () => {
		const { spawn } = fakeSpawner();
		const kind = createHerdrCoreKind(kindHost(spawn, manualTimers().timers));
		const driver = kind.connection;
		if (!driver) throw new Error('driver');
		const missing = { binary: null, status: null, identity: null, socketPath: '', error: 'hc was not found in …' };
		expect(driver.discoveryIssue(endpointOf(LOCAL_HC), missing)).toBe('hc was not found in …');
		expect(driver.discoveryIssue(endpointOf(ASHER), missing)).toBeNull();
		expect(driver.discoveryIssue(endpointOf({ ...ASHER, host: '' }), missing)).toBe('the runtime has no SSH host');
		expect(kind.terminalUnavailable).toBeNull();
		expect(kind.capabilities).toEqual(HERDR_CORE_CAPABILITIES);
		expect(kind.unavailable).toBeNull();
	});

	/** What a terminal tab's session spawns on this endpoint. */
	async function spawnedArgv(endpoint: Endpoint, extraPath = ''): Promise<readonly string[] | undefined> {
		const { spawn, cores } = fakeSpawner();
		const kind = createHerdrCoreKind({ ...kindHost(spawn, manualTimers().timers), extraPath: () => extraPath });
		const session = kind.createTerminalSession({ target: 't7', mode: 'observe', cols: 80, rows: 24 }, endpoint);
		session.on('error', () => undefined);
		session.start();
		await settle();
		await session.dispose();
		return cores[0]?.argv;
	}

	it('builds the terminal tab argv from the pinned runtime', async () => {
		expect(await spawnedArgv(endpointOf({ ...LOCAL_HC, binary: '/opt/hc' }))).toEqual(['/opt/hc', 'connect']);
		const ssh = (await spawnedArgv(endpointOf(ASHER))) ?? [];
		expect(ssh.slice(0, 2)).toEqual(['ssh', '-T']);
		expect(ssh.at(-1)).toContain('connect');
		// The remote shell expands a `~` (as $HOME), not this machine.
		const tilde = (await spawnedArgv(endpointOf({ ...ASHER, binary: '~/.local/bin/hc' }))) ?? [];
		expect(tilde).toContain('asher');
		expect(tilde.join(' ')).toContain('"$HOME"/.local/bin/hc');
		// A local spawn expands it here.
		expect(await spawnedArgv(endpointOf({ ...LOCAL_HC, binary: '~/.local/bin/hc' }))).toEqual([
			`${homedir()}/.local/bin/hc`,
			'connect',
		]);
	});

	it('runs a WSL runtime through wsl.exe --exec, the same script as over SSH (ADR-0016)', async () => {
		const wsl = { ...newRuntime('herdr-core', 'wsl', [], () => 0.75), host: 'Ubuntu' };
		const argv = (await spawnedArgv(endpointOf(wsl))) ?? [];
		expect(argv.slice(0, 6)).toEqual(['C:\\Windows\\System32\\wsl.exe', '-d', 'Ubuntu', '--exec', 'sh', '-c']);
		expect(argv[6]).toContain('command -v hc || command -v herdr-core');
		const defaultDistro = (await spawnedArgv(endpointOf({ ...wsl, host: '', binary: '~/bin/hc' }))) ?? [];
		expect(defaultDistro.slice(1, 4)).toEqual(['--exec', 'sh', '-c']);
		expect(defaultDistro[4]).toBe('exec "$HOME"/bin/hc connect');
	});

	it('says why a WSL runtime cannot run off Windows or without WSL', () => {
		const wsl = newRuntime('herdr-core', 'wsl', [], () => 0.75);
		const found = { binary: null, status: null, identity: null, socketPath: '', error: null };
		const on = (platform: NodeJS.Platform, exists: boolean) =>
			createHerdrCoreKind({
				...kindHost(fakeSpawner().spawn, manualTimers().timers),
				platform,
				exists: () => exists,
			}).connection?.discoveryIssue(endpointOf(wsl), found);
		expect(on('darwin', true)).toMatch(/only when Obsidian is on Windows/);
		expect(on('win32', false)).toMatch(/wsl\.exe was not found/);
		expect(on('win32', true)).toBeNull();
	});

	it('refuses a tab on an SSH runtime with no host, with that reason', () => {
		const kind = createHerdrCoreKind(kindHost(fakeSpawner().spawn, manualTimers().timers));
		expect(() =>
			kind.createTerminalSession({ target: 't7', mode: 'observe', cols: 80, rows: 24 }, endpointOf({ ...ASHER, host: '' })),
		).toThrow('the runtime has no SSH host');
	});

	it('finds an undiscovered local binary for a tab itself, whichever runtime is active (a cold start)', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'oh-hc-'));
		try {
			const hc = join(dir, process.platform === 'win32' ? 'hc.exe' : 'hc');
			writeFileSync(hc, '#!/bin/sh\n');
			chmodSync(hc, 0o755);
			// Nothing discovered and nothing connected: the session searches,
			// the extra PATH included (a machine's own hc may be found first).
			expect(await spawnedArgv(endpointOf(LOCAL_HC), dir)).toEqual([expect.stringMatching(/[\\/]hc(?:\.exe)?$/), 'connect']);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it('opens a terminal tab as its own hc connect child, attached to the pane', async () => {
		const { spawn, cores } = fakeSpawner();
		const kind = createHerdrCoreKind(kindHost(spawn, manualTimers().timers));
		const endpoint = endpointOf({ ...LOCAL_HC, binary: '/opt/hc' });
		const session = kind.createTerminalSession({ target: 't7', mode: 'observe', cols: 80, rows: 24 }, endpoint);
		expect(session.mode).toBe('observe');
		session.start();
		await settle();
		expect(cores[0]?.argv).toEqual(['/opt/hc', 'connect']);
		expect(cores[0]?.calls.find((call) => call.method === 'terminal.attach')?.params).toMatchObject({
			terminal: 't7',
			observe: true,
			resize_notifications: true,
		});
		await session.dispose();
	});

	it('passes a placeholder size on, so the tab attaches without taking the size', async () => {
		const { spawn, cores } = fakeSpawner();
		const kind = createHerdrCoreKind(kindHost(spawn, manualTimers().timers));
		const endpoint = endpointOf({ ...LOCAL_HC, binary: '/opt/hc' });
		const session = kind.createTerminalSession(
			{
				target: 't7',
				mode: 'control',
				cols: 80,
				rows: 24,
				provisionalSize: true,
			},
			endpoint,
		);
		session.on('error', () => undefined);
		session.start();
		await settle();
		expect(cores[0]?.calls.find((call) => call.method === 'terminal.attach')?.params).toMatchObject({
			cols: 80,
			rows: 24,
			resumed: true,
		});
		await session.dispose();
	});

	it('treats a missing herdr-app document as no spaces, not an error', async () => {
		const scope = new HcScope({ space: '', vaultPath: '/v', vaultName: 'v' });
		// A lost connection is an error the prime reports.
		await expect(
			loadSpaces({ request: () => Promise.reject(new Error('not connected to herdr-core')) }, scope, () => false),
		).rejects.toThrow('not connected');
		expect(scope.spacesLoaded).toBe(false);
		const { spawn } = fakeSpawner((core) => {
			core.handlers.set('doc.get', () => {
				throw new RpcError('unknown_method', 'no doc.get');
			});
		});
		const client = new HcClient({ argv: ['hc'], spawn, timers: manualTimers().timers });
		await client.ping();
		await loadSpaces(client, scope, () => false);
		expect(scope.spacesLoaded).toBe(true);
		expect(scope.method).toBe('cwd');
		client.dispose();
	});

	it('does not take a failed read of the document for no spaces (G2)', async () => {
		let fail = true;
		const doc = { spaces: [{ id: 'sp1', name: 'v', folder: '/v', tabs: [] }] };
		const { spawn } = fakeSpawner((core) => {
			core.handlers.set('doc.get', () => {
				if (fail) throw new RpcError('unavailable', 'the holder is restarting');
				return { value: doc, version: 1 };
			});
		});
		const client = new HcClient({ argv: ['hc'], spawn, timers: manualTimers().timers });
		await client.ping();
		const scope = new HcScope({ space: '', vaultPath: '/v', vaultName: 'v' });
		// Nothing read yet: unresolved, not the cwd rule.
		expect(await loadSpaces(client, scope, () => false)).toBe(false);
		expect(scope.spacesLoaded).toBe(false);
		expect(scope.workspaceId).toBeNull();
		expect(scope.spacesReadError).toContain('restarting');
		fail = false;
		expect(await loadSpaces(client, scope, () => false)).toBe(true);
		expect(scope.space).toEqual({ id: 'sp1', name: 'v' });
		expect(scope.spacesReadError).toBeNull();
		// Read before: a later failure keeps those spaces.
		fail = true;
		expect(await loadSpaces(client, scope, () => false)).toBe(false);
		expect(scope.space).toEqual({ id: 'sp1', name: 'v' });
		client.dispose();
	});
});

interface Recorded {
	method: string;
	params: Record<string, unknown>;
}

function actionHost(answer: (method: string, params: Record<string, unknown>) => unknown, settings: Partial<HerdrSettings> = {}) {
	const calls: Recorded[] = [];
	const notices: string[] = [];
	const opened: string[] = [];
	const forgotten: string[] = [];
	const request = <T,>(method: string, params: unknown): Promise<T> => {
		calls.push({ method, params: params as Record<string, unknown> });
		try {
			return Promise.resolve(answer(method, params as Record<string, unknown>) as T);
		} catch (error) {
			return Promise.reject(error instanceof Error ? error : new Error(String(error)));
		}
	};
	let now = 0;
	const host: ActionHost = {
		settings: () => ({ ...DEFAULT_SETTINGS, openTerminalAfterStart: true, ...settings }),
		runtime: () => LOCAL_HC,
		workspaceId: () => 'sp1',
		request,
		connection: () => request,
		takenAgentNames: () => new Set(['notes']),
		agentPanes: () => [],
		vaultName: () => 'hvelv',
		notice: (message) => notices.push(message),
		openTerminal: (paneId) => {
			opened.push(paneId);
			return Promise.resolve();
		},
		detachTerminalLeaves: () => undefined,
		forgetPane: (paneId) => forgotten.push(paneId),
		sleep: () => {
			now += 100;
			return Promise.resolve();
		},
		now: () => now,
	};
	return { host, calls, notices, opened, forgotten };
}

describe('herdr-core actions', () => {
	it('starts the default agent with terminal.run, labelled for herdr-app', async () => {
		const { host, calls, notices, opened } = actionHost(() => ({ address: 't12', name: 'notes-2' }));
		const actions = new HcActions(host, () => ({ space: { id: 'sp1', name: 'hvelv' } }));
		const started = await actions.startAgentHere('/home/lasse/hvelv/notes');
		expect(calls.filter((call) => call.method === 'terminal.run')).toEqual([
			{
				method: 'terminal.run',
				params: {
					line: agentLaunchLine('claude'),
					cwd: '/home/lasse/hvelv/notes',
					name: 'notes-2',
					labels: { 'herdr.seen': '0', 'obsidian-herdr.agent': 'claude', 'herdr.space': 'sp1' },
				},
			},
		]);
		expect(started).toEqual({ paneId: 't12', name: 'notes-2', kind: 'claude' });
		expect(notices[0]).toContain('started claude agent "notes-2"');
		expect(opened).toEqual(['t12']);
	});

	it('starts nothing while the space the setting names is not on the core (G1)', async () => {
		const { host, calls, notices } = actionHost(() => ({ address: 't12', name: 'notes-2' }));
		const actions = new HcActions(host, () => ({ space: null, workspaceId: null, missingBinding: 'hvelv' }));
		expect(await actions.startAgentHere('/home/lasse/hvelv/notes')).toBeNull();
		expect(calls.filter((call) => call.method === 'terminal.run')).toEqual([]);
		expect(notices[0]).toContain('the space "hvelv" set for this runtime is not on herdr-core');
	});

	it('starts nothing while the spaces are still being read, so no agent lands outside every space', async () => {
		const { host, calls, notices } = actionHost(() => ({ address: 't12', name: 'notes-2' }));
		const actions = new HcActions(host, () => ({ space: null, workspaceId: null, missingBinding: null }));
		expect(await actions.startAgentHere('/home/lasse/hvelv/notes')).toBeNull();
		expect(calls.filter((call) => call.method === 'terminal.run')).toEqual([]);
		expect(notices[0]).toContain('have not been read yet');
	});

	it('starts the agent through PowerShell when Obsidian runs on Windows', async () => {
		const { host, calls } = actionHost(() => ({ address: 't12', name: 'notes-2' }));
		const actions = new HcActions({ ...host, platform: () => 'win32' }, () => ({ space: null }));
		await actions.startAgentHere('C:/Users/me/Vault/notes');
		const run = calls.find((call) => call.method === 'terminal.run')?.params;
		expect(run?.argv).toEqual(windowsAgentArgv('claude'));
		expect(run?.line).toBeUndefined();
		// A local core needs no question: nothing but terminal.run was sent.
		expect(calls.some((call) => call.method === 'machine.exec')).toBe(false);
	});

	it('refuses to start in a vault inside a distro when no WSL distribution is named (review F5)', async () => {
		const { host, calls, notices } = actionHost(() => ({ address: 't12' }));
		const vault = '\\\\wsl.localhost\\Ubuntu\\home\\alice\\Vault';
		const wsl = { ...LOCAL_HC, target: 'wsl' as const, host: '', remoteVaultPath: '' };
		const unnamed = new HcActions({ ...host, runtime: () => wsl, localVaultPath: () => vault }, () => ({ space: null }));
		expect(await unnamed.startAgentHere('/home/alice/Vault/notes')).toBeNull();
		expect(calls.some((call) => call.method === 'terminal.run')).toBe(false);
		expect(notices[0]).toBe(
			'Gjetr: the vault is inside the WSL distribution Ubuntu, so name that distribution, or set the vault path in WSL. Set it in the plugin settings.',
		);
		const named = new HcActions(
			{ ...host, runtime: () => ({ ...wsl, host: 'Ubuntu' }), localVaultPath: () => vault },
			() => ({ space: null }),
		);
		expect(await named.startAgentHere('/home/alice/Vault/notes')).not.toBeNull();
	});

	it('leaves out herdr.space in cwd mode and retries a taken name once', async () => {
		const { HcError } = await import('../src/hc/connection');
		let first = true;
		const { host, calls } = actionHost((method) => {
			if (method === 'terminal.run' && first) {
				first = false;
				throw new HcError('terminal.run', { code: -32000, message: 'name taken', data: { kind: 'name_taken' } });
			}
			return { address: 't13' };
		});
		const actions = new HcActions(host, () => ({ space: null }));
		await actions.startAgentHere('/home/lasse/hvelv/inbox');
		expect(calls.map((call) => call.params.name)).toEqual(['inbox', 'inbox-2']);
		expect(calls[0]?.params.labels).toEqual({ 'herdr.seen': '0', 'obsidian-herdr.agent': 'claude' });
	});

	it('never names the tab herdr-app adopts the agent into, so the tab follows the session name (agent-names)', async () => {
		const { host, calls } = actionHost((method) => (method === 'terminal.run' ? { address: 't12' } : { value: { spaces: [] }, version: 1 }));
		const actions = new HcActions(host, () => ({ space: { id: 'sp1', name: 'hvelv' } }));
		await actions.startAgentHere('/home/lasse/hvelv/notes');
		expect(calls.map((call) => call.method)).toEqual(['terminal.run']);
	});

	it('closes with terminal.kill then terminal.rm, and drops the row', async () => {
		const { host, calls, forgotten } = actionHost(() => ({}));
		const actions = new HcActions(host, () => null);
		expect(await actions.closePane('t5', 'rt-x')).toBe(true);
		expect(calls.map((call) => call.method)).toEqual(['terminal.kill', 'terminal.rm']);
		expect(forgotten).toEqual(['t5']);
	});

	it('takes a terminal the core no longer has as closed', async () => {
		const { HcError } = await import('../src/hc/connection');
		const { host, calls, notices } = actionHost(() => {
			throw new HcError('terminal.kill', { code: -32000, message: 'no terminal t5', data: { kind: 'not_found' } });
		});
		expect(await new HcActions(host, () => null).closePane('t5', 'rt-x')).toBe(true);
		expect(calls).toHaveLength(1);
		expect(notices[0]).toContain('already gone');
	});

	it('pins through the shared herdr.pinned label', async () => {
		const { host, calls } = actionHost(() => ({}));
		const actions = new HcActions(host, () => null);
		await actions.setPinned('t2', true);
		await actions.setPinned('t2', false);
		expect(calls.map((call) => call.params)).toEqual([
			{ terminal: 't2', labels: { 'herdr.pinned': '1' } },
			{ terminal: 't2', labels: { 'herdr.pinned': '' } },
		]);
	});

	it('says what herdr-core cannot do instead of sending', async () => {
		const { host, calls, notices } = actionHost(() => ({}));
		const actions = new HcActions(host, () => null);
		await actions.newTabHere();
		expect(await actions.focusPane()).toBe(false);
		expect(calls).toEqual([]);
		expect(notices).toHaveLength(2);
	});

	describe('renames the agent’s session, never with a turn (agent-names)', () => {
		const SCREENS = join(__dirname, 'fixtures', 'screens');
		const screen = (name: string): string => readFileSync(join(SCREENS, name), 'utf8');
		const CLAUDE_EMPTY = screen('claude-2.1.337/hc-prompt-named.txt');
		const CLAUDE_DRAFT = screen('claude-2.1.337/hc-prompt-named-draft.txt');
		const CODEX_EMPTY = screen('codex-0.174.0/hc-composer-placeholder.txt');
		const CODEX_DRAFT = screen('codex-0.174.0/hc-composer-draft.txt');
		const claude = (overrides: Record<string, unknown> = {}) => ({
			address: 't7',
			name: 'hvelv-3',
			state: 'live',
			status: { app: 'claude-code', state: 'idle' },
			labels: { 'herdr.seen': '0' },
			turn: 0,
			title: 'navn-fra-flagg',
			...overrides,
		});
		const codex = (overrides: Record<string, unknown> = {}) =>
			claude({ status: { app: 'codex', state: 'idle' }, title: 'work space', ...overrides });

		/** A core whose terminal titles itself with the name once `/rename` is sent, and counts a turn for it. */
		function tui(record: Record<string, unknown>, text: string, titleAfter?: string) {
			let renamed = false;
			return actionHost((method, params) => {
				if (method === 'terminal.get') return renamed ? { ...record, turn: 1, title: titleAfter ?? record.title } : record;
				if (method === 'terminal.read') return { text };
				if (method === 'terminal.send') renamed = true;
				return {};
			});
		}

		it('types /rename into an idle Claude TUI whose input is empty, and keeps a seen turn seen', async () => {
			const { host, calls, notices } = tui(claude(), CLAUDE_EMPTY, 'Mitt navn');
			expect(await new HcActions(host, () => null).renameAgent('t7', ' Mitt\nnavn ')).toBe(true);
			expect(calls.find((call) => call.method === 'terminal.send')?.params).toEqual({ terminal: 't7', text: '/rename Mitt navn', if: 'idle' });
			expect(calls.find((call) => call.method === 'terminal.label')?.params).toEqual({ terminal: 't7', labels: { 'herdr.seen': '1' } });
			expect(notices).toEqual([]);
		});

		it('types nothing into a Claude TUI holding a draft, and says to run /rename there', async () => {
			const { host, calls, notices } = tui(claude(), CLAUDE_DRAFT);
			expect(await new HcActions(host, () => null).renameAgent('t7', 'navn')).toBe(false);
			expect(calls.some((call) => call.method === 'terminal.send')).toBe(false);
			expect(notices[0]).toContain('Run /rename navn in the terminal instead');
		});

		it('types nothing while the agent works', async () => {
			const { host, calls, notices } = tui(claude({ status: { app: 'claude-code', state: 'working' } }), CLAUDE_EMPTY);
			expect(await new HcActions(host, () => null).renameAgent('t7', 'navn')).toBe(false);
			expect(calls.map((call) => call.method)).toEqual(['terminal.get']);
			expect(notices[0]).toContain('working');
		});

		it('types nothing into a TUI that never reported its state', async () => {
			const { host, calls } = tui(claude({ status: null }), CLAUDE_EMPTY);
			expect(await new HcActions(host, () => null).renameAgent('t7', 'navn')).toBe(false);
			expect(calls.some((call) => call.method === 'terminal.send')).toBe(false);
		});

		it('types /rename into a plain Codex TUI showing its suggestion, without if when it said done', async () => {
			const { host, calls, notices } = tui(codex({ status: { app: 'codex', state: 'done' } }), CODEX_EMPTY, 'navn | work space');
			expect(await new HcActions(host, () => null).renameAgent('t7', 'navn')).toBe(true);
			expect(calls.find((call) => call.method === 'terminal.send')?.params).toEqual({ terminal: 't7', text: '/rename navn' });
			expect(notices).toEqual([]);
		});

		it('types nothing into a Codex composer with a draft', async () => {
			const { host, calls } = tui(codex(), CODEX_DRAFT);
			expect(await new HcActions(host, () => null).renameAgent('t7', 'navn')).toBe(false);
			expect(calls.some((call) => call.method === 'terminal.send')).toBe(false);
		});

		it('says so when the title does not follow', async () => {
			const { host, notices } = tui(codex(), CODEX_EMPTY);
			expect(await new HcActions(host, () => null).renameAgent('t7', 'navn')).toBe(true);
			expect(notices).toEqual(['Gjetr: sent /rename navn to the agent; its title has not changed yet.']);
		});

		it('renames no other agent', async () => {
			const { host, calls } = tui(claude({ status: { app: 'pi', state: 'idle' } }), CLAUDE_EMPTY);
			expect(await new HcActions(host, () => null).renameAgent('t7', 'navn')).toBe(false);
			expect(calls.map((call) => call.method)).toEqual(['terminal.get']);
		});

		it('asks a managed Codex agent through its own access, and a stream face through the controlled one', async () => {
			const { host, calls } = actionHost(() => ({}));
			const asked: string[] = [];
			const managed = {
				start: () => Promise.reject(new Error('no')),
				renameAgent: (address: string, name: string) => (address === 't9' ? (asked.push(`thread ${name}`), Promise.resolve(null)) : null),
			};
			const stream = {
				address: 't8',
				name: 'hvelv-4',
				argv: [],
				cwd: '/v',
				state: 'live',
				labels: { 'gjetr.stream': '344e3f73-7376-48ae-9ae1-b619713fe49d' },
				foreground: null,
				status: { state: 'idle', app: 'claude-code' },
				reported: true,
				turn: 1,
				title: '',
				parent: null,
			};
			const controlled = {
				session: () => null,
				mode: () => null,
				stop: () => Promise.resolve(false),
				rename: (address: string, name: string) => (asked.push(`stream ${address} ${name}`), Promise.resolve(null)),
			};
			const actions = new HcActions(host, () => ({ space: null, terminal: (address) => (address === 't8' ? stream : undefined) }), () => controlled, () => managed);
			expect(await actions.renameAgent('t9', 'a')).toBe(true);
			expect(await actions.renameAgent('t8', 'b')).toBe(true);
			expect(asked).toEqual(['thread a', 'stream t8 b']);
			expect(calls).toEqual([]);
		});

		it('refuses a stream face mid-turn, where the message would join the turn', async () => {
			const { host, notices } = actionHost(() => ({}));
			const stream = parseTerminal({ address: 't8', labels: { 'gjetr.stream': '344e3f73-7376-48ae-9ae1-b619713fe49d' }, status: { state: 'working', app: 'claude-code' } });
			let asked = false;
			const controlled = { session: () => null, mode: () => null, stop: () => Promise.resolve(false), rename: () => ((asked = true), Promise.resolve(null)) };
			const actions = new HcActions(host, () => ({ space: null, terminal: () => stream ?? undefined }), () => controlled);
			expect(await actions.renameAgent('t8', 'b')).toBe(false);
			expect(asked).toBe(false);
			expect(notices[0]).toContain('working');
		});
	});

	it('sends prompts with terminal.send and keys with terminal.keys in hc’s names', async () => {
		const calls: Recorded[] = [];
		const client = {
			request: <T,>(method: string, params: unknown) => {
				calls.push({ method, params: params as Record<string, unknown> });
				return Promise.resolve({} as T);
			},
		};
		await hcPromptSender(() => client).send('t2', 'line one\nline two');
		await hcKeySender(() => client).sendKeys('t2', ['Down', 'Enter', 'C-c', 'Escape', 'y']);
		expect(calls).toEqual([
			{ method: 'terminal.send', params: { terminal: 't2', text: 'line one\nline two' } },
			{ method: 'terminal.keys', params: { terminal: 't2', keys: ['down', 'enter', 'ctrl+c', 'esc', 'y'] } },
		]);
		await expect(hcPromptSender(() => null).send('t2', 'x')).rejects.toThrow('Not connected');
		expect(hcKeyName('M-x')).toBe('alt+x');
	});

	it('keeps names hc accepts and launches through the user’s shell', () => {
		expect(hcTerminalName('t12')).toBe('a-t12');
		expect(hcTerminalName('notes')).toBe('notes');
		expect(agentLaunchLine('cursor')).toContain("-ic 'cursor-agent; exec");
		expect(() => agentLaunchLine('rm -rf /')).toThrow();
	});

	it('connects to a Windows SSH host without sh when the remote binary is a Windows program', () => {
		expect(remoteConnectCommand('hc.exe')).toBe('hc.exe connect');
		expect(remoteConnectCommand('C:\\Users\\me\\AppData\\Local\\Programs\\herdr-core\\hc.exe')).toBe(
			'C:\\Users\\me\\AppData\\Local\\Programs\\herdr-core\\hc.exe connect',
		);
		expect(remoteConnectCommand('C:\\Program Files\\hc\\hc.exe')).toBe('"C:\\Program Files\\hc\\hc.exe" connect');
		expect(() => remoteConnectCommand('C:\\x&calc\\hc.exe')).toThrow();
		// Anything else keeps the POSIX script.
		expect(remoteConnectCommand('')).toMatch(/^sh -c /);
		expect(remoteConnectCommand('~/.local/bin/hc')).toMatch(/^sh -c /);
	});

	it('launches through PowerShell on a Windows core, every word quoted', () => {
		expect(windowsAgentArgv('cursor')).toEqual([
			'powershell.exe',
			'-NoLogo',
			'-NoExit',
			'-ExecutionPolicy',
			'Bypass',
			'-Command',
			`${WINDOWS_PATH_PREFIX} & 'cursor-agent'`,
		]);
		expect(windowsAgentArgv('cursor').join(' ')).not.toContain('"');
		expect(windowsAgentArgv('claude', ['--resume', 'abc-1'], '~/bin/my-claude').at(-1)).toBe(
			`${WINDOWS_PATH_PREFIX} & (Join-Path $HOME 'bin/my-claude') '--resume' 'abc-1'`,
		);
		expect(() => windowsAgentArgv('claude', ["x'; rm"])).toThrow();
		expect(() => windowsAgentArgv('rm -rf /')).toThrow();
	});

	it('launches a custom Windows program path on a Windows core, quoted literally (review F2)', () => {
		const head = (argv: string[]): string => (argv.at(-1) ?? '').slice(WINDOWS_PATH_PREFIX.length);
		expect(head(windowsAgentArgv('codex', [], 'C:\\Tools\\agent.exe'))).toBe(" & 'C:\\Tools\\agent.exe'");
		expect(head(windowsAgentArgv('codex', [], 'C:/Tools/agent.exe'))).toBe(" & 'C:/Tools/agent.exe'");
		expect(head(windowsAgentArgv('codex', ['--yolo'], 'C:\\Program Files (x86)\\My Agent\\agent.cmd'))).toBe(
			" & 'C:\\Program Files (x86)\\My Agent\\agent.cmd' '--yolo'",
		);
		expect(head(windowsAgentArgv('codex', [], '~\\bin\\agent.exe'))).toBe(" & (Join-Path $HOME 'bin\\agent.exe')");
		// Still nothing PowerShell would read inside single quotes, or as an option.
		for (const bad of ["C:\\it's\\a.exe", 'C:\\a\u2019b.exe', 'C:\\$x\\a.exe', 'C:\\a`b.exe', 'C:\\a;b.exe', '-C:\\a.exe', '-x\\a.exe', 'C:\\a"b.exe']) {
			expect(() => windowsAgentArgv('codex', [], bad)).toThrow();
		}
		// The POSIX launch line keeps its own rules: no Windows path, no space.
		expect(() => agentLaunchLine('codex', [], 'C:\\Tools\\agent.exe')).toThrow();
		expect(() => agentLaunchLine('codex', [], '/opt/my agent/agent')).toThrow();
	});

	it('asks a core whether it runs on Windows with one cmd-or-sh line', async () => {
		const asked: unknown[] = [];
		const answer = (stdout: string) => async <T,>(method: string, params: unknown): Promise<T> => {
			asked.push({ method, params });
			return { stdout: btoa(stdout) } as T;
		};
		expect(await hcCoreIsWindows(answer('Windows_NT\r\n'))).toBe(true);
		expect(await hcCoreIsWindows(answer('%OS%\n'))).toBe(false);
		expect(asked[0]).toEqual({ method: 'machine.exec', params: { line: 'echo %OS%', timeout: 5 } });
		expect(await hcCoreIsWindows(async () => Promise.reject(new Error('unknown method')))).toBe(false);
	});

	it('keeps a core’s answer on Windows for the connection, and asks again after none', async () => {
		const scope = {};
		const replies: (() => Promise<unknown>)[] = [
			() => Promise.reject(new Error('herdr-core connection closed')),
			() => Promise.resolve({ stdout: btoa('Windows_NT\r\n') }),
		];
		let asked = 0;
		const send = <T,>(): Promise<T> => (replies[asked++] ?? (() => Promise.reject(new Error('asked once too often'))))() as Promise<T>;
		// The connection dropped during the check: not Windows for now, and not kept.
		expect(await primeCoreIsWindows(scope, send)).toBe(false);
		expect(await primeCoreIsWindows(scope, send)).toBe(true);
		expect(await primeCoreIsWindows(scope, send)).toBe(true);
		expect(asked).toBe(2);
		// An error from the core is its answer: kept.
		const other = {};
		let refused = 0;
		const refuse = <T,>(): Promise<T> => {
			refused++;
			return Promise.reject(new HcError('machine.exec', { code: -32601, message: 'unknown method', data: { kind: 'unknown_method' } }));
		};
		expect(await primeCoreIsWindows(other, refuse)).toBe(false);
		expect(await primeCoreIsWindows(other, refuse)).toBe(false);
		expect(refused).toBe(1);
	});
});
