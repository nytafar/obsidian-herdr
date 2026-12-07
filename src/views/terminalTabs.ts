/**
 * The terminal tabs in the workspace: opening one for a pane, finding,
 * detaching and fanning out to the ones open, and waiting for a pane's last
 * tab to go.
 *
 * Every question is asked of the leaves as they are now, through their
 * persisted view state, not `leaf.view`: a background leaf may still be
 * deferred, and the guidelines forbid holding view references (PRD N1). A
 * pane is a pane id *on an endpoint* (issue #54): after the list switches
 * runtime, a row's `w4:p1` must not reveal the other runtime's `w4:p1`.
 *
 * Where a new tab goes is decided by the pure rules in `terminalPlacement.ts`;
 * this module turns their answer into `createLeafBySplit` or `getLeaf('tab')`.
 */

import type { WorkspaceLeaf, Workspace } from 'obsidian';
import { normalizeTerminalPlacement, normalizeTerminalTab, type AttachMode, type HerdrSettings } from '../settings';
import {
	chooseNoteLeaf,
	decideOpenTarget,
	decidePlacement,
	type NoteLeafCandidate,
} from '../terminalPlacement';
import type { PaneView } from '../native/renderMode';
import { TERMINAL_VIEW_TYPE, TerminalView, parseTerminalState, retargetPaneLeaves, stateMatchesPane } from './terminalView';

/** How long after a terminal tab closes its pane is checked for other tabs. */
export const RELEASE_CHECK_MS = 1000;

export interface TerminalTabsHost {
	workspace(): Workspace;
	/** Read per call: the tab mode, the placement and the default attach mode. */
	settings(): Pick<HerdrSettings, 'terminalTab' | 'terminalPlacement' | 'defaultAttachMode'>;
	/** The endpoint the list is connected to: where a plain open lands. */
	listEndpointId(): string;
	/** A pane's working directory as the list's scope knows it, or '' when it does not. */
	paneCwd(paneId: string): string;
	/** The vault as the list's runtime sees it (PRD S5, M19), since a pane's cwd is that runtime's. */
	runtimeVaultPath(): string;
}

export interface OpenTerminalOptions {
	/**
	 * The pane's working directory, for a caller that knows it before the
	 * scope does: "Start agent here" opens the terminal of a pane the scope
	 * admits only once `pane.agent_detected` and the `pane.list` behind it
	 * have landed, after `agent.start` answers (issue #28).
	 */
	cwd?: string;
	/** The endpoint the pane is on; the list's when absent. A shell tab names its own. */
	endpointId?: string;
	/** The surface to show, else the view's own default. */
	view?: PaneView;
}

export class TerminalTabs {
	/** The tab moves asked so far, settled or not: the next waits on them ({@link retarget}). */
	private moving: Promise<void> = Promise.resolve();

	constructor(private readonly host: TerminalTabsHost) {}

	/**
	 * Opens the terminal view for a pane (PRD M13, issues #28 and #38).
	 *
	 * One view per pane: an existing leaf for the same pane is revealed, so a
	 * second open neither spawns a second bridge process nor carves out another
	 * split. Under the `reuse` tab mode an open terminal for *another* pane is
	 * switched to this one instead — its `setState` restarts the bridge, and
	 * the pane it was showing has its session released by that restart. Only a
	 * genuinely new terminal is placed, beside the note when that note lives
	 * inside the agent's working directory and in a tab otherwise.
	 *
	 * A terminal pinned to another endpoint with the same pane id is neither
	 * revealed nor switched by a plain open, only by the reuse mode, which is
	 * an explicit choice to point the one terminal tab at whatever was clicked.
	 */
	async open(paneId: string, options: OpenTerminalOptions = {}): Promise<void> {
		const workspace = this.host.workspace();
		const settings = this.host.settings();
		const endpointId = options.endpointId ?? this.host.listEndpointId();
		const view = options.view;
		const existing = this.find(paneId, endpointId);
		const open = workspace.getLeavesOfType(TERMINAL_VIEW_TYPE);
		const target = decideOpenTarget({
			mode: normalizeTerminalTab(settings.terminalTab),
			hasPaneLeaf: existing !== null,
			hasAnyLeaf: open.length > 0,
		});

		let leaf = existing;
		if (target === 'switch') {
			// The terminal the user is looking at, else the first loaded one.
			// A deferred leaf is never switched: Obsidian would have to load its
			// view first, and the tab the user last used is the one they expect
			// to change (seen live: the first leaf in layout order was a
			// deferred, restored tab, and the switch landed nowhere useful).
			const active = workspace.getActiveViewOfType(TerminalView)?.leaf;
			const reused =
				(active && open.includes(active) && !active.isDeferred ? active : undefined) ??
				open.find((candidate) => !candidate.isDeferred) ??
				open.at(0);
			if (reused) {
				await reused.setViewState({
					type: TERMINAL_VIEW_TYPE,
					active: true,
					// The mode this view is in, off its persisted state rather than
					// `leaf.view` (PRD N1), so a manual switch to observe survives.
					state: {
						paneId,
						mode: parseTerminalState(reused.getViewState().state)?.mode ?? settings.defaultAttachMode,
						endpointId,
						...(view ? { view } : {}),
					},
				});
				leaf = reused;
			}
		}
		if (!leaf) {
			leaf = this.leafForNew(paneId, options.cwd);
			await leaf.setViewState({
				type: TERMINAL_VIEW_TYPE,
				active: true,
				state: { paneId, mode: settings.defaultAttachMode satisfies AttachMode, endpointId, ...(view ? { view } : {}) },
			});
		}
		await workspace.revealLeaf(leaf);
	}

	/** True when a terminal tab shows this pane on this endpoint (it mutes notifications, PRD M12). */
	isOpen(paneId: string, endpointId: string): boolean {
		return this.find(paneId, endpointId) !== null;
	}

	/**
	 * Detaches every terminal tab open for this pane on this endpoint (issue
	 * #66). The endpoint is the caller's, captured before the close it follows,
	 * not the list's as it is now (PR #89).
	 */
	detach(paneId: string, endpointId: string): void {
		for (const leaf of this.showing(paneId, endpointId)) leaf.detach();
	}

	/**
	 * Moves every tab on `from` to `to` on this endpoint, and to `view` when
	 * given: a controlled agent's view switch moves its session to a new
	 * address (ADR-0021). Settles once every tab has its new state
	 * ({@link retargetPaneLeaves}).
	 *
	 * Moves run one after another, in the order asked: a tab takes its new
	 * address only once its view's `setState` ran, so a second move asked
	 * before the first landed (a managed agent's TUI → App Server → new TUI,
	 * spec 0.12.0, §7 rule 8) would find no tab on its `from` and leave the
	 * tab on the middle address.
	 */
	retarget(from: string, to: string, endpointId: string, view?: PaneView): Promise<void> {
		const run = this.moving.then(() => retargetPaneLeaves(this.host.workspace(), from, to, endpointId, view));
		this.moving = run.catch(() => undefined);
		return run;
	}

	/**
	 * Runs `then` a moment from now if no tab shows this pane on this endpoint
	 * by then: a closed leaf has left the workspace, and a tab moved to another
	 * window has opened its view again there.
	 */
	whenUnshown(paneId: string, endpointId: string, then: () => void): void {
		window.setTimeout(() => {
			if (this.showing(paneId, endpointId).length === 0) then();
		}, RELEASE_CHECK_MS);
	}

	/**
	 * Every loaded terminal view, for a fan-out (a setting changed). Deferred
	 * leaves are skipped: they read every setting when they mount.
	 */
	each(visit: (view: TerminalView) => void): void {
		for (const leaf of this.host.workspace().getLeavesOfType(TERMINAL_VIEW_TYPE)) {
			const view = leaf.view;
			if (view instanceof TerminalView) visit(view);
		}
	}

	/**
	 * The loaded views showing this pane natively right now, for the table of
	 * contents (#119): two tabs can be on one pane (ADR-0003).
	 */
	showingNative(endpointId: string, paneId: string): TerminalView[] {
		const views: TerminalView[] = [];
		this.each((view) => {
			if (view.nativePaneId() === paneId && view.nativeEndpointId() === endpointId) views.push(view);
		});
		return views;
	}

	/** The first leaf showing this pane on this endpoint, if any. */
	private find(paneId: string, endpointId: string): WorkspaceLeaf | null {
		return this.showing(paneId, endpointId).at(0) ?? null;
	}

	private showing(paneId: string, endpointId: string): WorkspaceLeaf[] {
		return this.host
			.workspace()
			.getLeavesOfType(TERMINAL_VIEW_TYPE)
			.filter((leaf) => stateMatchesPane(leaf.getViewState().state, paneId, endpointId));
	}

	/**
	 * The leaf a new terminal view takes (issue #28). The cwd comes from the
	 * scope when it has the pane, from the caller when it does not: an empty
	 * cwd contains no note and so always ended in a tab.
	 */
	private leafForNew(paneId: string, cwd?: string): WorkspaceLeaf {
		const workspace = this.host.workspace();
		const decision = decidePlacement({
			placement: normalizeTerminalPlacement(this.host.settings().terminalPlacement),
			paneCwd: this.host.paneCwd(paneId) || (cwd ?? ''),
			activeFilePath: workspace.getActiveFile()?.path ?? null,
			vaultPath: this.host.runtimeVaultPath(),
		});
		if (decision.kind === 'tab') return workspace.getLeaf('tab');
		const source = this.activeNoteLeaf();
		if (!source) return workspace.getLeaf('tab');
		return workspace.createLeafBySplit(source, 'vertical', decision.before);
	}

	/**
	 * The main-area leaf showing the active file, or null. `getMostRecentLeaf`
	 * rather than the active leaf: the terminal is usually opened from the
	 * agent list, which sits in a sidebar. That leaf is a terminal as often as
	 * a note — attaching in control mode focuses the renderer, which activates
	 * its leaf — so the main area is searched when it is not the note itself;
	 * the choice is {@link chooseNoteLeaf}. The file is read off the persisted
	 * view state, not `leaf.view` (PRD N1).
	 */
	private activeNoteLeaf(): WorkspaceLeaf | null {
		const workspace = this.host.workspace();
		const file = workspace.getActiveFile();
		if (!file) return null;
		const rootLeaves: NoteLeafCandidate<WorkspaceLeaf>[] = [];
		workspace.iterateRootLeaves((leaf) => rootLeaves.push(noteLeafCandidate(leaf)));
		const recent = workspace.getMostRecentLeaf();
		return chooseNoteLeaf({
			activeFilePath: file.path,
			mostRecent: recent ? noteLeafCandidate(recent) : null,
			rootLeaves,
		});
	}
}

/** What a leaf's persisted state says it is showing, for {@link chooseNoteLeaf}. */
function noteLeafCandidate(leaf: WorkspaceLeaf): NoteLeafCandidate<WorkspaceLeaf> {
	const file = leaf.getViewState().state?.file;
	return { leaf, file: typeof file === 'string' ? file : null };
}
