/**
 * The context readout of a managed Codex tab closed and opened again in the
 * same session, as Obsidian draws it: the real session model, native surface
 * and session bar over the fake App Server. Codex reports usage only in
 * `thread/tokenUsage/updated` after a model call; no thread, turn or resume
 * answer carries it (parity recordings). The last usage per thread is kept
 * while the plugin runs, so a reopened tab shows it at once.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import type { App } from 'obsidian';
import { hostEl } from './fixtures/dom';
import { MarkdownRenderer, Menu } from './fixtures/obsidian';
import { ManagedRig, settle, VAULT, type RigClient } from './fixtures/managedRig';
import { NativePaneSurface } from '../src/native/surface';
import { SessionModel, type SessionModels } from '../src/native/sessionModel';
import { forgetThreadUsage } from '../src/codex/threadConversation';

beforeEach(() => {
	MarkdownRenderer.reset();
	Menu.shown = [];
	forgetThreadUsage();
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
		// As `paneContext` asks the kind's controls, every draw.
		sessionSettings: () => client.settings.sessionSettings(null, address),
		contextUsage: () => client.settings.contextUsage(address),
		openInTerminal: () => {},
		autoTrustFolders: () => false,
		presentation: () => 'highlight',
		vaultPath: () => VAULT,
	});
	return { model, surface, el, host };
}

const readoutHidden = (el: ReturnType<typeof hostEl>['el']): boolean => el.find('herdr-native-session-context').hasClass('herdr-is-hidden');

describe('the context readout of a managed Codex tab, reopened', () => {
	it('shows the thread’s last usage at once, with no model call since', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a');
		const seed = rig.seedBinding();
		await settle();
		const first = surfaceOver(a, seed.tui ?? '');
		await first.surface.attach(first.host);
		await settle(12);
		expect(readoutHidden(first.el)).toBe(true);
		seed.app.usage(seed.threadId, { input: 18448, cached: 4000, output: 12 });
		await settle(6);
		expect(first.el.find('herdr-native-session-tokens').textContent).toBe('18k / 258k');
		await first.surface.detach();
		first.model.dispose();
		// The agent lets its link go once no view holds it (the rig's linger is 50 ms): the thread's conversation is gone.
		await new Promise((resolve) => setTimeout(resolve, 80));
		expect(a.agents.pane(seed.tui ?? '')?.agent.conversation).toBeNull();

		const reopened = surfaceOver(a, seed.tui ?? '');
		await reopened.surface.attach(reopened.host);
		await settle(12);
		expect(readoutHidden(reopened.el)).toBe(false);
		expect(reopened.el.find('herdr-native-session-tokens').textContent).toBe('18k / 258k');
		expect(seed.app.requests.filter((request) => request.method === 'turn/start')).toEqual([]);
		// The breakdown too, from the remembered call.
		reopened.el.find('herdr-native-session-context').dispatch('click', {});
		await settle(6);
		expect(reopened.el.find('herdr-native-context-title').textContent).toBe('GPT-6.2-Sol · 18.5k / 258.4k tokens (7%)');
		await reopened.surface.detach();
		reopened.model.dispose();
	});

	it('shows nothing for a thread that has reported no usage in this session', async () => {
		const rig = new ManagedRig();
		const a = rig.client('a');
		const seed = rig.seedBinding();
		await settle();
		const view = surfaceOver(a, seed.tui ?? '');
		await view.surface.attach(view.host);
		await settle(12);
		expect(readoutHidden(view.el)).toBe(true);
		await view.surface.detach();
		view.model.dispose();
	});
});
