/** Screens recorded 2026-12-29 with Claude Code 2.1.348: a background command and a subagent at work. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { claudePlace, NOT_MAIN, toMainView } from '../src/agents/claude/mainView';

const screen = (name: string): string => readFileSync(join(__dirname, 'fixtures', 'screens', 'claude-2.1.348', `${name}.txt`), 'utf8');

describe('claudePlace', () => {
	it('tells the main conversation from a subagent’s and from a window', () => {
		for (const name of ['main-view', 'main-selected', 'main-tasks-chip', 'hc-model-done']) expect(claudePlace(screen(name)), name).toBe('main');
		expect(claudePlace(screen('agent-view'))).toEqual({ agent: true, selected: null });
		expect(claudePlace(screen('agent-view-main-selected'))).toEqual({ agent: true, selected: 'main' });
		expect(claudePlace(screen('agent-view-other-selected'))).toEqual({ agent: true, selected: 'other' });
		for (const name of ['tasks-window', 'task-window']) expect(claudePlace(screen(name)), name).toBe('window');
	});

	it('goes by nothing the conversation says', () => {
		const rule = '─'.repeat(60);
		expect(claudePlace(`${screen('agent-view')}\n${rule}\n❯ \n${rule}\n  ⏵⏵ auto mode on`)).toBe('main');
		expect(claudePlace('  ◯ main\n  ● other')).toBe('main');
		expect(claudePlace('')).toBe('main');
	});
});

describe('toMainView', () => {
	/** A terminal that shows `at`, and goes where `keys` says. */
	const terminal = (at: string, keys: Record<string, Record<string, string>>) => {
		const pressed: string[] = [];
		return {
			pressed,
			read: async () => screen(at),
			press: async (_pane: string, key: string) => {
				pressed.push(key);
				at = keys[at]?.[key] ?? at;
			},
		};
	};
	const now = async (): Promise<void> => undefined;

	it('presses nothing in the main conversation', async () => {
		const t = terminal('main-view', {});
		await toMainView(t, 'p', now);
		expect(t.pressed).toEqual([]);
	});

	it('goes by the list to main, whatever is selected', async () => {
		const keys = { 'agent-view': { down: 'agent-view-main-selected' }, 'agent-view-other-selected': { up: 'agent-view-main-selected' }, 'agent-view-main-selected': { enter: 'main-selected' } };
		const a = terminal('agent-view', keys);
		await toMainView(a, 'p', now);
		expect(a.pressed).toEqual(['down', 'enter']);
		const b = terminal('agent-view-other-selected', keys);
		await toMainView(b, 'p', now);
		expect(b.pressed).toEqual(['up', 'enter']);
	});

	it('closes a window, and never presses esc in a subagent’s view, where it stops the subagent', async () => {
		const t = terminal('task-window', { 'task-window': { esc: 'agent-view' }, 'agent-view': { down: 'agent-view-main-selected' }, 'agent-view-main-selected': { enter: 'main-view' } });
		await toMainView(t, 'p', now);
		expect(t.pressed).toEqual(['esc', 'down', 'enter']);
	});

	it('gives up when it does not get there', async () => {
		const t = terminal('agent-view', {});
		await expect(toMainView(t, 'p', now)).rejects.toThrow(NOT_MAIN);
		expect(new Set(t.pressed)).toEqual(new Set(['down']));
	});
});
