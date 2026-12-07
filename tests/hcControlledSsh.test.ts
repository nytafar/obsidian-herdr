/**
 * Controlled Claude (ADR-0021) on a herdr-core reached over SSH, through the
 * real herdr-core kind: its client and terminal link dialled as `ssh -T …`,
 * its watcher, transcript source, senders and actions. Only the core is
 * fake; `machine.exec` runs its script for real here, as the remote would.
 *
 * The stream wrapper takes Claude off the terminal's tty (`setsid`), so the
 * Claude session hook, which labels only the terminal's foreground Claude,
 * never labels a controlled terminal: on another machine the transcript is
 * found on the core's machine from the terminal's cwd and session instead.
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectionCoordinator, endpointOf, type Connection } from '../src/connection';
import type { ActionHost } from '../src/actions';
import type { HcClient, HcTimers } from '../src/hc/client';
import { FrameKind } from '../src/hc/frames';
import { LABEL_STREAM, LABEL_STREAM_MODE, LABEL_STREAM_VIEW } from '../src/hc/model';
import type { HcScope } from '../src/hc/scope';
import { NATIVE_NO_LABEL_REASON } from '../src/hc/sessionWatcher';
import { encodeProjectDir } from '../src/agents/claude/paths';
import { createHerdrCoreKind } from '../src/runtime/herdrCoreKind';
import { newRuntime, type RuntimeConfig } from '../src/runtimes';
import { DEFAULT_SETTINGS } from '../src/settings';
import { SessionModelRegistry } from '../src/native/sessionModel';
import { SESSION_LABEL_KEY } from '../src/sessionHook/label';
import { fakeSpawner, fileLines, HELLO_RESULT, machineExec, RpcError, settle, type FakeCore } from './fixtures/fakeHc';

const SESSION = '11111111-2222-4333-8444-555555555555';
const WRAPPER = { gjetr: { state: 'idle', app: 'gjetr-stream' } };
const ESC = '\x1b';
const PAINT = `\x18${ESC}[H${ESC}[2J${ESC}[1;1H${ESC}[?9001l${ESC}]7501;state=idle:id=gjetr:app=gjetr-stream${ESC}\\`;

let root = '';
/** The terminal's cwd as hc reports it: the vault through a symlink, as `~/hvelv` may be. */
let cwd = '';
/** Claude's configuration folder on the "remote" (`CLAUDE_CONFIG_DIR`). */
let configDir = '';
/** Where Claude keeps the session: under its config, by the cwd's real path. */
let expected = '';

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'oh-ctl-ssh-'));
	mkdirSync(join(root, 'real', 'vault'), { recursive: true });
	symlinkSync(join(root, 'real', 'vault'), join(root, 'vault'));
	cwd = join(root, 'vault');
	configDir = join(root, 'claude-config');
	expected = `${configDir}/projects/${encodeProjectDir(realpathSync(cwd))}/${SESSION}.jsonl`;
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

function controlledRecord(address: string, labels: Record<string, string> = {}): Record<string, unknown> {
	return {
		address,
		name: `oh-test-${address}`,
		argv: ['sh', '-c', 'eval "$1"', 'gjetr-claude'],
		cwd,
		state: 'live',
		labels: { [LABEL_STREAM]: SESSION, [LABEL_STREAM_VIEW]: 'stream', [LABEL_STREAM_MODE]: 'manual', ...labels },
		foreground: { name: 'sh', argv: ['sh'], cwd, pid: 100 },
		status: { state: 'idle', app: 'claude-code' },
		records: WRAPPER,
		reported: true,
		turn: 0,
		title: '',
	};
}

function transcript(prompt: string, answer: string): string {
	return [
		`{"type":"user","message":{"role":"user","content":${JSON.stringify(prompt)}},"uuid":"u1","sessionId":"${SESSION}"}`,
		`{"type":"assistant","message":{"id":"m1","role":"assistant","content":[{"type":"text","text":${JSON.stringify(answer)}}]},"uuid":"a1","sessionId":"${SESSION}"}`,
		'',
	].join('\n');
}

/** The real herdr-core kind on an SSH runtime, over fake cores: the runtime's line and its terminal link. */
async function sshKind(records: Record<string, unknown>[], files: Map<string, string>) {
	// Fired by hand: the transcript tail reads a kicked file after its quiet period.
	const pending = new Map<number, { callback: () => void; ms: number }>();
	let nextTimer = 1;
	const timers: HcTimers = {
		set: (callback, ms) => {
			pending.set(nextTimer, { callback, ms });
			return nextTimer++;
		},
		clear: (handle) => {
			pending.delete(handle as number);
		},
	};
	const fire = (ms: number): void => {
		for (const [id, entry] of [...pending]) {
			if (entry.ms !== ms) continue;
			pending.delete(id);
			entry.callback();
		}
	};
	const attaches: { core: FakeCore; channel: number }[] = [];
	let seq = 10;
	const { spawn, cores } = fakeSpawner((core) => {
		let channel = 0;
		core.handlers.set('hello', () => ({ ...HELLO_RESULT, version: '0.1.23' }));
		core.handlers.set('events.subscribe', () => ({ seq, channel: 1, terminals: records }));
		core.handlers.set('doc.get', () => ({ value: { spaces: [] }, version: 1 }));
		const exec = machineExec({ CLAUDE_CONFIG_DIR: configDir });
		// `line` is the Windows check (`echo %OS%`), which sh answers as it reads.
		core.handlers.set('machine.exec', (params, c, id) =>
			typeof params.line === 'string'
				? { code: 0, stdout: Buffer.from('%OS%\n').toString('base64'), stderr: '', truncated: false, timed_out: false }
				: exec(params, c, id),
		);
		core.handlers.set('file.read', (params) => fileLines(files, params));
		core.handlers.set('terminal.read', () => ({
			text: `{"type":"gjetr_wrapper","event":"start","session_id":"${SESSION}"}`,
			complete: true,
			how: 'history',
		}));
		core.handlers.set('terminal.attach', (params, c, id) => {
			channel += 10;
			attaches.push({ core: c, channel });
			const reply = c.rpcFrame({
				jsonrpc: '2.0',
				id,
				result: { channel, automatic_input: true, resize_notifications: false, terminal: { address: params.terminal } },
			});
			return Buffer.concat([reply, c.frame(channel, FrameKind.Data, PAINT)]);
		});
		core.handlers.set('terminal.kill', () => null);
		core.handlers.set('terminal.rm', () => null);
		core.handlers.set('terminal.run', () => ({ address: 't9', name: 'oh-test-t9' }));
	});
	let connection: Connection<HcClient, HcScope> | null = null;
	const kind = createHerdrCoreKind({
		extraPath: () => '',
		spawnEnv: () => ({}),
		vaultPath: () => '/Users/lasse/Vaults/hvelv',
		vaultName: () => 'hvelv',
		onMismatch: () => undefined,
		currentScope: () => connection?.scope ?? null,
		spawn,
		timers,
	});
	const driver = kind.connection;
	if (!driver) throw new Error('driver');
	const runtime: RuntimeConfig = { ...newRuntime('herdr-core', 'ssh', [], () => 0.5), host: 'lasse@oma', remoteVaultPath: cwd };
	const coordinator = new ConnectionCoordinator({
		endpoint: () => endpointOf(runtime),
		driver: () => driver,
		notice: () => undefined,
		errorChanged: () => undefined,
		onReplaced: () => undefined,
		onPrimed: () => undefined,
	});
	await coordinator.connect();
	for (let i = 0; i < 4; i++) await settle();
	const current = coordinator.current;
	if (!current) throw new Error('not connected');
	connection = current;
	const line = cores[0] as FakeCore;
	const event = (type: string, address: string, data: unknown): void => {
		line.write(line.eventFrames(1, [{ method: 'event', params: { seq: ++seq, type, terminal: address, data } }]));
	};
	return { kind, connection: current, coordinator, cores, line, attaches, event, fire, endpoint: endpointOf(runtime), runtime };
}

function actionHost(rig: Awaited<ReturnType<typeof sshKind>>): { host: ActionHost; notices: string[] } {
	const notices: string[] = [];
	const request = <T,>(method: string, params: unknown): Promise<T> => rig.connection.client.request<T>(method, params);
	let now = 0;
	const host: ActionHost = {
		settings: () => ({ ...DEFAULT_SETTINGS, openTerminalAfterStart: false }),
		runtime: () => rig.runtime,
		workspaceId: () => null,
		request,
		connection: () => request,
		takenAgentNames: () => new Set(),
		agentPanes: () => [],
		vaultName: () => 'hvelv',
		notice: (message) => notices.push(message),
		openTerminal: () => Promise.resolve(),
		detachTerminalLeaves: () => undefined,
		retargetTerminalLeaves: () => undefined,
		forgetPane: () => undefined,
		sleep: () => {
			now += 100;
			return Promise.resolve();
		},
		now: () => now,
	};
	return { host, notices };
}

// The core's machine is POSIX (sh, symlinks); the test plays it on this one.
describe.skipIf(process.platform === 'win32')('controlled Claude on a herdr-core over SSH', () => {
	it('reaches the native view with no hook label, takes a prompt by protocol and shows the turn from the remote transcript', async () => {
		const files = new Map<string, string>();
		const rig = await sshKind([controlledRecord('t1')], files);
		// The runtime's own line is `ssh -T … lasse@oma …`.
		expect(rig.line.argv.slice(0, 2)).toEqual(['ssh', '-T']);
		expect(rig.line.argv).toContain('lasse@oma');
		const native = rig.kind.native;
		if (!native) throw new Error('native');
		const watcher = native.watcher(rig.connection);
		if (!watcher) throw new Error('watcher');
		const registry = new SessionModelRegistry({
			watcher: (id) => (id === rig.endpoint.id ? watcher : null),
			source: (id) => (id === rig.endpoint.id ? native.transcripts(rig.endpoint, rig.connection) : null),
			releaseGraceMs: 0,
		});
		const handle = registry.acquire(rig.endpoint.id, 't1');
		// What the tab reads to show the native view: no reason against it.
		await vi.waitFor(() => expect(watcher.unavailable?.('t1')).toBeNull());
		expect(watcher.snapshot('t1')?.transcriptPath).toBe(expected);
		await vi.waitFor(() => expect(handle.model.path).toBe(expected));

		// The prompt box sends by protocol over the runtime's terminal link, never as keys.
		const controls = rig.kind.controls(rig.endpoint, () => rig.connection.client);
		await controls.prompt.send('t1', 'ping');
		const { core, channel } = rig.attaches[0] as { core: FakeCore; channel: number };
		const written = core.sent(channel, FrameKind.AutomaticInput).map((frame) => frame.payload.toString('utf8'));
		expect(written.some((text) => text.startsWith('\n{"type":"user"') && text.includes('ping'))).toBe(true);
		expect(rig.line.calls.some((call) => call.method === 'terminal.send')).toBe(false);

		// Claude writes the turn on the remote; its end is a status event, which reads the file again.
		files.set(expected, transcript('ping', 'pong'));
		rig.event('status', 't1', { status: { state: 'done', app: 'claude-code' }, records: WRAPPER, reported: true });
		rig.fire(1000);
		await vi.waitFor(() => expect(handle.model.state.turns).toHaveLength(1));
		expect(JSON.stringify(handle.model.state.turns[0])).toContain('pong');
		expect(rig.line.calls.some((call) => call.method === 'file.read' && call.params.path === expected)).toBe(true);

		handle.release();
		await rig.kind.dispose?.();
		rig.coordinator.dispose();
	});

	it('still says why when the core cannot tell where the transcript is, until the hook names it', async () => {
		const files = new Map<string, string>();
		const rig = await sshKind([controlledRecord('t1')], files);
		// A core whose machine has no sh (Windows) answers the lookup with an error.
		rig.line.handlers.set('machine.exec', () => {
			throw new RpcError('spawn_failed', 'cannot start sh: program not found');
		});
		const native = rig.kind.native;
		if (!native) throw new Error('native');
		const watcher = native.watcher(rig.connection);
		if (!watcher) throw new Error('watcher');
		watcher.follow?.('t1');
		for (let i = 0; i < 6; i++) await settle();
		expect(watcher.unavailable?.('t1')).toBe(NATIVE_NO_LABEL_REASON);
		const labelled = JSON.stringify({ v: 1, session: SESSION, pid: 4242, transcript: 'C:/Users/me/.claude/projects/x/s.jsonl' });
		rig.event('labels', 't1', { labels: { ...(controlledRecord('t1').labels as Record<string, string>), [SESSION_LABEL_KEY]: labelled } });
		await vi.waitFor(() => expect(watcher.unavailable?.('t1')).toBeNull());
		expect(watcher.snapshot('t1')?.transcriptPath).toBe('C:/Users/me/.claude/projects/x/s.jsonl');
		await rig.kind.dispose?.();
		rig.coordinator.dispose();
	});
});

describe.skipIf(process.platform === 'win32')('the view switch of a controlled agent over SSH', () => {
	it('starts the TUI on the session with --session-id while Claude has written no transcript for it', async () => {
		const files = new Map<string, string>();
		const rig = await sshKind([controlledRecord('t1')], files);
		const { host } = actionHost(rig);
		const actions = rig.kind.createActions(host);
		expect(await actions.switchControlledView?.('t1', rig.endpoint.id, 'tui')).toBe('t9');
		const run = rig.line.calls.find((call) => call.method === 'terminal.run')?.params ?? {};
		expect(String(run.line)).toContain(`--session-id ${SESSION}`);
		expect(String(run.line)).not.toContain('--resume');
		await rig.kind.dispose?.();
		rig.coordinator.dispose();
	});

	it('resumes the session in the TUI once its transcript is there', async () => {
		const files = new Map<string, string>([[`${configDir}/projects/${encodeProjectDir(realpathSync(cwd))}/${SESSION}.jsonl`, transcript('ping', 'pong')]]);
		const rig = await sshKind([controlledRecord('t1')], files);
		const { host } = actionHost(rig);
		const actions = rig.kind.createActions(host);
		expect(await actions.switchControlledView?.('t1', rig.endpoint.id, 'tui')).toBe('t9');
		const run = rig.line.calls.find((call) => call.method === 'terminal.run')?.params ?? {};
		expect(String(run.line)).toContain(`--resume ${SESSION}`);
		await rig.kind.dispose?.();
		rig.coordinator.dispose();
	});

	it('goes back to the wrapper with --session-id when the TUI wrote no transcript either', async () => {
		const files = new Map<string, string>();
		const tui = controlledRecord('t1', { [LABEL_STREAM_VIEW]: 'tui' });
		const rig = await sshKind([{ ...tui, records: {}, status: { state: 'idle', app: 'claude-code' } }], files);
		const { host } = actionHost(rig);
		const actions = rig.kind.createActions(host);
		expect(await actions.switchControlledView?.('t1', rig.endpoint.id, 'stream')).toBe('t9');
		const argv = (rig.line.calls.find((call) => call.method === 'terminal.run')?.params.argv ?? []) as string[];
		expect(argv[7]).toBe('--session-id');
		expect(argv[8]).toBe(SESSION);
		await rig.kind.dispose?.();
		rig.coordinator.dispose();
	});
});
