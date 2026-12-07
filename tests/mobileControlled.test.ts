/**
 * A controlled Claude agent (ADR-0021) in the phone's native view (#216
 * review): the desktop's controller runs on the phone over the connection's
 * terminal link, so prompts, Stop, answers and pickers go by protocol, and
 * nothing is ever typed into the agent's terminal, a shell left there after
 * a rapid loss included. The link is the real one over a fake `hc connect`;
 * the relay is only its transport, so it is not in the picture.
 */
import { describe, expect, it } from 'vitest';
import { FrameKind } from '../src/hc/frames';
import { HcScope } from '../src/hc/scope';
import type { HcEvent } from '../src/hc/streams';
import { HcTerminalLink } from '../src/hc/terminalLink';
import { CONTROLLED_READY_MS } from '../src/hc/controlledAgents';
import { NATIVE_NO_LABEL_REASON } from '../src/hc/sessionWatcher';
import type { HcClientState } from '../src/hc/client';
import { connectionNative, connectionSenders } from '../src/mobile/nativeSurface';
import { SESSION_LABEL_KEY } from '../src/sessionHook/label';
import { fakeSpawner, manualTimers, settle, type FakeCore } from './fixtures/fakeHc';
import { HcActions } from '../src/hc/actions';
import { mobileActionHost, mobileSettings } from '../src/mobile/agentMenus';
import type { MobileConnection } from '../src/mobile/connection';
import { controlledClaudeProfile, launchOf } from '../src/agents/catalog';
import { claudeWrapperArgv } from '../src/claude/streamWrapper';
import type { RuntimeConfig } from '../src/runtimes';

const SESSION = '11111111-2222-4333-8444-555555555555';
const CWD = '/home/lasse/hvelv/notes';
const PATH = `/home/lasse/.claude/projects/-home-lasse-hvelv-notes/${SESSION}.jsonl`;
const ESC = '\x1b';
const IDLE = `${ESC}]7501;state=idle:app=claude-code${ESC}\\${ESC}]7501;state=idle:id=gjetr:app=gjetr-stream${ESC}\\`;
/** The stream wrapper's own 7501 record, as hc lists it. */
const WRAPPER = { gjetr: { state: 'idle', app: 'gjetr-stream' } };
/** A paint as hc writes it: CAN, the screen, the end marker, then the wrapper's status record. */
const PAINT = `\x18${ESC}[H${ESC}[2J${ESC}[1;1H${ESC}[?9001l${IDLE}`;

function controlled(address: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		address,
		cwd: CWD,
		state: 'live',
		labels: { 'gjetr.stream': SESSION, 'gjetr.stream.view': 'stream' },
		foreground: { pid: 100, name: 'sh', argv: ['sh'], cwd: CWD },
		status: { state: 'idle', app: 'claude-code' },
		// A shell in the wrapper's place (no status) has no record of the wrapper's either.
		...(extra.status === null ? {} : { records: WRAPPER }),
		reported: true,
		turn: 0,
		title: '',
		...extra,
	};
}

function tui(address: string): Record<string, unknown> {
	return {
		address,
		cwd: CWD,
		state: 'live',
		labels: { [SESSION_LABEL_KEY]: JSON.stringify({ v: 1, session: SESSION, pid: 4242, transcript: PATH }) },
		foreground: { pid: 4242, name: 'claude', argv: ['claude'], cwd: CWD },
		status: { state: 'idle', app: 'claude-code' },
		reported: true,
		turn: 0,
		title: '',
	};
}

/** What the host's `machine.exec` answers for where a cwd's sessions are; null fails it, as a core with no sh. */
type Place = { realCwd: string; configDir: string } | null;

function rig(records: Record<string, unknown>[], place: Place = null) {
	const scope = new HcScope({ space: '', vaultPath: '/home/lasse/hvelv', vaultName: 'hvelv', remoteVaultPath: '/home/lasse/hvelv' });
	scope.setSpaces([]);
	scope.reset(10, records);
	let seq = 10;
	const ingest = (type: string, address: string, data: unknown): void => {
		const event: HcEvent = { seq: ++seq, type, terminal: address, data };
		scope.ingest(event);
	};
	const calls: { method: string; params: Record<string, unknown> }[] = [];
	const client = {
		state: 'connected' as HcClientState,
		on: (): (() => void) => () => undefined,
		request: <T,>(method: string, params: unknown): Promise<T> => {
			calls.push({ method, params: params as Record<string, unknown> });
			if (method === 'machine.exec') {
				if (!place) return Promise.reject(new Error('cannot start sh: program not found'));
				const stdout = Buffer.from(`${place.realCwd}\n${place.configDir}\n`).toString('base64');
				return Promise.resolve({ code: 0, stdout, stderr: '', truncated: false, timed_out: false } as T);
			}
			if (method === 'terminal.run') {
				const run = params as { name: string; labels: Record<string, string> };
				return Promise.resolve({ address: 't5', name: run.name, state: 'live', labels: run.labels } as T);
			}
			return Promise.resolve(null as T);
		},
	};
	const attaches: { core: FakeCore; channel: number; terminal: unknown }[] = [];
	const { spawn } = fakeSpawner((core) => {
		let channel = 0;
		core.handlers.set('terminal.read', () => ({ text: '', complete: true, how: 'history' }));
		core.handlers.set('terminal.attach', (params, c, id) => {
			channel += 10;
			attaches.push({ core: c, channel, terminal: params.terminal });
			const reply = c.rpcFrame({
				jsonrpc: '2.0',
				id,
				result: { channel, automatic_input: true, resize_notifications: false, terminal: { address: params.terminal } },
			});
			return Buffer.concat([reply, c.frame(channel, FrameKind.Data, PAINT)]);
		});
	});
	const { timers, fire } = manualTimers();
	const link = new HcTerminalLink({ argv: ['relay', 'wss://relay.example/x'], spawn, timers });
	const native = connectionNative(
		{ client, scope, link: () => link },
		{ set: (callback, ms) => timers.setTimeout(callback, ms), clear: (handle) => timers.clearTimeout(handle) },
	);
	const senders = connectionSenders(() => client, native, 'device-relay');
	const written = (): string[] =>
		attaches.flatMap(({ core, channel }) => core.sent(channel, FrameKind.AutomaticInput).map((frame) => frame.payload.toString('utf8')));
	const typed = (): string[] => calls.filter((call) => /^terminal\.(send|keys|put)$/.test(call.method)).map((call) => call.method);
	return { scope, client, ingest, native, senders, attaches, written, typed, calls, fire };
}

const flush = async (): Promise<void> => {
	for (let i = 0; i < 6; i++) await settle();
};

describe('a controlled agent on the phone', () => {
	it('is driven by protocol over the terminal link, and never typed into', async () => {
		const t = rig([controlled('t1'), tui('t2')]);
		expect(t.native.watcher.snapshot('t1')).toMatchObject({ agent: 'claude', agentSession: SESSION, answeredByProtocol: true });
		expect(t.native.watcher.glance?.('t1')?.answeredByProtocol).toBe(true);
		expect(t.native.watcher.snapshot('t2')?.answeredByProtocol).toBeUndefined();

		const sending = t.senders.sender.send('t1', 'ping');
		await flush();
		await sending;
		expect(t.attaches.map((attach) => attach.terminal)).toEqual(['t1']);
		const lines = t.written();
		expect(lines).toHaveLength(1);
		expect(lines[0]?.startsWith('\n{"type":"user"')).toBe(true);
		expect(t.typed()).toEqual([]);

		// Stop is the interrupt request, never Esc.
		expect(t.senders.sender.canInterrupt?.('t1')).toBe(true);
		await t.senders.sender.interrupt?.('t1');
		expect(t.written()[1]).toMatch(/"subtype":"interrupt"/);
		// No key, no screen answer, no screen picker.
		await expect(t.senders.keySender.sendKeys('t1', ['Escape'])).rejects.toThrow(/runs controlled/);
		expect(t.senders.screen('t1')).toBeNull();
		expect(t.senders.sessionSettings('t1')?.scopes).toEqual(['session']);
		expect(t.senders.contextUsage('t1')).not.toBeNull();
		expect(t.senders.contextUsage('t2')).toBeNull();
		expect(t.typed()).toEqual([]);
	});

	it("answers the waiting card with control_response through the connection's responder", async () => {
		const t = rig([controlled('t1')]);
		const sending = t.senders.sender.send('t1', 'ping');
		await flush();
		await sending;
		const agent = t.native.controlled?.get('t1');
		expect(agent).toBeTruthy();
		await expect(t.senders.responder.respond('t1', 'r-none', { type: 'allow' })).rejects.toThrow(/no longer waiting/);
	});

	it('shows the conversation where the host or the hook names it: this device has no home for it', async () => {
		// No hook labels a controlled terminal on a POSIX host: the host says where its sessions are.
		const asked = rig([controlled('t1')], { realCwd: CWD, configDir: '/home/lasse/.claude' });
		asked.native.watcher.unavailable?.('t1');
		await flush();
		expect(asked.native.watcher.unavailable?.('t1')).toBeNull();
		expect(asked.native.watcher.snapshot('t1')?.transcriptPath).toBe(PATH);
		expect(asked.calls.find((call) => call.method === 'machine.exec')?.params.argv).toEqual(expect.arrayContaining(['sh', CWD]));
		// A host that cannot tell (no sh) leaves only the hook's label.
		const t = rig([controlled('t1')]);
		t.native.watcher.unavailable?.('t1');
		await flush();
		expect(t.native.watcher.unavailable?.('t1')).toBe(NATIVE_NO_LABEL_REASON);
		const labelled = rig([
			controlled('t1', {
				labels: {
					'gjetr.stream': SESSION,
					[SESSION_LABEL_KEY]: JSON.stringify({ v: 1, session: SESSION, pid: 777, transcript: PATH }),
				},
			}),
		]);
		expect(labelled.native.watcher.unavailable?.('t1')).toBeNull();
		expect(labelled.native.watcher.snapshot('t1')?.transcriptPath).toBe(PATH);
	});

	it('types nothing into a shell left in its terminal after a rapid loss', async () => {
		const shell = controlled('t1', { status: null, foreground: { pid: 300, name: 'bash', argv: ['bash'], cwd: CWD } });
		const t = rig([shell]);
		const sending = t.senders.sender.send('t1', 'echo $(touch /tmp/x)').catch((error: unknown) => error);
		await flush();
		t.fire(CONTROLLED_READY_MS);
		const error = await sending;
		expect(String(error)).toMatch(/not attached/);
		expect(t.attaches).toEqual([]);
		expect(t.typed()).toEqual([]);
	});

	it('waits for a terminal started a moment ago, then prompts it by protocol', async () => {
		const t = rig([]);
		const sending = t.senders.sender.send('t3', 'hello');
		await flush();
		expect(t.attaches).toEqual([]);
		// The core lists it, then the wrapper reports.
		t.ingest('created', 't3', controlled('t3', { status: null }));
		await flush();
		expect(t.attaches).toEqual([]);
		t.ingest('status', 't3', { status: { state: 'idle', app: 'claude-code' }, records: WRAPPER, reported: true });
		await flush();
		await sending;
		expect(t.written()[0]?.startsWith('\n{"type":"user"')).toBe(true);
		expect(t.typed()).toEqual([]);
	});

	it('started from the phone, opens in the native view and is driven by protocol', async () => {
		const t = rig([]);
		t.scope.coreVersion = '0.1.23';
		const runtime: RuntimeConfig = {
			id: 'device-relay',
			name: 'herdr-core',
			kind: 'herdr-core',
			target: 'ssh',
			host: '',
			binary: '',
			socketPath: '',
			remoteVaultPath: '/home/lasse/hvelv',
			workspace: '',
		};
		const connection = { runtime, scope: t.scope, client: t.client, state: 'connected' } as unknown as MobileConnection;
		const opened: { paneId: string; surface?: string }[] = [];
		const host = mobileActionHost(connection, {
			settings: () => mobileSettings({ agentNamePattern: '{folder}' }),
			vaultName: () => 'hvelv',
			notice: () => undefined,
			openAgent: (paneId, surface) => {
				opened.push(surface ? { paneId, surface } : { paneId });
				return Promise.resolve();
			},
			closeTabs: () => undefined,
		});
		const started = await new HcActions(host, () => t.scope).startAgentHere(CWD, launchOf(controlledClaudeProfile()));
		const run = t.calls.find((call) => call.method === 'terminal.run')?.params ?? {};
		const labels = run.labels as Record<string, string>;
		const session = labels['gjetr.stream'] ?? '';
		expect(started).toEqual({ paneId: 't5', name: 'notes', kind: 'claude', sessionId: session });
		expect(run).toEqual({
			argv: claudeWrapperArgv({ binary: 'claude', sessionId: session, resume: false, permissionMode: 'manual', resumeReport: true }),
			keep: true,
			cwd: CWD,
			name: 'notes',
			labels: {
				'herdr.seen': '0',
				'obsidian-herdr.agent': 'claude',
				'gjetr.stream': session,
				'gjetr.stream.view': 'stream',
				'gjetr.stream.mode': 'manual',
			},
		});
		expect(opened).toEqual([{ paneId: 't5', surface: 'native' }]);

		// The core lists it as the phone labelled it; the wrapper reports idle.
		t.ingest('created', 't5', controlled('t5', { labels, status: null }));
		t.ingest('status', 't5', { status: { state: 'idle', app: 'claude-code' }, records: WRAPPER, reported: true });
		await flush();
		expect(t.scope.get('t5')?.controlled).toMatchObject({ sessionId: session, view: 'stream' });
		expect(t.native.watcher.snapshot('t5')).toMatchObject({ agent: 'claude', agentSession: session, answeredByProtocol: true });
		const sending = t.senders.sender.send('t5', 'hello');
		await flush();
		await sending;
		expect(t.attaches.map((attach) => attach.terminal)).toEqual(['t5']);
		expect(t.written()[0]?.startsWith('\n{"type":"user"')).toBe(true);
		expect(t.typed()).toEqual([]);
	});
});
