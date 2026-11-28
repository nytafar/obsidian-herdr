/**
 * The agent sheet (ADR-0013): the agent list in mobile mode, a sheet that
 * slides up from the bottom over whatever is on screen and closes again.
 *
 * A `Modal` and not a `Menu`: a menu is rows of title and icon only, and the
 * list needs status, grouping and room to grow. `styles.css` pins the modal to
 * the bottom edge on mobile.
 */
import { Modal, Setting, type App } from 'obsidian';
import type { PaneState } from '../herdr/scope';
import { STATUS_LABEL, STATUS_ORDER, agentDisplayName, rowStatus } from '../views/rowModel';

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
}

export interface AgentSheetHost {
	model(): AgentSheetModel;
	/** Stores the address on this device and connects to it. */
	setRelayAddress(address: string): void;
	/** Makes another runtime this device's active one and connects to it. */
	setRuntime(id: string): void;
	/** Opens an agent's session in the main area. */
	openAgent(paneId: string): void;
	/** Calls back when the model changed; returns the unsubscribe. */
	onChange(listener: () => void): () => void;
}

const BY_STATUS = (a: PaneState, b: PaneState): number =>
	STATUS_ORDER[rowStatus(a)] - STATUS_ORDER[rowStatus(b)] ||
	agentDisplayName(a).localeCompare(agentDisplayName(b));

/** The last folder of a path, which is what tells two agents apart on a narrow screen. */
function folderName(cwd: string): string {
	return cwd.split('/').filter((part) => part.length > 0).pop() ?? '';
}

export class AgentSheet extends Modal {
	private unsubscribe: (() => void) | null = null;
	/** True while the address field is shown, so a live update does not wipe what is being typed. */
	private editingAddress = false;

	constructor(
		app: App,
		private readonly host: AgentSheetHost,
	) {
		super(app);
	}

	onOpen(): void {
		this.modalEl.addClass('herdr-agent-sheet');
		this.unsubscribe = this.host.onChange(() => {
			if (!this.editingAddress) this.render();
		});
		this.render();
	}

	onClose(): void {
		this.unsubscribe?.();
		this.unsubscribe = null;
		this.contentEl.empty();
	}

	private render(): void {
		const model = this.host.model();
		const { contentEl } = this;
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

		contentEl.createDiv({ cls: 'herdr-agent-sheet-status', text: model.status });
		const agents = [...model.agents].sort(BY_STATUS);
		if (agents.length === 0 && model.connected) {
			contentEl.createDiv({ cls: 'herdr-agent-sheet-empty', text: 'No agents are running here.' });
		}
		const list = contentEl.createDiv({ cls: 'herdr-agent-sheet-list' });
		for (const agent of agents) {
			const status = rowStatus(agent);
			const row = list.createDiv({ cls: 'herdr-agent-sheet-row' });
			row.createSpan({ cls: 'herdr-agent-sheet-dot', attr: { 'data-status': status } });
			const text = row.createDiv({ cls: 'herdr-agent-sheet-text' });
			text.createDiv({ cls: 'herdr-agent-sheet-name', text: agentDisplayName(agent) });
			const where = folderName(agent.cwd);
			if (where.length > 0) text.createDiv({ cls: 'herdr-agent-sheet-where', text: where });
			row.createSpan({ cls: 'herdr-agent-sheet-state', text: STATUS_LABEL[status] });
			row.addEventListener('click', () => {
				this.close();
				this.host.openAgent(agent.paneId);
			});
		}
		new Setting(contentEl).addButton((button) =>
			button.setButtonText('Change relay address').onClick(() => {
				this.editingAddress = true;
				this.render();
			}),
		);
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
