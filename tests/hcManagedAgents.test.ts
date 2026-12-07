/**
 * Managed Codex on herdr-core, wired as the kind wires it (spec 0.12.0, C2):
 * a managed pane reads as its thread in the native view, a plain Codex pane
 * stays a terminal and says why, the first message is the start (§21.1),
 * the server stands for the row while the TUI is gone (§7 rule 2), the
 * input lease lives in hc's versioned document, and an unfinished start
 * waits out its grace before another client lists it.
 */

import { describe, expect, it } from 'vitest';
import { HC_SSH_OPTIONS } from '../src/hc/client';
import { hcLeaseDoc, HcLeaseStore } from '../src/hc/leaseStore';
import { COMMIT_RETRY_MS, PLAIN_CODEX_REASON, PREFLIGHT_NOT_RUN, RECOVER_REST_MS, SERVER_STOPPED, TERMINAL_CLOSED, TERMINAL_INPUT_ELSEWHERE, TERMINAL_INPUT_NATIVE } from '../src/hc/managedAgents';
import { MANAGED_NO_KEYS } from '../src/hc/managedSenders';
import { managedGuard } from '../src/hc/managedSenders';
import {
	firstLabels,
	MANAGED_UNAVAILABLE,
	managedPlatform,
	NOT_CONFIRMED,
	serverLabels,
	serverTerminalName,
	socketPath,
	TERMINAL_OPENS_LATER,
	UNFINISHED_GRACE_MS,
} from '../src/codex/managed';
import { codexCapabilities, FIRST_NOT_RECORDED, FIRST_PROBE_TRIES, FIRST_UNCONFIRMED, NOT_RECORDED } from '../src/codex/managedAgent';
import { PromptUnconfirmed } from '../src/native/promptSender';
import { LEASE_DOC } from '../src/agentSession/inputLease';
import { effectivePaneView } from '../src/native/paneSurface';
import { SessionModel } from '../src/native/sessionModel';
import { codexProxyArgv } from '../src/runtime/herdrCoreKind';
import { withPaneReason } from '../src/views/paneContext';
import { PromptBox, PROMPT_DELIVERED } from '../src/native/promptBox';
import { hostEl } from './fixtures/dom';
import type { WireGuard } from '../src/native/agentControls';
import { hcError, preflightOutput } from './fixtures/fakeManagedHc';
import { ManagedRig, SCOPE_KEY, settle, SOCKET_DIR, VAULT, type RigClient } from './fixtures/managedRig';

const START = { cwd: `${VAULT}/notes`, scope: SCOPE_KEY, endpointId: 'local' };
const PLACEMENT = { cwd: `${VAULT}/notes`, space: null };

function textOf(model: { state: unknown }): string {
	return JSON.stringify(model.state);
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * `a`'s first message, whose turn started while nothing of it reached `a`,
 * and which Codex then stops answering in `a` only: no probe of `a`'s can
 * tell, so the start is unconfirmed (§21.1).
 */
async function unconfirmedFirst(rig: ManagedRig, a: RigClient) {
	const started = await a.agents.start(START, PLACEMENT);
	if (!started.ok) throw new Error(started.reason);
	const server = started.binding.server ?? '';
	const app = rig.server(started.binding.socket);
	app.muteAfter.add('turn/start');
	const sending = a.prompt.send(server, 'first words');
	await settle();
	app.muteAfter.clear();
	app.mute = false;
	a.codexRefused = true;
	app.dropConnections();
	await expect(sending).rejects.toBeInstanceOf(PromptUnconfirmed);
	await settle();
	const agent = a.agents.agent(started.binding);
	expect(agent.phase).toBe('unconfirmed');
	return { started, server, app, agent, bindingId: started.binding.session.bindingId };
}

describe('a managed pane in the native view (§6.1, §6.4)', () => {
	it('reads as its thread: the snapshot names it, and a session model shows its turns over the App Server', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a');
		const seeded = rig.seedBinding({ exchanges: [['hello', 'hi there']] });
		await settle();
		const tui = seeded.tui ?? '';
		const snapshot = a.watcher.snapshot(tui);
		expect(snapshot).toMatchObject({
			paneId: tui,
			agent: 'codex',
			agentSession: seeded.threadId,
			answeredByProtocol: true,
			thread: { key: `c:${seeded.binding.session.bindingId}:${seeded.threadId}` },
		});
		expect(a.watcher.unavailable?.(tui)).toBeNull();
		const model = new SessionModel({ endpointId: 'local', paneId: tui, watcher: () => a.watcher, source: () => null, threads: () => a.agents });
		model.start();
		await settle();
		expect(textOf(model)).toContain('hi there');
		expect(textOf(model)).toContain('hello');
		expect(model.loaded).toBe(true);
		model.dispose();
	});

	it('tells the view the thread\'s status once the link is live, not hc\'s from before it (§9.4)', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a');
		const seeded = rig.seedBinding();
		await settle();
		const tui = seeded.tui ?? '';
		const model = new SessionModel({ endpointId: 'local', paneId: tui, watcher: () => a.watcher, source: () => null, threads: () => a.agents });
		model.start();
		await settle(12);
		expect(a.watcher.snapshot(tui)?.agentStatus).toBe('idle');
		expect(model.agentStatus).toBe('idle');
		model.dispose();
	});

	it('shares one agent per binding: the same conversation, whichever pane opens it', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a');
		const seeded = rig.seedBinding({ tui: false });
		await settle();
		const atServer = a.agents.pane(seeded.server);
		expect(atServer?.role).toBe('server');
		expect(a.agents.agent(seeded.binding)).toBe(atServer?.agent);
	});

	it('a plain Codex terminal stays a terminal and says why, even with a stored native view', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a');
		const plain = rig.core.add({ name: 'codex', cwd: `${VAULT}/notes`, argv: ['codex'], labels: { 'obsidian-herdr.agent': 'codex' } });
		rig.sync();
		await settle();
		expect(a.watcher.unavailable?.(plain.address)).toBe(PLAIN_CODEX_REASON);
		expect(a.watcher.snapshot(plain.address)?.thread).toBeUndefined();
		const where = withPaneReason({ remote: false, kindReason: null }, a.watcher.unavailable?.(plain.address) ?? null);
		expect(effectivePaneView({ stored: 'native', fallback: 'native', ...where })).toBe('terminal');
		// Nothing it sends goes as an intent.
		await a.prompt.send(plain.address, 'hi');
		expect(a.plain).toEqual([`${plain.address}:hi`]);
	});

	it('a managed TUI on a platform the rule refuses says the rule, and stays a terminal', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a', { platformIssue: () => MANAGED_UNAVAILABLE });
		const seeded = rig.seedBinding();
		await settle();
		expect(a.agents.pane(seeded.tui ?? '')).toBeNull();
		expect(a.watcher.unavailable?.(seeded.tui ?? '')).toBe(MANAGED_UNAVAILABLE);
	});
});

describe('the terminal gate where the platform rule hides the binding (E9, §8.1)', () => {
	it('stays closed while another client holds Native input, says why, and opens once this client takes the terminal', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a', { platformIssue: () => MANAGED_UNAVAILABLE });
		const seeded = rig.seedBinding({ owner: 'native', holder: 'client-b' });
		await settle();
		const tui = seeded.tui ?? '';
		expect(a.agents.pane(tui)).toBeNull();
		expect(a.agents.terminalInputOpen(tui)).toBe(false);
		expect(a.agents.terminalInputOpen(seeded.server)).toBe(false);
		expect(a.agents.terminalInputClosed(tui)).toBe(TERMINAL_INPUT_ELSEWHERE);
		// "Take over here" in the strip is Open in terminal: the input to the terminal, by a versioned write.
		expect(await a.agents.openTerminal(tui)).toEqual({ address: tui });
		await settle();
		expect(rig.leaseDoc()?.leases[seeded.binding.session.bindingId]).toMatchObject({ owner: 'terminal', holder: null });
		expect(a.agents.terminalInputOpen(tui)).toBe(true);
		expect(a.agents.terminalInputClosed(tui)).toBeNull();
		// A plain terminal is never gated.
		const plain = rig.core.add({ name: 'shell', labels: {} });
		rig.sync();
		expect(a.agents.terminalInputOpen(plain.address)).toBe(true);
	});

	it('says why on a client that shows the binding too: this window or another holds the native view', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a');
		const seeded = rig.seedBinding({ owner: 'native', holder: 'client-a' });
		await settle();
		const tui = seeded.tui ?? '';
		expect(a.agents.terminalInputOpen(tui)).toBe(false);
		expect(a.agents.terminalInputClosed(tui)).toBe(TERMINAL_INPUT_NATIVE);
		await rig.client('b').agents.take(tui, 'native');
		await settle();
		expect(a.agents.terminalInputClosed(tui)).toBe(TERMINAL_INPUT_ELSEWHERE);
	});
});

describe('the rows (§7 rule 2, §8.3)', () => {
	it('the App Server stands for the row while the TUI is gone, and says so; then that it stopped', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a');
		const seeded = rig.seedBinding({ tui: false });
		await settle();
		const row = a.scope.list().find((pane) => pane.paneId === seeded.server);
		expect(row).toMatchObject({ agent: 'codex', title: TERMINAL_CLOSED });
		expect(a.watcher.snapshot(seeded.server)?.thread?.key).toContain(seeded.threadId);
		rig.core.finish(seeded.server);
		rig.sync();
		expect(a.scope.list().find((pane) => pane.paneId === seeded.server)?.title).toBe(SERVER_STOPPED);
	});

	it('a TUI moved to another Herdr space keeps its row where the binding started, and is no row in the other (§7 rule 1)', async () => {
		const rig = new ManagedRig();
		const spaces = [
			{ id: 'sp1', name: 'one', folder: VAULT, tabs: [], firstTerminal: null },
			{ id: 'sp2', name: 'two', folder: '/elsewhere', tabs: [], firstTerminal: null },
		];
		const a = rig.client('a', { space: { setting: 'sp1', spaces } });
		const b = rig.client('b', { space: { setting: 'sp2', spaces } });
		const seeded = rig.seedBinding({ holder: a.clientId, scope: 'space:sp1', space: 'sp1' });
		await settle();
		const tui = seeded.tui ?? '';
		const listed = (client: RigClient): string[] => client.scope.list().map((pane) => pane.paneId);
		expect(listed(a)).toEqual([tui]);
		expect(listed(b)).toEqual([]);
		// The user moves the TUI into the other space in the Herdr app.
		const raw = rig.core.terminals.get(tui);
		if (raw) raw.labels = { ...raw.labels, 'herdr.space': 'sp2' };
		rig.sync();
		await settle();
		expect(listed(a)).toEqual([tui]);
		expect(a.agents.pane(tui)?.role).toBe('tui');
		expect(a.scope.list()[0]).toMatchObject({ agent: 'codex', title: '' });
		// Never plain Codex in the space it moved to, where closing would stop only the TUI.
		expect(listed(b)).toEqual([]);
		expect(b.watcher.snapshot(tui)).toBeNull();
	});

	it('a TUI with its server running is an ordinary Codex row', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a');
		const seeded = rig.seedBinding();
		await settle();
		const rows = a.scope.list();
		expect(rows.map((pane) => pane.paneId)).toEqual([seeded.tui]);
		expect(rows[0]?.title).toBe('');
	});
});

describe('the first message is the start (§21.1)', () => {
	it('starts the thread and its first turn on one link, then commits, writes the lease and starts the TUI', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a');
		const started = await a.agents.start(START, PLACEMENT);
		if (!started.ok) throw new Error(started.reason);
		const server = started.binding.server ?? '';
		expect(a.agents.pane(server)?.role).toBe('start');
		expect(a.watcher.unavailable?.(server)).toBeNull();
		const moved: [string, string][] = [];
		a.agents.onMoved((from, to) => moved.push([from, to]));
		await a.prompt.send(server, 'first words');
		await settle();
		const labels = rig.labels(server);
		expect(labels?.thread).toMatch(/^thread-/);
		const bindingId = started.binding.session.bindingId;
		expect(rig.leaseDoc()?.leases[bindingId]).toMatchObject({ owner: 'native', holder: a.clientId, generation: 1 });
		const tui = [...rig.core.terminals.values()].find((raw) => raw.labels['gjetr.codex.role'] === 'tui');
		expect(tui).toBeDefined();
		expect(a.agents.pane(tui?.address ?? '')?.role).toBe('tui');
		expect(moved).toEqual([[server, tui?.address]]);
		const app = rig.server(started.binding.socket);
		expect(app.requests.map((r) => r.method)).toEqual(['initialize', 'thread/start', 'turn/start']);
		expect(String(app.requests[2]?.params.clientUserMessageId)).toMatch(/^gjetr:client-a:/);
		const model = new SessionModel({ endpointId: 'local', paneId: tui?.address ?? '', watcher: () => a.watcher, source: () => null, threads: () => a.agents });
		model.start();
		await settle();
		expect(textOf(model)).toContain('ok first words');
		model.dispose();
	});

	it('before the first message the terminal surface shows what to do, never the hidden App Server', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a');
		const started = await a.agents.start(START, PLACEMENT);
		if (!started.ok) throw new Error(started.reason);
		expect(a.agents.terminalPlaceholder(started.binding.server ?? '')).toBe(TERMINAL_OPENS_LATER);
	});

	it('Codex refusing the thread aborts the start: the App Server goes, nothing is left, the draft stays', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a');
		const started = await a.agents.start(START, PLACEMENT);
		if (!started.ok) throw new Error(started.reason);
		const server = started.binding.server ?? '';
		rig.server(started.binding.socket).failNext.set('thread/start', { code: -32603, message: 'boom' });
		await expect(a.prompt.send(server, 'first words')).rejects.toThrow(NOT_CONFIRMED);
		await settle();
		expect(rig.core.terminals.size).toBe(0);
		expect(rig.leaseDoc()?.leases ?? {}).toEqual({});
	});

	it('Codex refusing the first turn aborts with its words', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a');
		const started = await a.agents.start(START, PLACEMENT);
		if (!started.ok) throw new Error(started.reason);
		rig.server(started.binding.socket).failNext.set('turn/start', { code: -32600, message: 'input too long' });
		await expect(a.prompt.send(started.binding.server ?? '', 'x')).rejects.toThrow('Codex refused the first message: input too long');
		await settle();
		expect(rig.core.terminals.size).toBe(0);
	});

	it('the first message goes only once the core holds its permit: the lease names this client and the intent before turn/start', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a');
		const started = await a.agents.start(START, PLACEMENT);
		if (!started.ok) throw new Error(started.reason);
		const bindingId = started.binding.session.bindingId;
		const app = rig.server(started.binding.socket);
		let atTurnStart: unknown = 'not asked';
		app.onRequest = (method) => {
			if (method === 'turn/start') atTurnStart = rig.leaseDoc()?.leases[bindingId] ?? null;
		};
		await a.prompt.send(started.binding.server ?? '', 'first words');
		await settle();
		expect(atTurnStart).toMatchObject({
			owner: 'native',
			holder: a.clientId,
			generation: 1,
			pending: { type: 'prompt', by: a.clientId, session: 'session-a', state: 'sent', generation: 1 },
		});
		const intentId = String(app.requests.find((r) => r.method === 'turn/start')?.params.clientUserMessageId).split(':')[2];
		expect((atTurnStart as { pending: { intentId: string } }).pending.intentId).toBe(intentId);
		// Accepted: the permit is settled.
		expect(rig.leaseDoc()?.leases[bindingId]).toMatchObject({ owner: 'native', holder: a.clientId, pending: null });
	});

	it('a core that cannot be asked gives no permit: no byte of the first message reaches Codex, and the start is aborted', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a');
		const started = await a.agents.start(START, PLACEMENT);
		if (!started.ok) throw new Error(started.reason);
		const app = rig.server(started.binding.socket);
		rig.core.failNext.set('doc.get', Array.from({ length: 8 }, () => hcError('doc.get', 'internal')));
		await expect(a.prompt.send(started.binding.server ?? '', 'first words')).rejects.toThrow('Nothing was started');
		await settle();
		expect(app.requests.map((r) => r.method)).not.toContain('turn/start');
		expect(rig.core.terminals.size).toBe(0);
		expect(a.agents.pane(started.binding.server ?? '')).toBeNull();
	});

	it('a turn/started already seen is proof: a lost answer and an unreachable server do not abort the start', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a');
		const started = await a.agents.start(START, PLACEMENT);
		if (!started.ok) throw new Error(started.reason);
		const server = started.binding.server ?? '';
		const app = rig.server(started.binding.socket);
		app.autoComplete = false;
		app.swallow.add('turn/start');
		const sending = a.prompt.send(server, 'first words');
		await settle();
		// The turn has started and said so; its answer never comes, and the server cannot be reached again for a while.
		app.refuseChannels = 100;
		app.dropConnections();
		await expect(sending).resolves.toBeUndefined();
		await settle();
		expect(rig.labels(server)?.thread).toMatch(/^thread-/);
		expect(rig.core.terminals.has(server)).toBe(true);
		expect(rig.leaseDoc()?.leases[started.binding.session.bindingId]?.pending).toBeNull();
	});

	it('one failed resume probe does not abort: the next one finds the turn', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a');
		const started = await a.agents.start(START, PLACEMENT);
		if (!started.ok) throw new Error(started.reason);
		const server = started.binding.server ?? '';
		const app = rig.server(started.binding.socket);
		// The turn starts, but nothing of it reaches us: no answer, no event.
		app.muteAfter.add('turn/start');
		const sending = a.prompt.send(server, 'first words');
		await settle();
		app.muteAfter.clear();
		app.mute = false;
		app.refuseChannels = 1;
		app.dropConnections();
		await expect(sending).resolves.toBeUndefined();
		await settle();
		expect(rig.labels(server)?.thread).toMatch(/^thread-/);
		expect(rig.core.terminals.has(server)).toBe(true);
	});

	it('a first message whose fate no probe can tell is unconfirmed and published nowhere, until Codex says the thread has its turn', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a');
		const b = rig.client('b');
		const started = await a.agents.start(START, PLACEMENT);
		if (!started.ok) throw new Error(started.reason);
		const server = started.binding.server ?? '';
		const app = rig.server(started.binding.socket);
		app.muteAfter.add('turn/start');
		const sending = a.prompt.send(server, 'first words');
		await settle();
		app.muteAfter.clear();
		app.mute = false;
		app.refuseChannels = 100;
		app.dropConnections();
		const error = await sending.then(
			() => null,
			(failure: unknown) => failure,
		);
		expect(error).toBeInstanceOf(PromptUnconfirmed);
		expect((error as Error).message).not.toContain('Nothing was started');
		await settle();
		// Kept, and blocking, but never the commit point: no thread label, no TUI, no row anywhere else (§21.1).
		expect(rig.core.terminals.has(server)).toBe(true);
		expect(rig.labels(server)?.thread).toBeNull();
		expect([...rig.core.terminals.values()].some((raw) => raw.labels['gjetr.codex.role'] === 'tui')).toBe(false);
		expect(rig.leaseDoc()?.leases[started.binding.session.bindingId]?.pending).toMatchObject({ state: 'unconfirmed' });
		expect(a.agents.pane(server)?.role).toBe('start');
		b.agents.sync();
		expect(b.agents.pane(server)).toBeNull();
		await expect(a.prompt.send(server, 'again')).rejects.toThrow();
		expect(app.requests.filter((r) => r.method === 'turn/start')).toHaveLength(1);
		// Codex answers again: the next read of the core probes, finds the turn, and commits.
		app.refuseChannels = 0;
		rig.sync();
		await settle(20);
		expect(rig.labels(server)?.thread).toMatch(/^thread-/);
		expect([...rig.core.terminals.values()].some((raw) => raw.labels['gjetr.codex.role'] === 'tui')).toBe(true);
		expect(rig.leaseDoc()?.leases[started.binding.session.bindingId]?.pending).toBeNull();
	});

	it('only Codex saying the thread has no rollout means no turn: another error on the probe is not "nothing was started"', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a');
		const started = await a.agents.start(START, PLACEMENT);
		if (!started.ok) throw new Error(started.reason);
		const server = started.binding.server ?? '';
		const app = rig.server(started.binding.socket);
		app.muteAfter.add('turn/start');
		const sending = a.prompt.send(server, 'first words');
		await settle();
		app.muteAfter.clear();
		app.mute = false;
		app.failNext.set('thread/resume', { code: -32603, message: 'internal error' });
		app.dropConnections();
		await expect(sending).resolves.toBeUndefined();
		await settle();
		expect(rig.core.terminals.has(server)).toBe(true);
		expect(rig.labels(server)?.thread).toMatch(/^thread-/);
	});

	it('a first turn Codex never got is "nothing was started" on its word: the thread has no rollout', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a');
		const started = await a.agents.start(START, PLACEMENT);
		if (!started.ok) throw new Error(started.reason);
		const server = started.binding.server ?? '';
		const app = rig.server(started.binding.socket);
		app.lose.add('turn/start');
		const sending = a.prompt.send(server, 'first words');
		await settle();
		app.lose.clear();
		app.dropConnections();
		await expect(sending).rejects.toThrow(NOT_CONFIRMED);
		await settle();
		expect(rig.core.terminals.size).toBe(0);
		expect(rig.leaseDoc()?.leases ?? {}).toEqual({});
	});

	it('a commit tried again after its lost answer never takes the input back from a window that took over', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a');
		const b = rig.client('b');
		const started = await a.agents.start(START, PLACEMENT);
		if (!started.ok) throw new Error(started.reason);
		const server = started.binding.server ?? '';
		const bindingId = started.binding.session.bindingId;
		const app = rig.server(started.binding.socket);
		// The thread label lands, and its answer is lost: A owes the commit, B already sees the agent.
		app.onRequest = (method) => {
			if (method === 'turn/start') rig.core.loseAnswer.set('terminal.label', 1);
		};
		await a.prompt.send(server, 'first words');
		await settle();
		expect(rig.labels(server)?.thread).toMatch(/^thread-/);
		expect(a.agents.agent(started.binding).owesCommit).toBe(true);
		// Only B reads the core's terminals now: it sees the agent, and takes the input.
		b.scope.reset(1_000, [...rig.core.terminals.values()]);
		expect(b.agents.pane(server)?.role).toBe('server');
		await b.agents.take(server, 'native');
		await settle();
		expect(rig.leaseDoc()?.leases[bindingId]).toMatchObject({ owner: 'native', holder: b.clientId });
		// A's next read writes the commit again: the label and the TUI, never the input.
		rig.sync();
		await settle(20);
		expect(a.agents.agent(started.binding).owesCommit).toBe(false);
		expect(rig.leaseDoc()?.leases[bindingId]).toMatchObject({ owner: 'native', holder: b.clientId });
	});

	it('a start whose window went before the commit is committed from the core by the next read, on the word of Codex', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a');
		const started = await a.agents.start(START, PLACEMENT);
		if (!started.ok) throw new Error(started.reason);
		const server = started.binding.server ?? '';
		const app = rig.server(started.binding.socket);
		app.onRequest = (method) => {
			if (method === 'turn/start') rig.core.failNext.set('terminal.label', [hcError('terminal.label', 'internal')]);
		};
		await a.prompt.send(server, 'first words');
		await settle();
		expect(rig.labels(server)?.thread).toBeNull();
		// Obsidian closes before herdr-core takes the label: the retry held in memory goes with it.
		a.agents.dispose();
		const c = rig.client('c');
		await settle();
		expect(c.agents.bindings().bindings).toEqual([]);
		rig.now += UNFINISHED_GRACE_MS;
		rig.sync();
		await settle(20);
		expect(rig.labels(server)?.thread).toMatch(/^thread-/);
		expect(c.agents.bindings().bindings.map((binding) => binding.session.bindingId)).toEqual([started.binding.session.bindingId]);
		expect(c.agents.bindings().unfinished).toEqual([]);
		expect([...rig.core.terminals.values()].some((raw) => raw.labels['gjetr.codex.role'] === 'tui')).toBe(true);
	});

	it('a start left with a thread Codex never ran a turn on stays unfinished for Remove: nobody commits it or takes it away', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a');
		const started = await a.agents.start(START, PLACEMENT);
		if (!started.ok) throw new Error(started.reason);
		const server = started.binding.server ?? '';
		const app = rig.server(started.binding.socket);
		app.lose.add('turn/start');
		void a.prompt.send(server, 'first words').catch(() => undefined);
		await settle();
		// The window goes while the first turn's answer is still awaited.
		a.agents.dispose();
		const c = rig.client('c');
		rig.now += UNFINISHED_GRACE_MS;
		rig.sync();
		await settle(20);
		expect(rig.core.terminals.has(server)).toBe(true);
		expect(rig.labels(server)?.thread).toBeNull();
		expect(c.agents.bindings().unfinished.map((start) => start.address)).toEqual([server]);
	});

	it('a thread label that cannot be written after a good turn is said, and written once herdr-core takes it', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a');
		const started = await a.agents.start(START, PLACEMENT);
		if (!started.ok) throw new Error(started.reason);
		const server = started.binding.server ?? '';
		// The commit's label, after the first turn started (the label beside it, `gjetr.codex.first`, is taken).
		rig.server(started.binding.socket).onRequest = (method) => {
			if (method === 'turn/start') rig.core.failNext.set('terminal.label', [hcError('terminal.label', 'internal')]);
		};
		await a.prompt.send(server, 'first words');
		await settle();
		const agent = a.agents.agent(started.binding);
		expect(rig.labels(server)?.thread).toBeNull();
		expect(agent.problem).toContain(NOT_RECORDED);
		// herdr-core answers again: the next read of the terminals records it.
		rig.sync();
		await settle();
		expect(rig.labels(server)?.thread).toMatch(/^thread-/);
		expect(agent.problem).toBeNull();
		const b = rig.client('b');
		await settle();
		expect(b.agents.bindings().bindings.map((binding) => binding.session.bindingId)).toEqual([started.binding.session.bindingId]);
	});

	it('a thread label write herdr-core never answers is tried again on the wake timer, with no news from the core', async () => {
		const rig = new ManagedRig();
		const woken: number[] = [];
		const a = rig.client('a', { callDeadlineMs: 30, wakeDelay: (ms) => (woken.push(ms), Math.min(ms, 5)) });
		const started = await a.agents.start(START, PLACEMENT);
		if (!started.ok) throw new Error(started.reason);
		const server = started.binding.server ?? '';
		// The core goes on with its heartbeats but never answers the commit's label (the mark before it is taken).
		rig.server(started.binding.socket).onRequest = (method) => {
			if (method === 'turn/start') rig.core.holdNext.set('terminal.label', [new Promise<void>(() => undefined)]);
		};
		await a.prompt.send(server, 'first words');
		await wait(80);
		await settle();
		const agent = a.agents.agent(started.binding);
		expect(rig.labels(server)?.thread).toMatch(/^thread-/);
		expect(agent.owesCommit).toBe(false);
		expect(agent.problem).toBeNull();
		expect(woken).toContain(COMMIT_RETRY_MS);
		expect([...rig.core.terminals.values()].filter((raw) => raw.labels['gjetr.codex.role'] === 'tui')).toHaveLength(1);
	});

	it('Try again writes an owed thread label now, without waiting for the wake timer', async () => {
		const rig = new ManagedRig();
		// A wake far longer than the test: only Try again can write it.
		const a = rig.client('a', { callDeadlineMs: 30, wakeDelay: (ms) => ms * 1_000 });
		const started = await a.agents.start(START, PLACEMENT);
		if (!started.ok) throw new Error(started.reason);
		const server = started.binding.server ?? '';
		rig.server(started.binding.socket).onRequest = (method) => {
			if (method === 'turn/start') rig.core.holdNext.set('terminal.label', [new Promise<void>(() => undefined)]);
		};
		await a.prompt.send(server, 'first words');
		await wait(80);
		await settle();
		const agent = a.agents.agent(started.binding);
		expect(agent.owesCommit).toBe(true);
		const conversation = agent.open(() => undefined);
		expect(conversation.facts().problem).toContain(NOT_RECORDED);
		conversation.retry();
		await settle();
		expect(rig.labels(server)?.thread).toMatch(/^thread-/);
		expect(agent.owesCommit).toBe(false);
		expect(conversation.facts().problem).toBeNull();
		conversation.close();
		a.agents.dispose();
	});

	it('another client never sees an uncommitted start as an agent, and lists it as unfinished only after the grace', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a');
		const b = rig.client('b');
		const started = await a.agents.start(START, PLACEMENT);
		if (!started.ok) throw new Error(started.reason);
		b.agents.sync();
		expect(b.agents.pane(started.binding.server ?? '')).toBeNull();
		expect(b.agents.bindings().unfinished).toEqual([]);
		expect(a.agents.bindings().unfinished).toEqual([]);
		rig.now += UNFINISHED_GRACE_MS;
		b.agents.sync();
		expect(b.agents.bindings().unfinished).toEqual([{ address: started.binding.server, bindingId: started.binding.session.bindingId }]);
		// Its own start, still held, is never unfinished.
		a.agents.sync();
		expect(a.agents.bindings().unfinished).toEqual([]);
	});

	it('a first message left unconfirmed by a passing Codex error is asked again on its own timer, with no news from the core', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a');
		const { server, agent, bindingId } = await unconfirmedFirst(rig, a);
		// Codex answers this window again; herdr-core has nothing new to say.
		a.codexRefused = false;
		await wait(80);
		await settle();
		expect(agent.phase).toBe('thread');
		expect(rig.labels(server)?.thread).toMatch(/^thread-/);
		expect(rig.leaseDoc()?.leases[bindingId]?.pending).toBeNull();
	});

	it('once a probe confirms the first message, the agent holds nothing for Send anyway, also where the TUI did not start', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a');
		const { server, agent } = await unconfirmedFirst(rig, a);
		expect(a.prompt.unconfirmed?.(server)).toMatchObject({ intentId: agent.firstIntentId });
		const intentId = agent.firstIntentId ?? '';
		expect(a.prompt.delivered?.(server, intentId)).toBeNull();
		rig.core.failNext.set('terminal.run', [hcError('terminal.run', 'internal')]);
		a.codexRefused = false;
		await wait(80);
		await settle();
		expect(agent.phase).toBe('thread');
		// The tab stays on the server's address; nothing there offers to send the delivered message again.
		expect(a.agents.pane(server)?.role).toBe('server');
		expect(a.prompt.unconfirmed?.(server)).toBeNull();
		// The box learns it was delivered, with its words, to clear an unchanged draft (§10.3).
		expect(a.prompt.delivered?.(server, intentId)).toEqual({ text: 'first words' });
	});

	it('the prompt box offers no Send anyway for a first message no probe could tell, and says once it was delivered (§21.1, §21.2)', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a');
		const started = await a.agents.start(START, PLACEMENT);
		if (!started.ok) throw new Error(started.reason);
		const server = started.binding.server ?? '';
		const app = rig.server(started.binding.socket);
		const { el, host } = hostEl();
		const notices: string[] = [];
		// The tab follows the row to the TUI once it starts (§7 rule 8), and the box with it.
		let address = server;
		a.agents.onMoved((from, to) => {
			if (from === address) address = to;
		});
		const box = new PromptBox({ paneId: () => address, sender: a.prompt, notify: (message) => notices.push(message) });
		box.mount(host);
		box.setStatus('idle');
		app.muteAfter.add('turn/start');
		el.find('herdr-native-prompt-input').value = 'first words';
		const sending = box.send();
		await settle();
		app.muteAfter.clear();
		app.mute = false;
		a.codexRefused = true;
		app.dropConnections();
		await sending;
		await settle();
		const agent = a.agents.agent(started.binding);
		expect(agent.phase).toBe('unconfirmed');
		box.refresh();
		const receipt = el.find('herdr-native-prompt-receipt');
		expect(receipt.hasClass('herdr-is-hidden')).toBe(false);
		expect(receipt.find('herdr-native-prompt-receipt-text').textContent).toBe(FIRST_UNCONFIRMED);
		// The agent refuses every send in this phase, Send anyway too: the box does not offer it. Try again stays on the problem line.
		expect(el.findAll('herdr-native-prompt-send-anyway')).toHaveLength(0);
		expect(el.findAll('herdr-native-prompt-receipt-warning')).toHaveLength(0);
		expect(el.find('herdr-native-prompt-input').value).toBe('first words');
		a.codexRefused = false;
		await wait(80);
		await settle();
		expect(agent.phase).toBe('thread');
		box.refresh();
		expect(receipt.find('herdr-native-prompt-receipt-text').textContent).toBe(PROMPT_DELIVERED);
		expect(el.find('herdr-native-prompt-input').value).toBe('');
		expect(notices).toEqual([]);
	});

	it('Try again in the unconfirmed phase asks Codex now, without waiting out the rest', async () => {
		const rig = new ManagedRig();
		// A rest between probes far longer than the test: only Try again can ask.
		const a = rig.client('a', { agentOptions: { reconnectDelay: (attempt) => (attempt >= FIRST_PROBE_TRIES ? 600_000 : 5) } });
		const { server, agent } = await unconfirmedFirst(rig, a);
		const conversation = agent.open(() => undefined);
		expect(conversation.facts().problem).toBe(FIRST_UNCONFIRMED);
		a.codexRefused = false;
		conversation.retry();
		await wait(40);
		await settle();
		expect(agent.phase).toBe('thread');
		expect(rig.labels(server)?.thread).toMatch(/^thread-/);
		conversation.close();
	});

	it('a client that read an unfinished start inside its grace commits it once the grace ends, with no news from the core', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a');
		const started = await a.agents.start(START, PLACEMENT);
		if (!started.ok) throw new Error(started.reason);
		const server = started.binding.server ?? '';
		rig.server(started.binding.socket).onRequest = (method) => {
			if (method === 'turn/start') rig.core.failNext.set('terminal.label', [hcError('terminal.label', 'internal')]);
		};
		await a.prompt.send(server, 'first words');
		await settle();
		a.agents.dispose();
		const c = rig.client('c', { wakeDelay: (ms) => Math.min(ms, 5) });
		await settle();
		expect(c.agents.bindings().unfinished).toEqual([]);
		// The grace ends; the core stays quiet.
		rig.now += UNFINISHED_GRACE_MS;
		await wait(80);
		await settle(20);
		expect(rig.labels(server)?.thread).toMatch(/^thread-/);
		expect(c.agents.bindings().bindings.map((binding) => binding.session.bindingId)).toEqual([started.binding.session.bindingId]);
	});

	it('a start another window committed while this one waited on Codex leaves the unconfirmed phase here, its first intent settled', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a');
		const b = rig.client('b');
		const { server, agent, bindingId, app } = await unconfirmedFirst(rig, a);
		// B reads the start after the grace, and Codex tells B the thread has its turn: B commits it.
		rig.now += UNFINISHED_GRACE_MS;
		rig.sync();
		await settle(20);
		expect(rig.labels(server)?.thread).toMatch(/^thread-/);
		expect(b.agents.bindings().bindings.map((binding) => binding.session.bindingId)).toEqual([bindingId]);
		// A, which Codex still does not answer, follows the published thread.
		expect(agent.phase).toBe('thread');
		expect(agent.binding.session.sessionId).toBe(rig.labels(server)?.thread);
		expect(rig.leaseDoc()?.leases[bindingId]).toMatchObject({ owner: 'native', holder: a.clientId, pending: null });
		const tui = [...rig.core.terminals.values()].find((raw) => raw.labels['gjetr.codex.role'] === 'tui')?.address ?? '';
		expect(a.agents.pane(tui)?.role).toBe('tui');
		expect(a.agents.blockedReason(tui)).toBeNull();
		// Codex answers A again: the next message goes, once.
		a.codexRefused = false;
		const model = new SessionModel({ endpointId: 'local', paneId: tui, watcher: () => a.watcher, source: () => null, threads: () => a.agents });
		model.start();
		await settle(20);
		await a.prompt.send(tui, 'second words');
		await settle();
		expect(app.requests.filter((request) => request.method === 'turn/start')).toHaveLength(2);
		model.dispose();
	});

	it('two windows committing the same start write the same thread label harmlessly: one turn, one TUI, the input left as it was', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a');
		const b = rig.client('b');
		const started = await a.agents.start(START, PLACEMENT);
		if (!started.ok) throw new Error(started.reason);
		const server = started.binding.server ?? '';
		const bindingId = started.binding.session.bindingId;
		const app = rig.server(started.binding.socket);
		app.onRequest = (method) => {
			if (method === 'turn/start') rig.core.failNext.set('terminal.label', [hcError('terminal.label', 'internal')]);
		};
		await a.prompt.send(server, 'first words');
		await settle();
		expect(a.agents.agent(started.binding).owesCommit).toBe(true);
		// One read: A writes the commit it owes, and B, past the grace, commits from the core.
		rig.now += UNFINISHED_GRACE_MS;
		rig.sync();
		await settle(30);
		expect(rig.labels(server)?.thread).toMatch(/^thread-/);
		expect(a.agents.agent(started.binding).owesCommit).toBe(false);
		expect(b.agents.bindings().bindings.map((binding) => binding.session.bindingId)).toEqual([bindingId]);
		expect([...rig.core.terminals.values()].filter((raw) => raw.labels['gjetr.codex.role'] === 'tui' && raw.state === 'live')).toHaveLength(1);
		expect(app.requests.filter((request) => request.method === 'turn/start')).toHaveLength(1);
		expect(rig.leaseDoc()?.leases[bindingId]).toMatchObject({ owner: 'native', holder: a.clientId, pending: null });
	});

	it('the first turn is sent only once its thread is recorded in herdr-core: a core that does not take it starts nothing', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a');
		const started = await a.agents.start(START, PLACEMENT);
		if (!started.ok) throw new Error(started.reason);
		const server = started.binding.server ?? '';
		const app = rig.server(started.binding.socket);
		app.onRequest = (method) => {
			if (method === 'thread/start') rig.core.failNext.set('terminal.label', [hcError('terminal.label', 'internal')]);
		};
		await expect(a.prompt.send(server, 'first words')).rejects.toThrow(FIRST_NOT_RECORDED);
		await settle();
		expect(app.requests.map((request) => request.method)).not.toContain('turn/start');
		expect(rig.core.terminals.size).toBe(0);
		expect(rig.leaseDoc()?.leases ?? {}).toEqual({});
	});

	it('a mark herdr-core never answers ends the start with FIRST_NOT_RECORDED, and a server a failed cleanup left is unfinished later', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a', { callDeadlineMs: 30 });
		const started = await a.agents.start(START, PLACEMENT);
		if (!started.ok) throw new Error(started.reason);
		const server = started.binding.server ?? '';
		const app = rig.server(started.binding.socket);
		const never = new Promise<void>(() => undefined);
		// The core goes on with its heartbeats but answers neither the mark nor the cleanup's kill.
		app.onRequest = (method) => {
			if (method === 'thread/start') {
				rig.core.holdNext.set('terminal.label', [never]);
				rig.core.holdNext.set('terminal.kill', [never]);
			}
		};
		const sending = a.prompt.send(server, 'first words').then(
			() => 'sent',
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);
		const outcome = await Promise.race([sending, wait(1_000).then(() => 'still starting')]);
		expect(outcome).toBe(FIRST_NOT_RECORDED);
		expect(a.agents.agent(started.binding).phase).toBe('aborted');
		expect(app.requests.map((request) => request.method)).not.toContain('turn/start');
		// The server stayed: it is no row anywhere, and once its grace is over every window lists it for Remove.
		expect(rig.core.terminals.get(server)?.state).toBe('live');
		const b = rig.client('b');
		rig.now += UNFINISHED_GRACE_MS;
		rig.sync();
		await settle();
		expect(a.agents.bindings().unfinished.map((start) => start.address)).toEqual([server]);
		expect(b.agents.bindings().unfinished.map((start) => start.address)).toEqual([server]);
	});

	it('a permit write herdr-core never answers counts as a lost answer: read again, written again, and the first message goes once', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a', { callDeadlineMs: 30 });
		const started = await a.agents.start(START, PLACEMENT);
		if (!started.ok) throw new Error(started.reason);
		const app = rig.server(started.binding.socket);
		rig.core.holdNext.set('doc.set', [new Promise<void>(() => undefined)]);
		const sending = a.prompt.send(started.binding.server ?? '', 'first words').then(
			() => 'sent',
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);
		expect(await Promise.race([sending, wait(1_000).then(() => 'still starting')])).toBe('sent');
		expect(app.requests.filter((request) => request.method === 'turn/start')).toHaveLength(1);
	});

	it('a client the platform rule refuses never recovers an unfinished start: no probe, no commit, no TUI; once the grace ends on a quiet core it lists it for Remove and tells the settings', async () => {
		const rig = new ManagedRig();
		const bindingId = rig.bindingId();
		const threadId = 'thread-left';
		const socket = socketPath(SOCKET_DIR, bindingId, 1);
		const app = rig.server(socket);
		// A start whose window marked its thread and sent its first turn, then went before the commit.
		app.seed(threadId, [['first words', 'ok first words']], `${VAULT}/notes`);
		rig.core.listening.add(socket);
		const server = rig.core.add({
			name: serverTerminalName(bindingId),
			cwd: `${VAULT}/notes`,
			labels: {
				...serverLabels({ bindingId, scope: SCOPE_KEY, generation: 1, socket, codex: { path: '/usr/bin/codex', version: '0.174.0' }, startedAt: rig.now }),
				...firstLabels(threadId),
			},
		}).address;
		const woken: number[] = [];
		let told = 0;
		const mac = rig.client('mac', {
			platformIssue: () => MANAGED_UNAVAILABLE,
			wakeDelay: (ms) => (woken.push(ms), Math.min(ms, 5)),
			preflight: { startsChanged: () => void told++ },
		});
		await settle();
		// Inside the grace: nothing for Remove yet, and a read of the core is set up for when it ends.
		expect(mac.agents.bindings().unfinished).toEqual([]);
		expect(mac.agents.unfinishedStarts()).toEqual([]);
		// (The rig's clock stands still while the shortened wait passes, so the wake finds the grace running and asks again.)
		expect(woken.length).toBeGreaterThan(0);
		expect(new Set(woken)).toEqual(new Set([UNFINISHED_GRACE_MS]));
		// The grace ends. The settings drawn before the wake read the list as it is now, not as last read.
		rig.now += UNFINISHED_GRACE_MS;
		expect(mac.agents.unfinishedStarts()).toEqual([{ address: server, bindingId }]);
		// The core stays quiet; the wake reads it, and the settings hear of it.
		await wait(40);
		await settle(20);
		expect(app.requests.filter((request) => request.method === 'thread/resume')).toHaveLength(0);
		expect(rig.labels(server)?.thread).toBeNull();
		expect([...rig.core.terminals.values()].filter((raw) => raw.labels['gjetr.codex.role'] === 'tui')).toHaveLength(0);
		expect(mac.agents.bindings().unfinished).toEqual([{ address: server, bindingId }]);
		expect(told).toBe(1);
		// No recovery means nothing more to wake for.
		const wakes = woken.length;
		await wait(40);
		expect(woken).toHaveLength(wakes);
		// Remove works from here: the server goes, and nothing was published.
		expect(await mac.bootstrap.removeUnfinished(server)).toBe(true);
		expect(rig.core.terminals.has(server)).toBe(false);
		await settle(10);
		expect(mac.agents.unfinishedStarts()).toEqual([]);
		expect(told).toBe(2);
	});

	it('a probe that came before the first turn reached Codex is asked again after a rest: the turn that landed is committed', async () => {
		const rig = new ManagedRig();
		const bindingId = rig.bindingId();
		const threadId = 'thread-late';
		const socket = socketPath(SOCKET_DIR, bindingId, 1);
		const app = rig.server(socket);
		// A start whose window marked its thread, and whose first turn has not reached Codex yet.
		app.seed(threadId, [], `${VAULT}/notes`);
		rig.core.listening.add(socket);
		const server = rig.core.add({
			name: serverTerminalName(bindingId),
			cwd: `${VAULT}/notes`,
			labels: {
				...serverLabels({ bindingId, scope: SCOPE_KEY, generation: 1, socket, codex: { path: '/usr/bin/codex', version: '0.174.0' }, startedAt: rig.now }),
				...firstLabels(threadId),
			},
		}).address;
		const b = rig.client('b');
		rig.now += UNFINISHED_GRACE_MS;
		rig.sync();
		await settle(20);
		expect(app.requests.filter((request) => request.method === 'thread/resume')).toHaveLength(1);
		expect(rig.labels(server)?.thread).toBeNull();
		// The first turn lands; then its window goes. A later read asks again.
		app.seed(threadId, [['first words', 'ok first words']], `${VAULT}/notes`);
		rig.now += RECOVER_REST_MS;
		rig.sync();
		await settle(20);
		expect(rig.labels(server)?.thread).toBe(threadId);
		expect(b.agents.bindings().bindings.map((binding) => binding.session.bindingId)).toEqual([bindingId]);
	});
});

describe('the preflight of a connection (§8.1, §11.1)', () => {
	it('offers the start only once the check of this connection passed, says why when it failed, and checks again on the next connection', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a');
		expect(a.agents.startIssue()).not.toBeNull();
		await a.agents.checkPreflight(VAULT);
		expect(a.agents.startIssue()).toBeNull();
		expect(rig.core.methods('a').filter((method) => method === 'machine.exec')).toHaveLength(1);
		// Codex too old on the host: the next connection's check says so, and nothing is offered.
		rig.core.preflight = preflightOutput({ ver: 'codex-cli 0.160.0' });
		a.agents.forgetPreflight();
		expect(a.agents.startIssue()).not.toBeNull();
		await a.agents.checkPreflight(VAULT);
		expect(a.agents.startIssue()).toContain('0.160.0');
		// The platform rule first: nothing is asked of the host where it says no.
		const b = rig.client('b', { platformIssue: () => MANAGED_UNAVAILABLE });
		await b.agents.checkPreflight(VAULT);
		expect(b.agents.startIssue()).toBe(MANAGED_UNAVAILABLE);
		expect(rig.core.methods('b')).not.toContain('machine.exec');
	});

	it('a read finding it not run while connected asks it once, and says when it answered', async () => {
		const rig = new ManagedRig();
		let live = false;
		let changed = 0;
		const a = rig.client('a', {
			preflight: { preflightCwd: VAULT, live: () => live, offerChanged: () => changed++ },
		});
		// Not connected: nothing is asked.
		expect(a.agents.offer()).toEqual({ state: 'unchecked' });
		expect(a.agents.startIssue()).toBe(PREFLIGHT_NOT_RUN);
		live = true;
		expect(a.agents.offer()).toEqual({ state: 'checking' });
		expect(a.agents.startIssue()).toBe(PREFLIGHT_NOT_RUN);
		await settle();
		expect(rig.core.methods('a').filter((method) => method === 'machine.exec')).toHaveLength(1);
		expect(changed).toBe(1);
		expect(a.agents.offer()).toMatchObject({ state: 'offered', version: '0.174.0' });
		expect(a.agents.startIssue()).toBeNull();
		// The platform rule says no: that is the answer, and nothing more is asked.
		const b = rig.client('b', {
			platformIssue: () => MANAGED_UNAVAILABLE,
			preflight: { preflightCwd: VAULT, live: () => true },
		});
		expect(b.agents.offer()).toEqual({ state: 'refused', reason: MANAGED_UNAVAILABLE });
		await settle();
		expect(rig.core.methods('b')).not.toContain('machine.exec');
	});

	it('an answer asked on a connection that went is not kept for the next one', async () => {
		const rig = new ManagedRig();
		let changed = 0;
		const a = rig.client('a', { preflight: { preflightCwd: VAULT, live: () => false, offerChanged: () => changed++ } });
		const asked = a.agents.checkPreflight(VAULT);
		expect(a.agents.offer()).toEqual({ state: 'checking' });
		a.agents.forgetPreflight();
		await asked;
		await settle();
		expect(a.agents.offer()).toEqual({ state: 'unchecked' });
		expect(changed).toBe(0);
		// The next connection's own check is asked, not folded into the one that went.
		await a.agents.checkPreflight(VAULT);
		expect(a.agents.startIssue()).toBeNull();
		expect(changed).toBe(1);
		expect(rig.core.methods('a').filter((method) => method === 'machine.exec')).toHaveLength(2);
	});

	it("an agent's own Codex check, for its TUI or a restart, never stands for the connection's", async () => {
		const rig = new ManagedRig();
		const a = rig.client('a');
		await a.agents.checkPreflight(VAULT);
		expect(a.agents.startIssue()).toBeNull();
		// The agent's Codex is gone from the host; the connection's default one still works.
		const seeded = rig.seedBinding({ tui: false });
		await settle();
		rig.core.failNext.set('machine.exec', [hcError('machine.exec', 'internal')]);
		const opened = await a.agents.openTerminal(seeded.server);
		expect(opened && 'problem' in opened ? opened.problem : null).toContain('check');
		expect(a.agents.startIssue()).toBeNull();
		rig.core.finish(seeded.server);
		rig.sync();
		await settle();
		rig.core.failNext.set('machine.exec', [hcError('machine.exec', 'internal')]);
		expect(await a.agents.restart(seeded.server)).toContain('check');
		expect(a.agents.startIssue()).toBeNull();
	});
});

describe('senders for managed panes (§10.2)', () => {
	it('keys and the screen are refused; the prompt goes as an intent', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a');
		const seeded = rig.seedBinding();
		await settle();
		const calls: string[] = [];
		const inner: WireGuard = {
			keys: () => ({ sendKeys: (paneId) => (calls.push(`keys:${paneId}`), Promise.resolve()) }),
			screen: () => ({
				read: (paneId) => (calls.push(`read:${paneId}`), Promise.resolve('')),
				press: (paneId) => (calls.push(`press:${paneId}`), Promise.resolve()),
				type: (paneId) => (calls.push(`type:${paneId}`), Promise.resolve()),
			}),
			prompt: (sender) => sender,
		};
		const guard = managedGuard(inner, () => a.agents);
		const tui = seeded.tui ?? '';
		await expect(guard.keys({ sendKeys: () => Promise.resolve() }).sendKeys(tui, ['Enter'])).rejects.toThrow(MANAGED_NO_KEYS);
		const screen = guard.screen({ read: () => Promise.resolve(''), press: () => Promise.resolve(), type: () => Promise.resolve() });
		await expect(screen.read(tui)).rejects.toThrow(MANAGED_NO_KEYS);
		await expect(screen.type(tui, 'x')).rejects.toThrow(MANAGED_NO_KEYS);
		expect(calls).toEqual([]);
		const model = new SessionModel({ endpointId: 'local', paneId: tui, watcher: () => a.watcher, source: () => null, threads: () => a.agents });
		model.start();
		await settle();
		await a.prompt.send(tui, 'second');
		await settle();
		expect(a.plain).toEqual([]);
		expect(textOf(model)).toContain('ok second');
		model.dispose();
	});
});

describe('the input lease in hc (§10.1)', () => {
	it('a permit write answered past its deadline that lands after the read again blocks nothing: nothing went, and the next message goes', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a', { callDeadlineMs: 30 });
		const seeded = rig.seedBinding();
		await settle();
		const tui = seeded.tui ?? '';
		const bindingId = seeded.binding.session.bindingId;
		const model = new SessionModel({ endpointId: 'local', paneId: tui, watcher: () => a.watcher, source: () => null, threads: () => a.agents });
		model.start();
		await settle();
		let land = (): void => undefined;
		rig.core.holdNext.set('doc.set', [new Promise<void>((resolve) => (land = resolve))]);
		await expect(a.prompt.send(tui, 'second')).rejects.toThrow();
		expect(seeded.app.requests.filter((request) => request.method === 'turn/start')).toHaveLength(0);
		// The write reaches the core now, at the version it was made at.
		land();
		await wait(10);
		await settle();
		expect(rig.leaseDoc()?.leases[bindingId]?.pending).toBeNull();
		await a.prompt.send(tui, 'third');
		await settle();
		expect(textOf(model)).toContain('ok third');
		expect(seeded.app.requests.filter((request) => request.method === 'turn/start')).toHaveLength(1);
		model.dispose();
	});

	it('maps a stale write to conflict, a missing document to version 0, and throws any other failure', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a');
		const doc = hcLeaseDoc(() => a.requester);
		expect(await doc.get()).toEqual({ value: null, version: 0 });
		expect(await doc.set({ v: 1, leases: {} }, 0)).toBe('ok');
		expect(await doc.set({ v: 1, leases: {} }, 0)).toBe('conflict');
		rig.core.failNext.set('doc.set', [hcError('doc.set', 'internal')]);
		await expect(doc.set({ v: 1, leases: {} }, 1)).rejects.toThrow();
		await expect(hcLeaseDoc(() => null).get()).rejects.toThrow('not connected');
	});

	it('keeps each port fresh from doc events, and forgets the owner while disconnected', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a');
		const seeded = rig.seedBinding({ owner: 'native', holder: 'client-a' });
		await settle();
		const lease = a.leases.lease(seeded.binding.session.bindingId);
		await settle();
		expect(lease.read()).toBe(true);
		expect(lease.lease()).toMatchObject({ owner: 'native', holder: 'client-a' });
		const heard: string[] = [];
		a.leases.on((bindingId) => heard.push(bindingId));
		const b = rig.client('b');
		await b.leases.lease(seeded.binding.session.bindingId).take('terminal', 1);
		await settle();
		expect(lease.lease()).toMatchObject({ owner: 'terminal', holder: null });
		expect(heard).toContain(seeded.binding.session.bindingId);
		a.disconnect();
		expect(lease.read()).toBe(false);
		await a.connect();
		expect(lease.read()).toBe(true);
	});

	it('an aborted start drops its lease only while it is still the start’s own: same generation, this holder, its intent', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a');
		const one = rig.seedBinding({ holder: 'client-a' });
		const two = rig.seedBinding({ holder: 'client-b' });
		const three = rig.seedBinding({ holder: 'client-a', generation: 2 });
		await settle();
		await a.leases.remove(two.binding, { intentId: null });
		await a.leases.remove({ ...three.binding, session: { ...three.binding.session, generation: 1 } }, { intentId: null });
		expect(Object.keys(rig.leaseDoc()?.leases ?? {}).sort()).toEqual([one, two, three].map((seed) => seed.binding.session.bindingId).sort());
		await a.leases.lease(one.binding.session.bindingId).permit({ intentId: 'first', type: 'prompt', generation: 1 });
		await a.leases.remove(one.binding, { intentId: 'another' });
		expect(rig.leaseDoc()?.leases[one.binding.session.bindingId]).toBeDefined();
		await a.leases.remove(one.binding, { intentId: 'first' });
		expect(rig.leaseDoc()?.leases[one.binding.session.bindingId]).toBeUndefined();
	});

	it('create writes the native owner; remove drops only that binding', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a');
		const one = rig.seedBinding();
		const two = rig.seedBinding();
		await settle();
		await a.leases.remove(one.binding);
		expect(Object.keys(rig.leaseDoc()?.leases ?? {})).toEqual([two.binding.session.bindingId]);
		await a.leases.create(one.binding);
		expect(rig.leaseDoc()?.leases[one.binding.session.bindingId]).toMatchObject({ owner: 'native', holder: 'client-a' });
	});

	it('a store on its own reads nothing until asked', async () => {
		const store = new HcLeaseStore({ send: () => null, client: { clientId: 'x', session: 's' } });
		expect(store.lease('b').read()).toBe(false);
		await store.refresh();
		expect(store.lease('b').lease()).toBeNull();
		store.docChanged('another-doc');
		store.docChanged(LEASE_DOC);
	});
});

describe('platform and transport', () => {
	it('the hidden preview opens a Linux host over SSH from a Linux or macOS desktop, and nothing else', () => {
		expect(managedPlatform({ target: 'ssh', device: 'desktop', clientOs: 'darwin' })).toBe(MANAGED_UNAVAILABLE);
		expect(managedPlatform({ target: 'ssh', device: 'desktop', clientOs: 'darwin', preview: true })).toBeNull();
		expect(managedPlatform({ target: 'ssh', device: 'desktop', clientOs: 'linux', preview: true })).toBeNull();
		expect(managedPlatform({ target: 'ssh', device: 'desktop', clientOs: 'win32', preview: true })).toBe(MANAGED_UNAVAILABLE);
		expect(managedPlatform({ target: 'ssh', device: 'phone', clientOs: 'darwin', preview: true })).toBe(MANAGED_UNAVAILABLE);
		expect(managedPlatform({ target: 'local', device: 'desktop', clientOs: 'linux' })).toBeNull();
	});

	it('reaches a remote App Server through `codex app-server proxy` over ssh, every word quoted', () => {
		expect(codexProxyArgv('lasse@xl', '/home/lasse/.local/bin/codex', '/run/user/1000/gjetr/codex/a b.1.sock')).toEqual([
			'ssh',
			'-T',
			...HC_SSH_OPTIONS,
			'lasse@xl',
			"exec /home/lasse/.local/bin/codex app-server proxy --sock '/run/user/1000/gjetr/codex/a b.1.sock'",
		]);
	});

	it('offers steer and Stop from the tested version on, and neither before the server has said its version', () => {
		expect(codexCapabilities(null)).toEqual({ steer: false, interrupt: false });
		expect(codexCapabilities('0.171.0')).toEqual({ steer: false, interrupt: false });
		expect(codexCapabilities('0.172.0')).toEqual({ steer: true, interrupt: true });
		expect(codexCapabilities('0.174.0')).toEqual({ steer: true, interrupt: true });
	});
});
