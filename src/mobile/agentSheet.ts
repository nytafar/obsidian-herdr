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
import { SECTION_LABEL, listMenuItems, type ListMenuSection, type ListMenuSettings } from '../views/listMenu';
import type { RowGroup, RowModel } from '../views/rowModel';
import { bindLongPress } from './longPress';
import { sheetGroups, type SheetListOptions } from './sheetModel';

/** What the sheet shows, read fresh at every render. */
export interface AgentSheetModel {
	/** The runtime's display name. */
	runtimeName: string;
	/** The runtimes this device can reach, for the switch; one or none means no switch is shown. */
	runtimes: { id: string; name: string }[];
	activeRuntime: string;
	/** The relay address as the user typed it; empty when none is set. */
	relayAddress: string;
	/** One line on the connection: "Connected", "Connecting…", or what went wrong. */
	status: string;
	connected: boolean;
	agents: PaneState[];
	/** herdr-app tab id to name, for grouping by tab. */
	tabLabels: ReadonlyMap<string, string>;
	/** The vault's root on the host, for vault-relative folders; empty shortens them. */
	vaultPath: string;
	/** How the rows are grouped and sorted on this device. */
	listOptions: SheetListOptions;
}

export interface AgentSheetHost {
	model(): AgentSheetModel;
	/** Stores the address on this device and connects to it. */
	setRelayAddress(address: string): void;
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
}

/** Registered once per load; `addIcon` is global and idempotent. */
let kindIconsRegistered = false;

export class AgentSheet extends Modal {
	private unsubscribe: (() => void) | null = null;
	private unbindPress: (() => void) | null = null;
	/** True while the address field is shown, so a live update does not wipe what is being typed. */
	private editingAddress = false;

	constructor(
		app: App,
		private readonly host: AgentSheetHost,
	) {
		super(app);
	}

	onOpen(): void {
		if (!kindIconsRegistered) {
			registerKindIcons(addIcon);
			kindIconsRegistered = true;
		}
		this.modalEl.addClass('herdr-agent-sheet');
		// Bound once on the content, which outlives every render of the rows.
		this.unbindPress = bindLongPress(this.contentEl, {
			selector: '.herdr-agent-sheet-row',
			timers: {
				set: (callback, ms) => window.setTimeout(callback, ms),
				clear: (handle) => window.clearTimeout(handle),
				now: () => Date.now(),
			},
			onLongPress: (row, at) => {
				const paneId = (row as HTMLElement).dataset.paneId;
				if (paneId) this.host.showRowMenu(paneId, at, () => this.close());
			},
		});
		this.unsubscribe = this.host.onChange(() => {
			if (!this.editingAddress) this.render();
		});
		this.render();
	}

	onClose(): void {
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
		this.setTitle(model.runtimeName);

		if (model.runtimes.length > 1) {
			new Setting(contentEl).setName('Runtime').addDropdown((dropdown) => {
				for (const runtime of model.runtimes) dropdown.addOption(runtime.id, runtime.name);
				dropdown.setValue(model.activeRuntime).onChange((id) => this.host.setRuntime(id));
			});
		}

		if (model.relayAddress.length === 0 || this.editingAddress) {
			this.renderAddressForm(model);
			return;
		}

		const head = contentEl.createDiv({ cls: 'herdr-agent-sheet-head' });
		head.createDiv({ cls: 'herdr-agent-sheet-status', text: model.status });
		const order = head.createEl('button', {
			cls: 'clickable-icon herdr-agent-sheet-order',
			attr: { type: 'button', 'aria-label': 'Sort and group' },
		});
		setIcon(order, 'arrow-down-up');
		order.addEventListener('click', (event) => this.showListMenu(event, model.listOptions));

		if (model.agents.length === 0 && model.connected) {
			contentEl.createDiv({ cls: 'herdr-agent-sheet-empty', text: 'No agents are running here.' });
		}
		const list = contentEl.createDiv({ cls: 'herdr-agent-sheet-list' });
		const groups = sheetGroups({
			agents: model.agents,
			tabLabels: model.tabLabels,
			vaultPath: model.vaultPath,
			options: model.listOptions,
		});
		for (const group of groups) this.renderGroup(list, group);
		// A live update rebuilds the rows; the reader keeps their place.
		list.scrollTop = scrolled;
		new Setting(contentEl).addButton((button) =>
			button.setButtonText('Change relay address').onClick(() => {
				this.editingAddress = true;
				this.render();
			}),
		);
	}

	private renderGroup(parent: HTMLElement, group: RowGroup): void {
		// An empty label is grouping "none", or agents in no herdr-app tab: no header.
		if (group.label) {
			const label = parent.createDiv({ cls: 'herdr-agent-sheet-group', text: group.label });
			if (group.tooltip) label.setAttribute('aria-label', group.tooltip);
		}
		for (const row of group.rows) this.renderRow(parent, row);
	}

	/**
	 * One agent in two lines, for a screen about 400 px wide: the mark, the
	 * countdown, the name and the pin, with the state at the right; under it
	 * the terminal title and the folder, cut short rather than wrapped.
	 */
	private renderRow(parent: HTMLElement, model: RowModel): void {
		const classes = ['herdr-agent-sheet-row'];
		if (model.pinned) classes.push('is-pinned');
		if (model.status === 'stopped') classes.push('is-stopped');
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
			this.close();
			this.host.openAgent(model.paneId);
		});
	}

	/** The desktop list's sort and group menu, stored on this device. */
	private showListMenu(event: MouseEvent, current: SheetListOptions): void {
		const menu = new Menu();
		const settings: ListMenuSettings = { agentListSort: current.sort, agentListGroupBy: current.groupBy };
		let section: ListMenuSection | null = null;
		for (const item of listMenuItems(settings)) {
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
					.onClick(() => {
						const next = { ...settings };
						item.apply(next);
						this.host.setListOptions({ groupBy: next.agentListGroupBy, sort: next.agentListSort });
					}),
			);
		}
		menu.showAtMouseEvent(event);
	}

	private renderAddressForm(model: AgentSheetModel): void {
		const { contentEl } = this;
		let address = model.relayAddress;
		contentEl.createDiv({
			cls: 'herdr-agent-sheet-empty',
			text: 'Enter the address of the relay on the host. It is stored on this device only.',
		});
		new Setting(contentEl).setName('Relay address').addText((text) =>
			text
				.setPlaceholder('wss://host.example.ts.net:18765/path')
				.setValue(address)
				.onChange((value) => {
					address = value;
				}),
		);
		new Setting(contentEl).addButton((button) =>
			button
				.setButtonText('Connect')
				.setCta()
				.onClick(() => {
					this.editingAddress = false;
					this.host.setRelayAddress(address);
					this.render();
				}),
		);
	}
}
