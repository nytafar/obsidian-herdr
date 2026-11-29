/**
 * The agent list in the left sidebar on a tablet (ADR-0013, tablet
 * amendment): the same list as the phone's sheet (`AgentListBody`), docked
 * where the desktop keeps its agent list. A tablet has no navigation bar to
 * hold the sheet's button, and a sheet the width of an iPad is mostly empty.
 * A pick leaves the sidebar as it is; Obsidian closes an unpinned one when
 * the main area is tapped.
 */
import { ItemView, type WorkspaceLeaf } from 'obsidian';
import { AgentListBody, type AgentSheetHost } from './agentSheet';

/** A protocol name: it keeps the herdr prefix (repo rules). */
export const MOBILE_AGENTS_VIEW_TYPE = 'herdr-mobile-agents';

export class AgentListPane extends ItemView {
	private body: AgentListBody | null = null;

	constructor(
		leaf: WorkspaceLeaf,
		private readonly host: () => AgentSheetHost,
	) {
		super(leaf);
	}

	getViewType(): string {
		return MOBILE_AGENTS_VIEW_TYPE;
	}

	getDisplayText(): string {
		return 'Agents';
	}

	getIcon(): string {
		return 'bot';
	}

	onOpen(): Promise<void> {
		// The sheet's class too, so the rows look as they do there.
		this.contentEl.addClass('herdr-agent-sheet', 'herdr-agent-pane');
		this.body = new AgentListBody(this.host(), this.contentEl, () => undefined);
		this.body.attach();
		return Promise.resolve();
	}

	onClose(): Promise<void> {
		this.body?.detach();
		this.body = null;
		return Promise.resolve();
	}
}
