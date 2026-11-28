/**
 * The table of contents on mobile: desktop's list (`../native/tocList.ts`)
 * in a modal over the session tab, opened from the tab's menu. A phone has
 * no sidebar to keep it in, and a list beside the turns would leave no room
 * for them. Tapping a row closes the modal and brings that turn, or that
 * heading, into view in the tab it was opened from.
 *
 * The modal holds the pane's session model while it is open, through the
 * tab's own registry, and draws again on every change, so a turn that
 * arrives while it is open is listed, and "Load earlier turns" works here
 * too.
 */
import { Component, Modal, type App } from 'obsidian';
import { drawTocList } from '../native/tocList';
import type { SessionHandleOf, SessionModels, SessionModelView } from '../native/sessionModel';

export interface MobileTocOptions {
	models: SessionModels;
	endpointId: string;
	paneId: string;
	/** A row was tapped: its turn, and the heading's place in the turn for a heading row. */
	onPick(turnId: string, heading?: number): void;
}

/** The list, kept current while mounted; the modal around it is {@link TocModal}. */
export class MobileTocList {
	private el: HTMLElement | null = null;
	private handle: SessionHandleOf<SessionModelView> | null = null;
	private off: (() => void) | null = null;
	/** The rows' listeners, replaced on every draw. */
	private component = new Component();

	constructor(private readonly options: MobileTocOptions) {}

	mount(el: HTMLElement): void {
		this.el = el;
		const handle = this.options.models.acquire(this.options.endpointId, this.options.paneId);
		this.handle = handle;
		this.off = handle.model.on(() => this.draw());
		this.draw();
	}

	unmount(): void {
		this.off?.();
		this.off = null;
		this.handle?.release();
		this.handle = null;
		this.component.unload();
		this.el = null;
	}

	private draw(): void {
		const el = this.el;
		const model = this.handle?.model;
		if (!el || !model) return;
		el.empty();
		this.component.unload();
		this.component = new Component();
		this.component.load();
		drawTocList(el, { model, component: this.component, onActivate: (turnId, heading) => this.options.onPick(turnId, heading) });
	}
}

/** The modal: a title, the list, and a tap that closes it and scrolls. */
export class TocModal extends Modal {
	private readonly list: MobileTocList;

	constructor(app: App, options: MobileTocOptions) {
		super(app);
		this.list = new MobileTocList({
			...options,
			onPick: (turnId, heading) => {
				// Closed first: the turn is scrolled to in the tab under it.
				this.close();
				options.onPick(turnId, heading);
			},
		});
	}

	onOpen(): void {
		this.setTitle('Table of contents');
		this.modalEl.addClass('herdr-mobile-toc');
		this.list.mount(this.contentEl.createDiv({ cls: 'herdr-toc' }));
	}

	onClose(): void {
		this.list.unmount();
		this.contentEl.empty();
	}
}
