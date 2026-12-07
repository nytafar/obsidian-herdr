/**
 * The native view's senders for managed Codex (spec 0.12.0, §10.2, E7,
 * §21.5): a queued row goes as a held prompt, and a row the agent is not
 * ready for is held back, not failed.
 */

import { describe, expect, it } from 'vitest';
import type { IntentReceipt } from '../src/agentSession/intent';
import { managedPromptSender } from '../src/hc/managedSenders';
import type { HcManagedAgents } from '../src/hc/managedAgents';
import { PromptHeldBack, type PromptSender } from '../src/native/promptSender';

type PromptOptions = { steer?: boolean; sendAnyway?: string; held?: boolean };

function senderFor(answer: (options: PromptOptions) => IntentReceipt & { intentId?: string }) {
	const asked: PromptOptions[] = [];
	const agent = {
		prompt: async (_text: string, options: PromptOptions = {}) => {
			asked.push(options);
			return answer(options);
		},
	};
	const agents = {
		pane: (paneId: string) => (paneId === 'p1' ? { agent } : null),
		blockedReason: () => null,
	} as unknown as HcManagedAgents;
	const plain: PromptSender = { send: async () => {} };
	return { sender: managedPromptSender(plain, () => agents), asked };
}

describe('a queued row (§21.5)', () => {
	it('goes as a held prompt, so the agent checks for a running turn right before it goes', async () => {
		const { sender, asked } = senderFor(() => ({ status: 'accepted', turnId: 't2' }));
		await sender.send('p1', 'queued', undefined, { held: true });
		expect(asked).toEqual([{ steer: false, held: true }]);
	});

	it('is held back, quietly, when a turn started before its bytes went', async () => {
		const { sender } = senderFor(() => ({ status: 'rejected', code: 'turn-running', message: 'A turn is running.' }));
		await expect(sender.send('p1', 'queued', undefined, { held: true })).rejects.toBeInstanceOf(PromptHeldBack);
	});
});
