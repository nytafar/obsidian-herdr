/**
 * The terminal link (ADR-0020): every terminal tab of a herdr-core runtime
 * attaches on one framed connection, as channels of its own. Against a fake
 * `hc connect` that hands out channels as the core does.
 */
import { describe, expect, it } from 'vitest';
import { decodeCredit, FrameKind } from '../src/hc/frames';
import { HcTerminalLink } from '../src/hc/terminalLink';
import { HcTerminalSession } from '../src/hc/terminalSession';
import { createHerdrCoreKind } from '../src/runtime/herdrCoreKind';
import { ConnectionCoordinator, endpointOf } from '../src/connection';
import { newRuntime, type RuntimeConfig } from '../src/runtimes';
import { FakeCore, fakeSpawner, manualTimers, settle } from './fixtures/fakeHc';

const CAN = '\x18';

function record(address: string) {
	return { address, name: `oh-test-${address}`, state: 'live', cols: 80, rows: 24, labels: {}, turn: 0 };
}

/** A core that hands out channels in order, as hc does per connection. */
function linkCore(core: FakeCore): void {
	let channel = 0;
	core.handlers.set('terminal.attach', (params, c, id) => {
		channel++;
		const reply = c.rpcFrame({
			jsonrpc: '2.0',
			id,
			result: { channel, automatic_input: true, resize_notifications: false, terminal: record(String(params.terminal)) },
		});
		return Buffer.concat([reply, c.frame(channel, FrameKind.Data, `${CAN}paint of ${String(params.terminal)}`)]);
	});
	core.handlers.set('events.subscribe', (params) => {
		channel++;
		return { seq: 1, channel, terminals: [record(String(params.terminal))] };
	});
	core.handlers.set('server.status', () => ({ version: '0.1.18' }));
	const end = core.process.end.bind(core.process);
	core.process.end = () => {
		end();
		core.exit(0);
	};
}

function setup(idleMs = 60_000) {
	const { spawn, cores } = fakeSpawner(linkCore);
	const { timers, fire, pending } = manualTimers();
	const link = new HcTerminalLink({ argv: ['hc', 'connect'], spawn, timers, idleMs });
	const tab = (target: string) => {
		let t = 0;
		// A clock that moves 5 s per reading: every drop comes after a settled attach.
		const now = (): number => (t += 5000);
		const session = new HcTerminalSession({ link, target, mode: 'control', cols: 80, rows: 24, timers, now });
		const frames: string[] = [];
		const closed: string[] = [];
		session.on('frame', (bytes) => {
			frames.push(Buffer.from(bytes).toString('latin1'));
			session.consumed(bytes.length);
		});
		session.on('closed', (reason) => closed.push(reason));
		return { session, frames, closed };
	};
	/** The attach channel the core gave `target` (the latest attach of it). */
	const channelOf = (core: FakeCore, target: string, method = 'terminal.attach'): number => {
		let channel = 0;
		let found = 0;
		for (const call of core.calls) {
			if (call.method === 'terminal.attach' || call.method === 'events.subscribe') channel++;
			if (call.method === method && call.params.terminal === target) found = channel;
		}
		return found;
	};
	return { link, cores, fire, pending, tab, channelOf };
}

describe('the terminal link', () => {
	it('attaches every tab on one connection, each on channels of its own', async () => {
		const t = setup();
		const a = t.tab('t1');
		const b = t.tab('t2');
		a.session.start();
		b.session.start();
		await settle();
		await settle();
		// Two tabs, one dial.
		expect(t.cores).toHaveLength(1);
		const core = t.cores[0] as FakeCore;
		expect(core.calls.filter((call) => call.method === 'hello')).toHaveLength(1);
		expect(a.frames.at(-1)).toContain('paint of t1');
		expect(b.frames.at(-1)).toContain('paint of t2');
		const ca = t.channelOf(core, 't1');
		const cb = t.channelOf(core, 't2');
		expect(ca).not.toBe(cb);
		// Typing and credit go on each tab's own channel.
		a.session.input('a');
		b.session.input('b');
		expect(core.sent(ca, FrameKind.Data).map((frame) => frame.payload.toString())).toEqual(['a']);
		expect(core.sent(cb, FrameKind.Data).map((frame) => frame.payload.toString())).toEqual(['b']);
		expect(core.sent(ca, FrameKind.Credit).map((frame) => decodeCredit(frame.payload))).toEqual([
			a.frames.join('').length,
		]);
	});

	it('opens a tab on a warm link with one attach and no new process', async () => {
		const t = setup();
		t.link.warm();
		await settle();
		expect(t.cores).toHaveLength(1);
		const core = t.cores[0] as FakeCore;
		const a = t.tab('t1');
		a.session.start();
		await settle();
		expect(t.cores).toHaveLength(1);
		expect(core.calls.map((call) => call.method)).toEqual(['hello', 'terminal.attach', 'events.subscribe']);
		expect(a.frames.at(-1)).toContain('paint of t1');
	});

	it('closes only its own channels when a tab goes, and resolves at once', async () => {
		const t = setup();
		const a = t.tab('t1');
		const b = t.tab('t2');
		a.session.start();
		b.session.start();
		await settle();
		await settle();
		const core = t.cores[0] as FakeCore;
		const ca = t.channelOf(core, 't1');
		let resolved = false;
		void a.session.dispose().then(() => {
			resolved = true;
		});
		await settle();
		expect(resolved).toBe(true);
		// The attach and the tab's subscription (the channel after it) are closed on the core.
		expect(core.sent(ca, FrameKind.Close)).toHaveLength(1);
		expect(core.sent(t.channelOf(core, 't1', 'events.subscribe'), FrameKind.Close)).toHaveLength(1);
		expect(core.sent(t.channelOf(core, 't2', 'events.subscribe'), FrameKind.Close)).toHaveLength(0);
		expect(core.stdinEnded).toBe(false);
		// The other tab still types and gets its output.
		const cb = t.channelOf(core, 't2');
		b.session.input('x');
		expect(core.sent(cb, FrameKind.Data)).toHaveLength(1);
		core.write(core.frame(cb, FrameKind.Data, 'more'));
		expect(b.frames.at(-1)).toBe('more');
	});

	it('brings every tab back on one dial after the link drops, at once and resumed', async () => {
		const t = setup();
		const tabs = [t.tab('t1'), t.tab('t2'), t.tab('t3')];
		for (const tab of tabs) tab.session.start();
		await settle();
		await settle();
		t.cores[0]?.exit(255);
		for (const tab of tabs) expect(tab.closed.at(-1)).toMatch(/connection lost.*trying again$/);
		// The first try after a drop goes at once (no 1 s wait), for all three.
		expect(t.fire(0)).toBe(3);
		await settle();
		await settle();
		expect(t.cores).toHaveLength(2);
		const core = t.cores[1] as FakeCore;
		const attaches = core.calls.filter((call) => call.method === 'terminal.attach');
		expect(attaches.map((call) => call.params.terminal).sort()).toEqual(['t1', 't2', 't3']);
		for (const call of attaches) expect(call.params).toMatchObject({ resumed: true });
		for (const tab of tabs) expect(tab.frames.at(-1)).toContain('paint of');
	});

	it('closes once nobody holds it for the idle time, and not while somebody does', async () => {
		const t = setup(60_000);
		const release = t.link.hold();
		t.link.warm();
		await settle();
		const core = t.cores[0] as FakeCore;
		release();
		expect(t.link.current).not.toBeNull();
		// Held again before the idle time ran out: stays.
		const again = t.link.hold();
		expect(t.fire(60_000)).toBe(0);
		again();
		expect(t.fire(60_000)).toBe(1);
		expect(core.stdinEnded).toBe(true);
		expect(t.link.current).toBeNull();
	});

	it('aborts a link that does not answer a liveness check, and its tabs redial', async () => {
		const t = setup();
		const a = t.tab('t1');
		a.session.start();
		await settle();
		const core = t.cores[0] as FakeCore;
		core.manual = true;
		const checked = t.link.checkAlive(3000);
		expect(t.fire(3000)).toBe(1);
		await checked;
		expect(a.closed.at(-1)).toMatch(/did not answer; trying again$/);
		core.manual = false;
		expect(t.fire(0)).toBe(1);
		await settle();
		await settle();
		expect(t.cores).toHaveLength(2);
		expect(a.frames.at(-1)).toContain('paint of t1');
	});

	it('keeps a link that answers its liveness check', async () => {
		const t = setup();
		t.link.warm();
		await settle();
		const checked = t.link.checkAlive(3000);
		await settle();
		await checked;
		expect(t.link.current).not.toBeNull();
		expect(t.cores).toHaveLength(1);
		expect(t.cores[0]?.isExited).toBe(false);
	});

	it('shares one failed dial among the tabs waiting on it', async () => {
		const { spawn, cores } = fakeSpawner((core) => {
			core.silent = true;
		});
		const { timers } = manualTimers();
		const link = new HcTerminalLink({ argv: ['ssh', '-T', 'box', 'hc connect'], spawn, timers });
		const one = link.open();
		const two = link.open();
		cores[0]?.stderrText('ssh: Could not resolve hostname box\n');
		cores[0]?.exit(255);
		await expect(one).rejects.toThrow(/Could not resolve hostname/);
		await expect(two).rejects.toThrow(/Could not resolve hostname/);
		expect(cores).toHaveLength(1);
	});
});

describe('the herdr-core kind’s terminal links', () => {
	const ASHER: RuntimeConfig = { ...newRuntime('herdr-core', 'ssh', [], () => 0.5), host: 'asher' };

	function kindWith() {
		const { spawn, cores } = fakeSpawner((core) => {
			linkCore(core);
			core.handlers.set('doc.get', () => ({ value: { spaces: [] }, version: 1 }));
			const subscribe = core.handlers.get('events.subscribe');
			// The runtime's own subscription has no terminal filter.
			core.handlers.set('events.subscribe', (params, c, id) =>
				params.terminal === undefined ? { seq: 1, channel: 99, terminals: [] } : subscribe?.(params, c, id),
			);
		});
		const { timers } = manualTimers();
		const kind = createHerdrCoreKind({
			extraPath: () => '',
			spawnEnv: () => ({}),
			vaultPath: () => '/home/lasse/hvelv',
			vaultName: () => 'hvelv',
			onMismatch: () => undefined,
			currentScope: () => null,
			spawn,
			timers: { set: (callback, ms) => timers.setTimeout(callback, ms), clear: (handle) => timers.clearTimeout(handle) },
		});
		return { kind, cores };
	}

	it('dials the link in the background once the runtime is up, so a tab spawns nothing', async () => {
		const { kind, cores } = kindWith();
		const driver = kind.connection;
		if (!driver) throw new Error('driver');
		const coordinator = new ConnectionCoordinator({
			endpoint: () => endpointOf(ASHER),
			driver: () => driver,
			notice: () => undefined,
			errorChanged: () => undefined,
			onReplaced: () => undefined,
			onPrimed: () => undefined,
		});
		await coordinator.connect();
		await settle();
		await settle();
		// The runtime's connection, and its terminal link beside it.
		expect(cores).toHaveLength(2);
		expect(cores[1]?.calls.map((call) => call.method)).toEqual(['hello']);
		const first = kind.createTerminalSession({ target: 't1', mode: 'control', cols: 80, rows: 24 }, endpointOf(ASHER));
		const second = kind.createTerminalSession({ target: 't2', mode: 'observe', cols: 80, rows: 24 }, endpointOf(ASHER));
		first.start();
		second.start();
		await settle();
		expect(cores).toHaveLength(2);
		expect(cores[1]?.calls.filter((call) => call.method === 'terminal.attach')).toHaveLength(2);
		// Switching the tab off and on again is an attach, not a process.
		await first.dispose();
		const again = kind.createTerminalSession({ target: 't1', mode: 'observe', cols: 80, rows: 24 }, endpointOf(ASHER));
		again.start();
		await settle();
		expect(cores).toHaveLength(2);
		expect(cores[1]?.calls.filter((call) => call.method === 'terminal.attach')).toHaveLength(3);
		coordinator.dispose();
		await kind.dispose?.();
		expect(cores[1]?.stdinEnded).toBe(true);
	});

	it('closes the link of a runtime that left the registry', async () => {
		const { kind, cores } = kindWith();
		const session = kind.createTerminalSession({ target: 't1', mode: 'control', cols: 80, rows: 24 }, endpointOf(ASHER));
		session.start();
		await settle();
		expect(cores).toHaveLength(1);
		kind.registryChanged?.([ASHER]);
		expect(cores[0]?.stdinEnded).toBe(false);
		kind.registryChanged?.([]);
		expect(cores[0]?.stdinEnded).toBe(true);
	});
});
