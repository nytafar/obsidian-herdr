/**
 * The views showing a pane natively (`TerminalTabs.showingNative`), which
 * the table of contents scrolls and asks about (#119): every loaded tab on
 * the pane and endpoint, none on another runtime's same pane id (#54), no
 * deferred leaf. Placement is `mainPlacement.test.ts`'s, release
 * `terminalRelease.test.ts`'s.
 */

import { describe, expect, it } from 'vitest';
import type { Workspace } from 'obsidian';
import { TerminalTabs } from '../src/views/terminalTabs';
import { TERMINAL_VIEW_TYPE, TerminalView } from '../src/views/terminalView';
import { DEFAULT_SETTINGS } from '../src/settings';

function view(endpointId: string, paneId: string): TerminalView {
	const made = Object.create(TerminalView.prototype) as TerminalView;
	Object.assign(made, { nativePaneId: () => paneId, nativeEndpointId: () => endpointId });
	return made;
}

function tabs(views: unknown[]): TerminalTabs {
	const workspace = { getLeavesOfType: () => views.map((each) => ({ view: each })) } as unknown as Workspace;
	return new TerminalTabs({
		workspace: () => workspace,
		settings: () => DEFAULT_SETTINGS,
		listEndpointId: () => 'local',
		paneCwd: () => '',
		runtimeVaultPath: () => '',
	});
}

describe('the views showing a pane natively', () => {
	it('are every loaded tab on that pane and endpoint', () => {
		const one = view('local', 'w1:p1');
		const two = view('local', 'w1:p1');
		const other = view('asher', 'w1:p1');
		const deferred = { nativePaneId: () => 'w1:p1', nativeEndpointId: () => 'local' };
		expect(tabs([one, other, deferred, two]).showingNative('local', 'w1:p1')).toEqual([one, two]);
		expect(tabs([one]).showingNative('local', 'w1:p2')).toEqual([]);
	});
});

describe('tabs following a pane that moves (spec 0.12.0, §7 rule 8)', () => {
	it('two quick moves end on the last address: the second waits for the tab the first one moved', async () => {
		// A leaf whose state, as Obsidian reports it, moves only once its view's setState has run.
		let state: Record<string, unknown> = { paneId: 't1', endpointId: 'hc', mode: 'control' };
		const leaf = {
			getViewState: () => ({ type: TERMINAL_VIEW_TYPE, state }),
			setViewState: async (next: { state: Record<string, unknown> }) => {
				await Promise.resolve();
				await Promise.resolve();
				state = next.state;
			},
		};
		const workspace = { getLeavesOfType: () => [leaf] } as unknown as Workspace;
		const terminals = new TerminalTabs({
			workspace: () => workspace,
			settings: () => DEFAULT_SETTINGS,
			listEndpointId: () => 'hc',
			paneCwd: () => '',
			runtimeVaultPath: () => '',
		});
		// The TUI goes (its row is the App Server's), and a new TUI comes, before the first move landed.
		const first = terminals.retarget('t1', 't2', 'hc');
		const second = terminals.retarget('t2', 't3', 'hc');
		await Promise.all([first, second]);
		expect(state.paneId).toBe('t3');
	});
});
