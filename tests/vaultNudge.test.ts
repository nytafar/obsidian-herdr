import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	NUDGE_POLL_MS,
	NUDGE_SETTLE_MS,
	NUDGE_TAIL_MS,
	OWN_WRITE_MS,
	VaultNudger,
	agentMeetsVault,
	decideNudge,
	type DiskStat,
	type OpenFile,
	type VaultNudgeHost,
} from '../src/vaultNudge';
import { viewIsDirty } from '../src/vaultNudgeHost';

const VAULT = '/Users/lasse/Vaults/hvelv';

function open(overrides: Partial<OpenFile> = {}): OpenFile {
	return { path: 'notes/a.md', mtime: 1000, size: 10, dirty: false, ...overrides };
}

describe('decideNudge', () => {
	const now = 10_000;

	it('does nothing while disk and Obsidian agree', () => {
		expect(decideNudge(open(), { mtime: 1000, size: 10 }, now, undefined)).toBe('none');
	});

	it('nudges a settled change Obsidian missed', () => {
		expect(decideNudge(open(), { mtime: 2000, size: 12 }, now, undefined)).toBe('nudge');
	});

	it('waits on a change younger than the settle time', () => {
		expect(decideNudge(open(), { mtime: now - NUDGE_SETTLE_MS + 1, size: 12 }, now, undefined)).toBe('settling');
	});

	it('counts a change stamped ahead of this clock as settled', () => {
		expect(decideNudge(open(), { mtime: now + 60_000, size: 12 }, now, undefined)).toBe('nudge');
	});

	it('leaves a note with unsaved edits alone', () => {
		expect(decideNudge(open({ dirty: true }), { mtime: 2000, size: 12 }, now, undefined)).toBe('dirty');
	});

	it('does not nudge the same change twice', () => {
		expect(decideNudge(open(), { mtime: 2000, size: 12 }, now, { handledMtime: 2000 })).toBe('none');
		expect(decideNudge(open(), { mtime: 3000, size: 12 }, now, { handledMtime: 2000 })).toBe('nudge');
	});

	it('takes a change inside an own-write window as the plugin’s', () => {
		expect(decideNudge(open(), { mtime: 2000, size: 12 }, now, { ownWriteUntil: now + 1 })).toBe('own');
		expect(decideNudge(open(), { mtime: 2000, size: 12 }, now, { ownWriteUntil: now })).toBe('nudge');
	});

	it('does nothing for a file gone from disk', () => {
		expect(decideNudge(open(), null, now, undefined)).toBe('none');
	});
});

describe('agentMeetsVault', () => {
	it('holds for an agent in the vault or above it', () => {
		expect(agentMeetsVault(VAULT, VAULT)).toBe(true);
		expect(agentMeetsVault(`${VAULT}/projects/x`, VAULT)).toBe(true);
		expect(agentMeetsVault('/Users/lasse', VAULT)).toBe(true);
	});

	it('does not hold for an agent outside the vault', () => {
		expect(agentMeetsVault('/Users/lasse/code/gjetr', VAULT)).toBe(false);
		expect(agentMeetsVault(`${VAULT}-old`, VAULT)).toBe(false);
		expect(agentMeetsVault('', VAULT)).toBe(false);
		expect(agentMeetsVault(VAULT, undefined)).toBe(false);
		expect(agentMeetsVault(VAULT, '')).toBe(false);
	});

	it('compares a Windows vault case-blind', () => {
		expect(agentMeetsVault('c:\\Users\\me\\Vault\\a', 'C:/Users/me/vault')).toBe(true);
	});
});

describe('viewIsDirty', () => {
	it('trusts Obsidian’s flag when the view has one', () => {
		expect(viewIsDirty({ dirty: true, data: 'a', getViewData: () => 'a' })).toBe(true);
		expect(viewIsDirty({ dirty: false, data: 'a', getViewData: () => 'b' })).toBe(false);
	});

	it('compares the editor with the saved text without it', () => {
		expect(viewIsDirty({ data: 'a', getViewData: () => 'a' })).toBe(false);
		expect(viewIsDirty({ data: 'a', getViewData: () => 'b' })).toBe(true);
	});
});

describe('VaultNudger', () => {
	let now: number;
	let files: OpenFile[];
	let disk: Map<string, DiskStat>;
	let nudged: string[];
	let warned: string[];
	let nudger: VaultNudger;
	const scope = {};

	const host: VaultNudgeHost = {
		now: () => now,
		openFiles: () => files,
		stat: async (path) => disk.get(path) ?? null,
		nudge: (path) => nudged.push(path),
		changedUnderEdits: (path) => warned.push(path),
	};

	function pane(agentStatus: string, cwd = VAULT, paneId = 'w1:p1') {
		return { paneId, agentStatus, cwd };
	}

	async function advance(ms: number): Promise<void> {
		now += ms;
		await vi.advanceTimersByTimeAsync(ms);
	}

	beforeEach(() => {
		vi.useFakeTimers();
		now = 100_000;
		files = [open({ path: 'a.md', mtime: 1000, size: 10 })];
		disk = new Map([['a.md', { mtime: 1000, size: 10 }]]);
		nudged = [];
		warned = [];
		nudger = new VaultNudger(host);
	});

	afterEach(() => {
		nudger.dispose();
		vi.useRealTimers();
	});

	it('nudges a note an agent in the vault wrote while it works', async () => {
		nudger.onPane(pane('working'), scope, VAULT);
		await advance(NUDGE_POLL_MS - 100);
		disk.set('a.md', { mtime: now, size: 20 });
		await advance(100);
		// Too fresh on the first look, settled on the next.
		expect(nudged).toEqual([]);
		await advance(NUDGE_POLL_MS);
		expect(nudged).toEqual(['a.md']);
		await advance(NUDGE_POLL_MS * 3);
		expect(nudged).toEqual(['a.md']);
	});

	it('coalesces a burst of writes into one nudge after the last', async () => {
		nudger.onPane(pane('working'), scope, VAULT);
		for (let i = 0; i < 4; i++) {
			disk.set('a.md', { mtime: now, size: 20 + i });
			await advance(NUDGE_SETTLE_MS / 2);
		}
		expect(nudged).toEqual([]);
		await advance(NUDGE_POLL_MS * 2);
		expect(nudged).toEqual(['a.md']);
	});

	it('starts no checks for an agent working outside the vault', async () => {
		nudger.onPane(pane('working', '/Users/lasse/code/elsewhere'), scope, VAULT);
		expect(nudger.active).toBe(false);
		disk.set('a.md', { mtime: now - 10_000, size: 20 });
		await advance(NUDGE_POLL_MS * 5);
		expect(nudged).toEqual([]);
	});

	it('checks no more once the agents stop and the tail ran out', async () => {
		nudger.onPane(pane('working'), scope, VAULT);
		await advance(NUDGE_POLL_MS);
		nudger.onPane(pane('idle'), scope, VAULT);
		await advance(NUDGE_TAIL_MS + NUDGE_POLL_MS);
		disk.set('a.md', { mtime: now - 10_000, size: 20 });
		await advance(NUDGE_POLL_MS * 5);
		expect(nudged).toEqual([]);
	});

	it('looks at once when a turn ends, catching its last write', async () => {
		nudger.onPane(pane('working'), scope, VAULT);
		disk.set('a.md', { mtime: now - NUDGE_SETTLE_MS, size: 20 });
		nudger.onPane(pane('done'), scope, VAULT);
		await advance(0);
		expect(nudged).toEqual(['a.md']);
	});

	it('leaves a dirty note alone and says so once', async () => {
		files = [open({ path: 'a.md', mtime: 1000, size: 10, dirty: true })];
		nudger.onPane(pane('working'), scope, VAULT);
		disk.set('a.md', { mtime: now - 10_000, size: 20 });
		await advance(NUDGE_POLL_MS * 4);
		expect(nudged).toEqual([]);
		expect(warned).toEqual(['a.md']);
	});

	it('ignores the plugin’s own write', async () => {
		nudger.onPane(pane('working'), scope, VAULT);
		nudger.ownWrite('a.md');
		disk.set('a.md', { mtime: now, size: 20 });
		await advance(NUDGE_POLL_MS);
		await advance(OWN_WRITE_MS + NUDGE_POLL_MS);
		expect(nudged).toEqual([]);
	});

	it('does not nudge a write Obsidian already took in', async () => {
		nudger.onPane(pane('working'), scope, VAULT);
		disk.set('a.md', { mtime: now, size: 20 });
		files = [open({ path: 'a.md', mtime: now, size: 20 })];
		await advance(NUDGE_POLL_MS * 3);
		expect(nudged).toEqual([]);
	});

	it('drops a replaced scope’s agents', async () => {
		nudger.onPane(pane('working'), scope, VAULT);
		const next = {};
		nudger.retainScope(next);
		expect(nudger.active).toBe(false);
		nudger.onPane(pane('working'), next, VAULT);
		nudger.forgetScope(next);
		expect(nudger.active).toBe(false);
	});

	it('keeps checking while another agent still works', async () => {
		nudger.onPane(pane('working', VAULT, 'w1:p1'), scope, VAULT);
		nudger.onPane(pane('working', VAULT, 'w1:p2'), scope, VAULT);
		nudger.forget('w1:p1', scope);
		expect(nudger.active).toBe(true);
		await advance(NUDGE_TAIL_MS * 2);
		disk.set('a.md', { mtime: now - 10_000, size: 20 });
		await advance(NUDGE_POLL_MS);
		expect(nudged).toEqual(['a.md']);
	});
});
