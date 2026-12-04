/**
 * A terminal tab closing: once no other tab shows the pane
 * (`TerminalTabs.whenUnshown`), what its release ends ends
 * (`EndpointResolver.paneReleased`). The endpoint's kind is told while its
 * runtime is there; when no runtime names the pane any more (its runtime was
 * removed while the tab was open), every kind that keeps its own processes is
 * asked whether the pane is one of them (#185). That a `claude` shell ends
 * then is the claude kind's own test (`claudeTerminal.test.ts`).
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Workspace } from 'obsidian';
import { EndpointResolver } from '../src/runtime/endpoints';
import type { RuntimeKindAdapter } from '../src/runtime/kind';
import { TerminalTabs } from '../src/views/terminalTabs';
import { DEFAULT_SETTINGS } from '../src/settings';
import { newRuntime, type RuntimeKind } from '../src/runtimes';

afterEach(() => {
	vi.unstubAllGlobals();
});

const CLAUDE = { ...newRuntime('claude', 'local', [], () => 0.3), id: 'rt' };

function resolver(options: { runtime: boolean }) {
	const orphaned: string[] = [];
	const released: string[] = [];
	const kinds = {
		herdr: {},
		'herdr-core': {},
		claude: {
			terminalReleased: (_endpoint: unknown, paneId: string) => released.push(paneId),
			paneOrphaned: (paneId: string) => orphaned.push(paneId),
		},
	} as unknown as Record<RuntimeKind, RuntimeKindAdapter>;
	const endpoints = new EndpointResolver({
		kinds,
		current: () => null,
		settings: () => ({ ...DEFAULT_SETTINGS, runtimes: options.runtime ? [CLAUDE] : [], activeRuntime: 'rt' }),
		save: () => Promise.resolve(),
		listActions: () => ({ endpointId: 'rt', actions: {} as never }),
	});
	return { endpoints, orphaned, released };
}

function tabs(shown: boolean): TerminalTabs {
	// The check runs a moment later; here, at once.
	vi.stubGlobal('window', {
		setTimeout: (handler: () => void) => {
			handler();
			return 1;
		},
	});
	const workspace = {
		getLeavesOfType: () => (shown ? [{ getViewState: () => ({ state: { paneId: 'sh-0000abcd', endpointId: 'rt' } }) }] : []),
	} as unknown as Workspace;
	return new TerminalTabs({
		workspace: () => workspace,
		settings: () => DEFAULT_SETTINGS,
		listEndpointId: () => 'rt',
		paneCwd: () => '',
		runtimeVaultPath: () => '',
	});
}

describe('a terminal tab released', () => {
	it('tells the kind when its runtime is still there', () => {
		const { endpoints, orphaned, released } = resolver({ runtime: true });
		endpoints.paneReleased('rt', 'sh-0000abcd')?.();
		expect(released).toEqual(['sh-0000abcd']);
		expect(orphaned).toEqual([]);
	});

	it('asks the kinds about a pane whose runtime was removed', () => {
		const { endpoints, orphaned, released } = resolver({ runtime: false });
		endpoints.paneReleased('rt', 'sh-0000abcd')?.();
		expect(orphaned).toEqual(['sh-0000abcd']);
		expect(released).toEqual([]);
	});

	it('runs the release once its last tab is gone', () => {
		const ran: string[] = [];
		tabs(false).whenUnshown('sh-0000abcd', 'rt', () => ran.push('released'));
		expect(ran).toEqual(['released']);
	});

	it('keeps it while another tab still shows it', () => {
		const ran: string[] = [];
		tabs(true).whenUnshown('sh-0000abcd', 'rt', () => ran.push('released'));
		expect(ran).toEqual([]);
	});
});
