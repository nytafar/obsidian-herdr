/**
 * The session bar of a new managed Codex agent before its first message, as
 * Obsidian draws it: the real session model and native surface over the fake
 * herdr-core and App Server, the senders composed as `herdrCoreKind` composes
 * them, the App Server answering as the pickers recordings
 * (`fixtures/codex-app-server/pickers-*`) measured Codex to.
 *
 * - the pickers work before the thread exists, and show what the first turn
 *   will run with: the user's Codex config (`config/read`), else
 *   `model/list`'s default model and the model's own effort;
 * - a pick shows at once, is held by the agent, and reaches Codex with the
 *   first message: `thread/settings/update` on the new thread before its
 *   `turn/start`; no thread is made before;
 * - a refused update sends no turn: the box keeps the draft, says why, and
 *   the next send starts again.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import type { App } from 'obsidian';
import { hostEl, type FakeElement } from './fixtures/dom';
import { MarkdownRenderer, Menu } from './fixtures/obsidian';
import { ManagedRig, SCOPE_KEY, settle, VAULT, type RigClient } from './fixtures/managedRig';
import type { Json } from './fixtures/fakeAppServer';
import { NativePaneSurface } from '../src/native/surface';
import { SessionModel, type SessionModels } from '../src/native/sessionModel';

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

/** A new agent, its view open on the App Server's row before the first message; `config` is the user's Codex config. */
async function newAgent(config?: Json) {
	const rig = new ManagedRig();
	const a = rig.client('a');
	const started = await a.agents.start(START, PLACEMENT);
	if (!started.ok) throw new Error(started.reason);
	const server = started.binding.server ?? '';
	const app = rig.server(started.binding.socket);
	if (config) app.config = { ...app.config, ...config };
	const { el, host } = hostEl();
	const vault = { getConfig: () => true, on: (_: string, callback: unknown) => callback, offref: () => {} };
	const notices: string[] = [];
	const surface = new NativePaneSurface({
		app: { workspace: { openLinkText: () => {} }, vault } as unknown as App,
		identity: { paneId: server, mode: 'control', endpointId: 'local' },
		onStatus: () => {},
		models: modelsOver(a),
		sender: a.prompt,
		keySender: { sendKeys: async () => {} },
		responder: a.responder,
		// As `paneContext` asks the kind's controls, every draw; the tab follows the row as main.ts retargets it.
		sessionSettings: () => a.settings.sessionSettings(null, surfaceIdentity.paneId),
		contextUsage: () => null,
		confirmSetting: () => Promise.resolve(true),
		notify: (message) => notices.push(message),
		openInTerminal: () => {},
		autoTrustFolders: () => false,
		presentation: () => 'highlight',
		vaultPath: () => VAULT,
	});
	const surfaceIdentity = { paneId: server };
	a.agents.onMoved((_from, to) => {
		surfaceIdentity.paneId = to;
		void surface.setIdentity({ paneId: to, mode: 'control', endpointId: 'local' });
	});
	await surface.attach(host);
	await settle(12);
	return { rig, a, app, started, server, el, surface, notices, agent: () => a.agents.pane(surfaceIdentity.paneId)?.agent ?? null };
}

const picker = (el: FakeElement, setting: 'model' | 'effort' | 'mode'): FakeElement => el.find(`herdr-native-session-${setting}`);
const shown = (el: FakeElement, setting: 'model' | 'effort' | 'mode'): string | null => picker(el, setting).find('herdr-native-session-value').textContent;
const disabled = (el: FakeElement, setting: 'model' | 'effort' | 'mode'): boolean => (picker(el, setting) as FakeElement & { disabled?: boolean }).disabled === true;

/** Opens a picker's menu and returns its items. */
function open(el: FakeElement, setting: 'model' | 'effort' | 'mode') {
	const before = Menu.shown.length;
	picker(el, setting).dispatch('click', { clientX: 1, clientY: 1 });
	return Menu.shown.slice(before)[0]?.items ?? [];
}

/** Types into the box and presses Send, then lets everything run. */
async function sendFromBox(el: FakeElement, text: string): Promise<void> {
	const input = el.find('herdr-native-prompt-input') as FakeElement & { value: string };
	input.value = text;
	el.find('herdr-native-prompt-send').dispatch('click');
	await settle(30);
}

const draft = (el: FakeElement): string => (el.find('herdr-native-prompt-input') as FakeElement & { value: string }).value;

describe('a new managed Codex agent’s session bar before the first message', () => {
	it('shows what the first turn will run with, from the user’s Codex config, and makes no thread', async () => {
		const { app, el, surface } = await newAgent({ model: 'gpt-6.1-terra', approval_policy: 'on-request', sandbox_mode: 'workspace-write' });
		expect(shown(el, 'model')).toBe('GPT-6.1 Terra');
		// The config names no effort: the model's own default, which Codex runs then.
		expect(shown(el, 'effort')).toBe('○ low');
		expect(shown(el, 'mode')).toBe('Ask for approval');
		for (const setting of ['model', 'effort', 'mode'] as const) expect(disabled(el, setting)).toBe(false);
		expect(el.textContent).not.toContain('After the first message.');
		expect(app.requests.map((request) => request.method)).not.toContain('thread/start');
		await surface.detach();
	});

	it('with nothing in the config: model/list’s default model and its own effort', async () => {
		const { el, surface } = await newAgent();
		expect(shown(el, 'model')).toBe('GPT-6.2-Sol');
		expect(shown(el, 'effort')).toBe('○ low');
		expect(disabled(el, 'mode')).toBe(false);
		await surface.detach();
	});

	it('takes model, effort and mode picks, shows them at once, and sends them before the first turn', async () => {
		const { app, el, surface, agent } = await newAgent({ model: 'gpt-6.1-terra', model_reasoning_effort: 'high', approval_policy: 'on-request', sandbox_mode: 'workspace-write' });
		const models = open(el, 'model');
		expect(models.map((item) => item.title)).toEqual(['GPT-6.2-Sol', 'GPT-6.1 Terra', 'GPT-5.5']);
		expect(models.find((item) => item.checked)?.title).toBe('GPT-6.1 Terra');
		models[2]?.click?.();
		await settle(12);
		expect(shown(el, 'model')).toBe('GPT-5.5');

		// GPT-5.5's own efforts, with the config's effort still checked.
		const efforts = open(el, 'effort');
		expect(efforts.map((item) => item.title)).toEqual(['○ low', '◐ medium', '● high', 'xhigh']);
		expect(efforts.find((item) => item.checked)?.title).toBe('● high');
		efforts[3]?.click?.();
		await settle(12);
		expect(shown(el, 'effort')).toBe('xhigh');

		const modes = open(el, 'mode');
		expect(modes.find((item) => item.checked)?.title).toBe('Ask for approval');
		modes[3]?.click?.();
		await settle(12);
		expect(shown(el, 'mode')).toBe('Read only');
		// Held, not sent: there is no thread yet.
		expect(app.requests.map((request) => request.method).filter((method) => method.startsWith('thread/') || method.startsWith('turn/'))).toEqual([]);
		expect(agent()?.phase).toBe('uncommitted');

		await sendFromBox(el, 'hello picks');
		const calls = app.requests.filter((request) => ['thread/start', 'thread/settings/update', 'turn/start'].includes(request.method));
		expect(calls.map((request) => request.method)).toEqual(['thread/start', 'thread/settings/update', 'turn/start']);
		const threadId = calls[2]?.params.threadId;
		expect(calls[1]?.params).toEqual({
			threadId,
			model: 'gpt-5.5',
			effort: 'xhigh',
			approvalPolicy: 'on-request',
			approvalsReviewer: 'user',
			permissions: ':read-only',
		});
		// The thread says what it runs with from here, and it is the pick.
		expect(shown(el, 'model')).toBe('GPT-5.5');
		expect(shown(el, 'effort')).toBe('xhigh');
		expect(shown(el, 'mode')).toBe('Read only');
		await surface.detach();
	});

	it('a first message with no picks sends no settings update', async () => {
		const { app, el, surface } = await newAgent();
		await sendFromBox(el, 'hello plain');
		const methods = app.requests.map((request) => request.method);
		expect(methods).toContain('turn/start');
		expect(methods).not.toContain('thread/settings/update');
		await surface.detach();
	});

	it('a refused update sends no turn: the draft stays with Codex’s words, and the next send starts again', async () => {
		const { app, el, surface, notices, agent } = await newAgent();
		const models = open(el, 'model');
		models[2]?.click?.();
		await settle(12);
		app.failNext.set('thread/settings/update', { code: -32600, message: 'model gpt-5.5 is not available' });
		await sendFromBox(el, 'hello refused');
		expect(app.requests.map((request) => request.method)).not.toContain('turn/start');
		expect(draft(el)).toBe('hello refused');
		expect([...notices, el.textContent].join('\n')).toContain('Codex refused the settings: model gpt-5.5 is not available');
		expect(agent()?.phase).toBe('uncommitted');
		// The pick is kept, and the next send carries it.
		expect(shown(el, 'model')).toBe('GPT-5.5');
		await sendFromBox(el, 'hello again');
		const updates = app.requests.filter((request) => request.method === 'thread/settings/update');
		expect(updates).toHaveLength(2);
		expect(updates[1]?.params.model).toBe('gpt-5.5');
		expect(app.requests.filter((request) => request.method === 'turn/start')).toHaveLength(1);
		await surface.detach();
	});
});
