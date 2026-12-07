/**
 * Codex's composer read off its TUI's screen (finding `agent-names`,
 * fixtures from Codex 0.174.0 in Herdr Core): what a rename typed now would
 * be sent after.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { codexComposerInput } from '../src/agents/codex/composer';
import { parseClaudeSettingsScreen } from '../src/agents/claude/screenDialog';

const fixture = (name: string): string => readFileSync(join(__dirname, 'fixtures', 'screens', name), 'utf8');

describe('codexComposerInput', () => {
	it('reads the suggestion, a draft, and the composer after a rename (0.174.0)', () => {
		expect(codexComposerInput(fixture('codex-0.174.0/hc-composer-placeholder.txt'))).toBe('placeholder');
		expect(codexComposerInput(fixture('codex-0.174.0/hc-composer-draft.txt'))).toBe('draft');
		expect(codexComposerInput(fixture('codex-0.174.0/hc-composer-named.txt'))).toBe('placeholder');
	});

	it('takes an empty prompt as empty, and anything it cannot place as a draft', () => {
		const status = '  gpt-5.5 high · ~/hvelv';
		expect(codexComposerInput(['• ok', '›', status].join('\n'))).toBe('empty');
		expect(codexComposerInput(['› first line', '  second line', status].join('\n'))).toBe('draft');
		expect(codexComposerInput(['Would you like to run the following command?', '› 1. Yes, proceed (y)', '  2. No (esc)'].join('\n'))).toBe('draft');
		expect(codexComposerInput('no composer here')).toBeNull();
	});
});

describe('Claude’s prompt once the session has a name (2.1.337)', () => {
	it('is still the prompt, its upper rule titled with the name', () => {
		expect(parseClaudeSettingsScreen(fixture('claude-2.1.337/hc-prompt-named.txt'))).toMatchObject({ kind: 'prompt', input: 'empty' });
		expect(parseClaudeSettingsScreen(fixture('claude-2.1.337/hc-prompt-named-draft.txt'))).toMatchObject({ kind: 'prompt', input: 'draft', inputText: 'hei' });
	});
});
