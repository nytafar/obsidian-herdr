/**
 * Input ownership of managed Codex, E1–E10 (spec 0.12.0, §10.1, §21.2,
 * §21.4), with two Gjetr clients on one fake herdr-core and one fake App
 * Server: the core decides every send, a stale local copy never sends, the
 * queue waits while the input is elsewhere, a Gjetr terminal tab types only
 * while the terminal has input, and input typed in the TUI moves the owner
 * there.
 */

import { describe, expect, it } from 'vitest';
import { TYPED_IN_TERMINAL, UNKNOWN_ORIGIN } from '../src/codex/managedAgent';
import { TERMINAL_OPENS_LATER } from '../src/codex/managed';
import { LEASE_DOC } from '../src/agentSession/inputLease';
import {
	INPUT_OTHER_WINDOW,
	INPUT_PENDING,
	INPUT_TERMINAL,
	INPUT_UNKNOWN,
	QUEUE_PAUSED_OTHER_WINDOW,
	QUEUE_PAUSED_TERMINAL,
	managedInputOwnership,
	InputListeners,
} from '../src/hc/managedInput';
import { PaneQueue } from '../src/native/promptQueue';
import { SEND_NOW } from '../src/native/promptSender';
import { ManagedRig, SCOPE_KEY, settle, VAULT, type RigClient } from './fixtures/managedRig';

/** Opens the agent's conversation for a client, as a view does; returns the close. */
function view(client: RigClient, address: string): () => void {
	const agent = client.agents.pane(address)?.agent;
	if (!agent) throw new Error(`no managed agent at ${address}`);
	const conversation = agent.open(() => undefined);
	return () => conversation.close();
}

function turnStarts(rig: ManagedRig, socket: string): string[] {
	return rig
		.server(socket)
		.requests.filter((request) => request.method === 'turn/start')
		.map((request) => String((request.params.input as { text: string }[])[0]?.text));
}

async function twoClients(options: Parameters<ManagedRig['seedBinding']>[0] = {}) {
	const rig = new ManagedRig();
	const a = rig.client('a');
	const b = rig.client('b');
	const seeded = rig.seedBinding(options);
	await settle();
	const tui = seeded.tui ?? seeded.server;
	return { rig, a, b, seeded, tui, socket: seeded.binding.socket };
}

describe('E1, E2: the core decides, and a permit comes before every send', () => {
	it('a client whose local copy is stale never sends: the core says it is not the holder', async () => {
		const { rig, a, b, tui, socket } = await twoClients({ owner: 'native', holder: 'client-b' });
		const closeA = view(a, tui);
		const closeB = view(b, tui);
		await settle();
		// b stops hearing doc events; a takes the input over.
		b.deaf = true;
		await a.agents.take(tui, 'native');
		await settle();
		expect(b.agents.inputState(tui)).toMatchObject({ owner: 'native', mine: true });
		const [fromA, fromB] = await Promise.allSettled([a.prompt.send(tui, 'from a'), b.prompt.send(tui, 'from b')]);
		await settle();
		expect(fromA.status).toBe('fulfilled');
		expect(fromB).toMatchObject({ status: 'rejected' });
		expect(turnStarts(rig, socket)).toEqual(['from a']);
		closeA();
		closeB();
	});

	it('of two holders sending at once, the permit lets exactly one through; the other keeps its text', async () => {
		const { rig, a, tui, socket } = await twoClients({ owner: 'native', holder: 'client-a' });
		const close = view(a, tui);
		await settle();
		rig.server(socket).autoComplete = false;
		const results = await Promise.allSettled([a.prompt.send(tui, 'one'), a.prompt.send(tui, 'two')]);
		await settle();
		expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
		expect(turnStarts(rig, socket)).toHaveLength(1);
		close();
	});

	it('sends with a gjetr client message id, and nothing while the terminal has input', async () => {
		const { rig, a, tui, socket } = await twoClients({ owner: 'terminal' });
		const close = view(a, tui);
		await settle();
		expect(a.prompt.blocked?.(tui)).toBe(INPUT_TERMINAL);
		await expect(a.prompt.send(tui, 'not now')).rejects.toThrow(INPUT_TERMINAL);
		expect(turnStarts(rig, socket)).toEqual([]);
		await a.agents.take(tui, 'native');
		await settle();
		expect(a.prompt.blocked?.(tui)).toBeNull();
		await a.prompt.send(tui, 'now');
		await settle();
		const start = rig.server(socket).requests.find((request) => request.method === 'turn/start');
		expect(String(start?.params.clientUserMessageId)).toMatch(/^gjetr:client-a:/);
		close();
	});
});

describe('E3, E4: settling, and the block on an unconfirmed send', () => {
	it('an accepted prompt clears pending in the core', async () => {
		const { rig, a, seeded, tui } = await twoClients();
		const close = view(a, tui);
		await settle();
		await a.prompt.send(tui, 'hello');
		await settle();
		expect(rig.leaseDoc()?.leases[seeded.binding.session.bindingId]?.pending).toBeNull();
		close();
	});

	it('a lost answer with the message seen live is accepted on that evidence', async () => {
		const { rig, a, seeded, tui, socket } = await twoClients();
		const close = view(a, tui);
		await settle();
		const app = rig.server(socket);
		app.swallow.add('turn/start');
		const sending = a.prompt.send(tui, 'answer lost');
		await settle();
		app.dropConnections();
		await Promise.allSettled([sending]);
		await settle(30);
		expect(rig.leaseDoc()?.leases[seeded.binding.session.bindingId]?.pending).toBeNull();
		expect(a.agents.blockedReason(tui)).toBeNull();
		close();
	});

	it('a send whose outcome is unknown blocks every client, until the snapshot after the reconnect shows it delivered', async () => {
		const { rig, a, b, seeded, tui, socket } = await twoClients();
		const closeA = view(a, tui);
		await settle();
		const app = rig.server(socket);
		app.mute = true;
		const sending = a.prompt.send(tui, 'went through unseen');
		await settle();
		app.dropConnections();
		app.mute = false;
		await expect(sending).rejects.toThrow();
		const id = seeded.binding.session.bindingId;
		await settle(30);
		expect(rig.leaseDoc()?.leases[id]?.pending).toBeNull();
		expect(a.agents.blockedReason(tui)).toBeNull();
		expect(b.agents.blockedReason(tui)).toBe(INPUT_OTHER_WINDOW);
		closeA();
	});

	it('a send lost before Codex read it stays unconfirmed: nobody sends until the user decides', async () => {
		const { rig, a, seeded, tui, socket } = await twoClients();
		const closeA = view(a, tui);
		await settle();
		const app = rig.server(socket);
		app.lose.add('turn/start');
		const sending = a.prompt.send(tui, 'lost on the way');
		await settle();
		app.dropConnections();
		await expect(sending).rejects.toThrow();
		app.lose.clear();
		await settle(30);
		const id = seeded.binding.session.bindingId;
		expect(rig.leaseDoc()?.leases[id]?.pending).toMatchObject({ state: 'unconfirmed', by: 'client-a' });
		expect(a.agents.blockedReason(tui)).toBe(INPUT_PENDING);
		await expect(a.prompt.send(tui, 'again')).rejects.toThrow(INPUT_PENDING);
		expect(turnStarts(rig, socket)).toEqual(['lost on the way']);
		closeA();
	});

	it('"Send anyway" belongs to the agent, not the box: a box made after the loss still has it, and it goes', async () => {
		const { rig, a, seeded, tui, socket } = await twoClients();
		const closeA = view(a, tui);
		await settle();
		const app = rig.server(socket);
		app.lose.add('turn/start');
		const sending = a.prompt.send(tui, 'lost on the way');
		await settle();
		app.dropConnections();
		await expect(sending).rejects.toThrow();
		app.lose.clear();
		await settle(30);
		const id = seeded.binding.session.bindingId;
		const pending = rig.leaseDoc()?.leases[id]?.pending as { intentId: string };
		// What a prompt box mounted now reads: no intent id of its own needed.
		expect(a.prompt.unconfirmed?.(tui)).toEqual({ message: 'Not confirmed as sent. Check the conversation before sending again.', intentId: pending.intentId, sendAnyway: true });
		await a.prompt.send(tui, 'lost on the way', undefined, { sendAnyway: pending.intentId });
		await settle();
		expect(turnStarts(rig, socket)).toEqual(['lost on the way', 'lost on the way']);
		expect(a.prompt.unconfirmed?.(tui)).toBeNull();
		closeA();
	});

	it('a prompt this client sent before Obsidian restarted offers "Send anyway" too', async () => {
		const { rig, a, seeded, tui } = await twoClients();
		const id = seeded.binding.session.bindingId;
		const doc = rig.leaseDoc();
		const lease = { ...(doc?.leases[id] ?? {}), pending: { intentId: 'x', type: 'prompt', by: 'client-a', session: 'another-process', generation: 1, at: 0, state: 'sent' } };
		rig.core.docs.set('gjetr-codex', { value: { v: 1, leases: { [id]: lease } }, version: 99 });
		rig.docChanged();
		await settle();
		expect(a.prompt.unconfirmed?.(tui)).toMatchObject({ intentId: 'x' });
	});

	it("another window's unsettled send blocks this one's box", async () => {
		const { rig, a, seeded, tui } = await twoClients();
		const id = seeded.binding.session.bindingId;
		const doc = rig.leaseDoc();
		const lease = { ...(doc?.leases[id] ?? {}), pending: { intentId: 'x', type: 'prompt', by: 'client-a', session: 'another-process', generation: 1, at: 0, state: 'sent' } };
		rig.core.docs.set('gjetr-codex', { value: { v: 1, leases: { [id]: lease } }, version: 99 });
		rig.docChanged();
		await settle();
		expect(a.agents.blockedReason(tui)).toBe(INPUT_PENDING);
	});
});

describe('E5: Stop', () => {
	it('reaches the running turn from the holder only, read from the core', async () => {
		const { rig, a, b, tui, socket } = await twoClients();
		const closeA = view(a, tui);
		const closeB = view(b, tui);
		const app = rig.server(socket);
		app.autoComplete = false;
		await settle();
		await a.prompt.send(tui, 'long job');
		await settle();
		await expect(b.prompt.interrupt?.(tui)).rejects.toThrow();
		expect(app.requests.filter((request) => request.method === 'turn/interrupt')).toHaveLength(0);
		await a.prompt.interrupt?.(tui);
		await settle();
		expect(app.requests.filter((request) => request.method === 'turn/interrupt')).toHaveLength(1);
		closeA();
		closeB();
	});
});

describe('E6: take over, and the switch', () => {
	it('one versioned write moves owner and holder; the other window sees why it cannot send', async () => {
		const { rig, a, b, seeded, tui } = await twoClients();
		await b.agents.take(tui, 'native');
		await settle();
		const lease = rig.leaseDoc()?.leases[seeded.binding.session.bindingId];
		expect(lease).toMatchObject({ owner: 'native', holder: 'client-b', term: 2 });
		expect(a.agents.inputState(tui)).toMatchObject({ owner: 'native', mine: false });
		expect(a.prompt.blocked?.(tui)).toBe(INPUT_OTHER_WINDOW);
		expect(b.prompt.blocked?.(tui)).toBeNull();
		await a.agents.take(tui, 'terminal');
		await settle();
		expect(b.prompt.blocked?.(tui)).toBe(INPUT_TERMINAL);
		expect(b.agents.inputState(tui)).toMatchObject({ owner: 'terminal', mine: false });
	});

	it('InputOwnership says the state, takes, and tells listeners of a change', async () => {
		const { a, tui } = await twoClients();
		const listeners = new InputListeners();
		a.agents.onChange((address) => listeners.emit(address));
		const input = managedInputOwnership(() => a.agents, listeners);
		const heard: string[] = [];
		input.on((paneId) => heard.push(paneId));
		expect(input.state(tui)).toEqual({ owner: 'native', mine: true, pending: false, note: null });
		expect(input.state('t-none')).toBeNull();
		await input.take(tui, 'terminal');
		await settle();
		expect(input.state(tui)?.owner).toBe('terminal');
		expect(heard).toContain(tui);
		expect(input.queuePaused?.(tui)).toBe(QUEUE_PAUSED_TERMINAL);
	});
});

describe('E7: the queue waits while the input is elsewhere', () => {
	it('holds its rows with the reason, and sends them once this window has the input again', async () => {
		const { rig, a, b, tui, socket } = await twoClients();
		const close = view(a, tui);
		await settle();
		await b.agents.take(tui, 'native');
		await settle();
		const queue = new PaneQueue({
			send: async (text, _images, options) => {
				await a.prompt.send(tui, text, undefined, options);
			},
			paused: () => a.agents.queuePaused(tui),
			timers: { set: () => 0, clear: () => undefined },
		});
		a.agents.onChange((address) => {
			if (address === tui) queue.inputChanged();
		});
		queue.setStatus('idle');
		queue.add('queued one');
		await settle();
		expect(queue.pausedReason).toBe(QUEUE_PAUSED_OTHER_WINDOW);
		expect(queue.rows.map((row) => row.text)).toEqual(['queued one']);
		expect(turnStarts(rig, socket)).toEqual([]);
		await a.agents.take(tui, 'native');
		await settle();
		expect(queue.pausedReason).toBeNull();
		expect(turnStarts(rig, socket)).toEqual(['queued one']);
		expect(queue.rows).toEqual([]);
		close();
	});

	it('a row that wakes during a takeover gets no permit and stays, quietly', async () => {
		const { rig, a, b, tui, socket } = await twoClients();
		const close = view(a, tui);
		await settle();
		// a's copy still says a holds the input; the core says b.
		a.deaf = true;
		await b.agents.take(tui, 'native');
		await settle();
		const queue = new PaneQueue({
			send: async (text, _images, options) => {
				await a.prompt.send(tui, text, undefined, options);
			},
			paused: () => a.agents.queuePaused(tui),
			timers: { set: () => 0, clear: () => undefined },
		});
		queue.setStatus('idle');
		queue.add('woke late');
		await settle();
		expect(queue.rows).toMatchObject([{ text: 'woke late', error: null, sending: false }]);
		expect(turnStarts(rig, socket)).toEqual([]);
		close();
	});
});

describe('E8: owner unknown', () => {
	it('sends nothing without an entry, keeps the terminal open, and take over repairs it', async () => {
		const { rig, a, seeded, tui, socket } = await twoClients();
		const close = view(a, tui);
		rig.core.docs.set('gjetr-codex', { value: { v: 1, leases: {} }, version: 50 });
		rig.docChanged();
		await settle();
		expect(a.agents.inputState(tui)?.owner).toBe('unknown');
		expect(a.prompt.blocked?.(tui)).toBe(INPUT_UNKNOWN);
		expect(a.agents.terminalInputOpen(tui)).toBe(true);
		await expect(a.prompt.send(tui, 'x')).rejects.toThrow(INPUT_UNKNOWN);
		expect(turnStarts(rig, socket)).toEqual([]);
		await a.agents.take(tui, 'native');
		await settle();
		expect(rig.leaseDoc()?.leases[seeded.binding.session.bindingId]).toMatchObject({ owner: 'native', holder: 'client-a' });
		close();
	});

	it('a client cut off from the core cannot confirm who has input', async () => {
		const { a, tui } = await twoClients();
		a.disconnect();
		expect(a.prompt.blocked?.(tui)).toBe(INPUT_UNKNOWN);
		expect(a.agents.terminalInputOpen(tui)).toBe(true);
		await a.connect();
		expect(a.prompt.blocked?.(tui)).toBeNull();
	});
});

describe('E9: the terminal tab', () => {
	it('types into the TUI only while the terminal has input, and never into the App Server', async () => {
		const { a, seeded, tui } = await twoClients();
		expect(a.agents.terminalInputOpen(tui)).toBe(false);
		// The App Server is no row while its TUI runs, and still takes no keystrokes: its labels say what it is.
		expect(a.agents.terminalInputOpen(seeded.server)).toBe(false);
		await a.agents.take(tui, 'terminal');
		await settle();
		expect(a.agents.terminalInputOpen(tui)).toBe(true);
		// Any other terminal is not ours to gate.
		expect(a.agents.terminalInputOpen('t-other')).toBe(true);
	});

	it('the App Server standing for the row takes no keystrokes', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a');
		const seeded = rig.seedBinding({ tui: false, owner: 'terminal' });
		await settle();
		expect(a.agents.terminalInputOpen(seeded.server)).toBe(false);
	});
});

describe('E10: typed in the terminal', () => {
	it("a user message with the TUI's own id moves the owner to the terminal, says so, and pauses the queue", async () => {
		const { rig, a, b, seeded, tui, socket } = await twoClients();
		const close = view(a, tui);
		await settle();
		rig.server(socket).typedInTerminal(seeded.threadId, 'typed in the TUI', '6b1c2b6e-tui-own-id');
		await settle();
		expect(rig.leaseDoc()?.leases[seeded.binding.session.bindingId]).toMatchObject({ owner: 'terminal', holder: null, term: 2 });
		expect(a.agents.inputState(tui)).toMatchObject({ owner: 'terminal', note: TYPED_IN_TERMINAL });
		expect(a.agents.queuePaused(tui)).toBe(QUEUE_PAUSED_TERMINAL);
		expect(b.agents.inputState(tui)?.owner).toBe('terminal');
		// Taking it back here clears the note.
		await a.agents.take(tui, 'native');
		await settle();
		expect(a.agents.inputState(tui)).toMatchObject({ owner: 'native', mine: true, note: null });
		close();
	});

	it('a message with no client id is a note only; one from Gjetr moves nothing', async () => {
		const { rig, a, seeded, tui, socket } = await twoClients();
		const close = view(a, tui);
		await settle();
		const app = rig.server(socket);
		app.typedInTerminal(seeded.threadId, 'whose?', null);
		await settle();
		expect(a.agents.inputState(tui)).toMatchObject({ owner: 'native', note: UNKNOWN_ORIGIN });
		app.typedInTerminal(seeded.threadId, 'another window', 'gjetr:client-b:intent-1');
		await settle();
		expect(rig.leaseDoc()?.leases[seeded.binding.session.bindingId]).toMatchObject({ owner: 'native', term: 1 });
		close();
	});

	it('a message from an older generation moves nothing, even while this window still holds the older lease (§21.4)', async () => {
		const { rig, a, seeded, tui, socket } = await twoClients();
		const close = view(a, tui);
		await settle();
		const bindingId = seeded.binding.session.bindingId;
		// A restart elsewhere moved the lease to generation 2 (term unchanged); this window has not heard yet.
		a.deaf = true;
		const doc = rig.leaseDoc();
		const lease = { ...doc?.leases[bindingId], generation: 2 };
		rig.core.docs.set(LEASE_DOC, { value: { v: 1, leases: { ...doc?.leases, [bindingId]: lease } }, version: (rig.core.docs.get(LEASE_DOC)?.version ?? 0) + 1 });
		rig.server(socket).typedInTerminal(seeded.threadId, 'typed into the old server', '6b1c2b6e-tui-own-id');
		await settle();
		expect(rig.leaseDoc()?.leases[bindingId]).toMatchObject({ owner: 'native', holder: a.clientId, generation: 2, term: 1 });
		close();
	});

	it('what the snapshot holds is history, not input: a reconnect moves nothing', async () => {
		const { rig, a, seeded, tui, socket } = await twoClients({ exchanges: [['typed earlier in the TUI', 'ok']] });
		const close = view(a, tui);
		await settle();
		rig.server(socket).dropConnections();
		await settle(12);
		expect(rig.leaseDoc()?.leases[seeded.binding.session.bindingId]).toMatchObject({ owner: 'native', term: 1 });
		close();
	});
});

describe('"Open in terminal" (§10.1)', () => {
	it('moves the input to the terminal and starts the TUI where it is missing, on the same thread', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a');
		const seeded = rig.seedBinding({ tui: false });
		await settle();
		const opened = await a.agents.openTerminal(seeded.server);
		await settle();
		expect(opened).toMatchObject({ address: expect.any(String) as string });
		const address = opened && 'address' in opened ? opened.address : '';
		expect(rig.labels(address)).toMatchObject({ role: 'tui', thread: seeded.threadId, generation: 1 });
		expect(rig.leaseDoc()?.leases[seeded.binding.session.bindingId]).toMatchObject({ owner: 'terminal' });
		expect(a.agents.terminalInputOpen(address)).toBe(true);
		// The row moved to the TUI.
		expect(a.agents.pane(address)?.role).toBe('tui');
	});

	it('takes a live TUI as it is', async () => {
		const { a, tui } = await twoClients();
		expect(await a.agents.openTerminal(tui)).toEqual({ address: tui });
	});

	it('has no terminal before the first message, and nothing to do for other panes', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a');
		const started = await a.agents.start({ cwd: `${VAULT}/notes`, scope: SCOPE_KEY, endpointId: 'local' }, { cwd: `${VAULT}/notes`, space: null });
		if (!started.ok) throw new Error(started.reason);
		expect(await a.agents.openTerminal(started.binding.server ?? '')).toEqual({ problem: TERMINAL_OPENS_LATER });
		expect(await a.agents.openTerminal('t-none')).toBeNull();
		// The first message goes without a lease: only this client knows the start.
		expect(a.prompt.blocked?.(started.binding.server ?? '')).toBeNull();
	});

	it('"Send now" during a turn steers it, with a gjetr id', async () => {
		const { rig, a, tui, socket } = await twoClients();
		const close = view(a, tui);
		const app = rig.server(socket);
		app.autoComplete = false;
		await settle();
		await a.prompt.send(tui, 'long job');
		await settle();
		await a.prompt.send(tui, 'and also this', undefined, SEND_NOW);
		await settle();
		const steer = app.requests.find((request) => request.method === 'turn/steer');
		expect(String(steer?.params.clientUserMessageId)).toMatch(/^gjetr:client-a:/);
		// Our own steer never moves the input.
		expect(a.agents.inputState(tui)).toMatchObject({ owner: 'native', mine: true });
		close();
	});
});
