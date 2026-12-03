/**
 * The table of contents in a sidebar on mobile, as desktop has it
 * (`../native/tocView.ts`): the turns and headings of the agent in front,
 * following as another agent's tab comes to the front.
 *
 * It takes turns with Obsidian's outline in the same sidebar (desktop:
 * `../native/tocOutline.ts`). A sidebar on mobile shows one view at a time
 * and is mostly closed, so the turn is taken as the main area changes, not
 * as the sidebar opens: whichever fits what is in front is there when it is
 * swiped in. A sidebar on any other view (the files, the agents) is left
 * alone. Nothing is remembered, since a phone ends Obsidian often.
 *
 * The list is the modal's ({@link MobileTocList}).
 */
import { ItemView, type Plugin, type Workspace, type WorkspaceLeaf } from 'obsidian';
import { clearTimer, setTimer, type HostTimer } from '../hostTimers';
import { MobileSessionView } from './sessionView';
import { closeSidebarOnPhone } from './sidebar';
import { MobileTocList, type MobileTocOptions } from './tocModal';

/** Desktop's view type: the same list, whichever device opens it. */
export const MOBILE_TOC_VIEW_TYPE = 'herdr-toc';
const OUTLINE_VIEW_TYPE = 'outline';
const FILES_VIEW_TYPE = 'file-explorer';

/** The view a sidebar showing `shown` turns to for what is in front; null to leave it. */
export function outlineTurn(shown: string, agentInFront: boolean): string | null {
	if (agentInFront) return shown === OUTLINE_VIEW_TYPE ? MOBILE_TOC_VIEW_TYPE : null;
	return shown === MOBILE_TOC_VIEW_TYPE ? OUTLINE_VIEW_TYPE : null;
}

/**
 * The parts of a mobile sidebar Obsidian does not publish: `revealLeaf` opens
 * the sidebar, and `selectTab` only chooses what it shows.
 */
interface Drawer {
	children?: WorkspaceLeaf[];
	currentTab?: number;
	selectTab?(leaf: WorkspaceLeaf): void;
}

function typeOf(leaf: WorkspaceLeaf | undefined): string {
	return leaf?.getViewState?.().type ?? '';
}

/** The sidebar's list, following the agent in front. */
export class MobileTocView extends ItemView {
	private source: MobileTocOptions | null = null;
	private list: MobileTocList | null = null;

	constructor(
		leaf: WorkspaceLeaf,
		private readonly inFront: () => MobileTocOptions | null,
	) {
		super(leaf);
	}

	getViewType(): string {
		return MOBILE_TOC_VIEW_TYPE;
	}

	getDisplayText(): string {
		return 'Gjetr table of contents';
	}

	getIcon(): string {
		return 'lucide-list';
	}

	onOpen(): Promise<void> {
		this.contentEl.addClass('herdr-mobile-toc');
		this.draw(this.inFront());
		return Promise.resolve();
	}

	onClose(): Promise<void> {
		this.list?.unmount();
		this.list = null;
		this.source = null;
		return Promise.resolve();
	}

	/** Another conversation, or none, may be in front. */
	follow(): void {
		const source = this.inFront();
		if (source !== this.source) this.draw(source);
	}

	private draw(source: MobileTocOptions | null): void {
		this.list?.unmount();
		this.list = null;
		this.source = source;
		this.contentEl.empty();
		const el = this.contentEl.createDiv({ cls: 'herdr-toc' });
		if (!source) {
			el.createDiv({ cls: 'herdr-toc-empty', text: 'No native view is active.' });
			return;
		}
		this.list = new MobileTocList({
			...source,
			onPick: (turnId, heading) => {
				closeSidebarOnPhone(this.app, this.leaf);
				source.onPick(turnId, heading);
			},
		});
		this.list.mount(el);
	}
}

/** Keeps the sidebar's list on the agent in front, and the outline's turn with it. */
export class MobileToc {
	private timer: HostTimer | null = null;
	private making = false;

	constructor(private readonly workspace: Workspace) {}

	/** Registers the view, its command and what it follows. */
	register(plugin: Plugin): void {
		plugin.registerView(MOBILE_TOC_VIEW_TYPE, (leaf) => new MobileTocView(leaf, () => this.inFront()));
		// Desktop's id and name, so a hotkey or quick action means the same on both.
		plugin.addCommand({ id: 'show-toc', name: 'Show table of contents', callback: () => void this.reveal() });
		this.workspace.onLayoutReady(() => {
			plugin.registerEvent(this.workspace.on('active-leaf-change', () => this.changed()));
			plugin.registerEvent(this.workspace.on('layout-change', () => this.changed()));
			this.changed();
		});
		plugin.register(() => {
			clearTimer(this.timer);
			this.timer = null;
		});
	}

	/** What is in front may have changed; a tab being built again says so several times at once. */
	changed(): void {
		clearTimer(this.timer);
		this.timer = setTimer(() => {
			this.timer = null;
			void this.update();
		}, 50);
	}

	/** The conversation in the main area's front tab, whatever sidebar is open over it. */
	private inFront(): MobileTocOptions | null {
		const view = this.workspace.getMostRecentLeaf()?.view;
		return view instanceof MobileSessionView ? view.toc() : null;
	}

	async update(): Promise<void> {
		for (const leaf of this.workspace.getLeavesOfType(MOBILE_TOC_VIEW_TYPE)) {
			if (leaf.view instanceof MobileTocView) leaf.view.follow();
		}
		for (const side of ['left', 'right'] as const) await this.takeTurn(side);
	}

	private async takeTurn(side: 'left' | 'right'): Promise<void> {
		const drawer = this.drawer(side);
		if (!drawer.children || drawer.currentTab === undefined || !drawer.selectTab) return;
		const wanted = outlineTurn(typeOf(drawer.children[drawer.currentTab]), this.inFront() !== null);
		if (wanted === null) return;
		const leaf = drawer.children.find((candidate) => typeOf(candidate) === wanted);
		if (leaf) {
			drawer.selectTab(leaf);
			await leaf.loadIfDeferred();
		} else if (wanted === MOBILE_TOC_VIEW_TYPE && !this.making) {
			const made = await this.make(side);
			// Another tab may have come to the front meanwhile.
			if (made && this.inFront()) drawer.selectTab(made);
		}
	}

	private drawer(side: 'left' | 'right'): Drawer {
		return (side === 'left' ? this.workspace.leftSplit : this.workspace.rightSplit) as unknown as Drawer;
	}

	/** The sidebar the files are not in: they keep theirs to themselves, whichever side it is. */
	private besideFiles(): 'left' | 'right' {
		return this.drawer('right').children?.some((leaf) => typeOf(leaf) === FILES_VIEW_TYPE) ? 'left' : 'right';
	}

	private async make(side: 'left' | 'right'): Promise<WorkspaceLeaf | null> {
		this.making = true;
		try {
			const leaf = side === 'left' ? this.workspace.getLeftLeaf(false) : this.workspace.getRightLeaf(false);
			await leaf?.setViewState({ type: MOBILE_TOC_VIEW_TYPE, active: false });
			return leaf;
		} finally {
			this.making = false;
		}
	}

	async reveal(): Promise<void> {
		const leaf = this.workspace.getLeavesOfType(MOBILE_TOC_VIEW_TYPE).at(0) ?? (await this.make(this.besideFiles()));
		if (leaf) await this.workspace.revealLeaf(leaf);
	}
}
