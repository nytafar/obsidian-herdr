/**
 * The folder actions (PRD M19): one table behind the command palette and the
 * file explorer's menu. What the runtime's kind cannot do is left out of both
 * (ADR-0004), a file means its parent folder, and the path handed to an
 * action is the runtime's.
 */

import { describe, expect, it } from 'vitest';
import type { Plugin } from 'obsidian';
import { Menu, TFile, TFolder } from './fixtures/obsidian';
import { addFolderCommands, registerFolderMenus, type FolderActionsHost } from '../src/folderActions';
import { HERDR_CAPABILITIES, HERDR_CORE_CAPABILITIES, type RuntimeCapabilities } from '../src/runtime/kind';

interface Command {
	id: string;
	name: string;
	checkCallback(checking: boolean): boolean;
}

function harness(capabilities: Readonly<RuntimeCapabilities>, activeFile: TFile | null) {
	const ran: string[] = [];
	const commands: Command[] = [];
	const handlers = new Map<string, (menu: Menu, file: unknown, source: string) => void>();
	const plugin = {
		app: {
			workspace: {
				getActiveFile: () => activeFile,
				on: (name: string, handler: (menu: Menu, file: unknown, source: string) => void) => handlers.set(name, handler),
			},
		},
		addCommand: (command: Command) => commands.push(command),
		registerEvent: () => undefined,
	} as unknown as Plugin;
	const record = (what: string) => (path: string) => {
		ran.push(`${what} ${path}`);
		return Promise.resolve(null);
	};
	const host: FolderActionsHost = {
		capabilities: () => capabilities,
		actions: () => ({ newTabHere: record('tab'), splitHere: record('split'), startAgentHere: record('agent') }) as never,
		openShellHere: record('shell'),
		runtimePathOf: (folder) => `/remote/vault/${folder}`,
	};
	addFolderCommands(plugin, host);
	registerFolderMenus(plugin, host);
	return { ran, commands, handlers };
}

function file(path: string, parent: string): TFile {
	const made = new TFile();
	made.path = path;
	const folder = new TFolder();
	folder.path = parent;
	(made as unknown as { parent: TFolder }).parent = folder;
	return made;
}

describe('folder commands', () => {
	it('offer what the kind can do and act on the active file’s folder', () => {
		const { ran, commands } = harness(HERDR_CORE_CAPABILITIES, file('notes/a.md', 'notes'));
		const offered = commands.filter((command) => command.checkCallback(true)).map((command) => command.id);
		expect(offered).toEqual(
			['new-tab-here', 'split-here', 'start-agent-here', 'open-shell-here'].filter(
				(id, at) => HERDR_CORE_CAPABILITIES[(['tabs', 'splits', 'startAgent', 'shells'] as const)[at]!],
			),
		);
		commands.find((command) => command.id === 'start-agent-here')?.checkCallback(false);
		expect(ran).toEqual(['agent /remote/vault/notes']);
	});

	it('are hidden while no file is open', () => {
		const { commands } = harness(HERDR_CAPABILITIES, null);
		expect(commands.some((command) => command.checkCallback(true))).toBe(false);
	});
});

describe('the file explorer menu', () => {
	it('lists the kind’s actions for a folder, titled and in order', () => {
		const { handlers, ran } = harness(HERDR_CAPABILITIES, null);
		const folder = new TFolder();
		folder.path = 'projects';
		const menu = new Menu();
		handlers.get('file-menu')?.(menu, folder, 'file-explorer-context-menu');
		const titles = menu.items.map((item) => item.title);
		expect(titles).toContain('Gjetr: new tab here');
		expect(titles).toContain('Gjetr: start agent here');
		menu.items.find((item) => item.title === 'Gjetr: new tab here')?.click?.();
		expect(ran).toEqual(['tab /remote/vault/projects']);
	});

	it('stays out of menus that are not the explorer’s', () => {
		const { handlers } = harness(HERDR_CAPABILITIES, null);
		const menu = new Menu();
		handlers.get('file-menu')?.(menu, new TFolder(), 'link-context-menu');
		expect(menu.items).toEqual([]);
	});
});
