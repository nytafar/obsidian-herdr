/**
 * Controlled Claude agents on herdr-core in the native view (ADR-0021,
 * #216): which terminals are controlled, the agents a connection attaches
 * to while a view follows them and lets go of after, the watcher laid over
 * hc's, the `agent.*` client the `claude` kind's senders speak to, and the
 * prompt box's per-pane routing.
 */

import { describe, expect, it, vi } from 'vitest';
import { ConnectionCoordinator, endpointOf, type Connection } from '../src/connection';
import type { HcClient, HcTimers } from '../src/hc/client';
import { FrameKind } from '../src/hc/frames';
import { createHerdrCoreKind } from '../src/runtime/herdrCoreKind';
import { newRuntime, type RuntimeConfig } from '../src/runtimes';
import { SessionModelRegistry } from '../src/native/sessionModel';
import {
	CONTROLLED_LINGER_MS,
	CONTROLLED_READY_MS,
	controlledClient,
	controlPrefix,
	HcControlledAgents,
	isControlledTerminal,
	wrapperReports,
} from '../src/hc/controlledAgents';
import { controlledSessionWatcher } from '../src/hc/controlledWatcher';
import { LABEL_STREAM, LABEL_STREAM_VIEW, parseTerminal, type HcTerminal } from '../src/hc/model';
import { HcScope } from '../src/hc/scope';
import { hcSessionWatcher, NATIVE_NO_LABEL_REASON } from '../src/hc/sessionWatcher';
import type { HcEvent } from '../src/hc/streams';
import type { HcTerminalLink } from '../src/hc/terminalLink';
import { protocolPromptSender, protocolResponder, protocolSessionSettings } from '../src/claude/nativeSenders';
import { controlledPromptSender } from '../src/hc/controlledSenders';
import { SESSION_LABEL_KEY } from '../src/sessionHook/label';
import type { PromptSender } from '../src/native/promptSender';
import { FakeControlledChild } from './fixtures/fakeControlledChild';
import { fakeSpawner, manualTimers, settle, type FakeCore } from './fixtures/fakeHc';

const SESSION = '11111111-2222-4333-8444-555555555555';
const CLEARED = '66666666-7777-4888-8999-aaaaaaaaaaaa';
const CWD = '/root/vault/notes';
const PATH = '/root/.claude/projects/-root-vault-notes/11111111-2222-4333-8444-555555555555.jsonl';

/** The stream wrapper's own 7501 record, as hc lists it. */
const WRAPPER = { gjetr: { state: 'idle', app: 'gjetr-stream' } };

/** A controlled terminal as hc reports it: the wrapper's `sh` in front, its status record, the stream label. */
function controlledRecord(address: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		address,
		name: `oh-test-${address}`,
		argv: ['sh', '-c', 'eval "$1"', 'gjetr-claude'],
		cwd: CWD,
		state: 'live',
		labels: { [LABEL_STREAM]: SESSION },
		foreground: { name: 'sh', argv: ['sh'], cwd: CWD, pid: 100 },
		status: { state: 'idle', app: 'claude-code' },
		// A shell in the wrapper's place (no status) has no record of the wrapper's either.
		...(extra.status === null ? {} : { records: WRAPPER }),
		reported: true,
		turn: 0,
		title: '',
		...extra,
	};
}

/** A Claude TUI pane with the hook's label. */
function tuiRecord(address: string): Record<string, unknown> {
	return {
		address,
		argv: ['claude'],
		cwd: CWD,
		state: 'live',
		labels: { [SESSION_LABEL_KEY]: JSON.stringify({ v: 1, session: CLEARED, pid: 4242, transcript: '/x.jsonl' }) },
		foreground: { name: 'claude', argv: ['claude'], cwd: CWD, pid: 4242 },
		status: { state: 'idle', app: 'claude-code' },
		reported: true,
		turn: 0,
		title: '',
	};
}

function canUse(id: string, tool: string, toolUseId: string, input: Record<string, unknown> = { command: 'ls' }): string {
	return JSON.stringify({
		type: 'control_request',
		request_id: id,
		request: { subtype: 'can_use_tool', tool_name: tool, input, tool_use_id: toolUseId, permission_suggestions: [] },
	});
}

function toolResult(toolUseId: string): string {
	return JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId }] } });
}

function setup(...records: Record<string, unknown>[]) {
	return setupWith({ localTranscripts: true }, ...records);
}

function setupWith(options: { localTranscripts: boolean; writeLabels?: (address: string, labels: Record<string, string>) => Promise<unknown> }, ...records: Record<string, unknown>[]) {
	const scope = new HcScope({ space: '', vaultPath: '/home/lasse/hvelv', vaultName: 'hvelv', remoteVaultPath: '/root/vault' });
	scope.setSpaces([]);
	scope.reset(10, records);
	let seq = 10;
	const send = (type: string, address: string, data: unknown): void => {
		const event: HcEvent = { seq: ++seq, type, terminal: address, data };
		scope.ingest(event);
	};
	const { timers, fire, pending } = manualTimers();
	const children = new Map<string, FakeControlledChild>();
	const attached: string[] = [];
	const agents = new HcControlledAgents({
		link: {} as HcTerminalLink,
		terminal: (address) => scope.terminal(address),
		onTerminals: (listener) => scope.onIngested((address) => listener(address)),
		timers,
		requestPrefix: 'oh-me0001',
		...(options.writeLabels ? { writeLabels: options.writeLabels } : {}),
		attach: (address, onResync) => {
			attached.push(address);
			const child = new FakeControlledChild(onResync);
			children.set(address, child);
			return child;
		},
	});
	const watcher = controlledSessionWatcher(hcSessionWatcher(scope), scope, agents, { localTranscripts: options.localTranscripts });
	const child = (address: string): FakeControlledChild => {
		const found = children.get(address);
		if (!found) throw new Error(`no child for ${address}`);
		return found;
	};
	return { scope, send, agents, watcher, child, attached, fire, pending };
}

describe('which terminals are controlled', () => {
	const record = (extra: Record<string, unknown> = {}): HcTerminal => parseTerminal(controlledRecord('t1', extra)) as HcTerminal;

	it('reads the stream label, and not on its TUI face or once finished', () => {
		expect(isControlledTerminal(record())).toBe(true);
		expect(isControlledTerminal(record({ labels: {} }))).toBe(false);
		expect(isControlledTerminal(record({ labels: { [LABEL_STREAM]: SESSION, [LABEL_STREAM_VIEW]: 'tui' } }))).toBe(false);
		expect(isControlledTerminal(record({ state: 'finished' }))).toBe(false);
	});

	it('attaches only while the wrapper reports: a shell in its place has no status', () => {
		expect(wrapperReports(record())).toBe(true);
		expect(wrapperReports(record({ status: null, records: {} }))).toBe(false);
		// Claude's status without the wrapper's own record: a TUI started in the shell left there.
		expect(wrapperReports(record({ records: {} }))).toBe(false);
	});

	it('gives each client its own request prefix', () => {
		expect(controlPrefix(() => 0)).toBe('oh-000000');
		expect(controlPrefix()).toMatch(/^oh-[0-9a-z]{6}$/);
	});
});

describe('the controlled watcher', () => {
	it('shows a controlled terminal natively, as Claude on its stream session, and leaves a TUI pane as it was', () => {
		const t = setup(controlledRecord('t1'), tuiRecord('t2'));
		expect(t.watcher.unavailable?.('t1')).toBeNull();
		expect(t.watcher.snapshot('t1')).toMatchObject({ paneId: 't1', agent: 'claude', agentSession: SESSION, agentStatus: 'idle', cwd: CWD });
		expect(t.watcher.snapshot('t1')?.transcriptPath).toBeUndefined();
		expect(t.watcher.snapshot('t2')).toMatchObject({ agentSession: CLEARED, transcriptPath: '/x.jsonl' });
		expect(t.watcher.glance?.('t1')).toMatchObject({ agent: 'claude', agentSession: SESSION });
		// Nothing attaches until a view follows.
		expect(t.attached).toEqual([]);
	});

	it("takes the hook label's transcript when it names the stream's session, whatever its pid", () => {
		const t = setup(
			controlledRecord('t1', {
				labels: {
					[LABEL_STREAM]: SESSION,
					[SESSION_LABEL_KEY]: JSON.stringify({ v: 1, session: SESSION, pid: 4343, transcript: PATH }),
				},
			}),
		);
		expect(t.watcher.snapshot('t1')).toMatchObject({ agentSession: SESSION, transcriptPath: PATH });
	});

	it('attaches while a view follows, shows the pending request as the card, and lets go after the linger', async () => {
		const t = setup(controlledRecord('t1'));
		const statuses: [string, string, string | undefined][] = [];
		t.watcher.onStatus((paneId, status, kind) => statuses.push([paneId, status, kind]));
		const release = t.watcher.follow?.('t1');
		expect(t.attached).toEqual(['t1']);
		await t.child('t1').tail([canUse('r1', 'Bash', 'tu1')]);
		const pane = t.watcher.snapshot('t1');
		expect(pane).toMatchObject({ agentStatus: 'blocked', blockKind: 'permission', request: { id: 'r1', toolName: 'Bash' } });
		expect(statuses).toEqual([['t1', 'blocked', 'permission']]);

		// Another client allowed it: Claude ran the call.
		t.child('t1').line(toolResult('tu1'));
		expect(t.watcher.snapshot('t1')?.request).toBeUndefined();
		expect(statuses.at(-1)).toEqual(['t1', 'idle', undefined]);

		release?.();
		expect(t.agents.get('t1')).not.toBeNull();
		t.fire(CONTROLLED_LINGER_MS);
		expect(t.agents.get('t1')).toBeNull();
		expect(t.child('t1').detached).toBe(true);
		// Let go of, never stopped, and nothing denied.
		expect(t.child('t1').ended).toBe(false);
		expect(t.child('t1').written).toEqual([]);
	});

	it('keeps the agent for a view opened again within the linger', () => {
		const t = setup(controlledRecord('t1'));
		t.watcher.follow?.('t1')?.();
		const again = t.watcher.follow?.('t1');
		t.fire(CONTROLLED_LINGER_MS);
		expect(t.attached).toEqual(['t1']);
		expect(t.agents.get('t1')).not.toBeNull();
		again?.();
	});

	it('reads the tail again when hc says the terminal left blocked while a request is held', async () => {
		const t = setup(controlledRecord('t1', { status: { state: 'blocked', app: 'claude-code', kind: 'permission' } }));
		t.watcher.follow?.('t1');
		await t.child('t1').tail([canUse('r1', 'Bash', 'tu1')]);
		t.send('status', 't1', { status: { state: 'blocked', app: 'claude-code', kind: 'permission' }, records: WRAPPER, reported: true });
		expect(t.child('t1').reads).toHaveLength(0);
		// The other client answered; hc saw the wrapper's report before this attach saw the line.
		t.send('status', 't1', { status: { state: 'working', app: 'claude-code' }, records: WRAPPER, reported: true });
		expect(t.child('t1').reads).toHaveLength(1);
		await t.child('t1').tail([canUse('r1', 'Bash', 'tu1'), toolResult('tu1')]);
		expect(t.watcher.snapshot('t1')).toMatchObject({ agentStatus: 'working' });
		expect(t.watcher.snapshot('t1')?.request).toBeUndefined();
	});

	it('follows a /clear: the stream names the session, and the view is told', async () => {
		const t = setup(controlledRecord('t1'));
		const sessions: string[] = [];
		t.watcher.onSession((_paneId, session) => sessions.push(session));
		t.watcher.follow?.('t1');
		await t.child('t1').tail([]);
		t.child('t1').line(JSON.stringify({ type: 'system', subtype: 'init', session_id: CLEARED, cwd: CWD, permissionMode: 'default', model: 'claude-haiku-5-5' }));
		expect(t.watcher.snapshot('t1')?.agentSession).toBe(CLEARED);
		expect(sessions).toEqual([CLEARED]);
		expect(t.watcher.snapshot('t1')?.sessionInfo).toMatchObject({ model: { id: 'claude-haiku-5-5' }, permissionMode: 'default' });
	});

	it('lets go when the terminal is switched to its TUI or finishes, and attaches nothing to a shell left in its place', async () => {
		const t = setup(controlledRecord('t1'));
		t.watcher.follow?.('t1');
		await settle();
		t.send('labels', 't1', { labels: { [LABEL_STREAM]: SESSION, [LABEL_STREAM_VIEW]: 'tui' } });
		expect(t.agents.get('t1')).toBeNull();
		expect(t.child('t1').detached).toBe(true);
		// Back to the stream, but hc cleared the status: a shell, not the wrapper.
		t.send('status', 't1', { status: null, reported: false });
		t.send('labels', 't1', { labels: { [LABEL_STREAM]: SESSION } });
		expect(t.attached).toEqual(['t1']);
		// The wrapper reports again: the view that still follows attaches.
		t.send('status', 't1', { status: { state: 'idle', app: 'claude-code' }, records: WRAPPER, reported: true });
		expect(t.attached).toEqual(['t1', 't1']);
		t.send('finished', 't1', {});
		expect(t.agents.get('t1')).toBeNull();
	});

	it('lets go of every agent, stopping none, when the connection is retired', () => {
		const t = setup(controlledRecord('t1'), controlledRecord('t2'));
		t.watcher.follow?.('t1');
		t.watcher.follow?.('t2');
		t.agents.dispose();
		expect(t.child('t1').detached && t.child('t2').detached).toBe(true);
		expect(t.child('t1').ended || t.child('t2').ended).toBe(false);
		expect(t.agents.hold('t1')).toBeNull();
	});
});

const ESC = '\x1b';
const BLOCKED_STATUS = `${ESC}]7501;state=blocked:kind=permission:app=claude-code${ESC}\\${ESC}]7501;state=idle:id=gjetr:app=gjetr-stream${ESC}\\`;
/** A paint as hc writes it: CAN, the screen, the end marker, then the status record. */
const PAINT = `\x18${ESC}[H${ESC}[2J${ESC}[1;1H${ESC}[?9001l${BLOCKED_STATUS}`;

/** The real herdr-core kind over a fake `hc connect`, its runtime connected; the link dials cores of its own. */
async function connectedKind(records: Record<string, unknown>[], tail: string[]) {
	const { timers } = hcClientTimers();
	const attaches: { core: FakeCore; channel: number }[] = [];
	const { spawn, cores } = fakeSpawner((core) => {
		let channel = 0;
		core.handlers.set('events.subscribe', () => ({ seq: 10, channel: 1, terminals: records }));
		core.handlers.set('doc.get', () => ({ value: { spaces: [] }, version: 1 }));
		core.handlers.set('terminal.read', () => ({ text: tail.join('\n'), complete: true, how: 'history' }));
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
	});
	const kind = createHerdrCoreKind({
		extraPath: () => '',
		spawnEnv: () => ({}),
		vaultPath: () => '/home/lasse/hvelv',
		vaultName: () => 'hvelv',
		onMismatch: () => undefined,
		currentScope: () => null,
		spawn,
		timers,
	});
	const driver = kind.connection;
	if (!driver) throw new Error('driver');
	const runtime: RuntimeConfig = { ...newRuntime('herdr-core', 'ssh', [], () => 0.5), host: 'asher', remoteVaultPath: '/root/vault' };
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
	const connection = coordinator.current as unknown as Connection<HcClient, HcScope>;
	return { kind, connection, coordinator, cores, attaches, endpoint: endpointOf(runtime) };
}

/** The HcClient's timers, never fired: nothing here waits on them. */
function hcClientTimers(): { timers: HcTimers } {
	return { timers: { set: () => 0, clear: () => undefined } };
}

describe('a controlled agent in the native view, through the herdr-core kind', () => {
	it('attaches while the model follows, shows the tail’s request as the card, answers it by protocol, and detaches on unload', async () => {
		const rig = await connectedKind([controlledRecord('t1', { status: { state: 'blocked', app: 'claude-code', kind: 'permission' } })], [
			JSON.stringify({ type: 'system', subtype: 'init', session_id: SESSION, cwd: CWD, permissionMode: 'default', model: 'claude-haiku-5-5' }),
			canUse('r1', 'Bash', 'tu1'),
		]);
		const native = rig.kind.native;
		if (!native) throw new Error('native');
		const registry = new SessionModelRegistry({
			watcher: (id) => (id === rig.endpoint.id ? native.watcher(rig.connection) : null),
			source: (id) => (id === rig.endpoint.id ? native.transcripts(rig.endpoint, rig.connection) : null),
			releaseGraceMs: 0,
		});
		const handle = registry.acquire(rig.endpoint.id, 't1');
		await vi.waitFor(() => expect(handle.model.request?.id).toBe('r1'));
		expect(handle.model.agentStatus).toBe('blocked');
		expect(handle.model.agentSession).toBe(SESSION);
		// The waiting card never reads this pane's screen (#216 review).
		expect(handle.model.answeredByProtocol).toBe(true);
		expect(handle.model.sessionInfo.model?.id).toBe('claude-haiku-5-5');
		expect(rig.attaches).toHaveLength(1);
		const { core, channel } = rig.attaches[0] as { core: FakeCore; channel: number };
		expect(core.calls.find((call) => call.method === 'terminal.attach')?.params).toMatchObject({ terminal: 't1', history: 0 });
		expect(core.calls.find((call) => call.method === 'terminal.attach')?.params.observe).toBeUndefined();

		// The card answers through the kind's responder, over the same connection's client.
		const client = () => rig.connection.client;
		await rig.kind.controls(rig.endpoint, client).responder?.respond('t1', 'r1', { type: 'allow' });
		const written = core.sent(channel, FrameKind.AutomaticInput).map((frame) => frame.payload.toString('utf8'));
		expect(written).toHaveLength(1);
		expect(written[0]?.startsWith('\n{"type":"control_response"')).toBe(true);
		expect(JSON.parse(written[0] ?? '')).toMatchObject({ response: { request_id: 'r1', response: { behavior: 'allow' } } });
		expect(handle.model.request).toBeNull();

		// The prompt box goes by protocol for this pane, with Stop; the screen is not typed into.
		const controls = rig.kind.controls(rig.endpoint, client);
		const sender = controls.prompt;
		expect(sender.canInterrupt?.('t1')).toBe(true);
		await sender.send('t1', 'ping');
		expect(core.calls.some((call) => call.method === 'terminal.send')).toBe(false);
		expect(controls.contextUsage?.('t1')).not.toBeNull();
		expect(controls.sessionSettings?.(null, 't1')?.scopes).toEqual(['session']);

		// Obsidian unloads: the attach is let go of, the terminal is never killed.
		await rig.kind.dispose?.();
		expect(core.calls.some((call) => call.method === 'terminal.kill')).toBe(false);
		handle.release();
		rig.coordinator.dispose();
	});
});

describe('the controlled client and senders', () => {
	it("speaks the claude kind's agent.* methods: prompt, respond, settings, interrupt", async () => {
		const t = setup(controlledRecord('t1'));
		const client = controlledClient(t.agents);
		const sender = protocolPromptSender(() => client);
		await sender.send('t1', 'ping');
		// The prompt attached on its own, and the agent lingers after it.
		expect(t.attached).toEqual(['t1']);
		expect(t.child('t1').sent()).toEqual([{ type: 'user', message: { role: 'user', content: 'ping' } }]);
		await t.child('t1').tail([canUse('r1', 'Bash', 'tu1')]);
		await protocolResponder(() => client).respond('t1', 'r1', { type: 'deny' });
		expect(t.child('t1').sent()[1]).toMatchObject({
			type: 'control_response',
			response: { request_id: 'r1', response: { behavior: 'deny' } },
		});
		await sender.interrupt('t1');
		expect((t.child('t1').sent()[2] as { request_id: string }).request_id).toMatch(/^oh-me0001-interrupt-/);
		const settings = protocolSessionSettings(() => client, () => Promise.resolve(null), 'A controlled agent');
		const model = settings.setModel('t1', 'sonnet', 'session');
		await settle();
		const id = (t.child('t1').sent()[3] as { request_id: string }).request_id;
		t.child('t1').line(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: id, response: { model: 'sonnet' } } }));
		await model;
		expect(t.agents.get('t1')?.info.model?.id).toBe('sonnet');
		t.fire(CONTROLLED_LINGER_MS);
		expect(t.agents.get('t1')).toBeNull();
	});

	it('sends a model picked before the first message ahead of that message, so the first turn runs on it (Lasse, 2026-12-07)', async () => {
		// A fresh agent: the wrapper reports idle, Claude has said nothing yet (no init).
		const t = setup(controlledRecord('t1'));
		expect(t.watcher.snapshot('t1')?.agentStatus).toBe('idle');
		const client = controlledClient(t.agents);
		const settings = protocolSessionSettings(() => client, () => Promise.resolve(null), 'A controlled agent');
		const model = settings.setModel('t1', 'sonnet', 'session');
		await settle();
		const set = t.child('t1').sent()[0] as { request_id: string; request: unknown };
		expect(set.request).toEqual({ subtype: 'set_model', model: 'sonnet' });
		t.child('t1').line(
			JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: set.request_id, response: { model: 'claude-sonnet-5-5' } } }),
		);
		await model;
		// The bar shows it from the answer, before any turn.
		expect(t.agents.get('t1')?.info.model?.id).toBe('claude-sonnet-5-5');
		await protocolPromptSender(() => client).send('t1', 'hello');
		expect(t.child('t1').sent()[1]).toEqual({ type: 'user', message: { role: 'user', content: 'hello' } });
		// The first turn's init names the model it runs on.
		t.child('t1').line(JSON.stringify({ type: 'system', subtype: 'init', session_id: SESSION, cwd: CWD, permissionMode: 'default', model: 'claude-sonnet-5-5' }));
		expect(t.agents.get('t1')?.info.model?.id).toBe('claude-sonnet-5-5');
	});

	it('refuses a terminal that is no controlled agent', async () => {
		const t = setup(tuiRecord('t2'));
		await expect(controlledClient(t.agents).request('agent.prompt', { target: 't2', text: 'x' })).rejects.toThrow(/not attached/);
		expect(t.attached).toEqual([]);
	});

	it("routes the prompt box per pane: a controlled agent's by protocol with Stop, the rest as before", async () => {
		const plainSent: string[] = [];
		const plain: PromptSender = {
			send: (paneId, text) => {
				plainSent.push(`${paneId}:${text}`);
				return Promise.resolve();
			},
			blocked: () => 'a picker is open',
		};
		const protocolSent: string[] = [];
		const protocol = {
			send: (paneId: string, text: string) => {
				protocolSent.push(`${paneId}:${text}`);
				return Promise.resolve();
			},
			imagesUnavailable: () => null,
			interrupt: () => Promise.resolve(),
		};
		const t = setup(controlledRecord('t1'), tuiRecord('t2'));
		const sender = controlledPromptSender(plain, protocol, () => t.agents);
		await sender.send('t1', 'a');
		await sender.send('t2', 'b');
		expect(protocolSent).toEqual(['t1:a']);
		expect(plainSent).toEqual(['t2:b']);
		expect(sender.canInterrupt?.('t1')).toBe(true);
		expect(sender.canInterrupt?.('t2')).toBe(false);
		await expect(sender.interrupt?.('t2')).rejects.toThrow();
		expect(sender.blocked?.('t1')).toBeNull();
		expect(sender.blocked?.('t2')).toBe('a picker is open');
		expect(sender.imagesUnavailable?.('t1')).toBeNull();
	});
});

describe('the controlled agents after the review of #216', () => {
	const initLine = (session: string, mode = 'default') =>
		JSON.stringify({ type: 'system', subtype: 'init', session_id: session, cwd: CWD, permissionMode: mode, model: 'claude-haiku-5-5' });

	it('renames with /rename as a stream-json message, and keeps the name the stream says on a label (agent-names)', async () => {
		const writes: { address: string; labels: Record<string, string> }[] = [];
		const t = setupWith(
			{
				localTranscripts: true,
				writeLabels: (address, labels) => {
					writes.push({ address, labels });
					return Promise.resolve(null);
				},
			},
			controlledRecord('t1'),
		);
		t.watcher.follow?.('t1');
		await t.child('t1').tail([]);
		expect(await t.agents.access().rename?.('t1', 'Plan the release')).toBeNull();
		expect(t.child('t1').sent()).toEqual([{ type: 'user', message: { role: 'user', content: '/rename Plan the release' } }]);
		t.child('t1').line(JSON.stringify({ type: 'system', subtype: 'session_title_changed', title: 'Plan the release', session_id: SESSION }));
		expect(writes.at(-1)).toEqual({ address: 't1', labels: { 'gjetr.session.name': 'Plan the release' } });
	});

	it('takes the old session’s name off the label when a /clear moves to a new session', async () => {
		const writes: { address: string; labels: Record<string, string> }[] = [];
		const t = setupWith(
			{
				localTranscripts: true,
				writeLabels: (address, labels) => {
					writes.push({ address, labels });
					return Promise.resolve(null);
				},
			},
			controlledRecord('t1', { labels: { [LABEL_STREAM]: SESSION, 'gjetr.session.name': 'Plan the release' } }),
		);
		t.watcher.follow?.('t1');
		await t.child('t1').tail([initLine(SESSION)]);
		expect(writes.some((write) => 'gjetr.session.name' in write.labels)).toBe(false);
		t.child('t1').line(initLine(CLEARED));
		expect(writes.at(-1)).toEqual({ address: 't1', labels: { [LABEL_STREAM]: CLEARED, 'gjetr.session.name': '' } });
	});

	it('keeps the stream label on the session a /clear moved to, and the mode label on the mode, once each', async () => {
		const writes: { address: string; labels: Record<string, string> }[] = [];
		const t = setupWith(
			{
				localTranscripts: true,
				writeLabels: (address, labels) => {
					writes.push({ address, labels });
					return Promise.resolve(null);
				},
			},
			controlledRecord('t1'),
		);
		t.watcher.follow?.('t1');
		await t.child('t1').tail([]);
		t.child('t1').line(initLine(CLEARED, 'acceptEdits'));
		expect(writes).toEqual([{ address: 't1', labels: { [LABEL_STREAM]: CLEARED, 'gjetr.stream.mode': 'acceptEdits' } }]);
		// The same again writes nothing; the core's echo of the labels settles it.
		t.child('t1').line(initLine(CLEARED, 'acceptEdits'));
		t.send('labels', 't1', { labels: { [LABEL_STREAM]: CLEARED, 'gjetr.stream.mode': 'acceptEdits' } });
		t.child('t1').line(initLine(CLEARED, 'acceptEdits'));
		expect(writes).toHaveLength(1);
		// Claude's `default` is the mode the plugin calls `manual`.
		t.child('t1').line(initLine(CLEARED, 'default'));
		expect(writes.at(-1)).toEqual({ address: 't1', labels: { 'gjetr.stream.mode': 'manual' } });
		// What the view switch reads.
		expect(t.agents.access().session('t1')).toBe(CLEARED);
		expect(t.agents.access().mode('t1')).toBe('default');
	});

	it("says why on another machine with no hook label for the session, and reads the hook's session before the start's", () => {
		const t = setupWith({ localTranscripts: false }, controlledRecord('t1'));
		expect(t.watcher.unavailable?.('t1')).toBe(NATIVE_NO_LABEL_REASON);
		// The hook labelled the session a /clear moved to: that one, with its path.
		const moved = setupWith(
			{ localTranscripts: false },
			controlledRecord('t1', {
				labels: { [LABEL_STREAM]: SESSION, [SESSION_LABEL_KEY]: JSON.stringify({ v: 1, session: CLEARED, pid: 9, transcript: '/root/c.jsonl' }) },
			}),
		);
		expect(moved.watcher.unavailable?.('t1')).toBeNull();
		expect(moved.watcher.snapshot('t1')).toMatchObject({ agentSession: CLEARED, transcriptPath: '/root/c.jsonl', answeredByProtocol: true });
	});

	it('tells the view when the label that makes it available arrives', () => {
		const t = setupWith({ localTranscripts: false }, controlledRecord('t1'));
		const told: string[] = [];
		t.watcher.onAvailability?.((paneId) => told.push(paneId));
		t.send('labels', 't1', { labels: { [LABEL_STREAM]: SESSION, [SESSION_LABEL_KEY]: JSON.stringify({ v: 1, session: SESSION, pid: 9, transcript: PATH }) } });
		expect(told).toContain('t1');
		expect(t.watcher.unavailable?.('t1')).toBeNull();
	});

	it('holds an early prompt until the wrapper reports, then sends it by protocol', async () => {
		const t = setup(controlledRecord('t1', { status: null }));
		const prompt = controlledClient(t.agents).request('agent.prompt', { target: 't1', text: 'early' });
		await settle();
		expect(t.attached).toEqual([]);
		t.send('status', 't1', { status: { state: 'idle', app: 'claude-code' }, records: WRAPPER, reported: true });
		await prompt;
		expect(t.child('t1').sent()).toEqual([{ type: 'user', message: { role: 'user', content: 'early' } }]);
	});

	it('gives up on an early prompt when the terminal never reports, typing nothing', async () => {
		const t = setup(controlledRecord('t1', { status: null }));
		const prompt = controlledClient(t.agents).request('agent.prompt', { target: 't1', text: 'early' }).catch((error: unknown) => error);
		await settle();
		t.fire(CONTROLLED_READY_MS);
		expect(String(await prompt)).toMatch(/not attached/);
		expect(t.attached).toEqual([]);
	});

	it("stops through the controller: the interrupt request, then the kill", async () => {
		const t = setup(controlledRecord('t1'));
		const stopping = t.agents.access().stop('t1');
		await settle();
		expect(t.attached).toEqual(['t1']);
		await t.child('t1').tail([]);
		expect(t.child('t1').sent()[0]).toMatchObject({ type: 'control_request', request: { subtype: 'interrupt' } });
		t.child('t1').line(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: SESSION }));
		await settle();
		// Then the end of its input, which the terminal's child turns into the kill.
		expect(t.child('t1').ended).toBe(true);
		t.child('t1').exit();
		expect(await stopping).toBe(true);
		// A terminal whose wrapper does not report is left to the caller's kill.
		const shell = setup(controlledRecord('t2', { status: null }));
		expect(await shell.agents.access().stop('t2')).toBe(false);
	});
});

describe('keys and controlled terminals, through the herdr-core kind', () => {
	it("refuses keys, screen keys and typed prompts for a controlled agent's terminal, and lets every other pane have them", async () => {
		const rig = await connectedKind(
			[controlledRecord('t1'), { ...tuiRecord('t2'), name: 'tui' }, controlledRecord('t3', { status: null, foreground: { name: 'bash', argv: ['bash'], cwd: CWD, pid: 300 } })],
			[],
		);
		const client = () => rig.connection.client;
		const core = rig.cores[0] as FakeCore;
		const controls = rig.kind.controls(rig.endpoint, client);
		const keys = controls.keys;
		await expect(keys.sendKeys('t1', ['Down', 'Enter'])).rejects.toThrow(/runs controlled/);
		// A shell back in its place after a rapid loss: the label still says so.
		await expect(keys.sendKeys('t3', ['Enter'])).rejects.toThrow(/runs controlled/);
		const screen = controls.screen;
		await expect(screen?.press('t1', 'enter') ?? Promise.resolve()).rejects.toThrow(/runs controlled/);
		await expect(screen?.type('t1', 'yes') ?? Promise.resolve()).rejects.toThrow(/runs controlled/);
		expect(core.calls.some((call) => call.method === 'terminal.keys' || call.method === 'terminal.send')).toBe(false);
		// The prompt box sends a shell-faced controlled terminal nothing typed either.
		const sending = controls.prompt.send('t3', 'echo $(touch /tmp/x)').catch((error: unknown) => error);
		await settle();
		expect(core.calls.some((call) => call.method === 'terminal.send')).toBe(false);
		void sending;
		// Another pane on the same core: keys as before.
		core.handlers.set('terminal.keys', () => ({}));
		await keys.sendKeys('t2', ['Enter']);
		expect(core.calls.filter((call) => call.method === 'terminal.keys').map((call) => call.params.terminal)).toEqual(['t2']);
		await rig.kind.dispose?.();
		rig.coordinator.dispose();
	});
});
