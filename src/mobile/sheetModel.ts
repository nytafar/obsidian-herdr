/**
 * What the agent sheet (ADR-0013) and the mobile file menu decide, apart from
 * drawing it: the rows and groups, the row menu, and the folder entries. Pure,
 * so the tests read it without a document, and free of Node like everything
 * under `src/mobile/`.
 *
 * The rows are the desktop list's own (`../views/rowModel.ts`): the same
 * grouping, sort, pin tier, path labels and badges. The row menu is the
 * desktop row menu (`../views/rowMenu.ts`) as herdr-core can back it (pin and
 * terminate, ADR-0005), after the two ways a phone opens an agent, since a
 * touch screen has no second button on the row.
 */

import { attachablePane } from '../folderAgents';
import { resolveFolderPath } from '../actions';
import type { PaneState } from '../herdr/scope';
import { HERDR_CORE_CAPABILITIES } from '../runtime/kind';
import type { AgentListGroupBy, AgentListSort } from '../settings';
import { agentDisplayName, buildRows, type RowGroup } from '../views/rowModel';
import { rowMenuItems, type RowMenuAction, type RowMenuItem, type RowMenuRow } from '../views/rowMenu';

/**
 * How the sheet orders its rows: the desktop list's two (`priority` is by
 * status, `alphabetical` by name), and `recent`, by the latest status change,
 * which only the sheet offers.
 */
export type SheetSort = AgentListSort | 'recent';

/** How the sheet groups and orders its rows. */
export interface SheetListOptions {
	groupBy: AgentListGroupBy;
	sort: SheetSort;
}

const GROUP_BY: readonly AgentListGroupBy[] = ['tab', 'folder', 'none'];
const SORT: readonly SheetSort[] = ['priority', 'alphabetical', 'recent'];

/** The sheet's sort and group menu, in order: the sort entries, then the grouping. */
export interface SheetListMenuItem {
	section: 'sort' | 'group';
	label: string;
	checked: boolean;
	/** The options choosing this entry gives. */
	next: SheetListOptions;
}

const SORT_LABEL: readonly (readonly [SheetSort, string])[] = [
	['priority', 'Status'],
	['alphabetical', 'Name'],
	['recent', 'Recent activity'],
];

const GROUP_LABEL: readonly (readonly [AgentListGroupBy, string])[] = [
	['tab', 'Herdr tab'],
	['folder', 'Working directory'],
	['none', 'Nothing'],
];

export function sheetListMenu(current: SheetListOptions): SheetListMenuItem[] {
	return [
		...SORT_LABEL.map(([sort, label]) => ({
			section: 'sort' as const,
			label,
			checked: current.sort === sort,
			next: { ...current, sort },
		})),
		...GROUP_LABEL.map(([groupBy, label]) => ({
			section: 'group' as const,
			label,
			checked: current.groupBy === groupBy,
			next: { ...current, groupBy },
		})),
	];
}

/**
 * The options as stored, field by field, each falling back on its own: a
 * device's choice over the synced settings, and those over the defaults.
 */
export function listOptions(value: unknown, fallback: SheetListOptions): SheetListOptions {
	const record = (value ?? {}) as Partial<Record<keyof SheetListOptions, unknown>>;
	const groupBy = GROUP_BY.find((option) => option === record.groupBy) ?? fallback.groupBy;
	const sort = SORT.find((option) => option === record.sort) ?? fallback.sort;
	return { groupBy, sort };
}

/** What the sheet needs to build its rows; the plugin reads it fresh at every render. */
export interface SheetRowsInput {
	agents: readonly PaneState[];
	/** herdr-app tab id to name, for grouping by tab. */
	tabLabels: ReadonlyMap<string, string>;
	/** The vault's root on the host, for vault-relative paths; empty shows them shortened. */
	vaultPath: string;
	options: SheetListOptions;
	/** When an agent's status last changed in the core's clock, from the snapshot (`statusMs`); for `recent`. */
	statusMs?: (paneId: string) => number | undefined;
}

/**
 * The sheet's groups and rows, as the desktop list builds them. Pins are the
 * shared `herdr.pinned` label.
 *
 * `recent` puts the agent whose status changed last first, pins still on top
 * of their group, and the group with the newest change first. A change seen
 * on this connection (`statusChangedSeq`) is newer than anything the snapshot
 * reported, so the scope's count decides first and the snapshot's
 * `status_ms` orders the rest.
 */
export function sheetGroups(input: SheetRowsInput): RowGroup[] {
	const pinned = input.agents.filter((agent) => agent.pinned === true).map((agent) => agent.paneId);
	const recent = input.options.sort === 'recent';
	const groups = buildRows(input.agents, input.tabLabels, input.vaultPath, {
		groupBy: input.options.groupBy,
		sort: recent ? 'alphabetical' : input.options.sort === 'alphabetical' ? 'alphabetical' : 'priority',
		pinnedPaneIds: pinned,
	});
	if (!recent) return groups;
	const byId = new Map(input.agents.map((agent) => [agent.paneId, agent]));
	const newer = (a: string, b: string): number => {
		const left = byId.get(a);
		const right = byId.get(b);
		return (
			(right?.statusChangedSeq ?? 0) - (left?.statusChangedSeq ?? 0) ||
			(input.statusMs?.(b) ?? 0) - (input.statusMs?.(a) ?? 0)
		);
	};
	for (const group of groups) {
		// Stable: ties keep the name order buildRows gave.
		group.rows.sort((a, b) => Number(b.pinned) - Number(a.pinned) || newer(a.paneId, b.paneId));
	}
	const newest = (group: RowGroup): string =>
		[...group.rows].sort((a, b) => newer(a.paneId, b.paneId))[0]?.paneId ?? '';
	return groups
		.map((group) => ({ group, top: newest(group) }))
		.sort((a, b) => newer(a.top, b.top))
		.map((entry) => entry.group);
}

/**
 * The vault's root on the host when the runtime does not say: the folder named
 * like the vault that most of the agents' folders are in. The built-in runtime
 * of a phone with no synced settings has no vault path, and its scope is the
 * space named like the vault, so its agents usually run inside that folder.
 *
 * A guess, so it is only read for what a wrong answer cannot hurt: shorter
 * paths in the rows and finding an agent to attach to. Starting an agent waits
 * for a vault path the user set.
 */
export function inferHostVaultRoot(vaultName: string, cwds: readonly string[]): string {
	const name = vaultName.trim();
	if (!name) return '';
	const counts = new Map<string, number>();
	for (const cwd of cwds) {
		if (!cwd.startsWith('/')) continue;
		const segments = cwd.split('/');
		const at = segments.indexOf(name);
		if (at < 1) continue;
		const root = segments.slice(0, at + 1).join('/');
		counts.set(root, (counts.get(root) ?? 0) + 1);
	}
	let best = '';
	let bestCount = 0;
	for (const [root, count] of counts) {
		if (count > bestCount || (count === bestCount && root.length < best.length)) {
			best = root;
			bestCount = count;
		}
	}
	return best;
}

/** What choosing a sheet row's menu entry means. */
export type SheetRowAction = 'open-native' | 'open-terminal' | RowMenuAction;

export interface SheetMenuItem extends Omit<RowMenuItem, 'action'> {
	action: SheetRowAction;
}

/** The long-press menu of one row: open it either way, then the desktop row menu as herdr-core backs it. */
export function sheetRowMenu(row: RowMenuRow): SheetMenuItem[] {
	const opens: SheetMenuItem[] = [
		{ action: 'open-native', label: 'Open native view', icon: 'message-square', warning: false, separatorBefore: false },
		{ action: 'open-terminal', label: 'Open terminal', icon: 'terminal', warning: false, separatorBefore: false },
	];
	const rest = rowMenuItems(row, HERDR_CORE_CAPABILITIES).map((item, index) =>
		index === 0 ? { ...item, separatorBefore: true } : item,
	);
	return [...opens, ...rest];
}

/** The row menu's view of an agent. */
export function menuRow(agent: PaneState): RowMenuRow {
	return {
		paneId: agent.paneId,
		displayName: agentDisplayName(agent),
		pinned: agent.pinned === true,
		name: agent.name,
		...(agent.renamable !== undefined ? { renamable: agent.renamable } : {}),
		...(agent.sessionName ? { sessionName: agent.sessionName } : {}),
	};
}

/** One Gjetr entry in a note's or folder's menu. */
export type FolderMenuEntry =
	| { kind: 'attach'; title: string; icon: string; paneId: string }
	| { kind: 'start'; title: string; icon: string; folder: string; disabled: boolean };

/** Why nothing can be started on the fallback runtime: it does not know where the vault is on the host. */
export const NO_VAULT_PATH_TITLE = 'Gjetr: start agent here (set the vault folder on the host in the agent sheet)';

/** Why the sheet's "New agent" cannot start: the same missing folder, said where it can be fixed. */
export const NO_VAULT_FOLDER_REASON =
	'Set the vault folder on the host under Connection settings to start agents from this phone.';

/** Why nothing can be started at the vault root now, or null when it can. */
export function startIssue(input: { connected: boolean; runtimeVaultPath: string }): string | null {
	if (!input.connected) return 'Not connected.';
	return input.runtimeVaultPath.trim() ? null : NO_VAULT_FOLDER_REASON;
}

export interface FolderMenuInput {
	/** The folder's path from the vault root (`TFolder.path`, '' or '/' for the root). */
	folderPath: string;
	/** The vault root on the host the runtime names; empty when it names none. */
	runtimeVaultPath: string;
	/** A root inferred from the agents ({@link inferHostVaultRoot}), used for attaching only. */
	inferredVaultPath: string;
	agents: readonly PaneState[];
	connected: boolean;
}

/**
 * The Gjetr entries for a note's or folder's menu, as the desktop's file menu
 * and folder button give them: attach to the agent running there, when there
 * is one, and start one there. Nothing while not connected, since neither can
 * work then. Without a vault path from the runtime the start entry is shown
 * disabled, its title saying why, rather than left out: the reason is
 * something the user can fix.
 */
export function folderMenuEntries(input: FolderMenuInput): FolderMenuEntry[] {
	if (!input.connected) return [];
	// The root folder's path is `/`, which `resolveFolderPath` would take for the filesystem's root.
	const relative = input.folderPath === '/' ? '' : input.folderPath;
	const entries: FolderMenuEntry[] = [];
	const attachRoot = input.runtimeVaultPath.trim() || input.inferredVaultPath.trim();
	if (attachRoot) {
		const folder = resolveFolderPath(relative, { basePath: attachRoot });
		const pane = attachablePane(folder, input.agents);
		if (pane) {
			entries.push({
				kind: 'attach',
				title: `Gjetr: open ${agentDisplayName(pane)}`,
				icon: 'square-terminal',
				paneId: pane.paneId,
			});
		}
	}
	const root = input.runtimeVaultPath.trim();
	if (root) {
		const folder = resolveFolderPath(relative, { basePath: root });
		entries.push({ kind: 'start', title: 'Gjetr: start agent here', icon: 'bot', folder, disabled: false });
	} else {
		entries.push({ kind: 'start', title: NO_VAULT_PATH_TITLE, icon: 'bot', folder: '', disabled: true });
	}
	return entries;
}
