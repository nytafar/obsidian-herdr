/**
 * The status bar item (PRD S11): counts of blocked and done agents on the
 * list's runtime, and that runtime's name once there is more than one to tell
 * apart (ADR-0004). Drawn from facts, so what it shows is tested without the
 * plugin.
 */

import { setTooltip } from 'obsidian';
import type { PaneState } from '../herdr/scope';
import { countStatuses } from './rowModel';

export interface StatusBarFacts {
	/** The `statusBar` notification setting. */
	enabled: boolean;
	/** The list's runtime by its live name: a rename shows without a reconnect. */
	runtimeName: string;
	/** How many runtimes the registry holds. */
	runtimeCount: number;
	/** The panes in the list's scope. */
	panes: readonly PaneState[];
}

/** Redraws `el` from `facts`. */
export function renderStatusBar(el: HTMLElement, facts: StatusBarFacts): void {
	el.empty();
	if (!facts.enabled) return;
	// Which runtime the counts are for (issue #54), always in the tooltip.
	const where = `Gjetr agents on ${facts.runtimeName}`;
	setTooltip(el, where);
	el.setAttribute('aria-label', where);
	// With one runtime there is nothing to tell apart, and the bar stays
	// terse; with more, the name shows even before any agent does.
	const named = facts.runtimeCount > 1;
	if (named) el.createSpan({ cls: 'herdr-status-bar-runtime', text: facts.runtimeName });
	if (facts.panes.length === 0) return;
	if (named) el.createSpan({ text: ' · ' });
	const { blocked, done } = countStatuses(facts.panes);
	el.createSpan({ cls: 'herdr-status-bar-blocked', text: `${blocked} blocked` });
	el.createSpan({ text: ' · ' });
	el.createSpan({ cls: 'herdr-status-bar-done', text: `${done} done` });
}
