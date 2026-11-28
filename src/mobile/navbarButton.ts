/**
 * "Show agents" in Obsidian's navigation bar on a phone, beside the menu
 * button, so the agent sheet is one tap from anywhere (Lasse, 2026-11-28).
 *
 * Obsidian has no API for the bar, so this places a button shaped like its
 * own (`.mobile-navbar-action` holding a `.clickable-icon`) before the menu
 * button. When the bar is not there, or Obsidian renders it afresh without
 * the button, the next layout change puts it back; when its shape is not
 * recognised, nothing is added and the ribbon item and the command remain.
 */
import { setIcon, type Plugin } from 'obsidian';

const BUTTON_CLASS = 'herdr-navbar-agents';

/** Adds the button now and after every layout change; the plugin's unload removes it. */
export function addNavbarAgentsButton(plugin: Plugin, onTap: () => void): void {
	const doc = activeDocument;
	let button: HTMLElement | null = null;
	const place = (): void => {
		if (button?.isConnected) return;
		const menu = doc.querySelector('.mobile-navbar .mobile-navbar-action-menu');
		if (!menu?.parentElement) return;
		button = createDiv({ cls: ['mobile-navbar-action', BUTTON_CLASS] });
		const icon = button.createSpan({ cls: 'clickable-icon', attr: { 'aria-label': 'Show agents' } });
		setIcon(icon, 'bot');
		button.addEventListener('click', onTap);
		menu.parentElement.insertBefore(button, menu);
	};
	plugin.app.workspace.onLayoutReady(place);
	plugin.registerEvent(plugin.app.workspace.on('layout-change', place));
	plugin.register(() => {
		button?.remove();
		button = null;
	});
}
