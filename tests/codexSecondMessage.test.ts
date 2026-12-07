/**
 * The second message of a new managed Codex agent, sent right after the
 * first (ADR-0023, spec 0.12.0 §7 rule 8, §10.3), as Obsidian draws it: the
 * real session model and native surface over the fake herdr-core and App
 * Server, the prompt box sending through the managed sender. After the first
 * turn the row moves from the App Server's address to the TUI's, and the tab
 * follows it (`main.ts` retargets on `onMoved`): the view's model on the old
 * address goes, a new one opens on the new. A message sent across that move
 * must never flash "Not confirmed as sent".
 */

import { beforeEach, describe, expect, it } from 'vitest';
import type { App } from 'obsidian';
import { hostEl, type FakeElement } from './fixtures/dom';
import { MarkdownRenderer, Menu } from './fixtures/obsidian';
import { ManagedRig, SCOPE_KEY, settle, VAULT, type RigClient } from './fixtures/managedRig';
import { NativePaneSurface } from '../src/native/surface';
import { SessionModel, type SessionModels } from '../src/native/sessionModel';
import type { PromptSender } from '../src/native/promptSender';

beforeEach(() => {
	MarkdownRenderer.reset();
	Menu.shown = [];
});

const START = { cwd: `${VAULT}/notes`, scope: SCOPE_KEY, endpointId: 'local' };
const PLACEMENT = { cwd: `${VAULT}/notes`, space: null };

/** One model per address, made on acquire and disposed on the last release, as the plugin's models are. */
function modelsOver(client: RigClient): SessionModels {
	const held = new Map<string, { model: SessionModel; count: number }>();
	return {
		acquire: (_endpointId, paneId) => {
			let entry = held.get(paneId);
			if (!entry) {
				const model = new SessionModel({ endpointId: 'local', paneId, watcher: () => client.watcher, source: () => null, threads: () => client.agents });
				model.start();
				entry = { model, count: 0 };
				held.set(paneId, entry);
			}
			entry.count++;
			const mine = entry;
			return {
				model: mine.model,
				release: () => {
					mine.count--;
					if (mine.count === 0) {
						held.delete(paneId);
						mine.model.dispose();
					}
				},
			};
		},
	};
}

async function startedView() {
	const rig = new ManagedRig();
	const a = rig.client('a');
	const started = await a.agents.start(START, PLACEMENT);
	if (!started.ok) throw new Error(started.reason);
	const server = started.binding.server ?? '';
	// Every record of an unconfirmed prompt the box is shown, whenever it asks.
	const seen: string[] = [];
	const sender: PromptSender = {
		...a.prompt,
		unconfirmed: (paneId) => {
			const record = a.prompt.unconfirmed?.(paneId) ?? null;
			if (record) seen.push(record.message);
			return record;
		},
	};
	const { el, host } = hostEl();
	const vault = { getConfig: () => true, on: (_: string, callback: unknown) => callback, offref: () => {} };
	const notices: string[] = [];
	const surface = new NativePaneSurface({
		app: { workspace: { openLinkText: () => {} }, vault } as unknown as App,
		identity: { paneId: server, mode: 'control', endpointId: 'local' },
		onStatus: () => {},
		models: modelsOver(a),
		sender,
		keySender: { sendKeys: async () => {} },
		responder: a.responder,
		sessionSettings: () => a.settings.sessionSettings(null, server),
		contextUsage: () => null,
		notify: (message) => notices.push(message),
		openInTerminal: () => {},
		autoTrustFolders: () => false,
		presentation: () => 'highlight',
		vaultPath: () => VAULT,
	});
	// The tab follows the row, as main.ts retargets it.
	const moves: [string, string][] = [];
	a.agents.onMoved((from, to) => {
		moves.push([from, to]);
		void surface.setIdentity({ paneId: to, mode: 'control', endpointId: 'local' });
	});
	await surface.attach(host);
	await settle(12);
	return { rig, a, started, server, el, surface, seen, notices, moves };
}

const receipt = (el: FakeElement): string | null => {
	const box = el.find('herdr-native-prompt-receipt');
	return box.hasClass('herdr-is-hidden') ? null : box.textContent;
};

/** Types into the box and presses Send, then lets everything run, noting every receipt the box shows meanwhile. */
async function sendFromBox(el: FakeElement, text: string, shown: (string | null)[]): Promise<void> {
	const input = el.find('herdr-native-prompt-input') as FakeElement & { value: string };
	input.value = text;
	el.find('herdr-native-prompt-send').dispatch('click');
	for (let step = 0; step < 30; step++) {
		await settle();
		shown.push(receipt(el));
	}
}

describe('the second message of a new agent, across the move to the TUI', () => {
	it('two messages in a row: both go, the tab follows the TUI, and nothing says "Not confirmed"', async () => {
		const { rig, started, el, surface, seen, notices, moves, server } = await startedView();
		const shown: (string | null)[] = [];
		await sendFromBox(el, 'first words', shown);
		const tui = [...rig.core.terminals.values()].find((raw) => raw.labels['gjetr.codex.role'] === 'tui')?.address ?? '';
		expect(tui).not.toBe('');
		expect(moves).toEqual([[server, tui]]);
		await sendFromBox(el, 'second words', shown);
		const app = rig.server(started.binding.socket);
		const starts = app.requests.filter((request) => request.method === 'turn/start').map((request) => (request.params.input as { text: string }[])[0]?.text);
		expect(starts).toEqual(['first words', 'second words']);
		expect(seen).toEqual([]);
		expect(shown.filter((text) => text !== null)).toEqual([]);
		expect(notices).toEqual([]);
		await surface.detach();
	});

	it('the first turn still runs through the move, as a real one does: it ends, and the second message goes unflagged', async () => {
		const { rig, started, el, surface, seen, notices, moves } = await startedView();
		const app = rig.server(started.binding.socket);
		app.autoComplete = false;
		const shown: (string | null)[] = [];
		await sendFromBox(el, 'first words', shown);
		expect(moves).toHaveLength(1);
		const threadId = rig.labels(started.binding.server ?? '')?.thread ?? '';
		app.finish(threadId);
		app.announce(threadId, 'thread/status/changed', { threadId, status: { type: 'idle' } });
		for (let step = 0; step < 10; step++) {
			await settle();
			shown.push(receipt(el));
		}
		app.autoComplete = true;
		await sendFromBox(el, 'second words', shown);
		const starts = app.requests.filter((request) => request.method === 'turn/start').map((request) => (request.params.input as { text: string }[])[0]?.text);
		expect(starts).toEqual(['first words', 'second words']);
		expect(seen).toEqual([]);
		expect(shown.filter((text) => text !== null)).toEqual([]);
		expect(notices).toEqual([]);
		await surface.detach();
	});

	it('the second message sent while the move is still under way', async () => {
		const { rig, started, el, surface, seen, notices } = await startedView();
		const shown: (string | null)[] = [];
		const input = el.find('herdr-native-prompt-input') as FakeElement & { value: string };
		input.value = 'first words';
		el.find('herdr-native-prompt-send').dispatch('click');
		// As soon as the TUI's row is there, the user sends again: the tab may still be on its way.
		for (let step = 0; step < 40; step++) {
			await settle(1);
			shown.push(receipt(el));
			if ([...rig.core.terminals.values()].some((raw) => raw.labels['gjetr.codex.role'] === 'tui')) break;
		}
		await sendFromBox(el, 'second words', shown);
		const app = rig.server(started.binding.socket);
		const starts = app.requests.filter((request) => request.method === 'turn/start').map((request) => (request.params.input as { text: string }[])[0]?.text);
		expect(starts).toEqual(['first words', 'second words']);
		expect(seen).toEqual([]);
		expect(shown.filter((text) => text !== null)).toEqual([]);
		expect(notices).toEqual([]);
		await surface.detach();
	});
});
