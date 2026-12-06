/**
 * What a terminal tab shows in place of a terminal it must not attach to
 * (spec 0.12.0, §7 rule 2): a managed Codex agent whose TUI is gone while
 * its App Server runs has the server's address as its row, and the server's
 * output is no conversation. The tab says so, with "Open in terminal", which
 * starts the TUI again on the same thread.
 *
 * A {@link PaneSurface} like the terminal and the native view, so the tab's
 * surface holder swaps it in and out like any other. Guidelines: no
 * `innerHTML`, no inline styles, the listener on a `Component`.
 */

import { Component } from 'obsidian';
import type { PaneSurface } from '../native/paneSurface';

export interface TerminalPlaceholderOptions {
	/** What it says, read on attach. */
	text: () => string;
	/** "Open in terminal": the tab's own, which starts the TUI and attaches. */
	openInTerminal: () => void;
}

export class TerminalPlaceholder implements PaneSurface {
	private el: HTMLElement | null = null;
	private component: Component | null = null;

	constructor(private readonly options: TerminalPlaceholderOptions) {}

	attach(hostEl: HTMLElement): Promise<void> {
		const component = new Component();
		component.load();
		this.component = component;
		const el = hostEl.createDiv({ cls: 'herdr-terminal-placeholder' });
		this.el = el;
		el.createDiv({ cls: 'herdr-terminal-placeholder-text', text: this.options.text() });
		const buttonEl = el.createEl('button', { cls: ['herdr-terminal-placeholder-open', 'mod-cta'], text: 'Open in terminal' });
		component.registerDomEvent(buttonEl, 'click', () => this.options.openInTerminal());
		return Promise.resolve();
	}

	detach(): Promise<void> {
		this.component?.unload();
		this.component = null;
		this.el?.remove();
		this.el = null;
		return Promise.resolve();
	}

	setVisible(): Promise<void> {
		return Promise.resolve();
	}

	/** The tab chooses the surface again after a new identity; nothing here follows a pane. */
	setIdentity(): Promise<void> {
		return Promise.resolve();
	}

	apply(): Promise<void> {
		return Promise.resolve();
	}
}
