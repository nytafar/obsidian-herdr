/**
 * Managed Codex recovery (spec 0.12.0, §8.3, §7 rule 8, C4): the terminal
 * closed, the App Server stopped and restarted on the same thread, a
 * restart by another client taken over, Codex updated under a running
 * server, the TUI switching to another thread, and Terminate. A refused
 * resume never makes a new thread.
 */

import { describe, expect, it } from 'vitest';
import { CODEX_UPDATED, commitLabels, serverLabels, serverTerminalName, tuiLabels, tuiTerminalName } from '../src/codex/managed';
import { RESUME_FAILED_PREFIX, SERVER_STOPPED_TEXT, THREAD_SWITCHED } from '../src/codex/managedAgent';
import { SERVER_STOPPED, SERVER_STOPPED_PROBLEM, TERMINAL_CLOSED, TERMINAL_CLOSED_PLACEHOLDER, TUI_NEEDS_INPUT } from '../src/hc/managedAgents';
import { EARLIER_TUI_OPEN } from '../src/hc/managedCodex';
import { INPUT_TERMINAL } from '../src/hc/managedInput';
import { rowMenuItems } from '../src/views/rowMenu';
import { SessionModel } from '../src/native/sessionModel';
import { hcError, preflightOutput } from './fixtures/fakeManagedHc';
import { ManagedRig, SCOPE_KEY, settle, type RigClient } from './fixtures/managedRig';

function view(client: RigClient, address: string): SessionModel {
	const model = new SessionModel({ endpointId: 'local', paneId: address, watcher: () => client.watcher, source: () => null, threads: () => client.agents });
	model.start();
	return model;
}

const text = (model: SessionModel): string => JSON.stringify(model.state);

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function methods(rig: ManagedRig, socket: string): string[] {
	return rig.server(socket).requests.map((request) => request.method);
}

async function seeded(options: Parameters<ManagedRig['seedBinding']>[0] = {}) {
	const rig = new ManagedRig();
	const a = rig.client('a');
	const seed = rig.seedBinding(options);
	await settle();
	return { rig, a, ...seed, tuiAddress: seed.tui ?? '' };
}

describe('a cold start: the terminals before the herdr-app scope (§7 rule 1, R4)', () => {
	it('reads the bindings again once the scope is read, and a view opened in the gap finds its thread', async () => {
		const rig = new ManagedRig();
		const { tui } = rig.seedBinding();
		const a = rig.client('a', { spacesLater: true });
		await settle();
		// No scope read yet: no binding shows (§7 rule 1).
		expect(a.agents.pane(tui ?? '')).toBeNull();
		const early = view(a, tui ?? '');
		await settle();
		// The herdr-app document is read, and nothing else happens on a quiet core.
		a.scope.setSpaces([]);
		await settle();
		expect(a.agents.pane(tui ?? '')?.role).toBe('tui');
		expect(text(early)).toContain('hi there');
		const late = view(a, tui ?? '');
		await settle();
		expect(text(late)).toContain('hi there');
		early.dispose();
		late.dispose();
	});
});

describe('the TUI closed (§8.3, §7 rule 2)', () => {
	it('the row moves to the App Server as "Terminal closed", the view goes on, and Open in terminal brings the TUI back', async () => {
		const { rig, a, server, tuiAddress, threadId, binding } = await seeded();
		const moved: [string, string][] = [];
		a.agents.onMoved((from, to) => moved.push([from, to]));
		const model = view(a, tuiAddress);
		await settle();
		rig.core.finish(tuiAddress);
		rig.core.terminals.delete(tuiAddress);
		rig.sync();
		await settle();
		expect(moved).toEqual([[tuiAddress, server]]);
		expect(a.scope.list().find((row) => row.paneId === server)?.title).toBe(TERMINAL_CLOSED);
		expect(a.agents.pane(server)?.role).toBe('server');
		// Its terminal view shows what to do, not the App Server's output (§7 rule 2).
		expect(a.agents.terminalPlaceholder(server)).toBe(TERMINAL_CLOSED_PLACEHOLDER);
		// The same conversation at the row's new address (the tab follows it there, rule 8).
		const atServer = view(a, server);
		await settle();
		expect(text(atServer)).toContain('hi there');
		atServer.dispose();
		const opened = await a.agents.openTerminal(server);
		await settle();
		const address = opened && 'address' in opened ? opened.address : '';
		expect(rig.labels(address)).toMatchObject({ role: 'tui', thread: threadId, generation: 1, bindingId: binding.session.bindingId });
		expect(moved).toEqual([
			[tuiAddress, server],
			[server, address],
		]);
		expect(a.agents.terminalPlaceholder(address)).toBeNull();
		model.dispose();
	});
});

describe('the App Server stopped (§8.3)', () => {
	it('says so, dials nothing, sends nothing, and never restarts by itself', async () => {
		const { rig, a, server, tuiAddress, binding } = await seeded();
		const model = view(a, tuiAddress);
		await settle();
		const app = rig.server(binding.socket);
		const connections = app.connections.length;
		rig.core.finish(server);
		app.stop();
		rig.sync();
		await settle(20);
		const agent = a.agents.pane(tuiAddress)?.agent;
		expect(agent?.serverStopped).toBe(true);
		expect(model.readProblem).toBe(SERVER_STOPPED_TEXT);
		expect(a.watcher.snapshot(tuiAddress)?.agentStatus).toBe('unknown');
		expect(a.scope.list().find((row) => row.paneId === tuiAddress)?.title).toBe(SERVER_STOPPED);
		// Its row offers "Restart" (§8.3).
		expect(a.scope.list().find((row) => row.paneId === tuiAddress)?.serverStopped).toBe(true);
		await expect(a.prompt.send(tuiAddress, 'anyone?')).rejects.toThrow(SERVER_STOPPED_TEXT);
		expect(app.connections.length).toBe(connections);
		expect(await a.agents.openTerminal(tuiAddress)).toEqual({ address: tuiAddress });
		// With the TUI gone too, Open in terminal says what to do instead of starting one.
		rig.core.finish(tuiAddress);
		rig.sync();
		expect(await a.agents.openTerminal(server)).toEqual({ problem: SERVER_STOPPED_PROBLEM });
		// Its terminal surface says the same rather than show the ended App Server's screen (§7 rule 2).
		expect(a.agents.terminalPlaceholder(server)).toBe(SERVER_STOPPED_PROBLEM);
		expect(rig.core.methods('a').filter((method) => method === 'terminal.run')).toEqual([]);
		model.dispose();
	});

	it('"Restart": a new generation on a new socket, the same thread, a new TUI, the lease moved on, the view reading again', async () => {
		const { rig, a, server, tuiAddress, binding, threadId } = await seeded();
		const bindingId = binding.session.bindingId;
		const model = view(a, tuiAddress);
		await settle();
		const moved: [string, string][] = [];
		a.agents.onMoved((from, to) => moved.push([from, to]));
		// A send whose outcome is unknown when the server died: its pending is the old generation's.
		const doc = rig.leaseDoc();
		const pending = { intentId: 'lost', type: 'prompt', by: 'client-a', session: 'session-a', generation: 1, at: 0, state: 'unconfirmed' };
		rig.core.docs.set('gjetr-codex', { value: { v: 1, leases: { [bindingId]: { ...doc?.leases[bindingId], pending } } }, version: 40 });
		rig.core.finish(server);
		rig.server(binding.socket).stop();
		rig.sync();
		rig.docChanged();
		await settle(10);
		expect(await a.agents.restart(tuiAddress)).toBeNull();
		await settle(20);
		const servers = [...rig.core.terminals.values()].filter((raw) => raw.labels['gjetr.codex.role'] === 'server');
		expect(servers).toHaveLength(1);
		const labels = rig.labels(servers[0]?.address ?? '');
		expect(labels).toMatchObject({ bindingId, thread: threadId, generation: 2, socket: `/run/user/1000/gjetr/codex/${bindingId}.2.sock` });
		const tuis = [...rig.core.terminals.values()].filter((raw) => raw.labels['gjetr.codex.role'] === 'tui');
		expect(tuis).toHaveLength(1);
		expect(rig.labels(tuis[0]?.address ?? '')).toMatchObject({ thread: threadId, generation: 2 });
		expect(rig.leaseDoc()?.leases[bindingId]).toMatchObject({ generation: 2, pending: null });
		// One move, from the old TUI to the new one.
		expect(moved).toEqual([[tuiAddress, tuis[0]?.address]]);
		// The new server is asked to reopen the same thread; nothing new is started.
		const newSocket = labels?.socket ?? '';
		expect(methods(rig, newSocket)).toContain('thread/resume');
		expect(methods(rig, newSocket)).not.toContain('thread/start');
		expect(a.agents.pane(tuis[0]?.address ?? '')?.agent.serverStopped).toBe(false);
		const fresh = view(a, tuis[0]?.address ?? '');
		await settle();
		expect(fresh.readProblem).toBeNull();
		await a.prompt.send(tuis[0]?.address ?? '', 'after the restart');
		await settle();
		expect(text(fresh)).toContain('ok after the restart');
		model.dispose();
		fresh.dispose();
	});

	it('a new App Server that does not start loses nothing: the row and its Restart stay, and Restart works next time', async () => {
		const { rig, a, server, tuiAddress, binding, threadId } = await seeded();
		rig.core.finish(server);
		rig.server(binding.socket).stop();
		rig.sync();
		await settle();
		rig.core.failNext.set('terminal.run', [hcError('terminal.run', 'internal')]);
		expect(await a.agents.restart(tuiAddress)).toContain('the App Server did not start');
		await settle();
		const stopped = a.scope.list().find((row) => row.serverStopped);
		expect(stopped).toBeDefined();
		expect(a.agents.pane(stopped?.paneId ?? '')?.agent.bindingId).toBe(binding.session.bindingId);
		expect(await a.agents.restart(stopped?.paneId ?? '')).toBeNull();
		await settle(20);
		const servers = [...rig.core.terminals.values()].filter((raw) => raw.labels['gjetr.codex.role'] === 'server');
		expect(servers.map((raw) => rig.labels(raw.address))).toEqual([expect.objectContaining({ generation: 2, thread: threadId })]);
	});

	it('a new generation the lease cannot take starts no TUI; Take over here then moves the lease to it, and the view sends', async () => {
		const { rig, a, server, tuiAddress, binding } = await seeded();
		const bindingId = binding.session.bindingId;
		rig.core.finish(server);
		rig.server(binding.socket).stop();
		rig.sync();
		await settle();
		rig.core.failNext.set('doc.get', Array.from({ length: 12 }, () => hcError('doc.get', 'internal')));
		const problem = await a.agents.restart(tuiAddress);
		rig.core.failNext.delete('doc.get');
		expect(problem).toContain('input');
		await settle(20);
		expect([...rig.core.terminals.values()].filter((raw) => raw.labels['gjetr.codex.role'] === 'tui' && raw.state === 'live')).toEqual([]);
		expect(rig.leaseDoc()?.leases[bindingId]).toMatchObject({ generation: 1 });
		const row = [...rig.core.terminals.values()].find((raw) => raw.labels['gjetr.codex.role'] === 'server' && raw.state === 'live')?.address ?? '';
		const model = view(a, row);
		await settle(10);
		await a.agents.take(row, 'native');
		expect(rig.leaseDoc()?.leases[bindingId]).toMatchObject({ owner: 'native', holder: a.clientId, generation: 2 });
		await a.prompt.send(row, 'after the take');
		await settle();
		expect(text(model)).toContain('ok after the take');
		model.dispose();
	});

	it("another client's restart is taken over: the new generation, on the new socket", async () => {
		const { rig, a, server, tuiAddress, binding } = await seeded();
		const b = rig.client('b');
		await settle();
		const model = view(a, tuiAddress);
		await settle();
		rig.core.finish(server);
		rig.server(binding.socket).stop();
		rig.sync();
		await settle();
		expect(await b.agents.restart(tuiAddress)).toBeNull();
		await settle(20);
		const agent = a.agents.bindings().bindings[0];
		expect(agent?.session.generation).toBe(2);
		const mine = a.agents.agent(agent ?? binding);
		expect(mine.binding.session.generation).toBe(2);
		expect(mine.serverStopped).toBe(false);
		expect(methods(rig, mine.binding.socket)).toContain('thread/resume');
		model.dispose();
	});
});

describe('restarts that meet (§8.3, §21.2)', () => {
	const live = (rig: ManagedRig): string[] =>
		[...rig.core.terminals.values()]
			.filter((raw) => raw.state === 'live')
			.map((raw) => raw.address)
			.sort();

	it('a restart that lost the race stops nothing of the winner: its App Server and TUI run on', async () => {
		const { rig, a, server, tuiAddress, binding } = await seeded();
		const b = rig.client('b');
		await settle();
		rig.core.finish(server);
		rig.server(binding.socket).stop();
		rig.sync();
		await settle();
		// A's preflight waits; meanwhile B restarts the agent all the way.
		let release = (): void => undefined;
		rig.core.holdNext.set('machine.exec', [new Promise<void>((resolve) => (release = resolve))]);
		const late = a.agents.restart(tuiAddress);
		await settle();
		expect(await b.agents.restart(tuiAddress)).toBeNull();
		await settle(20);
		const winner = live(rig);
		expect(winner).toHaveLength(2);
		release();
		expect(await late).not.toBeNull();
		await settle(20);
		expect(live(rig)).toEqual(winner);
		expect(rig.leaseDoc()?.leases[binding.session.bindingId]).toMatchObject({ generation: 2 });
		expect(a.agents.bindings().bindings[0]?.session.generation).toBe(2);
	});

	it('an old App Server not confirmed ended keeps its pending; the confirmation, when it comes, clears it', async () => {
		const { rig, a, server, tuiAddress, binding } = await seeded();
		const bindingId = binding.session.bindingId;
		const doc = rig.leaseDoc();
		const pending = { intentId: 'lost', type: 'prompt', by: 'client-a', session: 'session-a', generation: 1, at: 0, state: 'unconfirmed' };
		rig.core.docs.set('gjetr-codex', { value: { v: 1, leases: { [bindingId]: { ...doc?.leases[bindingId], pending } } }, version: 40 });
		rig.docChanged();
		await settle();
		// Codex was updated under the running server; herdr-core answers the kill, and the process goes on.
		rig.core.stubborn.add(server);
		rig.core.preflight = preflightOutput({ ver: 'codex-cli 0.175.0' });
		await a.agents.restart(tuiAddress);
		await settle(20);
		expect(rig.core.terminals.get(server)?.state).toBe('live');
		expect(rig.leaseDoc()?.leases[bindingId]).toMatchObject({ generation: 2, pending: { intentId: 'lost' } });
		// The old server ends after all: herdr-core says so, and the old generation's pending goes.
		rig.core.finish(server);
		rig.sync();
		await settle(20);
		expect(rig.leaseDoc()?.leases[bindingId]).toMatchObject({ generation: 2, pending: null });
	});

	it('a pending the lease kept into the new generation is cleared once the old App Server is confirmed ended', async () => {
		const { rig, a, server, binding } = await seeded();
		const bindingId = binding.session.bindingId;
		// Another window took over on generation 2 while generation 1 still ran: the lease moved, its pending did not go.
		const doc = rig.leaseDoc();
		const pending = { intentId: 'lost', type: 'prompt', by: 'client-a', session: 'session-a', generation: 1, at: 0, state: 'unconfirmed' };
		rig.core.docs.set('gjetr-codex', { value: { v: 1, leases: { [bindingId]: { ...doc?.leases[bindingId], generation: 2, pending } } }, version: 40 });
		rig.core.add({
			name: `${serverTerminalName(bindingId)}-g2`,
			cwd: '/home/lasse/hvelv/notes',
			labels: {
				...serverLabels({ bindingId, scope: SCOPE_KEY, generation: 2, socket: `/run/user/1000/gjetr/codex/${bindingId}.2.sock`, codex: binding.codex }),
				...commitLabels(binding.session.sessionId),
			},
		});
		rig.sync();
		rig.docChanged();
		await settle(20);
		expect(a.agents.bindings().bindings[0]?.session.generation).toBe(2);
		expect(rig.leaseDoc()?.leases[bindingId]).toMatchObject({ pending: { intentId: 'lost' } });
		rig.core.finish(server);
		rig.sync();
		await settle(20);
		expect(rig.leaseDoc()?.leases[bindingId]).toMatchObject({ generation: 2, pending: null });
	});

	it('a refused drop of an older generation’s pending is tried again on a timer, with no news from the core', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a', { wakeDelay: (ms) => Math.min(ms, 5) });
		const { server, binding } = rig.seedBinding();
		await settle();
		const bindingId = binding.session.bindingId;
		const doc = rig.leaseDoc();
		const pending = { intentId: 'lost', type: 'prompt', by: 'client-a', session: 'session-a', generation: 1, at: 0, state: 'unconfirmed' };
		rig.core.docs.set('gjetr-codex', { value: { v: 1, leases: { [bindingId]: { ...doc?.leases[bindingId], generation: 2, pending } } }, version: 40 });
		rig.core.add({
			name: `${serverTerminalName(bindingId)}-g2`,
			cwd: '/home/lasse/hvelv/notes',
			labels: {
				...serverLabels({ bindingId, scope: SCOPE_KEY, generation: 2, socket: `/run/user/1000/gjetr/codex/${bindingId}.2.sock`, codex: binding.codex }),
				...commitLabels(binding.session.sessionId),
			},
		});
		rig.sync();
		rig.docChanged();
		await settle(20);
		expect(a.agents.bindings().bindings[0]?.session.generation).toBe(2);
		// The old server is confirmed ended just as the lease document cannot be read.
		rig.core.failNext.set('doc.get', [hcError('doc.get', 'internal')]);
		rig.core.finish(server);
		rig.sync();
		await settle();
		// No further read of the terminals, and no document event: the drop is tried again by itself.
		await wait(60);
		await settle();
		expect(rig.leaseDoc()?.leases[bindingId]).toMatchObject({ generation: 2, pending: null });
	});

	it('Open in terminal starts no TUI on a generation its take of the input was not written at', async () => {
		const { rig, a, server, binding } = await seeded({ tui: false });
		const bindingId = binding.session.bindingId;
		// A's take waits on the core while another window restarts the agent, whose move of the lease failed: it stays at 1.
		let release = (): void => undefined;
		rig.core.holdNext.set('doc.get', [new Promise<void>((resolve) => (release = resolve))]);
		const opening = a.agents.openTerminal(server);
		await settle();
		rig.core.finish(server);
		rig.core.add({
			name: `${serverTerminalName(bindingId)}-g2`,
			cwd: '/home/lasse/hvelv/notes',
			labels: {
				...serverLabels({ bindingId, scope: SCOPE_KEY, generation: 2, socket: `/run/user/1000/gjetr/codex/${bindingId}.2.sock`, codex: binding.codex }),
				...commitLabels(binding.session.sessionId),
			},
		});
		rig.sync();
		await settle();
		expect(a.agents.bindings().bindings[0]?.session.generation).toBe(2);
		release();
		await opening;
		await settle(20);
		const tuis = [...rig.core.terminals.values()].filter((raw) => raw.labels['gjetr.codex.role'] === 'tui' && raw.state === 'live');
		// Whatever TUI runs, the lease names its generation: never a generation-2 TUI on a generation-1 receipt.
		for (const tui of tuis) expect(rig.leaseDoc()?.leases[bindingId]?.generation).toBe(rig.labels(tui.address)?.generation);
		expect(rig.leaseDoc()?.leases[bindingId]).toMatchObject({ owner: 'terminal' });
	});

	it('Open in terminal starts no TUI while the input could not be recorded: the lease, the server and the TUI share one generation', async () => {
		const { rig, a, server, binding } = await seeded();
		const bindingId = binding.session.bindingId;
		rig.core.finish(server);
		rig.server(binding.socket).stop();
		rig.sync();
		await settle();
		rig.core.failNext.set('doc.get', Array.from({ length: 12 }, () => hcError('doc.get', 'internal')));
		expect(await a.agents.restart(binding.tui ?? '')).toContain('input');
		await settle(20);
		expect(rig.leaseDoc()?.leases[bindingId]).toMatchObject({ generation: 1 });
		const row = [...rig.core.terminals.values()].find((raw) => raw.labels['gjetr.codex.role'] === 'server' && raw.state === 'live')?.address ?? '';
		rig.core.failNext.set('doc.get', Array.from({ length: 12 }, () => hcError('doc.get', 'internal')));
		const opened = await a.agents.openTerminal(row);
		rig.core.failNext.delete('doc.get');
		expect(opened).toEqual({ problem: TUI_NEEDS_INPUT });
		expect([...rig.core.terminals.values()].filter((raw) => raw.labels['gjetr.codex.role'] === 'tui' && raw.state === 'live')).toEqual([]);
	});

	it('Open in terminal never takes a TUI of an earlier App Server for the new one', async () => {
		const { rig, a, server, tuiAddress, binding } = await seeded();
		const bindingId = binding.session.bindingId;
		// Generation 2 runs; generation 1's TUI is still open on the old, ended server.
		rig.core.finish(server);
		const g2 = rig.core.add({
			name: `${serverTerminalName(bindingId)}-g2`,
			cwd: '/home/lasse/hvelv/notes',
			labels: {
				...serverLabels({ bindingId, scope: SCOPE_KEY, generation: 2, socket: `/run/user/1000/gjetr/codex/${bindingId}.2.sock`, codex: binding.codex }),
				...commitLabels(binding.session.sessionId),
			},
		});
		rig.sync();
		await settle(10);
		expect(a.agents.pane(g2.address)?.role).toBe('server');
		const opened = await a.agents.openTerminal(g2.address);
		expect(opened).not.toEqual({ address: tuiAddress });
		expect(opened).toEqual({ problem: EARLIER_TUI_OPEN });
	});

	it('a Restart refused before it began keeps the row’s Restart while the old App Server runs', async () => {
		const { rig, a, server, tuiAddress } = await seeded();
		rig.core.finish(tuiAddress);
		rig.sync();
		rig.core.preflight = preflightOutput({ ver: 'codex-cli 0.175.0' });
		expect(await a.agents.openTerminal(server)).toEqual({ problem: CODEX_UPDATED });
		expect(a.scope.list().find((pane) => pane.paneId === server)?.canRestart).toBe(true);
		rig.core.failNext.set('machine.exec', [hcError('machine.exec', 'internal')]);
		expect(await a.agents.restart(server)).not.toBeNull();
		await settle();
		expect(rig.core.terminals.get(server)?.state).toBe('live');
		expect(a.scope.list().find((pane) => pane.paneId === server)?.canRestart).toBe(true);
	});
});

describe('a restart seen from another window (§7 rule 8)', () => {
	it('follows the binding across an inventory without it: tabs and queue move from the old address to the new one', async () => {
		const { rig, a, server, tuiAddress, binding, threadId } = await seeded();
		const moved: [string, string][] = [];
		a.agents.onMoved((from, to) => moved.push([from, to]));
		const model = view(a, tuiAddress);
		await settle();
		const bindingId = binding.session.bindingId;
		// Another window restarts it the way that empties the inventory for a moment: both old terminals go first.
		for (const address of [tuiAddress, server]) {
			rig.core.finish(address);
			rig.core.terminals.delete(address);
			rig.sync();
			await settle();
		}
		expect(a.agents.bindings().bindings).toEqual([]);
		const socket = `/run/user/1000/gjetr/codex/${bindingId}.2.sock`;
		rig.server(socket);
		rig.core.listening.add(socket);
		const fresh = rig.core.add({
			name: serverTerminalName(bindingId, 2),
			labels: { ...serverLabels({ bindingId, scope: SCOPE_KEY, generation: 2, socket, codex: binding.codex }), ...commitLabels(threadId) },
		});
		rig.sync();
		await settle();
		const tui = rig.core.add({
			name: tuiTerminalName(bindingId),
			labels: { 'obsidian-herdr.agent': 'codex', ...tuiLabels({ ...binding, socket, session: { ...binding.session, generation: 2 } }) },
		});
		rig.sync();
		await settle();
		// One chain, from where the tabs were to where the agent is.
		let at = tuiAddress;
		for (const [from, to] of moved) if (from === at) at = to;
		expect(at).toBe(tui.address);
		expect(moved[0]?.[0]).toBe(tuiAddress);
		expect(fresh.address).not.toBe(server);
		model.dispose();
	});
});

describe('a refused resume (B24)', () => {
	it('stops, says so with Codex words, never starts a thread, and tries again only when asked', async () => {
		const { rig, a, tuiAddress, binding, threadId } = await seeded();
		const kept = rig.threads.get(threadId);
		rig.threads.delete(threadId);
		const model = view(a, tuiAddress);
		await settle(20);
		expect(model.readProblem).toBe(`${RESUME_FAILED_PREFIX}: no rollout found for thread id ${threadId}`);
		const app = rig.server(binding.socket);
		const resumes = methods(rig, binding.socket).filter((method) => method === 'thread/resume').length;
		await settle(20);
		expect(methods(rig, binding.socket).filter((method) => method === 'thread/resume').length).toBe(resumes);
		expect(app.requests.some((request) => request.method === 'thread/start')).toBe(false);
		await expect(a.prompt.send(tuiAddress, 'hello?')).rejects.toThrow();
		expect(app.requests.some((request) => request.method === 'thread/start' || request.method === 'turn/start')).toBe(false);
		// "Try again", once the thread is there again.
		if (kept) rig.threads.set(threadId, kept);
		model.retryRead();
		await settle(20);
		expect(model.readProblem).toBeNull();
		expect(text(model)).toContain('hi there');
		model.dispose();
	});
});

describe('Codex updated under a running server (§8.3)', () => {
	it('starts no TUI of another version, and Restart takes the new one', async () => {
		const { rig, a, server, tuiAddress, binding } = await seeded();
		rig.core.finish(tuiAddress);
		rig.sync();
		rig.core.preflight = preflightOutput({ ver: 'codex-cli 0.175.0' });
		expect(await a.agents.openTerminal(server)).toEqual({ problem: CODEX_UPDATED });
		expect(rig.core.methods('a').filter((method) => method === 'terminal.run')).toEqual([]);
		// What the problem asks for is on the row while the App Server still runs.
		const row = a.scope.list().find((pane) => pane.paneId === server);
		expect(row?.canRestart).toBe(true);
		expect(rowMenuItems({ paneId: server, displayName: 'codex', pinned: false, canRestart: true }).map((item) => item.action)).toContain('restart');
		expect(await a.agents.restart(server)).toBeNull();
		await settle();
		const restarted = [...rig.core.terminals.values()].find((raw) => raw.labels['gjetr.codex.role'] === 'server');
		expect(rig.labels(restarted?.address ?? '')).toMatchObject({ version: '0.175.0', generation: 2, bindingId: binding.session.bindingId });
		expect([...rig.core.terminals.values()].filter((raw) => raw.labels['gjetr.codex.role'] === 'tui')).toHaveLength(1);
	});
});

describe('the TUI switched to another thread (B25)', () => {
	it('pauses the view on the binding’s thread and gives the input to the terminal', async () => {
		const { rig, a, tuiAddress, binding } = await seeded();
		const model = view(a, tuiAddress);
		await settle();
		const app = rig.server(binding.socket);
		// A sub-agent's thread and the title call's ephemeral one are no switch.
		app.switchThread('sub-thread', { parentThreadId: binding.session.sessionId, agentRole: 'worker' });
		app.switchThread('title-thread', { ephemeral: true });
		await settle();
		expect(a.agents.pane(tuiAddress)?.agent.switched).toBe(false);
		app.switchThread('new-thread');
		await settle();
		expect(a.agents.pane(tuiAddress)?.agent.switched).toBe(true);
		expect(model.readProblem).toBe(THREAD_SWITCHED);
		expect(rig.leaseDoc()?.leases[binding.session.bindingId]).toMatchObject({ owner: 'terminal' });
		expect(a.prompt.blocked?.(tuiAddress)).toBe(THREAD_SWITCHED);
		await expect(a.prompt.send(tuiAddress, 'x')).rejects.toThrow();
		expect(a.agents.terminalInputOpen(tuiAddress)).toBe(true);
		// Still the thread the agent was started with.
		expect(text(model)).toContain('hi there');
		expect(a.watcher.snapshot(tuiAddress)?.agentSession).toBe(binding.session.sessionId);
		model.dispose();
	});

	it('is not a switch before the input is the native view’s own either: the owner then just says terminal', async () => {
		const { a, tuiAddress } = await seeded({ owner: 'terminal' });
		expect(a.prompt.blocked?.(tuiAddress)).toBe(INPUT_TERMINAL);
	});
});

describe('Terminate (§8.3)', () => {
	it('stops the running turn, then removes the TUI, the App Server and the lease; the thread stays', async () => {
		const { rig, a, tuiAddress, binding, threadId } = await seeded();
		const model = view(a, tuiAddress);
		const app = rig.server(binding.socket);
		app.autoComplete = false;
		await settle();
		await a.prompt.send(tuiAddress, 'long job');
		await settle();
		expect(await a.agents.terminate(tuiAddress)).toBe(true);
		await settle();
		expect(app.requests.some((request) => request.method === 'turn/interrupt')).toBe(true);
		expect(rig.core.terminals.size).toBe(0);
		expect(rig.leaseDoc()?.leases[binding.session.bindingId]).toBeUndefined();
		expect(rig.threads.has(threadId)).toBe(true);
		expect(await a.agents.terminate('t-none')).toBe(false);
		model.dispose();
	});
});
