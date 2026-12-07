/**
 * Terminal view (PRD M13, M15, S16, S18; T9).
 *
 * One main-area tab per herdr pane. The view is the Obsidian half of that tab
 * and nothing else: it opens and closes, takes state, measures its host element
 * and titles its header. The pane's terminal itself — the `TerminalSession`
 * bridge, the `TerminalRenderer`, and the plumbing between them — belongs to
 * `PaneTerminal` (`./paneTerminal.ts`, issue #83), which this drives through
 * `attach`, `detach`, `setVisible`, `setIdentity`, `reconnect`, `resize` and
 * `status`, and serves as its `PaneTerminalHost`: the settings, the endpoint
 * and Obsidian's `Notice` all reach it from here.
 *
 * Since issue #92 that lifecycle is one **pane surface** among two
 * (`../native/paneSurface.ts`, ADR-0002): the tab's **view** decides which one is
 * mounted, `PaneSurfaceHolder` performs the swap, and the native surface is
 * the other. Since #104 the tab's view state holds two independent fields, the
 * view and the terminal engine, each switched from the tab menu or the
 * `Switch render mode` command and each falling back to its own global setting
 * (`defaultView`, `terminalEngine`) while the tab has not chosen it. The view
 * also has a header button of its own (#105), beside the observe/control eye,
 * which is hidden while the native view is up because only a terminal has an
 * attach mode.
 *
 * What stays here, then:
 *
 * - **Hide and reveal.** Obsidian gives an inactive tab `display: none`, so a
 *   hidden leaf measures 0x0; `VisibilityTracker` turns a run of measurements
 *   into one `setVisible(false)` after `HIDE_GRACE_MS`, which is what hands the
 *   session back to herdr and disposes the renderer (#15, notes/memory.md).
 * - **The title.** `getDisplayText` asks the pinned endpoint's scope what the
 *   pane is called (#36, #43), and a burst of scope events is coalesced into
 *   one `updateHeader` per animation frame.
 * - **Settings effects.** `applySetting` is the only thing the plugin calls
 *   when a setting changes (#84). The matrix in `./paneTerminal.ts` names the
 *   effect; this decides where it runs — the title here, the rest on the
 *   lifecycle — and holds it back while the leaf is hidden.
 * - **Keys Obsidian would swallow.** Obsidian's keymap listens for `keydown` on
 *   `window` in the capture phase and ignores `defaultPrevented`, so no DOM
 *   listener of ours can run first; the workspace scope, however, defers to the
 *   active leaf's `view.scope`, and `onHostKey` answers from there (#47). It
 *   never sends bytes: a key it keeps for the terminal still reaches the
 *   renderer's input element and goes down the usual input path.
 *
 * Attach mode comes from `settings.defaultAttachMode`: control attaches with
 * `--takeover` (PRD M15, the herdr TUI pane then follows Obsidian's size),
 * observe is read-only (PRD S16) and never sends input or resizes. The header
 * actions toggle the mode — which restarts the bridge — and reconnect after a
 * close.
 *
 * Guidelines: no `innerHTML`, no inline styles (see `styles.css`), every
 * listener goes through `registerDomEvent` / `registerEvent` / `register`, and
 * `main.ts` finds this view with `getLeavesOfType` instead of holding a
 * reference.
 *
 * The DOM-free decisions live as exported pure functions at the top of this
 * file (state parsing, the tab title, the hide/reveal state machine, the keymap
 * protocol) and in `./paneTerminal.ts`; `tests/terminalView.test.ts` and
 * `tests/paneTerminal.test.ts` cover them. What is left needs a real workspace,
 * so it is smoke-tested by hand (recipe in `tests/README.md`).
 */

import { terminalDictation, type TerminalDictation } from '../voice/terminalDictation';
import {
	ItemView,
	Menu,
	Notice,
	Platform,
	Scope,
	setIcon,
	setTooltip,
	type App,
	type ViewStateResult,
	type Workspace,
	type WorkspaceLeaf,
} from 'obsidian';
import {
	cursorOptions,
	normalizeTerminalTitleSource,
	scrollbackBytes,
	type AttachMode,
	type TerminalTitleSource,
} from '../settings';
import {
	LOCAL_ENDPOINT_ID,
	type ConnectionClient,
	type ConnectionScope,
	type Endpoint,
	type EndpointSession,
} from '../connection';
import type { TerminalSessionMode, TerminalStartOptions } from '../bridge/terminalSession';
import type { EndpointResolver } from '../runtime/endpoints';
import { createRenderer } from './renderer/create';
import {
	isTerminalEngine,
	TERMINAL_ENGINES,
	type TerminalEngine,
} from './renderer/TerminalRenderer';
import { agentDisplayName } from './rowModel';
import { renamePrompt, type RenamePromptText, type RowMenuRow } from './rowMenu';
import type { RuntimeCapabilities } from '../runtime/kind';
import {
	PaneTerminal,
	SettingEffectQueue,
	type DebounceTimers,
	type PaneIdentity,
	type PaneSession,
	type PaneTerminalHost,
	type StatusLine,
	type TerminalEffect,
	type TerminalSetting,
} from './paneTerminal';
import type { ControlledSession, PaneState } from '../herdr/scope';
import type { SessionWatcher } from '../native/sessionWatcher';
import { PaneContext, type PaneContextHost } from './paneContext';

import type { TabLabels } from '../tabLabels';
import type { HostKeyDecision } from './input/inputRouter';
import {
	effectiveEngine,
	isPaneView,
	normalizePaneView,
	otherPaneView,
	PANE_VIEWS,
	PANE_VIEW_NAMES,
	splitRenderMode,
	TERMINAL_ENGINE_NAMES,
	type PaneView,
} from '../native/renderMode';
import {
	effectivePaneView,
	PaneSurfaceHolder,
	paneViewAvailability,
	surfaceKindFor,
	type PaneSurface,
	type PaneSurfaceKind,
	type PaneWhere,
} from '../native/paneSurface';
import { NativePaneSurface } from '../native/surface';
import { TerminalPlaceholder } from './terminalPlaceholder';
import { attachPromptSuggest } from '../native/promptSuggest';

/** How often a tab looks for its pane's trust prompt while the agent has no session (#167). */
const TRUST_WATCH_MS = 1000;

/**
 * What a terminal tab on a controlled agent's stream-json screen says in
 * place of a typing attach (ADR-0021): the screen is the protocol, so the
 * way into a terminal is the view switch.
 */
export const CONTROLLED_SCREEN_STATUS: StatusLine = {
	text: 'This agent runs controlled: its terminal carries the stream-json protocol, which is not typed into. Use the native view, or open it as a TUI.',
	warning: false,
	detail: null,
	action: 'tui',
};

/** What "Open in terminal" does, as steps the view supplies (spec 0.12.0, §10.1). */
export interface OpenInTerminalSteps {
	/** Asks the kind: the address to attach to, why there is none, or null for a pane that only switches. */
	open(): Promise<{ address: string } | { problem: string } | null>;
	problem(text: string): void;
	/** Attaches the tab to the address in control mode. */
	attach(address: string): Promise<void>;
	/** Shows the terminal. */
	show(): Promise<void>;
	/** Settles when a keystroke would reach the program: null, or why it would not. */
	ready(): Promise<string | null>;
	/** Shows again what the tab showed before. */
	back(): Promise<void>;
	focus(): void;
}

/** What "Open in terminal" says when the terminal cannot be typed in (spec 0.12.0, §10.1). */
export function terminalRefusedText(reason: string): string {
	return `The terminal cannot be typed in: ${reason}. The request stays here.`;
}

/**
 * "Open in terminal": the kind starts the agent's TUI when it is missing,
 * the tab attaches to it and shows it. The switch is done only when the
 * control attach has answered: then the focus goes to the terminal;
 * refused, the tab says so and goes back to what it showed, the card with it
 * (§10.1, step 2). Any other pane is only switched, as the view switch
 * does; a problem switches nothing.
 */
export async function openInTerminalSteps(steps: OpenInTerminalSteps): Promise<void> {
	const opened = await steps.open();
	if (opened === null) {
		await steps.show();
		return;
	}
	if ('problem' in opened) {
		steps.problem(opened.problem);
		return;
	}
	await steps.attach(opened.address);
	await steps.show();
	const refused = await steps.ready();
	if (refused !== null) {
		steps.problem(terminalRefusedText(refused));
		await steps.back();
		return;
	}
	steps.focus();
}

/**
 * The strip for a pane: {@link CONTROLLED_SCREEN_STATUS} on a controlled
 * agent's stream face, else none. The face is read off the terminal's record
 * where the runtime has one (`ConnectionScope.controlledFace`), so a
 * controlled terminal outside the scope's rows is refused too; else off the
 * row. A runtime that has not listed its terminals yet refuses nothing here:
 * the tab asks again when it does ({@link PaneTerminal.recheckRefusal}), and
 * until then the session itself drops every key for a terminal whose record
 * carries the stream label (`../hc/terminalSession.ts`).
 */
export function controlledAttachRefusal(
	face: 'stream' | 'tui' | null | undefined,
	controlled?: ControlledSession | null,
): StatusLine | null {
	const view = face === undefined ? controlled?.view : face;
	return view === 'stream' ? CONTROLLED_SCREEN_STATUS : null;
}

/** The strip's button for each way out of its state. */
const STATUS_ACTION_TEXT: Record<NonNullable<StatusLine['action']>, string> = {
	control: 'Take control',
	tui: 'Open as TUI',
	reconnect: 'Reconnect',
};

export const TERMINAL_VIEW_TYPE = 'herdr-terminal';

/**
 * Persisted view state. `paneId` is a herdr pane id such as `w4:p1`;
 * `endpointId` is the herdr it lives on (`local` or `ssh:<host>:<socket>`,
 * issue #54), because pane ids are only unique per server.
 */
export interface TerminalViewState {
	paneId: string;
	mode: AttachMode;
	endpointId: string;
	/**
	 * The view the tab chose (issues #92, #104), or undefined while it has never
	 * chosen one and follows `settings.defaultView`.
	 */
	view?: PaneView;
	/**
	 * The terminal engine the tab chose (#104), or undefined while it follows
	 * `settings.terminalEngine`. Independent of {@link view}: a tab in the
	 * native view keeps the engine it will come back to.
	 */
	engine?: TerminalEngine;
}

/**
 * Parses whatever Obsidian hands `setState` (a restored workspace layout may hold
 * anything). Returns null when there is no usable pane id; an unknown mode falls
 * back to control, which is the documented default (PRD M15). A state saved
 * before endpoints existed has no endpoint id and is treated as local, which
 * is the only endpoint a plugin of that age could have opened it on. An
 * unreadable or missing view or engine is left unset (issues #92, #104), which
 * is how a tab says it follows the global default for that half.
 *
 * A layout written before #104 stored one `renderMode` instead; it is split
 * here and written back in the new shape by the next {@link getState}. The old
 * value wins over the new fields, which only a hand-edit could have put beside
 * it, because it is the one this build no longer stores.
 */
export function parseTerminalState(raw: unknown): TerminalViewState | null {
	if (typeof raw !== 'object' || raw === null) return null;
	const record = raw as Record<string, unknown>;
	const paneId = typeof record.paneId === 'string' ? record.paneId.trim() : '';
	if (paneId.length === 0) return null;
	const endpointId = typeof record.endpointId === 'string' ? record.endpointId.trim() : '';
	const legacy = splitRenderMode(record.renderMode);
	// Deliberately not normalized to the defaults: a tab with no stored view or
	// engine follows the global one, and an unreadable value is such a tab.
	const view = legacy?.view ?? (isPaneView(record.view) ? record.view : null);
	const engine = legacy
		? legacy.engine
		: isTerminalEngine(record.engine)
			? record.engine
			: null;
	return {
		paneId,
		mode: record.mode === 'observe' ? 'observe' : 'control',
		endpointId: endpointId.length > 0 ? endpointId : LOCAL_ENDPOINT_ID,
		...(view ? { view } : {}),
		...(engine ? { engine } : {}),
	};
}

/**
 * What the tab header shows for the surface the tab is on (issue #105).
 *
 * Two decisions, both a function of the view alone (plus the endpoint), kept
 * pure so the header can be asserted without an Obsidian view: the toggle
 * between the two views, and whether the observe/control eye applies at all.
 * The header keeps icons only: the model, effort, mode and context readouts
 * of #111 live in the native view's session bar under the prompt box (#161),
 * not here.
 */
export interface TerminalHeaderActions {
	/** Icon, tooltip and state of the view toggle; what a click *does*. */
	viewToggle: {
		icon: string;
		/** Tooltip and aria-label. Names the view a click switches to. */
		label: string;
		/** True on a remote endpoint, where native is unavailable (ADR-0002). */
		disabled: boolean;
	};
	/**
	 * Whether the observe/control eye is shown. Only a terminal has an attach
	 * mode to swap; the native view reads a transcript, so the eye is hidden
	 * while it is up and comes back with the terminal.
	 */
	controlToggle: boolean;
	/** Whether Reconnect is shown: by the runtime's kind alone (`attachButtons`). */
	reconnect: boolean;
}

/**
 * The header for a tab in this view, on this endpoint (#105).
 *
 * The toggle is a picture of where a click goes, not of where the tab is —
 * the same reading as the observe/control eye and the agent list's endpoint
 * toggle. On a remote endpoint it is disabled rather than hidden, with the
 * reason the tab menu gives beside native in its tooltip: a button that is
 * missing looks like a bug, one that says why does not.
 */
export function terminalHeaderActions(
	where: {
		view: PaneView;
		/** The kind's capability; a tab whose runtime is gone keeps its buttons. */
		attachButtons?: boolean;
	} & PaneWhere,
): TerminalHeaderActions {
	const attachButtons = where.attachButtons ?? true;
	const target = otherPaneView(where.view);
	const name = target === 'native' ? 'native view' : 'terminal';
	const { available, reason } = paneViewAvailability(target, where);
	const label = `Switch to ${name}${reason === null ? '' : ` (${reason})`}`;
	return {
		viewToggle: {
			icon: target === 'native' ? 'book-open' : 'terminal',
			label,
			disabled: !available,
		},
		controlToggle: where.view === 'terminal' && attachButtons,
		reconnect: attachButtons,
	};
}

/**
 * What the `defaultView` setting does to one open tab (#104).
 *
 * The vault default is not every tab's view. A tab that pinned its own view is
 * not following the setting at all, and a tab that is following it can still
 * resolve to the view it already shows — a remote tab, where native is
 * unavailable and the resolved view stays a terminal whatever the default says
 * (ADR-0002). In both cases the effect is nothing: the terminal on screen keeps
 * its renderer and its bridge, and `docs/architecture.md`'s "only an engine
 * change restarts the bridge" stays true. Otherwise the tab shows the other
 * surface, which is a swap and not a rebuild.
 */
export function planViewEffect(input: {
	/** The tab's own view, or null while it follows the default. */
	stored: PaneView | null;
	/** The view the tab resolves to now, endpoint and all. */
	view: PaneView;
	/** The surface mounted right now, null before the first mount. */
	mounted: PaneSurfaceKind | null;
}): 'ignore' | 'show' {
	if (input.stored !== null) return 'ignore';
	return surfaceKindFor(input.view) === input.mounted ? 'ignore' : 'show';
}

/** What a tab chose for itself, either half null while it follows the vault. */
export interface ChosenPaneView {
	view: PaneView | null;
	engine: TerminalEngine | null;
}

/**
 * The state a tab persists (#104): its identity, plus only the halves it chose
 * for itself — one that never chose keeps following the global settings across
 * restarts. Never writes the pre-#104 `renderMode`, so the next save migrates
 * a layout that held one.
 */
export function terminalViewState(
	identity: PaneIdentity,
	chosen: ChosenPaneView,
): TerminalViewState {
	const { paneId, mode, endpointId } = identity;
	return {
		paneId,
		mode,
		endpointId,
		...(chosen.view ? { view: chosen.view } : {}),
		...(chosen.engine ? { engine: chosen.engine } : {}),
	};
}

/**
 * True when a leaf's persisted state points at this pane on this endpoint.
 * Used by `main.ts`. Both parts must match: `w4:p1` on the local herdr and
 * `w4:p1` on a remote one are different terminals (issue #54).
 */
export function stateMatchesPane(raw: unknown, paneId: string, endpointId: string): boolean {
	const state = parseTerminalState(raw);
	return state?.paneId === paneId && state.endpointId === endpointId;
}

/**
 * Points every terminal leaf showing `from` on `endpointId` at `to`, in
 * `view` when given, keeping the rest of its state (mode, engine). A
 * controlled agent's view switch (ADR-0021) moves its session to a new
 * terminal address, and its tabs follow the session there.
 *
 * Settles once every leaf has taken its new state: a tab's identity moves
 * only after its view's `setState` awaited Obsidian's, so an open for the new
 * address in the same tick would find no tab on it and open a second one.
 */
export async function retargetPaneLeaves(
	workspace: Pick<Workspace, 'getLeavesOfType'>,
	from: string,
	to: string,
	endpointId: string,
	view?: PaneView,
): Promise<void> {
	if (from === to) return;
	const moves: Promise<void>[] = [];
	for (const leaf of workspace.getLeavesOfType(TERMINAL_VIEW_TYPE)) {
		const current = leaf.getViewState();
		if (!stateMatchesPane(current.state, from, endpointId)) continue;
		const state = { ...(current.state ?? {}), paneId: to, ...(view ? { view } : {}) };
		moves.push(leaf.setViewState({ ...current, state }));
	}
	// One tab that failed to move must not keep the others' open from happening.
	await Promise.allSettled(moves);
}

/**
 * What the tab and the view header say (issue #36).
 *
 * The same choice the agent list makes — {@link agentDisplayName}: the agent's
 * own name from `agent.list`, else the stripped terminal title, else the pane
 * id. Deliberately *not* `pane.agent`, which is the kind ("claude") and would
 * title every tab the same, and not `pane.label`, which is herdr's tab label
 * with a status prefix in it.
 *
 * A pane the scope has not answered for yet (a pane started from the file pane
 * is opened before `agent.list` lands) falls back to its id, so the tab is
 * still identifiable; the view subscribes to `added`/`changed` and re-reads
 * this as soon as a name arrives.
 *
 * A view with no pane at all — only a restored layout whose state was lost gets
 * there — is titled with nothing rather than a fixed "Herdr terminal" (issue
 * #37): the icon already says which plugin owns the tab, and a constant in the
 * view header was the one place the header disagreed with the tab.
 *
 * With the *herdr tab label* source (issue #43) the title is the label of the
 * herdr tab the pane runs in, read from the shared cache and passed in here so
 * this stays pure. With sharing off (issue #29) a herdr tab is exactly one
 * agent, so the label alone names it. While sharing is on and the tab holds
 * more than one agent pane, the agent name is appended, or two terminals would
 * carry the same title. A label the cache does not have yet, or a herdr without
 * `tab.list`, falls back to the agent name.
 */
export function terminalTabTitle(
	pane: PaneState | undefined,
	paneId: string,
	title?: TitleContext,
): string {
	if (!pane) return paneId;
	const name = agentDisplayName(pane);
	if (!title || title.source !== 'tab') return name;
	const label = title.tabLabel?.trim();
	if (!label) return name;
	return title.sharing && title.agentsInTab > 1 ? `${label} — ${name}` : label;
}

/** What {@link terminalTabTitle} needs beyond the pane to apply the setting. */
export interface TitleContext {
	source: TerminalTitleSource;
	/** The herdr tab's label from the cache, or undefined until it is known. */
	tabLabel: string | undefined;
	/** `settings.splitIntoFolderTab`: whether a tab may hold two agents at all. */
	sharing: boolean;
	/** Agent panes the scope lists in the pane's tab, this one included. */
	agentsInTab: number;
}

/**
 * How long a terminal's leaf must stay hidden before the view gives its renderer
 * and its bridge session back (#15). Long enough that flipping between two tabs
 * costs nothing, short enough that a terminal left in a background tab stops
 * burning a WASM terminal, a dpr-scaled canvas and a 60 fps repaint loop.
 */
export const HIDE_GRACE_MS = 30_000;

/** What a measurement did to the tracker's state. */
export type VisibilityChange = 'hidden' | 'revealed' | null;

/**
 * The hide/reveal decision, with no DOM in it: the view feeds it measurements
 * ("does the host still have a box?") and it decides when the grace period has
 * run out. Timers are injected, like the lifecycle's debounce, so
 * `tests/terminalView.test.ts` can run the whole state machine without a
 * browser.
 *
 * Obsidian gives an inactive tab's content `display: none`, so a hidden leaf
 * measures 0x0 — that, plus `layout-change` and `onResize`, is how the view
 * finds out. Only transitions matter: a stream of "still hidden" measurements
 * must not keep pushing the deadline out.
 */
export class VisibilityTracker {
	private hiddenNow = false;
	private handle: number | null = null;

	constructor(
		private readonly graceMs: number,
		/** Called once, `graceMs` after the host went away, if it is still away. */
		private readonly onGraceExpired: () => void,
		private readonly timers: DebounceTimers,
	) {}

	get hidden(): boolean {
		return this.hiddenNow;
	}

	/** True while a grace period is running. */
	get pending(): boolean {
		return this.handle !== null;
	}

	/** Feeds one measurement. Returns the transition it caused, or null. */
	update(visible: boolean): VisibilityChange {
		if (visible) {
			if (!this.hiddenNow) return null;
			this.hiddenNow = false;
			this.cancel();
			return 'revealed';
		}
		if (this.hiddenNow) return null;
		this.hiddenNow = true;
		this.arm();
		return 'hidden';
	}

	/**
	 * Starts the grace period when the host is hidden and nothing is pending. The
	 * view calls this after a (re)start too: a reconnect while hidden mounts a new
	 * renderer that nothing would otherwise come back to free.
	 */
	arm(): void {
		if (!this.hiddenNow || this.handle !== null) return;
		this.handle = this.timers.setTimeout(() => {
			this.handle = null;
			this.onGraceExpired();
		}, this.graceMs);
	}

	/** Drops a pending grace period. Idempotent; always called from `onClose`. */
	cancel(): void {
		if (this.handle === null) return;
		this.timers.clearTimeout(this.handle);
		this.handle = null;
	}
}

/** True when someone set `window.herdrPerf` in the dev console. */
function perfEnabled(): boolean {
	return (window as unknown as { herdrPerf?: unknown }).herdrPerf === true;
}

/**
 * A `Scope` handler's return is its whole protocol (see `HostKeyDecision`):
 * `undefined` keeps looking in the parent scope, `true` stops without touching
 * the event, `false` makes Obsidian prevent and stop it at the window.
 */
export function keymapReturn(decision: HostKeyDecision): boolean | undefined {
	switch (decision) {
		case 'host':
			return undefined;
		case 'terminal':
			return true;
		case 'drop':
			return false;
	}
}

/**
 * Whether the policy applies at all (#47): only to a control-mode terminal
 * whose input element has the focus. An observe-mode pane never takes input,
 * and a terminal leaf that is active but not focused — the user clicked its
 * header — must leave every key to Obsidian, or Cmd+O would vanish into nothing.
 */
export function hostKeyPolicyApplies(input: {
	mode: TerminalSessionMode | null;
	focusInside: boolean;
}): boolean {
	return input.mode === 'control' && input.focusInside;
}

/**
 * Who to tell when a tab swaps its surface where it stands (#100, #105).
 *
 * The header toggle, the tab menu and the waiting card's "Open in terminal" all
 * change which view a leaf shows without any leaf becoming active, so
 * `active-leaf-change` is silent and a sidebar that follows the active native
 * view — the table of contents — would go on listing a transcript nobody is
 * looking at. A plugin-held listener set rather than a workspace event: the
 * workspace's `on` is typed to its own event names, and this is nobody else's
 * business.
 *
 * The plugin holds one; `src/main.ts` hands it to both ends.
 */
export class PaneViewEvents {
	private readonly listeners = new Set<(leaf: WorkspaceLeaf) => void>();

	/** Subscribes. The returned unsubscribe is what a view registers. */
	on(listener: (leaf: WorkspaceLeaf) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/** A tab mounted the other surface. Told by the tab itself. */
	changed(leaf: WorkspaceLeaf): void {
		for (const listener of [...this.listeners]) listener(leaf);
	}
}

/**
 * Which half of a tab a person is in front of (herdr-app's "looking",
 * `docs/labels.md`): the window has the focus and is not hidden, the host has
 * a box, and then whichever surface is mounted. A native view counts as much
 * as a terminal does: it is where the agent is read.
 */
export function lookingAt(input: {
	surface: 'terminal' | 'native' | null;
	hostVisible: boolean | null;
	documentVisible: boolean;
	focused: boolean;
}): { terminal: boolean; native: boolean } {
	const present = input.hostVisible === true && input.documentVisible && input.focused;
	return { terminal: present && input.surface === 'terminal', native: present && input.surface === 'native' };
}

/**
 * One tab's look through its native view, told to the watcher of the
 * runtime the pane is on ({@link SessionWatcher.looking}). The watcher is
 * replaced on every reconnect and the tab can be pointed at another pane, so
 * the one told last is remembered and told it is over before another is
 * told anything.
 */
export class NativeLook {
	private told: { watcher: SessionWatcher; paneId: string } | null = null;

	constructor(private readonly viewer: object) {}

	/** Looking at `paneId` through `watcher`, or at nothing (`null`). */
	set(watcher: SessionWatcher | null, paneId: string): void {
		const next = watcher?.looking && paneId ? { watcher, paneId } : null;
		const told = this.told;
		if (told && (told.watcher !== next?.watcher || told.paneId !== next.paneId)) {
			told.watcher.looking?.(told.paneId, this.viewer, false);
		}
		this.told = next;
		next?.watcher.looking?.(next.paneId, this.viewer, true);
	}
}

/**
 * What a terminal tab needs from the plugin: what its pane context needs, a
 * bridge for its pinned endpoint, and the three things it tells the plugin.
 */
export interface TerminalViewHost extends Omit<PaneContextHost, 'endpoints' | 'notify'> {
	readonly endpoints: PaneContextHost['endpoints'] & Pick<EndpointResolver, 'session'>;
	/**
	 * The bridge for one start on the endpoint the tab is pinned to, built by
	 * that runtime's kind (ADR-0004, ADR-0005) and spawned with the plugin's
	 * environment.
	 */
	createSession(options: TerminalStartOptions, endpoint: Endpoint): PaneSession;
	/** Runs `listener` whenever the list's scope is replaced; returns the unsubscribe. */
	onScopeReplaced(listener: () => void): () => void;
	/** Told when a tab swaps its surface, for the table of contents (#119). */
	readonly paneViews: Pick<PaneViewEvents, 'changed'>;
	/** A tab closed or left a pane; the plugin releases it once no tab shows it. */
	terminalTabReleased(paneId: string, endpointId: string): void;
	/**
	 * Switches a controlled agent (ADR-0021) to its TUI or back to the stream
	 * wrapper, by the list's runtime's actions; false, and nothing done, when
	 * the pane is on another runtime than the list's.
	 */
	switchControlledView(paneId: string, endpointId: string, to: 'stream' | 'tui'): Promise<boolean>;
	/** The list's runtime's capabilities when the tab's endpoint is the list's, else null: renames go through the list's actions. */
	renameCapabilities(endpointId: string): Readonly<RuntimeCapabilities> | null;
	/** The rename prompt; null when it was cancelled. */
	promptRename(text: RenamePromptText): Promise<string | null>;
	/** "Rename agent" by the list's runtime's actions (finding `agent-names`); false, and nothing done, on another runtime. */
	renameAgent(paneId: string, endpointId: string, name: string): Promise<boolean>;
}

export class TerminalView extends ItemView {
	/** The pane's session and renderer, and every race between them (#83). */
	private readonly terminal: PaneTerminal;
	/** Last title the pinned endpoint's scope gave, kept while that scope is away. */
	private lastTitle = '';
	private hostEl: HTMLElement | null = null;
	private statusEl: HTMLElement | null = null;
	/** The observe/control eye; hidden while the tab shows the native view (#105). */
	private toggleActionEl: HTMLElement | null = null;
	/** Reconnect; hidden where the kind has no attach buttons. */
	private reconnectActionEl: HTMLElement | null = null;
	/** The native/terminal toggle in the header (#105). */
	private viewActionEl: HTMLElement | null = null;
	/** Dictation into this terminal (#199), with its mic in the header and its bar under the terminal. */
	private dictation: TerminalDictation | null = null;
	private micEl: HTMLElement | null = null;
	/** Hide/reveal state machine; null before `onOpen` and after `onClose`. */
	private visibility: VisibilityTracker | null = null;
	/** Unsubscribes from the scope currently bound; replaced by `bindScope`. */
	private unbindScope: (() => void)[] = [];
	/**
	 * What this tab's pane is (#184): its kind and endpoint, availability, the
	 * cwd mapping, screen answering, the trust watch and the native surface's
	 * dependencies, over the endpoint resolver and this tab's identity.
	 */
	private readonly context: PaneContext;
	/** Pending `updateHeader` frame, so a burst of `changed` retitles once (#36). */
	private pendingHeader = 0;
	/**
	 * Effects a settings change asked for while this leaf was hidden (#84), run
	 * on reveal. The queue itself is DOM-free and lives in `./paneTerminal.ts`.
	 */
	private readonly pendingEffects = new SettingEffectQueue();
	/**
	 * The view this tab chose for itself (#92, #104), or null while it follows
	 * `settings.defaultView`. Persisted in the view state, so it survives a
	 * restart.
	 */
	private storedView: PaneView | null = null;
	/**
	 * The terminal engine this tab chose for itself (#104), or null while it
	 * follows `settings.terminalEngine`. Kept while the tab is in the native
	 * view, which is the point of the split: the tab comes back to the terminal
	 * it had.
	 */
	private storedEngine: TerminalEngine | null = null;
	/**
	 * The one surface this tab has mounted, and the swap between them (#92).
	 * The terminal adapter is {@link terminal} itself, kept for the view's whole
	 * life so a switch to native and back re-attaches the same lifecycle.
	 */
	private readonly surfaces = new PaneSurfaceHolder((kind) => this.createSurface(kind));
	/**
	 * The runtime kind the native surface was built for. Its dependencies (the
	 * waiting card's responder, the prompt box's Stop) are chosen when it is
	 * built, and a tab builds it before its state names the runtime, when the
	 * kind reads as herdr's; {@link setIdentity} rebuilds it when the kind turns
	 * out to be another (measured on Windows: "Ask Claude" showed its request
	 * with no Allow or Deny).
	 */
	private nativeBuiltFor: string | null = null;

	constructor(
		leaf: WorkspaceLeaf,
		private readonly host: TerminalViewHost,
	) {
		super(leaf);
		this.terminal = new PaneTerminal({
			identity: {
				paneId: '',
				mode: host.settings().defaultAttachMode,
				endpointId: LOCAL_ENDPOINT_ID,
			},
			host: this.paneTerminalHost(),
			// Frames and timers from the window this leaf actually lives in, so a
			// popout keeps painting while the main window is hidden.
			scheduler: {
				requestAnimationFrame: (callback) =>
					this.containerEl.win.requestAnimationFrame(callback),
				cancelAnimationFrame: (handle) => this.containerEl.win.cancelAnimationFrame(handle),
				setTimeout: (callback, ms) => this.containerEl.win.setTimeout(callback, ms),
				clearTimeout: (handle) => this.containerEl.win.clearTimeout(handle),
			},
			// The bridge is the pinned runtime's kind's too (ADR-0005).
			createSession: (options, endpoint) => host.createSession(options, endpoint),
			createRenderer: (options) => createRenderer(options),
			macOS: Platform.isMacOS,
		});
		this.context = new PaneContext(
			{ ...host, notify: (message) => new Notice(message) },
			() => this.terminal.identity,
		);
		// #47: consulted by the workspace scope while this leaf is active, ahead
		// of the app's hotkeys, which are its parent and run on `undefined`. One
		// catch-all handler; the policy itself is the input router's. Obsidian
		// pushes and pops it with the active leaf, so there is nothing to tear down.
		this.scope = new Scope(this.app.scope);
		this.scope.register(null, null, (event) => this.onHostKey(event));
	}

	/**
	 * Everything the lifecycle cannot reach itself: the settings it mounts a
	 * renderer from, the endpoint it spawns against, and the three places it has
	 * to tell Obsidian something.
	 */
	private paneTerminalHost(): PaneTerminalHost {
		return {
			rendererOptions: () => {
				const settings = this.host.settings();
				return {
					fontFamily: settings.terminalFontFamily,
					fontSize: settings.terminalFontSize,
					// Colours: `obsidian` by default, which is the CSS variables (#26).
					theme: settings.terminalTheme,
					// Which library draws it (#27, #104): the tab's own engine, read
					// fresh on every mount, so a switch or a changed default lands
					// on the next rebuild.
					engine: this.engine(),
					// Cursor shape and blink (#52); both engines also take these in
					// place, so a change never rebuilds anything.
					...cursorOptions(settings),
					// Bytes, not lines — see `RendererOptions.scrollback`.
					scrollback: scrollbackBytes(settings),
					// Input is gated on the session's mode instead of here, so
					// toggling control/observe does not have to rebuild the terminal.
				};
			},
			cursorOptions: () => cursorOptions(this.host.settings()),
			endpointFor: (endpointId) => this.host.endpoints.endpoint(endpointId),
			perfEnabled: () => perfEnabled(),
			onStatus: (line) => this.renderStatus(line),
			// A renderer is mounted, so the grace period has something to come back
			// and free: `arm()` is a no-op while the leaf is visible.
			onStarted: () => this.visibility?.arm(),
			onRendererError: (error) => {
				new Notice(`Gjetr: terminal renderer failed to start (${String(error)})`);
			},
			onIdentityChanged: ({ switchedPane }) => {
				// Another agent's name has nothing to do with this one's.
				if (switchedPane) this.lastTitle = '';
				this.refreshHeader();
			},
			attachRefusal: (paneId) => {
				const scope = paneId ? this.endpointSession()?.scope : null;
				return controlledAttachRefusal(scope?.controlledFace?.(paneId), this.controlled(paneId));
			},
		};
	}

	/** The pane's controlled session (ADR-0021) as its runtime's scope lists it, or null. */
	private controlled(paneId: string = this.paneId): ControlledSession | null {
		return (paneId ? this.endpointSession()?.scope.get(paneId)?.controlled : null) ?? null;
	}

	/**
	 * A controlled agent's view switch from this tab (ADR-0021): to its TUI,
	 * or back to the stream wrapper. The plugin's actions act on the list's
	 * runtime, so a tab pinned to another one is told so.
	 */
	private async switchControlled(to: 'stream' | 'tui'): Promise<void> {
		const { paneId, endpointId } = this.terminal.identity;
		if (!(await this.host.switchControlledView(paneId, endpointId, to))) {
			new Notice('Gjetr: switch the agent list to this agent\'s runtime first.');
		}
	}

	getViewType(): string {
		return TERMINAL_VIEW_TYPE;
	}

	/** The pane this tab is pointed at; the lifecycle holds the whole identity. */
	private get paneId(): string {
		return this.terminal.identity.paneId;
	}

	/**
	 * The view this tab shows (#92, #104): its own once it has switched, else
	 * the global default, read fresh so a tab that never chose follows a change
	 * to the setting.
	 */
	private view(): PaneView {
		return effectivePaneView({
			stored: this.storedView,
			// A controlled agent's stream face has no terminal worth showing.
			fallback:
				this.controlled()?.view === 'stream' ? 'native' : normalizePaneView(this.host.settings().defaultView),
			// ADR-0002: the native view reads a transcript on the pane's own host,
			// so a tab pinned to a remote runtime keeps its terminal surface, as
			// does one whose kind has no agent session (ADR-0005).
			...this.context.where(),
		});
	}

	/**
	 * The engine this tab's terminal mounts (#27, #104): its own once it has
	 * switched, else the global default. Answered whatever the view is — a tab
	 * in the native view still has an engine waiting for it.
	 */
	private engine(): TerminalEngine {
		return effectiveEngine(this.storedEngine, this.host.settings().terminalEngine);
	}

	/** The adapter for a kind: the tab's own lifecycle, or a fresh native view. */
	private createSurface(kind: PaneSurfaceKind): PaneSurface {
		if (kind === 'terminal') return this.terminal;
		if (kind === 'placeholder') {
			return new TerminalPlaceholder({
				text: () => this.terminalPlaceholder() ?? '',
				openInTerminal: () => {
					this.detached('open in terminal', () => this.openInTerminal());
				},
			});
		}
		this.nativeBuiltFor = this.context.kind()?.kind ?? null;
		return new NativePaneSurface({
			...this.context.surfaceDependencies(),
			// The view's own app, per the Obsidian guidelines, for the Markdown it
			// renders and the links it opens (#93).
			app: this.app,
			identity: this.terminal.identity,
			onStatus: (line) => this.renderStatus(line),
			// "Open in terminal": the tab's own view switch (#92, #104), which is
			// how a block this view must never press Enter on gets answered.
			openInTerminal: () => {
				this.detached('open in terminal', () => this.openInTerminal());
			},
			onPromptInput: (inputEl) => attachPromptSuggest(inputEl, { app: this.app, ...this.context.promptSource() }),
			// Links open beside this leaf, never in it (#114).
			leaf: () => this.leaf,
		});
	}

	/**
	 * The tool group setting changed (#95): draw the native view again if this
	 * tab is showing one. A terminal surface has nothing to do with it.
	 */
	refreshNativeSurface(): void {
		const surface = this.surfaces.current;
		if (surface instanceof NativePaneSurface) surface.refresh();
	}

	/**
	 * The pane this tab shows while it shows it natively, else ''. What the
	 * table of contents asks of a leaf that became active (#100); a tab in a
	 * terminal mode has no transcript to list.
	 */
	nativePaneId(): string {
		return this.surfaces.current instanceof NativePaneSurface ? this.paneId : '';
	}

	/** The runtime of {@link nativePaneId}'s pane, or '' when that is ''. */
	nativeEndpointId(): string {
		return this.nativePaneId() ? this.terminal.identity.endpointId : '';
	}

	/** The native surface this tab shows, or null while it shows a terminal. */
	nativeSurface(): NativePaneSurface | null {
		const surface = this.surfaces.current;
		return surface instanceof NativePaneSurface ? surface : null;
	}

	/** Brings a turn into view, for a click in the table of contents (#100). */
	scrollNativeToTurn(turnId: string): void {
		const surface = this.surfaces.current;
		if (surface instanceof NativePaneSurface) surface.scrollToTurn(turnId);
	}

	/**
	 * The same for one heading of that turn's prose (#118): the index is its
	 * place in the turn's headings, and the surface falls back to the turn when
	 * it cannot pair that with what Obsidian rendered.
	 */
	scrollNativeToHeading(turnId: string, index: number): void {
		const surface = this.surfaces.current;
		if (surface instanceof NativePaneSurface) surface.scrollToHeading(turnId, index);
	}

	/**
	 * The published connection when it is the herdr this view is pinned to
	 * (issue #81), with its scope, tab labels and endpoint snapshot; null while
	 * the list is connected elsewhere, or to nothing. The one place this view
	 * asks that question.
	 */
	private endpointSession(): EndpointSession<ConnectionClient, ConnectionScope, TabLabels> | null {
		return this.host.endpoints.session(this.terminal.identity.endpointId);
	}

	/**
	 * Agent name of the pane, or the herdr tab label when the setting says so
	 * (PRD M13, issues #36, #43), falling back to the pane id.
	 */
	getDisplayText(): string {
		// Only the pinned endpoint's scope may name this pane: the other herdr's
		// `w4:p1` is a different agent (issue #54). While the list is connected
		// elsewhere the last title that scope gave stays, rather than the id.
		const paneId = this.paneId;
		const scope = paneId ? this.endpointSession()?.scope : null;
		const pane = scope?.get(paneId);
		if (pane) this.lastTitle = terminalTabTitle(pane, paneId, this.titleContext(pane));
		// A pane no scope lists, whose kind names it (a `claude` shell tab).
		if (!pane && paneId) {
			const named = this.context.kind()?.paneTitle?.(paneId);
			if (named) return named;
		}
		return this.lastTitle || terminalTabTitle(pane, paneId);
	}

	/**
	 * The setting and the cached label for the pane's tab. Reads only: the cache
	 * is asked to fetch from `bindScope`, never from a title read, which Obsidian
	 * calls on every header repaint.
	 */
	private titleContext(pane: PaneState): TitleContext {
		const settings = this.host.settings();
		const source = normalizeTerminalTitleSource(settings.terminalTitleSource);
		if (source !== 'tab') return { source, tabLabel: undefined, sharing: false, agentsInTab: 1 };
		const session = this.endpointSession();
		const agentsInTab = session
			? session.scope.list().filter((other) => other.tabId === pane.tabId).length
			: 1;
		return {
			source,
			tabLabel: session?.tabLabels.get(pane.tabId),
			sharing: settings.splitIntoFolderTab,
			agentsInTab,
		};
	}

	override getIcon(): string {
		return 'square-terminal';
	}

	override getState(): Record<string, unknown> {
		// Only a tab that chose stores a view or an engine: one that never did
		// keeps following the global defaults across restarts (#92, #104). This
		// is also where a layout written before #104 is migrated onto the two
		// fields, since nothing here ever writes the old one back.
		return { ...terminalViewState(this.terminal.identity, this.chosen()) };
	}

	/** The two halves this tab pinned, as the state writer takes them (#104). */
	private chosen(): ChosenPaneView {
		return { view: this.storedView, engine: this.storedEngine };
	}

	override async setState(state: unknown, result: ViewStateResult): Promise<void> {
		await super.setState(state, result);
		const parsed = parseTerminalState(state);
		if (!parsed) return;
		const before = JSON.stringify(this.getState());
		this.storedView = parsed.view ?? null;
		this.storedEngine = parsed.engine ?? null;
		// A change clears the old pane's output, retitles through
		// `onIdentityChanged` and restarts the bridge; anything else is a no-op.
		// The endpoint may have moved too, and native is local-only (ADR-0002),
		// so the view is re-decided after it.
		await this.setIdentity(parsed);
		// Obsidian saves the layout after `setViewState` only when the view
		// type changes (read in 1.15.1's `WorkspaceLeaf.setViewState`), so the
		// reuse tab mode, which points the one tab at another pane, was restored
		// on the first pane it ever showed.
		if (JSON.stringify(this.getState()) !== before) this.app.workspace.requestSaveLayout();
	}

	protected override async onOpen(): Promise<void> {
		const container = this.contentEl;
		container.empty();
		container.addClass('herdr-terminal-view');
		this.hostEl = container.createDiv({ cls: 'herdr-terminal-host' });
		this.statusEl = container.createDiv({ cls: 'herdr-terminal-status' });
		const dictation = terminalDictation({
			app: this.app,
			target: () => `${this.terminal.identity.endpointId}|${this.terminal.identity.paneId}`,
			paste: (text) => this.terminal.paste(text),
			// The native view has a mic of its own.
			focusRoot: () => (this.surfaces.kind === 'terminal' ? this.hostEl : null),
		});
		this.dictation = dictation;
		dictation.input.mountBar(container, this.statusEl);

		// Header actions, in the order Obsidian shows them (#105). Surface-specific
		// first — the view toggle, then the observe/control eye, which only a
		// terminal has — and connection actions last. Icons only: the model,
		// effort, mode and context of #111 are the native view's session bar,
		// under its prompt box (#161).
		this.viewActionEl = this.addAction('book-open', 'Switch to native view', () => {
			this.detached('view toggle', () => this.togglePaneView());
		});
		this.viewActionEl.addClass('herdr-view-toggle');
		this.toggleActionEl = this.addAction('eye', 'Switch to observe mode', () => {
			this.detached('mode toggle', () => this.toggleMode());
		});
		this.toggleActionEl.addClass('herdr-mode-toggle');
		const actions = this.viewActionEl.parentElement;
		if (actions) {
			dictation.input.mountButton(actions, this.viewActionEl);
			this.micEl = actions.querySelector<HTMLElement>('.herdr-voice-mic');
			this.micEl?.addClasses(['clickable-icon', 'view-action']);
		}
		this.updateToggleAction();
		this.reconnectActionEl = this.addAction('refresh-cw', 'Reconnect', () => {
			this.detached('reconnect', () => this.terminal.reconnect());
		});
		this.reconnectActionEl.addClass('herdr-reconnect');
		this.updateViewActions();

		this.registerDomEvent(this.hostEl, 'wheel', (event) => this.terminal.handleWheel(event));
		// #49: an input method owns every key between these two, Enter included,
		// so the input layer must not encode any of them. Registered on the host
		// because both engines put their own input element inside it, and
		// composition events bubble.
		this.registerDomEvent(this.hostEl, 'compositionstart', () =>
			this.terminal.setComposing(true),
		);
		this.registerDomEvent(this.hostEl, 'compositionend', () =>
			this.terminal.setComposing(false),
		);
		// The keyboard focus, for a session that tells the program (herdr-core's
		// FOCUS): ghostty-web reports none itself. Focus events bubble as these
		// two; a focusout to somewhere still inside the host is no change, and
		// one with no related target is the window losing the foreground.
		const host = this.hostEl;
		this.registerDomEvent(host, 'focusin', () => this.terminal.setFocused(true));
		// No `instanceof Node`: a popout's nodes belong to another window.
		this.registerDomEvent(host, 'focusout', (event) =>
			this.terminal.setFocused(host.contains(event.relatedTarget as Node | null)),
		);
		// herdr-app's "looking" (docs/labels.md): the window in the foreground
		// and the terminal on screen. Every window this leaf may live in is
		// heard, since a leaf can move into a popout.
		this.bindWindow(window);
		this.bindWindow(this.containerEl.win);
		this.registerEvent(this.app.workspace.on('window-open', (_workspaceWindow, win) => this.bindWindow(win)));
		this.registerInterval(this.containerEl.win.setInterval(() => this.context.trustWatch.tick(), TRUST_WATCH_MS));
		this.bindScope();
		this.register(
			this.host.onScopeReplaced(() => {
				// The scope object itself is replaced on every connect, so the old
				// subscription is dead.
				this.bindScope();
				// What the pane can be shown as may have moved with the runtime.
				this.detached('native availability', () => this.showSurface());
			}),
		);
		this.register(() => {
			for (const off of this.unbindScope.splice(0)) off();
			if (this.pendingHeader) this.containerEl.win.cancelAnimationFrame(this.pendingHeader);
			this.pendingHeader = 0;
		});
		// A theme switch changes every colour the renderer was handed (PRD S18).
		// The same `theme` effect as the setting, and it runs whether or not any
		// value differs: the vault's variables moved under the renderer (#84).
		this.registerEvent(
			this.app.workspace.on('css-change', () => this.applySetting('cssVariables')),
		);

		// The grace timer lives on the leaf's own window, not the global one, so a
		// pop-out closing takes it down with it.
		this.visibility = new VisibilityTracker(HIDE_GRACE_MS, () => this.onGraceExpired(), {
			setTimeout: (cb, ms) => this.containerEl.win.setTimeout(cb, ms),
			clearTimeout: (handle) => this.containerEl.win.clearTimeout(handle),
		});
		this.register(() => this.visibility?.cancel());
		// A tab that goes to the background has its content hidden rather than
		// resized, so both of these are really "measure the host again".
		this.registerEvent(this.app.workspace.on('layout-change', () => this.checkVisibility()));
		this.registerEvent(this.app.workspace.on('active-leaf-change', () => this.checkVisibility()));

		const observer = new ResizeObserver(() => {
			this.checkVisibility();
			this.terminal.resize();
		});
		observer.observe(this.hostEl);
		this.register(() => observer.disconnect());

		await this.showSurface();
	}

	/**
	 * Mounts the surface this tab's view asks for (#92). The holder does
	 * nothing when that is the surface already mounted, so this is also the
	 * "did anything change?" call after a setting, a switch or an endpoint move.
	 */
	private async showSurface(): Promise<void> {
		// Whatever decided the surface — a switch, a setting, a move to another
		// endpoint — decided the header with it (#105).
		this.updateViewActions();
		const host = this.hostEl;
		if (!host) return;
		// No pane yet: `onOpen` runs before Obsidian hands the tab its state,
		// and a surface mounted then for no pane is torn down again a moment
		// later, a terminal drawn and a process started for nothing before a
		// native view. The state's `setIdentity` shows the surface.
		if (!this.terminal.identity.paneId) return;
		const before = this.surfaces.kind;
		const kind = surfaceKindFor(this.view());
		// A pane whose terminal is no conversation shows what to do instead (spec 0.12.0, §7 rule 2).
		await this.surfaces.show(kind === 'terminal' && this.terminalPlaceholder() !== null ? 'placeholder' : kind, host);
		this.updateLooking();
		// A swap inside one leaf activates no leaf, so anything following the
		// active native view has to be told (#100).
		if (this.surfaces.kind !== before) this.host.paneViews.changed(this.leaf);
	}

	/** What the kind shows in place of this pane's terminal, or null to attach to it. */
	private terminalPlaceholder(): string | null {
		const paneId = this.terminal.identity.paneId;
		const endpoint = this.context.endpoint();
		return paneId && endpoint ? (this.context.kind()?.terminalPlaceholder?.(endpoint, paneId) ?? null) : null;
	}

	/**
	 * Points the tab at another pane, endpoint or attach mode. The lifecycle is
	 * always told, mounted or not, so the terminal a switch back to the terminal
	 * view re-attaches is pointed at the right pane; the native surface
	 * is told when it is the one mounted.
	 */
	private async setIdentity(identity: PaneIdentity): Promise<void> {
		const previous = this.terminal.identity;
		await this.terminal.setIdentity(identity);
		// Pointed at another pane: the one it showed may have no tab left.
		if (previous.paneId && (previous.paneId !== identity.paneId || previous.endpointId !== identity.endpointId)) {
			this.host.terminalTabReleased(previous.paneId, previous.endpointId);
		}
		// The scope and watcher subscriptions belong to the endpoint. A tab binds
		// in `onOpen`, before its state names the runtime, when the endpoint is
		// still the default `local`: on any other runtime it found no session and
		// held no subscription at all until the next reconnect, so an hc label
		// arriving never moved it to the native view (measured on Windows).
		if (previous.endpointId !== identity.endpointId) this.bindScope();
		const surface = this.surfaces.current;
		if (surface && surface !== (this.terminal as PaneSurface)) {
			// Built for another kind: dropped, and built again for this one below.
			if (this.nativeBuiltFor !== (this.context.kind()?.kind ?? null)) await this.surfaces.release();
			else await surface.setIdentity(identity);
		}
		await this.showSurface();
	}

	protected override async onClose(): Promise<void> {
		this.nativeLook.set(null, '');
		this.visibility?.cancel();
		this.visibility = null;
		this.pendingEffects.clear();
		this.dictation?.leave();
		this.dictation = null;
		this.micEl = null;
		await this.surfaces.release();
		const { paneId, endpointId } = this.terminal.identity;
		if (paneId) this.host.terminalTabReleased(paneId, endpointId);
		this.hostEl = null;
		this.statusEl = null;
		this.toggleActionEl = null;
		this.reconnectActionEl = null;
		this.viewActionEl = null;
		this.contentEl.empty();
	}

	/**
	 * Watches the scope for this pane so the tab title follows the agent (#36).
	 *
	 * The handlers read `this.paneId` at event time rather than capturing it, so
	 * a view that switches pane (issue #38 reuses one leaf) keeps working without
	 * rebinding. Only the title depends on this; the bridge is unaffected.
	 */
	private bindScope(): void {
		for (const off of this.unbindScope.splice(0)) off();
		const session = this.endpointSession();
		if (!session) return;
		const scope = session.scope;
		// The tab label comes from the shared cache (issue #43); this is where the
		// view asks it to cover the pane's tab, so `getDisplayText` never does.
		const labels = session.tabLabels;
		this.unbindScope.push(
			// `added` is the interesting one: a pane opened from the file pane is
			// shown before `agent.list` has answered, so its name arrives late.
			// A pane joining this pane's tab matters too: it changes the count that
			// decides whether the agent name is appended to the tab label.
			scope.on('added', (pane) => {
				if (pane.paneId === this.paneId) {
					labels.ensure(pane.tabId);
					this.scheduleHeader();
				} else if (pane.tabId === scope.get(this.paneId)?.tabId) {
					this.scheduleHeader();
				}
			}),
			scope.on('changed', (paneId) => {
				if (paneId === this.paneId) this.scheduleHeader();
			}),
			// A controlled agent's stream face is never attached (ADR-0021): asked
			// again whenever the pane's record moves, the first listing included.
			scope.onIngested?.((address) => {
				if (address === null || address === this.paneId) this.detached('controlled check', () => this.terminal.recheckRefusal());
			}) ?? (() => undefined),
			scope.on('removed', (pane) => {
				if (pane.tabId === scope.get(this.paneId)?.tabId) this.scheduleHeader();
			}),
		);
		this.unbindScope.push(labels.subscribe(() => this.scheduleHeader()));
		labels.ensure(scope.get(this.paneId)?.tabId);
		this.scheduleHeader();
		// A pane whose native view comes and goes with its session (an hc
		// terminal's label, ADR-0006) or its agent (#155): mount whichever
		// surface it can show now.
		const watcher = this.host.endpoints.watcher(this.terminal.identity.endpointId);
		const off = watcher?.onAvailability?.((paneId) => {
			if (paneId === this.paneId) this.detached('native availability', () => this.showSurface());
		});
		if (off) this.unbindScope.push(off);
		// A new connection is a new watcher, which knows nothing of this look yet.
		this.updateLooking();
		// A tab that started before this connection's scope could say whether its pane is a controlled agent's.
		this.detached('controlled check', () => this.terminal.recheckRefusal());
	}

	/** Coalesces a burst of scope events into one retitle per animation frame. */
	private scheduleHeader(): void {
		if (this.pendingHeader) return;
		this.pendingHeader = this.containerEl.win.requestAnimationFrame(() => {
			this.pendingHeader = 0;
			this.refreshHeader();
		});
	}

	/**
	 * Makes Obsidian re-read `getDisplayText` for the tab and the view header.
	 *
	 * `updateHeader` is not in `obsidian.d.ts` even though every core view uses
	 * it, so it is called through an optional-method type: an Obsidian that ever
	 * drops it leaves a stale title instead of throwing inside a frame callback.
	 */
	private refreshHeader(): void {
		(this.leaf as WorkspaceLeaf & { updateHeader?: () => void }).updateHeader?.();
	}

	/** Obsidian's own resize hook; the observer covers the rest. */
	override onResize(): void {
		this.checkVisibility();
		this.terminal.resize();
	}

	/**
	 * Runs one of the async steps nothing awaits — suspend, resume, restart — and
	 * makes sure a rejection is reported instead of becoming an unhandled one. A
	 * `void promise` here would have hidden exactly the failures that leave the
	 * view half torn down, so every fire-and-forget call goes through this.
	 */
	private detached(what: string, run: () => Promise<void>): void {
		run().catch((error: unknown) => {
			console.warn(`Gjetr: terminal ${what} failed`, error);
		});
	}

	/**
	 * One measurement into the tracker. A hidden leaf's content has `display: none`
	 * and therefore no box at all, so a zero measurement means hidden and anything
	 * else means shown. Cheap enough to call from every resize and layout change.
	 */
	private checkVisibility(): void {
		const tracker = this.visibility;
		if (!tracker) return;
		this.updateLooking();
		const visible = this.hostVisible();
		if (visible === null) return;
		if (tracker.update(visible) === 'revealed') {
			this.detached('resume', async () => {
				await this.surfaces.current?.setVisible(true);
				// #84: whatever the settings changed while this tab was in the
				// background lands now, on a terminal someone can see.
				await this.flushPendingEffects();
			});
		}
	}

	/**
	 * The leaf has been hidden for the whole grace period: hand the session and
	 * the renderer back. Belt and braces first, because a measurement can be
	 * missed (a layout change nobody reported): never suspend a host that has a
	 * box right now.
	 */
	private onGraceExpired(): void {
		if (this.hostVisible() === true) {
			this.visibility?.update(true);
			return;
		}
		// Nothing queued survives the suspend: the renderer is given up, and the
		// one mounted on reveal reads every setting fresh (#84).
		this.pendingEffects.clear();
		this.detached('suspend', async () => {
			await this.surfaces.current?.setVisible(false);
		});
	}

	/** What the native view last told its runtime about a person in front of it. */
	private readonly nativeLook = new NativeLook(this);

	/** Windows whose focus and visibility this view already listens to. */
	private readonly boundWindows = new WeakSet<Window>();

	/** Re-decides "looking" whenever a window gains or loses the foreground. */
	private bindWindow(win: Window): void {
		if (this.boundWindows.has(win)) return;
		this.boundWindows.add(win);
		this.registerDomEvent(win, 'focus', () => this.updateLooking());
		this.registerDomEvent(win, 'blur', () => this.updateLooking());
		this.registerDomEvent(win.document, 'visibilitychange', () => this.updateLooking());
	}

	/**
	 * Whether a person is really in front of this terminal: its window has the
	 * focus and is not hidden, the terminal is the surface shown, and its host
	 * has a box. herdr-core shares it as `herdr.seen`; a screen left on in a
	 * window nobody has in front must not clear everyone's "done".
	 */
	private updateLooking(): void {
		const win = this.containerEl.win;
		this.bindWindow(win);
		const doc = win.document;
		const current = this.surfaces.current;
		const looking = lookingAt({
			surface:
				current === (this.terminal as PaneSurface)
					? 'terminal'
					: current instanceof NativePaneSurface
						? 'native'
						: null,
			hostVisible: this.hostVisible(),
			documentVisible: doc.visibilityState === 'visible',
			focused: doc.hasFocus(),
		});
		this.terminal.setLooking(looking.terminal);
		// The native view has no attach connection: its runtime's watcher writes
		// over the plugin's own (herdr-core's `herdr.seen`; herdr has no such hook).
		this.nativeLook.set(
			looking.native ? this.host.endpoints.watcher(this.terminal.identity.endpointId) : null,
			this.paneId,
		);
	}

	/** Whether the host element has a box at all; null when there is no host. */
	private hostVisible(): boolean | null {
		const host = this.hostEl;
		if (!host) return null;
		return host.clientWidth > 0 && host.clientHeight > 0;
	}

	/**
	 * The one entry point a settings change uses (issue #84).
	 * `HerdrPlugin.applyTerminalSetting()` names the setting that moved — or
	 * `cssVariables` for a vault theme switch — and the matrix decides what this
	 * terminal does about it: repaint, recursor, rebuild on the other engine,
	 * retitle, or wait for the next mount.
	 *
	 * A hidden leaf holds the renderer effects back. One that is merely hidden
	 * queues them until it is revealed; one the grace period already suspended
	 * (#15) drops them, because its next mount reads every setting again.
	 */
	applySetting(setting: TerminalSetting): void {
		const effect = this.pendingEffects.apply(setting, {
			hidden: this.visibility?.hidden === true,
			suspended: this.terminal.suspended,
		});
		if (effect) this.runEffect(effect);
	}

	/** One named effect, on the half of the tab that owns it. */
	private runEffect(effect: TerminalEffect): void {
		if (effect === 'title') {
			this.retitle();
			return;
		}
		// The next mount reads the setting itself, so there is nothing to run and
		// nothing that could fail.
		if (effect === 'next-mount') return;
		this.detached(`${effect} change`, () => this.applyEffect(effect));
	}

	/**
	 * One effect on the mounted surface.
	 *
	 * `view` is the `defaultView` setting (#104), which reaches only a tab that
	 * is following it into a view it is not already showing —
	 * {@link planViewEffect} — and never the lifecycle: swapping the surface is
	 * not rebuilding the terminal, so a tab that stays a terminal keeps its
	 * bridge. `engine` is the lifecycle's ordinary renderer rebuild, which the
	 * native surface ignores, so an engine switched while a tab is in the native
	 * view simply waits for it to come back.
	 */
	private async applyEffect(effect: TerminalEffect): Promise<void> {
		if (effect === 'view') {
			const plan = planViewEffect({
				stored: this.storedView,
				view: this.view(),
				mounted: this.surfaces.kind,
			});
			if (plan === 'show') await this.showSurface();
			return;
		}
		await this.surfaces.current?.apply(effect);
	}

	/** Re-reads the title after the title setting changed (issue #43). */
	private retitle(): void {
		this.endpointSession()?.tabLabels.ensure();
		this.scheduleHeader();
	}

	/**
	 * The leaf is back on screen: run what it deferred, collapsed to the least
	 * work that lands every queued effect. Called after the resume, so a terminal
	 * the grace period had suspended has already remounted from the current
	 * settings and has nothing left queued to run.
	 */
	private async flushPendingEffects(): Promise<void> {
		for (const effect of this.pendingEffects.flush()) await this.applyEffect(effect);
	}

	/**
	 * Obsidian's keymap asking what to do with a keydown (#47). Answers only for
	 * a focused control-mode terminal; everything else is `undefined`, i.e.
	 * Obsidian's business as before. Keyup is not asked: the keymap listens to
	 * keydown alone.
	 */
	private onHostKey(event: KeyboardEvent): boolean | undefined {
		if (event.type !== 'keydown') return undefined;
		const host = this.hostEl;
		if (!host) return undefined;
		const active = host.ownerDocument.activeElement;
		const applies = hostKeyPolicyApplies({
			mode: this.terminal.sessionMode,
			focusInside: active !== null && host.contains(active),
		});
		if (!applies) return undefined;
		return keymapReturn(this.terminal.routeHostKey(event));
	}

	/** Header action: swap control/observe, which means a fresh bridge process. */
	private async toggleMode(): Promise<void> {
		const identity = this.terminal.identity;
		const mode: AttachMode = identity.mode === 'control' ? 'observe' : 'control';
		this.updateToggleAction(mode);
		// Keeps the layout file in step with what the view is actually doing.
		this.app.workspace.requestSaveLayout();
		await this.setIdentity({ ...identity, mode });
	}

	private updateToggleAction(mode: AttachMode = this.terminal.identity.mode): void {
		const el = this.toggleActionEl;
		if (!el) return;
		const observing = mode === 'observe';
		const title = observing ? 'Switch to control mode' : 'Switch to observe mode';
		setIcon(el, observing ? 'square-terminal' : 'eye');
		setTooltip(el, title);
		el.setAttribute('aria-label', title);
	}

	/**
	 * Header action: swap the tab's view (#105). A click on the disabled button
	 * — a remote endpoint, where native is unavailable (ADR-0002) — does
	 * nothing, since Obsidian's header actions stay clickable whatever they look
	 * like.
	 */
	private async togglePaneView(): Promise<void> {
		const target = otherPaneView(this.view());
		if (!paneViewAvailability(target, this.context.where()).available) return;
		await this.setPaneView(target);
	}

	/**
	 * Paints the surface-specific half of the header from the view the tab is
	 * showing (#105): what the toggle switches to, and whether the eye applies
	 * at all. Both elements stay in place; only their look changes, so nothing
	 * in the header moves as a tab is switched back and forth.
	 */
	private updateViewActions(): void {
		const header = terminalHeaderActions({
			view: this.view(),
			attachButtons: this.attachButtons(),
			...this.context.where(),
		});
		const el = this.viewActionEl;
		if (el) {
			const { icon, label, disabled } = header.viewToggle;
			setIcon(el, icon);
			setTooltip(el, label);
			el.setAttribute('aria-label', label);
			el.toggleClass('is-disabled', disabled);
			el.setAttribute('aria-disabled', String(disabled));
		}
		this.toggleActionEl?.toggleClass('herdr-hidden', !header.controlToggle);
		this.reconnectActionEl?.toggleClass('herdr-hidden', !header.reconnect);
		// The native view's prompt box has a mic of its own.
		this.micEl?.toggleClass('herdr-hidden', this.view() !== 'terminal');
	}

	/** Whether the header has the eye and Reconnect (`RuntimeCapabilities.attachButtons`). */
	private attachButtons(): boolean {
		return this.context.kind()?.capabilities.attachButtons ?? true;
	}

	/**
	 * The tab header menu (#92). Obsidian calls this for "more options" and for
	 * a right-click on the tab, which is where a tab's view and engine are
	 * switched in place; the palette reaches the same menu through
	 * {@link switchRenderModeCommand}.
	 */
	override onPaneMenu(menu: Menu, source: string): void {
		super.onPaneMenu(menu, source);
		this.addRenderModeItems(menu);
		this.addAttachItems(menu);
		this.addControlledItems(menu);
		this.addRenameItem(menu);
	}

	/**
	 * "Rename agent" (finding `agent-names`), in the native view and the
	 * terminal alike: the session's name, as the row menu renames it, where
	 * the list's runtime renames and the agent is one it can name.
	 */
	private addRenameItem(menu: Menu): void {
		const { paneId, endpointId } = this.terminal.identity;
		const can = paneId ? this.host.renameCapabilities(endpointId) : null;
		const pane = paneId ? this.endpointSession()?.scope.get(paneId) : undefined;
		if (!can?.rename || !pane || pane.renamable === false) return;
		const row: RowMenuRow = {
			paneId,
			displayName: agentDisplayName(pane),
			pinned: false,
			name: pane.name,
			...(pane.sessionName ? { sessionName: pane.sessionName } : {}),
		};
		menu.addItem((item) => {
			item.setSection('herdr-agent')
				.setTitle('Rename agent')
				.setIcon('pencil')
				.onClick(() =>
					this.detached('rename', async () => {
						const name = await this.host.promptRename(renamePrompt(row, can));
						if (name === null) return;
						if (!(await this.host.renameAgent(paneId, endpointId, name))) {
							new Notice("Gjetr: switch the agent list to this agent's runtime first.");
						}
					}),
				);
		});
	}

	/** A controlled agent's view switch (ADR-0021): to its TUI, or back. */
	private addControlledItems(menu: Menu): void {
		const view = this.controlled()?.view;
		if (!view) return;
		menu.addItem((item) => {
			item.setSection('herdr-controlled')
				.setTitle(view === 'stream' ? 'Open as TUI' : 'Run controlled again')
				.setIcon(view === 'stream' ? 'square-terminal' : 'book-open')
				.onClick(() => this.detached('controlled switch', () => this.switchControlled(view === 'stream' ? 'tui' : 'stream')));
		});
	}

	/** The eye and Reconnect, for a kind whose header leaves them out. */
	private addAttachItems(menu: Menu): void {
		if (this.attachButtons() || this.view() !== 'terminal') return;
		const observing = this.terminal.identity.mode === 'observe';
		menu.addItem((item) => {
			item.setSection('herdr-attach')
				.setTitle('Observe only')
				.setIcon('eye')
				.setChecked(observing)
				.onClick(() => this.detached('mode toggle', () => this.toggleMode()));
		});
		menu.addItem((item) => {
			item.setSection('herdr-attach')
				.setTitle('Reconnect')
				.setIcon('refresh-cw')
				.onClick(() => this.detached('reconnect', () => this.terminal.reconnect()));
		});
	}

	/** Opens the view-and-engine menu over this view, for the command. */
	showRenderModeMenu(): void {
		const menu = new Menu();
		this.addRenderModeItems(menu);
		const box = this.containerEl.getBoundingClientRect();
		menu.showAtPosition({ x: box.left, y: box.top }, this.containerEl.doc);
	}

	/**
	 * Two checkable sections (#104): which view the tab shows, then which engine
	 * its terminal uses. The engine section stays while the tab is in the native
	 * view — it is what the tab comes back to — and switching it there takes
	 * effect on return.
	 *
	 * Native is shown but disabled on a remote endpoint, with the reason in its
	 * title (ADR-0002), rather than hidden: a view that is missing looks like a
	 * bug, one that says why does not.
	 */
	private addRenderModeItems(menu: Menu): void {
		const currentView = this.view();
		const where = this.context.where();
		for (const view of PANE_VIEWS) {
			const { available, reason } = paneViewAvailability(view, where);
			const name = PANE_VIEW_NAMES[view];
			const title = reason === null ? name : `${name} (${reason})`;
			menu.addItem((item) => {
				item.setSection('herdr-view')
					.setTitle(title)
					.setChecked(view === currentView)
					.setDisabled(!available)
					.onClick(() => {
						if (available) this.detached('view switch', () => this.setPaneView(view));
					});
			});
		}
		const currentEngine = this.engine();
		for (const engine of TERMINAL_ENGINES) {
			menu.addItem((item) => {
				item.setSection('herdr-terminal-engine')
					.setTitle(TERMINAL_ENGINE_NAMES[engine])
					.setChecked(engine === currentEngine)
					.onClick(() => {
						this.detached('engine switch', () => this.setEngine(engine));
					});
			});
		}
	}

	/**
	 * Switches this tab's view in place and remembers it in the view state, so
	 * it survives a restart. To or from native this is a surface swap; pinning
	 * the view the tab was following anyway changes nothing on screen.
	 */
	async setPaneView(view: PaneView): Promise<void> {
		if (this.storedView === view) return;
		const before = this.view();
		this.storedView = view;
		// Keeps the layout file in step with what the view is actually doing.
		this.app.workspace.requestSaveLayout();
		if (this.view() === before) return;
		// The tab's own switch, so the surface is swapped straight away: the
		// `view` effect is the vault default reaching tabs that follow it, and
		// this tab has just stopped following it.
		await this.showSurface();
		// The kind may move the agent's process with the view (ADR-0007's D2):
		// told after the swap, so a terminal has let go of the TUI first.
		const paneId = this.terminal.identity.paneId;
		const endpoint = this.context.endpoint();
		if (paneId && endpoint) this.context.kind()?.paneViewChosen?.(endpoint, paneId, this.view());
	}

	/**
	 * "Open in terminal" (spec 0.12.0, §10.1): a terminal that can be typed
	 * in. For a managed agent's pane, the kind starts the agent's TUI when it
	 * is missing; the tab
	 * then attaches to it in control mode, whatever `defaultAttachMode` says,
	 * shows the terminal and takes the focus. Any other pane only switches.
	 */
	private async openInTerminal(): Promise<void> {
		const endpoint = this.context.endpoint();
		const before = this.view();
		await openInTerminalSteps({
			open: () => {
				const paneId = this.terminal.identity.paneId;
				const opening = paneId && endpoint ? this.context.kind()?.openInTerminal?.(endpoint, paneId) : undefined;
				return opening ?? Promise.resolve(null);
			},
			problem: (text) => void new Notice(`Gjetr: ${text}`),
			attach: async (address) => {
				const identity = this.terminal.identity;
				if (address === identity.paneId && identity.mode === 'control') return;
				this.updateToggleAction('control');
				this.app.workspace.requestSaveLayout();
				await this.setIdentity({ ...identity, paneId: address, mode: 'control' });
			},
			show: () => this.setPaneView('terminal'),
			ready: () => this.terminal.whenWritable(),
			back: () => this.setPaneView(before),
			focus: () => this.app.workspace.setActiveLeaf(this.leaf, { focus: true }),
		});
	}

	/**
	 * Switches this tab's terminal engine and remembers it. Allowed while the
	 * tab is in the native view (#104): the stored engine is what it comes back
	 * to, and the native surface ignores the effect, so nothing is rebuilt until
	 * the tab shows a terminal again.
	 */
	async setEngine(engine: TerminalEngine): Promise<void> {
		if (this.storedEngine === engine) return;
		const before = this.engine();
		this.storedEngine = engine;
		// Keeps the layout file in step with what the view is actually doing.
		this.app.workspace.requestSaveLayout();
		// Pinning the engine the tab was following anyway changes nothing on
		// screen, and a rebuild would cost it its colours for no reason.
		if (this.engine() === before) return;
		await this.applyEffect('engine');
	}

	/** The strip under the terminal; what it says is the lifecycle's to decide. */
	private renderStatus(line: StatusLine): void {
		const el = this.statusEl;
		if (!el) return;
		el.empty();
		el.toggleClass('mod-warning', line.warning);
		el.toggleClass('is-quiet', line.quiet === true);
		el.createSpan({ cls: 'herdr-terminal-status-text', text: line.text });
		if (line.detail) el.createSpan({ cls: 'herdr-terminal-status-detail', text: line.detail });
		const action = line.action;
		// The header has the eye and Reconnect where the kind has them; the view switch is only here.
		if (!action || (action !== 'tui' && this.attachButtons())) return;
		const button = el.createEl('button', {
			cls: 'herdr-terminal-status-action',
			text: STATUS_ACTION_TEXT[action],
		});
		button.addEventListener('click', () => {
			if (action === 'control') this.detached('mode toggle', () => this.toggleMode());
			else if (action === 'tui') this.detached('controlled switch', () => this.switchControlled('tui'));
			else this.detached('reconnect', () => this.terminal.reconnect());
		});
	}
}

/**
 * The `Switch render mode` command (#92), registered in `main.ts`. Answers for
 * the active terminal tab and nothing else, so the command hides itself in the
 * palette while another view has the focus. The command keeps its id and name
 * across the #104 split: they are what a user's hotkey is bound to.
 */
export function switchRenderModeCommand(app: App, checking: boolean): boolean {
	const view = app.workspace.getActiveViewOfType(TerminalView);
	if (!view) return false;
	if (!checking) view.showRenderModeMenu();
	return true;
}

/** What a native view command does to the surface of the active tab (#145). */
export type NativeViewAction = 'focus-prompt' | 'next-turn' | 'previous-turn' | 'find';

/**
 * The native view's commands (#145), registered in `main.ts` with no default
 * hotkey. Offered only while the active tab shows the native view, whatever
 * runtime its pane is on; the terminal view has its own keys for all of this.
 * Focusing the prompt is offered only while there is a box to take it.
 */
export function nativeViewCommand(app: App, action: NativeViewAction, checking: boolean): boolean {
	const surface = app.workspace.getActiveViewOfType(TerminalView)?.nativeSurface();
	if (!surface) return false;
	if (action === 'focus-prompt') return checking ? surface.canFocusPrompt() : surface.focusPrompt();
	if (checking) return true;
	if (action === 'find') surface.findInConversation();
	else surface.stepTurn(action === 'next-turn' ? 1 : -1);
	return true;
}
