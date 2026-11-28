/**
 * What a session tab is called (survey UX item 6). An agent in scope is
 * called as its row is; a terminal outside the scope (a tab kept from
 * another space, or one whose agent has exited) has no row, and its raw
 * address ("t9w") says nothing. What the core knows of it does: its name,
 * its title, or the program in front.
 */
import { stripTitleSpinner, type PaneState } from '../herdr/scope';
import { agentKindOf, type HcTerminal } from '../hc/model';
import { agentDisplayName } from '../views/rowModel';

export function sessionTitle(paneId: string, row: PaneState | undefined, terminal: HcTerminal | undefined): string {
	if (row) return agentDisplayName(row);
	if (!terminal) return paneId;
	const name = terminal.name?.trim() ?? '';
	if (name) return name;
	const title = stripTitleSpinner(terminal.title).trim();
	if (title) return title;
	const program = agentKindOf(terminal) ?? terminal.foreground?.name.split('/').pop()?.trim() ?? '';
	return program ? `${program} (${paneId})` : paneId;
}
