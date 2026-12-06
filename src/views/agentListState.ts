/**
 * What the agent list draws (plan-deepening step 6): one of four states,
 * decided here and drawn by `agentListView.ts`, which decides nothing.
 *
 * - `get-started`: no runtime connects, so a guided start instead of a dead
 *   end (ADR-0008).
 * - `connecting`: the connection is coming up; a line that says so and the
 *   rows this device last saw on the runtime, not yet live (0.11.0).
 * - `empty`: one line, no rows: not connected, a kind this build cannot run,
 *   no matching workspace, or a workspace with no agents.
 * - `rows`: the scoped panes, grouped and ordered by `rowModel.ts`.
 *
 * Pure and node-free. Every fact is a call, read only on the branch that
 * needs it, in the order the list has always read them: reading the row
 * cache drops rows kept for another machine, so a live list must not read it.
 * Nothing here starts a request, so a missing answer cannot become a repaint
 * loop.
 */

import type { GetStartedModel } from '../getStarted/flow';
import type { PaneState } from '../herdr/scope';
import { issueSentence } from '../runtimes';
import { buildRows, type RowGroup, type RowModelOptions } from './rowModel';

/** What the list draws now. */
export type AgentListState =
	| { kind: 'get-started'; model: GetStartedModel; reason: string }
	| {
			kind: 'connecting';
			/** The endpoint the cached rows are keyed by, for their waiting marks. */
			endpointId: string;
			text: string;
			/** Last time's rows, grouped; empty when nothing was cached. */
			groups: RowGroup[];
	  }
	| { kind: 'empty'; text: string }
	| { kind: 'rows'; endpointId: string; groups: RowGroup[] };

/** The last rows a runtime's list showed, as the row cache keeps them. */
export interface CachedRows {
	rows: PaneState[];
	tabLabels: Record<string, string>;
}

/** The published connection as the list reads it. */
export interface ListSession {
	scope: { readonly workspaceId: string | null; readonly missingBinding?: string | null; list(): PaneState[] };
	tabLabels: { labels(): ReadonlyMap<string, string> };
}

/** How rows are grouped and where they are: everything `buildRows` reads besides the panes. */
export interface RowFacts {
	groupBy: RowModelOptions['groupBy'];
	sort: RowModelOptions['sort'];
	vaultPath: string;
	homePath: string;
	/** The live pins of the endpoint the rows are on. */
	pinnedPaneIds: readonly string[];
}

/** Everything {@link agentListState} reads, each a call made only when needed. */
export interface AgentListFacts {
	/** The published connection, or null when nothing is connected. */
	session(): ListSession | null;
	/** Whether "Get started" replaces the "not connected" line (ADR-0008). */
	showGetStarted(): boolean;
	/** The card's model; pure, never scans. */
	getStartedModel(): GetStartedModel;
	/** Why the card shows, as a sentence. */
	getStartedReason(): string;
	/** Why the active runtime's kind cannot run in this build, or null. */
	unavailable(): string | null;
	/** Whether the first connection attempt is still under way. */
	connecting(): boolean;
	/** The endpoint the list shows. */
	endpointId(): string;
	/** The runtime's name as the connecting line says it. */
	runtimeName(): string;
	/** Last time's rows of this runtime on this machine, or null. */
	cached(): CachedRows | null;
	/** Whether the runtime's rows are sessions the plugin started (ADR-0007). */
	resumable(): boolean;
	rowFacts(): RowFacts;
}

/** One row's key across runtimes: pane ids are unique per runtime only (issue #54). */
export function rowKey(endpointId: string, paneId: string): string {
	return `${endpointId}\u0000${paneId}`;
}

/**
 * The list's state from `facts`, leaving out the rows in `hidden` (keys from
 * {@link rowKey}): rows taken out while a close is in flight.
 */
export function agentListState(facts: AgentListFacts, hidden: ReadonlySet<string> = new Set()): AgentListState {
	const session = facts.session();
	const scope = session?.scope;
	if (!scope && facts.showGetStarted()) {
		return { kind: 'get-started', model: facts.getStartedModel(), reason: facts.getStartedReason() };
	}
	if (!session || !scope?.workspaceId) {
		// A runtime whose kind this build cannot run says so, rather than
		// looking like a herdr that is down (ADR-0004).
		const unavailable = facts.unavailable();
		// Still coming up: last time's rows, not yet live, rather than a
		// list that says nothing is there (0.11.0).
		if (!unavailable && facts.connecting()) return connectingState(facts);
		const missing = scope?.missingBinding;
		return {
			kind: 'empty',
			text: missing
				? `The workspace "${missing}" set for this runtime is not there. Open it, or pick another in the settings.`
				: scope
				? 'No herdr workspace matches this vault yet.'
				: unavailable
					? issueSentence(unavailable)
					: 'Not connected to herdr.',
		};
	}
	const endpointId = facts.endpointId();
	const panes = scope.list().filter((pane) => !hidden.has(rowKey(endpointId, pane.paneId)));
	if (panes.length === 0) {
		// A kind with no workspace of its own lists what the plugin started.
		return {
			kind: 'empty',
			text: facts.resumable()
				? 'No agents yet. Start one with the plus button below or from a folder menu.'
				: 'No agents in this workspace.',
		};
	}
	// Labels are read, never fetched, from here (issue #43).
	return { kind: 'rows', endpointId, groups: groupRows(facts, panes, session.tabLabels.labels()) };
}

/**
 * While the connection comes up: a line that says so, and the rows this
 * device last saw on the runtime. The first resolved scope replaces them, so
 * a row that has gone since simply is not drawn again.
 */
function connectingState(facts: AgentListFacts): AgentListState {
	const endpointId = facts.endpointId();
	const name = facts.runtimeName();
	// Rows kept while the runtime connected elsewhere are another machine's.
	const cached = facts.cached();
	const rows = cached?.rows ?? [];
	const text = rows.length > 0 ? `Connecting to ${name}. These agents are from last time.` : `Connecting to ${name}…`;
	if (!cached || rows.length === 0) return { kind: 'connecting', endpointId, text, groups: [] };
	const pins = rows.filter((row) => row.pinned === true).map((row) => row.paneId);
	return {
		kind: 'connecting',
		endpointId,
		text,
		groups: groupRows(facts, rows, new Map(Object.entries(cached.tabLabels)), pins),
	};
}

/**
 * Groups `panes`. Settings are read once per state, so changing the sort or
 * the grouping reorders the list on the next render and never reconnects.
 */
function groupRows(
	facts: AgentListFacts,
	panes: PaneState[],
	tabLabels: ReadonlyMap<string, string>,
	cachedPins: readonly string[] = [],
): RowGroup[] {
	const row = facts.rowFacts();
	return buildRows(panes, tabLabels, row.vaultPath, {
		groupBy: row.groupBy,
		sort: row.sort,
		homePath: row.homePath,
		// Pins are per endpoint (issue #35): a local pane id says nothing about
		// a remote pane that happens to share it.
		pinnedPaneIds: [...row.pinnedPaneIds, ...cachedPins],
	});
}
