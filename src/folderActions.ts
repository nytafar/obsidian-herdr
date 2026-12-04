/**
 * The four things a vault folder offers (PRD M19, ADR-0008): a new tab, a
 * split, an agent, a shell, each there while the runtime's kind can do it
 * (ADR-0004). One table feeds both the command palette, which acts on the
 * active file's folder, and the file explorer's context menu, which acts on
 * the clicked item's; a file means its parent folder.
 */

import { TFile, TFolder, type Menu, type Plugin, type TAbstractFile } from 'obsidian';
import type { RuntimeActions, RuntimeCapabilities } from './runtime/kind';

export interface FolderActionsHost {
	/** What the list's runtime can do: an action it cannot is left out, not offered and refused. */
	capabilities(): Readonly<RuntimeCapabilities>;
	/** The list's runtime's actions, read per use. */
	actions(): RuntimeActions;
	/** A shell tab in the folder, on a runtime that has them. */
	openShellHere(folderAbsPath: string): Promise<unknown>;
	/** The absolute path, on the runtime's machine, of a vault folder (vault-relative, '' for the root). */
	runtimePathOf(vaultFolder: string): string;
}

interface FolderAction {
	/** Command id, after the plugin's. */
	id: string;
	/** Command name; the menu item is `Gjetr: ` and this in lower case. */
	name: string;
	icon: string;
	capability: keyof RuntimeCapabilities;
	run(host: FolderActionsHost, folderAbsPath: string): Promise<unknown>;
}

const FOLDER_ACTIONS: readonly FolderAction[] = [
	{ id: 'new-tab-here', name: 'New tab here', icon: 'plus', capability: 'tabs', run: (host, path) => host.actions().newTabHere(path) },
	{ id: 'split-here', name: 'Split here', icon: 'separator-vertical', capability: 'splits', run: (host, path) => host.actions().splitHere(path) },
	{ id: 'start-agent-here', name: 'Start agent here', icon: 'bot', capability: 'startAgent', run: (host, path) => host.actions().startAgentHere(path) },
	{ id: 'open-shell-here', name: 'Open shell here', icon: 'square-terminal', capability: 'shells', run: (host, path) => host.openShellHere(path) },
];

/** The folder a vault item means: itself, or a file's parent. */
function folderOf(file: TAbstractFile): string {
	const folder = file instanceof TFolder ? file : (file.parent ?? null);
	return folder?.path ?? '';
}

/**
 * Commands acting on the active file's folder; hidden when no file is open,
 * and while the runtime's kind cannot do them. No default hotkeys (PRD N1).
 */
export function addFolderCommands(plugin: Plugin, host: FolderActionsHost): void {
	for (const action of FOLDER_ACTIONS) {
		plugin.addCommand({
			id: action.id,
			name: action.name,
			checkCallback: (checking) => {
				if (!host.capabilities()[action.capability]) return false;
				const file = plugin.app.workspace.getActiveFile();
				if (!file) return false;
				if (!checking) void action.run(host, host.runtimePathOf(folderOf(file)));
				return true;
			},
		});
	}
}

/**
 * File explorer context menus for folders and files. The source filter keeps
 * the items out of link, graph and tab menus (notes/obsidian-api.md). Call
 * once the layout is ready.
 */
export function registerFolderMenus(plugin: Plugin, host: FolderActionsHost): void {
	const build = (menu: Menu, file: TAbstractFile): void => {
		if (!(file instanceof TFolder) && !(file instanceof TFile)) return;
		const path = host.runtimePathOf(folderOf(file));
		const can = host.capabilities();
		for (const action of FOLDER_ACTIONS) {
			if (!can[action.capability]) continue;
			menu.addItem((entry) =>
				entry
					.setTitle(`Gjetr: ${action.name.toLowerCase()}`)
					.setIcon(action.icon)
					.setSection('herdr')
					.onClick(() => void action.run(host, path)),
			);
		}
	};
	plugin.registerEvent(
		plugin.app.workspace.on('file-menu', (menu, file, source) => {
			if (source !== 'file-explorer-context-menu') return;
			build(menu, file);
		}),
	);
	plugin.registerEvent(
		plugin.app.workspace.on('files-menu', (menu, files, source) => {
			if (source !== 'file-explorer-context-menu') return;
			// A multi-selection has one folder in common at best; the first item's
			// folder is the only honest answer, so act on that.
			const first = files.at(0);
			if (first) build(menu, first);
		}),
	);
}
