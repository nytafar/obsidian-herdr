/**
 * Managed Codex on the phone (spec 0.12.0, §13.3): the desktop's managed
 * agents, bootstrap, senders and native view over the mobile wiring
 * (`src/mobile/managedCodex.ts`, `connectionNative`, `connectionSenders`,
 * the phone's actions), with the App Server reached as bytes through a
 * stream the relay would carry, asked for by binding, never by path.
 */
import { describe, expect, it } from 'vitest';
import { targetOfSocket } from '../src/codex/appServerStreams';
import { launchOf, managedCodexProfile } from '../src/agents/catalog';
import { MANAGED_UNAVAILABLE, socketPath } from '../src/codex/managed';
import { HcActions } from '../src/hc/actions';
import { HcScope } from '../src/hc/scope';
import type { HcClientState } from '../src/hc/client';
import type { PendingRequest } from '../src/native/pendingRequest';
import { mobileActionHost, mobileSettings } from '../src/mobile/agentMenus';
import { MobileConnection } from '../src/mobile/connection';
import { managedAgentsOf } from '../src/hc/managedAgents';
import { managedCodexOffered, mobileManagedAgents } from '../src/mobile/managedCodex';
import { connectionNative, connectionSenders } from '../src/mobile/nativeSurface';
import { managedAwareTerminal, openInTerminalHere } from '../src/mobile/managedTerminal';
import { registerManagedAgents, TERMINAL_CLOSED_PLACEHOLDER, type HcManagedAgents } from '../src/hc/managedAgents';
import type { SessionSurface, SessionSurfaceContext } from '../src/mobile/sessionView';
import type { RuntimeConfig } from '../src/runtimes';
import { FakeRelayStreams } from './fixtures/appServerStream';
import { ManagedRig, settle, SOCKET_DIR, VAULT } from './fixtures/managedRig';

const ENDPOINT = 'device-relay';

const runtime: RuntimeConfig = {
	id: ENDPOINT,
	name: 'oma',
	kind: 'herdr-core',
	target: 'ssh',
	host: 'oma',
	binary: '',
	socketPath: '',
	remoteVaultPath: VAULT,
	workspace: '',
};

/** A phone on the rig's core: its own scope and client, managed agents over relay streams, the native view and senders. */
function phone(rig: ManagedRig, options: { streams?: boolean } = {}) {
	let seq = 1000;
	const scope = new HcScope({ space: '', vaultPath: VAULT, vaultName: 'hvelv', remoteVaultPath: VAULT });
	scope.setSpaces([]);
	const read = (): void => scope.reset(seq++, [...rig.core.terminals.values()]);
	read();
	const base = rig.core.requester('phone');
	const listeners = new Map<string, Set<() => void>>();
	const client = {
		state: 'connected' as HcClientState,
		on: (type: string, handler: () => void): (() => void) => {
			const set = listeners.get(type) ?? new Set();
			set.add(handler);
			listeners.set(type, set);
			return () => set.delete(handler);
		},
		request: async <T,>(method: string, params: unknown): Promise<T> => {
			const result = await base<T>(method, params);
			// Every client hears the core's terminal changes, as hc sends them.
			if (method.startsWith('terminal.') && method !== 'terminal.get' && method !== 'terminal.read') {
				rig.sync();
				read();
			}
			return result;
		},
	};
	const streams = new FakeRelayStreams(rig.core, (socket) => rig.server(socket));
	if (options.streams === false) streams.why = 'the relay on oma does not carry managed Codex';
	const managed = mobileManagedAgents({
		client: client as never,
		scope,
		endpointId: ENDPOINT,
		clientId: 'phone-client',
		clientVersion: '0.12.0',
		streams: () => streams,
		preflightCwd: () => VAULT,
		sleep: (ms) => {
			rig.now += ms;
			return settle(1);
		},
		now: () => rig.now,
		newBindingId: () => rig.bindingId(),
		agentOptions: { lingerMs: 50, firstTurnWaitMs: 50, reconnectDelay: () => 5, checkingMs: 20, answerConfirmMs: 20 },
	});
	const native = connectionNative(
		{ client, scope, managed: managed.agents },
		{ set: (callback, ms) => setTimeout(callback, ms), clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) },
	);
	const senders = connectionSenders(() => client, native, ENDPOINT);
	const opened: string[] = [];
	const connection = { runtime, scope, client, state: 'connected', managed: managed.agents } as unknown as MobileConnection;
	const notices: string[] = [];
	const host = mobileActionHost(connection, {
		settings: () => mobileSettings({ agentNamePattern: '{folder}' }),
		vaultName: () => 'hvelv',
		notice: (message) => notices.push(message),
		openAgent: (paneId) => {
			opened.push(paneId);
			return Promise.resolve();
		},
		closeTabs: () => undefined,
	});
	const actions = new HcActions(host, () => scope, () => null, () => connection.managed);
	const connected = (): void => {
		for (const handler of listeners.get('connected') ?? []) handler();
	};
	return { scope, client, streams, managed, native, senders, actions, opened, notices, connected, connection, read };
}

describe('App Server stream targets', () => {
	it('names a stream by binding and generation from a socket the bootstrap made, and nothing else', () => {
		const id = '0a1b2c3d-0000-4000-8000-000000000000';
		expect(targetOfSocket(socketPath(SOCKET_DIR, id, 3))).toEqual({ bindingId: id, generation: 3 });
		expect(targetOfSocket('/run/user/1000/ssh-agent.sock')).toBeNull();
		expect(targetOfSocket(`/tmp/${id}.0.sock`)).toBeNull();
		expect(targetOfSocket(`/tmp/../${id}.1.sock.x`)).toBeNull();
		expect(targetOfSocket('/tmp/ZZZ.1.sock')).toBeNull();
	});
});

describe('managed Codex on the phone', () => {
	it('opens an agent started elsewhere in the native view, sends a prompt and answers an approval, over a stream by binding', async () => {
		const rig = new ManagedRig();
		const seed = rig.seedBinding({ exchanges: [['hello', 'hi there']] });
		const p = phone(rig);
		p.connected();
		await settle(12);
		const address = seed.tui ?? '';
		expect(p.managed.agents.pane(address)?.role).toBe('tui');
		// The row is the TUI; the App Server is no row.
		expect(p.scope.list().map((row) => row.paneId)).toEqual([address]);

		const handle = p.native.models.acquire(ENDPOINT, address);
		await settle(20);
		const texts = JSON.stringify(handle.model.state);
		expect(texts).toContain('hello');
		expect(texts).toContain('hi there');
		// Asked for by binding and generation, never by a path from this device.
		expect(p.streams.opened.length).toBeGreaterThan(0);
		expect(p.streams.opened.every((target) => target.bindingId === seed.binding.session.bindingId && target.generation === 1)).toBe(true);

		await p.senders.sender.send(address, 'ping from the phone');
		await settle(20);
		expect(seed.app.requests.some((request) => request.method === 'turn/start' && JSON.stringify(request.params).includes('ping from the phone'))).toBe(true);
		// Nothing was typed into the TUI.
		expect(rig.core.calls.filter((call) => call.client === 'phone' && /^terminal\.(send|keys)$/.test(call.method))).toEqual([]);

		seed.app.autoComplete = false;
		const id = seed.app.askApproval(seed.threadId);
		await settle(20);
		const request = handle.model.request as PendingRequest;
		expect(request.managed).toMatchObject({ state: 'open' });
		await p.senders.responder.respond(address, request.id, { type: 'allow' });
		await settle(20);
		expect(seed.app.answers).toEqual([{ id, result: { decision: 'accept' } }]);
		expect(handle.model.request).toBeNull();

		// The screen is never read for a managed agent's dialog, and the pickers are the thread's.
		expect(p.senders.screen(address)).toBeNull();
		expect(p.senders.sessionSettings(address)?.settings).toEqual(['model', 'effort', 'mode']);
		handle.release();
		p.managed.dispose();
	});

	it('offers "Codex (managed)" once the preflight passed, and starts one: App Server, first message, TUI', async () => {
		const rig = new ManagedRig();
		const p = phone(rig);
		expect(managedCodexOffered(p.connection)).toBe(false);
		p.connected();
		await settle(12);
		expect(rig.core.calls.some((call) => call.client === 'phone' && call.method === 'machine.exec')).toBe(true);
		expect(managedCodexOffered(p.connection)).toBe(true);

		const started = await p.actions.startAgentHere(`${VAULT}/notes`, launchOf(managedCodexProfile()));
		await settle(12);
		expect(started).toMatchObject({ kind: 'codex' });
		const server = started?.paneId ?? '';
		expect(p.opened).toEqual([server]);
		const labels = rig.labels(server);
		expect(labels).toMatchObject({ role: 'server', scope: `cwd:${VAULT}`, generation: 1 });
		// The start's probe went by binding, from the socket's own name.
		expect(p.streams.opened.some((target) => target.bindingId === labels?.bindingId)).toBe(true);
		expect(p.managed.agents.terminalPlaceholder(server)).toBe('The terminal opens when the first message is sent');

		const handle = p.native.models.acquire(ENDPOINT, server);
		await settle(12);
		await p.senders.sender.send(server, 'first from the phone');
		await settle(30);
		const app = rig.server(labels?.socket ?? '');
		expect(app.requests.map((request) => request.method)).toEqual(expect.arrayContaining(['thread/start', 'turn/start']));
		// The thread is committed and the TUI started on it: the row moved there.
		expect(rig.labels(server)?.thread).toBeTruthy();
		const tui = [...rig.core.terminals.values()].find((terminal) => rig.labels(terminal.address)?.role === 'tui');
		expect(tui).toBeDefined();
		expect(p.managed.agents.pane(tui?.address ?? '')?.role).toBe('tui');
		handle.release();
		p.managed.dispose();
	});

	it('"Open in terminal" on an App Server row starts the TUI on the same thread and shows it in the tab', async () => {
		const rig = new ManagedRig();
		const seed = rig.seedBinding({ tui: false });
		const p = phone(rig);
		p.connected();
		await settle(12);
		expect(p.managed.agents.terminalPlaceholder(seed.server)).toBe(TERMINAL_CLOSED_PLACEHOLDER);
		const shown: [string, string | undefined][] = [];
		const notices: string[] = [];
		let switched = false;
		await openInTerminalHere(
			{ connection: p.connection, paneId: seed.server, showPane: (pane, surface) => shown.push([pane, surface]) },
			() => {
				switched = true;
			},
			(message) => notices.push(message),
		);
		await settle(12);
		const tui = [...rig.core.terminals.values()].find((terminal) => rig.labels(terminal.address)?.role === 'tui');
		expect(tui).toBeDefined();
		expect(rig.labels(tui?.address ?? '')).toMatchObject({ thread: seed.threadId, generation: 1 });
		expect(shown).toEqual([[tui?.address, 'terminal']]);
		expect(switched).toBe(false);
		expect(notices).toEqual([]);
		// Any other pane only switches.
		await openInTerminalHere({ connection: p.connection, paneId: 't999', showPane: () => undefined }, () => {
			switched = true;
		});
		expect(switched).toBe(true);
		p.managed.dispose();
	});

	it('is not offered, and a managed agent is its terminal, while the transport carries no App Server streams', async () => {
		const rig = new ManagedRig();
		const seed = rig.seedBinding();
		const p = phone(rig, { streams: false });
		p.connected();
		await settle(12);
		expect(managedCodexOffered(p.connection)).toBe(false);
		expect(p.managed.agents.startIssue()).toBe('the relay on oma does not carry managed Codex');
		expect(p.managed.agents.pane(seed.tui ?? '')).toBeNull();
		expect(rig.core.calls.some((call) => call.client === 'phone' && call.method === 'machine.exec')).toBe(false);
		const started = await p.actions.startAgentHere(`${VAULT}/notes`, launchOf(managedCodexProfile()));
		expect(started).toBeNull();
		expect(p.notices.join('\n')).toContain('does not carry managed Codex');

		// The relay says it carries them after all (a newer relay's answer): the preflight runs and the agent is managed.
		p.streams.setWhy(null);
		await settle(12);
		expect(p.managed.agents.pane(seed.tui ?? '')?.role).toBe('tui');
		expect(managedCodexOffered(p.connection)).toBe(true);
		p.managed.dispose();
	});

	it('says the platform rule for a phone without streams in the general words', () => {
		expect(MANAGED_UNAVAILABLE).toContain('not available from this device');
	});

	it('is registered on every mobile connection, offered only where the connection is given an opener', () => {
		const make = (streams: FakeRelayStreams | null) =>
			new MobileConnection({
				runtime,
				url: 'wss://oma.example:18767/',
				vaultName: 'hvelv',
				onChange: () => undefined,
				relay: { keys: { relayKey: new Uint8Array(32), device: {} as never, deviceName: 'Phone', client: 'gjetr test' }, hostLabel: 'oma' },
				...(streams ? { appServerStreams: () => streams } : {}),
			});
		const without = make(null);
		expect(managedAgentsOf(without.scope)).toBe(without.managed);
		expect(without.managed.platformIssue()).toBe(MANAGED_UNAVAILABLE);
		const rig = new ManagedRig();
		const withOpener = make(new FakeRelayStreams(rig.core, (socket) => rig.server(socket)));
		expect(withOpener.managed.platformIssue()).toBeNull();
		without.dispose();
		withOpener.dispose();
	});
});

describe('a terminal tab restored before the agent list was read', () => {
	it('is outdated once its pane turns out to be an App Server row, and built again as the placeholder', () => {
		const scope = {};
		let server = false;
		registerManagedAgents(scope, { terminalPlaceholder: () => (server ? TERMINAL_CLOSED_PLACEHOLDER : null) } as unknown as HcManagedAgents);
		const plain: SessionSurface = { mount: () => undefined, unmount: () => undefined };
		const context = { connection: { scope }, paneId: 't1' } as unknown as SessionSurfaceContext;
		const surface = managedAwareTerminal(() => plain)(context);
		expect(surface).toBe(plain);
		expect(surface.outdated?.()).toBe(false);
		server = true;
		expect(surface.outdated?.()).toBe(true);
		expect(managedAwareTerminal(() => plain)(context)).not.toBe(plain);
	});
});
