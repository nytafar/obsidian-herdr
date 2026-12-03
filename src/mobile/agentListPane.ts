/**
 * The agent list in a sidebar: on a tablet (ADR-0013, tablet amendment), and
 * on a phone that chose it over the sheet. It is the sheet's own list
 * (`AgentListBody`). A tablet has no navigation bar to hold the sheet's
 * button, and a sheet the width of an iPad is mostly empty; on a phone the
 * sidebar is a swipe away.
 *
 * A pick on a tablet leaves the sidebar as it is, and Obsidian closes an
 * unpinned one when the main area is tapped. On a phone the sidebar covers
 * the main area, so a pick closes it.
 */
import { ItemView, Platform, type WorkspaceLeaf } from 'obsidian';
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
		this.body = new AgentListBody(this.host(), this.contentEl, () => this.dismiss());
		this.body.attach();
		return Promise.resolve();
	}

	private dismiss(): void {
		if (Platform.isTablet) return;
		const { leftSplit, rightSplit } = this.app.workspace;
		const root = this.leaf.getRoot();
		for (const side of [leftSplit, rightSplit]) if (root === side) side.collapse();
	}

	onClose(): Promise<void> {
		this.body?.detach();
		this.body = null;
		return Promise.resolve();
	}
}
