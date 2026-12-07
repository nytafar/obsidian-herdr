/**
 * The Codex timeline as Obsidian draws it (spec 0.12.0, §11.2, §11.4): the
 * real session model following a managed binding's thread, the real native
 * surface over it, the fake App Server behind both. `codexTimeline.test.ts`
 * hands the renderer the vocabulary directly; this asks whether the
 * vocabulary reaches the renderer the way the view reads it.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import type { App } from 'obsidian';
import { hostEl } from './fixtures/dom';
import { MarkdownRenderer } from './fixtures/obsidian';
import { ManagedRig, settle, type RigClient } from './fixtures/managedRig';
import { NativePaneSurface } from '../src/native/surface';
import { SessionModel, type SessionModels } from '../src/native/sessionModel';

beforeEach(() => {
	MarkdownRenderer.reset();
});

function surfaceOver(client: RigClient, address: string) {
	const model = new SessionModel({ endpointId: 'local', paneId: address, watcher: () => client.watcher, source: () => null, threads: () => client.agents });
	model.start();
	const models: SessionModels = { acquire: () => ({ model, release: () => {} }) };
	const { el, host } = hostEl();
	const vault = { getConfig: () => true, on: (_: string, callback: unknown) => callback, offref: () => {} };
	const surface = new NativePaneSurface({
		app: { workspace: { openLinkText: () => {} }, vault } as unknown as App,
		identity: { paneId: address, mode: 'control', endpointId: 'local' },
		onStatus: () => {},
		models,
		sender: client.prompt,
		keySender: { sendKeys: async () => {} },
		responder: client.responder,
		openInTerminal: () => {},
		autoTrustFolders: () => false,
		presentation: () => 'highlight',
		vaultPath: () => '/home/lasse/hvelv',
	});
	return { model, surface, el, host };
}

describe('the Codex vocabulary reaches the timeline through the session model', () => {
	it('a command is labelled Command and the plan is the to-do list, not a generic tool', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a');
		const { tui, threadId, app } = rig.seedBinding({ holder: a.clientId });
		const thread = rig.threads.get(threadId);
		const turn = thread?.turns[0];
		turn?.items.splice(1, 0, {
			type: 'commandExecution',
			id: 'cmd-1',
			command: 'npm test',
			cwd: '/w',
			status: 'completed',
			aggregatedOutput: '',
			exitCode: 0,
		});
		await settle();
		const { model, surface, el, host } = surfaceOver(a, tui ?? '');
		await surface.attach(host);
		await settle(12);
		expect(model.format?.name).toBe('Codex');
		expect(el.find('herdr-native-tool').textContent).toBe('Command npm test');
		// A plan arrives for the turn: the to-do list, under the vocabulary's `todo` kind.
		app.announce(threadId, 'turn/plan/updated', {
			threadId,
			turnId: turn?.id ?? '',
			explanation: null,
			plan: [{ step: 'Read', status: 'inProgress' }, { step: 'Write', status: 'pending' }],
		});
		await settle(12);
		expect(el.find('herdr-native-todo-summary').textContent).toBe('Updated the to-do list · 0 of 2 done');
		await surface.detach();
		model.dispose();
	});
});
