/**
 * Agent list sidebar view (PRD M8, M9, M10, N1, N4; T4).
 *
 * One row per agent pane of the scoped workspace, grouped by herdr tab, by
 * working directory or not at all (issue #20): the harness mark, coloured by the
 * agent's status (issue #34), the agent name, the stripped terminal title, and
 * the cwd relative to the vault. A row carries two one-click actions — open the
 * pane as a terminal view in Obsidian (PRD M13) and focus it in herdr
 * (`pane.focus`, the one source of truth for "seen", PRD M9). The row body gets
 * the first and the icon button the second, and a setting swaps them (issue #21).
 *
 * This file owns DOM and events only. What a row *says* — grouping, ordering,
 * display-name fallbacks, path and status labels — lives in `rowModel.ts`, which
 * is pure and unit tested (issue #16). `render()` asks for `RowGroup[]` and
 * creates elements; it decides nothing and fetches nothing.
 *
 * Rendering discipline (PRD N4): the view never listens to the raw event stream.
 * `WorkspaceScope` already swallows the ~10 `pane.updated` per second that only
 * bump `revision`, so this view re-renders only on its `added` / `changed` /
 * `removed` / `workspaceResolved` events, and even those are coalesced into one
 * repaint per frame.
 *
 * The toolbar above the rows, in the view's `nav-header`, holds three `clickable-icon` buttons (issues #41,
 * #44): the sort and group-by menu, a quick settings menu, and, at the far
 * right, the + that starts the runtime's default agent at the vault root on a
 * left click and opens its agent catalog on a right click (issue #125,
 * `startMenu.ts`). What the two menus contain is `listMenu.ts` and
 * `quickSettings.ts`, both pure and tested; choosing an entry writes the same
 * settings the settings tab writes and repaints every open list. A fourth
 * button switches the runtime the list shows (issue #54, ADR-0004): hidden
 * with one runtime, a toggle to the other with two, a menu of all of them
 * with three or more; `runtimeSwitcher` in `runtimes.ts` decides which. Any
 * switch reconnects; terminals already open stay pinned to the runtime they
 * started on. "Start agent in the vault" is left out for a runtime whose kind
 * cannot start one.
 *
 * What an event on a row *does* is `rowDispatch.ts` (issue #82): click,
 * right-click and keyboard activation all go there, and it decides between
 * opening the terminal, focusing the pane and the row menu with pin, rename
 * and close (issue #35). This file binds the three delegated listeners and
 * implements the host the dispatcher acts through — the `Menu`, the two
 * modals from `modals.ts`, and the host's calls — so no decision is taken
 * here and the dispatcher is testable without a view.
 *
 * The view reaches the plugin only through `AgentListHost`
 * (`agentListHost.ts`): what to draw is its `state()`, decided by the pure
 * `agentListState.ts`; following the scope is its `subscribe()`; the row
 * effects that reach the runtime, and their refusals off the list's
 * endpoint, are its `rows`.
 *
 * Guidelines followed here: no `innerHTML` (everything via `createEl`), no inline
 * styles (see `styles.css`), one delegated `registerDomEvent` instead of a
 * listener per row, and no stored view reference anywhere else — `main.ts` finds
 * this view with `getLeavesOfType`.
 */

import { showSectionedMenu } from './sectionedMenu';
import { ItemView, Menu, Notice, setIcon, setTooltip, type WorkspaceLeaf } from 'obsidian';
import { offersPhoneAccess, runtimeSwitcher } from '../runtimes';
import { ConfirmModal, PromptModal } from './modals';
import type { RowMenuItem } from './rowMenu';
import { RowDispatcher, type PaneRef, type RowDispatchHost } from './rowDispatch';
import { iconForKind, isKindIcon, kindStatusLabel } from './kindIcons';
import { SECTION_LABEL, listMenuItems, type ListMenuItem } from './listMenu';
import { rowActions, type RowGroup, type RowModel } from './rowModel';
import { quickSettingsItems, type QuickSettingsItem } from './quickSettings';
import { startButtonLabel, startMenuItems } from './startMenu';
import { getStartedActionOf, renderGetStartedCard } from '../getStarted/card';
import type { AgentListHost } from './agentListHost';
import { rowKey } from './agentListState';

export const AGENT_LIST_VIEW_TYPE = 'herdr-agents';

export class AgentListView extends ItemView {
	private readonly host: AgentListHost;
	private listEl: HTMLElement | null = null;
	/** The runtime switcher (issue #54, ADR-0004); null until the toolbar is built. */
	/** "Phone access", shown while the active runtime is herdr-core. */
	private phoneButtonEl: HTMLElement | null = null;
	private endpointToggleEl: HTMLElement | null = null;
	/** "Start agent in the vault", hidden for a kind that cannot start one. */
	private startButtonEl: HTMLElement | null = null;
	private pendingRender = 0;
	/** Ends `host.subscribe`: the scope, its labels and their replacement. */
	private unsubscribe: (() => void) | null = null;
	/** Turns an event on a row into an effect (issue #82). */
	private readonly rows: RowDispatcher<MouseEvent>;
	/**
	 * Rows taken out ahead of the runtime's answer (a close in flight), by
	 * endpoint and pane; one comes back if the runtime refuses.
	 */
	private readonly hiddenRows = new Set<string>();
	/** Cached rows clicked before the connection was live, drawn as waiting. */
	private readonly waitingRows = new Set<string>();

	constructor(leaf: WorkspaceLeaf, host: AgentListHost) {
		super(leaf);
		this.host = host;
		this.rows = new RowDispatcher<MouseEvent>(this.rowDispatchHost());
	}

	getViewType(): string {
		return AGENT_LIST_VIEW_TYPE;
	}

	getDisplayText(): string {
		return 'Gjetr agents';
	}

	override getIcon(): string {
		return 'bot';
	}

	protected override async onOpen(): Promise<void> {
		const container = this.contentEl;
		container.empty();
		container.addClass('herdr-agent-list');
		this.renderToolbar(container);
		this.listEl = container.createDiv({ cls: 'herdr-agent-list-body' });

		// One delegated listener beats one per row: rows are rebuilt on every
		// scope event, and per-row registrations would pile up on the component.
		this.registerDomEvent(container, 'click', (event) => this.rows.click(event));
		this.registerDomEvent(container, 'keydown', (event) => this.rows.keyDown(event));
		this.registerDomEvent(container, 'contextmenu', (event) => this.rows.contextMenu(event));
		// The "Get started" card's buttons (ADR-0008), delegated like the rows.
		this.registerDomEvent(container, 'click', (event) => {
			const action = getStartedActionOf(event.target);
			if (action) this.host.getStartedAction(action);
		});

		// A rebind draws at once; a scope or label event asks for a frame.
		this.unsubscribe = this.host.subscribe({
			rebound: () => this.render(),
			changed: () => this.scheduleRender(),
		});
		this.register(() => this.unbind());
		this.register(() => {
			if (this.pendingRender) this.containerEl.win.cancelAnimationFrame(this.pendingRender);
			this.pendingRender = 0;
		});
	}

	/**
	 * The row of controls above the rows (issues #41, #44): sort and group, start
	 * an agent at the vault root, and the quick settings menu. Built once in
	 * `onOpen`, outside `listEl`, so a repaint never touches it.
	 *
	 * Above the list, in Obsidian's own `nav-header` like the file explorer's
	 * and bookmarks' buttons, so it stays put however many rows there are. It
	 * sat under the rows once and moved with every agent added or removed.
	 */
	private renderToolbar(container: HTMLElement): void {
		const header = container.createDiv({ cls: 'nav-header herdr-list-toolbar' });
		const bar = header.createDiv({ cls: 'nav-buttons-container' });
		// Leftmost, apart from the three menu buttons: it changes what the whole
		// list shows rather than how. Hidden while there is one runtime.
		this.endpointToggleEl = this.toolbarButton(bar, 'laptop', 'Switch runtime', (event) => {
			this.switchRuntime(event);
		});
		this.endpointToggleEl.addClass('herdr-endpoint-toggle');
		// Beside it: reaching these agents from a phone (spec-relay-daemon),
		// where people find it rather than in the command palette.
		this.phoneButtonEl = this.toolbarButton(bar, 'smartphone', 'Phone access', () => {
			this.host.openPhoneAccess();
		});
		this.updateEndpointToggle();
		this.toolbarButton(bar, 'arrow-down-up', 'Sort and group', (event) =>
			this.openListMenu(event),
		);
		this.toolbarButton(bar, 'settings-2', 'Quick settings', (event) =>
			this.openQuickSettings(event),
		);
		// Far right (issue #125): a left click starts the runtime's default
		// agent at the vault root, through the same flow as the folder menu
		// (it honours the share-a-tab setting, issue #29, and reports its own
		// failures); a right click lists the runtime's agent catalog.
		const start = this.toolbarButton(bar, 'plus', 'Start agent in the vault', () => {
			this.host.startAgent();
		});
		start.addClass('herdr-start-agent-button');
		this.registerDomEvent(start, 'contextmenu', (event) => {
			// Ours, not the row menu's delegated listener on the container.
			event.preventDefault();
			event.stopPropagation();
			void this.openStartMenu(event);
		});
		this.startButtonEl = start;
		this.updateEndpointToggle();
	}

	/**
	 * The + button's catalog menu (issue #125), once the runtime's probe has
	 * landed: every agent CLI the runtime can start, the default checked, the
	 * ones it cannot greyed with the reason.
	 */
	private async openStartMenu(event: MouseEvent): Promise<void> {
		// Where the menu opens is read before the await: the event's
		// `currentTarget` is null once its dispatch is over. The context-menu
		// key reports no pointer, so the menu opens under the button then.
		const keyboard = event.clientX === 0 && event.clientY === 0;
		const rect = keyboard ? this.startButtonEl?.getBoundingClientRect() : null;
		const position = rect ? { x: rect.left, y: rect.bottom } : { x: event.clientX, y: event.clientY };
		const catalog = await this.host.catalog();
		const menu = new Menu();
		for (const item of startMenuItems(catalog)) {
			menu.addItem((entry) => {
				entry.setTitle(item.title).setIcon(item.icon).setChecked(item.checked).setDisabled(item.disabled);
				const launch = item.launch;
				if (launch) {
					entry.onClick(() => this.host.startAgent(launch));
				}
			});
		}
		menu.showAtPosition(position);
		this.updateStartButtonLabel();
	}

	/**
	 * The + tooltip names the default once the catalog knows it. From the
	 * cache only: a probe that lands repaints the list, which calls this.
	 */
	private updateStartButtonLabel(): void {
		const el = this.startButtonEl;
		if (!el) return;
		setTooltip(el, startButtonLabel(this.host.cachedCatalog()));
	}

	/** One `clickable-icon` button in the toolbar, labelled for pointer and reader. */
	private toolbarButton(
		bar: HTMLElement,
		icon: string,
		label: string,
		onClick: (event: MouseEvent) => void,
	): HTMLElement {
		const button = bar.createEl('button', {
			cls: 'clickable-icon nav-action-button herdr-list-menu-button',
			attr: { type: 'button' },
		});
		setIcon(button, icon);
		setTooltip(button, label);
		button.setAttribute('aria-label', label);
		this.registerDomEvent(button, 'click', onClick);
		return button;
	}

	/**
	 * The runtime switch (issue #54, ADR-0004). With two runtimes a click goes
	 * to the other one, without the debounce a typed field needs; with three or
	 * more it opens a menu of all of them, the active one checked. Open
	 * terminals are left alone; each stays pinned to its runtime.
	 */
	private switchRuntime(event: MouseEvent): void {
		const switcher = runtimeSwitcher(this.host.settings());
		if (switcher.mode === 'toggle' && switcher.next) {
			this.host.switchRuntime(switcher.next.id);
			return;
		}
		if (switcher.mode !== 'menu') return;
		const menu = new Menu();
		for (const entry of switcher.entries) {
			menu.addItem((item) =>
				item
					.setTitle(entry.name)
					.setChecked(entry.checked)
					.onClick(() => this.host.switchRuntime(entry.id)),
			);
		}
		menu.showAtMouseEvent(event);
	}

	/**
	 * Icon, label, pressed state and visibility of the switcher, and whether
	 * the start button applies, from the registry and kind as they are now.
	 */
	private updateEndpointToggle(): void {
		const start = this.startButtonEl;
		if (start) {
			start.toggleClass('herdr-hidden', !this.host.capabilities().startAgent);
			this.updateStartButtonLabel();
		}
		const settings = this.host.settings();
		// Phone access is a herdr-core runtime's: the relay runs beside hc.
		const active = settings.runtimes.find((runtime) => runtime.id === settings.activeRuntime);
		this.phoneButtonEl?.toggleClass('herdr-hidden', !active || !offersPhoneAccess(active));
		const el = this.endpointToggleEl;
		if (!el) return;
		const switcher = runtimeSwitcher(settings);
		el.toggleClass('herdr-hidden', switcher.mode === 'hidden');
		el.toggleClass('is-active', switcher.remote);
		setIcon(el, switcher.icon);
		setTooltip(el, switcher.label);
		el.setAttribute('aria-label', switcher.label);
	}

	/**
	 * The quick settings menu (issue #44): the handful of choices that change how
	 * the list and its terminals behave, one click from the list instead of a
	 * window away. The settings tab still explains them and owns everything else.
	 */
	private openQuickSettings(event: MouseEvent): void {
		showSectionedMenu(event, quickSettingsItems(this.host.settings()), (section) => section, (item) => void this.applyQuickSetting(item));
	}

	/** Writes one quick setting, saves it, and lets its owner react. */
	private async applyQuickSetting(item: QuickSettingsItem): Promise<void> {
		await this.host.changeSettings((settings) => item.apply(settings), item.effect);
	}

	/**
	 * Opens the sort and group-by menu at the pointer. Enter on the button counts:
	 * the browser turns it into a click, and the menu then takes the keyboard.
	 */
	private openListMenu(event: MouseEvent): void {
		showSectionedMenu(event, listMenuItems(this.host.settings()), (section) => SECTION_LABEL[section], (item) => void this.applyMenuChoice(item));
	}

	/**
	 * Writes one menu choice: the same settings the settings tab writes, saved the
	 * same way, and then every open list repaints — this one included, which is
	 * why it goes through the host rather than calling `refresh()` here.
	 */
	private async applyMenuChoice(item: ListMenuItem): Promise<void> {
		await this.host.changeSettings((settings) => item.apply(settings));
	}

	protected override async onClose(): Promise<void> {
		this.unbind();
		this.listEl = null;
		this.contentEl.empty();
	}

	/** Stops following the scope; once, whichever of close and unload comes first. */
	private unbind(): void {
		const off = this.unsubscribe;
		this.unsubscribe = null;
		off?.();
	}

	/**
	 * Repaints on the next frame. Called by the plugin when a setting the row
	 * model reads has changed (issue #20); the render path re-reads the settings
	 * itself, so nothing has to be passed in.
	 */
	refresh(): void {
		this.scheduleRender();
	}

	/**
	 * Coalesces a burst of scope events into one repaint per animation frame, on
	 * the window this view lives in so a popout sidebar still gets frames.
	 */
	private scheduleRender(): void {
		if (this.pendingRender) return;
		this.pendingRender = this.containerEl.win.requestAnimationFrame(() => {
			this.pendingRender = 0;
			this.render();
		});
	}

	/**
	 * Rebuilds the rows. Cheap: a scoped workspace holds tens of panes, not
	 * thousands, and this does no I/O — no request may be started from here, or a
	 * missing answer becomes a repaint loop. What to draw is the host's
	 * `state()`; this only creates elements.
	 */
	private render(): void {
		const list = this.listEl;
		if (!list) return;
		list.empty();
		// Runtimes may have been added, renamed or switched since the toolbar was
		// built, from the settings tab or the palette.
		this.updateEndpointToggle();

		const state = this.host.state(this.hiddenRows);
		switch (state.kind) {
			case 'get-started':
				// No runtime connects: a guided start instead of a dead end (ADR-0008).
				// The first card scans for the binaries once; only "Check again" rescans.
				renderGetStartedCard(list, state.model, state.reason);
				this.host.getStartedShown();
				return;
			case 'connecting': {
				// Last time's rows, drawn as not yet live, under a line that says so.
				list.createDiv({ cls: ['herdr-empty', 'herdr-list-connecting'], text: state.text });
				if (state.groups.length === 0) return;
				const body = list.createDiv({ cls: 'herdr-agent-list-cached' });
				for (const group of state.groups) this.renderGroup(body, group, state.endpointId);
				return;
			}
			case 'empty':
				list.createDiv({ cls: 'herdr-empty', text: state.text });
				return;
			case 'rows':
				for (const group of state.groups) this.renderGroup(list, group, state.endpointId);
				return;
		}
	}

	private renderGroup(parent: HTMLElement, group: RowGroup, endpointId: string): void {
		const groupEl = parent.createDiv({ cls: 'herdr-tab-group' });
		// An empty label is grouping "none": one group, no header at all.
		if (group.label) {
			const label = groupEl.createDiv({ cls: 'herdr-tab-label', text: group.label });
			// An abridged folder heading (issue #46) keeps the full path within reach.
			if (group.tooltip) {
				setTooltip(label, group.tooltip);
				label.setAttribute('aria-label', group.tooltip);
			}
		}
		for (const row of group.rows) this.renderRow(groupEl, row, endpointId);
	}

	private renderRow(parent: HTMLElement, model: RowModel, endpointId: string): void {
		const rowClasses = ['herdr-agent-row'];
		if (model.focused) rowClasses.push('is-focused');
		if (model.pinned) rowClasses.push('is-pinned');
		// A stored session with no process (ADR-0007): drawn quieter, opened alike.
		if (model.status === 'stopped') rowClasses.push('is-stopped');
		if (this.waitingRows.has(rowKey(endpointId, model.paneId))) rowClasses.push('is-waiting');
		const row = parent.createDiv({ cls: rowClasses });
		row.dataset.paneId = model.paneId;
		row.tabIndex = 0;
		row.setAttribute('role', 'button');

		// The harness mark (issue #19), which since issue #34 also carries the
		// status: the `herdr-status-*` class colours the mark itself, so the row
		// needs no separate dot. Registered marks are fill-based and need the
		// modifier class; the Lucide fallback keeps its stroke, so it must not get
		// it (see `styles.css`). Colour is not a label, so the accessible name says
		// both halves — "Claude, blocked".
		const icon = iconForKind(model.kind);
		const iconLabel = kindStatusLabel(model.kind, model.statusLabel);
		const kindClasses = ['herdr-agent-kind', `herdr-status-${model.status}`];
		if (isKindIcon(icon)) kindClasses.push('mod-brand');
		const kindEl = row.createSpan({ cls: kindClasses });
		setIcon(kindEl, icon);
		setTooltip(kindEl, iconLabel);
		kindEl.setAttribute('aria-label', iconLabel);

		const text = row.createDiv({ cls: 'herdr-agent-text' });
		const line = text.createDiv({ cls: 'herdr-agent-line' });
		// The row reads mark, countdown, name (issue #40). The badge comes first
		// because it is fixed width and the name is not: after the name it was the
		// part a long title pushed out of the row, under the action button.
		for (const badge of model.badges) {
			line.createSpan({ cls: `herdr-agent-badge mod-${badge.tone}`, text: badge.text });
		}
		line.createSpan({ cls: 'herdr-agent-name', text: model.displayName });
		if (model.title) line.createSpan({ cls: 'herdr-agent-title', text: model.title });
		// The pin marker (issue #35) sits after the name, where it reads as a
		// property of the row and not as one more badge in the countdown slot.
		if (model.pinned) {
			const pin = line.createSpan({ cls: 'herdr-agent-pin' });
			setIcon(pin, 'pin');
			setTooltip(pin, 'Pinned');
			pin.setAttribute('aria-label', 'Pinned');
		}
		if (model.pathLabel) {
			const cwd = text.createDiv({ cls: 'herdr-agent-cwd', text: model.pathLabel });
			// Only set when the label was cut short (issue #46); otherwise the
			// tooltip would repeat what the row already says.
			if (model.pathTooltip) {
				setTooltip(cwd, model.pathTooltip);
				cwd.setAttribute('aria-label', model.pathTooltip);
			}
		}

		// The row body and the button hold one action each, and which is which is
		// a setting (issue #21). The button is drawn on every row but only shown on
		// hover or focus (issue #42), which is `styles.css` alone: it stays in the
		// tab order and in the layout, so nothing here changes with the pointer.
		// The button records its own action in the dataset,
		// so a click is dispatched by what was drawn — and promised in the tooltip
		// — rather than by a setting that may have changed since the last repaint.
		const canFocus = this.host.capabilities().focus;
		const actions = rowActions(this.host.settings().agentListRowClick, canFocus);
		// Without focus there is no other half of the pair to put on a button.
		if (!canFocus) return;
		const button = row.createEl('button', {
			cls: 'clickable-icon herdr-row-action',
			attr: { type: 'button' },
		});
		button.dataset.herdrAction = actions.button;
		setIcon(button, actions.buttonIcon);
		setTooltip(button, actions.buttonLabel);
		button.setAttribute('aria-label', actions.buttonLabel);
	}

	/**
	 * The seam the row dispatcher acts through (issue #82): the host's rows,
	 * which reach the runtime and refuse a ref from another endpoint, and the
	 * `Menu`, the two modals and the rows this view hides or marks waiting.
	 */
	private rowDispatchHost(): RowDispatchHost<MouseEvent> {
		const rows = this.host.rows;
		return {
			...rows,
			setRowHidden: (ref, hidden) => {
				const key = rowKey(ref.endpointId, ref.paneId);
				if (hidden) this.hiddenRows.add(key);
				else this.hiddenRows.delete(key);
				this.scheduleRender();
			},
			openTerminal: (ref) => {
				// A row painted from the cache: wait for the connection, then open
				// it if the runtime still has it.
				if (rows.open(ref) === 'not live') void this.openCachedRow(ref);
			},
			showRowMenu: (event, items, choose) => this.showRowMenu(event, items, choose),
			promptRename: (text) => new PromptModal(this.app, text).ask(),
			// The one confirmation in the list, and it destroys a pane.
			confirmClose: (text) => new ConfirmModal(this.app, { ...text, warning: true }).ask(),
			notice: (message) => {
				new Notice(message);
			},
		};
	}

	/** Opens a row drawn from the cache once its runtime is live. */
	private async openCachedRow(ref: PaneRef): Promise<void> {
		const key = rowKey(ref.endpointId, ref.paneId);
		if (this.waitingRows.has(key)) return;
		this.waitingRows.add(key);
		this.scheduleRender();
		try {
			await this.host.rows.openWhenLive(ref);
		} finally {
			this.waitingRows.delete(key);
			this.scheduleRender();
		}
	}

	/** Draws the row menu at the pointer; what it holds is `rowMenu.ts`. */
	private showRowMenu(
		event: MouseEvent,
		items: RowMenuItem[],
		choose: (item: RowMenuItem) => void,
	): void {
		const menu = new Menu();
		for (const item of items) {
			if (item.separatorBefore) menu.addSeparator();
			menu.addItem((entry) => {
				entry
					.setTitle(item.label)
					.setIcon(item.icon)
					.onClick(() => choose(item));
				if (item.warning) entry.setWarning(true);
			});
		}
		menu.showAtMouseEvent(event);
	}
}
