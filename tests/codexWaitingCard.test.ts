/**
 * The managed Codex waiting card (spec 0.12.0, §10.4, §11.3, phase D1): the
 * state diagram of §10.4 as tests, first on the card's state as a value,
 * then end to end against the fake App Server, then as the card draws it.
 *
 * ```
 * [*] --> open: delivered in this epoch
 * open --> sent: the user answers, the permit is given
 * open --> [*]: evidence
 * sent --> [*]: evidence
 * sent --> uncertain: 5 s without evidence, or the link broke
 * open --> carried: the link broke
 * carried --> open: delivered again in a new epoch
 * uncertain --> open: delivered again in a new epoch ("Codex is still asking")
 * carried --> [*]: evidence
 * uncertain --> [*]: evidence
 * ```
 */

import { describe, expect, it, vi } from 'vitest';
import type { InputLease } from '../src/agentSession/inputLease';
import type { LedgerEntry } from '../src/agentSession/intent';
import { requestKeyId, type RequestKey } from '../src/agentSession/ref';
import { managedRequestCard, NATIVE_ANSWERS, type CardInput } from '../src/codex/requestCard';
import type { CommandApprovalRequest } from '../src/codex/wire';
import { SessionModel } from '../src/native/sessionModel';
import type { ManagedRequestCard, PendingRequest } from '../src/native/pendingRequest';
import { WaitingCardView } from '../src/native/waitingCardView';
import { ANSWER_IN_TERMINAL, MANAGED_WAITING_TITLE } from '../src/native/waitingCard';
import { CODEX_VOCABULARY } from '../src/agents/codex/vocabulary';
import type { SessionModelView } from '../src/native/sessionModel';
import type { HcManagedAgentsOptions } from '../src/hc/managedAgents';
import { hostEl, type FakeElement } from './fixtures/dom';
import { ManagedRig, settle, type RigClient } from './fixtures/managedRig';

const KEY: RequestKey = { bindingId: 'b1', generation: 1, requestId: 0 };

const approval: CommandApprovalRequest = {
	type: 'commandApproval',
	id: 0,
	threadId: 't',
	turnId: 'turn-1',
	itemId: 'cmd-1',
	approvalId: null,
	command: 'rm -rf build',
	cwd: '/w',
	reason: null,
	network: false,
	availableDecisions: ['accept', 'acceptForSession', 'cancel'],
};

const lease = (over: Partial<InputLease> = {}): InputLease => ({
	owner: 'native',
	holder: 'me',
	term: 1,
	generation: 1,
	pending: null,
	...over,
});

const answer = (epoch: number, state: LedgerEntry['state']): LedgerEntry => ({
	intent: { type: 'answer', intentId: `i${epoch}${state}`, request: KEY, answer: { type: 'allow' } },
	generation: 1,
	epoch,
	state,
	receipt: null,
	turnId: null,
});

function card(over: Partial<CardInput> = {}): ManagedRequestCard {
	return managedRequestCard({
		key: KEY,
		held: { request: approval, state: 'open', epoch: 2 },
		answers: [],
		lease: lease(),
		clientId: 'me',
		session: 'now',
		serverVersion: '0.174.0',
		...over,
	});
}

describe('§10.4 as a value: where the card stands', () => {
	it('N1 passed: the answer buttons are on', () => {
		expect(NATIVE_ANSWERS).toBe(true);
	});

	it('[*] --> open: delivered on the open epoch, answerable by the holder', () => {
		expect(card()).toEqual({
			state: 'open',
			waiting: false,
			stillAsking: false,
			answers: ['allow', 'deny', 'allow-session'],
			supported: true,
			asking: null,
		});
	});

	it('open without the input, or with a send pending, or with N1 off, or on another generation: no buttons', () => {
		expect(card({ lease: lease({ owner: 'terminal', holder: null }) }).answers).toEqual([]);
		expect(card({ lease: lease({ holder: 'other' }) }).answers).toEqual([]);
		expect(card({ lease: null }).answers).toEqual([]);
		expect(card({ lease: lease({ generation: 2 }) }).answers).toEqual([]);
		const pending = { intentId: 'p', type: 'prompt' as const, by: 'me', session: 's', generation: 1, at: 0, state: 'sent' as const };
		expect(card({ lease: lease({ pending }) }).answers).toEqual([]);
		expect(card({ nativeAnswers: false }).answers).toEqual([]);
		expect(card({ nativeAnswers: false }).state).toBe('open');
	});

	it('deny only where announced or on a tested version, the session grant only where announced (§21.5)', () => {
		expect(card({ serverVersion: '0.180.0', held: { request: { ...approval, availableDecisions: ['accept'] }, state: 'open', epoch: 2 } }).answers).toEqual([
			'allow',
		]);
		expect(card({ held: { request: { ...approval, availableDecisions: ['accept', 'cancel'] }, state: 'open', epoch: 2 } }).answers).toEqual([
			'allow',
			'deny',
		]);
	});

	it('open --> sent: an answer on this epoch waits for evidence', () => {
		expect(card({ answers: [answer(2, 'sent')] })).toMatchObject({ state: 'sent', answers: [] });
	});

	it('sent --> uncertain: no evidence in 5 s', () => {
		expect(card({ answers: [answer(2, 'unconfirmed')] })).toMatchObject({ state: 'uncertain', answers: [] });
	});

	it('open --> carried, and sent --> uncertain on a break: the link ended, the request is carried', () => {
		expect(card({ held: { request: approval, state: 'checking', epoch: null } })).toMatchObject({ state: 'carried', waiting: false, answers: [] });
		expect(card({ held: { request: approval, state: 'waiting', epoch: null }, answers: [answer(1, 'unconfirmed')] })).toMatchObject({
			state: 'carried',
			waiting: true,
		});
	});

	it('carried --> open: delivered again on a new epoch, with nothing answered', () => {
		expect(card({ held: { request: approval, state: 'open', epoch: 3 } })).toMatchObject({ state: 'open', stillAsking: false });
	});

	it('uncertain --> open: delivered again after an unconfirmed answer, still asking, and a second answer to the same key may go (§21.2)', () => {
		const pending = {
			intentId: 'i1unconfirmed',
			type: 'answer' as const,
			by: 'me',
			session: 's',
			generation: 1,
			at: 0,
			state: 'unconfirmed' as const,
			request: requestKeyId(KEY),
		};
		expect(card({ answers: [answer(1, 'unconfirmed')], lease: lease({ pending }) })).toMatchObject({
			state: 'open',
			stillAsking: true,
			answers: ['allow', 'deny', 'allow-session'],
		});
		// A pending of another request still holds every answer back (E4).
		expect(card({ answers: [answer(1, 'unconfirmed')], lease: lease({ pending: { ...pending, request: 'other' } }) }).answers).toEqual([]);
	});

	it('replayed after Obsidian restarted: the lease alone says an earlier answer may still arrive, and the same key may be answered again', () => {
		const earlier = {
			intentId: 'a0',
			type: 'answer' as const,
			by: 'me',
			session: 'before',
			generation: 1,
			at: 0,
			state: 'sent' as const,
			request: requestKeyId(KEY),
		};
		// No local history: the ledger of this process holds nothing.
		expect(card({ lease: lease({ pending: earlier }) })).toMatchObject({
			state: 'open',
			stillAsking: true,
			answers: ['allow', 'deny', 'allow-session'],
		});
		// Marked unconfirmed by whoever: the same.
		expect(card({ lease: lease({ pending: { ...earlier, by: 'other', state: 'unconfirmed' } }) })).toMatchObject({ stillAsking: true });
		// This process's own answer still on its way, or another client's: no buttons.
		expect(card({ lease: lease({ pending: { ...earlier, session: 'now' } }) }).answers).toEqual([]);
		expect(card({ lease: lease({ pending: { ...earlier, by: 'other' } }) }).answers).toEqual([]);
	});

	it('a request the view cannot answer says what it asks, and never has buttons', () => {
		expect(card({ held: { request: { ...approval, network: true }, state: 'open', epoch: 2 } })).toMatchObject({
			supported: false,
			asking: 'network access',
			answers: [],
		});
		expect(
			card({ held: { request: { type: 'other', id: 0, method: 'item/tool/requestUserInput', threadId: 't', turnId: null, itemId: null }, state: 'open', epoch: 2 } }),
		).toMatchObject({ supported: false, asking: 'an answer to a question', answers: [] });
		expect(card({ held: { request: { type: 'other', id: 0, method: 'x/unknown', threadId: 't', turnId: null, itemId: null }, state: 'open', epoch: 2 } }).asking).toBeNull();
	});
});

// ---------------------------------------------------------------- end to end ---

function view(client: RigClient, address: string): SessionModel {
	const model = new SessionModel({ endpointId: 'local', paneId: address, watcher: () => client.watcher, source: () => null, threads: () => client.agents });
	model.start();
	return model;
}

async function seeded(agentOptions: HcManagedAgentsOptions['agentOptions'] = {}) {
	const rig = new ManagedRig();
	const a = rig.client('a', { agentOptions });
	const seed = rig.seedBinding({ holder: a.clientId });
	await settle();
	const address = seed.tui ?? '';
	const model = view(a, address);
	await settle();
	return { rig, a, model, address, ...seed };
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('§10.4 end to end, against the fake App Server', () => {
	it('[*] --> open --> sent --> [*]: delivered, answered once with the id as it came, gone on serverRequest/resolved', async () => {
		const { a, app, model, address, threadId } = await seeded();
		app.autoComplete = false;
		const id = app.askApproval(threadId);
		await settle();
		expect(model.agentStatus).toBe('blocked');
		const request = model.request as PendingRequest;
		expect(request.managed).toMatchObject({ state: 'open', answers: ['allow', 'deny', 'allow-session'] });
		expect(request.input).toMatchObject({ command: 'rm -rf build' });
		await a.responder.respond(address, request.id, { type: 'deny' });
		await settle();
		expect(app.answers).toEqual([{ id, result: { decision: 'decline' } }]);
		expect(model.request).toBeNull();
		model.dispose();
	});

	it('sent --> uncertain --> open ("still asking") --> [*]: an answer the server never took', async () => {
		const { a, app, model, address, threadId } = await seeded({ answerConfirmMs: 20, reconnectDelay: () => 0 });
		app.autoComplete = false;
		app.resolveOnAnswer = false;
		app.askApproval(threadId);
		await settle();
		const request = model.request as PendingRequest;
		const sent = a.responder.respond(address, request.id, { type: 'allow' });
		await settle();
		expect(model.request?.managed?.state).toBe('sent');
		await wait(40);
		await sent;
		expect(model.request?.managed).toMatchObject({ state: 'uncertain', answers: [] });
		// The link breaks and comes back: the server replays what it still asks.
		app.dropConnections();
		await settle(12);
		await wait(10);
		await settle(12);
		const again = model.request as PendingRequest;
		expect(again.managed).toMatchObject({ state: 'open', stillAsking: true, answers: ['allow', 'deny', 'allow-session'] });
		await a.responder.respond(address, again.id, { type: 'allow' }).catch(() => undefined);
		await settle();
		expect(app.answers).toHaveLength(2);
		app.resolve([...app.asking.keys()][0] ?? 0);
		await settle();
		expect(model.request).toBeNull();
		model.dispose();
	});

	it('open --> carried: the link broke, and the card says it is checking', async () => {
		const { app, model, threadId } = await seeded({ reconnectDelay: () => 60_000 });
		app.autoComplete = false;
		app.askApproval(threadId);
		await settle();
		app.dropConnections();
		await settle();
		expect(model.request?.managed).toMatchObject({ state: 'carried', waiting: false, answers: [] });
		model.dispose();
	});

	it('a break in the link keeps the card and Open in terminal: a request stays until evidence it is gone (§21.3)', async () => {
		for (const tui of [true, false]) {
			const rig = new ManagedRig();
			const a = rig.client('a', { agentOptions: { reconnectDelay: () => 60_000 } });
			const seed = rig.seedBinding({ holder: a.clientId, tui });
			await settle();
			const address = seed.tui ?? seed.server;
			const model = view(a, address);
			await settle();
			seed.app.autoComplete = false;
			seed.app.askApproval(seed.threadId);
			await settle();
			expect(model.agentStatus).toBe('blocked');
			// The link breaks (the TUI closed, Codex unreachable): no evidence the request went.
			seed.app.dropConnections();
			await settle();
			expect(model.agentStatus).toBe('blocked');
			expect(a.watcher.snapshot(address)?.agentStatus).toBe('blocked');
			expect(model.request?.managed).toMatchObject({ state: 'carried', answers: [] });
			const { el, host } = hostEl();
			const card = new WaitingCardView({
				model: () => model,
				paneId: () => address,
				keySender: { sendKeys: async () => {} },
				responder: a.responder,
				autoTrustFolders: () => false,
				openInTerminal: () => {},
				vaultPath: () => '/vault',
				renderMarkdown: async () => {},
				setPromptHidden: () => {},
				notify: () => {},
			});
			card.update(host, model.agentStatus);
			expect(el.findAll('herdr-native-waiting-action').map((button) => button.textContent)).toEqual(['Open in terminal']);
			expect(el.findAll('herdr-native-waiting-hint').map((hint) => hint.textContent)).toEqual(['Checking…']);
			model.dispose();
		}
	});

	it('a late permit nothing was sent for is withdrawn, and the card gets its answer buttons back (§21.2)', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a', { callDeadlineMs: 30 });
		const seed = rig.seedBinding({ holder: a.clientId });
		await settle();
		const address = seed.tui ?? '';
		const model = view(a, address);
		await settle();
		seed.app.autoComplete = false;
		seed.app.resolveOnAnswer = false;
		seed.app.askApproval(seed.threadId);
		await settle();
		const request = model.request as PendingRequest;
		expect(request.managed?.answers).toEqual(['allow', 'deny', 'allow-session']);
		// The permit's write reaches the core only after its deadline: nothing is sent for it.
		let land!: () => void;
		rig.core.holdNext.set('doc.set', [new Promise<void>((resolve) => (land = resolve))]);
		await a.responder.respond(address, request.id, { type: 'allow' }).catch(() => undefined);
		await settle();
		expect(seed.app.answers).toEqual([]);
		// What the view hears: the surface draws the card again when the input moves (the
		// connection's input listeners, which the agents' changes feed, as herdrCoreKind wires them).
		const drawn: string[][] = [];
		a.agents.onChange((moved) => {
			if (moved === address) drawn.push([...(model.request?.managed?.answers ?? [])]);
		});
		land();
		await settle(20);
		const id = seed.binding.session.bindingId;
		expect(rig.leaseDoc()?.leases[id]?.pending).toBeNull();
		expect(drawn).toContainEqual([]);
		expect(drawn.at(-1)).toEqual(['allow', 'deny', 'allow-session']);
		model.dispose();
	});

	it('the terminal holds the input: the card is open, with no answer buttons', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a');
		const { tui, threadId, app } = rig.seedBinding({ owner: 'terminal' });
		await settle();
		const model = view(a, tui ?? '');
		await settle();
		app.autoComplete = false;
		app.askApproval(threadId);
		await settle();
		expect(model.request?.managed).toMatchObject({ state: 'open', answers: [] });
		model.dispose();
	});

	it('the tab closed and opened again: the new conversation never reuses the answer\'s epoch, and the card asks again', async () => {
		const { a, app, model, address, threadId } = await seeded({ answerConfirmMs: 60_000, lingerMs: 10 });
		app.autoComplete = false;
		app.resolveOnAnswer = false;
		app.askApproval(threadId);
		await settle();
		const request = model.request as PendingRequest;
		const sent = a.responder.respond(address, request.id, { type: 'allow' });
		await settle();
		expect(model.request?.managed?.state).toBe('sent');
		// The only tab closes; the agent lets its link go after the linger.
		model.dispose();
		await wait(30);
		await settle();
		// The answer's link ended with it: it is not known to have arrived.
		await sent;
		const again = view(a, address);
		await settle(12);
		expect(again.request?.managed).toMatchObject({ state: 'open', stillAsking: true, answers: ['allow', 'deny', 'allow-session'] });
		again.dispose();
	});

	it('a request the view cannot answer is shown, never answered (B20)', async () => {
		const { a, app, model, address, threadId } = await seeded();
		app.autoComplete = false;
		app.askOther(threadId, 'item/fileChange/requestApproval', { turnId: 'turn-x', itemId: 'f1', reason: 'write outside' });
		await settle();
		const request = model.request as PendingRequest;
		expect(request.managed).toMatchObject({ supported: false, asking: 'approval to change files', answers: [] });
		await expect(a.responder.respond(address, request.id, { type: 'allow' })).rejects.toThrow();
		expect(app.answers).toEqual([]);
		model.dispose();
	});
});

// ---------------------------------------------------------------- the card ---

function pending(managed: ManagedRequestCard): PendingRequest {
	return {
		id: 'req-1',
		kind: 'permission',
		toolName: 'commandExecution',
		toolUseId: 'cmd-1',
		input: { command: 'rm -rf build', cwd: '/w' },
		reason: 'It cleans up',
		questions: [],
		plan: '',
		session: null,
		project: null,
		managed,
	};
}

const OPEN: ManagedRequestCard = { state: 'open', waiting: false, stillAsking: false, answers: ['allow', 'deny', 'allow-session'], supported: true, asking: null };

function cardOn(model: Partial<SessionModelView>) {
	const { el, host } = hostEl();
	const respond = vi.fn(async () => {});
	const openInTerminal = vi.fn();
	const view = new WaitingCardView({
		model: () => ({ state: { turns: [], raw: {} }, format: CODEX_VOCABULARY, agentStatus: 'blocked', ...model }) as unknown as SessionModelView,
		paneId: () => 'p1',
		keySender: { sendKeys: async () => {} },
		responder: { respond },
		autoTrustFolders: () => false,
		openInTerminal,
		vaultPath: () => '/vault',
		renderMarkdown: async () => {},
		setPromptHidden: () => {},
		notify: () => {},
	});
	view.update(host, 'blocked');
	return { el, view, host, respond, openInTerminal };
}

const buttons = (el: FakeElement): string[] => el.findAll('herdr-native-waiting-action').map((button) => button.textContent);
const hints = (el: FakeElement): string[] => el.findAll('herdr-native-waiting-hint').map((hint) => hint.textContent);

describe('§11.3: the card as drawn', () => {
	it('open with the input: Waiting for you, the command, its folder and reason, Allow · Deny · Allow for this session · Open in terminal', async () => {
		const { el, respond } = cardOn({ request: pending(OPEN) });
		expect(el.find('herdr-native-waiting-title').textContent).toBe(MANAGED_WAITING_TITLE);
		expect(el.find('herdr-native-waiting-command').textContent).toBe('rm -rf build');
		expect(el.find('herdr-native-waiting-cwd').textContent).toBe('In /w');
		expect(el.find('herdr-native-waiting-reason').textContent).toBe('It cleans up');
		expect(buttons(el)).toEqual(['Allow', 'Deny', 'Allow for this session', 'Open in terminal']);
		el.findAll('herdr-native-waiting-action')[1]?.dispatch('click');
		await settle();
		expect(respond).toHaveBeenCalledWith('p1', 'req-1', { type: 'deny' });
	});

	it('without the input, or N1 off: Open in terminal alone', () => {
		const { el, openInTerminal } = cardOn({ request: pending({ ...OPEN, answers: [] }) });
		expect(buttons(el)).toEqual(['Open in terminal']);
		el.find('herdr-native-waiting-terminal').dispatch('click');
		expect(openInTerminal).toHaveBeenCalled();
	});

	it('says where a card without buttons stands', () => {
		const said = (managed: Partial<ManagedRequestCard>): string[] => hints(cardOn({ request: pending({ ...OPEN, answers: [], ...managed }) }).el);
		expect(said({ state: 'sent' })).toEqual(['Sending…']);
		expect(said({ state: 'uncertain' })).toEqual(['Sent. Waiting for Codex to confirm.']);
		expect(said({ state: 'carried' })).toEqual(['Checking…']);
		expect(said({ state: 'carried', waiting: true })).toEqual(['Waiting for you. Answer in the terminal.']);
		expect(said({ state: 'open', stillAsking: true, answers: ['allow'] })).toEqual([
			'Codex is still asking. Your earlier answer may still arrive.',
		]);
	});

	it('a request it cannot answer says so, and what it asks for', () => {
		const { el } = cardOn({ request: pending({ ...OPEN, answers: [], supported: false, asking: 'approval to change files' }) });
		expect(el.find('herdr-native-waiting-body').textContent).toBe('Codex is asking something this view cannot answer yet.');
		expect(el.find('herdr-native-waiting-reason').textContent).toBe('It asks for approval to change files.');
		expect(buttons(el)).toEqual(['Open in terminal']);
	});

	it('the thread waits with no request seen: Answer in the terminal', () => {
		const { el } = cardOn({ request: null, sourceWaiting: 'approval' });
		expect(el.find('herdr-native-waiting-title').textContent).toBe(MANAGED_WAITING_TITLE);
		expect(hints(el)).toEqual([ANSWER_IN_TERMINAL]);
		expect(buttons(el)).toEqual(['Open in terminal']);
	});

	it('keeps the card while the request reads the same, and draws it again when its state moves', () => {
		let request = pending(OPEN);
		const { el, view, host } = cardOn({
			get request() {
				return request;
			},
		});
		const first = el.find('herdr-native-waiting');
		request = pending(OPEN);
		view.update(host, 'blocked');
		expect(el.find('herdr-native-waiting')).toBe(first);
		request = pending({ ...OPEN, state: 'sent', answers: [] });
		view.update(host, 'blocked');
		expect(el.find('herdr-native-waiting')).not.toBe(first);
		expect(hints(el)).toEqual(['Sending…']);
	});
});
