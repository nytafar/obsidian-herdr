/**
 * "New agent" among the actions of an empty tab, the page the navigation
 * bar's + opens on a phone (New note, New base, New canvas, Go to file), as
 * Lasse asked on 2026-11-28.
 *
 * Obsidian has no API for that list, so this adds a pill shaped like its own
 * (`.empty-state-action`, a `.text-icon-button` holding an icon and a label)
 * before "Go to file", in every empty tab, after each layout change. Where
 * the list is not found nothing is added.
 */
import { setIcon, type Plugin, type WorkspaceLeaf } from 'obsidian';

const ACTION_CLASS = 'herdr-empty-new-agent';

/** Adds the action to every empty tab, now and after each layout change; unload removes them. */
export function addNewTabAgentAction(plugin: Plugin, onTap: (leaf: WorkspaceLeaf) => void): void {
	const { workspace } = plugin.app;
	const placed = new Set<HTMLElement>();
	const place = (): void => {
		for (const leaf of workspace.getLeavesOfType('empty')) {
			const list = leaf.view.containerEl.querySelector('.empty-state-action-list');
			if (!(list instanceof HTMLElement) || list.querySelector(`.${ACTION_CLASS}`)) continue;
			const action = createDiv({
				cls: ['text-icon-button', 'tappable', 'mod-pill', 'empty-state-action', ACTION_CLASS],
				attr: { tabindex: '0', role: 'button', 'aria-label': 'New agent' },
			});
			setIcon(action.createSpan({ cls: 'text-button-icon' }), 'bot');
			action.createSpan({ cls: 'text-button-label', text: 'New agent' });
			action.addEventListener('click', () => onTap(leaf));
			action.addEventListener('keydown', (event) => {
				if (event.key === 'Enter' || event.key === ' ') onTap(leaf);
			});
			// Last of the "New …" actions, before "Go to file"; at the end when that is not there.
			const goTo = list.querySelector('.empty-state-action[aria-label="Go to file"]');
			list.insertBefore(action, goTo);
			placed.add(action);
		}
		for (const action of placed) if (!action.isConnected) placed.delete(action);
	};
	workspace.onLayoutReady(place);
	plugin.registerEvent(workspace.on('layout-change', place));
	plugin.registerEvent(workspace.on('active-leaf-change', place));
	plugin.register(() => {
		for (const action of placed) action.remove();
		placed.clear();
	});
}
