/**
 * Which agent runs in a folder: the "Attach" decision both halves make, the
 * desktop folder button (`explorerButtons.ts`) and the mobile file menu
 * (`mobile/agentMenus.ts`). Pure, with nothing that needs Node or a DOM.
 */

import { trimTrailingSlashes } from './paths';
import { isUnder, type PaneState } from './herdr/scope';

/**
 * The agent pane the "Attach" entry should open for a folder, or null when no
 * agent runs there.
 *
 * A pane counts when its cwd *is* the folder or sits under it, so attaching from
 * a project root reaches the agent working in `src/`. An exact match wins over a
 * descendant, because an agent in the folder itself is the better answer to
 * "attach here"; among equals the first pane in scope order wins, which is
 * herdr's own pane order.
 */
export function attachablePane(
	folderAbsPath: string,
	panes: readonly PaneState[],
): PaneState | null {
	if (!folderAbsPath) return null;
	const folder = trimTrailingSlashes(folderAbsPath);
	let descendant: PaneState | null = null;
	for (const pane of panes) {
		if (!isUnder(pane.cwd, folder)) continue;
		if (trimTrailingSlashes(pane.cwd) === folder) return pane;
		descendant ??= pane;
	}
	return descendant;
}
