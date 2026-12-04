/**
 * The agent sheet (ADR-0013): the agent list in mobile mode, a sheet that
 * slides up from the bottom over whatever is on screen and closes again.
 *
 * A `Modal` and not a `Menu`: a menu is rows of title and icon only, and the
 * list needs status, grouping and room to grow. `styles.css` pins the modal to
 * the bottom edge on mobile.
 *
 * The rows say what the desktop list's rows say, built by the same row model
 * (`./sheetModel.ts`): the harness mark in the status colour, the cache
 * countdown, the name and the pin, and under them the terminal title and the
 * folder, grouped and sorted as the desktop list is. The state is also
 * written out at the right, since a phone has no tooltip to tell the colours
 * apart. A tap opens the agent; a long press opens the row menu
 * (`./longPress.ts`).
 */
import { Menu, Modal, Setting, addIcon, setIcon, type App } from 'obsidian';
import type { PaneState } from '../herdr/scope';
import { iconForKind, isKindIcon, kindStatusLabel, registerKindIcons } from '../views/kindIcons';
import { SECTION_LABEL } from '../views/listMenu';
import type { RowGroup, RowModel } from '../views/rowModel';
import { bindLongPress } from './longPress';
import { renderConnectionSettings, renderPhoneSettings, type PhoneSettingsHost } from './settingsPage';
import { renderVoiceSettings, type VoiceSettingsHost } from '../voice/settings';
import { NO_VAULT_FOLDER_REASON, sheetGroups, sheetListMenu, type SheetListOptions } from './sheetModel';

const ROW_SELECTOR = '.herdr-agent-sheet-row';
const NEW_SELECTOR = '.herdr-agent-sheet-new-button';

/**
 * The relay this device knows for the runtime (spec-relay-daemon, section 6):
 * paired (keys on this device), revoked (keys deleted on 4002), or none.
 * Only a paired relay is dialled.
 */
export type SheetRelay =
	| { mode: 'paired'; hostLabel: string; deviceName: string; pairedAt: string; warning: string | null }
	| { mode: 'revoked'; hostLabel: string; deviceName: string }
	| { mode: 'none' };


/** What the sheet shows, read fresh at every render. */
export interface AgentSheetModel {
	/** The runtime's display name. */
	runtimeName: string;
	/** The runtimes this device can reach, for the switch; one or none means no switch is shown. */
	runtimes: { id: string; name: string }[];
	activeRuntime: string;
	/** The relay this device knows for the runtime. */
	relay: SheetRelay;
	/** The status line says the relay refused this phone's key: offer a new pairing. */
	pairAgain: boolean;
	/** One line on the connection: "Connected", "Connecting…", or what went wrong. */
	status: string;
	connected: boolean;
	agents: PaneState[];
	/**
	 * The rows are the ones this phone saw last time, while the connection
	 * is not live yet: drawn dimmed, and a tap waits for the connection.
	 */
	cached?: boolean;
	/** Rows from last time tapped before the connection was live, by pane id. */
	waiting?: ReadonlySet<string>;
	/** herdr-app tab id to name, for grouping by tab. */
	tabLabels: ReadonlyMap<string, string>;
	/** The vault's root on the host, for vault-relative folders; empty shortens them. */
	vaultPath: string;
	/** How the rows are grouped and sorted on this device. */
	listOptions: SheetListOptions;
	/** When an agent's status last changed, as the core's snapshot said; for the "recent" order. */
	statusMs(paneId: string): number | undefined;
	/**
	 * The vault folder on the host this device keeps, for a runtime that names
	 * none; null when the runtime names one and the form does not ask.
	 */
	vaultFolder: string | null;
	/** What the agents' folders suggest the vault folder is; empty when nothing does. */
	vaultGuess: string;
	/** Why "New agent" cannot start now, or null. */
	startIssue: string | null;
}

export interface AgentSheetHost {
	/** Stores the vault folder on the host on this device and connects again. */
	setVaultFolder(folder: string): void;
	/** Starts the runtime's default agent at the vault root, and opens it. */
	startAgent(): void;
	/** The runtime's agent catalog as a menu at a point on screen. */
	showStartMenu(at: { x: number; y: number }, closeSheet: () => void): void;
	model(): AgentSheetModel;
	/** The field to paste a pairing link into. */
	pastePairLink(): void;
	/** The phone's camera app for the pairing code; must run inside the tap. */
	scanPairingCode(): void;
	/** A new pairing after the relay refused this phone; says why. */
	pairAgain(): void;
	/** Deletes this device's keys for the runtime's relay. */
	forgetRelay(): void;
	/** Makes another runtime this device's active one and connects to it. */
	setRuntime(id: string): void;
	/** Opens an agent's session in the main area. */
	openAgent(paneId: string): void;
	/** Opens a row's menu at a point on screen; `closeSheet` for an entry that opens the agent. */
	showRowMenu(paneId: string, at: { x: number; y: number }, closeSheet: () => void): void;
	/** Stores how this device groups and sorts the rows. */
	setListOptions(options: SheetListOptions): void;
	/** Calls back when the model changed; returns the unsubscribe. */
	onChange(listener: () => void): () => void;
	/** The sheet closed, by the user or by the plugin's unload. */
	onClosed?(): void;
	/** "This phone" on the settings page behind the gear (ADR-0015); absent, the page has only the connection. */
	phoneSettings?: PhoneSettingsHost;
	/** The voice profiles on the same page (#193); absent or null, no voice section. */
	voiceSettings?(): Omit<VoiceSettingsHost, 'rerender'> | null;
}

/** Registered once per load; `addIcon` is global and idempotent. */
let kindIconsRegistered = false;

/**
 * The agent list itself: "New agent", the status line, the rows, the
 * pairing screen and the settings page behind the gear. Drawn into the
 * sheet on a phone ({@link AgentSheet}) and into the left sidebar on a
 * tablet (`./agentListPane.ts`); `dismiss` is what a pick does to what it is
 * in: the sheet closes, the sidebar stays.
 */
export class AgentListBody {
	private unsubscribe: (() => void) | null = null;
	private unbindPress: (() => void) | null = null;
	/** True while the settings page is shown, so a live update does not wipe what is being typed. */
	private editingSettings = false;

	constructor(
		private readonly host: AgentSheetHost,
		private readonly contentEl: HTMLElement,
		private readonly dismiss: () => void,
	) {}

	/** Draws the list and keeps it current until {@link detach}. */
	attach(): void {
		if (!kindIconsRegistered) {
			registerKindIcons(addIcon);
			kindIconsRegistered = true;
		}
		// Bound once on the content, which outlives every render of the rows.
		this.unbindPress = bindLongPress(this.contentEl, {
			selector: `${ROW_SELECTOR}, ${NEW_SELECTOR}`,
			timers: {
				set: (callback, ms) => window.setTimeout(callback, ms),
				clear: (handle) => window.clearTimeout(handle),
				now: () => Date.now(),
			},
			onLongPress: (target, at) => {
				const el = target as HTMLElement;
				// A long press on "New agent" is the catalog, as the desktop +'s right click.
				if (el.matches(NEW_SELECTOR)) {
					if (!(el as HTMLButtonElement).disabled) this.host.showStartMenu(at, () => this.dismiss());
					return;
				}
				const paneId = el.dataset.paneId;
				if (paneId) this.host.showRowMenu(paneId, at, () => this.dismiss());
			},
		});
		this.unsubscribe = this.host.onChange(() => {
			if (!this.editingSettings) this.render();
		});
		this.render();
	}

	detach(): void {
		this.unbindPress?.();
		this.unbindPress = null;
		this.unsubscribe?.();
		this.unsubscribe = null;
		this.contentEl.empty();
	}

	private render(): void {
		const model = this.host.model();
		const { contentEl } = this;
		const scrolled = contentEl.querySelector('.herdr-agent-sheet-list')?.scrollTop ?? 0;
		contentEl.empty();

		const reachable = model.relay.mode === 'paired';
		if (this.editingSettings) {
			this.renderSettingsPage(model, reachable);
			return;
		}
		if (!reachable) {
			// Revoked, the warning below says it at more length than the status line.
			this.renderStatus(model, false, model.relay.mode !== 'revoked');
			this.renderPairing(model);
			return;
		}

		this.renderNewAgent(model);
		this.renderStatus(model, true);

		if (model.agents.length === 0 && model.connected) {
			contentEl.createDiv({ cls: 'herdr-agent-sheet-empty', text: 'No agents are running here.' });
		}
		const list = contentEl.createDiv({ cls: ['herdr-agent-sheet-list', ...(model.cached ? ['is-cached'] : [])] });
		const groups = sheetGroups({
			agents: model.agents,
			tabLabels: model.tabLabels,
			vaultPath: model.vaultPath,
			options: model.listOptions,
			statusMs: (paneId) => model.statusMs(paneId),
		});
		for (const group of groups) this.renderGroup(list, group, model.waiting);
		// A live update rebuilds the rows; the reader keeps their place.
		list.scrollTop = scrolled;
	}

	/**
	 * The line under "New agent": the runtime, which is the switch to another
	 * when this device can reach more than one, then how the connection is.
	 * With the list, also "Pair again"; above the
	 * connection form, only the runtime and the status, so the form says
	 * whose connection it is.
	 */
	private renderStatus(model: AgentSheetModel, withList: boolean, withStatus = true): void {
		const head = this.contentEl.createDiv({ cls: 'herdr-agent-sheet-head' });
		const line = head.createDiv({ cls: 'herdr-agent-sheet-status-line' });
		if (model.runtimes.length > 1) {
			const runtime = line.createEl('button', {
				cls: 'herdr-agent-sheet-runtime mod-switch',
				attr: { type: 'button', 'aria-label': 'Switch runtime' },
			});
			runtime.createSpan({ text: model.runtimeName });
			setIcon(runtime.createSpan({ cls: 'herdr-agent-sheet-runtime-chevron' }), 'chevron-down');
			runtime.addEventListener('click', () => this.showRuntimeMenu(runtime, model));
		} else {
			line.createSpan({ cls: 'herdr-agent-sheet-runtime', text: model.runtimeName });
		}
		if (withStatus) line.createSpan({ cls: 'herdr-agent-sheet-status', text: model.status });
		if (!withList) return;
		if (model.pairAgain) {
			const pair = head.createEl('button', { cls: 'mod-cta herdr-agent-sheet-pair-again', text: 'Pair again' });
			pair.addEventListener('click', () => {
				this.dismiss();
				this.host.pairAgain();
			});
		}
	}

	/** The runtimes this device can reach, the active one checked. */
	private showRuntimeMenu(target: HTMLElement, model: AgentSheetModel): void {
		const menu = new Menu();
		for (const runtime of model.runtimes) {
			menu.addItem((item) =>
				item
					.setTitle(runtime.name)
					.setChecked(runtime.id === model.activeRuntime)
					.onClick(() => {
						if (runtime.id !== model.activeRuntime) this.host.setRuntime(runtime.id);
					}),
			);
		}
		const box = target.getBoundingClientRect();
		menu.showAtPosition({ x: box.left, y: box.bottom });
	}

	private renderGroup(parent: HTMLElement, group: RowGroup, waiting?: ReadonlySet<string>): void {
		// An empty label is grouping "none", or agents in no herdr-app tab: no header.
		if (group.label) {
			const label = parent.createDiv({ cls: 'herdr-agent-sheet-group', text: group.label });
			if (group.tooltip) label.setAttribute('aria-label', group.tooltip);
		}
		for (const row of group.rows) this.renderRow(parent, row, waiting?.has(row.paneId) === true);
	}

	/**
	 * One agent in two lines, for a screen about 400 px wide: the mark, the
	 * countdown, the name and the pin, with the state at the right; under it
	 * the terminal title and the folder, cut short rather than wrapped.
	 */
	private renderRow(parent: HTMLElement, model: RowModel, waiting: boolean): void {
		const classes = ['herdr-agent-sheet-row'];
		if (model.pinned) classes.push('is-pinned');
		if (model.status === 'stopped') classes.push('is-stopped');
		// Tapped before the connection was live: it opens once it is.
		if (waiting) classes.push('is-waiting');
		const row = parent.createDiv({ cls: classes, attr: { role: 'button', tabindex: '0' } });
		row.dataset.paneId = model.paneId;

		const icon = iconForKind(model.kind);
		const kindClasses = ['herdr-agent-kind', 'herdr-agent-sheet-kind', `herdr-status-${model.status}`];
		if (isKindIcon(icon)) kindClasses.push('mod-brand');
		const kindEl = row.createSpan({
			cls: kindClasses,
			attr: { 'aria-label': kindStatusLabel(model.kind, model.statusLabel) },
		});
		setIcon(kindEl, icon);

		const text = row.createDiv({ cls: 'herdr-agent-sheet-text' });
		const line = text.createDiv({ cls: 'herdr-agent-sheet-line' });
		for (const badge of model.badges) {
			line.createSpan({ cls: `herdr-agent-badge mod-${badge.tone}`, text: badge.text });
		}
		line.createSpan({ cls: 'herdr-agent-sheet-name', text: model.displayName });
		if (model.pinned) {
			const pin = line.createSpan({ cls: 'herdr-agent-pin', attr: { 'aria-label': 'Pinned' } });
			setIcon(pin, 'pin');
		}
		if (model.title || model.pathLabel) {
			const where = text.createDiv({ cls: 'herdr-agent-sheet-where' });
			if (model.title) where.createSpan({ cls: 'herdr-agent-sheet-title', text: model.title });
			if (model.pathLabel) where.createSpan({ cls: 'herdr-agent-sheet-path', text: model.pathLabel });
		}
		row.createSpan({
			cls: ['herdr-agent-sheet-state', `herdr-status-${model.status}`],
			text: model.statusLabel,
		});
		row.addEventListener('click', () => {
			this.dismiss();
			this.host.openAgent(model.paneId);
		});
	}

	/**
	 * "New agent", at the top where a thumb finds it: a tap starts the
	 * runtime's default agent at the vault root, as the desktop list's + does;
	 * the chevron or a long press opens the catalog. When nothing can start,
	 * the button is disabled and the reason is said under it, with the way to
	 * fix it when that is the missing vault folder.
	 */
	private renderNewAgent(model: AgentSheetModel): void {
		const wrap = this.contentEl.createDiv({ cls: 'herdr-agent-sheet-new' });
		const bar = wrap.createDiv({ cls: 'herdr-agent-sheet-new-bar' });
		const start = bar.createEl('button', {
			cls: 'mod-cta herdr-agent-sheet-new-button',
			attr: { type: 'button' },
		});
		setIcon(start.createSpan({ cls: 'herdr-agent-sheet-new-icon' }), 'plus');
		start.createSpan({ text: 'New agent' });
		const more = bar.createEl('button', {
			cls: 'herdr-agent-sheet-new-more',
			attr: { type: 'button', 'aria-label': 'Choose the agent' },
		});
		setIcon(more, 'chevron-down');
		// Set once and rarely changed, so icons at the end of this row rather than rows of their own.
		const order = bar.createEl('button', {
			cls: 'clickable-icon herdr-agent-sheet-order',
			attr: { type: 'button', 'aria-label': 'Sort and group' },
		});
		setIcon(order, 'arrow-down-up');
		order.addEventListener('click', (event) => this.showListMenu(event, model.listOptions));
		const settings = bar.createEl('button', {
			cls: 'clickable-icon herdr-agent-sheet-settings',
			attr: { type: 'button', 'aria-label': 'Connection settings' },
		});
		setIcon(settings, 'settings');
		settings.addEventListener('click', () => {
			this.editingSettings = true;
			this.render();
		});
		const issue = model.startIssue;
		start.disabled = issue !== null;
		more.disabled = issue !== null;
		start.addEventListener('click', () => {
			this.dismiss();
			this.host.startAgent();
		});
		more.addEventListener('click', () => {
			const box = more.getBoundingClientRect();
			this.host.showStartMenu({ x: box.left, y: box.bottom }, () => this.dismiss());
		});
		// "Not connected." is already the status line; only the folder needs saying.
		if (issue === NO_VAULT_FOLDER_REASON) {
			const why = wrap.createDiv({ cls: 'herdr-agent-sheet-new-why' });
			why.createSpan({ text: issue });
			const set = why.createEl('button', { cls: 'herdr-agent-sheet-new-set', text: 'Set vault folder' });
			set.addEventListener('click', () => {
				this.editingSettings = true;
				this.render();
			});
		}
	}

	/** Sort (by status, name or recent activity) and grouping, stored on this device. */
	private showListMenu(event: MouseEvent, current: SheetListOptions): void {
		const menu = new Menu();
		let section: 'sort' | 'group' | null = null;
		for (const item of sheetListMenu(current)) {
			if (item.section !== section) {
				if (section !== null) menu.addSeparator();
				section = item.section;
				const heading = SECTION_LABEL[section];
				menu.addItem((entry) => entry.setTitle(heading).setIsLabel(true));
			}
			menu.addItem((entry) =>
				entry
					.setTitle(item.label)
					.setChecked(item.checked)
					.onClick(() => this.host.setListOptions(item.next)),
			);
		}
		menu.showAtMouseEvent(event);
	}

	/**
	 * A phone with no relay yet, or one that revoked it: the first step, which
	 * is on the computer, then the two ways the code gets here. The phone's
	 * own camera is the first, as it is the shortest; the link is for a code
	 * that is not in front of the phone. "Settings" still leads to the
	 * connection settings and this phone's own.
	 */
	private renderPairing(model: AgentSheetModel): void {
		const { contentEl } = this;
		const wrap = contentEl.createDiv({ cls: 'herdr-agent-sheet-pairing' });
		const relay = model.relay;
		if (relay.mode === 'revoked') {
			wrap.createDiv({
				cls: 'herdr-agent-sheet-empty mod-warning',
				text: `This phone was revoked on ${relay.hostLabel || 'the host'}. Its keys were deleted; pair again to reconnect.`,
			});
		} else {
			wrap.createDiv({ cls: 'herdr-agent-sheet-pairing-title', text: 'Use your agents from this phone' });
		}
		const steps = wrap.createEl('ol', { cls: 'herdr-agent-sheet-pairing-steps' });
		steps.createEl('li', {
			text: 'On your computer, click the phone icon at the top of Gjetr\'s agent list and show the pairing code.',
		});
		steps.createEl('li', { text: 'Scan the code with this phone.' });
		const buttons = wrap.createDiv({ cls: 'herdr-agent-sheet-pairing-buttons' });
		const scan = buttons.createEl('button', { cls: 'mod-cta', attr: { type: 'button' } });
		setIcon(scan.createSpan({ cls: 'herdr-agent-sheet-new-icon' }), 'camera');
		scan.createSpan({ text: 'Scan with camera' });
		// Inside the tap: a file input opens the camera only for one.
		scan.addEventListener('click', () => this.host.scanPairingCode());
		const paste = buttons.createEl('button', { attr: { type: 'button' } });
		setIcon(paste.createSpan({ cls: 'herdr-agent-sheet-new-icon' }), 'clipboard-paste');
		paste.createSpan({ text: 'Paste pairing link' });
		paste.addEventListener('click', () => {
			this.dismiss();
			this.host.pastePairLink();
		});
		wrap.createDiv({
			cls: 'herdr-agent-sheet-pairing-hint',
			text: 'The phone\'s camera app works too: point it at the code and tap the link it shows.',
		});
		const more = wrap.createEl('button', { cls: 'herdr-agent-sheet-pairing-more', attr: { type: 'button' } });
		setIcon(more.createSpan({ cls: 'herdr-agent-sheet-new-icon' }), 'settings');
		more.createSpan({ text: 'Settings' });
		more.addEventListener('click', () => {
			this.editingSettings = true;
			this.render();
		});
	}

	/**
	 * The gear's page: back to the agents (when there are any to go back to),
	 * whose connection this is, the connection, then this phone's own settings.
	 */
	private renderSettingsPage(model: AgentSheetModel, reachable: boolean): void {
		const { contentEl } = this;
		if (reachable) {
			const back = contentEl.createEl('button', { cls: 'herdr-agent-sheet-back', attr: { type: 'button' } });
			setIcon(back.createSpan({ cls: 'herdr-agent-sheet-back-icon' }), 'chevron-left');
			back.createSpan({ text: 'Agents' });
			back.addEventListener('click', () => {
				this.editingSettings = false;
				this.render();
			});
		}
		this.renderStatus(model, false);
		new Setting(contentEl).setName('Connection').setHeading();
		this.renderConnectionForm(model);
		if (this.host.phoneSettings) renderPhoneSettings(contentEl, this.host.phoneSettings);
		const voice = this.host.voiceSettings?.();
		if (voice) {
			new Setting(contentEl).setName('Voice').setHeading();
			renderVoiceSettings(contentEl, { ...voice, rerender: () => this.render() });
		}
	}

	/** The connection settings (`./settingsPage.ts`), drawn into the sheet. */
	private renderConnectionForm(model: AgentSheetModel): void {
		renderConnectionSettings(this.contentEl, model, this.host, {
			close: () => this.dismiss(),
			rerender: () => this.render(),
			stopEditing: () => {
				this.editingSettings = false;
			},
		});
	}
}

/** The agent list as a sheet over whatever is on screen, on a phone (ADR-0013). */
export class AgentSheet extends Modal {
	private body: AgentListBody | null = null;

	constructor(
		app: App,
		private readonly host: AgentSheetHost,
	) {
		super(app);
	}

	onOpen(): void {
		this.modalEl.addClass('herdr-agent-sheet');
		// No title and no close button (the stylesheet hides both): the handle
		// says it is a sheet, and swiping down, back or a tap outside closes it.
		// The handle goes in the modal's header, empty otherwise: Obsidian binds
		// a phone modal's swipe-down to that element, so it must stay.
		this.modalEl.setAttribute('aria-label', 'Agents');
		const header = this.modalEl.querySelector<HTMLElement>('.modal-header') ?? this.modalEl;
		const handle = header.createDiv({ cls: 'herdr-agent-sheet-handle', attr: { 'aria-hidden': 'true' } });
		header.prepend(handle);
		this.body = new AgentListBody(this.host, this.contentEl, () => this.close());
		this.body.attach();
	}

	onClose(): void {
		this.body?.detach();
		this.body = null;
		this.host.onClosed?.();
	}
}
