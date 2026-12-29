/**
 * The command catalog (issues #98, #137): what a `/` in the prompt box may
 * offer, as the prompt box sees it, whichever agent the pane runs.
 *
 * Where the entries come from is the agent's (`AgentFormat.commands`,
 * `../agents/format.ts`): Claude Code's are its command and skill files in
 * three scopes plus a list of built-ins (`../agents/claude/commands.ts`);
 * another agent's may be a fixed list compiled into it. Where they are read
 * is the runtime's (`NativeSessionAdapter.commandCatalog`): this machine's
 * files, or another machine's over the runtime's connection. This module is
 * the part neither decides: the entry, its scope's precedence, matching a
 * query and the usage counts (#149).
 */

/** How long a loaded catalog is reused before it is read again. */
export const CATALOG_TTL_MS = 5000;

/** Where an entry came from; also its precedence, highest first. */
export type CommandScope = 'project' | 'user' | 'plugin' | 'builtin';

/** A command, a skill or a built-in: one thing a `/` can offer. */
export interface CatalogEntry {
	/** What is typed after the slash (or its {@link CatalogEntry.trigger}), namespaces included: `ns:deep`. */
	name: string;
	scope: CommandScope;
	kind: 'command' | 'skill' | 'builtin';
	/** What the entry says it does, empty when it says nothing. */
	description: string;
	/** What its arguments are, empty when it says nothing. */
	argumentHint: string;
	/** The file it was read from, symlinks resolved; null for a built-in. */
	path: string | null;
	/**
	 * Other names the agent accepts for it, without the slash: Claude's `/rc`
	 * for `/remote-control`. Only built-ins have them; a pick still inserts
	 * {@link CatalogEntry.name}.
	 */
	aliases?: readonly string[];
	/**
	 * What it is typed after, where that is not `/`: Codex names a skill with
	 * `$`, anywhere in a prompt. A `/` does not offer such an entry.
	 */
	trigger?: '$';
}

/** Scope order, strongest first. A name is taken by the first scope that has it. */
export const SCOPE_ORDER: readonly CommandScope[] = ['project', 'user', 'plugin', 'builtin'];

/** One entry per name, the strongest scope's, in name order. */
export function byPrecedence(found: readonly CatalogEntry[]): CatalogEntry[] {
	const byName = new Map<string, CatalogEntry>();
	for (const scope of SCOPE_ORDER) {
		for (const entry of found) {
			// The scopes are pushed nearest-first within a scope too, so the first
			// entry of a name in a scope is the one that wins it.
			if (entry.scope === scope && !byName.has(entry.name)) byName.set(entry.name, entry);
		}
	}
	return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * How often each command has been picked from the `/` popover, by name (#149):
 * kept in the plugin's data, so the commands a user reaches for come first.
 */
export type CommandUsage = Readonly<Record<string, number>>;

/** A stored usage map with anything that is not a positive count dropped. */
export function normalizeCommandUsage(value: unknown): Record<string, number> {
	const result: Record<string, number> = {};
	if (!value || typeof value !== 'object' || Array.isArray(value)) return result;
	for (const [name, count] of Object.entries(value as Record<string, unknown>)) {
		if (name !== '' && typeof count === 'number' && Number.isFinite(count) && count >= 1) {
			result[name] = Math.floor(count);
		}
	}
	return result;
}

/** The usage map with one more pick of `name`; the map given is not changed. */
export function withCommandUsed(usage: CommandUsage, name: string): Record<string, number> {
	const next = normalizeCommandUsage(usage);
	next[name] = (next[name] ?? 0) + 1;
	return next;
}

/**
 * The entries a query offers. Matching is case-insensitive and on the name
 * and the aliases only: a description is there to be read, not to be searched.
 *
 * A typed query ranks prefix matches before substring matches, then the more
 * used before the less (#149), then by name, whatever the scope: a project
 * command that starts with the query must not sit under a built-in that only
 * contains it. A bare `/` lists everything grouped by scope, in precedence
 * order (project, user, plugin, built-in), by use and then name inside a group.
 *
 * **Aliases** count for less than names. A query that *is* an alias is a
 * prefix match sorted as if the entry were called by it, so `/rc` puts
 * `/remote-control` first, ahead of a `/rclone` and behind a command whose own
 * name is `rc`. A query an alias only starts with is a substring-tier match,
 * and an alias that merely contains the query matches nothing: `/re` must not
 * fill up with everything that has a `re…` alias.
 */
export function matchCommands(
	entries: CatalogEntry[],
	query: string,
	usage: CommandUsage = {},
): CatalogEntry[] {
	const needle = query.toLowerCase();
	// `key` is what an entry sorts by inside a tier; `byAlias` puts a real name
	// before an alias that reads the same.
	const ranked: { entry: CatalogEntry; tier: number; key: string; byAlias: boolean }[] = [];
	for (const entry of entries) {
		const name = entry.name.toLowerCase();
		const aliases = (entry.aliases ?? []).map((alias) => alias.toLowerCase());
		const hit = (tier: number, key = entry.name, byAlias = false): void => {
			ranked.push({ entry, tier, key, byAlias });
		};
		if (needle === '') hit(SCOPE_ORDER.indexOf(entry.scope));
		else if (name.startsWith(needle)) hit(0);
		else if (aliases.includes(needle)) hit(0, needle, true);
		else if (name.includes(needle) || aliases.some((alias) => alias.startsWith(needle))) hit(1);
	}
	const uses = (entry: CatalogEntry): number => usage[entry.name] ?? 0;
	return ranked
		.sort(
			(a, b) =>
				a.tier - b.tier ||
				uses(b.entry) - uses(a.entry) ||
				a.key.localeCompare(b.key) ||
				Number(a.byAlias) - Number(b.byAlias) ||
				a.entry.name.localeCompare(b.entry.name),
		)
		.map(({ entry }) => entry);
}

/** Where a `/` list comes from for one runtime: this machine, or another. */
export interface CommandCatalogSource {
	/**
	 * The catalog for a pane's cwd on that runtime's machine: at once when it
	 * is known, else a promise that settles on what could be read in time.
	 * `paneId` names the pane, for a source whose user scope depends on the
	 * pane's own agent process (a herdr pane's `CLAUDE_CONFIG_DIR`, issue #132).
	 */
	catalog(cwd: string, paneId?: string): CatalogEntry[] | Promise<CatalogEntry[]>;
	/**
	 * Starts reading the catalog for `cwd` ahead of the first `/`, for a
	 * source that reads slowly (another machine's). Absent where reading is
	 * cheap.
	 */
	prefetch?(cwd: string, paneId?: string): void;
}

/** The name a scope root would be shown under. Exported for the suggest (#98). */
export function scopeLabel(scope: CommandScope): string {
	if (scope === 'builtin') return 'Built-in';
	return `${scope[0]?.toUpperCase() ?? ''}${scope.slice(1)}`;
}

/**
 * The group an entry is listed with where the list can be narrowed to one:
 * what its chip says, of more than one, and the groups' order (the scopes',
 * a scope's commands before its skills).
 */
export function entryGroup(entry: Pick<CatalogEntry, 'scope' | 'kind'>): { label: string; order: number } {
	const badge = entryBadge(entry);
	return { label: badge === 'Built-in' ? badge : `${badge}s`, order: SCOPE_ORDER.indexOf(entry.scope) * 2 + (entry.kind === 'skill' ? 1 : 0) };
}

/**
 * What an entry is, in a word or two: the chip on its row of the `/` popover.
 * A built-in command is "Built-in", a skill the agent ships is "Bundled
 * skill", and a file's is its scope and kind, "User skill" or "Project
 * command".
 */
export function entryBadge(entry: Pick<CatalogEntry, 'scope' | 'kind'>): string {
	if (entry.scope === 'builtin') return entry.kind === 'skill' ? 'Bundled skill' : 'Built-in';
	return `${scopeLabel(entry.scope)} ${entry.kind === 'skill' ? 'skill' : 'command'}`;
}
