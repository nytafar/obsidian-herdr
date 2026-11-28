/**
 * The session tab's native/terminal switch (survey touch pass): it shows the
 * surface it switches to, and the key bar takes one at its end.
 */
import { describe, expect, it, vi } from 'vitest';
import { iconOf } from './fixtures/obsidian';
import { FakeElement } from './fixtures/dom';
import { addSwitchButton, drawSwitch, otherSurface, switchLabel } from '../src/mobile/surfaceSwitch';
import { buildKeyBar, ModifierLatch } from '../src/mobile/terminalInput';

describe('the surface switch', () => {
	it('shows the surface it switches to', () => {
		const el = new FakeElement('button');
		drawSwitch(el as unknown as HTMLElement, 'terminal');
		expect(iconOf.get(el)).toBe('terminal');
		expect(el.getAttribute('aria-label')).toBe('Show terminal');
		drawSwitch(el as unknown as HTMLElement, 'native');
		expect(iconOf.get(el)).toBe('message-square');
		expect(el.getAttribute('aria-label')).toBe('Show native view');
		expect(otherSurface('native')).toBe('terminal');
		expect(switchLabel(otherSurface('terminal'))).toBe('Show native view');
	});

	it('switches on a click and goes with its teardown', () => {
		const parent = new FakeElement('div');
		const onTap = vi.fn();
		const off = addSwitchButton(parent as unknown as HTMLElement, 'native', onTap, ['herdr-mobile-key']);
		const button = parent.find('herdr-mobile-switch');
		expect(button.hasClass('herdr-mobile-key')).toBe(true);
		button.dispatch('click');
		expect(onTap).toHaveBeenCalledOnce();
		off();
		expect(parent.children).toHaveLength(0);
	});

	it('is put in the key bar’s slot by the bar’s extra, and taken out with the bar', () => {
		const container = new FakeElement('div');
		const onTap = vi.fn();
		const teardown = buildKeyBar(container as unknown as HTMLElement, {
			send: () => undefined,
			toggleKeyboard: () => undefined,
			latch: new ModifierLatch(),
			setTimeout: () => 0,
			clearTimeout: () => undefined,
			extra: (bar) => addSwitchButton(bar, 'native', onTap, ['herdr-mobile-key']),
		});
		const slot = container.find('herdr-mobile-keybar-slot');
		expect(slot.children.at(-1)?.hasClass('herdr-mobile-switch')).toBe(true);
		teardown();
		expect(container.children).toHaveLength(0);
	});
});
