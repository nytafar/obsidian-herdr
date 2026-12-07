/**
 * Managed Codex on herdr-core (spec 0.12.0, §7, §8.2 as amended by §21.1):
 * every row of the start's failure table, the commit point, the TUI's
 * mutual exclusion, the bindings each scope sees on a shared core, the
 * hidden server terminal, and "Start agent here" with `managed`. Every core
 * is a fake with versioned documents that records what it was asked.
 */

import { describe, expect, it } from 'vitest';
import type { ActionHost } from '../src/actions';
import { HcActions, type HcActionScope } from '../src/hc/actions';
import {
	CODEX_UPDATED,
	collectManagedBindings,
	hcScopeKey,
	HcManagedCodex,
	NOT_CONFIRMED,
	SERVER_WAIT_MS,
	type ManagedStartRequest,
} from '../src/hc/managedCodex';
import { toHcPaneState } from '../src/hc/model';
import { HcScope } from '../src/hc/scope';
import { firstLabels, MANAGED_UNAVAILABLE, serverLabels, UNFINISHED_GRACE_MS, type ManagedBinding } from '../src/codex/managed';
import type { PaneView } from '../src/native/renderMode';
import { newRuntime, type RuntimeConfig } from '../src/runtimes';
import { AgentCatalogs } from '../src/agents/catalogs';
import { endpointOf } from '../src/connection';
import { createHerdrCoreKind } from '../src/runtime/herdrCoreKind';
import { startMenuItems } from '../src/views/startMenu';
import { DEFAULT_SETTINGS } from '../src/settings';
import { FakeManagedCore, hcError, preflightOutput } from './fixtures/fakeManagedHc';

const ID_A = 'aaaaaaaa-1111-4111-8111-111111111111';
const ID_B = 'bbbbbbbb-2222-4222-8222-222222222222';
const ID_C = 'aaaaaaaa-3333-4333-8333-333333333333';
const DIR = '/run/user/1000/gjetr/codex';
const SPACE = 'space:sp1';

interface Clock {
	now: () => number;
	sleep: (ms: number) => Promise<void>;
}

function clock(): Clock {
	let now = 0;
	return {
		now: () => now,
		sleep: (ms) => {
			now += ms;
			return Promise.resolve();
		},
	};
}

function managed(
	core: FakeManagedCore,
	options: { client?: string; ids?: string[]; time?: Clock; frozen?: boolean } = {},
): HcManagedCodex {
	const client = options.client ?? 'a';
	const ids = [...(options.ids ?? [ID_A])];
	const time = options.time ?? clock();
	const snapshot = options.frozen ? core.list() : null;
	return new HcManagedCodex({
		send: () => core.requester(client),
		terminals: () => snapshot ?? core.list(),
		probe: (socket) => (core.listening.has(socket) ? Promise.resolve() : Promise.reject(new Error('ENOENT'))),
		sleep: time.sleep,
		now: time.now,
		newBindingId: () => ids.shift() ?? 'ffffffff-0000-4000-8000-000000000000',
	});
}

const REQUEST = { cwd: '/home/lasse/hvelv/notes', scope: SPACE, endpointId: 'local' };
const PLACEMENT = { cwd: '/home/lasse/hvelv/notes', space: { id: 'sp1' } };

async function started(manager: HcManagedCodex, request: ManagedStartRequest = REQUEST): Promise<ManagedBinding> {
	const result = await manager.start(request);
	if (!result.ok) throw new Error(result.reason);
	return result.binding;
}

describe('start (§21.1): the App Server only, uncommitted', () => {
	it('runs the hidden server with its labels, waits for its socket, and starts nothing else', async () => {
		const core = new FakeManagedCore();
		const manager = managed(core);
		const result = await manager.start(REQUEST);
		expect(result).toMatchObject({ ok: true, note: null });
		if (!result.ok) return;
		const socket = `${DIR}/${ID_A}.1.sock`;
		expect(result.binding).toEqual({
			session: { agent: 'codex', endpointId: 'local', scope: SPACE, bindingId: ID_A, sessionId: '', generation: 1 },
			socket,
			codex: { path: '/usr/bin/codex', version: '0.174.0' },
			server: 't1',
			tui: null,
			name: null,
		});
		expect(core.methods()).toEqual(['machine.exec', 'terminal.run']);
		const run = core.calls[1]?.params ?? {};
		expect(run).toEqual({
			argv: ['sh', '-c', 'umask 077; mkdir -p "$1" && exec "$2" app-server --listen "unix://$1/$3"', 'sh', DIR, '/usr/bin/codex', `${ID_A}.1.sock`],
			cwd: '/home/lasse/hvelv/notes',
			name: 'gjetr-codex-aaaaaaaa',
			labels: serverLabels({ bindingId: ID_A, scope: SPACE, generation: 1, socket, codex: { path: '/usr/bin/codex', version: '0.174.0' }, startedAt: 0 }),
		});
		expect((run.labels as Record<string, string>)['gjetr.codex.started']).toBe('0');
		// Uncommitted: only the client that started it knows it.
		expect(manager.inFlight()).toEqual(new Set([ID_A]));
		const own = manager.bindings(SPACE, 'local');
		expect(own).toEqual({ bindings: [], unverified: [], unfinished: [] });
		const other = managed(core, { client: 'b' }).bindings(SPACE, 'local');
		expect(other.bindings).toEqual([]);
	});

	it('runs the preflight with the catalog program, and notes an untested version', async () => {
		const core = new FakeManagedCore();
		core.preflight = preflightOutput({ ver: 'codex-cli 0.175.0', bin: '/opt/codex/bin/codex' });
		const result = await managed(core).start({ ...REQUEST, program: '~/bin/codex-work' });
		expect(result).toMatchObject({ ok: true, note: 'not tested with this Codex version', binding: { codex: { path: '/opt/codex/bin/codex' } } });
		expect((core.calls[0]?.params.argv as string[]).slice(-2)).toEqual(['/home/lasse/hvelv/notes', '~/bin/codex-work']);
	});

	it('starts nothing when the preflight fails', async () => {
		const core = new FakeManagedCore();
		core.preflight = preflightOutput({ ver: 'codex-cli 0.170.0' });
		const result = await managed(core).start(REQUEST);
		expect(result).toEqual({ ok: false, reason: 'Codex 0.170.0 is older than 0.172.0, the first that managed mode runs' });
		expect(core.methods()).toEqual(['machine.exec']);
	});

	it('a start whose own check fails refuses that start only: the connection’s check still decides the menu (§8.1)', async () => {
		const core = new FakeManagedCore();
		const manager = managed(core);
		const passed = await manager.preflight('/home/lasse/hvelv');
		expect(passed.ok).toBe(true);
		// In a subfolder mise picks an older Codex.
		core.preflight = preflightOutput({ ver: 'codex-cli 0.170.0' });
		const result = await manager.start(REQUEST);
		expect(result).toEqual({ ok: false, reason: 'Codex 0.170.0 is older than 0.172.0, the first that managed mode runs' });
		expect(manager.lastPreflight).toBe(passed);
	});

	it('starts nothing without a scope key', async () => {
		const core = new FakeManagedCore();
		expect(await managed(core).start({ ...REQUEST, scope: '' })).toMatchObject({ ok: false });
		expect(core.calls).toEqual([]);
	});
});

describe('§8.2 failure rows, as amended by §21.1', () => {
	it('socket silent for 10 s: the screen tail is shown, the server removed, nothing else made', async () => {
		const core = new FakeManagedCore();
		core.serversListen = false;
		const time = clock();
		const manager = managed(core, { time });
		const pending = manager.start(REQUEST);
		const result = await pending;
		expect(time.now()).toBeGreaterThanOrEqual(SERVER_WAIT_MS);
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.reason).toMatch(/^Codex's App Server did not answer within 10 s\./);
		expect(core.terminals.size).toBe(0);
		expect(core.methods()).toEqual(['machine.exec', 'terminal.run', 'terminal.read', 'terminal.kill', 'terminal.rm']);
		expect(core.docs.size).toBe(0);
		expect(manager.inFlight().size).toBe(0);
	});

	it('server ends before it answers: not waited for, and what it said is shown', async () => {
		const core = new FakeManagedCore();
		core.serversListen = false;
		const time = clock();
		const manager = new HcManagedCodex({
			send: () => core.requester('a'),
			terminals: () => core.list(),
			probe: () => {
				// Codex exits at once with its reason on the screen.
				const server = core.terminals.get('t1');
				if (server && server.state === 'live') {
					server.screen = 'Error: address already in use\n';
					core.finish('t1');
				}
				return Promise.reject(new Error('ECONNREFUSED'));
			},
			sleep: time.sleep,
			now: time.now,
			newBindingId: () => ID_A,
		});
		const result = await manager.start(REQUEST);
		expect(time.now()).toBe(0);
		expect(result).toEqual({ ok: false, reason: "Codex's App Server ended before it answered. It said: Error: address already in use" });
		expect(core.terminals.size).toBe(0);
	});

	it('thread never confirmed: the start is aborted, the server goes, no thread or TUI is left', async () => {
		const core = new FakeManagedCore();
		const manager = managed(core);
		const binding = await started(manager);
		await manager.abort(binding);
		expect(core.terminals.size).toBe(0);
		expect(manager.inFlight().size).toBe(0);
		expect(core.methods()).not.toContain('terminal.label');
		expect(core.methods().filter((method) => method === 'terminal.run')).toHaveLength(1);
		expect(NOT_CONFIRMED).toBe('Codex did not confirm the new thread. Nothing was started.');
	});

	it('App Server dies before the first turn: abort removes the finished terminal, nothing comes back', async () => {
		const core = new FakeManagedCore();
		const manager = managed(core);
		const binding = await started(manager);
		core.finish('t1');
		await manager.abort(binding);
		expect(core.terminals.size).toBe(0);
		expect(manager.bindings(SPACE, 'local')).toEqual({ bindings: [], unverified: [], unfinished: [] });
	});

	it('crash between the thread and its label: never a row, never adopted, listed as unfinished after the grace, and removable', async () => {
		const core = new FakeManagedCore();
		const time = clock();
		const crashed = managed(core, { time });
		await started(crashed);
		// The Obsidian that started it is gone; another one, or this one after a restart, reads the core.
		const after = managed(core, { client: 'b', time });
		// Within two minutes of its start it may be another Obsidian's start still under way: not listed.
		await time.sleep(UNFINISHED_GRACE_MS - 1_000);
		expect(after.bindings(SPACE, 'local').unfinished).toEqual([]);
		await time.sleep(1_000);
		expect(after.bindings(SPACE, 'local')).toEqual({ bindings: [], unverified: [], unfinished: [{ address: 't1', bindingId: ID_A }] });
		// Not for another vault's scope.
		expect(after.bindings('space:sp2', 'local').unfinished).toEqual([]);
		expect(await after.removeUnfinished('t1')).toBe(true);
		expect(core.terminals.size).toBe(0);
	});

	it('removes only a start without a thread as unfinished', async () => {
		const core = new FakeManagedCore();
		const manager = managed(core);
		const binding = await started(manager);
		await manager.commit(binding, 'th-1');
		expect(await managed(core, { client: 'b' }).removeUnfinished('t1')).toBe(false);
		expect(core.terminals.has('t1')).toBe(true);
	});

	it('Remove asks the core, not its own copy, whether the start is still unfinished: one just committed elsewhere stays', async () => {
		const core = new FakeManagedCore();
		const manager = managed(core);
		const binding = await started(manager);
		// B read the core before the commit, and has heard nothing since.
		const stale = managed(core, { client: 'b', frozen: true });
		await manager.commit(binding, 'th-1');
		expect(await stale.removeUnfinished('t1')).toBe(false);
		expect(core.terminals.get('t1')?.state).toBe('live');
		expect(core.methods('b')).not.toContain('terminal.kill');
	});

	it('TUI does not start: server and thread stand for the row, and Open in terminal tries again', async () => {
		const core = new FakeManagedCore();
		const manager = managed(core);
		const binding = await started(manager);
		const runs = core.failNext;
		runs.set('terminal.run', [hcError('terminal.run', 'spawn_failed', 'cannot start')]);
		const after = await manager.afterFirstTurn(binding, 'th-1', PLACEMENT);
		expect(after.commit.ok).toBe(true);
		expect(after.tui).toEqual({ ok: false, reason: 'the terminal did not start: cannot start (spawn_failed)' });
		const seen = managed(core, { client: 'b' }).bindings(SPACE, 'local');
		expect(seen.bindings).toHaveLength(1);
		expect(seen.bindings[0]).toMatchObject({ server: 't1', tui: null, serverRunning: true, session: { sessionId: 'th-1' } });
		expect(await manager.startTui(binding, PLACEMENT)).toEqual({ ok: true, address: 't2', started: true });
	});

	it('server name taken at a fresh start: a fresh binding id once, never a second server for one binding', async () => {
		const core = new FakeManagedCore();
		core.add({ name: 'gjetr-codex-aaaaaaaa', labels: {} });
		const manager = managed(core, { ids: [ID_A, ID_B] });
		const binding = await started(manager);
		expect(binding.session.bindingId).toBe(ID_B);
		const twice = new FakeManagedCore();
		twice.add({ name: 'gjetr-codex-aaaaaaaa', labels: {} });
		const result = await managed(twice, { ids: [ID_A, ID_C] }).start(REQUEST);
		expect(result.ok ? '' : result.reason).toContain('name_taken');
		expect(twice.terminals.size).toBe(1);
	});
});

describe('the commit point and the TUI', () => {
	it('labels the thread on the server, then starts the TUI on the same program, socket and thread', async () => {
		const core = new FakeManagedCore();
		const manager = managed(core);
		const binding = await started(manager);
		core.calls.length = 0;
		const after = await manager.afterFirstTurn(binding, 'th-1', PLACEMENT);
		expect(after).toEqual({ commit: { ok: true }, tui: { ok: true, address: 't2', started: true } });
		expect(core.methods()).toEqual(['terminal.label', 'machine.exec', 'terminal.run']);
		expect(core.calls[0]?.params).toEqual({ terminal: 't1', labels: { 'gjetr.codex.thread': 'th-1' } });
		expect(core.calls[2]?.params).toEqual({
			argv: ['/usr/bin/codex', 'resume', '--remote', `unix://${DIR}/${ID_A}.1.sock`, 'th-1'],
			cwd: '/home/lasse/hvelv/notes',
			name: 'gjetr-codex-aaaaaaaa-t',
			labels: {
				'herdr.seen': '0',
				'obsidian-herdr.agent': 'codex',
				'herdr.space': 'sp1',
				'gjetr.codex': ID_A,
				'gjetr.codex.role': 'tui',
				'gjetr.codex.scope': SPACE,
				'gjetr.codex.thread': 'th-1',
				'gjetr.codex.gen': '1',
			},
		});
		expect(manager.inFlight().size).toBe(0);
		// Every client of the scope now sees the binding with its TUI.
		const seen = managed(core, { client: 'b' }).bindings(SPACE, 'local');
		expect(seen.bindings).toEqual([{ ...binding, server: 't1', tui: 't2', serverRunning: true }]);
	});

	it('two clients start the TUI at once: hc names it once, and both follow the one that runs', async () => {
		const core = new FakeManagedCore();
		const a = managed(core);
		const binding = await started(a);
		await a.commit(binding, 'th-1');
		// The second client's view has not heard of the TUI yet.
		const b = managed(core, { client: 'b', frozen: true });
		const theirs: ManagedBinding = { ...binding, session: { ...binding.session }, tui: null };
		const first = await a.startTui(binding, PLACEMENT);
		const second = await b.startTui(theirs, PLACEMENT);
		expect(first).toEqual({ ok: true, address: 't2', started: true });
		expect(second).toEqual({ ok: true, address: 't2', started: false });
		expect(theirs.tui).toBe('t2');
		expect([...core.terminals.values()].filter((raw) => raw.labels['gjetr.codex.role'] === 'tui')).toHaveLength(1);
		// A client that has heard of it does not even try.
		core.calls.length = 0;
		expect(await managed(core, { client: 'c' }).startTui(theirs, PLACEMENT)).toEqual({ ok: true, address: 't2', started: false });
		expect(core.methods()).toEqual([]);
	});

	it('runs the TUI under the agent’s own terminal name, kept on the server (agent-names)', async () => {
		const core = new FakeManagedCore();
		const manager = managed(core);
		const binding = await started(manager, { ...REQUEST, name: 'notes' });
		expect(core.terminals.get('t1')?.labels['gjetr.codex.name']).toBe('notes');
		expect(binding.name).toBe('notes');
		await manager.afterFirstTurn(binding, 'th-1', PLACEMENT);
		expect(core.terminals.get('t2')?.name).toBe('notes');
		expect(managed(core, { client: 'b' }).bindings(SPACE, 'local').bindings[0]?.name).toBe('notes');
	});

	it('passes a name another terminal holds for the next of one list, so two clients still start one TUI', async () => {
		const core = new FakeManagedCore();
		const a = managed(core);
		const binding = await started(a, { ...REQUEST, name: 'notes' });
		await a.commit(binding, 'th-1');
		// Someone else's agent took the name while the TUI was closed.
		core.add({ name: 'notes', labels: {} });
		const b = managed(core, { client: 'b', frozen: true });
		const theirs: ManagedBinding = { ...binding, session: { ...binding.session }, tui: null };
		const first = await a.startTui(binding, PLACEMENT);
		const second = await b.startTui(theirs, PLACEMENT);
		expect(first).toMatchObject({ ok: true, started: true });
		expect(second).toMatchObject({ ok: true, started: false });
		const tuis = [...core.terminals.values()].filter((raw) => raw.labels['gjetr.codex.role'] === 'tui');
		expect(tuis.map((raw) => raw.name)).toEqual(['notes-2']);
		expect(core.terminals.get('t1')?.labels['gjetr.codex.name']).toBe('notes-2');
		expect(binding.name).toBe('notes-2');
	});

	it('starts a TUI again after the last one ended, under the same name', async () => {
		const core = new FakeManagedCore();
		const manager = managed(core);
		const binding = await started(manager);
		await manager.afterFirstTurn(binding, 'th-1', PLACEMENT);
		core.finish('t2');
		expect(manager.bindings(SPACE, 'local').bindings[0]?.tui).toBeNull();
		expect(await manager.startTui(binding, PLACEMENT)).toEqual({ ok: true, address: 't3', started: true });
		expect(core.terminals.has('t2')).toBe(false);
	});

	it('does not start a TUI of another version than the server (§8.3)', async () => {
		const core = new FakeManagedCore();
		const manager = managed(core);
		const binding = await started(manager);
		await manager.commit(binding, 'th-1');
		core.preflight = preflightOutput({ ver: 'codex-cli 0.175.0' });
		core.calls.length = 0;
		expect(await manager.startTui(binding, PLACEMENT)).toEqual({ ok: false, reason: CODEX_UPDATED });
		expect(core.methods()).toEqual(['machine.exec']);
	});

	it('terminate: the interrupt first, then the TUI, then the server', async () => {
		const core = new FakeManagedCore();
		const manager = managed(core);
		const binding = await started(manager);
		await manager.afterFirstTurn(binding, 'th-1', PLACEMENT);
		core.calls.length = 0;
		const order: string[] = [];
		await manager.terminate(binding, () => {
			order.push('interrupt');
			return Promise.resolve();
		});
		expect(order).toEqual(['interrupt']);
		expect(core.calls.map((call) => `${call.method} ${String(call.params.terminal ?? call.params.name)}`)).toEqual([
			'terminal.kill t2',
			'terminal.rm t2',
			'terminal.kill t1',
			'terminal.rm t1',
		]);
		expect(core.terminals.size).toBe(0);
	});
});

describe('bindings beside the scope filter (§7)', () => {
	function committed(core: FakeManagedCore, id: string, scope: string, thread: string, extra: Record<string, string> = {}): string {
		const socket = `${DIR}/${id}.1.sock`;
		return core.add({
			name: `gjetr-codex-${id.slice(0, 8)}`,
			labels: {
				...serverLabels({ bindingId: id, scope, generation: 1, socket, codex: { path: '/usr/bin/codex', version: '0.174.0' } }),
				'gjetr.codex.thread': thread,
				...extra,
			},
		}).address;
	}

	function tui(core: FakeManagedCore, id: string, scope: string, thread: string, gen = '1', fields: { address?: string; state?: 'live' | 'finished' } = {}): string {
		return core.add({
			...fields,
			labels: { 'gjetr.codex': id, 'gjetr.codex.role': 'tui', 'gjetr.codex.scope': scope, 'gjetr.codex.thread': thread, 'gjetr.codex.gen': gen },
		}).address;
	}

	it('two scopes on one core, both without a TUI: each client sees only its own binding', async () => {
		const core = new FakeManagedCore();
		const vaultA = managed(core, { client: 'a', ids: [ID_A] });
		const vaultB = managed(core, { client: 'b', ids: [ID_B] });
		const scopeB = 'cwd:/home/lasse/Other Vault';
		const a = await started(vaultA, REQUEST);
		const b = await started(vaultB, { cwd: '/home/lasse/Other Vault', scope: scopeB, endpointId: 'local' });
		core.failNext.set('terminal.run', [hcError('terminal.run', 'spawn_failed'), hcError('terminal.run', 'spawn_failed')]);
		await vaultA.afterFirstTurn(a, 'th-a', PLACEMENT);
		await vaultB.afterFirstTurn(b, 'th-b', { cwd: '/home/lasse/Other Vault', space: null });
		const seenA = vaultA.bindings(SPACE, 'local');
		const seenB = vaultB.bindings(scopeB, 'local');
		expect(seenA.bindings.map((entry) => [entry.session.bindingId, entry.server, entry.tui])).toEqual([[ID_A, 't1', null]]);
		expect(seenB.bindings.map((entry) => [entry.session.bindingId, entry.server, entry.tui])).toEqual([[ID_B, 't2', null]]);
		expect(seenA.unfinished).toEqual([]);
		expect(seenB.unfinished).toEqual([]);
	});

	it('a missing, unread or absent scope sees no binding', () => {
		const core = new FakeManagedCore();
		committed(core, ID_A, SPACE, 'th-1');
		expect(collectManagedBindings(core.list(), null, 'local')).toEqual({ bindings: [], unverified: [], unfinished: [] });
		expect(hcScopeKey({ space: null, workspaceId: null })).toBeNull();
		expect(hcScopeKey({ space: null, workspaceId: '/v', missingBinding: 'gone' })).toBeNull();
		expect(hcScopeKey({ space: { id: 'sp1', name: 'v' }, workspaceId: 'sp1' })).toBe(SPACE);
		expect(hcScopeKey({ space: null, workspaceId: '/home/lasse/My Vault' })).toBe('cwd:/home/lasse/My Vault');
		expect(hcScopeKey(null)).toBeNull();
	});

	it('verifies: one server on the core, same thread, scope and generation, and the platform rule', () => {
		const core = new FakeManagedCore();
		committed(core, ID_A, SPACE, 'th-1');
		const good = tui(core, ID_A, SPACE, 'th-1');
		const moved = tui(core, ID_A, SPACE, 'th-other');
		const old = tui(core, ID_A, SPACE, 'th-1', '2');
		const twin = tui(core, ID_A, SPACE, 'th-1');
		tui(core, ID_A, SPACE, 'th-1', '1', { state: 'finished' });
		const seen = collectManagedBindings(core.list(), SPACE, 'local');
		expect(seen.bindings.map((entry) => entry.tui)).toEqual([good]);
		expect(seen.unverified).toEqual([
			{ address: moved, bindingId: ID_A, reason: 'its TUI names another thread' },
			{ address: old, bindingId: ID_A, reason: 'its TUI belongs to an earlier App Server' },
			{ address: twin, bindingId: ID_A, reason: 'another TUI runs this agent already' },
		]);
		const refused = collectManagedBindings(core.list(), SPACE, 'local', { platformIssue: MANAGED_UNAVAILABLE });
		expect(refused.bindings).toEqual([]);
		expect(refused.unverified.map((entry) => entry.reason)).toEqual(Array(4).fill(MANAGED_UNAVAILABLE));
	});

	it('lists an unfinished start for Remove where the platform rule says no, with nothing to recover it from, and wakes for its grace like any client', () => {
		const core = new FakeManagedCore();
		const old = core.add({
			labels: {
				...serverLabels({ bindingId: ID_A, scope: SPACE, generation: 1, socket: `${DIR}/${ID_A}.1.sock`, codex: { path: '/usr/bin/codex', version: '0.174.0' }, startedAt: 0 }),
				...firstLabels('th-left'),
			},
		});
		core.add({ labels: serverLabels({ bindingId: ID_B, scope: SPACE, generation: 1, socket: `${DIR}/${ID_B}.1.sock`, codex: { path: '/usr/bin/codex', version: '0.174.0' }, startedAt: UNFINISHED_GRACE_MS }) });
		const now = UNFINISHED_GRACE_MS + 1;
		const allowed = collectManagedBindings(core.list(), SPACE, 'local', { now });
		expect(allowed.unfinished.map((entry) => entry.address)).toEqual([old.address]);
		expect(allowed.graceEnds).toBe(2 * UNFINISHED_GRACE_MS);
		expect(allowed.unfinished[0]?.first).toBe('th-left');
		const refused = collectManagedBindings(core.list(), SPACE, 'local', { now, platformIssue: MANAGED_UNAVAILABLE });
		// Remove stays: a crashed client of another platform may have left it in this vault. Its first thread is not handed on.
		expect(refused.unfinished).toEqual([{ address: old.address, bindingId: ID_A }]);
		// The young one is read again when its grace ends, so Remove is offered for it then on a quiet core too.
		expect(refused.graceEnds).toBe(2 * UNFINISHED_GRACE_MS);
		expect(refused.bindings).toEqual([]);
	});

	it('takes the newest generation’s server while a restart’s ended one still stands beside it', () => {
		const core = new FakeManagedCore();
		const old = committed(core, ID_A, SPACE, 'th-1');
		core.finish(old);
		const fresh = committed(core, ID_A, SPACE, 'th-1', { 'gjetr.codex.gen': '2', 'gjetr.codex.sock': `${DIR}/${ID_A}.2.sock` });
		const current = tui(core, ID_A, SPACE, 'th-1', '2');
		const seen = collectManagedBindings(core.list(), SPACE, 'local');
		expect(seen.bindings.map((entry) => [entry.server, entry.tui, entry.session.generation, entry.serverRunning])).toEqual([[fresh, current, 2, true]]);
		expect(seen.unverified).toEqual([]);
	});

	it('refuses a TUI whose server is gone, doubled, or another scope’s, and leaves federated terminals out', () => {
		const core = new FakeManagedCore();
		const orphan = tui(core, ID_B, SPACE, 'th-b');
		committed(core, ID_A, SPACE, 'th-1');
		committed(core, ID_A, SPACE, 'th-1');
		const doubled = tui(core, ID_A, SPACE, 'th-1');
		committed(core, ID_C, 'space:other', 'th-c');
		const foreign = tui(core, ID_C, SPACE, 'th-c');
		tui(core, ID_A, SPACE, 'th-1', '1', { address: 'pc/t9' });
		const seen = collectManagedBindings(core.list(), SPACE, 'local');
		expect(seen.bindings).toEqual([]);
		expect(seen.unverified).toEqual([
			{ address: orphan, bindingId: ID_B, reason: 'its App Server is gone' },
			{ address: doubled, bindingId: ID_A, reason: 'more than one App Server claims this agent' },
			{ address: foreign, bindingId: ID_C, reason: 'its App Server was started for another vault' },
		]);
	});

	it('keeps a binding whose App Server stopped, for its row to say so', () => {
		const core = new FakeManagedCore();
		const server = committed(core, ID_A, SPACE, 'th-1');
		core.finish(server);
		expect(collectManagedBindings(core.list(), SPACE, 'local').bindings).toMatchObject([{ server, serverRunning: false, tui: null }]);
	});
});

describe('the hidden server terminal (§7 rule 3)', () => {
	const server = {
		address: 't1',
		name: 'gjetr-codex-aaaaaaaa',
		cwd: '/home/lasse/hvelv/notes',
		state: 'live',
		labels: { 'gjetr.codex': ID_A, 'gjetr.codex.role': 'server', 'gjetr.codex.scope': 'cwd:/home/lasse/hvelv' },
		foreground: { pid: 5, name: 'codex', argv: ['codex', 'app-server'], cwd: '/home/lasse/hvelv/notes' },
	};
	const tuiTerminal = {
		...server,
		address: 't2',
		name: 'gjetr-codex-aaaaaaaa-t',
		labels: { 'gjetr.codex': ID_A, 'gjetr.codex.role': 'tui', 'obsidian-herdr.agent': 'codex' },
		foreground: { pid: 6, name: 'codex', argv: ['codex', 'resume'], cwd: '/home/lasse/hvelv/notes' },
	};

	it('is no row, even where the cwd rule lets it into the scope; its TUI is a Codex row', () => {
		const scope = new HcScope({ space: '', vaultPath: '/home/lasse/hvelv', vaultName: 'hvelv' });
		scope.setSpaces([]);
		scope.reset(1, [server, tuiTerminal]);
		expect(scope.list().map((row) => [row.paneId, row.agent])).toEqual([['t2', 'codex']]);
		expect(scope.agentNames()).toEqual(new Set(['gjetr-codex-aaaaaaaa', 'gjetr-codex-aaaaaaaa-t']));
	});

	it('keeps the terminal name a closed TUI will run under taken, and names the rows that stand for the agent', () => {
		const named = { ...server, labels: { ...server.labels, 'gjetr.codex.name': 'notes', 'gjetr.session.name': 'Svar på hilsen' } };
		const scope = new HcScope({ space: '', vaultPath: '/home/lasse/hvelv', vaultName: 'hvelv' });
		scope.managedRows = () => [{ address: 't1', title: 'Terminal closed', agentStatus: 'idle', terminalName: 'notes', sessionName: 'Svar på hilsen' }];
		scope.setSpaces([]);
		scope.reset(1, [named]);
		expect(scope.agentNames()).toEqual(new Set(['gjetr-codex-aaaaaaaa', 'notes']));
		expect(scope.get('t1')).toMatchObject({ name: 'Svar på hilsen', terminalName: 'notes', sessionName: 'Svar på hilsen', renamable: true, title: 'Terminal closed' });
		// The TUI's own title names the thread once it runs; the label stands in until then.
		scope.managedRows = () => [{ address: 't2', title: '', agentStatus: 'unknown', lay: 'keep', terminalName: 'notes', sessionName: 'old name' }];
		scope.reset(2, [named, { ...tuiTerminal, name: 'notes', title: 'Ny tittel | notes' }]);
		expect(scope.get('t2')).toMatchObject({ name: 'Ny tittel', terminalName: 'notes' });
		scope.reset(3, [named, { ...tuiTerminal, name: 'notes', title: 'notes' }]);
		expect(scope.get('t2')).toMatchObject({ name: 'old name', terminalName: 'notes' });
	});

	it('is none by its role alone', () => {
		const parsed = new HcScope({ space: '', vaultPath: '/', vaultName: 'x' });
		parsed.setSpaces([]);
		parsed.reset(1, [server]);
		expect(parsed.terminal('t1')).toBeDefined();
		expect(toHcPaneState(parsed.terminal('t1')!, '/')).toBeNull();
	});
});

const LOCAL_HC: RuntimeConfig = { ...newRuntime('herdr-core', 'local', [], () => 0.25), name: 'hc here' };

function actionHost(core: FakeManagedCore, platform: NodeJS.Platform | null = 'linux') {
	const notices: string[] = [];
	const opened: { paneId: string; cwd?: string; view?: PaneView }[] = [];
	const time = clock();
	const request = core.requester('a');
	const host: ActionHost = {
		settings: () => ({ ...DEFAULT_SETTINGS, openTerminalAfterStart: false }),
		runtime: () => LOCAL_HC,
		...(platform ? { platform: () => platform } : {}),
		workspaceId: () => 'sp1',
		request,
		connection: () => request,
		takenAgentNames: () => new Set(),
		agentPanes: () => [],
		vaultName: () => 'hvelv',
		notice: (message) => notices.push(message),
		openTerminal: (paneId, cwd, view) => {
			opened.push({ paneId, ...(cwd ? { cwd } : {}), ...(view ? { view } : {}) });
			return Promise.resolve();
		},
		detachTerminalLeaves: () => undefined,
		forgetPane: () => undefined,
		sleep: time.sleep,
		now: time.now,
	};
	return { host, notices, opened };
}

const SCOPE: () => HcActionScope = () => ({ space: { id: 'sp1', name: 'hvelv' }, workspaceId: 'sp1', coreVersion: '0.1.23' });
const CODEX_MANAGED = { kind: 'codex', managed: true, label: 'Codex (managed)' };

describe('Start agent here with managed', () => {
	it('starts the App Server and opens the native view on it, whatever the settings say', async () => {
		const core = new FakeManagedCore();
		const { host, notices, opened } = actionHost(core);
		const actions = new HcActions(host, SCOPE, () => null, () => managed(core));
		const result = await actions.startAgentHere('/home/lasse/hvelv/notes', CODEX_MANAGED);
		expect(result).toEqual({ paneId: 't1', name: 'notes', kind: 'codex', bindingId: ID_A });
		expect(opened).toEqual([{ paneId: 't1', cwd: '/home/lasse/hvelv/notes', view: 'native' }]);
		expect(notices).toEqual(['Gjetr: started Codex (managed) in notes']);
		expect(core.methods()).toEqual(['machine.exec', 'terminal.run']);
	});

	it('the + menu offers Codex (managed) right after Codex where the platform rule allows it, and its item starts the managed agent', async () => {
		const settings = { ...DEFAULT_SETTINGS, agentProfiles: [], hiddenAgents: [], defaultAgents: {} };
		const menuOn = (platform: NodeJS.Platform, runtime: RuntimeConfig = LOCAL_HC) => {
			const kind = createHerdrCoreKind({
				extraPath: () => '',
				spawnEnv: () => ({}),
				vaultPath: () => '/home/lasse/hvelv',
				vaultName: () => 'hvelv',
				onMismatch: () => undefined,
				currentScope: () => null,
				platform,
			});
			const catalogs = new AgentCatalogs({
				connection: () => null,
				endpoint: () => endpointOf(runtime),
				settings: () => settings,
				probe: () => null,
				managedCodex: (asked) => kind.managedCodexIssue?.(asked) === null,
			});
			// What the + menu draws, from the catalog as the agent list asks for it.
			return startMenuItems(catalogs.cachedCatalog());
		};
		const linux = menuOn('linux');
		const titles = linux.map((item) => item.title);
		expect(titles.slice(titles.indexOf('Codex'), titles.indexOf('Codex') + 2)).toEqual(['Codex', 'Codex (managed)']);
		const item = linux.find((entry) => entry.title === 'Codex (managed)');
		expect(item?.launch).toEqual({ kind: 'codex', managed: true, label: 'Codex (managed)' });
		// Over SSH from Linux or a Mac too (§8.1); not from Windows, where the rule says no yet: plain Codex only.
		const ssh = { ...newRuntime('herdr-core', 'ssh', [], () => 0.5), host: 'lasse@xl' };
		expect(menuOn('linux', ssh).map((item) => item.title)).toContain('Codex (managed)');
		expect(menuOn('darwin', ssh).map((item) => item.title)).toContain('Codex (managed)');
		expect(menuOn('win32').map((item) => item.title)).not.toContain('Codex (managed)');
		expect(menuOn('win32', ssh).map((item) => item.title)).not.toContain('Codex (managed)');
		// The item, as the menu hands it to the start: the managed start, not plain Codex.
		const core = new FakeManagedCore();
		const { host, opened } = actionHost(core);
		const result = await new HcActions(host, SCOPE, () => null, () => managed(core)).startAgentHere('/home/lasse/hvelv/notes', item?.launch ?? undefined);
		expect(result).toEqual({ paneId: 't1', name: 'notes', kind: 'codex', bindingId: ID_A });
		expect(opened).toEqual([{ paneId: 't1', cwd: '/home/lasse/hvelv/notes', view: 'native' }]);
		expect(core.methods()).toEqual(['machine.exec', 'terminal.run']);
	});

	it('refuses where the platform rule says no, before anything is asked', async () => {
		for (const platform of ['win32', null] as const) {
			const core = new FakeManagedCore();
			const { host, notices } = actionHost(core, platform);
			const result = await new HcActions(host, SCOPE, () => null, () => managed(core)).startAgentHere('/v', CODEX_MANAGED);
			expect(result).toBeNull();
			expect(notices).toEqual([`Gjetr: ${MANAGED_UNAVAILABLE}.`]);
			expect(core.calls).toEqual([]);
		}
		const core = new FakeManagedCore();
		const { host, notices } = actionHost(core);
		expect(await new HcActions(host, SCOPE).startAgentHere('/v', CODEX_MANAGED)).toBeNull();
		expect(notices).toEqual([`Gjetr: ${MANAGED_UNAVAILABLE}.`]);
	});

	it('refuses a scope that is missing or not read, with the texts every start uses', async () => {
		const core = new FakeManagedCore();
		const { host, notices } = actionHost(core);
		const missing = () => ({ space: null, workspaceId: null, missingBinding: 'Gone' });
		expect(await new HcActions(host, missing, () => null, () => managed(core)).startAgentHere('/v', CODEX_MANAGED)).toBeNull();
		const unread = () => ({ space: null, workspaceId: null });
		expect(await new HcActions(host, unread, () => null, () => managed(core)).startAgentHere('/v', CODEX_MANAGED)).toBeNull();
		expect(notices[0]).toContain('the space "Gone"');
		expect(notices[1]).toContain('have not been read yet');
		expect(core.calls).toEqual([]);
	});

	it('says why when the start fails', async () => {
		const core = new FakeManagedCore();
		core.preflight = preflightOutput({ bin: '' });
		const { host, notices, opened } = actionHost(core);
		expect(await new HcActions(host, SCOPE, () => null, () => managed(core)).startAgentHere('/v', CODEX_MANAGED)).toBeNull();
		expect(notices).toEqual(['Gjetr: could not start Codex (managed). Codex was not found on the agent host.']);
		expect(opened).toEqual([]);
	});
});
