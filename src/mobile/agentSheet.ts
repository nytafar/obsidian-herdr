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
import { NO_VAULT_FOLDER_REASON, sheetGroups, sheetListMenu, type SheetListOptions } from './sheetModel';

const ROW_SELECTOR = '.herdr-agent-sheet-row';
const NEW_SELECTOR = '.herdr-agent-sheet-new-button';

/**
 * The relay this device knows for the runtime (spec-relay-daemon, section 6):
 * paired (keys on this device), revoked (keys deleted on 4002), an unpaired
 * plain address (the `websocat` trial), or none.
 */
export type SheetRelay =
	| { mode: 'paired'; hostLabel: string; deviceName: string; pairedAt: string; warning: string | null }
	| { mode: 'revoked'; hostLabel: string; deviceName: string }
	| { mode: 'plain' }
	| { mode: 'none' };

/** A pairing date as a person reads it; the stored text when it is not a date. */
function pairedOn(iso: string): string {
	const date = new Date(iso);
	return Number.isNaN(date.getTime()) ? iso : date.toLocaleDateString();
}

/** What the sheet shows, read fresh at every render. */
export interface AgentSheetModel {
	/** The runtime's display name. */
	runtimeName: string;
	/** The runtimes this device can reach, for the switch; one or none means no switch is shown. */
	runtimes: { id: string; name: string }[];
	activeRuntime: string;
	/** The relay address as the user typed it; empty when none is set. */
	relayAddress: string;
	/** The relay this device knows for the runtime. */
	relay: SheetRelay;
	/** The status line says the relay refused this phone's key: offer a new pairing. */
	pairAgain: boolean;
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
	/** Stores the address on this device and connects to it. */
	setRelayAddress(address: string): void;
	/** The field to paste a pairing link into. */
	pastePairLink(): void;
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
		// No title and no close button (the stylesheet hides both): the handle
		// says it is a sheet, and swiping down, back or a tap outside closes it.
		this.modalEl.setAttribute('aria-label', 'Agents');
		const handle = this.modalEl.createDiv({ cls: 'herdr-agent-sheet-handle', attr: { 'aria-hidden': 'true' } });
		this.modalEl.prepend(handle);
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
					if (!(el as HTMLButtonElement).disabled) this.host.showStartMenu(at, () => this.close());
					return;
				}
				const paneId = el.dataset.paneId;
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
		this.host.onClosed?.();
	}

	private render(): void {
		const model = this.host.model();
		const { contentEl } = this;
		const scrolled = contentEl.querySelector('.herdr-agent-sheet-list')?.scrollTop ?? 0;
		contentEl.empty();

		const reachable = model.relay.mode === 'paired' || model.relay.mode === 'plain';
		if (!reachable || this.editingAddress) {
			this.renderStatus(model, false);
			this.renderAddressForm(model);
			return;
		}

		this.renderNewAgent(model);
		this.renderStatus(model, true);

		if (model.agents.length === 0 && model.connected) {
			contentEl.createDiv({ cls: 'herdr-agent-sheet-empty', text: 'No agents are running here.' });
		}
		const list = contentEl.createDiv({ cls: 'herdr-agent-sheet-list' });
		const groups = sheetGroups({
			agents: model.agents,
			tabLabels: model.tabLabels,
			vaultPath: model.vaultPath,
			options: model.listOptions,
			statusMs: (paneId) => model.statusMs(paneId),
		});
		for (const group of groups) this.renderGroup(list, group);
		// A live update rebuilds the rows; the reader keeps their place.
		list.scrollTop = scrolled;
	}

	/**
	 * The line under "New agent": the runtime, which is the switch to another
	 * when this device can reach more than one, then how the connection is.
	 * With the list, also the trial's note and "Pair again"; above the
	 * connection form, only the runtime and the status, so the form says
	 * whose connection it is.
	 */
	private renderStatus(model: AgentSheetModel, withList: boolean): void {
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
		line.createSpan({ cls: 'herdr-agent-sheet-status', text: model.status });
		if (!withList) return;
		if (model.relay.mode === 'plain') {
			head.createDiv({ cls: 'herdr-agent-sheet-relay-mode', text: 'Unpaired relay (trial)' });
		}
		if (model.pairAgain) {
			const pair = head.createEl('button', { cls: 'mod-cta herdr-agent-sheet-pair-again', text: 'Pair again' });
			pair.addEventListener('click', () => {
				this.close();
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
			this.editingAddress = true;
			this.render();
		});
		const issue = model.startIssue;
		start.disabled = issue !== null;
		more.disabled = issue !== null;
		start.addEventListener('click', () => {
			this.close();
			this.host.startAgent();
		});
		more.addEventListener('click', () => {
			const box = more.getBoundingClientRect();
			this.host.showStartMenu({ x: box.left, y: box.bottom }, () => this.close());
		});
		// "Not connected." is already the status line; only the folder needs saying.
		if (issue === NO_VAULT_FOLDER_REASON) {
			const why = wrap.createDiv({ cls: 'herdr-agent-sheet-new-why' });
			why.createSpan({ text: issue });
			const set = why.createEl('button', { cls: 'herdr-agent-sheet-new-set', text: 'Set vault folder' });
			set.addEventListener('click', () => {
				this.editingAddress = true;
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
	 * The connection settings. A paired relay is shown with its host, this
	 * device's name and the pairing date, and "Forget this relay"; a revoked
	 * one says so and offers a new pairing. Without keys: "Paste pairing link",
	 * and the plain address of an unpaired relay (the trial). For a runtime
	 * that names no vault path on the host, the vault's folder there, which
	 * starting agents needs. All of it is kept on this device only. The folder
	 * is offered from what the agents' folders suggest.
	 */
	private renderAddressForm(model: AgentSheetModel): void {
		const { contentEl } = this;
		let address = model.relayAddress;
		let folder = model.vaultFolder ?? '';
		const relay = model.relay;
		if (relay.mode === 'paired') {
			new Setting(contentEl)
				.setName(`Paired with ${relay.hostLabel || 'a relay'}`)
				.setDesc(`As ${relay.deviceName}, since ${pairedOn(relay.pairedAt)}. The keys are kept on this device only.`)
				.addButton((button) =>
					button
						.setButtonText('Forget this relay')
						.setDestructive()
						.onClick(() => {
							this.editingAddress = false;
							this.host.forgetRelay();
							this.render();
						}),
				);
			if (relay.warning) contentEl.createDiv({ cls: 'herdr-agent-sheet-empty mod-warning', text: relay.warning });
		} else {
			if (relay.mode === 'revoked') {
				contentEl.createDiv({
					cls: 'herdr-agent-sheet-empty mod-warning',
					text: `This phone was revoked on ${relay.hostLabel || 'the host'}. Its keys were deleted; pair again to reconnect.`,
				});
			} else {
				contentEl.createDiv({
					cls: 'herdr-agent-sheet-empty',
					text: 'Pair this phone with the relay on the host: on the desktop, open "Set up phone access", then scan the pairing code with this phone\'s camera or paste its link.',
				});
			}
			new Setting(contentEl).addButton((button) =>
				button
					.setButtonText(relay.mode === 'revoked' ? 'Pair again' : 'Paste pairing link')
					.setCta()
					.onClick(() => {
						this.close();
						if (relay.mode === 'revoked') this.host.pairAgain();
						else this.host.pastePairLink();
					}),
			);
		}
		if (relay.mode === 'none' || relay.mode === 'plain') {
			new Setting(contentEl)
				.setName('Unpaired relay address (trial)')
				.setDesc('The address of a relay without keys. Stored on this device only.')
				.addText((text) =>
					text
						.setPlaceholder('wss://host.example.ts.net:18765/path')
						.setValue(address)
						.onChange((value) => {
							address = value;
						}),
				);
		}
		if (model.vaultFolder !== null) {
			const guess = model.vaultGuess;
			const setting = new Setting(contentEl)
				.setName('Vault folder on the host')
				.setDesc('Where this vault is on the host, for starting agents in its folders. Stored on this device only.');
			setting.addText((text) => {
				text
					.setPlaceholder(guess || '/home/you/vault')
					.setValue(folder)
					.onChange((value) => {
						folder = value;
					});
				if (guess && guess !== folder) {
					setting.addButton((button) =>
						button.setButtonText(`Use ${guess}`).onClick(() => {
							folder = guess;
							text.setValue(guess);
						}),
					);
				}
			});
		}
		new Setting(contentEl).addButton((button) =>
			button
				.setButtonText('Connect')
				.setCta()
				.onClick(() => {
					this.editingAddress = false;
					// Each one saves and connects again; a press with nothing changed reconnects.
					const folderChanged = model.vaultFolder !== null && folder.trim() !== model.vaultFolder;
					if (folderChanged) this.host.setVaultFolder(folder);
					const plain = relay.mode === 'none' || relay.mode === 'plain';
					if (plain && (address.trim() !== model.relayAddress || !folderChanged)) this.host.setRelayAddress(address);
					// Paired, a press with nothing changed reconnects through the folder's path.
					else if (!plain && !folderChanged) this.host.setVaultFolder(folder);
					this.render();
				}),
		);
	}
}
