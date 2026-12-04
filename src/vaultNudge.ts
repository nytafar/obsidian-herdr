/**
 * Nudges Obsidian when an agent wrote a note the user has open (#67).
 *
 * Agents write the vault on disk, beside Obsidian rather than through it, and
 * Obsidian's file watcher misses some of those writes (macOS, iCloud), so an
 * open note can go on showing what it held before the agent's edit. This
 * compares each open note's size and modified time as Obsidian knows them
 * with the disk's, and where the disk moved on and Obsidian did not notice,
 * fires the vault's `modify` for that file, which makes its open views read
 * it again.
 *
 * The producer is a check, not a watcher: it runs while an agent whose
 * working directory meets the vault is working, about once a second, and a
 * few seconds past the end of its turn. A watcher would lean on the very
 * event delivery that failed, and it would watch the whole vault where only
 * the open notes matter; a stat of each open note costs next to nothing and
 * nothing at all while no agent works. It sees any write that lands on this
 * machine's disk, whichever runtime made it, including a remote agent's
 * write once a sync tool has brought it here while that agent still works.
 *
 * It never opens a file, never moves focus, and leaves a note with unsaved
 * edits alone, saying so once in a quiet notice. A write Obsidian already knows of (its own watcher saw it, or
 * the plugin wrote through the vault) leaves the stats equal and so is never
 * nudged; a write the plugin makes past the vault calls {@link VaultNudger.ownWrite}.
 *
 * Desktop only: nothing writes a phone's vault from an agent. Timers come from
 * `hostTimers.ts`, so this module needs nothing from Node.
 */

import { clearTimer, setTimer, type HostTimer } from './hostTimers';
import { isUnderPath } from './paths';

/** How often the check runs while an agent works. */
export const NUDGE_POLL_MS = 1000;
/**
 * How old a change on disk must be before it is nudged. Obsidian's own watcher
 * usually reports a write well inside this, and the check then finds nothing
 * to do; an agent writing the same file twice in a row is nudged once, after
 * the second.
 */
export const NUDGE_SETTLE_MS = 500;
/** How long the check runs on after the last agent stopped working. */
export const NUDGE_TAIL_MS = 3000;
/** How long a write the plugin announced is its own. */
export const OWN_WRITE_MS = 2000;

/** A note open in some view, with what Obsidian believes its file to be. */
export interface OpenFile {
	/** Vault-relative path. */
	path: string;
	/** Obsidian's `TFile.stat`. */
	mtime: number;
	size: number;
	/** Some view of it holds edits not yet saved. */
	dirty: boolean;
}

export interface DiskStat {
	mtime: number;
	size: number;
}

/** What the nudger remembers about one path between checks. */
export interface PathMemo {
	/** Disk mtime last nudged for, or accepted as the plugin's own. */
	handledMtime?: number;
	/** Until when a change on disk is the plugin's own write. */
	ownWriteUntil?: number;
	/** Disk mtime the user was last told about, under unsaved edits. */
	warnedMtime?: number;
}

export type NudgeDecision =
	/** Fire `modify`. */
	| 'nudge'
	/** Disk and Obsidian agree, or this change was handled already. */
	| 'none'
	/** Changed, but too recently: look again. */
	| 'settling'
	/** Changed under unsaved edits: leave the buffer alone. */
	| 'dirty'
	/** Changed by the plugin itself: remember it as handled. */
	| 'own';

/** Decides what one open note needs. Pure: the memo is the caller's to update. */
export function decideNudge(file: OpenFile, disk: DiskStat | null, now: number, memo: PathMemo | undefined): NudgeDecision {
	if (!disk) return 'none';
	if (disk.mtime === file.mtime && disk.size === file.size) return 'none';
	if (memo?.handledMtime === disk.mtime) return 'none';
	if (memo?.ownWriteUntil !== undefined && now < memo.ownWriteUntil) return 'own';
	// A clock ahead of ours (a synced file) counts as settled, never as forever new.
	const age = now - disk.mtime;
	if (age >= 0 && age < NUDGE_SETTLE_MS) return 'settling';
	if (file.dirty) return 'dirty';
	return 'nudge';
}

/**
 * Whether an agent working in `cwd` can be writing the vault at `vaultRoot`:
 * it works inside the vault, or the vault lies inside its folder. Both paths
 * on the agent's machine. An agent elsewhere starts no checks.
 */
export function agentMeetsVault(cwd: string, vaultRoot: string | undefined): boolean {
	if (!cwd || !vaultRoot) return false;
	return isUnderPath(cwd, vaultRoot) || isUnderPath(vaultRoot, cwd);
}

export interface VaultNudgeHost {
	now(): number;
	/** Every note open in a view, one entry per path. */
	openFiles(): OpenFile[];
	/** The file on disk, null when it is gone or unreadable. */
	stat(path: string): Promise<DiskStat | null>;
	/** Fires the vault's `modify` for `path`. */
	nudge(path: string): void;
	/**
	 * `path` changed on disk under unsaved edits and was left alone. Told once
	 * per change: saving the note will write the user's version over it.
	 */
	changedUnderEdits(path: string): void;
}

/** The pane fields the nudger reads. */
export interface NudgePane {
	paneId: string;
	agentStatus: string;
	cwd: string;
}

/**
 * Runs {@link decideNudge} over the open notes while agents that meet the vault
 * work. Feed it every pane a scope adds or changes, and the ones it removes;
 * `scope` is any object standing for one connection's scope, so a replaced
 * scope's panes can go with it.
 */
export class VaultNudger {
	private readonly working = new Map<object, Set<string>>();
	private readonly memos = new Map<string, PathMemo>();
	private timer: HostTimer | null = null;
	private tailUntil = 0;
	private settling = false;
	private checking = false;
	private disposed = false;

	constructor(private readonly host: VaultNudgeHost) {}

	/** A pane `scope` added or changed, whose vault is at `vaultRoot` on the agent's machine. */
	onPane(pane: NudgePane, scope: object, vaultRoot: string | undefined): void {
		if (pane.agentStatus === 'working' && agentMeetsVault(pane.cwd, vaultRoot)) {
			const panes = this.working.get(scope) ?? new Set<string>();
			panes.add(pane.paneId);
			this.working.set(scope, panes);
			this.schedule();
		} else {
			this.forget(pane.paneId, scope);
		}
	}

	/** A pane that left `scope`. */
	forget(paneId: string, scope: object): void {
		const panes = this.working.get(scope);
		if (!panes?.delete(paneId)) return;
		if (panes.size === 0) this.working.delete(scope);
		this.stopped();
	}

	/** Drops every pane of `scope`, e.g. it now scopes another workspace. */
	forgetScope(scope: object): void {
		if (this.working.delete(scope)) this.stopped();
	}

	/** Drops every pane of a scope other than `current`, which replaced them. */
	retainScope(current: object | null): void {
		let dropped = false;
		for (const scope of [...this.working.keys()]) {
			if (scope !== current) dropped = this.working.delete(scope) || dropped;
		}
		if (dropped) this.stopped();
	}

	/** Some agent meeting the vault is working. */
	get active(): boolean {
		return this.working.size > 0;
	}

	/**
	 * The plugin is about to write `path` (vault-relative) past the vault API:
	 * the change that write makes is not nudged.
	 */
	ownWrite(path: string): void {
		const memo = this.memos.get(path) ?? {};
		memo.ownWriteUntil = this.host.now() + OWN_WRITE_MS;
		this.memos.set(path, memo);
	}

	dispose(): void {
		this.disposed = true;
		clearTimer(this.timer);
		this.timer = null;
		this.working.clear();
		this.memos.clear();
	}

	/** One pass over the open notes. Public for the tests; the timer calls it. */
	async check(): Promise<void> {
		if (this.checking || this.disposed) return;
		this.checking = true;
		let settling = false;
		try {
			const files = this.host.openFiles();
			const open = new Set(files.map((file) => file.path));
			// Memos of notes no longer open would only grow; an own-write mark stays its while.
			for (const [path, memo] of this.memos) {
				if (!open.has(path) && (memo.ownWriteUntil ?? 0) <= this.host.now()) this.memos.delete(path);
			}
			for (const file of files) {
				const disk = await this.host.stat(file.path).catch(() => null);
				if (this.disposed) return;
				const memo = this.memos.get(file.path);
				const decision = decideNudge(file, disk, this.host.now(), memo);
				if (decision === 'settling') settling = true;
				if ((decision === 'nudge' || decision === 'own') && disk) {
					this.memos.set(file.path, { ...memo, handledMtime: disk.mtime });
				}
				if (decision === 'nudge') this.host.nudge(file.path);
				if (decision === 'dirty' && disk && memo?.warnedMtime !== disk.mtime) {
					this.memos.set(file.path, { ...memo, warnedMtime: disk.mtime });
					this.host.changedUnderEdits(file.path);
				}
			}
		} finally {
			this.checking = false;
			this.settling = settling;
		}
	}

	private stopped(): void {
		if (this.active) return;
		this.tailUntil = this.host.now() + NUDGE_TAIL_MS;
		// The turn's last write is looked for at once, not a poll later.
		clearTimer(this.timer);
		this.timer = null;
		this.schedule(0);
	}

	private schedule(delay = NUDGE_POLL_MS): void {
		if (this.timer || this.disposed) return;
		this.timer = setTimer(() => {
			this.timer = null;
			void this.check().finally(() => {
				if (this.active || this.settling || this.host.now() < this.tailUntil) this.schedule();
			});
		}, delay);
	}
}
