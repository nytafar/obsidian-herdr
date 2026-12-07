/**
 * The prompt box (issue #97, ADR-0003).
 *
 * The DOM harness in place of a document (`tests/fixtures/dom.ts`), a fake
 * sender in place of herdr and, for the surface half, a fake session model:
 * what is asserted is the text that goes out, and the button's label and
 * enabled state per agent status. herdr's five states are the only thing that
 * says what the box may do, so they are the table this file walks.
 */

import { describe, expect, it, vi } from 'vitest';
import { hostEl, type FakeElement } from './fixtures/dom';
import {
	isSendKey,
	noteKeyboardKey,
	resetKeyboardSeen,
	returnIsNewline,
	type ReturnKeyMode,
	keepsTypingFocus,
	PromptBox,
	promptBoxState,
	sendButtonLabel,
} from '../src/native/promptBox';
import { NativePaneSurface } from '../src/native/surface';
import { PENDING_TIMEOUT_MS } from '../src/native/pendingPrompts';
import { emptyTranscript, type TranscriptState } from '../src/agents/claude/transcript';
import type { PromptSender } from '../src/native/promptSender';
import type {
	BlockKind,
	SessionChange,
	SessionHandleOf,
	SessionModels,
	SessionModelView,
} from '../src/native/sessionModel';
import type { AgentStatus } from '../src/herdr/types.gen';
import type { App } from 'obsidian';

/** A sender that records what it was given, and fails when told to. */
function fakeSender(failWith?: string): PromptSender & { sent: { paneId: string; text: string }[] } {
	const sent: { paneId: string; text: string }[] = [];
	return {
		sent,
		async send(paneId: string, text: string): Promise<void> {
			sent.push({ paneId, text });
			if (failWith) throw new Error(failWith);
		},
	};
}

/** A sender that holds the request open until the test finishes it. */
function deferredSender(): PromptSender & {
	sent: { paneId: string; text: string }[];
	finish: () => void;
} {
	const sent: { paneId: string; text: string }[] = [];
	let finish = (): void => {};
	return {
		sent,
		finish: () => finish(),
		async send(paneId: string, text: string): Promise<void> {
			sent.push({ paneId, text });
			await new Promise<void>((resolve) => {
				finish = resolve;
			});
		},
	};
}

function boxOn(
	status: AgentStatus,
	sender: PromptSender,
): { box: PromptBox; el: FakeElement; notices: string[] } {
	const { el, host } = hostEl();
	const notices: string[] = [];
	const box = new PromptBox({
		paneId: () => 'w4:p1',
		sender,
		notify: (message) => notices.push(message),
	});
	box.mount(host);
	box.setStatus(status);
	return { box, el, notices };
}

function input(el: FakeElement): FakeElement {
	return el.find('herdr-native-prompt-input');
}

function sendButton(el: FakeElement): FakeElement {
	return el.find('herdr-native-prompt-send');
}

describe('promptBoxState', () => {
	it('says Send when the agent is idle or done', () => {
		expect(promptBoxState('idle')).toEqual({ label: 'Send', enabled: true, hint: '' });
		expect(promptBoxState('done')).toEqual({ label: 'Send', enabled: true, hint: '' });
	});

	it('says Queue while the agent is working, because herdr accepts the prompt', () => {
		expect(promptBoxState('working')).toEqual({ label: 'Queue', enabled: true, hint: '' });
	});

	it('is disabled while the agent is blocked', () => {
		expect(promptBoxState('blocked')).toEqual({ label: 'Send', enabled: false, hint: '' });
	});

	it('is disabled with a reason when there is no agent in the pane', () => {
		expect(promptBoxState('unknown')).toEqual({
			label: 'Send',
			enabled: false,
			hint: 'No agent in this pane.',
		});
	});
});

describe('PromptBox: the box itself', () => {
	it('names the text area for a screen reader', () => {
		const { el } = boxOn('idle', fakeSender());
		expect(input(el).attrs['aria-label']).toBe('Message the agent');
	});

	it('is one box: the text area, then a strip with the bar slot and Send at its end (#173)', () => {
		const { box, el } = boxOn('idle', fakeSender());
		box.setStyle('divided');
		const card = el.find('herdr-native-prompt-card');
		expect(card.children.map((child) => [...child.classList][0])).toEqual([
			'herdr-native-prompt-images',
			'herdr-native-prompt-input',
			'herdr-native-prompt-toolbar',
		]);
		const toolbar = el.find('herdr-native-prompt-toolbar');
		expect(toolbar.children.map((child) => [...child.classList][0])).toEqual([
			'herdr-native-prompt-bar-slot',
			'herdr-native-prompt-controls',
		]);
		expect(toolbar.findAll('herdr-native-prompt-send')).toHaveLength(1);
	});

	it('lays the rounded box out as one strip: text, hint, +, bar slot, then Stop and Send, and back for the others (review of 0.9.0)', () => {
		const { el, host } = hostEl();
		const box = new PromptBox({
			paneId: () => 'w4:p1',
			sender: { ...fakeSender(), interrupt: async () => {} },
			plusItems: async () => null,
		});
		box.mount(host);
		box.setStatus('unknown');
		const names = (parent: FakeElement): string[] => parent.children.map((child) => [...child.classList][0] ?? '');
		const card = el.find('herdr-native-prompt-card');
		const toolbar = el.find('herdr-native-prompt-toolbar');
		const controls = el.find('herdr-native-prompt-controls');
		// Rounded is the default.
		expect(names(card)).toEqual(['herdr-native-prompt-images', 'herdr-native-prompt-toolbar']);
		expect(names(toolbar)).toEqual([
			'herdr-native-prompt-input',
			'herdr-native-prompt-hint',
			'herdr-native-prompt-attach',
			'herdr-native-prompt-bar-slot',
			'herdr-native-prompt-controls',
		]);
		expect(names(controls)).toEqual(['herdr-native-prompt-file', 'herdr-native-prompt-stop', 'herdr-native-prompt-send']);

		box.setStyle('floating');
		expect(names(card)).toEqual([
			'herdr-native-prompt-images',
			'herdr-native-prompt-input',
			'herdr-native-prompt-hint',
			'herdr-native-prompt-toolbar',
		]);
		expect(names(toolbar)).toEqual(['herdr-native-prompt-bar-slot', 'herdr-native-prompt-controls']);
		expect(names(controls)).toEqual([
			'herdr-native-prompt-file',
			'herdr-native-prompt-attach',
			'herdr-native-prompt-stop',
			'herdr-native-prompt-send',
		]);

		// A hint drawn while the box is rounded goes after the text there too.
		box.setStatus('idle');
		box.setStyle('rounded');
		box.setStatus('unknown');
		expect(names(toolbar).slice(0, 3)).toEqual([
			'herdr-native-prompt-input',
			'herdr-native-prompt-hint',
			'herdr-native-prompt-attach',
		]);
	});

	it('moves the text area only when the style changes between rounded and the others, since a move drops the focus', () => {
		const { box, el } = boxOn('idle', fakeSender());
		const card = el.find('herdr-native-prompt-card');
		const toolbar = el.find('herdr-native-prompt-toolbar');
		const moves = (): number => card.inserted + toolbar.inserted;
		const before = moves();
		box.setStyle('rounded');
		expect(moves()).toBe(before);
		box.setStyle('divided');
		const afterDivided = moves();
		expect(afterDivided).toBeGreaterThan(before);
		box.setStyle('joined');
		expect(moves()).toBe(afterDivided);
	});

	it('marks the card empty while nothing is typed and no image waits, which the rounded box folds on (review of 0.9.0)', async () => {
		const sender = fakeSender();
		const { box, el } = boxOn('idle', sender);
		const card = el.find('herdr-native-prompt-card');
		expect(card.hasClass('herdr-is-empty')).toBe(true);

		input(el).value = 'hello';
		input(el).dispatch('input');
		expect(card.hasClass('herdr-is-empty')).toBe(false);

		await box.send();
		expect(input(el).value).toBe('');
		expect(card.hasClass('herdr-is-empty')).toBe(true);

		// A suggestion writes the text without an input event; the blur counts it.
		input(el).dispatch('focus');
		input(el).value = '/clear ';
		input(el).dispatch('blur');
		expect(card.hasClass('herdr-is-empty')).toBe(false);

		input(el).value = '';
		input(el).dispatch('input');
		box.restore('again', [], false);
		expect(card.hasClass('herdr-is-empty')).toBe(false);
	});

	it('takes a press on the text area in the rounded strip as typing, not as a press on a control', () => {
		const { el } = boxOn('idle', fakeSender());
		const card = el.find('herdr-native-prompt-card');
		input(el).dispatch('focus');
		expect(input(el).dispatch('pointerdown', { pointerType: 'touch' }).defaultPrevented).toBe(false);
		expect(card.hasClass('herdr-is-held')).toBe(false);
		expect(sendButton(el).dispatch('pointerdown', { pointerType: 'touch' }).defaultPrevented).toBe(true);
		expect(card.hasClass('herdr-is-held')).toBe(true);
	});

	it('swaps its style class and nothing else (#173)', () => {
		const { box, el } = boxOn('idle', fakeSender());
		const root = el.find('herdr-native-prompt-box');
		const send = sendButton(el);
		// Rounded until the setting says otherwise (Lasse, 2026-11-28).
		expect(root.hasClass('herdr-prompt-style-rounded')).toBe(true);
		box.setStyle('joined');
		expect(root.hasClass('herdr-prompt-style-joined')).toBe(true);
		expect(root.hasClass('herdr-prompt-style-rounded')).toBe(false);
		expect(el.find('herdr-native-prompt-send')).toBe(send);
	});

	it('labels Send and Stop only where they show no words, or with why Send is shut (#173)', () => {
		expect(sendButtonLabel('Send', null, 'divided')).toBeNull();
		expect(sendButtonLabel('Send', null, 'joined')).toBeNull();
		expect(sendButtonLabel('Queue', null, 'floating')).toBe('Queue');
		expect(sendButtonLabel('Send', 'A change is on its way.', 'divided')).toBe('A change is on its way.');

		const { box, el } = boxOn('idle', fakeSender());
		// The rounded default shows icons alone, so its words are the label.
		expect(sendButton(el).getAttribute('aria-label')).toBe('Send');
		box.setStyle('divided');
		expect(sendButton(el).getAttribute('aria-label')).toBeNull();
		box.setStyle('floating');
		expect(sendButton(el).getAttribute('aria-label')).toBe('Send');
		box.setStatus('working');
		expect(sendButton(el).getAttribute('aria-label')).toBe('Queue');
		box.setStyle('joined');
		expect(sendButton(el).getAttribute('aria-label')).toBeNull();
	});

	it("shows Stop only for a pane its sender can interrupt (herdr-core's controlled agents, ADR-0021)", async () => {
		let reaches = false;
		const interrupted: string[] = [];
		const { box, el } = boxOn('working', {
			...fakeSender(),
			interrupt: async (paneId: string) => {
				interrupted.push(paneId);
			},
			canInterrupt: () => reaches,
		});
		const stop = el.find('herdr-native-prompt-stop');
		expect(stop.hasClass('herdr-is-hidden')).toBe(true);
		await box.interrupt();
		expect(interrupted).toEqual([]);
		reaches = true;
		box.setStatus('idle');
		box.setStatus('working');
		expect(stop.hasClass('herdr-is-hidden')).toBe(false);
		await box.interrupt();
		expect(interrupted).toHaveLength(1);
	});

	it('has the same + in every style, a menu button with its words for a screen reader (Lasse, 2026-11-30)', () => {
		const { el, host } = hostEl();
		const box = new PromptBox({
			paneId: () => 'w4:p1',
			sender: fakeSender(),
			plusItems: async () => null,
		});
		box.mount(host);
		const plus = el.find('herdr-native-prompt-attach');
		for (const style of ['rounded', 'divided', 'joined', 'floating'] as const) {
			box.setStyle(style);
			expect(el.find('herdr-native-prompt-attach')).toBe(plus);
			expect(plus.getAttribute('aria-haspopup')).toBe('menu');
			expect(plus.getAttribute('aria-label')).toBe('Attach images or change the permission mode');
		}
	});

	it('takes no dropped image while the waiting card stands in (#173)', async () => {
		const { box, el, notices } = boxOn('idle', fakeSender());
		const root = el.find('herdr-native-prompt-box');
		const file = { name: 'a.png', type: 'image/png', size: 4, arrayBuffer: async () => new ArrayBuffer(4) };
		const drag = { dataTransfer: { types: ['Files'], files: [file] } };
		// Shown, the box is a drop target.
		expect(root.dispatch('dragover', drag).defaultPrevented).toBe(true);
		expect(root.hasClass('herdr-is-drop-target')).toBe(true);

		box.setHidden(true);
		expect(root.hasClass('herdr-is-drop-target')).toBe(false);
		expect(root.dispatch('dragover', drag).defaultPrevented).toBe(false);
		expect(root.hasClass('herdr-is-drop-target')).toBe(false);
		expect(root.dispatch('drop', drag).defaultPrevented).toBe(false);
		for (let i = 0; i < 5; i++) await Promise.resolve();
		expect(box.attachedImages).toEqual([]);
		expect(notices).toEqual([]);
	});

	it('folds to its strip while the waiting card stands in, and keeps the draft (#173)', () => {
		const { box, el } = boxOn('idle', fakeSender());
		input(el).value = 'half a thought';
		box.setHidden(true);
		const root = el.find('herdr-native-prompt-box');
		expect(root.hasClass('herdr-is-standing-in')).toBe(true);
		expect(root.findAll('herdr-native-prompt-bar-slot')).toHaveLength(1);
		expect(box.canFocus()).toBe(false);
		box.setHidden(false);
		expect(box.canFocus()).toBe(true);
		expect(box.text).toBe('half a thought');
	});

	it('keeps a manual resize until the box is emptied (#103)', () => {
		const { el } = boxOn('idle', fakeSender());
		// What a drag on the text area's resizer leaves behind: the browser
		// writes the height itself, and it wins over the auto-grow until there
		// is nothing left to size.
		input(el).attrs.style = 'height: 320px;';

		input(el).value = 'still typing';
		input(el).dispatch('input');
		expect(input(el).attrs.style).toBe('height: 320px;');

		input(el).value = '';
		input(el).dispatch('input');
		expect(input(el).attrs.style).toBeUndefined();
	});

	it('drops a manual resize once a send has emptied the box (#103)', async () => {
		const { box, el } = boxOn('idle', fakeSender());
		input(el).value = 'Summarise the design';
		input(el).attrs.style = 'height: 320px;';

		await box.send();

		expect(input(el).attrs.style).toBeUndefined();
	});

	it('closes what was hung on the text area when the box goes, once', () => {
		const { host } = hostEl();
		const close = vi.fn();
		const box = new PromptBox({ paneId: () => 'w4:p1', sender: fakeSender(), onInput: () => close });
		box.mount(host);
		expect(close).not.toHaveBeenCalled();

		box.destroy();
		box.destroy();

		expect(close).toHaveBeenCalledTimes(1);
	});
});

describe('PromptBox: sending', () => {
	it('sends the text verbatim, newlines and all, and empties the box', async () => {
		const sender = fakeSender();
		const { box, el } = boxOn('idle', sender);
		input(el).value = 'first line\n\nthird line';

		await box.send();

		expect(sender.sent).toEqual([{ paneId: 'w4:p1', text: 'first line\n\nthird line' }]);
		expect(input(el).value).toBe('');
	});

	it('keeps what was typed while the send was in flight', async () => {
		// Typing stays enabled during a request, so the box may hold more than
		// was sent by the time herdr answers. Only the sent text goes (#97).
		const sender = deferredSender();
		const { box, el } = boxOn('idle', sender);
		input(el).value = 'again';

		const sending = box.send();
		input(el).value = 'again and the styles too';
		sender.finish();
		await sending;

		expect(sender.sent).toEqual([{ paneId: 'w4:p1', text: 'again' }]);
		expect(input(el).value).toBe(' and the styles too');
	});

	it('keeps a draft that replaced the sent text entirely', async () => {
		const sender = deferredSender();
		const { box, el } = boxOn('idle', sender);
		input(el).value = 'again';

		const sending = box.send();
		input(el).value = 'a different thought';
		sender.finish();
		await sending;

		expect(input(el).value).toBe('a different thought');
	});

	it('sends a leading slash command as typed', async () => {
		const sender = fakeSender();
		const { box, el } = boxOn('idle', sender);
		input(el).value = '/clear';

		await box.send();

		expect(sender.sent).toEqual([{ paneId: 'w4:p1', text: '/clear' }]);
	});

	it('queues while the agent is working, with no optimistic echo in the box', async () => {
		const sender = fakeSender();
		const { box, el } = boxOn('working', sender);
		expect(sendButton(el).textContent).toBe('Queue');
		input(el).value = 'also check the tests';

		await box.send();

		expect(sender.sent).toEqual([{ paneId: 'w4:p1', text: 'also check the tests' }]);
		expect(el.findAll('herdr-native-turn')).toEqual([]);
	});

	it('sends nothing when the box is empty or the agent is blocked', async () => {
		const sender = fakeSender();
		const empty = boxOn('idle', sender);
		await empty.box.send();

		const blocked = boxOn('blocked', sender);
		input(blocked.el).value = 'let me in';
		await blocked.box.send();

		expect(sender.sent).toEqual([]);
	});

	it('shows a notice and keeps the text when the send fails', async () => {
		const sender = fakeSender('agent_blocked');
		const { box, el, notices } = boxOn('idle', sender);
		input(el).value = 'Summarise the design';

		await box.send();

		expect(notices).toEqual(['Gjetr: could not send the prompt (agent_blocked)']);
		expect(input(el).value).toBe('Summarise the design');
	});

	it('sends on a plain enter, and on mod+enter too (#103)', async () => {
		const sender = fakeSender();
		const { el } = boxOn('idle', sender);
		input(el).value = 'Summarise the design';

		input(el).dispatch('keydown', { key: 'Enter', ctrlKey: false, metaKey: false });
		await Promise.resolve();
		expect(sender.sent).toEqual([{ paneId: 'w4:p1', text: 'Summarise the design' }]);

		input(el).value = 'And the tests';
		input(el).dispatch('keydown', { key: 'Enter', ctrlKey: true, metaKey: false });
		await Promise.resolve();
		expect(sender.sent).toEqual([
			{ paneId: 'w4:p1', text: 'Summarise the design' },
			{ paneId: 'w4:p1', text: 'And the tests' },
		]);
	});

	it('makes a newline on shift+enter and sends nothing', async () => {
		const sender = fakeSender();
		const { el } = boxOn('idle', sender);
		input(el).value = 'first line';
		const preventDefault = vi.fn();

		input(el).dispatch('keydown', { key: 'Enter', shiftKey: true, preventDefault });
		await Promise.resolve();

		expect(sender.sent).toEqual([]);
		// The text area's own newline: nothing stops it.
		expect(preventDefault).not.toHaveBeenCalled();
	});

	it('leaves the enter to an input method that is composing (#49)', async () => {
		const sender = fakeSender();
		const { el } = boxOn('idle', sender);
		input(el).value = 'にほんご';
		const preventDefault = vi.fn();

		input(el).dispatch('keydown', { key: 'Enter', isComposing: true, preventDefault });
		await Promise.resolve();

		expect(sender.sent).toEqual([]);
		expect(preventDefault).not.toHaveBeenCalled();
	});

	it('leaves an enter with key code 229 to the input method', () => {
		expect(isSendKey({ key: 'Enter', keyCode: 229 })).toBe(false);
		expect(isSendKey({ key: 'Enter', keyCode: 13 })).toBe(true);
	});

	it('makes Return a newline on a touch screen, where mod+enter and Send still send', async () => {
		// Earlier tests' Shift+Enter would count as a hardware keyboard.
		resetKeyboardSeen();
		expect(isSendKey({ key: 'Enter' }, true)).toBe(false);
		expect(isSendKey({ key: 'Enter', shiftKey: true }, true)).toBe(false);
		expect(isSendKey({ key: 'Enter', ctrlKey: true }, true)).toBe(true);
		expect(isSendKey({ key: 'Enter', metaKey: true }, true)).toBe(true);

		const sender = fakeSender();
		const { el, host } = hostEl();
		let coarse = true;
		const box = new PromptBox({ paneId: () => 'w4:p1', sender, coarsePointer: () => coarse });
		box.mount(host);
		box.setStatus('idle');
		input(el).value = 'first line';
		const preventDefault = vi.fn();

		input(el).dispatch('keydown', { key: 'Enter', preventDefault });
		await Promise.resolve();
		expect(sender.sent).toEqual([]);
		expect(preventDefault).not.toHaveBeenCalled();

		sendButton(el).dispatch('click');
		await Promise.resolve();
		expect(sender.sent).toEqual([{ paneId: 'w4:p1', text: 'first line' }]);

		// The pointer is read at the keystroke: with a mouse again, enter sends.
		coarse = false;
		input(el).value = 'second';
		input(el).dispatch('keydown', { key: 'Enter' });
		await Promise.resolve();
		expect(sender.sent).toHaveLength(2);
	});

	it('sends on Return on a touch screen once a hardware keyboard is seen, Shift+Return a newline (iPad)', async () => {
		resetKeyboardSeen();
		expect(returnIsNewline('auto', true, false)).toBe(true);
		expect(returnIsNewline('auto', true, true)).toBe(false);
		expect(returnIsNewline('auto', false, false)).toBe(false);
		expect(returnIsNewline('send', true, false)).toBe(false);
		expect(returnIsNewline('newline', false, true)).toBe(true);
		// An input method's keystrokes and a plain letter tell nothing.
		expect(noteKeyboardKey({ key: 'a' })).toBe(false);
		expect(noteKeyboardKey({ key: 'Shift', keyCode: 229 })).toBe(false);

		const sender = fakeSender();
		const { el, host } = hostEl();
		let mode: ReturnKeyMode = 'auto';
		const box = new PromptBox({ paneId: () => 'w4:p1', sender, coarsePointer: () => true, returnKey: () => mode });
		box.mount(host);
		box.setStatus('idle');
		input(el).value = 'from the soft keyboard';
		input(el).dispatch('keydown', { key: 'Enter' });
		await Promise.resolve();
		expect(sender.sent).toEqual([]);
		// A capital letter typed on the iPad's keyboard: its Shift comes first.
		input(el).dispatch('keydown', { key: 'Shift' });
		input(el).dispatch('keydown', { key: 'Enter', shiftKey: true });
		await Promise.resolve();
		expect(sender.sent).toEqual([]);
		input(el).dispatch('keydown', { key: 'Enter' });
		await Promise.resolve();
		expect(sender.sent).toEqual([{ paneId: 'w4:p1', text: 'from the soft keyboard' }]);
		// The phone's setting overrides it.
		mode = 'newline';
		input(el).value = 'two\nlines';
		input(el).dispatch('keydown', { key: 'Enter' });
		await Promise.resolve();
		expect(sender.sent).toHaveLength(1);
		resetKeyboardSeen();
	});

	it('keeps the focus in the text area on a touch press of Send, not on a mouse press', () => {
		expect(keepsTypingFocus('touch', true)).toBe(true);
		expect(keepsTypingFocus('pen', true)).toBe(true);
		expect(keepsTypingFocus('mouse', true)).toBe(false);
		expect(keepsTypingFocus('touch', false)).toBe(false);
		expect(keepsTypingFocus(undefined, true)).toBe(false);
		// On a touch screen a trackpad's press too: iOS gives the button no focus.
		expect(keepsTypingFocus('mouse', true, true)).toBe(true);
		expect(keepsTypingFocus('mouse', false, true)).toBe(false);

		const { el } = boxOn('idle', fakeSender());
		const send = sendButton(el);
		expect(send.dispatch('pointerdown', { pointerType: 'touch' }).defaultPrevented).toBe(false);
		input(el).dispatch('focus');
		expect(send.dispatch('pointerdown', { pointerType: 'touch' }).defaultPrevented).toBe(true);
		expect(send.dispatch('pointerdown', { pointerType: 'mouse' }).defaultPrevented).toBe(false);
		input(el).dispatch('blur');
		expect(send.dispatch('pointerdown', { pointerType: 'touch' }).defaultPrevented).toBe(false);
	});

	it('keeps the focus on a touch press of a picker in the bar slot, so the empty box does not fold (iPad)', () => {
		const { box, el } = boxOn('idle', fakeSender());
		const picker = (box.barSlot as unknown as FakeElement).createEl('button', { cls: 'herdr-test-picker' });
		input(el).dispatch('focus');
		expect(picker.dispatch('pointerdown', { pointerType: 'touch' }).defaultPrevented).toBe(true);
		input(el).dispatch('blur');
		expect(picker.dispatch('pointerdown', { pointerType: 'touch' }).defaultPrevented).toBe(false);
	});

	it('holds the card open from a press in the toolbar until just after it ends, whatever the focus does (iPad)', () => {
		vi.useFakeTimers();
		try {
			const { box, el } = boxOn('idle', fakeSender());
			const card = el.find('herdr-native-prompt-card');
			const picker = (box.barSlot as unknown as FakeElement).createEl('button', { cls: 'herdr-test-picker' });
			picker.dispatch('pointerdown', { pointerType: 'touch' });
			expect(card.hasClass('herdr-is-held')).toBe(true);
			picker.dispatch('pointerup', { pointerType: 'touch' });
			vi.advanceTimersByTime(400);
			expect(card.hasClass('herdr-is-held')).toBe(true);
			vi.advanceTimersByTime(200);
			expect(card.hasClass('herdr-is-held')).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});

	it('stays unfolded while kept open, through the end of a press, and folds once let go', () => {
		vi.useFakeTimers();
		try {
			const { box, el } = boxOn('idle', fakeSender());
			const card = el.find('herdr-native-prompt-card');
			const picker = (box.barSlot as unknown as FakeElement).createEl('button', { cls: 'herdr-test-picker' });
			box.keepOpen(true);
			expect(card.hasClass('herdr-is-held')).toBe(true);
			picker.dispatch('pointerdown', { pointerType: 'mouse' });
			picker.dispatch('pointerup', { pointerType: 'mouse' });
			vi.advanceTimersByTime(1000);
			expect(card.hasClass('herdr-is-held')).toBe(true);
			box.keepOpen(false);
			expect(card.hasClass('herdr-is-held')).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});

	it('leaves the enter to the suggest while its popover is open (#98)', async () => {
		const sender = fakeSender();
		const { el, host } = hostEl();
		let open = true;
		const box = new PromptBox({
			paneId: () => 'w4:p1',
			sender,
			onInput: () => ({ close: () => {}, isShowing: () => open }),
		});
		box.mount(host);
		box.setStatus('idle');
		input(el).value = '/clear';

		input(el).dispatch('keydown', { key: 'Enter' });
		await Promise.resolve();
		expect(sender.sent).toEqual([]);

		open = false;
		input(el).dispatch('keydown', { key: 'Enter' });
		await Promise.resolve();
		expect(sender.sent).toEqual([{ paneId: 'w4:p1', text: '/clear' }]);
	});
});

describe('PromptBox: state per agent status', () => {
	it('enables and labels the button, and says when there is no agent', () => {
		const { box, el } = boxOn('idle', fakeSender());
		expect(sendButton(el).textContent).toBe('Send');
		expect(sendButton(el).disabled).toBe(false);
		expect(el.findAll('herdr-native-prompt-hint')).toEqual([]);

		box.setStatus('working');
		expect(sendButton(el).textContent).toBe('Queue');
		expect(sendButton(el).disabled).toBe(false);

		box.setStatus('blocked');
		expect(sendButton(el).disabled).toBe(true);
		expect(el.findAll('herdr-native-prompt-hint')).toEqual([]);

		box.setStatus('unknown');
		expect(sendButton(el).disabled).toBe(true);
		expect(input(el).disabled).toBe(true);
		expect(el.find('herdr-native-prompt-hint').textContent).toBe('No agent in this pane.');
	});
});

// -- The box inside the native surface ------------------------------------

/** A session model a test drives by hand (as in `tests/nativeSurface.test.ts`). */
class FakeModel implements SessionModelView {
	state: TranscriptState = emptyTranscript();
	path: string | null = null;
	/** The tail has delivered the file's lines, as a read transcript has (#99). */
	loaded = false;
	agentSession = '';
	agentStatus: AgentStatus = 'idle';
	blockKind: BlockKind | null = null;
	connected = true;
	private readonly listeners = new Set<(change: SessionChange) => void>();

	on(listener: (change: SessionChange) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/** Nothing here is blocked, so the claim is always free (#99). */
	claimBlock(): boolean {
		return true;
	}

	/** herdr moved the agent's status; no turn changed. */
	setStatus(status: AgentStatus): void {
		this.agentStatus = status;
		this.emit({ changedTurnIds: [], reset: false });
	}

	emit(change: SessionChange): void {
		for (const listener of [...this.listeners]) listener(change);
	}
}

/** Lets the promises of a send settle. */
async function flush(): Promise<void> {
	for (let i = 0; i < 5; i++) await Promise.resolve();
}

class FakeModels implements SessionModels {
	constructor(readonly model: FakeModel) {}
	acquire(): SessionHandleOf<SessionModelView> {
		return { model: this.model, release: () => {} };
	}
}

async function surfaceOn(
	model: FakeModel,
	sender: PromptSender,
	notices?: string[],
): Promise<{ surface: NativePaneSurface; el: FakeElement }> {
	const { el, host } = hostEl();
	const app = { workspace: { openLinkText: vi.fn() } } as unknown as App;
	const surface = new NativePaneSurface({
		...(notices ? { notify: (message: string) => notices.push(message) } : {}),
		app,
		identity: { paneId: 'w4:p1', mode: 'control', endpointId: 'local' },
		onStatus: () => {},
		models: new FakeModels(model),
		sender,
		// The waiting card is `tests/nativeWaiting.test.ts`; nothing here presses it.
		keySender: { sendKeys: async () => {} },
		openInTerminal: () => {},
		autoTrustFolders: () => false,
		// Turn presentation is `tests/nativeSurface.test.ts`; nothing here draws a tool group.
		presentation: () => 'highlight',
		vaultPath: () => '',
	});
	await surface.attach(host);
	return { surface, el };
}

describe('NativePaneSurface: the prompt box', () => {
	it('offers Send to a fresh Claude that has no session yet', async () => {
		const sender = fakeSender();
		const model = new FakeModel();
		// A freshly started Claude sits idle with no `agent_session` and no
		// transcript file until the first prompt (docs/architecture.md).
		const { el } = await surfaceOn(model, sender);

		expect(el.find('herdr-native-empty').textContent).toBe('No session yet.');
		expect(sendButton(el).textContent).toBe('Send');
		expect(sendButton(el).disabled).toBe(false);

		input(el).value = 'Summarise the design';
		sendButton(el).dispatch('click');
		await Promise.resolve();

		expect(sender.sent).toEqual([{ paneId: 'w4:p1', text: 'Summarise the design' }]);
	});

	it('follows the agent status the session model reports', async () => {
		const model = new FakeModel();
		const { el } = await surfaceOn(model, fakeSender());

		model.setStatus('working');
		expect(sendButton(el).textContent).toBe('Queue');

		model.setStatus('unknown');
		expect(sendButton(el).disabled).toBe(true);
		expect(el.find('herdr-native-prompt-hint').textContent).toBe('No agent in this pane.');
	});

	it('takes the box away with the view', async () => {
		const model = new FakeModel();
		const { surface, el } = await surfaceOn(model, fakeSender());
		expect(el.findAll('herdr-native-prompt-box')).toHaveLength(1);

		await surface.detach();

		expect(el.findAll('herdr-native-prompt-box')).toEqual([]);
	});
});

describe('NativePaneSurface: a sent prompt before the transcript has it (ADR-0003, 0.11.0)', () => {
	const pendingRows = (el: FakeElement): FakeElement[] =>
		el.findAll('herdr-native-queue-row').filter((row) => row.hasClass('herdr-is-pending'));
	const note = (row: FakeElement | undefined): string => row?.find('herdr-native-queue-note').textContent ?? '';

	/** The transcript gained a turn opened by `prompt`. */
	function lands(model: FakeModel, id: string, prompt: string): void {
		model.state = { ...model.state, turns: [...model.state.turns, { id, prompt, entries: [], headings: [] }] };
		model.emit({ changedTurnIds: [id], reset: false });
	}

	it('shows the prompt at once, and drops it when its turn lands', async () => {
		const sender = deferredSender();
		const model = new FakeModel();
		const { el } = await surfaceOn(model, sender);

		input(el).value = 'Summarise the design';
		sendButton(el).dispatch('click');
		await Promise.resolve();

		// Before the runtime has answered: there, and not a turn.
		expect(pendingRows(el)).toHaveLength(1);
		expect(pendingRows(el)[0]?.find('herdr-native-queue-text').textContent).toBe('Summarise the design');
		expect(note(pendingRows(el)[0])).toBe('Sending…');
		expect(el.findAll('herdr-native-turn')).toEqual([]);

		sender.finish();
		await flush();
		expect(note(pendingRows(el)[0])).toBe('Sent. Not in the transcript yet.');

		lands(model, 't1', 'Summarise the design');
		expect(pendingRows(el)).toEqual([]);
		expect(el.findAll('herdr-native-turn')).toHaveLength(1);
	});

	it('drops it when the send fails, and keeps the text in the box', async () => {
		const notices: string[] = [];
		const model = new FakeModel();
		const { el } = await surfaceOn(model, fakeSender('the pane is gone'), notices);

		input(el).value = 'Fix the test';
		sendButton(el).dispatch('click');
		await flush();

		expect(pendingRows(el)).toEqual([]);
		expect(input(el).value).toBe('Fix the test');
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain('the pane is gone');
	});

	it('drops it with a notice when nothing lands in time', async () => {
		vi.useFakeTimers();
		try {
			const notices: string[] = [];
			const model = new FakeModel();
			const { el } = await surfaceOn(model, fakeSender(), notices);

			input(el).value = 'Fix the test';
			sendButton(el).dispatch('click');
			await flush();
			expect(pendingRows(el)).toHaveLength(1);

			vi.advanceTimersByTime(PENDING_TIMEOUT_MS);
			expect(pendingRows(el)).toEqual([]);
			expect(notices).toEqual([
				'Gjetr: the prompt was sent, but it has not shown up in the transcript. The terminal shows what the agent got.',
			]);
		} finally {
			vi.useRealTimers();
		}
	});

	it('gives a command no row', async () => {
		const model = new FakeModel();
		const sender = fakeSender();
		const { el } = await surfaceOn(model, sender);

		input(el).value = '/compact';
		sendButton(el).dispatch('click');
		await flush();

		expect(sender.sent).toEqual([{ paneId: 'w4:p1', text: '/compact' }]);
		expect(pendingRows(el)).toEqual([]);
	});
});
