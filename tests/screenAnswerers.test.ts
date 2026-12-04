/**
 * One answer driver per runtime, kind and agent, and one trust claim per
 * pane, plugin-wide (ADR-0009 §5, #167): what `ScreenAnswerers.forPane`
 * hands every tab, the trust watch and the phone.
 */

import { describe, expect, it } from 'vitest';
import { ScreenAnswerers, type PaneScreen } from '../src/native/screenAnswerers';
import type { ScreenAccess } from '../src/native/screenAccess';
import type { PaneGlance } from '../src/native/sessionWatcher';

const screen = {} as ScreenAccess;

function pane(overrides: Partial<PaneScreen> = {}, glance: Partial<PaneGlance> | null = { agent: 'claude', cwd: '/vault' }): PaneScreen {
	return { endpointId: 'local', kind: 'herdr', paneId: 'w1:p1', screen, glance: () => glance as PaneGlance | null, ...overrides };
}

describe('ScreenAnswerers.forPane', () => {
	it('shares the driver across panes of one runtime, kind and agent', () => {
		const answerers = new ScreenAnswerers();
		const one = answerers.forPane(pane());
		const two = answerers.forPane(pane({ paneId: 'w1:p2' }));
		expect(one?.answerer).toBe(two?.answerer);
	});

	it('gives another runtime, kind or agent its own driver', () => {
		const answerers = new ScreenAnswerers();
		const base = answerers.forPane(pane())?.answerer;
		expect(answerers.forPane(pane({ endpointId: 'asher' }))?.answerer).not.toBe(base);
		expect(answerers.forPane(pane({ kind: 'herdr-core' }))?.answerer).not.toBe(base);
		expect(answerers.forPane(pane({ agent: 'codex' }))?.answerer).not.toBe(base);
	});

	it('is null for a kind with no screen', () => {
		expect(new ScreenAnswerers().forPane(pane({ screen: undefined }))).toBeNull();
	});

	it('reads the pane through the glance, per call', () => {
		let glance: Partial<PaneGlance> | null = { agent: 'claude', cwd: '/vault', blockMessage: 'Trust?' };
		const answering = new ScreenAnswerers().forPane(pane({ glance: () => glance as PaneGlance | null }));
		expect(answering?.cwd()).toBe('/vault');
		expect(answering?.statusMessage()).toBe('Trust?');
		glance = null;
		expect(answering?.cwd()).toBe('');
		expect(answering?.pane()).toBeNull();
	});

	it('claims the trust prompt once per pane, the same pane id on another runtime apart', () => {
		const answerers = new ScreenAnswerers();
		const here = answerers.forPane(pane());
		const there = answerers.forPane(pane({ endpointId: 'asher' }));
		expect(here?.claimTrust()).toBe(true);
		expect(answerers.forPane(pane())?.claimTrust()).toBe(false);
		expect(answerers.trustClaimed('local', 'w1:p1')).toBe(true);
		expect(there?.claimTrust()).toBe(true);
		here?.releaseTrust();
		expect(answerers.trustClaimed('local', 'w1:p1')).toBe(false);
	});
});
