/**
 * The newest lines of the transcripts a herdr-core connection read lately,
 * in memory, per runtime and path: what lets a view reopened on an agent,
 * or switched back to, paint at once with no round trip, and what "Load
 * earlier turns" folds from memory instead of reading again
 * (`./transcriptSource.ts`).
 *
 * Memory only, never written anywhere: transcript text does not belong
 * under `.obsidian`. Bounded three ways: lines are dropped from the front of
 * an entry past {@link DEFAULT_ENTRY_CHARS}, the least recently used entry
 * goes past {@link DEFAULT_CACHE_ENTRIES} entries or {@link DEFAULT_CACHE_CHARS}
 * characters in all. An entry always keeps its last line, whatever its size,
 * since that line is what the next read is anchored on.
 *
 * What an entry holds is what a tail delivered, whole lines with their
 * newlines, blank ones included, so line numbers stay hc's. Nothing here
 * says the file still reads so; the tail that takes an entry checks it
 * through its ordinary anchored read, and starts over when it does not.
 */

/** The most entries kept: a handful of agents switched between. */
export const DEFAULT_CACHE_ENTRIES = 16;
/** All entries together, in characters (a phone's memory). */
export const DEFAULT_CACHE_CHARS = 4 * 1024 * 1024;
/** One entry, in characters: four times what a tail reads first. */
export const DEFAULT_ENTRY_CHARS = 1024 * 1024;

/** The newest lines of one file, as a tail read them. */
export interface CachedTail {
	/** The line number of `lines[0]`, from 1. */
	readonly first: number;
	/** Whole lines, newline and all; never empty. */
	readonly lines: readonly string[];
	/** Line 1 of the file, newline and all, which tells it from another. */
	readonly head: string;
}

interface Entry {
	first: number;
	lines: string[];
	head: string;
	chars: number;
}

export interface TranscriptCacheLimits {
	entries?: number;
	chars?: number;
	entryChars?: number;
}

export class HcTranscriptCache {
	private readonly entries = new Map<string, Entry>();
	private chars = 0;
	private readonly maxEntries: number;
	private readonly maxChars: number;
	private readonly entryChars: number;

	constructor(limits: TranscriptCacheLimits = {}) {
		this.maxEntries = Math.max(1, limits.entries ?? DEFAULT_CACHE_ENTRIES);
		this.maxChars = Math.max(1, limits.chars ?? DEFAULT_CACHE_CHARS);
		this.entryChars = Math.max(1, limits.entryChars ?? DEFAULT_ENTRY_CHARS);
	}

	/** The entry for `key`, as it stands now (a copy), marked as used; undefined when there is none. */
	get(key: string): CachedTail | undefined {
		const entry = this.entries.get(key);
		if (!entry) return undefined;
		this.entries.delete(key);
		this.entries.set(key, entry);
		return { first: entry.first, lines: entry.lines.slice(), head: entry.head };
	}

	/** Whether there is an entry for `key`, without marking it used. */
	has(key: string): boolean {
		return this.entries.has(key);
	}

	/** Line `line` of `key`'s file, when the entry holds it. */
	line(key: string, line: number): string | undefined {
		const entry = this.entries.get(key);
		if (!entry || line < entry.first) return undefined;
		return entry.lines[line - entry.first];
	}

	/**
	 * Lines `first..` of the file whose line 1 is `head`, as a tail just
	 * delivered them. Joined onto the entry when they follow on from it or
	 * overlap it (only the lines past its end are new); in place of it when
	 * they leave a gap or come from another file.
	 */
	record(key: string, first: number, lines: readonly string[], head: string): void {
		if (!lines.length) return;
		const entry = this.entries.get(key);
		if (entry && entry.head === head && first <= entry.first + entry.lines.length) {
			const fresh = lines.slice(entry.first + entry.lines.length - first);
			if (!fresh.length) return;
			entry.lines.push(...fresh);
			const added = length(fresh);
			entry.chars += added;
			this.chars += added;
			this.entries.delete(key);
			this.entries.set(key, entry);
			this.trim(entry);
		} else {
			this.drop(key);
			const next: Entry = { first, lines: lines.slice(), head, chars: length(lines) };
			this.entries.set(key, next);
			this.chars += next.chars;
			this.trim(next);
		}
		this.evict(key);
	}

	/** Forgets `key`'s file: it was replaced or truncated. */
	drop(key: string): void {
		const entry = this.entries.get(key);
		if (!entry) return;
		this.entries.delete(key);
		this.chars -= entry.chars;
	}

	/** Characters held in all, for tests and the bound. */
	get size(): number {
		return this.chars;
	}

	/** Drops lines from the front of an entry past its bound, never its last. */
	private trim(entry: Entry): void {
		let drop = 0;
		let chars = entry.chars;
		while (chars > this.entryChars && drop < entry.lines.length - 1) {
			chars -= (entry.lines[drop] as string).length;
			drop++;
		}
		if (!drop) return;
		entry.lines.splice(0, drop);
		entry.first += drop;
		this.chars -= entry.chars - chars;
		entry.chars = chars;
	}

	/** Drops the least recently used entries past the bounds, `keep` last of all. */
	private evict(keep: string): void {
		for (const key of [...this.entries.keys()]) {
			if (this.entries.size <= this.maxEntries && this.chars <= this.maxChars) return;
			if (key !== keep) this.drop(key);
		}
	}
}

function length(lines: readonly string[]): number {
	let chars = 0;
	for (const line of lines) chars += line.length;
	return chars;
}
