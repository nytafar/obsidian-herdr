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
import type { AgentBadge } from './agentAlerts';

const BUTTON_CLASS = 'herdr-navbar-agents';
const BADGE_CLASS = 'herdr-navbar-agents-badge';

/** The button's count, set whenever the agents change. */
export interface NavbarAgentsButton {
	setBadge(badge: AgentBadge): void;
}

const NO_BADGE: AgentBadge = { count: 0, blocked: false, label: 'Show agents' };

/** Draws the badge on the icon: the count, marked when an agent is blocked. */
export function drawBadge(icon: HTMLElement, badge: AgentBadge): void {
	icon.setAttribute('aria-label', badge.label);
	let el = Array.from(icon.children).find((child): child is HTMLElement => child.hasClass(BADGE_CLASS));
	if (badge.count === 0) {
		el?.remove();
		return;
	}
	el ??= icon.createSpan({ cls: BADGE_CLASS });
	el.setText(badge.count > 99 ? '99+' : String(badge.count));
	el.toggleClass('is-blocked', badge.blocked);
}

/** Adds the button now and after every layout change; the plugin's unload removes it. */
export function addNavbarAgentsButton(plugin: Plugin, onTap: () => void): NavbarAgentsButton {
	const doc = activeDocument;
	let button: HTMLElement | null = null;
	let icon: HTMLElement | null = null;
	let badge = NO_BADGE;
	const place = (): void => {
		if (button?.isConnected) return;
		const menu = doc.querySelector('.mobile-navbar .mobile-navbar-action-menu');
		if (!menu?.parentElement) return;
		button = createDiv({ cls: ['mobile-navbar-action', BUTTON_CLASS] });
		icon = button.createSpan({ cls: 'clickable-icon' });
		setIcon(icon, 'bot');
		drawBadge(icon, badge);
		button.addEventListener('click', onTap);
		menu.parentElement.insertBefore(button, menu);
	};
	plugin.app.workspace.onLayoutReady(place);
	plugin.registerEvent(plugin.app.workspace.on('layout-change', place));
	plugin.register(() => {
		button?.remove();
		button = null;
		icon = null;
	});
	return {
		setBadge: (next) => {
			if (next.count === badge.count && next.blocked === badge.blocked && next.label === badge.label) return;
			badge = next;
			if (icon) drawBadge(icon, badge);
		},
	};
}
