/**
 * Claude Code's command catalog (issues #98, #137), behind the agent seam
 * (`../format.ts`); the entry, matching and usage are the neutral
 * `../../native/commandCatalog.ts`.
 *
 * What a `/` in the prompt box may offer: Claude Code's own commands and
 * skills, from the three places it reads them, plus the built-ins it carries
 * itself. Nothing here talks to Claude; the catalog is the file tree, read on
 * demand, which is also why it is a plain module with no `obsidian` import and
 * a temp tree for a test.
 *
 * **The scopes**, in the order that wins a name (design:
 * `findings/native-view-design.md`):
 *
 *   1. **project** — `.claude/commands` and `.claude/skills` in the pane's cwd
 *      and every directory above it up to the repository root, the nearer
 *      directory winning. The walk stops at the repository root because a
 *      sibling checkout's commands are not this project's.
 *   2. **user** — `~/.claude/commands` and `~/.claude/skills`.
 *   3. **plugin** — the `commands` and `skills` of every plugin named in
 *      `~/.claude/plugins/installed_plugins.json`, at its `installPath`,
 *      under the plugin's name: `norsk:korrektur`. A plugin the settings turn
 *      off is left out, and so is one installed for another project.
 *   4. **builtin** — {@link BUILTIN_COMMANDS}, a static list.
 *
 * **Symlinks are followed and resolved.** `~/.claude/skills` on this machine is
 * half symlinks into other checkouts, so a catalog that skipped them would be
 * missing most of what a user types. Every entry reports the real path it was
 * read from, and a link cycle cannot loop the walk: a real path is visited once.
 *
 * A command's name is its file name without `.md`, namespaced by the folders
 * under the scope root with `:` — `commands/ns/deep.md` is `/ns:deep` — and a
 * skill's name is its directory's. The description and the argument hint come
 * from the file's frontmatter. What only the model may use (`user-invocable:
 * false`) and what the user has turned off (`skillOverrides`) is left out:
 * Claude does not take it as a command. Checked against the list Claude Code
 * 2.1.348 gives of itself (`slash_commands` in the `init` message of
 * `claude -p /context --output-format stream-json --verbose`).
 *
 * **One walk, two filesystems.** Everything above runs over a
 * {@link CatalogFs}: this machine's files for a local runtime, and for a
 * herdr-core runtime over SSH a snapshot of the remote machine's tree, read
 * in one `machine.exec` (`../../hc/commandCatalog.ts`). The names,
 * namespaces, precedence and frontmatter rules are this module's either way.
 */

import { nodeFs, nodeOs, nodePath as localPath } from '../../nodeOnDemand';
import {
	byPrecedence,
	CATALOG_TTL_MS,
	type CatalogEntry,
	type CommandCatalogSource,
	type CommandScope,
} from '../../native/commandCatalog';

/**
 * The filesystem a catalog is read from. Every method is forgiving: a
 * directory that is not there, a dangling symlink and a file that cannot be
 * read are all "nothing here", never a throw.
 */
export interface CatalogFs {
	/** The path rules of that filesystem's machine. */
	readonly path: Pick<typeof import('node:path').posix, 'join' | 'dirname' | 'sep'>;
	/** The names in a directory, unsorted; empty when it cannot be listed. */
	readdir(dir: string): string[];
	/** True for anything at `path`, symlinks followed. */
	exists(path: string): boolean;
	/** True for a directory, and for a symlink that points at one. */
	isDirectory(path: string): boolean;
	/** The path with every symlink resolved, or null when it does not resolve. */
	realpath(path: string): string | null;
	/** The file's text, or null when it cannot be read. */
	readFile(path: string): string | null;
}

/** How deep a scope root is walked. Deeper than any real command tree. */
const MAX_DEPTH = 6;

/** How far up from the cwd the project walk may go before giving up. */
const MAX_PROJECT_LEVELS = 32;

/** One built-in as written below: name, description, then any aliases. */
type BuiltinRow = readonly [name: string, description: string, aliases?: readonly string[]];

/** The rows as catalog entries of one kind. */
function builtinEntries(rows: readonly BuiltinRow[], kind: 'builtin' | 'skill'): CatalogEntry[] {
	return rows.map(([name, description, aliases]) => ({
		name,
		scope: 'builtin' as const,
		kind,
		description,
		argumentHint: '',
		path: null,
		...(aliases ? { aliases } : {}),
	}));
}

/**
 * Claude Code's own slash commands and the skills it bundles. A static list,
 * as the design says: the shipped set is not readable from anywhere on disk,
 * so it is written down here, read off the command objects in the Claude Code
 * 2.1.332 binary (each object's own `name`, `aliases` and `description`).
 *
 * Left out on purpose: hidden and removed commands (`/agents` is "(removed)"
 * there), internal ones, account and plan screens (`/login`, `/upgrade`,
 * `/usage-credits`, …), cloud-session and integration setup (`/teleport`,
 * `/ultraplan`, `/install-github-app`, …), and terminal-only settings the
 * native view has no use for (`/theme`, `/color`, `/tui`, `/terminal-setup`,
 * `/statusline`, `/scroll-speed`, `/keybindings`, `/copy`, …).
 */
export const BUILTIN_COMMANDS: CatalogEntry[] = [
	...builtinEntries(
		[
			['add-dir', 'Add a working directory to the session'],
			['autocompact', 'Set how full the context gets before it is summarized'],
			['background', 'Send the session to the background', ['bg']],
			['branch', 'Branch the conversation at this point'],
			['btw', 'Ask a side question without interrupting'],
			['cd', 'Move the session to another directory'],
			['clear', 'Start a new session with empty context', ['reset', 'new']],
			['compact', 'Compact the conversation'],
			['config', 'Open the settings', ['settings']],
			['context', 'Show what fills the context window'],
			['diff', 'Show uncommitted changes and per-turn diffs'],
			['effort', 'Set the model’s effort level'],
			['exit', 'Leave Claude Code', ['quit']],
			['export', 'Export the conversation'],
			['fast', 'Toggle fast mode'],
			['fork', 'Start a background agent with the whole conversation'],
			['goal', 'Set a goal Claude checks before stopping'],
			['help', 'Show the built-in help'],
			['hooks', 'Show the hook configuration'],
			['init', 'Write a CLAUDE.md for this project'],
			['insights', 'Report on your Claude Code sessions'],
			['mcp', 'Manage MCP servers'],
			['memory', 'Edit CLAUDE.md files and memory settings'],
			['model', 'Choose the model'],
			['output-style', 'Choose the output style'],
			['permissions', 'Edit the permission rules', ['allowed-tools']],
			['plan', 'Turn on plan mode or show the plan'],
			['plugin', 'Manage plugins', ['plugins', 'marketplace']],
			['recap', 'Write a one-line recap of the session'],
			['release-notes', 'Show the release notes'],
			['reload-plugins', 'Activate pending plugin changes'],
			['reload-skills', 'Pick up skills changed on disk'],
			['remote-control', 'Control this session from your phone or claude.ai/code', ['rc']],
			['rename', 'Rename the conversation', ['name']],
			['restart', 'Restart Claude Code and keep the session', ['update']],
			['resume', 'Resume an earlier session', ['continue']],
			['rewind', 'Restore earlier code, conversation or both', ['checkpoint', 'undo']],
			['sandbox', 'Configure the sandbox'],
			['skill-doctor', 'Show skills that cost context and go unused'],
			['skills', 'List the skills'],
			['status', 'Show version, account, model and MCP servers'],
			['subtask', 'Send a subagent off with the full context'],
			['tasks', 'Show the session’s background work', ['bashes']],
			['usage', 'Show cost, plan usage and activity', ['cost', 'stats']],
		],
		'builtin',
	),
	...builtinEntries(
		[
			['batch', 'Plan a large change; background agents each open a PR'],
			['code-review', 'Review the current diff or a PR for bugs', ['review']],
			['commit', 'Create a git commit'],
			['debug', 'Turn on debug logging and investigate a problem'],
			['doctor', 'Check the setup and fix what is wrong', ['checkup']],
			['fewer-permission-prompts', 'Pre-approve safe read-only commands from your usage'],
			['loop', 'Repeat a prompt or command on an interval', ['proactive']],
			['pr', 'Create a pull request'],
			['run', 'Launch the project’s app to see a change working'],
			['security-review', 'Review the pending changes for security risks'],
			['simplify', 'Clean up the changed code without changing behaviour'],
			['update-config', 'Change settings: hooks, permissions, environment'],
			['verify', 'Try the change and report whether it works'],
		],
		'skill',
	),
];

export interface CommandCatalogOptions {
	/** Home directory of the transcript's host. Defaults to this machine's. */
	home?: string;
	/**
	 * Claude's config directory, the user scope and the plugins file's home:
	 * `<home>/.claude` when not given, '' for none at all.
	 */
	configDir?: string;
	/** The pane's working directory: where the project scope starts. */
	cwd: string;
	/** Where it is all read; this machine's files when not given. */
	fs?: CatalogFs;
}

/**
 * The `.claude` directories of the project scope, nearest first: the cwd and
 * every directory above it, stopping at the one that holds `.git` — the
 * repository root — or at the filesystem root when there is none.
 *
 * `.git` counts whether it is a directory or a file: in a Git worktree, and in
 * a submodule, it is a file naming the real repository, and such a checkout is
 * a repository root like any other. A walk that went past it would offer the
 * commands of whatever directory the worktrees happen to sit in (#98).
 */
export function projectCommandRoots(cwd: string, fs: CatalogFs = localCatalogFs): string[] {
	const { join, dirname } = fs.path;
	const roots: string[] = [];
	// No cwd, as before herdr has reported the pane, is no project: a walk from
	// '' would read relative paths out of the plugin process's own directory.
	if (!cwd) return roots;
	let dir = cwd;
	for (let level = 0; level < MAX_PROJECT_LEVELS; level++) {
		roots.push(join(dir, '.claude'));
		if (fs.exists(join(dir, '.git'))) break;
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return roots;
}

/** One plugin Claude Code has installed: `norsk@market`, the project it is for (null for every one), and its folder. */
export interface InstalledPlugin {
	id: string;
	projectPath: string | null;
	path: string;
}

/** A JSON file's object, or an empty one where it is missing, broken or something else. */
function jsonObject(fs: CatalogFs, path: string): Record<string, unknown> {
	const raw = fs.readFile(path);
	if (raw === null) return {};
	try {
		const parsed: unknown = JSON.parse(raw);
		return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

/**
 * The plugins Claude Code has installed for a config directory, in the order
 * the file lists them. An unreadable or unexpected file is no plugins, never a
 * failure: the catalog is a convenience and a broken file must not stop a
 * prompt being typed.
 */
export function installedPlugins(configDir: string, fs: CatalogFs): InstalledPlugin[] {
	const { plugins } = jsonObject(fs, fs.path.join(configDir, 'plugins', 'installed_plugins.json'));
	if (typeof plugins !== 'object' || plugins === null) return [];
	const found: InstalledPlugin[] = [];
	for (const [id, installs] of Object.entries(plugins as Record<string, unknown>)) {
		for (const install of Array.isArray(installs) ? installs : []) {
			const { installPath, projectPath } = (install ?? {}) as { installPath?: unknown; projectPath?: unknown };
			if (typeof installPath !== 'string' || installPath === '') continue;
			found.push({ id, projectPath: typeof projectPath === 'string' && projectPath !== '' ? projectPath : null, path: installPath });
		}
	}
	return found;
}

/** What Claude's settings say of plugins and skills, by name; a nearer file's word wins. */
interface CatalogSettings {
	plugins: Record<string, unknown>;
	skills: Record<string, unknown>;
}

/** The settings files that count for `roots` (nearest first), the user's first and the nearest project's last. */
function catalogSettings(configDir: string, roots: readonly string[], fs: CatalogFs): CatalogSettings {
	const files = [
		...(configDir === '' ? [] : [fs.path.join(configDir, 'settings.json')]),
		...[...roots].reverse().flatMap((root) => [fs.path.join(root, 'settings.json'), fs.path.join(root, 'settings.local.json')]),
	];
	const settings: CatalogSettings = { plugins: {}, skills: {} };
	for (const file of files) {
		const { enabledPlugins, skillOverrides } = jsonObject(fs, file);
		if (typeof enabledPlugins === 'object') Object.assign(settings.plugins, enabledPlugins);
		if (typeof skillOverrides === 'object') Object.assign(settings.skills, skillOverrides);
	}
	return settings;
}

/**
 * Everything a `/` may offer for this pane, one entry per name: the scopes are
 * read strongest first and a name already taken is left alone.
 */
export function loadCommandCatalog(options: CommandCatalogOptions): CatalogEntry[] {
	const fs = options.fs ?? localCatalogFs;
	const configDir = options.configDir ?? fs.path.join(options.home ?? nodeOs().homedir(), '.claude');
	// Outside a repository the walk may come by the user's own folder, which is no project's.
	const roots = projectCommandRoots(options.cwd, fs).filter((root) => root !== configDir);
	const settings = catalogSettings(configDir, roots, fs);
	const found: CatalogEntry[] = [];
	for (const root of roots) found.push(...entriesUnder(root, 'project', fs));
	if (configDir !== '') {
		found.push(...entriesUnder(configDir, 'user', fs));
		for (const { id, projectPath, path } of installedPlugins(configDir, fs)) {
			if (settings.plugins[id] === false) continue;
			if (projectPath !== null && options.cwd !== projectPath && !options.cwd.startsWith(`${projectPath}${fs.path.sep}`)) continue;
			const plugin = id.split('@')[0] ?? id;
			for (const entry of entriesUnder(path, 'plugin', fs)) found.push({ ...entry, name: `${plugin}:${entry.name}` });
		}
	}
	found.push(...BUILTIN_COMMANDS);
	return byPrecedence(found).filter((entry) => settings.skills[entry.name] !== 'off');
}

/** The built-ins alone, in catalog order: what a remote that cannot be read offers. */
export function builtinCatalog(): CatalogEntry[] {
	return byPrecedence([...BUILTIN_COMMANDS]);
}

// -- Reading one scope ------------------------------------------------------

/** The commands and skills under one scope root (`<somewhere>/.claude` or a plugin). */
function entriesUnder(root: string, scope: CommandScope, fs: CatalogFs): CatalogEntry[] {
	return [
		...commandsUnder(fs.path.join(root, 'commands'), scope, fs),
		...skillsUnder(fs.path.join(root, 'skills'), scope, fs),
	];
}

/** Every `*.md` under a commands directory, folders becoming namespaces. */
function commandsUnder(dir: string, scope: CommandScope, fs: CatalogFs): CatalogEntry[] {
	const entries: CatalogEntry[] = [];
	for (const file of markdownFilesUnder(fs, dir, MAX_DEPTH, new Set())) {
		const name = file.relative.slice(0, -'.md'.length).split(fs.path.sep).join(':');
		const entry = entryFor(fs, name, scope, 'command', file.path);
		if (entry) entries.push(entry);
	}
	return entries;
}

/** Every `<skill>/SKILL.md` under a skills directory, links followed. */
function skillsUnder(dir: string, scope: CommandScope, fs: CatalogFs): CatalogEntry[] {
	const entries: CatalogEntry[] = [];
	for (const child of childNames(fs, dir)) {
		const skillFile = fs.path.join(dir, child, 'SKILL.md');
		const real = fs.realpath(skillFile);
		if (real === null) continue;
		const entry = entryFor(fs, child, scope, 'skill', real);
		if (entry) entries.push(entry);
	}
	return entries;
}

/** One entry, with whatever its frontmatter says; null for one the user cannot call. */
function entryFor(
	fs: CatalogFs,
	name: string,
	scope: CommandScope,
	kind: 'command' | 'skill',
	path: string,
): CatalogEntry | null {
	const front = frontmatter(fs.readFile(path) ?? '');
	if (front['user-invocable'] === 'false') return null;
	return {
		name,
		scope,
		kind,
		description: front.description ?? '',
		argumentHint: front['argument-hint'] ?? '',
		path,
	};
}

/**
 * Markdown files under `dir`, depth first, with the path relative to `dir` and
 * the real path on disk. `visited` holds real directory paths, so a symlink
 * that points back up is walked once and not forever.
 */
function markdownFilesUnder(
	fs: CatalogFs,
	dir: string,
	depth: number,
	visited: Set<string>,
	prefix = '',
): { relative: string; path: string }[] {
	if (depth <= 0) return [];
	const { join } = fs.path;
	const real = fs.realpath(dir);
	if (real === null || visited.has(real)) return [];
	visited.add(real);
	const found: { relative: string; path: string }[] = [];
	for (const child of childNames(fs, dir)) {
		const path = join(dir, child);
		const relative = prefix === '' ? child : join(prefix, child);
		if (fs.isDirectory(path)) {
			found.push(...markdownFilesUnder(fs, path, depth - 1, visited, relative));
			continue;
		}
		if (!child.endsWith('.md')) continue;
		const realFile = fs.realpath(path);
		if (realFile !== null) found.push({ relative, path: realFile });
	}
	return found;
}

/**
 * The `key: value` lines of a leading `---` block. A value that goes on over
 * indented lines (a folded `>` or `|`, or plain text) is one line, joined by
 * spaces; what is nested under a key is part of its value, never a key.
 */
export function frontmatter(text: string): Record<string, string> {
	const lines = text.split('\n');
	if (lines[0]?.trim() !== '---') return {};
	const values: Record<string, string[]> = {};
	let last: string[] | null = null;
	for (const line of lines.slice(1)) {
		if (line.trim() === '---') break;
		if (/^\s/.test(line)) {
			if (line.trim() !== '') last?.push(line.trim());
			continue;
		}
		const at = line.indexOf(':');
		if (at <= 0) continue;
		const value = line.slice(at + 1).trim();
		last = /^[>|][-+\d]*$/.test(value) || value === '' ? [] : [value];
		values[line.slice(0, at).trim()] = last;
	}
	return Object.fromEntries(Object.entries(values).map(([key, parts]) => [key, unquote(parts.join(' '))]));
}

/** A YAML scalar as these files write them: bare, or in quotes of either kind. */
function unquote(value: string): string {
	const quoted = /^"(.*)"$/.exec(value) ?? /^'(.*)'$/.exec(value);
	if (!quoted) return value;
	return (quoted[1] ?? '').replace(/\\"/g, '"');
}

// -- Filesystem, all of it forgiving ---------------------------------------
//
// A directory that is not there, a dangling symlink and a file that cannot be
// read are all "nothing here". The catalog is read while someone is typing.

/** A directory's names in a stable order, whatever the filesystem returns. */
function childNames(fs: CatalogFs, dir: string): string[] {
	return fs.readdir(dir).sort();
}

/** This machine's files, with this machine's path rules. */
export const localCatalogFs: CatalogFs = {
	// Node's, required on first use: only the desktop half reads this machine's files.
	get path() {
		return localPath();
	},
	readdir: (dir) => {
		try {
			return nodeFs().readdirSync(dir);
		} catch {
			return [];
		}
	},
	exists: (path) => {
		try {
			nodeFs().statSync(path);
			return true;
		} catch {
			return false;
		}
	},
	isDirectory: (path) => {
		try {
			return nodeFs().statSync(path).isDirectory();
		} catch {
			return false;
		}
	},
	realpath: (path) => {
		try {
			return nodeFs().realpathSync(path);
		} catch {
			return null;
		}
	},
	readFile: (path) => {
		try {
			return nodeFs().readFileSync(path, 'utf8');
		} catch {
			return null;
		}
	},
};

/**
 * This machine's catalog: the synchronous walk, reused for {@link
 * CATALOG_TTL_MS} per cwd and configuration folder.
 */
export class LocalCommandCatalog implements CommandCatalogSource {
	private cached: { cwd: string; configDir: string | undefined; at: number; entries: CatalogEntry[] } | null =
		null;

	constructor(private readonly now: () => number = Date.now) {}

	catalog(cwd: string): CatalogEntry[] {
		return this.catalogIn(cwd);
	}

	/** The catalog with `configDir` as Claude's configuration folder; `~/.claude` when not given. */
	catalogIn(cwd: string, configDir?: string): CatalogEntry[] {
		const now = this.now();
		const cached = this.cached;
		if (cached && cached.cwd === cwd && cached.configDir === configDir && now - cached.at < CATALOG_TTL_MS) {
			return cached.entries;
		}
		const entries = loadCommandCatalog({ cwd, ...(configDir === undefined ? {} : { configDir }) });
		this.cached = { cwd, configDir, at: now, entries };
		return entries;
	}
}

/** The built-ins only: a remote runtime that cannot be read right now. */
export const BUILTIN_CATALOG_SOURCE: CommandCatalogSource = { catalog: () => builtinCatalog() };
