import { HERDR_CAPABILITIES, HERDR_CORE_CAPABILITIES } from '../src/runtime/kind';
import { describe, expect, it, vi } from 'vitest';
import {
	parseTerminalState,
	controlledAttachRefusal,
	CONTROLLED_SCREEN_STATUS,
	retargetPaneLeaves,
	terminalHeaderActions,
	terminalViewState,
	stateMatchesPane,
	terminalTabTitle,
	planViewEffect,
	PaneViewEvents,
	HIDE_GRACE_MS,
	hostKeyPolicyApplies,
	keymapReturn,
	VisibilityTracker,
	TERMINAL_VIEW_TYPE,
	lookingAt,
	NativeLook,
	openInTerminalSteps,
	terminalRefusedText,
	type TitleContext,
} from '../src/views/terminalView';
import type { SessionWatcher } from '../src/native/sessionWatcher';
import { withPaneReason } from '../src/views/paneContext';
import { NATIVE_NO_LABEL_REASON } from '../src/hc/sessionWatcher';
import { effectivePaneView } from '../src/native/paneSurface';
// The session-and-renderer half of the view moved to the lifecycle module (#83);
// its pure decisions moved with it.
import {
	attachFor,
	debounce,
	FrameBuffer,
	PerfCounter,
	isRecoverable,
	planThemeUpdate,
	statusLine,
	summariseStderr,
	type DebounceTimers,
} from '../src/views/paneTerminal';
import { buildArgv } from '../src/bridge/terminalSession';
import type { PaneState } from '../src/herdr/scope';
import type { WorkspaceLeaf } from 'obsidian';
import { NATIVE_REMOTE_REASON } from '../src/native/paneSurface';

// Only the DOM-free decisions are unit tested: the view itself needs a canvas,
// the ghostty WASM and a live herdr. See tests/README.md for the smoke recipe.

describe('parseTerminalState', () => {
	it('reads a well-formed state', () => {
		expect(
			parseTerminalState({ paneId: 'w4:p1', mode: 'observe', endpointId: 'ssh:xl:/s.sock' }),
		).toEqual({
			paneId: 'w4:p1',
			mode: 'observe',
			endpointId: 'ssh:xl:/s.sock',
		});
	});

	it('treats a state saved before endpoints existed as local (issue #54)', () => {
		expect(parseTerminalState({ paneId: 'w4:p1', mode: 'control' })?.endpointId).toBe('local');
		expect(parseTerminalState({ paneId: 'w4:p1', endpointId: '  ' })?.endpointId).toBe('local');
		expect(parseTerminalState({ paneId: 'w4:p1', endpointId: 7 })?.endpointId).toBe('local');
	});

	it('defaults an unknown or missing mode to control', () => {
		expect(parseTerminalState({ paneId: 'w4:p1' })?.mode).toBe('control');
		expect(parseTerminalState({ paneId: 'w4:p1', mode: 'wat' })?.mode).toBe('control');
		expect(parseTerminalState({ paneId: 'w4:p1', mode: 7 })?.mode).toBe('control');
	});

	it('rejects anything without a usable pane id', () => {
		expect(parseTerminalState(null)).toBeNull();
		expect(parseTerminalState(undefined)).toBeNull();
		expect(parseTerminalState('w4:p1')).toBeNull();
		expect(parseTerminalState({})).toBeNull();
		expect(parseTerminalState({ paneId: '   ' })).toBeNull();
		expect(parseTerminalState({ paneId: 42 })).toBeNull();
	});

	it('trims the pane id so a stray space still matches a leaf', () => {
		expect(parseTerminalState({ paneId: ' w4:p1 ' })?.paneId).toBe('w4:p1');
	});

	it('reads the tab’s view and engine (#104)', () => {
		expect(parseTerminalState({ paneId: 'w4:p1', view: 'native' })?.view).toBe('native');
		expect(parseTerminalState({ paneId: 'w4:p1', view: 'terminal', engine: 'xterm.js' })).toEqual({
			paneId: 'w4:p1',
			mode: 'control',
			endpointId: 'local',
			view: 'terminal',
			engine: 'xterm.js',
		});
	});

	it('leaves each of the two unset when the tab never chose it (#92, #104)', () => {
		// Undefined, not the default: the global settings are read at mount, so a
		// tab that never chose follows a change to either of them, separately.
		const none = parseTerminalState({ paneId: 'w4:p1' });
		expect(none?.view).toBeUndefined();
		expect(none?.engine).toBeUndefined();
		const junk = parseTerminalState({ paneId: 'w4:p1', view: 'wat', engine: 7 });
		expect(junk?.view).toBeUndefined();
		expect(junk?.engine).toBeUndefined();
		// A tab may have chosen one half and not the other.
		expect(parseTerminalState({ paneId: 'w4:p1', engine: 'xterm.js' })?.view).toBeUndefined();
	});

	it('splits a render mode saved before #104, losing nothing', () => {
		// The migration table from the ticket, read out of a stored layout.
		expect(parseTerminalState({ paneId: 'w4:p1', renderMode: 'native' })).toEqual({
			paneId: 'w4:p1',
			mode: 'control',
			endpointId: 'local',
			// Native chose no engine, so the tab comes back to the default one.
			view: 'native',
		});
		expect(parseTerminalState({ paneId: 'w4:p1', renderMode: 'xterm.js' })).toEqual({
			paneId: 'w4:p1',
			mode: 'control',
			endpointId: 'local',
			view: 'terminal',
			engine: 'xterm.js',
		});
		expect(parseTerminalState({ paneId: 'w4:p1', renderMode: 'ghostty-web' })).toEqual({
			paneId: 'w4:p1',
			mode: 'control',
			endpointId: 'local',
			view: 'terminal',
			engine: 'ghostty-web',
		});
	});

	it('leaves a tab that stored an unreadable render mode following the defaults', () => {
		for (const renderMode of ['wat', 7, null]) {
			const state = parseTerminalState({ paneId: 'w4:p1', renderMode });
			expect(state?.view).toBeUndefined();
			expect(state?.engine).toBeUndefined();
		}
	});
});

describe('terminalHeaderActions (issue #105)', () => {
	it('says what a click switches to while the tab shows a terminal', () => {
		const header = terminalHeaderActions({ view: 'terminal', remote: false });
		expect(header.viewToggle).toEqual({
			icon: 'book-open',
			label: 'Switch to native view',
			disabled: false,
		});
	});

	it('says what a click switches to while the tab shows the native view', () => {
		const header = terminalHeaderActions({ view: 'native', remote: false });
		expect(header.viewToggle).toEqual({
			icon: 'terminal',
			label: 'Switch to terminal',
			disabled: false,
		});
	});

	it('keeps the observe/control eye for a terminal only (#105)', () => {
		// The eye swaps the attach mode of a session a terminal is attached to;
		// the native view reads a transcript and has no mode to swap.
		expect(terminalHeaderActions({ view: 'terminal', remote: false }).controlToggle).toBe(true);
		expect(terminalHeaderActions({ view: 'native', remote: false }).controlToggle).toBe(false);
	});

	it('leaves the eye and Reconnect out where the kind has no attach buttons (herdr-core)', () => {
		expect(HERDR_CORE_CAPABILITIES.attachButtons).toBe(false);
		expect(HERDR_CAPABILITIES.attachButtons).toBe(true);
		expect(terminalHeaderActions({ view: 'terminal', remote: false, attachButtons: false })).toMatchObject({
			controlToggle: false,
			reconnect: false,
		});
		expect(terminalHeaderActions({ view: 'terminal', remote: false })).toMatchObject({ controlToggle: true, reconnect: true });
	});

	it('disables the toggle on a remote endpoint, in the tab menu\u2019s words', () => {
		const header = terminalHeaderActions({ view: 'terminal', remote: true });
		expect(header.viewToggle).toEqual({
			icon: 'book-open',
			label: `Switch to native view (${NATIVE_REMOTE_REASON})`,
			disabled: true,
		});
		// ADR-0002, and the same reason the tab menu shows beside native.
		expect(header.viewToggle.label).toBe('Switch to native view (local panes only)');
		// A remote terminal is still a terminal: the eye stays.
		expect(header.controlToggle).toBe(true);
	});
});

describe('withPaneReason: an hc terminal without a session label (ADR-0006)', () => {
	it('keeps the tab a terminal and names the install command', () => {
		const where = withPaneReason({ remote: false, kindReason: null }, NATIVE_NO_LABEL_REASON);
		expect(effectivePaneView({ stored: 'native', fallback: 'native', ...where })).toBe('terminal');
		const header = terminalHeaderActions({ view: 'terminal', ...where });
		expect(header.viewToggle.disabled).toBe(true);
		expect(header.viewToggle.label).toBe(
			'Switch to native view (no Claude session label; run "Install or remove the Claude session hook")',
		);
	});

	it('offers native once the label is there, and never outranks the runtime’s reason', () => {
		const open = withPaneReason({ remote: false, kindReason: null }, null);
		expect(effectivePaneView({ stored: null, fallback: 'native', ...open })).toBe('native');
		expect(withPaneReason({ remote: true, kindReason: null }, NATIVE_NO_LABEL_REASON)).toEqual({
			remote: true,
			kindReason: null,
		});
		expect(withPaneReason({ remote: false, kindReason: 'kind says no' }, NATIVE_NO_LABEL_REASON).kindReason).toBe(
			'kind says no',
		);
	});
});

describe('lookingAt: herdr-app’s "looking" for either surface', () => {
	const front = { hostVisible: true, documentVisible: true, focused: true } as const;

	it('counts a visible native view in a focused window as looking', () => {
		expect(lookingAt({ ...front, surface: 'native' })).toEqual({ terminal: false, native: true });
		expect(lookingAt({ ...front, surface: 'terminal' })).toEqual({ terminal: true, native: false });
		expect(lookingAt({ ...front, surface: null })).toEqual({ terminal: false, native: false });
	});

	it('counts neither while the window is behind, hidden or the host has no box', () => {
		for (const away of [
			{ ...front, focused: false },
			{ ...front, documentVisible: false },
			{ ...front, hostVisible: false },
			{ ...front, hostVisible: null },
		]) {
			expect(lookingAt({ ...away, surface: 'native' })).toEqual({ terminal: false, native: false });
			expect(lookingAt({ ...away, surface: 'terminal' })).toEqual({ terminal: false, native: false });
		}
	});
});

describe('NativeLook: one tab’s look, told to the watcher of its runtime', () => {
	function watcher(log: string[], name: string): SessionWatcher {
		return {
			snapshot: () => null,
			onSession: () => () => undefined,
			onStatus: () => () => undefined,
			onMembership: () => () => undefined,
			looking: (paneId, _viewer, looking) => log.push(`${name} ${paneId} ${String(looking)}`),
		};
	}

	it('ends the look on the old watcher or pane before starting another', () => {
		const log: string[] = [];
		const viewer = {};
		const look = new NativeLook(viewer);
		const first = watcher(log, 'a');
		look.set(first, 't1');
		look.set(first, 't1');
		expect(log).toEqual(['a t1 true', 'a t1 true']);
		// A reconnect replaces the watcher.
		const second = watcher(log, 'b');
		look.set(second, 't1');
		expect(log.slice(2)).toEqual(['a t1 false', 'b t1 true']);
		// Pointed at another pane.
		look.set(second, 't2');
		expect(log.slice(4)).toEqual(['b t1 false', 'b t2 true']);
		// Looking away, or closing.
		look.set(null, 't2');
		look.set(null, '');
		expect(log.slice(6)).toEqual(['b t2 false']);
	});

	it('tells nothing to a runtime that shares no seen (herdr)', () => {
		const look = new NativeLook({});
		const herdr: SessionWatcher = { ...watcher([], 'h'), looking: undefined };
		expect(() => look.set(herdr, 't1')).not.toThrow();
		expect(() => look.set(null, '')).not.toThrow();
	});
});

describe('PaneViewEvents (#100, #105)', () => {
	it('tells every subscriber which leaf swapped, and stops when one unsubscribes', () => {
		const events = new PaneViewEvents();
		const first: unknown[] = [];
		const second: unknown[] = [];
		const leaf = { id: 'leaf-1' } as unknown as WorkspaceLeaf;
		const off = events.on((changed) => first.push(changed));
		events.on((changed) => second.push(changed));

		events.changed(leaf);
		off();
		events.changed(leaf);

		expect(first).toEqual([leaf]);
		expect(second).toEqual([leaf, leaf]);
	});
});

describe('planViewEffect: what the default view does to an open tab (#104)', () => {
	it('does nothing to a tab that pinned its own view', () => {
		// The bug this replaced: `defaultView` carried the `engine` effect, so a
		// tab pinned to the terminal rebuilt its renderer and restarted its
		// bridge with `--takeover` when the vault default moved — reclaiming a
		// pane the user had not touched. `docs/architecture.md`: only an engine
		// change restarts the bridge.
		expect(
			planViewEffect({ stored: 'terminal', view: 'terminal', mounted: 'terminal' }),
		).toBe('ignore');
		expect(planViewEffect({ stored: 'native', view: 'native', mounted: 'native' })).toBe(
			'ignore',
		);
	});

	it('swaps the surface of a tab that follows the default, both ways', () => {
		expect(planViewEffect({ stored: null, view: 'native', mounted: 'terminal' })).toBe('show');
		expect(planViewEffect({ stored: null, view: 'terminal', mounted: 'native' })).toBe('show');
	});

	it('does nothing when the tab follows the default and shows it already', () => {
		// A remote tab, where native is unavailable and the resolved view stays a
		// terminal whatever the default says (ADR-0002).
		expect(planViewEffect({ stored: null, view: 'terminal', mounted: 'terminal' })).toBe(
			'ignore',
		);
	});

	it('mounts when nothing is mounted yet', () => {
		expect(planViewEffect({ stored: null, view: 'native', mounted: null })).toBe('show');
	});
});

describe('terminalViewState (issue #104)', () => {
	const identity = { paneId: 'w4:p1', mode: 'control', endpointId: 'local' } as const;

	it('writes only the halves the tab chose for itself', () => {
		expect(terminalViewState(identity, { view: null, engine: null })).toEqual({
			paneId: 'w4:p1',
			mode: 'control',
			endpointId: 'local',
		});
		expect(terminalViewState(identity, { view: 'native', engine: 'xterm.js' })).toEqual({
			paneId: 'w4:p1',
			mode: 'control',
			endpointId: 'local',
			view: 'native',
			engine: 'xterm.js',
		});
	});

	it('writes a migrated tab back in the new shape, with no render mode left', () => {
		const parsed = parseTerminalState({ paneId: 'w4:p1', renderMode: 'xterm.js' });
		const written = terminalViewState(identity, {
			view: parsed?.view ?? null,
			engine: parsed?.engine ?? null,
		});
		expect(written).toEqual({
			paneId: 'w4:p1',
			mode: 'control',
			endpointId: 'local',
			view: 'terminal',
			engine: 'xterm.js',
		});
		expect('renderMode' in written).toBe(false);
	});
});

/** A pane as the scope holds it; only the name fields matter here. */
function pane(overrides: Partial<PaneState> = {}): PaneState {
	return {
		paneId: 'w4:p1G',
		workspaceId: 'w4',
		tabId: 't1',
		agent: 'claude',
		name: '',
		agentStatus: 'idle',
		title: '',
		label: '',
		cwd: '/Users/lasse/Vaults/hvelv',
		focused: false,
		tokens: {},
		statusChangedSeq: 0,
		...overrides,
	};
}

describe('terminalTabTitle (issue #36)', () => {
	it('prefers the agent name over anything herdr labels the pane', () => {
		const state = pane({
			name: 'vault-maintenance',
			title: 'claude — hvelv',
			label: '● claude',
		});
		expect(terminalTabTitle(state, state.paneId)).toBe('vault-maintenance');
	});

	it('falls back to the stripped title, never to the kind', () => {
		const state = pane({ title: 'npm run dev', label: '● claude' });
		expect(terminalTabTitle(state, state.paneId)).toBe('npm run dev');
	});

	it('falls back to the pane id when the pane has neither', () => {
		const state = pane();
		expect(terminalTabTitle(state, state.paneId)).toBe('w4:p1G');
	});

	it('shows the pane id while the scope does not know the pane yet', () => {
		// The case from the report: a pane started from the file pane is opened
		// before `agent.list` has answered for it.
		expect(terminalTabTitle(undefined, 'w4:p1G')).toBe('w4:p1G');
	});

	it('says nothing at all when there is no pane either (issue #37)', () => {
		// No fixed "Herdr terminal": the tab and the view header read the same
		// string, and a constant there disagreed with an empty tab title.
		expect(terminalTabTitle(undefined, '')).toBe('');
	});
});

describe('terminalTabTitle with the herdr tab label source (issue #43)', () => {
	const named = pane({ name: 'vault-maintenance', title: 'claude — hvelv' });
	const context = (overrides: Partial<TitleContext> = {}): TitleContext => ({
		source: 'tab',
		tabLabel: 'hvelv',
		sharing: false,
		agentsInTab: 1,
		...overrides,
	});

	it('titles the tab with the herdr tab label alone when a tab is one agent', () => {
		expect(terminalTabTitle(named, named.paneId, context())).toBe('hvelv');
	});

	it('appends the agent name while sharing is on and the tab holds two agent panes', () => {
		expect(terminalTabTitle(named, named.paneId, context({ sharing: true, agentsInTab: 2 }))).toBe(
			'hvelv — vault-maintenance',
		);
	});

	it('keeps the label plain with sharing on but a single pane in the tab', () => {
		expect(terminalTabTitle(named, named.paneId, context({ sharing: true, agentsInTab: 1 }))).toBe(
			'hvelv',
		);
	});

	it('keeps the label plain with sharing off even if herdr put two panes in the tab', () => {
		// Sharing off means the plugin never split this tab; whatever herdr did
		// by hand, the setting says a tab is one agent.
		expect(terminalTabTitle(named, named.paneId, context({ sharing: false, agentsInTab: 2 }))).toBe(
			'hvelv',
		);
	});

	it('falls back to the agent name while the label is unknown or blank', () => {
		expect(terminalTabTitle(named, named.paneId, context({ tabLabel: undefined }))).toBe(
			'vault-maintenance',
		);
		expect(terminalTabTitle(named, named.paneId, context({ tabLabel: '  ' }))).toBe(
			'vault-maintenance',
		);
	});

	it('ignores the label entirely under the agent name source', () => {
		expect(terminalTabTitle(named, named.paneId, context({ source: 'agent' }))).toBe(
			'vault-maintenance',
		);
	});

	it('still shows the pane id while the scope does not know the pane', () => {
		expect(terminalTabTitle(undefined, 'w4:p1G', context())).toBe('w4:p1G');
	});
});

describe('stateMatchesPane', () => {
	it('is the lookup main.ts uses for reuse and for muting notifications', () => {
		expect(stateMatchesPane({ paneId: 'w4:p1', mode: 'control' }, 'w4:p1', 'local')).toBe(true);
		expect(stateMatchesPane({ paneId: 'w4:p2' }, 'w4:p1', 'local')).toBe(false);
		expect(stateMatchesPane(undefined, 'w4:p1', 'local')).toBe(false);
	});

	it('never aliases the same pane id across endpoints (issue #54)', () => {
		const remote = { paneId: 'w4:p1', mode: 'control', endpointId: 'ssh:lasse@xl:/s.sock' };
		expect(stateMatchesPane(remote, 'w4:p1', 'ssh:lasse@xl:/s.sock')).toBe(true);
		expect(stateMatchesPane(remote, 'w4:p1', 'local')).toBe(false);
		// A pre-endpoint state is a local terminal, so a remote lookup misses it.
		expect(stateMatchesPane({ paneId: 'w4:p1' }, 'w4:p1', 'ssh:lasse@xl:/s.sock')).toBe(false);
	});

	it('keeps the view type stable — the layout file stores it', () => {
		expect(TERMINAL_VIEW_TYPE).toBe('herdr-terminal');
	});
});

describe('attachFor (PRD M15, S16)', () => {
	it('takes over in control mode and never in observe mode', () => {
		expect(attachFor('control')).toEqual({ mode: 'control', takeover: true });
		expect(attachFor('observe')).toEqual({ mode: 'observe', takeover: false });
	});

	it('produces the argv the bridge spawns', () => {
		const base = { command: ['/opt/homebrew/bin/herdr'], target: 'w4:p1', cols: 100, rows: 30 };
		expect(buildArgv({ ...base, ...attachFor('control') })).toEqual([
			'/opt/homebrew/bin/herdr',
			'terminal',
			'session',
			'control',
			'w4:p1',
			'--takeover',
			'--cols',
			'100',
			'--rows',
			'30',
		]);
		expect(buildArgv({ ...base, ...attachFor('observe') })).toEqual([
			'/opt/homebrew/bin/herdr',
			'terminal',
			'session',
			'observe',
			'w4:p1',
			'--cols',
			'100',
			'--rows',
			'30',
		]);
	});
});

describe('debounce', () => {
	const fakeTimers = (): DebounceTimers & { run: () => void; pending: () => number } => {
		let next = 1;
		const queue = new Map<number, () => void>();
		return {
			setTimeout: (callback) => {
				const handle = next++;
				queue.set(handle, callback);
				return handle;
			},
			clearTimeout: (handle) => {
				queue.delete(handle);
			},
			run: () => {
				for (const [handle, callback] of [...queue]) {
					queue.delete(handle);
					callback();
				}
			},
			pending: () => queue.size,
		};
	};

	it('collapses a burst into one trailing call', () => {
		const timers = fakeTimers();
		const fn = vi.fn();
		const debounced = debounce(fn, 100, timers);
		debounced();
		debounced();
		debounced();
		expect(fn).not.toHaveBeenCalled();
		expect(timers.pending()).toBe(1);
		timers.run();
		expect(fn).toHaveBeenCalledTimes(1);
	});

	it('runs again after the previous call fired', () => {
		const timers = fakeTimers();
		const fn = vi.fn();
		const debounced = debounce(fn, 100, timers);
		debounced();
		timers.run();
		debounced();
		timers.run();
		expect(fn).toHaveBeenCalledTimes(2);
	});

	it('cancel drops the pending call, and is idempotent', () => {
		const timers = fakeTimers();
		const fn = vi.fn();
		const debounced = debounce(fn, 100, timers);
		debounced();
		debounced.cancel();
		debounced.cancel();
		expect(timers.pending()).toBe(0);
		timers.run();
		expect(fn).not.toHaveBeenCalled();
	});
});

describe('isRecoverable (notes/herdr-terminal-bridge.md reasons)', () => {
	it('offers a reconnect after a takeover or a live update', () => {
		expect(isRecoverable('terminal attach taken over')).toBe(true);
		expect(isRecoverable('live update in progress; reconnect after handoff completes')).toBe(true);
		expect(
			isRecoverable('terminal attach failed: terminal w4:p1 has a read in progress; retry'),
		).toBe(true);
		expect(
			isRecoverable(
				'terminal attach failed: terminal w4:p1 already has an attached client; retry with --takeover',
			),
		).toBe(true);
	});

	it('does not, once the pane is gone', () => {
		expect(isRecoverable('terminal term_7 exited')).toBe(false);
		expect(isRecoverable('terminal session observe failed: terminal target w9:p9 not found')).toBe(
			false,
		);
	});

	it('treats a plain detach or an unknown reason as retryable', () => {
		expect(isRecoverable('detached')).toBe(true);
		expect(isRecoverable(null)).toBe(true);
	});
});

describe('summariseStderr', () => {
	it('is null while stderr stays quiet', () => {
		expect(summariseStderr([])).toBeNull();
	});

	it('shows the newest line and counts the rest', () => {
		expect(summariseStderr(['a'])).toBe('a');
		expect(summariseStderr(['a', 'b', 'c'])).toBe('c (+2 more)');
	});

	it('clips a very long line', () => {
		const summary = summariseStderr(['x'.repeat(500)]);
		expect(summary).toHaveLength(201);
		expect(summary?.endsWith('…')).toBe(true);
	});
});

describe('statusLine', () => {
	it('states the mode while the session is live', () => {
		const live = { closedReason: null, exited: false, stderr: [] };
		expect(statusLine({ mode: 'control', endpoint: 'local', ...live })).toEqual({
			text: 'Controlling this pane on local.',
			warning: false,
			detail: null,
			// The steady state: the strip hides.
			quiet: true,
		});
		expect(statusLine({ mode: 'control', endpoint: 'local', ...live, stderr: ['oops'] }).quiet).toBe(false);
		expect(statusLine({ mode: 'observe', endpoint: 'local', ...live }).quiet).toBeUndefined();
		// The endpoint is in the line (issue #54): a terminal pinned to the other
		// herdr keeps saying so after the list switches.
		expect(statusLine({ mode: 'observe', endpoint: 'ssh lasse@xl', ...live }).text).toBe(
			'Observing (read-only) on ssh lasse@xl.',
		);
	});

	it('says why a session waits, without a warning, until it closes (ADR-0007’s D2)', () => {
		const live = { closedReason: null, exited: false, stderr: [] };
		expect(
			statusLine({ mode: 'control', endpoint: 'local', ...live, waiting: 'waiting for the agent to finish its turn' }),
		).toEqual({ text: 'Waiting for the agent to finish its turn.', warning: false, detail: null });
		expect(
			statusLine({ mode: 'control', endpoint: 'local', ...live, closedReason: 'the agent stopped', waiting: 'x' }).text,
		).toBe('Session closed: the agent stopped. Reconnect to attach again.');
	});

	it('renders the close reason and suggests a reconnect when one can help', () => {
		const takenOver = statusLine({
			mode: 'control',
			endpoint: 'local',
			closedReason: 'terminal attach taken over',
			exited: true,
			stderr: [],
		});
		expect(takenOver.text).toBe(
			'Session closed: terminal attach taken over. Reconnect to attach again.',
		);
		expect(takenOver.warning).toBe(true);

		const gone = statusLine({
			mode: 'control',
			endpoint: 'local',
			closedReason: 'terminal term_7 exited',
			exited: true,
			stderr: [],
		});
		expect(gone.text).toBe('Session closed: terminal term_7 exited.');
	});

	it('names the way out of a state, and asks for nothing while the session tries by itself', () => {
		const live = { closedReason: null, exited: false, stderr: [] };
		const closed = (closedReason: string) => statusLine({ mode: 'control', endpoint: 'oma', ...live, closedReason });
		expect(closed('connection lost; trying again')).toMatchObject({
			text: 'Session closed: connection lost; trying again.',
			action: 'reconnect',
		});
		expect(closed('the program exited').action).toBeUndefined();
		expect(statusLine({ mode: 'observe', endpoint: 'oma', ...live }).action).toBe('control');
		expect(statusLine({ mode: 'control', endpoint: 'oma', ...live }).action).toBeUndefined();
	});

	it('reports a silent exit, and always carries the stderr summary', () => {
		const line = statusLine({
			mode: 'control',
			endpoint: 'local',
			closedReason: null,
			exited: true,
			stderr: ['herdr: connection failed'],
		});
		expect(line.text).toBe('Bridge process exited. Reconnect to attach again.');
		expect(line.warning).toBe(true);
		expect(line.detail).toBe('herdr: connection failed');
	});
});

describe('FrameBuffer (#24)', () => {
	const bytes = (...values: number[]): Uint8Array => new Uint8Array(values);

	it('concatenates in arrival order and empties itself', () => {
		const buffer = new FrameBuffer();
		buffer.push(bytes(1, 2));
		buffer.push(bytes(3));
		buffer.push(bytes(4, 5));
		expect(buffer.pending).toBe(5);
		expect(Array.from(buffer.take() ?? [])).toEqual([1, 2, 3, 4, 5]);
		expect(buffer.pending).toBe(0);
		expect(buffer.take()).toBeNull();
	});

	it('returns a single chunk untouched', () => {
		const buffer = new FrameBuffer();
		const only = bytes(7, 8);
		buffer.push(only);
		expect(buffer.take()).toBe(only);
	});

	it('drops everything buffered before a full frame, and keeps what follows', () => {
		const buffer = new FrameBuffer();
		buffer.push(bytes(1, 2));
		buffer.push(bytes(9, 9), true);
		buffer.push(bytes(3));
		expect(Array.from(buffer.take() ?? [])).toEqual([9, 9, 3]);
	});

	it('lets an empty full frame supersede the buffer', () => {
		const buffer = new FrameBuffer();
		buffer.push(bytes(1));
		buffer.push(bytes(), true);
		expect(buffer.take()).toBeNull();
	});

	it('ignores empty non-full frames', () => {
		const buffer = new FrameBuffer();
		buffer.push(bytes(1));
		buffer.push(bytes());
		expect(Array.from(buffer.take() ?? [])).toEqual([1]);
	});
});

describe('PerfCounter (#24)', () => {
	it('reports rates once a second and then resets', () => {
		const lines: string[] = [];
		let now = 0;
		const counter = new PerfCounter('w1:p1 observe', (line) => lines.push(line), () => now);
		counter.frame(100);
		counter.frame(100);
		counter.repaint();
		expect(lines).toEqual([]);
		now = 2000;
		counter.repaint();
		expect(lines).toEqual([
			'herdr perf w1:p1 observe: 1.0 frames/s, 100.0 bytes/s, 1.0 repaints/s',
		]);
		now = 3000;
		counter.frame(10);
		expect(lines).toHaveLength(2);
		expect(lines[1]).toBe('herdr perf w1:p1 observe: 1.0 frames/s, 10.0 bytes/s, 0.0 repaints/s');
	});
});

describe('VisibilityTracker (#15 item 1)', () => {
	/** A fake timer table: `run()` fires whatever is still scheduled. */
	function timers(): DebounceTimers & { run(): void; scheduled(): number } {
		const pending = new Map<number, () => void>();
		let next = 1;
		return {
			setTimeout: (cb) => {
				const handle = next++;
				pending.set(handle, cb);
				return handle;
			},
			clearTimeout: (handle) => {
				pending.delete(handle);
			},
			run: () => {
				for (const [handle, cb] of [...pending]) {
					pending.delete(handle);
					cb();
				}
			},
			scheduled: () => pending.size,
		};
	}

	function tracker(): {
		t: VisibilityTracker;
		clock: ReturnType<typeof timers>;
		expiries: number;
	} {
		const clock = timers();
		const state = { expiries: 0 };
		const t = new VisibilityTracker(HIDE_GRACE_MS, () => state.expiries++, clock);
		return {
			t,
			clock,
			get expiries() {
				return state.expiries;
			},
		};
	}

	it('starts shown and arms the grace period on the first hidden measurement', () => {
		const h = tracker();
		expect(h.t.hidden).toBe(false);
		expect(h.t.update(true)).toBeNull();
		expect(h.clock.scheduled()).toBe(0);

		expect(h.t.update(false)).toBe('hidden');
		expect(h.t.hidden).toBe(true);
		expect(h.t.pending).toBe(true);
	});

	it('disposes only after the grace period, and only once', () => {
		const h = tracker();
		h.t.update(false);
		expect(h.expiries).toBe(0);
		h.clock.run();
		expect(h.expiries).toBe(1);
		expect(h.t.pending).toBe(false);
		h.clock.run();
		expect(h.expiries).toBe(1);
	});

	it('does not push the deadline out while it stays hidden', () => {
		const h = tracker();
		h.t.update(false);
		expect(h.t.update(false)).toBeNull();
		expect(h.t.update(false)).toBeNull();
		expect(h.clock.scheduled()).toBe(1);
		h.clock.run();
		expect(h.expiries).toBe(1);
	});

	it('a reveal inside the grace period cancels it and reports the transition once', () => {
		const h = tracker();
		h.t.update(false);
		expect(h.t.update(true)).toBe('revealed');
		expect(h.t.hidden).toBe(false);
		expect(h.clock.scheduled()).toBe(0);
		// A second shown measurement is not a transition: no remount.
		expect(h.t.update(true)).toBeNull();
		h.clock.run();
		expect(h.expiries).toBe(0);
	});

	it('re-arms after a reconnect that happens while still hidden', () => {
		const h = tracker();
		h.t.update(false);
		h.clock.run();
		expect(h.expiries).toBe(1);
		// What the view does at the end of `start()`.
		h.t.arm();
		expect(h.t.pending).toBe(true);
		h.clock.run();
		expect(h.expiries).toBe(2);
	});

	it('never arms while the host is shown, however often arm() is called', () => {
		const h = tracker();
		h.t.arm();
		h.t.arm();
		expect(h.clock.scheduled()).toBe(0);
		h.t.update(false);
		h.t.arm();
		h.t.arm();
		expect(h.clock.scheduled()).toBe(1);
	});

	it('cancel is idempotent and stops a pending disposal (onClose)', () => {
		const h = tracker();
		h.t.update(false);
		h.t.cancel();
		h.t.cancel();
		expect(h.t.pending).toBe(false);
		h.clock.run();
		expect(h.expiries).toBe(0);
	});

	it('grace period is long enough to survive tab flipping', () => {
		expect(HIDE_GRACE_MS).toBeGreaterThanOrEqual(10_000);
	});
});

describe('planThemeUpdate (issue #53)', () => {
	const live = { opened: true, suspended: false, hasRenderer: true, inPlace: true };

	it('lets xterm.js repaint in place', () => {
		expect(planThemeUpdate(live)).toBe('in-place');
	});

	it('rebuilds the renderer for an engine whose theme option is inert', () => {
		expect(planThemeUpdate({ ...live, inPlace: false })).toBe('rebuild-renderer');
	});

	it('defers for a suspended view, which reads the setting when it mounts', () => {
		expect(planThemeUpdate({ ...live, suspended: true })).toBe('defer');
		expect(planThemeUpdate({ ...live, suspended: true, inPlace: false })).toBe('defer');
	});

	it('defers for a closed view and for one with no renderer mounted', () => {
		expect(planThemeUpdate({ ...live, opened: false })).toBe('defer');
		expect(planThemeUpdate({ ...live, hasRenderer: false })).toBe('defer');
	});

	it('is decided by the renderer, not by the session: a closed tab still repaints', () => {
		// Nothing in the input names the session, which is the point: a palette
		// change must never reattach or take a pane over.
		expect(planThemeUpdate({ ...live, inPlace: false })).toBe('rebuild-renderer');
		expect(Object.keys(live).sort()).toEqual([
			'hasRenderer',
			'inPlace',
			'opened',
			'suspended',
		]);
	});
});

describe('keymapReturn (#47)', () => {
	it('maps the three decisions onto the Scope handler protocol', () => {
		// undefined: fall through to the app scope, so the hotkey fires.
		expect(keymapReturn('host')).toBeUndefined();
		// true: stop looking, touch nothing, the event still reaches the terminal.
		expect(keymapReturn('terminal')).toBe(true);
		// false: Obsidian prevents and stops it at the window.
		expect(keymapReturn('drop')).toBe(false);
	});
});

describe('hostKeyPolicyApplies (#47)', () => {
	it('applies to a focused control-mode terminal only', () => {
		expect(hostKeyPolicyApplies({ mode: 'control', focusInside: true })).toBe(true);
	});

	it('leaves every key to Obsidian for an observer, whatever has focus', () => {
		expect(hostKeyPolicyApplies({ mode: 'observe', focusInside: true })).toBe(false);
	});

	it('leaves every key to Obsidian when the leaf is active but the terminal is not focused', () => {
		expect(hostKeyPolicyApplies({ mode: 'control', focusInside: false })).toBe(false);
	});

	it('does nothing without a session', () => {
		expect(hostKeyPolicyApplies({ mode: null, focusInside: true })).toBe(false);
	});
});

describe('controlled agents in a terminal tab (#216)', () => {
	it('attaches nothing to the stream face, offering the TUI instead', () => {
		expect(controlledAttachRefusal('stream')).toBe(CONTROLLED_SCREEN_STATUS);
		expect(CONTROLLED_SCREEN_STATUS.action).toBe('tui');
		expect(controlledAttachRefusal('tui')).toBeNull();
		expect(controlledAttachRefusal(null)).toBeNull();
	});

	it("reads the terminal's record before the row, and the row only while nothing is listed yet", () => {
		// A controlled terminal outside the scope's rows: its record says so.
		expect(controlledAttachRefusal('stream', null)).toBe(CONTROLLED_SCREEN_STATUS);
		// The record says it is the TUI now, whatever the row last said.
		expect(controlledAttachRefusal('tui', { sessionId: 's1', view: 'stream' })).toBeNull();
		// Not listed yet: the row, if any, else nothing until the tab asks again.
		expect(controlledAttachRefusal(undefined, { sessionId: 's1', view: 'stream' })).toBe(CONTROLLED_SCREEN_STATUS);
		expect(controlledAttachRefusal(undefined, null)).toBeNull();
	});

	it('points the tabs of the old address on that runtime at the new one, keeping the rest of their state', async () => {
		const leaf = (state: Record<string, unknown>) => {
			const set: unknown[] = [];
			return {
				set,
				getViewState: () => ({ type: TERMINAL_VIEW_TYPE, state }),
				setViewState: async (next: unknown) => {
					// The view takes its identity only after Obsidian's own setState.
					await Promise.resolve();
					await Promise.resolve();
					set.push(next);
				},
			};
		};
		const shown = leaf({ paneId: 't20', endpointId: 'hc', mode: 'control', engine: 'xterm.js' });
		const other = leaf({ paneId: 't20', endpointId: 'herdr', mode: 'control' });
		const workspace = { getLeavesOfType: () => [shown, other] } as unknown as Parameters<typeof retargetPaneLeaves>[0];
		// Settles only once every tab has its new state: the TUI's open after it must find the moved tab.
		await retargetPaneLeaves(workspace, 't20', 't21', 'hc', 'native');
		expect(shown.set).toEqual([
			{ type: TERMINAL_VIEW_TYPE, state: { paneId: 't21', endpointId: 'hc', mode: 'control', engine: 'xterm.js', view: 'native' } },
		]);
		expect(other.set).toEqual([]);
	});
});

describe('"Open in terminal" (spec 0.12.0, §10.1)', () => {
	function steps(opened: { address: string } | { problem: string } | null, ready: Promise<string | null> = Promise.resolve(null)) {
		const calls: string[] = [];
		return {
			calls,
			steps: {
				open: () => Promise.resolve(opened),
				problem: (text: string) => void calls.push(`problem:${text}`),
				attach: (address: string) => (calls.push(`attach:${address}`), Promise.resolve()),
				show: (moveInput: boolean) => (calls.push(`show:${moveInput ? 'moves input' : 'view only'}`), Promise.resolve()),
				ready: () => (calls.push('ready?'), ready),
				back: () => (calls.push('back'), Promise.resolve()),
				focus: () => void calls.push('focus'),
			},
		};
	}

	it('moves the input once: the kind took it, so the switch to the terminal writes nothing again (E6)', async () => {
		const run = steps({ address: 't21' });
		await openInTerminalSteps(run.steps);
		expect(run.calls).toEqual(['attach:t21', 'show:view only', 'ready?', 'focus']);
	});

	it('takes the focus only once the control attach answered, and goes back to the card when it is refused', async () => {
		let answer!: (reason: string | null) => void;
		const slow = steps({ address: 't21' }, new Promise((resolve) => (answer = resolve)));
		const opening = openInTerminalSteps(slow.steps);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(slow.calls).toEqual(['attach:t21', 'show:view only', 'ready?']);
		answer(null);
		await opening;
		expect(slow.calls.at(-1)).toBe('focus');
		const refused = steps({ address: 't21' }, Promise.resolve('terminal t21 not found'));
		await openInTerminalSteps(refused.steps);
		expect(refused.calls).toEqual([
			'attach:t21',
			'show:view only',
			'ready?',
			`problem:${terminalRefusedText('terminal t21 not found')}`,
			'back',
		]);
	});

	it('a pane with no input owner is only switched, as the switch does; a problem switches nothing', async () => {
		const plain = steps(null);
		await openInTerminalSteps(plain.steps);
		expect(plain.calls).toEqual(['show:moves input']);
		const refused = steps({ problem: 'The terminal opens when the first message is sent' });
		await openInTerminalSteps(refused.steps);
		expect(refused.calls).toEqual(['problem:The terminal opens when the first message is sent']);
	});
});
