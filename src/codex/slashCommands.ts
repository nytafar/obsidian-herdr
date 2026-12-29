/**
 * Managed Codex's `/` list (slash recordings, 0.172.0 and 0.174.0): the
 * thread's skills from its own App Server's `skills/list`, and the three of
 * Codex's own commands that have a call of their own, `/compact`
 * (`thread/compact/start`), `/rename` (`thread/name/set`) and `/review`
 * (`review/start`). The TUI's other
 * slash commands are not text the model understands, and the model and
 * permissions are the session bar's pickers.
 *
 * The prompt box inserts a pick as `/name`, as it does for Claude. What is
 * sent is decided when the prompt goes ({@link codexSlash}): a skill is its
 * text with the slash made Codex's `$name`, sent with the skill as an input
 * item beside it, as Codex's own composer sends a skill (the model gets the
 * `SKILL.md` once, recordings); `/compact`, `/rename` and `/review` run their
 * call and send no text. Anything else, a `/word` that names nothing listed, goes as
 * the text it is.
 *
 * Pure: the agent reads the list and runs the calls (`./managedAgent.ts`).
 */

import { byPrecedence, type CatalogEntry, type CommandScope } from '../native/commandCatalog';
import type { ReviewTarget, WireSkill } from './wire';

/** Codex's own commands the native view runs, in its own words. */
export const CODEX_BUILTIN_COMMANDS: readonly CatalogEntry[] = [
	{
		name: 'compact',
		scope: 'builtin',
		kind: 'builtin',
		description: 'Summarize the conversation to free up context',
		argumentHint: '',
		path: null,
	},
	{
		name: 'rename',
		scope: 'builtin',
		kind: 'builtin',
		description: 'Name the thread',
		argumentHint: '<name>',
		path: null,
	},
	{
		name: 'review',
		scope: 'builtin',
		kind: 'builtin',
		description: 'Review the uncommitted changes, or what the instructions ask',
		argumentHint: '[instructions]',
		path: null,
	},
];

/** The scope a skill is listed under: the repo's is the project's, Codex's own bundled ones are built in. */
function scopeOf(skill: WireSkill): CommandScope {
	if (skill.pluginId) return 'plugin';
	if (skill.scope === 'repo') return 'project';
	if (skill.scope === 'system') return 'builtin';
	return 'user';
}

/** One skill as a `/` entry. */
export function skillEntry(skill: WireSkill): CatalogEntry {
	return { name: skill.name, scope: scopeOf(skill), kind: 'skill', description: skill.description, argumentHint: '', path: skill.path };
}

/**
 * The `/` list for a thread whose App Server lists `skills`: the enabled ones
 * and Codex's own commands, one per name. A skill named `rename` is left out:
 * `/rename` always names the thread and never becomes a model turn.
 */
export function codexCatalog(skills: readonly WireSkill[]): CatalogEntry[] {
	const enabled = skills.filter((skill) => skill.enabled && skill.name !== 'rename');
	return byPrecedence([...enabled.map(skillEntry), ...CODEX_BUILTIN_COMMANDS]);
}

/** What a prompt that starts with `/` is to Codex. */
export type CodexSlash =
	| { type: 'compact' }
	| { type: 'review'; target: ReviewTarget }
	/** `/rename <name>`: `thread/name/set`, no turn (finding agent-names). */
	| { type: 'rename'; name: string }
	/** A skill: `text` is the prompt with `$name` for the slash, sent with the skill beside it. */
	| { type: 'skill'; text: string; skill: { name: string; path: string } };

/**
 * What a prompt is, given the `/` list it was typed against: a command, a
 * skill, or null for text to send as it is. `/review` with words after it
 * reviews what they ask; alone, the uncommitted changes, as the first of
 * Codex's own review presets does. `/compact` takes no words: with any, it is
 * text.
 */
export function codexSlash(prompt: string, entries: readonly CatalogEntry[]): CodexSlash | null {
	const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(prompt.trim());
	if (!match) return null;
	const name = match[1] ?? '';
	const rest = (match[2] ?? '').trim();
	const entry = entries.find((each) => each.name === name);
	if (!entry) return null;
	if (entry.kind === 'skill' && entry.path) {
		return { type: 'skill', text: rest ? `$${name} ${rest}` : `$${name}`, skill: { name, path: entry.path } };
	}
	if (entry.kind !== 'builtin') return null;
	if (name === 'compact') return rest ? null : { type: 'compact' };
	if (name === 'review') return { type: 'review', target: rest ? { type: 'custom', instructions: rest } : { type: 'uncommittedChanges' } };
	// Without a name Codex's TUI asks for one; here nothing is sent as text either way.
	if (name === 'rename') return { type: 'rename', name: rest };
	return null;
}

/**
 * The list as Codex's own composer has it: the enabled skills after a `$`, and
 * the commands after a `/`. The two never share a name's place, so a skill
 * named `review` is `$review` beside the command `/review`.
 */
export function codexDollarCatalog(skills: readonly WireSkill[]): CatalogEntry[] {
	const entries = byPrecedence(skills.filter((skill) => skill.enabled).map(skillEntry));
	return [...entries.map((entry): CatalogEntry => ({ ...entry, trigger: '$' })), ...CODEX_BUILTIN_COMMANDS];
}

/** Which of Codex's own commands a prompt is, whatever skills there are; null for one that goes to the model. */
export function codexCommand(prompt: string): Exclude<CodexSlash, { type: 'skill' }> | null {
	const slash = codexSlash(prompt, CODEX_BUILTIN_COMMANDS);
	return slash?.type === 'skill' ? null : slash;
}

/** A name after a `$` that starts a word, without the punctuation a sentence puts after it. No lookbehind (older iOS). */
const MENTION = /(?:^|[^\w$])\$([\w:.-]*\w)/g;

/** Whether a prompt may name a skill: only then is the list needed to send it. */
export function mayNameSkill(prompt: string): boolean {
	return /^\s*\/\S/.test(prompt) || prompt.search(MENTION) !== -1;
}

/**
 * The skills a prompt names, each once, to be sent beside it, and the prompt as
 * it is sent: one that starts with `/` and a skill's name has it made `$name`.
 */
export function codexSkillsNamed(prompt: string, entries: readonly CatalogEntry[]): { text: string; skills: { name: string; path: string }[] } {
	const slash = codexSlash(prompt, entries.filter((entry) => entry.kind === 'skill'));
	const text = slash?.type === 'skill' ? slash.text : prompt;
	const skills = new Map<string, { name: string; path: string }>();
	for (const [, name = ''] of text.matchAll(MENTION)) {
		const path = entries.find((entry) => entry.kind === 'skill' && entry.name === name)?.path;
		if (path) skills.set(name, { name, path });
	}
	return { text, skills: [...skills.values()] };
}
