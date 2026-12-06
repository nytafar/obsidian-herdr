/**
 * What the agent list draws (plan-deepening step 6), without a DOM: the four
 * states, their exact wording, and that each fact is read only on the branch
 * that needs it — the row cache above all, whose read drops another
 * machine's rows.
 */

import { describe, expect, it } from 'vitest';
import { agentListState, rowKey, type AgentListFacts, type ListSession } from '../src/views/agentListState';
import type { GetStartedModel } from '../src/getStarted/flow';
import type { PaneState } from '../src/herdr/scope';
import { pane } from './fixtures/agentListHost';

const MODEL = { marker: 'model' } as unknown as GetStartedModel;

function session(panes: PaneState[], workspaceId: string | null = 'space-1', labels = new Map<string, string>()): ListSession {
	return { scope: { workspaceId, list: () => panes }, tabLabels: { labels: () => labels } };
}

/** Facts that record which of them were read. */
function facts(over: Partial<{ [K in keyof AgentListFacts]: ReturnType<AgentListFacts[K]> }> = {}) {
	const read: string[] = [];
	const value = <K extends keyof AgentListFacts>(key: K, fallback: ReturnType<AgentListFacts[K]>) => () => {
		read.push(key);
		return (key in over ? over[key] : fallback) as ReturnType<AgentListFacts[K]>;
	};
	const all: AgentListFacts = {
		session: value('session', null),
		showGetStarted: value('showGetStarted', false),
		getStartedModel: value('getStartedModel', MODEL),
		getStartedReason: value('getStartedReason', 'Local herdr is not available: it is not connected'),
		unavailable: value('unavailable', null),
		connecting: value('connecting', false),
		endpointId: value('endpointId', 'local'),
		runtimeName: value('runtimeName', 'Local herdr'),
		cached: value('cached', null),
		resumable: value('resumable', false),
		rowFacts: value('rowFacts', { groupBy: 'none', sort: 'alphabetical', vaultPath: '/vault', homePath: '/home/me', pinnedPaneIds: [] }),
	};
	return { facts: all, read };
}

const names = (state: ReturnType<typeof agentListState>) =>
	'groups' in state ? state.groups.flatMap((group) => group.rows.map((row) => row.displayName)) : [];

describe('agentListState', () => {
	it('shows "Get started" when nothing is published and no runtime connects', () => {
		const { facts: all, read } = facts({ showGetStarted: true });
		expect(agentListState(all)).toEqual({
			kind: 'get-started',
			model: MODEL,
			reason: 'Local herdr is not available: it is not connected',
		});
		expect(read).toEqual(['session', 'showGetStarted', 'getStartedModel', 'getStartedReason']);
	});

	it('names the workspace the setting holds when the runtime has no such one (G1, G3)', () => {
		const missing: ListSession = {
			scope: { workspaceId: null, missingBinding: 'hvelv', list: () => [] },
			tabLabels: { labels: () => new Map() },
		};
		expect(agentListState(facts({ session: missing }).facts)).toEqual({
			kind: 'empty',
			text: 'The workspace "hvelv" set for this runtime is not there. Open it, or pick another in the settings.',
		});
	});

	it('never shows "Get started" over a published scope, resolved or not', () => {
		const { facts: all, read } = facts({ showGetStarted: true, session: session([], null) });
		expect(agentListState(all)).toEqual({ kind: 'empty', text: 'No herdr workspace matches this vault yet.' });
		expect(read).not.toContain('showGetStarted');
	});

	it('says "Not connected to herdr." once the attempt failed, and reads no cache', () => {
		const { facts: all, read } = facts();
		expect(agentListState(all)).toEqual({ kind: 'empty', text: 'Not connected to herdr.' });
		expect(read).not.toContain('cached');
	});

	it('names why a kind this build cannot run is unavailable, even while connecting', () => {
		const { facts: all, read } = facts({ unavailable: 'needs a newer build', connecting: true });
		expect(agentListState(all)).toEqual({ kind: 'empty', text: 'Needs a newer build.' });
		expect(read).not.toContain('connecting');
	});

	it('says it is connecting, with no rows, when nothing is cached', () => {
		const { facts: all, read } = facts({ connecting: true });
		expect(agentListState(all)).toEqual({
			kind: 'connecting',
			endpointId: 'local',
			text: 'Connecting to Local herdr…',
			groups: [],
		});
		expect(read).toContain('cached');
		expect(read).not.toContain('rowFacts');
	});

	it('paints last time’s rows while connecting, with their own pins and labels', () => {
		const { facts: all } = facts({
			connecting: true,
			cached: { rows: [pane('b'), pane('a', { pinned: true })], tabLabels: { 'tab-1': 'Main' } },
		});
		const state = agentListState(all);
		expect(state.kind).toBe('connecting');
		if (state.kind !== 'connecting') return;
		expect(state.text).toBe('Connecting to Local herdr. These agents are from last time.');
		expect(names(state)).toEqual(['agent-a', 'agent-b']);
		expect(state.groups[0]?.rows[0]?.pinned).toBe(true);
	});

	it('draws a live scope’s rows and never the cache', () => {
		const { facts: all, read } = facts({ session: session([pane('t2'), pane('t1')]) });
		const state = agentListState(all);
		expect(state).toMatchObject({ kind: 'rows', endpointId: 'local' });
		expect(names(state)).toEqual(['agent-t1', 'agent-t2']);
		expect(read).not.toContain('cached');
		expect(read).not.toContain('connecting');
	});

	it('leaves out the rows hidden on this endpoint only', () => {
		const live = session([pane('t1'), pane('t2')]);
		const hidden = new Set([rowKey('local', 't1'), rowKey('other', 't2')]);
		expect(names(agentListState(facts({ session: live }).facts, hidden))).toEqual(['agent-t2']);
	});

	it('is empty, in the kind’s words, once every row is hidden or none is there', () => {
		const live = session([pane('t1')]);
		const hidden = new Set([rowKey('local', 't1')]);
		expect(agentListState(facts({ session: live }).facts, hidden)).toEqual({
			kind: 'empty',
			text: 'No agents in this workspace.',
		});
		expect(agentListState(facts({ session: session([]), resumable: true }).facts)).toEqual({
			kind: 'empty',
			text: 'No agents yet. Start one with the plus button below or from a folder menu.',
		});
	});

	it('pins by the endpoint’s live pins', () => {
		const { facts: all } = facts({
			session: session([pane('a'), pane('b')]),
			rowFacts: { groupBy: 'none', sort: 'alphabetical', vaultPath: '/vault', homePath: '', pinnedPaneIds: ['b'] },
		});
		expect(names(agentListState(all))).toEqual(['agent-b', 'agent-a']);
	});
});
