/**
 * Read aloud's memory of audio (#206): a source's pieces as they came back,
 * kept in memory for the session, so playing an answer again costs no
 * request. The encoded bytes are kept, not the decoded samples, which are
 * ten times the size; decoding again is quick.
 *
 * An entry is a source under one chain of profiles (`chainSignature`); its
 * pieces are keyed by their text, so an answer that grew reuses what it had.
 * It remembers the profile it was spoken with, so a replay stays on it.
 * The least recently used entries go past a limit.
 *
 * Shared by both halves.
 */

import type { Spoken } from './reading';

/** One source's audio under one chain. */
export interface CacheEntry {
	/** The profile that spoke it, once one has. */
	pinned: string | null;
	pieces: Map<string, Spoken>;
}

export class AudioCache {
	private readonly entries = new Map<string, CacheEntry>();

	constructor(private readonly limit = 24) {}

	/** The entry for `key`, made empty when there is none, and now the most recent. */
	entry(key: string): CacheEntry {
		let entry = this.entries.get(key);
		if (entry) this.entries.delete(key);
		else entry = { pinned: null, pieces: new Map() };
		this.entries.set(key, entry);
		while (this.entries.size > this.limit) {
			const oldest = this.entries.keys().next().value;
			if (oldest === undefined) break;
			this.entries.delete(oldest);
		}
		return entry;
	}

	/** Whether `key` has an entry, without touching its place. */
	has(key: string): boolean {
		return this.entries.has(key);
	}

	clear(): void {
		this.entries.clear();
	}
}
