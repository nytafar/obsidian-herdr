/**
 * What a session tab is called on mobile (survey UX item 6): the row's name
 * in scope, and outside it what the core knows, never just the address.
 */
import { describe, expect, it } from 'vitest';
import { sessionTitle } from '../src/mobile/sessionTitle';
import type { HcTerminal } from '../src/hc/model';
import type { PaneState } from '../src/herdr/scope';

function terminal(extra: Partial<HcTerminal> = {}): HcTerminal {
	return {
		address: 't9w',
		name: null,
		argv: ['bash'],
		cwd: '/home/lasse',
		state: 'live',
		labels: {},
		foreground: null,
		status: null,
		reported: false,
		turn: 0,
		title: '',
		parent: null,
		...extra,
	};
}

describe('sessionTitle', () => {
	it('is the row’s name for an agent in scope', () => {
		const row = { paneId: 't8v', name: 'hvelv-2', title: 'whatever' } as PaneState;
		expect(sessionTitle('t8v', row, terminal())).toBe('hvelv-2');
	});

	it('is the terminal’s name, then its title, outside the scope', () => {
		expect(sessionTitle('t9w', undefined, terminal({ name: 'oh-test-layout', title: 'lasse@oma:~' }))).toBe(
			'oh-test-layout',
		);
		expect(sessionTitle('t9w', undefined, terminal({ title: 'lasse@oma:~/scratch' }))).toBe('lasse@oma:~/scratch');
	});

	it('is the program in front with the address when nothing else is known', () => {
		const foreground = { name: '/usr/bin/bash', argv: ['bash', '-i'], cwd: '/', pid: 1 };
		expect(sessionTitle('t9w', undefined, terminal({ foreground }))).toBe('bash (t9w)');
		const claude = { name: 'claude', argv: ['claude'], cwd: '/', pid: 1 };
		expect(sessionTitle('t9w', undefined, terminal({ foreground: claude }))).toBe('claude (t9w)');
	});

	it('is the address for a terminal the core does not list', () => {
		expect(sessionTitle('t9w', undefined, undefined)).toBe('t9w');
	});
});
