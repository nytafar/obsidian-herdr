/**
 * The status bar item (PRD S11, ADR-0004): counts on the list's runtime, its
 * name once there is more than one runtime. That the plugin passes the live
 * name after a rename is `runtimeKinds.test.ts`'s.
 */

import { describe, expect, it } from 'vitest';
import { renderStatusBar, type StatusBarFacts } from '../src/views/statusBar';
import type { PaneState } from '../src/herdr/scope';

function element() {
	const spans: string[] = [];
	const attributes = new Map<string, string>();
	const el = {
		empty: () => spans.splice(0),
		createSpan: (options: { text: string }) => spans.push(options.text),
		setAttribute: (name: string, value: string) => attributes.set(name, value),
	} as unknown as HTMLElement;
	return { el, spans, attributes };
}

const pane = (agentStatus: string) => ({ paneId: `p-${agentStatus}`, agentStatus }) as unknown as PaneState;

function draw(facts: Partial<StatusBarFacts>) {
	const out = element();
	renderStatusBar(out.el, { enabled: true, runtimeName: 'Local', runtimeCount: 1, panes: [], ...facts });
	return out;
}

describe('the status bar', () => {
	it('stays terse with one runtime: counts only, the name in the label', () => {
		const { spans, attributes } = draw({ panes: [pane('blocked'), pane('done'), pane('done')] });
		expect(spans).toEqual(['1 blocked', ' · ', '2 done']);
		expect(attributes.get('aria-label')).toBe('Gjetr agents on Local');
	});

	it('names the runtime with more than one, even before any agent', () => {
		expect(draw({ runtimeCount: 2 }).spans).toEqual(['Local']);
		expect(draw({ runtimeCount: 2, panes: [pane('blocked')] }).spans).toEqual(['Local', ' · ', '1 blocked', ' · ', '0 done']);
	});

	it('is empty while the setting is off', () => {
		expect(draw({ enabled: false, panes: [pane('blocked')] }).spans).toEqual([]);
	});
});
