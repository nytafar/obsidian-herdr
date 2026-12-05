/**
 * One block's request on a pane's screen, from read to receipt (#186), at the
 * module's own interface: no DOM and no surface. The screen is the scripted
 * fake, behind the real answer driver.
 */

import { describe, expect, it, vi } from 'vitest';
import { parseClaudeScreen } from '../src/agents/claude/screenDialog';
import { defaultAgentFormat } from '../src/agents/catalog';
import type { ToolEntry } from '../src/native/conversation';
import { ScreenAnswerer, type AnswerTiming, type ScreenAnswer } from '../src/native/screenAnswer';
import { ScreenAnswerers, type ScreenAnswering } from '../src/native/screenAnswerers';
import { screenBlock, ScreenRequest, TrustSettle } from '../src/native/screenRequest';
import type { PaneGlance } from '../src/native/sessionWatcher';
import { TrustWatch } from '../src/native/trustWatch';
import {
	bashDialog,
	FakeClaudeScreen,
	rendererChoice,
	trustDialog,
	type SimDialog,
	type SimOptions,
	type SimResult,
} from './fixtures/fakeClaudeScreen';
import { CWD, entryFor, FakeModel } from './fixtures/fakeSessionModel';

const FAST: AnswerTiming = { pollMs: 1, stepMs: 300, confirmMs: 10, quietMs: 60, lateMs: 600, receiptMs: 300 };
const KEY = ['local', 'w4:p1'] as const;

function setup(dialog: SimDialog, options: SimOptions = {}) {
	const model = new FakeModel();
	model.agentStatus = 'blocked';
	if (dialog.kind === 'trust') {
		model.path = null;
		model.agentSession = '';
	}
	let written = 0;
	const dialogs = new Map<string, SimDialog>();
	if ('id' in dialog) dialogs.set(dialog.id, dialog);
	const sim = new FakeClaudeScreen(dialog, {
		...options,
		onKey: (call, s) => {
			options.onKey?.(call, s);
			while (written < s.results.length) {
				const result = s.results[written++] as SimResult;
				if (result.kind === 'trust') model.start();
				else if (result.kind !== 'choice') model.add(entryFor(result, dialogs));
			}
		},
	});
	const claims = new ScreenAnswerers();
	/** The pane as the runtime reports it; `gone` takes it away. */
	const pane = { gone: false };
	const glance = (): PaneGlance | null =>
		pane.gone
			? null
			: { paneId: 'w4:p1', cwd: CWD, agent: 'claude', agentSession: model.agentSession, agentStatus: model.agentStatus };
	const answering: ScreenAnswering = {
		answerer: new ScreenAnswerer({ screen: sim, parse: parseClaudeScreen, timing: FAST }),
		screen: sim,
		parse: parseClaudeScreen,
		statusMessage: () => null,
		cwd: () => CWD,
		pane: glance,
		claimTrust: () => claims.claimTrust(...KEY),
		releaseTrust: () => claims.releaseTrust(...KEY),
		retryMs: 1,
		settleMs: 1000,
		nextReadMs: 60_000,
	};
	const clock = { now: 0 };
	const changed = vi.fn();
	const next = vi.fn();
	const format = defaultAgentFormat();
	const request = new ScreenRequest({
		block: screenBlock(model),
		screen: answering,
		callKind: (call) => format?.pendingCall(call)?.kind ?? null,
		paneId: () => 'w4:p1',
		model: () => model,
		changed,
		next,
		now: () => clock.now,
	});
	/** Presses and waits for the outcome. */
	const answer = async (given: ScreenAnswer) => {
		const sent = request.answer(given, answering);
		if (sent === null || sent === 'claimed') throw new Error(`not sent: ${String(sent)}`);
		return sent;
	};
	/** Reads until the request is there; the clock runs, so a trust prompt settles. */
	const ready = async (): Promise<void> => {
		request.start();
		await vi.waitFor(() => {
			clock.now += 500;
			expect(request.phase).toBe('ready');
		});
	};
	return { model, sim, claims, pane, glance, answering, clock, changed, next, request, answer, ready };
}

function pending(id: string, name: string, input: Record<string, unknown>): ToolEntry {
	return { kind: 'tool', id, name, input, result: null, status: 'pending', notification: null, report: null };
}

describe('reading', () => {
	it('reads again while no dialog is drawn yet, and says so once', async () => {
		const s = setup({ kind: 'composer' }, {
			onRead: (sim) => {
				if (sim.reads === 3) sim.dialog = bashDialog('touch one.txt');
			},
		});
		await s.ready();
		expect(s.request.expectation).toMatchObject({ kind: 'permission', tool: 'Bash' });
		expect(s.changed).toHaveBeenCalledTimes(1);
	});

	it('gives up after five reads that show none', async () => {
		const s = setup({ kind: 'composer' });
		s.request.start();
		await vi.waitFor(() => expect(s.request.phase).toBe('none'));
		expect(s.sim.reads).toBe(5);
	});

	it('reads and says nothing more once it is let go of', async () => {
		const s = setup({ kind: 'composer' });
		s.request.start();
		s.request.stop('the view was closed');
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(s.sim.reads).toBeLessThanOrEqual(1);
		expect(s.changed).not.toHaveBeenCalled();
		expect(s.request.answer({ kind: 'allow' }, s.answering)).toBeNull();
	});
});

describe('the trust prompt (#167)', () => {
	it('settles only over looks that all showed it', () => {
		const clock = { now: 0 };
		const settle = new TrustSettle(1000, () => clock.now);
		expect(settle.saw(true)).toBe(false);
		clock.now = 999;
		expect(settle.saw(true)).toBe(false);
		clock.now = 1000;
		expect(settle.saw(true)).toBe(true);
		expect(settle.saw(false)).toBe(false);
		clock.now = 5000;
		expect(settle.saw(true)).toBe(false);
	});

	it('is not offered before it stayed up, however often it is read', async () => {
		const s = setup(trustDialog(CWD));
		s.request.start();
		// More reads than a screen without a dialog would get.
		await vi.waitFor(() => expect(s.sim.reads).toBeGreaterThan(14));
		expect(s.request.phase).toBe('reading');
		s.clock.now = 1000;
		await vi.waitFor(() => expect(s.request.phase).toBe('ready'));
		expect(s.sim.keys).toEqual([]);
	});

	it('waits again when a read between showed no prompt', async () => {
		const trust = trustDialog(CWD);
		const s = setup(trust, {
			onRead: (sim) => {
				// One torn read, just as the first wait would have been over.
				sim.dialog = sim.reads === 5 ? { kind: 'composer' } : trust;
				if (sim.reads === 5) s.clock.now = 1000;
			},
		});
		s.request.start();
		await vi.waitFor(() => expect(s.sim.reads).toBeGreaterThan(14));
		expect(s.request.phase).toBe('reading');
		s.clock.now = 2000;
		await vi.waitFor(() => expect(s.request.phase).toBe('ready'));
	});


	it('never counts a prompt for another folder, however long it stays', async () => {
		const s = setup(trustDialog('/tmp/somewhere-else'));
		s.clock.now = 10_000;
		s.request.start();
		await vi.waitFor(() => expect(s.request.phase).toBe('none'));
		expect(s.request.reason).toMatch(/names another folder/);
		expect(s.sim.keys).toEqual([]);
	});

	it('takes the session starting as the receipt', async () => {
		const s = setup(trustDialog(CWD));
		await s.ready();
		expect(await s.answer({ kind: 'trust' })).toEqual({ kind: 'answered', receipt: { kind: 'started' } });
		expect(s.sim.keys).toEqual(['down', 'enter']);
	});

	it('says Claude exited when the pane is gone after the press', async () => {
		const s = setup(trustDialog(CWD), { received: () => ({ kind: 'exited' }) });
		await s.ready();
		s.pane.gone = true;
		expect(await s.answer({ kind: 'trust' })).toMatchObject({ kind: 'misfire', receipt: { kind: 'exited' } });
	});

	it('is pressed once between the card and the trust watch', async () => {
		const s = setup(trustDialog(CWD), { drop: (key) => key === 'enter' });
		const watch = new TrustWatch({
			enabled: () => true,
			claimed: () => s.claims.trustClaimed(...KEY),
			pane: s.glance,
			answering: () => s.answering,
			release: s.answering.releaseTrust,
			notify: () => {},
			settleMs: 0,
			now: () => s.clock.now,
		});
		await s.ready();
		expect(await s.answer({ kind: 'trust' })).toMatchObject({ kind: 'not-taken' });
		// The key did not take: neither the watch nor another press follows it.
		const reads = s.sim.reads;
		watch.tick();
		await vi.waitFor(() => expect(s.sim.reads).toBeGreaterThan(reads));
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(s.request.answer({ kind: 'trust' }, s.answering)).toBe('claimed');
		expect(s.sim.keys.filter((key) => key === 'enter')).toHaveLength(1);
	});

	it('gives the claim back when the press sent nothing', async () => {
		const s = setup(trustDialog(CWD));
		await s.ready();
		s.sim.dialog = { kind: 'composer' };
		expect(await s.answer({ kind: 'trust' })).toMatchObject({ kind: 'refused', pressed: 0 });
		expect(s.sim.keys).toEqual([]);
		expect(s.claims.trustClaimed(...KEY)).toBe(false);
	});
});

describe('whose block it is', () => {
	it('is another request’s when the block changed, or Claude asked something else', async () => {
		const s = setup(bashDialog('touch one.txt'));
		await s.ready();
		expect(s.request.holds(screenBlock(s.model))).toBe(true);
		s.model.add(pending('toolu_other', 'Bash', { command: 'rm -rf build' }));
		expect(s.request.holds(screenBlock(s.model))).toBe(false);
		const moved = setup(bashDialog('touch one.txt'));
		await moved.ready();
		moved.model.agentSession = 'session-9';
		expect(moved.request.holds(screenBlock(moved.model))).toBe(false);
	});

	it('keeps its own call landing late', async () => {
		const s = setup(bashDialog('touch one.txt'));
		await s.ready();
		s.model.add(pending('toolu_late', 'Bash', { command: 'touch one.txt' }));
		expect(s.request.holds(screenBlock(s.model))).toBe(true);
		expect(s.request.holds(screenBlock(s.model))).toBe(true);
	});

	it('lets its answer go on when its own call lands while it runs', async () => {
		let landed = false;
		const s = setup(bashDialog('touch one.txt'), {
			onKey: (call) => {
				if (landed || !('key' in call) || call.key !== 'down') return;
				landed = true;
				s.model.add(pending('toolu_late', 'Bash', { command: 'touch one.txt' }));
				expect(s.request.holds(screenBlock(s.model))).toBe(true);
			},
		});
		await s.ready();
		const outcome = await s.answer({ kind: 'deny-with-feedback', feedback: 'no' });
		expect(landed).toBe(true);
		expect(outcome.kind).not.toBe('cancelled');
		expect(s.sim.keys.at(-1)).toBe('enter');
	});

	it.each([
		['a new session', (model: FakeModel) => void (model.agentSession = 'session-9'), 'the session changed'],
		[
			'a newer request',
			(model: FakeModel) => model.add(pending('toolu_new', 'Bash', { command: 'rm -rf build' })),
			'Claude asked something new',
		],
	])('stops an answer before its next key on %s', async (_name, change, reason) => {
		const s = setup(bashDialog('touch one.txt'), {
			onKey: (call) => {
				if (!('key' in call) || call.key !== 'down' || s.request.phase !== 'ready' || changedOnce) return;
				changedOnce = true;
				change(s.model);
				expect(s.request.holds(screenBlock(s.model))).toBe(true);
			},
		});
		let changedOnce = false;
		await s.ready();
		expect(await s.answer({ kind: 'deny-with-feedback', feedback: 'no' })).toMatchObject({ kind: 'cancelled', reason });
		expect(s.sim.keys).not.toContain('enter');
	});
});

describe('receipts', () => {
	it('is the transcript’s result for the request', async () => {
		const s = setup(bashDialog('touch one.txt'));
		await s.ready();
		expect(await s.answer({ kind: 'allow' })).toMatchObject({ kind: 'answered', receipt: { kind: 'result' } });
		expect(s.request.found).not.toBeNull();
	});

	it('is the screen moving on for a choice, which no transcript answers', async () => {
		const s = setup(rendererChoice());
		await s.ready();
		const expectation = s.request.expectation;
		if (expectation?.kind !== 'choice') throw new Error('not a choice');
		const label = expectation.options[0] as string;
		expect(await s.answer({ kind: 'choose', number: 1, label })).toEqual({ kind: 'moved-on', final: true });
	});
});
