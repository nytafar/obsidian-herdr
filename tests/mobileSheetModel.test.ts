/**
 * What the agent sheet and the mobile file menu decide (`src/mobile/sheetModel.ts`):
 * the desktop list's rows and groups, the row menu as herdr-core backs it,
 * and the folder entries, including the fallback runtime that has no vault
 * path on the host.
 */
import { describe, expect, it } from 'vitest';
import type { PaneState } from '../src/herdr/scope';
import {
	folderMenuEntries,
	inferHostVaultRoot,
	listOptions,
	menuRow,
	NO_VAULT_PATH_TITLE,
	sheetGroups,
	sheetRowMenu,
	type SheetListOptions,
} from '../src/mobile/sheetModel';

const VAULT = '/home/lasse/hvelv';

function agent(paneId: string, extra: Partial<PaneState> = {}): PaneState {
	return {
		paneId,
		workspaceId: 's1',
		tabId: 'tab-a',
		agent: 'claude',
		name: paneId,
		agentStatus: 'idle',
		title: '',
		label: '',
		cwd: `${VAULT}/notes`,
		focused: false,
		tokens: {},
		statusChangedSeq: 0,
		...extra,
	};
}

const BY_TAB: SheetListOptions = { groupBy: 'tab', sort: 'priority' };

describe('listOptions', () => {
	it('takes this device’s choice field by field, and the fallback for what is missing or unknown', () => {
		const fallback: SheetListOptions = { groupBy: 'folder', sort: 'alphabetical' };
		expect(listOptions(null, fallback)).toEqual(fallback);
		expect(listOptions({ groupBy: 'none' }, fallback)).toEqual({ groupBy: 'none', sort: 'alphabetical' });
		expect(listOptions({ groupBy: 'weird', sort: 'priority' }, fallback)).toEqual({ groupBy: 'folder', sort: 'priority' });
	});
});

describe('sheetGroups', () => {
	it('groups by herdr-app tab with its name, the most urgent group first, as the desktop list does', () => {
		const groups = sheetGroups({
			agents: [
				agent('quiet', { tabId: 'tab-a' }),
				agent('asks', { tabId: 'tab-b', agentStatus: 'blocked' }),
				agent('finished', { tabId: 'tab-a', agentStatus: 'done' }),
			],
			tabLabels: new Map([
				['tab-a', 'notes'],
				['tab-b', 'code'],
			]),
			vaultPath: VAULT,
			options: BY_TAB,
		});
		expect(groups.map((group) => [group.label, group.rows.map((row) => row.paneId)])).toEqual([
			['code', ['asks']],
			['notes', ['finished', 'quiet']],
		]);
		expect(groups[1]?.rows[0]).toMatchObject({ status: 'done', statusLabel: 'Done', pathLabel: 'notes' });
	});

	it('puts a pinned agent at the top of its group, pinned by the shared label', () => {
		const groups = sheetGroups({
			agents: [agent('a', { agentStatus: 'blocked' }), agent('b', { pinned: true })],
			tabLabels: new Map(),
			vaultPath: VAULT,
			options: { groupBy: 'none', sort: 'priority' },
		});
		expect(groups).toHaveLength(1);
		expect(groups[0]?.label).toBe('');
		expect(groups[0]?.rows.map((row) => [row.paneId, row.pinned])).toEqual([
			['b', true],
			['a', false],
		]);
	});

	it('shows the terminal title when it says more than the name, and leaves the folder out when grouped by it', () => {
		const groups = sheetGroups({
			agents: [agent('a', { title: 'Refactor the parser' })],
			tabLabels: new Map(),
			vaultPath: VAULT,
			options: { groupBy: 'folder', sort: 'alphabetical' },
		});
		expect(groups[0]?.label).toBe('notes');
		expect(groups[0]?.rows[0]).toMatchObject({ title: 'Refactor the parser', pathLabel: '' });
	});
});

describe('inferHostVaultRoot', () => {
	it('finds the folder named like the vault that most agents run in', () => {
		expect(
			inferHostVaultRoot('hvelv', ['/home/lasse/hvelv/notes', '/home/lasse/hvelv', '/home/lasse/code/x', '/srv/hvelv/a']),
		).toBe('/home/lasse/hvelv');
	});

	it('is empty when no agent runs under such a folder, or the vault has no name', () => {
		expect(inferHostVaultRoot('hvelv', ['/home/lasse/code/x', 'relative/hvelv'])).toBe('');
		expect(inferHostVaultRoot('', ['/home/lasse/hvelv'])).toBe('');
	});
});

describe('sheetRowMenu', () => {
	it('opens the agent either way, then pins, renames and terminates as herdr-core can', () => {
		const items = sheetRowMenu(menuRow(agent('a')));
		expect(items.map((item) => item.action)).toEqual(['open-native', 'open-terminal', 'pin', 'rename', 'close']);
		expect(items[2]?.separatorBefore).toBe(true);
		expect(items.find((item) => item.action === 'close')).toMatchObject({ label: 'Terminate agent', warning: true });
	});

	it('offers unpin on a pinned row', () => {
		const items = sheetRowMenu(menuRow(agent('a', { pinned: true })));
		expect(items.map((item) => item.label)).toContain('Unpin from top of group');
	});
});

describe('folderMenuEntries', () => {
	const base = { runtimeVaultPath: VAULT, inferredVaultPath: '', connected: true };

	it('attaches to the agent in the folder, and starts one there on the host', () => {
		const entries = folderMenuEntries({ ...base, folderPath: 'notes', agents: [agent('scribe')] });
		expect(entries).toEqual([
			{ kind: 'attach', title: 'Gjetr: open scribe', icon: 'square-terminal', paneId: 'scribe' },
			{ kind: 'start', title: 'Gjetr: start agent here', icon: 'bot', folder: `${VAULT}/notes`, disabled: false },
		]);
	});

	it('starts at the vault root for the root folder, whose path is a slash', () => {
		const entries = folderMenuEntries({ ...base, folderPath: '/', agents: [] });
		expect(entries).toEqual([
			{ kind: 'start', title: 'Gjetr: start agent here', icon: 'bot', folder: VAULT, disabled: false },
		]);
	});

	it('without a vault path from the runtime: start is disabled and says why, attach uses the inferred root', () => {
		const entries = folderMenuEntries({
			folderPath: 'notes',
			runtimeVaultPath: '',
			inferredVaultPath: VAULT,
			agents: [agent('scribe')],
			connected: true,
		});
		expect(entries.map((entry) => entry.kind)).toEqual(['attach', 'start']);
		expect(entries[1]).toMatchObject({ title: NO_VAULT_PATH_TITLE, disabled: true });
	});

	it('offers nothing while not connected', () => {
		expect(folderMenuEntries({ ...base, folderPath: 'notes', agents: [agent('a')], connected: false })).toEqual([]);
	});
});
