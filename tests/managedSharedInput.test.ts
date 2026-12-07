/**
 * Shared input on managed Codex (ADR-0023, spec 0.12.0 §10.1–§10.3), with
 * two Gjetr clients on one fake herdr-core and one fake App Server: nobody
 * owns the input. Every client sends, steers and stops whenever it is
 * connected; a prompt not confirmed as sent stays with the client that sent
 * it; input typed in the TUI is only conversation; and "Open in terminal"
 * starts the TUI or takes a live one, moving nothing.
 */

import { describe, expect, it } from 'vitest';
import { TERMINAL_OPENS_LATER } from '../src/codex/managed';
import { UNCONFIRMED_PROMPT } from '../src/codex/control';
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

describe('every client sends: nobody owns the input', () => {
	it('two windows both send, each with its own gjetr client message id', async () => {
		const { rig, a, b, tui, socket } = await twoClients();
		const closeA = view(a, tui);
		const closeB = view(b, tui);
		await settle();
		expect(a.prompt.blocked?.(tui)).toBeNull();
		expect(b.prompt.blocked?.(tui)).toBeNull();
		await a.prompt.send(tui, 'from a');
		await settle();
		await b.prompt.send(tui, 'from b');
		await settle();
		expect(turnStarts(rig, socket)).toEqual(['from a', 'from b']);
		const ids = rig
			.server(socket)
			.requests.filter((request) => request.method === 'turn/start')
			.map((request) => String(request.params.clientUserMessageId));
		expect(ids[0]).toMatch(/^gjetr:client-a:/);
		expect(ids[1]).toMatch(/^gjetr:client-b:/);
		closeA();
		closeB();
	});

	it('input typed in the TUI is conversation only: the next message from the view goes as before', async () => {
		const { rig, a, seeded, tui, socket } = await twoClients();
		const close = view(a, tui);
		await settle();
		rig.server(socket).typedInTerminal(seeded.threadId, 'typed in the TUI', '6b1c2b6e-tui-own-id');
		await settle();
		expect(a.prompt.blocked?.(tui)).toBeNull();
		await a.prompt.send(tui, 'from the view');
		await settle();
		expect(turnStarts(rig, socket)).toEqual(['from the view']);
		close();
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
		close();
	});

	it('Stop reaches the running turn from any window, also one that did not start it', async () => {
		const { rig, a, b, tui, socket } = await twoClients();
		const closeA = view(a, tui);
		const closeB = view(b, tui);
		const app = rig.server(socket);
		app.autoComplete = false;
		await settle();
		await a.prompt.send(tui, 'long job');
		await settle();
		await b.prompt.interrupt?.(tui);
		await settle();
		expect(app.requests.filter((request) => request.method === 'turn/interrupt')).toHaveLength(1);
		closeA();
		closeB();
	});
});

describe('a prompt not confirmed as sent stays local (§10.3)', () => {
	async function lost() {
		const two = await twoClients();
		const { rig, a, tui, socket } = two;
		const closeA = view(a, tui);
		const closeB = view(two.b, tui);
		await settle();
		const app = rig.server(socket);
		app.lose.add('turn/start');
		const sending = a.prompt.send(tui, 'lost on the way');
		await settle();
		app.dropConnections();
		await expect(sending).rejects.toThrow();
		app.lose.clear();
		await settle(30);
		return { ...two, closeA, closeB };
	}

	it('the window that sent it says so; no other window hears of it, and nothing is blocked', async () => {
		const { rig, a, b, tui, socket, closeA, closeB } = await lost();
		const record = a.prompt.unconfirmed?.(tui);
		expect(record).toMatchObject({ message: UNCONFIRMED_PROMPT, sendAnyway: true });
		expect(b.prompt.unconfirmed?.(tui)).toBeNull();
		expect(a.prompt.blocked?.(tui)).toBeNull();
		expect(b.prompt.blocked?.(tui)).toBeNull();
		await b.prompt.send(tui, 'from b meanwhile');
		await settle();
		expect(turnStarts(rig, socket)).toEqual(['lost on the way', 'from b meanwhile']);
		// Still this window's to decide.
		expect(a.prompt.unconfirmed?.(tui)?.intentId).toBe(record?.intentId);
		closeA();
		closeB();
	});

	it('"Send anyway" sends it again, and the line goes once it is sent', async () => {
		const { rig, a, tui, socket, closeA, closeB } = await lost();
		const intentId = a.prompt.unconfirmed?.(tui)?.intentId ?? '';
		await a.prompt.send(tui, 'lost on the way', undefined, { sendAnyway: intentId });
		await settle();
		expect(turnStarts(rig, socket)).toEqual(['lost on the way', 'lost on the way']);
		expect(a.prompt.unconfirmed?.(tui)).toBeNull();
		closeA();
		closeB();
	});

	it('"Try again" asks Codex: a prompt it has after all clears the line, with no second send', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a', { agentOptions: { reconnectDelay: () => 60_000 } });
		const seeded = rig.seedBinding();
		await settle();
		const tui = seeded.tui ?? '';
		const socket = seeded.binding.socket;
		const close = view(a, tui);
		await settle();
		const app = rig.server(socket);
		// The turn starts, and nothing of it reaches this window before the link breaks; the next dial waits a minute.
		app.mute = true;
		const sending = a.prompt.send(tui, 'went through unseen');
		await settle();
		app.dropConnections();
		app.mute = false;
		await expect(sending).rejects.toThrow();
		await settle();
		const intentId = a.prompt.unconfirmed?.(tui)?.intentId ?? '';
		expect(intentId).not.toBe('');
		// Not connected: "Try again" cuts the wait short, and the snapshot of the new link says.
		await a.prompt.recheck?.(tui, intentId);
		await settle(30);
		expect(a.prompt.unconfirmed?.(tui)).toBeNull();
		expect(a.prompt.delivered?.(tui, intentId)).toEqual({ text: 'went through unseen' });
		expect(turnStarts(rig, socket)).toEqual(['went through unseen']);
		close();
	});
});

describe('"Open in terminal" (§10.1)', () => {
	it('starts the TUI where it is missing, on the same thread, and the row moves to it', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a');
		const seeded = rig.seedBinding({ tui: false });
		await settle();
		const opened = await a.agents.openTerminal(seeded.server);
		await settle();
		expect(opened).toMatchObject({ address: expect.any(String) as string });
		const address = opened && 'address' in opened ? opened.address : '';
		expect(rig.labels(address)).toMatchObject({ role: 'tui', thread: seeded.threadId, generation: 1 });
		expect(a.agents.pane(address)?.role).toBe('tui');
		// The view still sends: opening the terminal moves nothing.
		expect(a.prompt.blocked?.(address)).toBeNull();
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
		expect(a.prompt.blocked?.(started.binding.server ?? '')).toBeNull();
	});
});
