/**
 * The command catalog (issue #98).
 *
 * A real temp directory tree, because what the catalog knows is what is on
 * disk: three scopes, namespaced folders, symlinks that must be followed and
 * resolved, and the walk up to the repository root that decides what "project"
 * means. Nothing here is faked; the tree is built in `beforeAll` and the
 * expected names and scopes are written out by hand.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
	entryBadge,
	matchCommands,
	normalizeCommandUsage,
	withCommandUsed,
	type CatalogEntry,
} from '../src/native/commandCatalog';
import { BUILTIN_COMMANDS, loadCommandCatalog, projectCommandRoots } from '../src/agents/claude/commands';

let root = '';
let home = '';
let repo = '';
let cwd = '';
let elsewhere = '';
let worktree = '';

function write(path: string, body: string): void {
	mkdirSync(join(path, '..'), { recursive: true });
	writeFileSync(path, body);
}

/** A command file as Claude Code writes them: frontmatter, then the prompt. */
function commandFile(description: string, argumentHint?: string): string {
	const hint = argumentHint === undefined ? '' : `argument-hint: ${argumentHint}\n`;
	return `---\ndescription: ${description}\n${hint}---\n\nDo the thing.\n`;
}

beforeAll(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), 'herdr-catalog-')));
	home = join(root, 'home');
	repo = join(root, 'work', 'repo');
	cwd = join(repo, 'src', 'deep');
	elsewhere = join(root, 'elsewhere');
	worktree = join(root, 'work', 'worktree');
	mkdirSync(cwd, { recursive: true });
	mkdirSync(join(repo, '.git'), { recursive: true });
	// A checkout of the same repository as a worktree: its `.git` is a file
	// pointing at the real repository, not a directory. It is a repository root
	// all the same, and the project walk stops there.
	mkdirSync(join(worktree, 'src'), { recursive: true });
	write(join(worktree, '.git'), `gitdir: ${join(repo, '.git', 'worktrees', 'wt')}\n`);
	write(
		join(worktree, '.claude', 'commands', 'worktree-only.md'),
		commandFile('only this worktree'),
	);

	// User scope.
	write(join(home, '.claude', 'commands', 'shared.md'), commandFile('the user copy'));
	write(join(home, '.claude', 'commands', 'user-only.md'), commandFile('only the user has it'));
	write(join(home, '.claude', 'commands', 'ns', 'deep.md'), commandFile('namespaced'));
	write(
		join(home, '.claude', 'skills', 'user-skill', 'SKILL.md'),
		commandFile('a skill of the user'),
	);

	// A command that is a symlink to a file outside every scope.
	write(join(elsewhere, 'real-command.md'), commandFile('reached through a link'));
	symlinkSync(
		join(elsewhere, 'real-command.md'),
		join(home, '.claude', 'commands', 'linked-command.md'),
	);
	// A skill that is a symlinked directory, as `~/.claude/skills` really has.
	write(join(elsewhere, 'linked-skill', 'SKILL.md'), commandFile('a skill behind a link'));
	symlinkSync(join(elsewhere, 'linked-skill'), join(home, '.claude', 'skills', 'linked-skill'));

	// Project scope, inside the repository.
	write(
		join(repo, '.claude', 'commands', 'shared.md'),
		commandFile('the project copy', '<issue number>'),
	);
	write(join(repo, '.claude', 'commands', 'project-only.md'), commandFile('only this repo'));
	// A nearer directory than the repository root wins inside the project scope.
	write(join(repo, 'src', '.claude', 'commands', 'project-only.md'), commandFile('nearer'));
	// Above the repository root: outside the project, never offered.
	write(join(root, 'work', '.claude', 'commands', 'above-the-repo.md'), commandFile('too far up'));

	// Plugin scope, through the installed-plugins file.
	write(join(root, 'plugins', 'demo', 'commands', 'shared.md'), commandFile('the plugin copy'));
	write(
		join(root, 'plugins', 'demo', 'commands', 'plugin-only.md'),
		commandFile('only the plugin'),
	);
	write(
		join(root, 'plugins', 'demo', 'skills', 'plugin-skill', 'SKILL.md'),
		commandFile('a skill of the plugin'),
	);
	write(
		join(home, '.claude', 'plugins', 'installed_plugins.json'),
		JSON.stringify({
			version: 2,
			plugins: {
				'demo@market': [{ scope: 'user', installPath: join(root, 'plugins', 'demo') }],
			},
		}),
	);
});

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

function catalog(): CatalogEntry[] {
	return loadCommandCatalog({ home, cwd });
}

function named(name: string): CatalogEntry {
	const hits = catalog().filter((entry) => entry.name === name);
	expect(hits).toHaveLength(1);
	return hits[0] as CatalogEntry;
}

describe('projectCommandRoots', () => {
	it('walks up from the cwd to the repository root and no further', () => {
		expect(projectCommandRoots(cwd)).toEqual([
			join(repo, 'src', 'deep', '.claude'),
			join(repo, 'src', '.claude'),
			join(repo, '.claude'),
		]);
	});

	it('has no project scope before the pane has a cwd', () => {
		// A relative walk from '' would read the plugin process's own directory.
		expect(projectCommandRoots('')).toEqual([]);
	});

	it('stops at a worktree root, whose repository marker is a file (#98)', () => {
		expect(projectCommandRoots(join(worktree, 'src'))).toEqual([
			join(worktree, 'src', '.claude'),
			join(worktree, '.claude'),
		]);
	});

	it('offers a worktree no commands from above its root', () => {
		// `work/.claude/commands/above-the-repo.md` sits one directory up.
		const names = loadCommandCatalog({ home, cwd: join(worktree, 'src') }).map(
			(entry) => entry.name,
		);
		expect(names).toContain('worktree-only');
		expect(names).not.toContain('above-the-repo');
	});
});

describe('loadCommandCatalog: the three scopes', () => {
	it('finds commands and skills in each scope', () => {
		expect(named('user-only').scope).toBe('user');
		expect(named('user-only').kind).toBe('command');
		expect(named('user-skill').kind).toBe('skill');
		expect(named('user-skill').scope).toBe('user');
		expect(named('plugin-only').scope).toBe('plugin');
		expect(named('plugin-skill').scope).toBe('plugin');
		expect(named('project-only').scope).toBe('project');
	});

	it('namespaces a command in a folder with a colon', () => {
		expect(named('ns:deep').description).toBe('namespaced');
	});

	it('reads the description and the argument hint out of the frontmatter', () => {
		expect(named('shared').description).toBe('the project copy');
		expect(named('shared').argumentHint).toBe('<issue number>');
		expect(named('user-only').argumentHint).toBe('');
	});

	it('offers nothing from above the repository root', () => {
		expect(catalog().map((entry) => entry.name)).not.toContain('above-the-repo');
	});
});

describe('loadCommandCatalog: precedence', () => {
	it('gives a name to the project, then the user, then the plugin', () => {
		const shared = named('shared');
		expect(shared.scope).toBe('project');
		expect(shared.description).toBe('the project copy');
	});

	it('gives a name to the nearer project directory', () => {
		expect(named('project-only').description).toBe('nearer');
	});

	it('keeps a built-in unless a scope defines the same name', () => {
		expect(named('clear').scope).toBe('builtin');
		expect(BUILTIN_COMMANDS.map((entry) => entry.name)).toContain('clear');
	});
});

describe('loadCommandCatalog: symlinks', () => {
	it('follows a symlinked command file and reports where it really is', () => {
		const linked = named('linked-command');
		expect(linked.description).toBe('reached through a link');
		expect(linked.path).toBe(join(elsewhere, 'real-command.md'));
	});

	it('follows a symlinked skill directory', () => {
		const linked = named('linked-skill');
		expect(linked.description).toBe('a skill behind a link');
		expect(linked.path).toBe(join(elsewhere, 'linked-skill', 'SKILL.md'));
	});
});

describe('matchCommands', () => {
	function entry(name: string, scope: CatalogEntry['scope'] = 'user'): CatalogEntry {
		return { name, scope, kind: 'command', description: '', argumentHint: '', path: null };
	}

	it('offers everything for an empty query, grouped by scope and in name order inside one', () => {
		const entries = [
			entry('zeta', 'builtin'),
			entry('beta', 'user'),
			entry('alpha', 'builtin'),
			entry('mine', 'project'),
		];
		expect(matchCommands(entries, '').map((e) => e.name)).toEqual(['mine', 'beta', 'alpha', 'zeta']);
		expect(matchCommands(catalog(), '').map((e) => e.name)).toContain('shared');
	});

	it('puts the more used first inside a tier or a scope, never above a better match (#149)', () => {
		const entries = [
			entry('commit'),
			entry('compact', 'builtin'),
			entry('config', 'builtin'),
			entry('recompile'),
		];
		const usage = { config: 5, compact: 2, recompile: 50 };

		expect(matchCommands(entries, 'co', usage).map((e) => e.name)).toEqual([
			'config',
			'compact',
			'commit',
			'recompile',
		]);
		expect(matchCommands(entries, '', usage).map((e) => e.name)).toEqual([
			'recompile',
			'commit',
			'config',
			'compact',
		]);
	});

	it('counts a pick without changing the map it was given', () => {
		const before = { review: 2 };
		expect(withCommandUsed(before, 'review')).toEqual({ review: 3 });
		expect(withCommandUsed(before, 'clear')).toEqual({ review: 2, clear: 1 });
		expect(before).toEqual({ review: 2 });
	});

	it('keeps only positive counts from what was stored', () => {
		expect(normalizeCommandUsage({ a: 2, b: -1, c: 'x', d: 0, '': 3, e: 1.7 })).toEqual({
			a: 2,
			e: 1,
		});
		expect(normalizeCommandUsage(null)).toEqual({});
		expect(normalizeCommandUsage([1])).toEqual({});
	});

	it('matches a prefix before a substring, case-insensitively', () => {
		const entries: CatalogEntry[] = [
			{ name: 'un-shared', scope: 'user', kind: 'command', description: '', argumentHint: '', path: null },
			{ name: 'Shared', scope: 'user', kind: 'command', description: '', argumentHint: '', path: null },
		];

		expect(matchCommands(entries, 'sh').map((entry) => entry.name)).toEqual([
			'Shared',
			'un-shared',
		]);
	});

	it('offers nothing that does not contain the query', () => {
		expect(matchCommands(catalog(), 'zzz')).toEqual([]);
	});

	describe('aliases', () => {
		const aliased = (name: string, aliases: string[]): CatalogEntry => ({
			...entry(name, 'builtin'),
			kind: 'builtin',
			aliases,
		});

		it('offers a built-in by an alias typed in full, as if it were called by it', () => {
			const entries = [aliased('remote-control', ['rc']), entry('rclone'), entry('rcx', 'project')];

			expect(matchCommands(entries, 'rc').map((e) => e.name)).toEqual(['remote-control', 'rclone', 'rcx']);
			expect(matchCommands(entries, 'RC')[0]?.name).toBe('remote-control');
		});

		it('puts a command really called that ahead of an alias that reads the same', () => {
			const entries = [aliased('remote-control', ['rc']), entry('rc')];
			expect(matchCommands(entries, 'rc').map((e) => e.name)).toEqual(['rc', 'remote-control']);
		});

		it('lets an alias the query only starts with match in the substring tier', () => {
			const entries = [aliased('rewind', ['checkpoint']), entry('check-all'), entry('recheck')];
			expect(matchCommands(entries, 'chec').map((e) => e.name)).toEqual(['check-all', 'recheck', 'rewind']);
		});

		it('ignores an alias that only contains the query', () => {
			expect(matchCommands([aliased('rewind', ['checkpoint'])], 'point')).toEqual([]);
		});

		it('leaves names without aliases ranked as before', () => {
			const entries = [entry('review'), aliased('clear', ['reset', 'new']), entry('release')];
			expect(matchCommands(entries, 're').map((e) => e.name)).toEqual(['release', 'review', 'clear']);
			expect(matchCommands(entries, '').map((e) => e.name)).toEqual(['release', 'review', 'clear']);
		});

		it('gives the shipped built-ins Claude’s aliases', () => {
			const builtin = (name: string) => BUILTIN_COMMANDS.find((e) => e.name === name);
			expect(builtin('remote-control')?.aliases).toEqual(['rc']);
			expect(builtin('background')?.aliases).toEqual(['bg']);
			expect(builtin('permissions')?.aliases).toEqual(['allowed-tools']);
			expect(builtin('code-review')).toMatchObject({ kind: 'skill', scope: 'builtin', aliases: ['review'] });
			expect(matchCommands(BUILTIN_COMMANDS, 'rc')[0]?.name).toBe('remote-control');
			expect(matchCommands(BUILTIN_COMMANDS, 'bg')[0]?.name).toBe('background');
		});

		it('ships no built-in name twice, nor an alias that is another built-in’s name', () => {
			const names = BUILTIN_COMMANDS.map((e) => e.name);
			expect(new Set(names).size).toBe(names.length);
			const aliases = BUILTIN_COMMANDS.flatMap((e) => e.aliases ?? []);
			expect(aliases.filter((alias) => names.includes(alias))).toEqual([]);
		});
	});
});

describe('entryBadge', () => {
	const of = (scope: CatalogEntry['scope'], kind: CatalogEntry['kind']) => entryBadge({ scope, kind });

	it('names what an entry is, in sentence case', () => {
		expect(of('builtin', 'builtin')).toBe('Built-in');
		expect(of('builtin', 'skill')).toBe('Bundled skill');
		expect(of('user', 'skill')).toBe('User skill');
		expect(of('project', 'command')).toBe('Project command');
		expect(of('plugin', 'skill')).toBe('Plugin skill');
	});
});
