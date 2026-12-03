/**
 * Obsidian's sidebars on mobile, for the views Gjetr keeps in them.
 */
import { Platform, type App, type WorkspaceLeaf } from 'obsidian';

/**
 * Something was picked in a sidebar's view. On a phone the sidebar covers the
 * main area, where the pick shows, so it closes; a tablet's stays as it is.
 */
export function closeSidebarOnPhone(app: App, leaf: WorkspaceLeaf): void {
	if (Platform.isTablet) return;
	const { leftSplit, rightSplit } = app.workspace;
	const root = leaf.getRoot();
	for (const side of [leftSplit, rightSplit]) if (root === side) side.collapse();
}
