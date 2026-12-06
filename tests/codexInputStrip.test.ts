/**
 * Who has a managed agent's input, as the native view says it (spec 0.12.0,
 * §10.1, §10.3, §21.2, §21.5, phase D1): the strip over the prompt box with
 * "Take over here", the queue's paused line, and what the prompt box says of
 * a send: "Added to the running turn", or not confirmed with "Send anyway".
 */

import { describe, expect, it } from 'vitest';
import { hostEl } from './fixtures/dom';
import {
	INPUT_OTHER_WINDOW,
	INPUT_TERMINAL,
	INPUT_UNKNOWN,
	InputStrip,
	inputStripLine,
	takeOverLabel,
} from '../src/native/inputStrip';
import { PromptBox, PROMPT_DELIVERED, SEND_TWICE_WARNING } from '../src/native/promptBox';
import { PaneQueue, type QueueTimers } from '../src/native/promptQueue';
import { QueueRows } from '../src/native/queueRows';
import { PromptUnconfirmed, type PromptSendOptions, type PromptSender, type PromptSent } from '../src/native/promptSender';
import type { InputOwnership, InputState } from '../src/native/agentControls';

const state = (over: Partial<InputState>): InputState => ({ owner: 'native', mine: true, pending: false, note: null, ...over });

async function flush(): Promise<void> {
	for (let i = 0; i < 6; i++) await Promise.resolve();
}

const idleTimers: QueueTimers = { set: () => ({}), clear: () => {} };

describe('§10.1: the strip says who has the input', () => {
	it('is nothing while this window has it, and names the other holder with Take over here', () => {
		expect(inputStripLine(null)).toBeNull();
		expect(inputStripLine(state({}))).toBeNull();
		expect(inputStripLine(state({ owner: 'terminal', mine: false }))).toEqual({ text: INPUT_TERMINAL, take: true });
		expect(inputStripLine(state({ owner: 'native', mine: false }))).toEqual({ text: INPUT_OTHER_WINDOW, take: true });
		expect(inputStripLine(state({ owner: 'unknown', mine: false }))).toEqual({ text: INPUT_UNKNOWN, take: true });
	});

	it('says what moved the input in place of the reason, and a note while it is still here alone', () => {
		const note = 'Something was typed in the terminal. The terminal has input now.';
		expect(inputStripLine(state({ owner: 'terminal', mine: false, note }))).toEqual({ text: note, take: true });
		expect(inputStripLine(state({ note: 'Taken back.' }))).toEqual({ text: 'Taken back.', take: false });
	});

	it('counts the queued prompts that go once the input is taken', () => {
		expect(takeOverLabel(0)).toBe('Take over here');
		expect(takeOverLabel(1)).toBe('Take over here (1 queued prompt will be sent)');
		expect(takeOverLabel(2)).toBe('Take over here (2 queued prompts will be sent)');
	});

	it('takes the input here on a click, and redraws when the lease moves', async () => {
		let current = state({ owner: 'terminal', mine: false });
		const taken: string[] = [];
		const input: InputOwnership = {
			state: () => current,
			take: async (paneId, surface) => {
				taken.push(`${paneId}:${surface}`);
				current = state({});
			},
			on: () => () => {},
		};
		const paused = { reason: 'Paused: the terminal has input' as string | null };
		const queue = new PaneQueue({ send: async () => {}, timers: idleTimers, paused: () => paused.reason });
		queue.setStatus('working');
		queue.add('one');
		queue.add('two');
		const { el, host } = hostEl();
		const strip = new InputStrip(host, { input: () => input, paneId: () => 'p1', queue: () => queue, notify: () => {} });
		strip.render();
		const root = el.find('herdr-native-input-strip');
		expect(root.hasClass('herdr-is-hidden')).toBe(false);
		expect(el.find('herdr-native-input-strip-text').textContent).toBe(INPUT_TERMINAL);
		expect(el.find('herdr-native-input-strip-take').textContent).toBe('Take over here (2 queued prompts will be sent)');
		el.find('herdr-native-input-strip-take').dispatch('click');
		await flush();
		expect(taken).toEqual(['p1:native']);
		expect(root.hasClass('herdr-is-hidden')).toBe(true);
		expect(el.findAll('herdr-native-input-strip-take')).toHaveLength(0);
		strip.destroy();
	});

	it('says why a take failed', async () => {
		const notices: string[] = [];
		const input: InputOwnership = {
			state: () => state({ owner: 'native', mine: false }),
			take: () => Promise.reject(new Error('the core refused')),
			on: () => () => {},
		};
		const { el, host } = hostEl();
		const strip = new InputStrip(host, { input: () => input, paneId: () => 'p1', queue: () => null, notify: (m) => notices.push(m) });
		strip.render();
		el.find('herdr-native-input-strip-take').dispatch('click');
		await flush();
		expect(notices).toEqual(['Gjetr: could not take the input here. the core refused']);
	});
});

describe('E7: the queue says why it waits', () => {
	it('draws the paused reason over the rows, and drops it once they go', () => {
		const paused = { reason: 'Paused: another window has input' as string | null };
		const queue = new PaneQueue({ send: async () => {}, timers: idleTimers, paused: () => paused.reason });
		queue.setStatus('working');
		const { el, host } = hostEl();
		const rows = new QueueRows(host, {
			queue: () => queue,
			status: () => 'working',
			heldByAgent: () => [],
			onEdit: () => {},
		});
		rows.render();
		expect(el.findAll('herdr-native-queue-paused')).toHaveLength(0);
		queue.add('later');
		rows.render();
		expect(el.find('herdr-native-queue-paused').textContent).toBe('Paused: another window has input');
		paused.reason = null;
		rows.render();
		expect(el.findAll('herdr-native-queue-paused')).toHaveLength(0);
	});
});

describe('§10.3, §21.2, §21.5: what the prompt box says of a send', () => {
	function boxWith(answer: (options: PromptSendOptions | undefined) => Promise<void | PromptSent>) {
		const sent: { text: string; options: PromptSendOptions | undefined }[] = [];
		const sender: PromptSender = {
			send: (_paneId, text, _images, options) => {
				sent.push({ text, options });
				return answer(options);
			},
			blocked: () => (sent.length ? 'An earlier message is not confirmed.' : null),
		};
		const notices: string[] = [];
		const { el, host } = hostEl();
		const box = new PromptBox({ paneId: () => 'p1', sender, notify: (m) => notices.push(m) });
		box.mount(host);
		box.setStatus('idle');
		return { box, el, sent, notices };
	}

	it('keeps an unconfirmed prompt in the box and offers Send anyway, which says it may arrive twice', async () => {
		const message = 'Not confirmed as sent. Check the conversation before sending again.';
		const { box, el, sent, notices } = boxWith(async (options) => {
			if (!options?.sendAnyway) throw new PromptUnconfirmed(message, 'intent-1');
		});
		el.find('herdr-native-prompt-input').value = 'hello';
		await box.send();
		expect(notices).toEqual([]);
		expect(el.find('herdr-native-prompt-input').value).toBe('hello');
		const receipt = el.find('herdr-native-prompt-receipt');
		expect(receipt.hasClass('herdr-is-hidden')).toBe(false);
		expect(receipt.find('herdr-native-prompt-receipt-text').textContent).toBe(message);
		expect(receipt.find('herdr-native-prompt-receipt-warning').textContent).toBe(SEND_TWICE_WARNING);
		// The plain Send is barred while the earlier one is not confirmed.
		await box.send();
		expect(sent).toHaveLength(1);
		expect(notices).toHaveLength(1);
		el.find('herdr-native-prompt-send-anyway').dispatch('click');
		await flush();
		expect(sent.at(-1)).toEqual({ text: 'hello', options: { sendAnyway: 'intent-1' } });
		expect(el.find('herdr-native-prompt-input').value).toBe('');
		expect(receipt.hasClass('herdr-is-hidden')).toBe(true);
	});

	it('a box mounted after the loss (a rebuilt view) offers Send anyway from the sender, and drops it once the block is gone', async () => {
		const message = 'Not confirmed as sent. Check the conversation before sending again.';
		let unconfirmed: { message: string; intentId: string } | null = { message, intentId: 'intent-7' };
		const sent: { text: string; options: PromptSendOptions | undefined }[] = [];
		const sender: PromptSender = {
			send: async (_paneId, text, _images, options) => {
				sent.push({ text, options });
				unconfirmed = null;
			},
			blocked: () => (unconfirmed ? 'An earlier message is not confirmed.' : null),
			unconfirmed: () => unconfirmed,
		};
		const { el, host } = hostEl();
		const box = new PromptBox({ paneId: () => 'p1', sender, notify: () => {} });
		box.mount(host);
		box.setStatus('idle');
		const receipt = el.find('herdr-native-prompt-receipt');
		expect(receipt.hasClass('herdr-is-hidden')).toBe(false);
		expect(receipt.find('herdr-native-prompt-receipt-text').textContent).toBe(message);
		expect(receipt.find('herdr-native-prompt-receipt-warning').textContent).toBe(SEND_TWICE_WARNING);
		el.find('herdr-native-prompt-input').value = 'hello again';
		el.find('herdr-native-prompt-send-anyway').dispatch('click');
		await flush();
		expect(sent).toEqual([{ text: 'hello again', options: { sendAnyway: 'intent-7' } }]);
		expect(receipt.hasClass('herdr-is-hidden')).toBe(true);
		// Evidence settled it elsewhere: a redraw drops a line the sender put up.
		unconfirmed = { message, intentId: 'intent-8' };
		box.refresh();
		expect(receipt.hasClass('herdr-is-hidden')).toBe(false);
		unconfirmed = null;
		box.refresh();
		expect(receipt.hasClass('herdr-is-hidden')).toBe(true);
	});

	it("a send's own unconfirmed line follows the sender's record: once delivery is confirmed, Send anyway is gone", async () => {
		const message = 'Not confirmed as sent. Check the conversation before sending again.';
		let unconfirmed: { message: string; intentId: string } | null = null;
		const sent: { text: string; options: PromptSendOptions | undefined }[] = [];
		const sender: PromptSender = {
			send: async (_paneId, text, _images, options) => {
				sent.push({ text, options });
				unconfirmed = { message, intentId: 'intent-1' };
				throw new PromptUnconfirmed(message, 'intent-1');
			},
			unconfirmed: () => unconfirmed,
		};
		const { el, host } = hostEl();
		const box = new PromptBox({ paneId: () => 'p1', sender, notify: () => {} });
		box.mount(host);
		box.setStatus('idle');
		el.find('herdr-native-prompt-input').value = 'first words';
		await box.send();
		const receipt = el.find('herdr-native-prompt-receipt');
		expect(receipt.hasClass('herdr-is-hidden')).toBe(false);
		expect(el.findAll('herdr-native-prompt-send-anyway')).toHaveLength(1);
		// A probe found the message delivered: the agent's record has nothing unconfirmed now. A click before the redraw sends nothing.
		unconfirmed = null;
		el.find('herdr-native-prompt-send-anyway').dispatch('click');
		await flush();
		expect(sent).toHaveLength(1);
		expect(receipt.hasClass('herdr-is-hidden')).toBe(true);
		expect(el.findAll('herdr-native-prompt-send-anyway')).toHaveLength(0);
		box.refresh();
		expect(receipt.hasClass('herdr-is-hidden')).toBe(true);
	});

	it('a prompt found delivered after it was unconfirmed says so, and an unchanged draft is cleared, so Enter cannot send it again (§10.3)', async () => {
		const message = 'Not confirmed as sent. Check the conversation before sending again.';
		let unconfirmed: { message: string; intentId: string } | null = null;
		let delivered: string | null = null;
		const sent: string[] = [];
		const sender: PromptSender = {
			send: async (_paneId, text) => {
				sent.push(text);
				if (sent.length > 1) return;
				unconfirmed = { message, intentId: 'intent-1' };
				throw new PromptUnconfirmed(message, 'intent-1');
			},
			unconfirmed: () => unconfirmed,
			delivered: (_paneId, intentId) => (intentId === 'intent-1' && delivered !== null ? { text: delivered } : null),
		};
		const { el, host } = hostEl();
		const box = new PromptBox({ paneId: () => 'p1', sender, notify: () => {} });
		box.mount(host);
		box.setStatus('idle');
		const input = el.find('herdr-native-prompt-input');
		input.value = 'first words';
		await box.send();
		expect(input.value).toBe('first words');
		// A probe found it delivered: the record is gone, and Enter comes before any redraw.
		unconfirmed = null;
		delivered = 'first words';
		await box.send();
		expect(sent).toEqual(['first words']);
		expect(input.value).toBe('');
		const receipt = el.find('herdr-native-prompt-receipt');
		expect(receipt.hasClass('herdr-is-hidden')).toBe(false);
		expect(receipt.find('herdr-native-prompt-receipt-text').textContent).toBe(PROMPT_DELIVERED);
		expect(el.findAll('herdr-native-prompt-send-anyway')).toHaveLength(0);
		box.refresh();
		expect(receipt.find('herdr-native-prompt-receipt-text').textContent).toBe(PROMPT_DELIVERED);
	});

	it('a draft changed since the unconfirmed send is the user\'s next message: the note shows, and the text stays', async () => {
		const message = 'Not confirmed as sent. Check the conversation before sending again.';
		let unconfirmed: { message: string; intentId: string } | null = null;
		const sender: PromptSender = {
			send: async () => {
				unconfirmed = { message, intentId: 'intent-1' };
				throw new PromptUnconfirmed(message, 'intent-1');
			},
			unconfirmed: () => unconfirmed,
			delivered: () => ({ text: 'first words' }),
		};
		const { el, host } = hostEl();
		const box = new PromptBox({ paneId: () => 'p1', sender, notify: () => {} });
		box.mount(host);
		box.setStatus('idle');
		const input = el.find('herdr-native-prompt-input');
		input.value = 'first words';
		await box.send();
		input.value = 'first words, and more';
		unconfirmed = null;
		box.refresh();
		expect(input.value).toBe('first words, and more');
		expect(el.find('herdr-native-prompt-receipt-text').textContent).toBe(PROMPT_DELIVERED);
	});

	it('says a prompt folded into the running turn went there, and nothing more', async () => {
		const { box, el, sent } = boxWith(async () => ({ note: 'Added to the running turn' }));
		el.find('herdr-native-prompt-input').value = 'also this';
		await box.send();
		expect(sent).toHaveLength(1);
		expect(el.find('herdr-native-prompt-receipt-text').textContent).toBe('Added to the running turn');
		expect(el.findAll('herdr-native-prompt-send-anyway')).toHaveLength(0);
	});
});
