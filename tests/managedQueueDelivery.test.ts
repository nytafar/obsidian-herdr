/**
 * A queued row whose send is not confirmed (spec 0.12.0, §10.3, §21.2, E7),
 * through the plugin's own queues (`PromptQueues`, as main.ts builds them)
 * over a managed agent's real session model, sender and input ownership, on
 * the fake herdr-core and App Server. The prompt box learns of a delivery
 * from the agent's ledger; so must the queue, or its "Send now" sends the
 * same text again without the warning.
 */

import { describe, expect, it } from 'vitest';
import { PromptQueues, type PaneQueue } from '../src/native/promptQueue';
import { queuedRowNote } from '../src/native/queueRows';
import { SEND_TWICE_WARNING } from '../src/native/promptBox';
import { SessionModel, type SessionModels } from '../src/native/sessionModel';
import { InputListeners, managedInputOwnership } from '../src/hc/managedInput';
import { ManagedRig, settle } from './fixtures/managedRig';

async function queued() {
	const rig = new ManagedRig();
	const a = rig.client('a');
	const seed = rig.seedBinding({ holder: a.clientId });
	await settle();
	const address = seed.tui ?? '';
	const listeners = new InputListeners();
	a.agents.onChange((changed) => listeners.emit(changed));
	const model = new SessionModel({ endpointId: 'local', paneId: address, watcher: () => a.watcher, source: () => null, threads: () => a.agents });
	model.start();
	const models: SessionModels = { acquire: () => ({ model, release: () => {} }) };
	const notices: string[] = [];
	const queues = new PromptQueues({
		models,
		sender: () => a.prompt,
		input: () => managedInputOwnership(() => a.agents, listeners),
		notify: (message) => void notices.push(message),
		gateChanges: () => () => {},
	});
	await settle(20);
	const queue: PaneQueue = queues.queue('local', address);
	const starts = (): string[] =>
		seed.app.requests.filter((request) => request.method === 'turn/start').map((request) => String((request.params.input as { text: string }[])[0]?.text));
	return { rig, a, seed, address, model, queue, queues, starts, notices };
}

describe('a queued row the agent took without saying so (§10.3, E7)', () => {
	it('leaves the queue once the conversation shows it delivered, and is never sent again', async () => {
		const { seed, queue, queues, model, starts } = await queued();
		seed.app.mute = true;
		queue.add('went through unseen');
		await settle();
		seed.app.dropConnections();
		seed.app.mute = false;
		await settle(40);
		expect(starts()).toEqual(['went through unseen']);
		expect(queue.rows).toEqual([]);
		queues.dispose();
		model.dispose();
	});

	it('stays unconfirmed, says it may arrive twice, and Send now sends it again only as Send anyway', async () => {
		const { seed, queue, queues, model, starts, a, address } = await queued();
		seed.app.lose.add('turn/start');
		queue.add('lost on the way');
		await settle();
		seed.app.dropConnections();
		seed.app.lose.clear();
		await settle(40);
		const row = queue.rows[0];
		expect(row).toBeDefined();
		if (!row) return;
		const note = queuedRowNote(row, queue.status);
		expect(note).not.toMatch(/^Not sent/);
		expect(note).toContain(SEND_TWICE_WARNING);
		expect(a.prompt.unconfirmed?.(address)?.intentId).toBe(row.unconfirmed);
		await queue.sendNow(row.id);
		await settle(10);
		expect(starts()).toEqual(['lost on the way', 'lost on the way']);
		expect(queue.rows).toEqual([]);
		queues.dispose();
		model.dispose();
	});
});
