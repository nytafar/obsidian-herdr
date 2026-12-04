/**
 * The Obsidian half of {@link VaultNudger} (#67): which notes are open, what
 * the disk holds, and the nudge itself. Desktop only, like the nudger.
 */

import { Notice, TextFileView, type App } from 'obsidian';
import type { OpenFile, VaultNudgeHost } from './vaultNudge';

/** What {@link viewIsDirty} reads off a text view. */
export interface DirtyProbe {
	/** Obsidian's own flag, set by an edit and cleared by the save; not in the API. */
	dirty?: unknown;
	data: string;
	getViewData(): string;
}

/**
 * Whether a text view holds edits not yet on disk. Obsidian's `dirty` flag,
 * which an edit sets and the start of a save clears (read in 1.15.1's
 * `TextFileView`; it is not in the API). Without the flag, the editor's text
 * against the last loaded or saved `data`: a wrong "dirty" only skips a
 * reload, a wrong "clean" would replace the user's edits.
 */
export function viewIsDirty(view: DirtyProbe): boolean {
	if (typeof view.dirty === 'boolean') return view.dirty;
	try {
		return view.getViewData() !== view.data;
	} catch {
		return true;
	}
}

export function obsidianNudgeHost(app: App): VaultNudgeHost {
	return {
		now: () => Date.now(),
		openFiles: () => {
			const byPath = new Map<string, OpenFile>();
			app.workspace.iterateAllLeaves((leaf) => {
				const view = leaf.view;
				if (!(view instanceof TextFileView) || !view.file) return;
				const file = view.file;
				const dirty = viewIsDirty(view);
				const known = byPath.get(file.path);
				if (known) known.dirty ||= dirty;
				else byPath.set(file.path, { path: file.path, mtime: file.stat.mtime, size: file.stat.size, dirty });
			});
			return [...byPath.values()];
		},
		stat: async (path) => {
			const stat = await app.vault.adapter.stat(path);
			return stat && stat.type === 'file' ? { mtime: stat.mtime, size: stat.size } : null;
		},
		nudge: (path) => {
			const file = app.vault.getFileByPath(path);
			if (file) app.vault.trigger('modify', file);
		},
		changedUnderEdits: (path) => {
			new Notice(`Gjetr: "${path}" changed on disk while it has unsaved edits. Saving it keeps your version.`);
		},
	};
}
