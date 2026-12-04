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
 * newlines, blank ones included, so line numbers stay the file's. Nothing
 * here says the file still reads so; the tail that takes an entry checks it
 * through its ordinary anchored read, and starts over when it does not.
 *
 * Which file an entry is of, and where reading goes on after its last line,
 * are the source's own and opaque here: hc's `file.read` source names the
 * file by its line 1 and reads on by line count; a relay's tail (spec-relay-v2,
 * section 4.4) names it by its epoch and reads on from a byte offset. The
 * cache compares the identity for equality and hands the position back.
 *
 * The phone keeps the entries across an app kill (`../mobile/tailStore.ts`),
 * which is why the cache says when an entry changed ({@link onChange}) and
 * takes one back without a tail ({@link seed}).
 */

/** The most entries kept: a handful of agents switched between. */
export const DEFAULT_CACHE_ENTRIES = 16;
/** All entries together, in characters (a phone's memory). */
export const DEFAULT_CACHE_CHARS = 4 * 1024 * 1024;
/** One entry, in characters: four times what a tail reads first. */
export const DEFAULT_ENTRY_CHARS = 1024 * 1024;

/** The newest lines of one file, as a tail read them. */
export interface CachedTail<P = unknown> {
	/** The line number of `lines[0]`, from 1. */
	readonly first: number;
	/** Whole lines, newline and all; never empty. */
	readonly lines: readonly string[];
	/**
	 * Which file this is, as the source tells one from another at the same
	 * path (hc: its line 1, newline and all; a relay: the epoch). Compared
	 * for equality only.
	 */
	readonly identity: string;
	/**
	 * Where the source reads on from, just past the last line (hc: the count
	 * of lines; a relay: a byte offset). Opaque here, and kept as data: the
	 * phone stores it, so it must survive JSON.
	 */
	readonly position: P;
}

interface Entry {
	first: number;
	lines: string[];
	identity: string;
	position: unknown;
	chars: number;
}

/** Why an entry changed: new lines, the file gone or replaced, or room made for others. */
export type CacheChange = 'record' | 'use' | 'drop' | 'evict';

export interface TranscriptCacheLimits {
	entries?: number;
	chars?: number;
	entryChars?: number;
}

export class HcTranscriptCache {
	private readonly entries = new Map<string, Entry>();
	private readonly listeners = new Set<(key: string, change: CacheChange) => void>();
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
		this.emit(key, 'use');
		return copy(entry);
	}

	/** The entry for `key` (a copy), without marking it used; for keeping it elsewhere. */
	peek(key: string): CachedTail | undefined {
		const entry = this.entries.get(key);
		return entry ? copy(entry) : undefined;
	}

	/** The keys held, least recently used first. */
	keys(): string[] {
		return [...this.entries.keys()];
	}

	/**
	 * Puts back an entry kept elsewhere (the phone's own copy, after an app
	 * kill), as the least recently used, unless one is held already: what
	 * memory holds is newer. Bounded as any entry; says nothing to
	 * {@link onChange}, since nothing changed.
	 */
	seed(key: string, tail: CachedTail): void {
		if (this.entries.has(key) || !tail.lines.length) return;
		const entry: Entry = {
			first: tail.first,
			lines: tail.lines.slice(),
			identity: tail.identity,
			position: tail.position,
			chars: length(tail.lines),
		};
		const rest = [...this.entries];
		this.entries.clear();
		this.entries.set(key, entry);
		for (const [other, held] of rest) this.entries.set(other, held);
		this.chars += entry.chars;
		this.trim(entry);
		// Past the bounds, the seed goes first, being the least recent: what
		// memory holds stays.
		this.evictQuietly(rest.at(-1)?.[0] ?? key);
	}

	/** Calls `listener` with each key whose entry changed, and why; returns the release. */
	onChange(listener: (key: string, change: CacheChange) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/** Forgets every entry whose key passes `test`, or all of them; says nothing to {@link onChange}. */
	clear(test?: (key: string) => boolean): void {
		for (const [key, entry] of [...this.entries]) {
			if (test && !test(key)) continue;
			this.entries.delete(key);
			this.chars -= entry.chars;
		}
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
	 * Lines `first..` of the file named `identity`, as a tail just delivered
	 * them, with the source's `position` past the last of them. Joined onto
	 * the entry when they follow on from it or overlap it (only the lines
	 * past its end are new); in place of it when they leave a gap or come
	 * from another file.
	 */
	record(key: string, first: number, lines: readonly string[], identity: string, position: unknown): void {
		if (!lines.length) return;
		const entry = this.entries.get(key);
		if (entry && entry.identity === identity && first <= entry.first + entry.lines.length) {
			const fresh = lines.slice(entry.first + entry.lines.length - first);
			if (!fresh.length) return;
			entry.position = position;
			entry.lines.push(...fresh);
			const added = length(fresh);
			entry.chars += added;
			this.chars += added;
			this.entries.delete(key);
			this.entries.set(key, entry);
			this.trim(entry);
		} else {
			this.remove(key);
			const next: Entry = { first, lines: lines.slice(), identity, position, chars: length(lines) };
			this.entries.set(key, next);
			this.chars += next.chars;
			this.trim(next);
		}
		this.emit(key, 'record');
		this.evict(key);
	}

	/** Forgets `key`'s file: it was replaced or truncated. */
	drop(key: string): void {
		if (this.remove(key)) this.emit(key, 'drop');
	}

	private remove(key: string): boolean {
		const entry = this.entries.get(key);
		if (!entry) return false;
		this.entries.delete(key);
		this.chars -= entry.chars;
		return true;
	}

	private emit(key: string, change: CacheChange): void {
		for (const listener of [...this.listeners]) listener(key, change);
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
			if (key !== keep && this.remove(key)) this.emit(key, 'evict');
		}
	}

	/** As {@link evict}, saying nothing: a seed going in, or not fitting. */
	private evictQuietly(keep: string): void {
		for (const key of [...this.entries.keys()]) {
			if (this.entries.size <= this.maxEntries && this.chars <= this.maxChars) return;
			if (key !== keep) this.remove(key);
		}
	}
}

function copy(entry: Entry): CachedTail {
	return { first: entry.first, lines: entry.lines.slice(), identity: entry.identity, position: entry.position };
}

function length(lines: readonly string[]): number {
	let chars = 0;
	for (const line of lines) chars += line.length;
	return chars;
}
