/**
 * What the native view's prompt box says of a send to managed Codex (spec
 * 0.12.0, §10.3, §21.5, ADR-0023): "Added to the running turn", or not
 * confirmed with "Try again" and "Send anyway", kept by this window only and
 * cleared once the prompt turns out delivered; and the queue's paused line
 * when its rows could not follow a moved agent (§7 rule 8).
 */

import { describe, expect, it } from 'vitest';
import { hostEl } from './fixtures/dom';
import { PromptBox, PROMPT_DELIVERED, SEND_TWICE_WARNING } from '../src/native/promptBox';
import { PaneQueue, QUEUE_MOVED, type QueueTimers } from '../src/native/promptQueue';
import { QueueRows } from '../src/native/queueRows';
import { PromptUnconfirmed, type PromptSendOptions, type PromptSender, type PromptSent } from '../src/native/promptSender';

async function flush(): Promise<void> {
	for (let i = 0; i < 6; i++) await Promise.resolve();
}

const idleTimers: QueueTimers = { set: () => ({}), clear: () => {} };

describe('§7 rule 8: the queue says why it waits', () => {
	it('draws the paused reason over the rows, and drops it once they go', () => {
		const queue = new PaneQueue({ send: async () => {}, timers: idleTimers });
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
		queue.holdFor(QUEUE_MOVED);
		rows.render();
		expect(el.find('herdr-native-queue-paused').textContent).toBe(QUEUE_MOVED);
		queue.discard(queue.rows[0]?.id ?? '');
		rows.render();
		expect(el.findAll('herdr-native-queue-paused')).toHaveLength(0);
	});
});

describe('§10.3, §21.5: what the prompt box says of a send', () => {
	function boxWith(answer: (options: PromptSendOptions | undefined) => Promise<void | PromptSent>) {
		const sent: { text: string; options: PromptSendOptions | undefined }[] = [];
		const sender: PromptSender = {
			send: (_paneId, text, _images, options) => {
				sent.push({ text, options });
				return answer(options);
			},
		};
		const notices: string[] = [];
		const { el, host } = hostEl();
		const box = new PromptBox({ paneId: () => 'p1', sender, notify: (m) => notices.push(m) });
		box.mount(host);
		box.setStatus('idle');
		return { box, el, sent, notices };
	}

	it('keeps an unconfirmed prompt in the box and offers Send anyway, which says it may arrive twice, and blocks nothing', async () => {
		const message = 'Not confirmed as sent. Check the conversation before sending again.';
		const { box, el, sent, notices } = boxWith(async (options) => {
			if (sent.length === 1 && !options?.sendAnyway) throw new PromptUnconfirmed(message, 'intent-1');
		});
		el.find('herdr-native-prompt-input').value = 'hello';
		await box.send();
		expect(notices).toEqual([]);
		expect(el.find('herdr-native-prompt-input').value).toBe('hello');
		const receipt = el.find('herdr-native-prompt-receipt');
		expect(receipt.hasClass('herdr-is-hidden')).toBe(false);
		expect(receipt.find('herdr-native-prompt-receipt-text').textContent).toBe(message);
		expect(receipt.find('herdr-native-prompt-receipt-warning').textContent).toBe(SEND_TWICE_WARNING);
		// Nothing is barred by it (ADR-0023): Send anyway sends the text again, saying it may arrive twice.
		el.find('herdr-native-prompt-send-anyway').dispatch('click');
		await flush();
		expect(sent.at(-1)).toEqual({ text: 'hello', options: { sendAnyway: 'intent-1' } });
		expect(el.find('herdr-native-prompt-input').value).toBe('');
		expect(receipt.hasClass('herdr-is-hidden')).toBe(true);
		// And the next prompt goes as any.
		el.find('herdr-native-prompt-input').value = 'next';
		await box.send();
		expect(sent.at(-1)).toEqual({ text: 'next', options: undefined });
		expect(notices).toEqual([]);
	});

	it('Try again asks the sender whether the prompt arrived; one found clears the line', async () => {
		const message = 'Not confirmed as sent. Check the conversation before sending again.';
		let unconfirmed: { message: string; intentId: string } | null = null;
		const asked: string[] = [];
		const sender: PromptSender = {
			send: async () => {
				unconfirmed = { message, intentId: 'intent-1' };
				throw new PromptUnconfirmed(message, 'intent-1');
			},
			unconfirmed: () => unconfirmed,
			delivered: () => (unconfirmed ? null : { text: 'hello' }),
			recheck: async (_paneId, intentId) => {
				asked.push(intentId);
				unconfirmed = null;
				return true;
			},
		};
		const { el, host } = hostEl();
		const box = new PromptBox({ paneId: () => 'p1', sender, notify: () => {} });
		box.mount(host);
		box.setStatus('idle');
		const input = el.find('herdr-native-prompt-input');
		input.value = 'hello';
		await box.send();
		el.find('herdr-native-prompt-try-again').dispatch('click');
		await flush();
		expect(asked).toEqual(['intent-1']);
		expect(el.find('herdr-native-prompt-receipt-text').textContent).toBe(PROMPT_DELIVERED);
		expect(input.value).toBe('');
		expect(el.findAll('herdr-native-prompt-send-anyway')).toHaveLength(0);
	});

	it('a box mounted after the loss (a rebuilt view) offers Send anyway from the sender, and drops it once the record is gone', async () => {
		const message = 'Not confirmed as sent. Check the conversation before sending again.';
		let unconfirmed: { message: string; intentId: string } | null = { message, intentId: 'intent-7' };
		const sent: { text: string; options: PromptSendOptions | undefined }[] = [];
		const sender: PromptSender = {
			send: async (_paneId, text, _images, options) => {
				sent.push({ text, options });
				unconfirmed = null;
			},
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
