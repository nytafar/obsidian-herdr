/**
 * The terminal view's placeholder for a managed Codex row that is its App
 * Server alone (spec 0.12.0, §7 rule 2): the words in place of the server's
 * output, and "Open in terminal", which starts the TUI again.
 */

import { describe, expect, it } from 'vitest';
import { hostEl } from './fixtures/dom';
import { TerminalPlaceholder } from '../src/views/terminalPlaceholder';
import { TERMINAL_CLOSED_PLACEHOLDER } from '../src/hc/managedAgents';

describe('TerminalPlaceholder', () => {
	it('says the terminal is closed, opens it on a click, and leaves nothing behind', async () => {
		const { el, host } = hostEl();
		let opened = 0;
		const surface = new TerminalPlaceholder({ text: () => TERMINAL_CLOSED_PLACEHOLDER, openInTerminal: () => opened++ });
		await surface.attach(host);
		expect(el.find('herdr-terminal-placeholder-text').textContent).toBe(
			'The terminal is closed. Open in terminal starts it again on the same thread.',
		);
		el.find('herdr-terminal-placeholder-open').dispatch('click');
		expect(opened).toBe(1);
		await surface.detach();
		expect(el.findAll('herdr-terminal-placeholder')).toHaveLength(0);
	});
});
