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
import { TerminalView } from '../src/views/terminalView';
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
