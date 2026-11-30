/**
 * Prompts from a phone over a connection that drops (ADR-0012, the finding
 * `ovis-native-view-android`): a send that failed in flight says it may
 * have arrived, and the same text sent again is typed only when the
 * transcript does not show the first one.
 */
import { describe, expect, it } from 'vitest';
import { HcError } from '../src/hc/connection';
import { hcPromptSender } from '../src/hc/actions';
import type { HcClientState } from '../src/hc/client';
import {
	ALREADY_SENT,
	deliveringSender,
	MAYBE_SENT,
	OFFLINE,
	promptTexts,
	type DeliveryClient,
} from '../src/mobile/promptDelivery';
import type { Turn } from '../src/native/conversation';

/** A client whose next answer a test chooses, recording what was asked. */
function fakeClient() {
	const calls: { method: string; params: unknown }[] = [];
	let answer: () => Promise<unknown> = () => Promise.resolve(null);
	const client: DeliveryClient & { stateValue: HcClientState } = {
		stateValue: 'connected',
		get state() {
			return this.stateValue;
		},
		request<T>(method: string, params: unknown): Promise<T> {
			calls.push({ method, params });
			if (this.stateValue !== 'connected') return Promise.reject(new Error('not connected to herdr-core'));
			return answer() as Promise<T>;
		},
	};
	return {
		client,
		calls,
		answerWith: (next: () => Promise<unknown>) => {
			answer = next;
		},
		sends: () => calls.filter((call) => call.method === 'terminal.send').length,
	};
}

function rig() {
	const fake = fakeClient();
	const texts: string[] = [];
	const sender = deliveringSender({
		client: () => fake.client,
		inner: (client) => hcPromptSender(client),
		texts: () => texts,
	});
	return { ...fake, texts, sender };
}

const dropped = () => Promise.reject(new Error('herdr-core connection closed'));

describe('prompts from a phone over a connection that drops', () => {
	it('types a prompt with terminal.send', async () => {
		const { sender, calls } = rig();
		await sender.send('t1', 'Hello there');
		expect(calls).toEqual([{ method: 'terminal.send', params: { terminal: 't1', text: 'Hello there' } }]);
	});

	it('fails as it is when nothing was sent, or the core refused it', async () => {
		const { sender, client, answerWith } = rig();
		client.stateValue = 'reconnecting';
		await expect(sender.send('t1', 'Hello')).rejects.toThrow(OFFLINE);
		client.stateValue = 'connected';
		answerWith(() => Promise.reject(new HcError('terminal.send', { code: -32000, message: 'no such terminal', data: { kind: 'not_found' } })));
		await expect(sender.send('t1', 'Hello')).rejects.toThrow('no such terminal');
	});

	it('says a prompt lost in flight may have arrived, and does not type it again once the transcript shows it', async () => {
		const { sender, answerWith, texts, sends } = rig();
		texts.push('Hello');
		answerWith(dropped);
		await expect(sender.send('t1', 'Hello')).rejects.toThrow(MAYBE_SENT);
		expect(sends()).toBe(1);

		// Back online, the transcript has it once more than before: it arrived.
		answerWith(() => Promise.resolve(null));
		texts.push('Hello\n');
		await expect(sender.send('t1', 'Hello')).rejects.toThrow(ALREADY_SENT);
		expect(sends()).toBe(1);

		// Sent once more on purpose, it goes: the doubt was about one send.
		await sender.send('t1', 'Hello');
		expect(sends()).toBe(2);
	});

	it('says it is offline without asking the core, and still knows a lost prompt once back', async () => {
		const { sender, client, answerWith, texts, calls, sends } = rig();
		answerWith(dropped);
		await expect(sender.send('t1', 'Hello')).rejects.toThrow(MAYBE_SENT);
		const asked = calls.length;
		client.stateValue = 'reconnecting';
		await expect(sender.send('t1', 'Hello')).rejects.toThrow(OFFLINE);
		expect(calls).toHaveLength(asked);
		client.stateValue = 'connected';
		answerWith(() => Promise.resolve(null));
		texts.push('Hello');
		await expect(sender.send('t1', 'Hello')).rejects.toThrow(ALREADY_SENT);
		expect(sends()).toBe(1);
	});

	it('types it again when the transcript does not show it, and only for the same text and agent', async () => {
		const { sender, answerWith, sends } = rig();
		answerWith(dropped);
		await expect(sender.send('t1', 'Hello')).rejects.toThrow(MAYBE_SENT);
		answerWith(() => Promise.resolve(null));
		await sender.send('t2', 'Hello');
		await sender.send('t1', 'Something else');
		await sender.send('t1', 'Hello');
		expect(sends()).toBe(4);
	});
});

describe('the prompt texts a transcript holds', () => {
	it('counts prompts, steers and the queue', () => {
		const turns: Turn[] = [
			{ id: 'a', prompt: 'First', entries: [{ kind: 'steer', text: 'Also this' }], headings: [] },
			{ id: 'b', prompt: '', entries: [], headings: [] },
		];
		expect(promptTexts({ turns, pendingQueue: ['Queued'] })).toEqual(['First', 'Also this', 'Queued']);
	});
});
