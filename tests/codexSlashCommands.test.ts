/**
 * What a prompt that starts with `/` is to managed Codex
 * (`src/codex/slashCommands.ts`): the list it is read against, and the
 * edges the wired test (`codexSlashWired.test.ts`) does not walk.
 */

import { describe, expect, it } from 'vitest';
import { codexCatalog, codexSlash } from '../src/codex/slashCommands';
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
