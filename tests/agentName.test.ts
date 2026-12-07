/**
 * The three name layers (finding `agent-names`, 2026-12-07) and the words a
 * rename sends.
 */
import { describe, expect, it } from 'vitest';
import { cleanSessionName, renameCommand, resolveAgentName, sessionNameFromTitle, SESSION_NAME_MAX } from '../src/agentName';

describe('resolveAgentName', () => {
	it('shows the highest layer that exists', () => {
		expect(resolveAgentName({ tabName: 'Mine', sessionName: 'navn', terminalName: 'hvelv-3' })).toEqual({ name: 'Mine', source: 'tab' });
		expect(resolveAgentName({ tabName: ' ', sessionName: 'navn', terminalName: 'hvelv-3' })).toEqual({ name: 'navn', source: 'session' });
		expect(resolveAgentName({ tabName: null, sessionName: '', terminalName: 'hvelv-3' })).toEqual({ name: 'hvelv-3', source: 'terminal' });
		expect(resolveAgentName({})).toEqual({ name: '', source: 'terminal' });
	});
});

describe('sessionNameFromTitle', () => {
	it('reads Claude Code’s title, which says "Claude Code" until the session has a name (2.1.337)', () => {
		expect(sessionNameFromTitle('claude', 'Claude Code')).toBeNull();
		expect(sessionNameFromTitle('claude', 'Mitt navn')).toBe('Mitt navn');
		expect(sessionNameFromTitle('claude', '')).toBeNull();
	});

	it('reads Codex’s "name | folder", and nothing from the folder alone (0.174.0)', () => {
		expect(sessionNameFromTitle('codex', 'work space')).toBeNull();
		expect(sessionNameFromTitle('codex', 'navn-fra-server | work space')).toBe('navn-fra-server');
		expect(sessionNameFromTitle('codex', 'a | b | hvelv')).toBe('a | b');
	});

	it('reads no other agent’s title as a name', () => {
		expect(sessionNameFromTitle('pi', 'some task')).toBeNull();
	});
});

describe('the rename command', () => {
	it('is one line, trimmed and cut', () => {
		expect(renameCommand('  navn\n  test\t')).toBe('/rename navn test');
		expect(cleanSessionName('a\u0007b')).toBe('a b');
		expect(Array.from(cleanSessionName('x'.repeat(500)))).toHaveLength(SESSION_NAME_MAX);
		expect(cleanSessionName(' \n ')).toBe('');
	});
});
