/**
 * What a prompt that starts with `/` is to managed Codex
 * (`src/codex/slashCommands.ts`): the list it is read against, and the
 * edges the wired test (`codexSlashWired.test.ts`) does not walk.
 */

import { describe, expect, it } from 'vitest';
import { codexCatalog, codexCommand, codexDollarCatalog, codexSkillsNamed, codexSlash, mayNameSkill } from '../src/codex/slashCommands';
import type { WireSkill } from '../src/codex/wire';

const skill = (name: string, scope: WireSkill['scope'], extra: Partial<WireSkill> = {}): WireSkill => ({
	name,
	description: `${name} does it`,
	path: `/w/.agents/skills/${name}/SKILL.md`,
	scope,
	enabled: true,
	pluginId: null,
	...extra,
});

describe('the managed Codex `/` list', () => {
	it('lists enabled skills by scope, and a plugin’s under plugin', () => {
		const entries = codexCatalog([skill('a', 'repo'), skill('b', 'admin'), skill('c', 'user', { pluginId: 'p' }), skill('off', 'user', { enabled: false })]);
		expect(entries.map((entry) => [entry.name, entry.scope, entry.kind])).toEqual([
			['a', 'project', 'skill'],
			['b', 'user', 'skill'],
			['c', 'plugin', 'skill'],
			['compact', 'builtin', 'builtin'],
			['rename', 'builtin', 'builtin'],
			['review', 'builtin', 'builtin'],
		]);
	});

	it('lets a repo skill named review win over Codex’s command, and sends it as the skill', () => {
		const entries = codexCatalog([skill('review', 'repo')]);
		expect(entries.filter((entry) => entry.name === 'review').map((entry) => entry.kind)).toEqual(['skill']);
		expect(codexSlash('/review now', entries)).toEqual({ type: 'skill', text: '$review now', skill: { name: 'review', path: '/w/.agents/skills/review/SKILL.md' } });
	});

	it('keeps /rename Codex’s own over a skill of that name, so it never becomes a model turn', () => {
		const entries = codexCatalog([skill('rename', 'repo'), skill('rename', 'user')]);
		expect(entries.filter((entry) => entry.name === 'rename').map((entry) => entry.kind)).toEqual(['builtin']);
		expect(codexSlash('/rename Prosjektplan', entries)).toEqual({ type: 'rename', name: 'Prosjektplan' });
	});
});

describe('a prompt read against it', () => {
	const entries = codexCatalog([skill('rig', 'repo')]);

	it('is a skill with `$name` for the slash, the words after it kept', () => {
		expect(codexSlash('/rig', entries)).toEqual({ type: 'skill', text: '$rig', skill: { name: 'rig', path: '/w/.agents/skills/rig/SKILL.md' } });
		expect(codexSlash('/rig two\nlines', entries)).toMatchObject({ text: '$rig two\nlines' });
	});

	it('is /compact alone, and text with words after it', () => {
		expect(codexSlash('/compact', entries)).toEqual({ type: 'compact' });
		expect(codexSlash('/compact please', entries)).toBeNull();
	});

	it('is /rename with the name after it, and an empty name for the agent to ask for', () => {
		expect(codexSlash('/rename Parser work', entries)).toEqual({ type: 'rename', name: 'Parser work' });
		expect(codexSlash('/rename', entries)).toEqual({ type: 'rename', name: '' });
	});

	it('is /review of the uncommitted changes alone, and of the words after it', () => {
		expect(codexSlash('/review', entries)).toEqual({ type: 'review', target: { type: 'uncommittedChanges' } });
		expect(codexSlash('/review the parser', entries)).toEqual({ type: 'review', target: { type: 'custom', instructions: 'the parser' } });
	});

	it('is text for a name nothing lists, a path, or no slash', () => {
		expect(codexSlash('/model', entries)).toBeNull();
		expect(codexSlash('/tmp/x is empty', entries)).toBeNull();
		expect(codexSlash('compact', entries)).toBeNull();
	});
});

describe('the list with skills after a `$`, as Codex’s composer has it', () => {
	const entries = codexDollarCatalog([skill('rig', 'repo'), skill('rig', 'user'), skill('review', 'user'), skill('p:tidy', 'user', { pluginId: 'p' }), skill('off', 'user', { enabled: false })]);
	const path = (name: string) => ({ name, path: `/w/.agents/skills/${name}/SKILL.md` });

	it('has a skill and a command of the same name, each after its own sign', () => {
		expect(entries.map((entry) => `${entry.trigger ?? '/'}${entry.name}`)).toEqual(['$p:tidy', '$review', '$rig', '/compact', '/rename', '/review']);
	});

	it('takes a command for one whatever skills there are, and nothing else', () => {
		expect(codexCommand('/review the parser')).toEqual({ type: 'review', target: { type: 'custom', instructions: 'the parser' } });
		expect(codexCommand('/rename Plan')).toEqual({ type: 'rename', name: 'Plan' });
		expect([codexCommand('/rig'), codexCommand('$review'), codexCommand('see /compact'), codexCommand('/compact please')]).toEqual([null, null, null, null]);
	});

	it('finds the skills a prompt names, each once, wherever they stand', () => {
		const prompt = 'Use $rig, then ($p:tidy) and $rig.';
		expect(codexSkillsNamed(prompt, entries)).toEqual({ text: prompt, skills: [path('rig'), path('p:tidy')] });
		expect(codexSkillsNamed('/rig it with $review', entries)).toEqual({ text: '$rig it with $review', skills: [path('rig'), path('review')] });
	});

	it('leaves money, variables and what is not listed as they are', () => {
		for (const prompt of ['it costs $5', 'echo $HOME a$rig $$rig', '$off', '/tmp/x is full']) expect(codexSkillsNamed(prompt, entries)).toEqual({ text: prompt, skills: [] });
	});

	it('is needed only for a prompt that may name one', () => {
		expect(['$rig', 'a $rig', '/rig'].map(mayNameSkill)).toEqual([true, true, true]);
		expect(['hello', 'a/b', 'US$ 5', 'a / b'].map(mayNameSkill)).toEqual([false, false, false, false]);
	});
});
