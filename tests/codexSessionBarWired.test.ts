/**
 * The session bar of a managed Codex pane, as Obsidian draws it (§17): the
 * real session model following the binding's thread, the real native
 * surface and its session bar, the senders composed as `herdrCoreKind`
 * composes them (`managedSettingsControls`), and the fake App Server behind
 * all of it, answering as the parity recordings
 * (`fixtures/codex-app-server/parity-*`) measured Codex to.
 *
 * - the readout is the newest call's usage against the model's window;
 * - the model picker lists `model/list`'s models by name, the effort picker
 *   the thread's model's own efforts, the mode picker Codex's presets, each
 *   with the thread's current value checked;
 * - a pick is `thread/settings/update`, and the bar shows the new value only
 *   once `thread/settings/updated` says it;
 * - a change made in the TUI reaches the bar the same way;
 * - full access asks first, and a "no" sends nothing;
 * - any window changes them: nobody owns the input (ADR-0023); the pickers
 *   wait only while a turn runs.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import type { App } from 'obsidian';
import { hostEl, type FakeElement } from './fixtures/dom';
import { MarkdownRenderer, Menu } from './fixtures/obsidian';
import { ManagedRig, settle, type RigClient } from './fixtures/managedRig';
import { NativePaneSurface } from '../src/native/surface';
import { SessionModel, type SessionModels } from '../src/native/sessionModel';
import type { SettingQuestion } from '../src/native/sessionSettings';

beforeEach(() => {
	MarkdownRenderer.reset();
	Menu.shown = [];
});

function surfaceOver(client: RigClient, address: string, confirm: (question: SettingQuestion) => Promise<boolean> = () => Promise.resolve(true)) {
	const model = new SessionModel({ endpointId: 'local', paneId: address, watcher: () => client.watcher, source: () => null, threads: () => client.agents });
	model.start();
	const models: SessionModels = { acquire: () => ({ model, release: () => {} }) };
	const { el, host } = hostEl();
	const vault = { getConfig: () => true, on: (_: string, callback: unknown) => callback, offref: () => {} };
	const notices: string[] = [];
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
		confirmSetting: confirm,
		notify: (message) => notices.push(message),
		openInTerminal: () => {},
		autoTrustFolders: () => false,
		presentation: () => 'highlight',
		vaultPath: () => '/home/lasse/hvelv',
	});
	return { model, surface, el, host, notices };
}

const picker = (el: FakeElement, setting: 'model' | 'effort' | 'mode'): FakeElement => el.find(`herdr-native-session-${setting}`);
const shown = (el: FakeElement, setting: 'model' | 'effort' | 'mode'): string | null => picker(el, setting).find('herdr-native-session-value').textContent;

/** Opens a picker's menu and returns its items. */
function open(el: FakeElement, setting: 'model' | 'effort' | 'mode') {
	const before = Menu.shown.length;
	picker(el, setting).dispatch('click', { clientX: 1, clientY: 1 });
	return Menu.shown.slice(before)[0]?.items ?? [];
}

async function attached(window: 'a' | 'b' = 'a') {
	const rig = new ManagedRig();
	const a = rig.client('a');
	const b = rig.client('b');
	const seed = rig.seedBinding();
	await settle();
	const view = surfaceOver(window === 'a' ? a : b, seed.tui ?? '');
	await view.surface.attach(view.host);
	await settle(12);
	return { rig, a, b, seed, ...view };
}

describe('a managed Codex pane’s session bar', () => {
	it('shows what the thread runs with and the newest call’s context, as Codex says them', async () => {
		const { seed, model, surface, el } = await attached();
		expect(model.format?.name).toBe('Codex');
		// From the resume answer, the model under model/list's name.
		expect(shown(el, 'model')).toBe('GPT-6.2-Sol');
		expect(shown(el, 'effort')).toBe('○ low');
		expect(shown(el, 'mode')).toBe('Ask for approval');
		// No call yet on this link: no readout.
		expect(el.find('herdr-native-session-context').hasClass('herdr-is-hidden')).toBe(true);

		seed.app.usage(seed.threadId, { input: 18448, cached: 4000, output: 12 });
		await settle(6);
		expect(el.find('herdr-native-session-tokens').textContent).toBe('18k / 258k');
		expect(el.find('herdr-native-session-percent').textContent).toBe('7%');
		// A click shows the breakdown of that call.
		el.find('herdr-native-session-context').dispatch('click', {});
		await settle(6);
		expect(el.find('herdr-native-context-title').textContent).toBe('GPT-6.2-Sol · 18.5k / 258.4k tokens (7%)');
		const rows = el.find('herdr-native-context-table').findAll('herdr-native-context-number').map((cell) => cell.textContent);
		expect(rows).toEqual(['14.4k', '5.6%', '4k', '1.5%', '12', '0.0%']);
		await surface.detach();
		model.dispose();
	});

	it('offers model/list’s models, the model’s own efforts and Codex’s presets, and a pick changes the thread once Codex says so', async () => {
		const { seed, model, surface, el } = await attached();
		const models = open(el, 'model');
		// Hidden models are not offered, as Codex's own picker hides them.
		expect(models.map((item) => item.title)).toEqual(['GPT-6.2-Sol', 'GPT-6.1 Terra', 'GPT-5.5']);
		expect(models.map((item) => item.checked)).toEqual([true, false, false]);
		models[2]?.click?.();
		await settle(12);
		const update = seed.app.requests.filter((request) => request.method === 'thread/settings/update');
		expect(update.map((request) => request.params)).toEqual([{ threadId: seed.threadId, model: 'gpt-5.5' }]);
		expect(shown(el, 'model')).toBe('GPT-5.5');

		// GPT-5.5's efforts, not GPT-6.2-Sol's.
		const efforts = open(el, 'effort');
		expect(efforts.map((item) => item.title)).toEqual(['○ low', '◐ medium', '● high', 'xhigh']);
		expect(efforts.find((item) => item.checked)?.title).toBe('○ low');
		efforts[3]?.click?.();
		await settle(12);
		expect(shown(el, 'effort')).toBe('xhigh');

		const modes = open(el, 'mode');
		expect(modes.map((item) => item.title)).toEqual(['Ask for approval', 'Approve for me', 'Full access', 'Read only']);
		expect(modes.find((item) => item.checked)?.title).toBe('Ask for approval');
		modes[3]?.click?.();
		await settle(12);
		expect(shown(el, 'mode')).toBe('Read only');
		expect(seed.app.requests.filter((request) => request.method === 'thread/settings/update').map((request) => request.params)).toEqual([
			{ threadId: seed.threadId, model: 'gpt-5.5' },
			{ threadId: seed.threadId, effort: 'xhigh' },
			// As Codex's own /permissions sets Read Only (parity recordings).
			{ threadId: seed.threadId, approvalPolicy: 'on-request', approvalsReviewer: 'user', permissions: ':read-only' },
		]);
		await surface.detach();
		model.dispose();
	});

	it('shows nothing as changed until Codex says it is', async () => {
		const { seed, model, surface, el } = await attached();
		seed.app.mute = true;
		open(el, 'model')[1]?.click?.();
		await settle(12);
		expect(seed.app.requests.at(-1)?.method).toBe('thread/settings/update');
		expect(shown(el, 'model')).toBe('GPT-6.2-Sol');
		await surface.detach();
		model.dispose();
	});

	it('follows a change made in the TUI', async () => {
		const { seed, model, surface, el } = await attached();
		seed.app.changeSettings(seed.threadId, { approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' }, model: 'gpt-6.1-terra', effort: 'ultra' });
		await settle(6);
		expect(shown(el, 'mode')).toBe('Full access');
		expect(shown(el, 'model')).toBe('GPT-6.1 Terra');
		expect(shown(el, 'effort')).toBe('ultra');
		// Settings no preset makes show in words, and nothing is checked.
		seed.app.changeSettings(seed.threadId, { approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly' } });
		await settle(6);
		expect(shown(el, 'mode')).toBe('Never ask, read only');
		expect(open(el, 'mode').some((item) => item.checked)).toBe(false);
		await surface.detach();
		model.dispose();
	});

	it('asks before full access, in Codex’s words, and a no sends nothing', async () => {
		const asked: SettingQuestion[] = [];
		let answer = false;
		const rig = new ManagedRig();
		const a = rig.client('a');
		const seed = rig.seedBinding();
		await settle();
		const { model, surface, el, host } = surfaceOver(a, seed.tui ?? '', (question) => {
			asked.push(question);
			return Promise.resolve(answer);
		});
		await surface.attach(host);
		await settle(12);
		open(el, 'mode')[2]?.click?.();
		await settle(12);
		expect(asked.map((question) => question.confirm)).toEqual(['Yes, continue anyway']);
		expect(seed.app.requests.some((request) => request.method === 'thread/settings/update')).toBe(false);
		answer = true;
		open(el, 'mode')[2]?.click?.();
		await settle(12);
		expect(seed.app.requests.filter((request) => request.method === 'thread/settings/update').map((request) => request.params)).toEqual([
			{ threadId: seed.threadId, approvalPolicy: 'never', approvalsReviewer: 'user', permissions: ':danger-full-access' },
		]);
		expect(shown(el, 'mode')).toBe('Full access');
		await surface.detach();
		model.dispose();
	});

	it('changes the thread from any window: nobody owns the input', async () => {
		const { seed, model, surface, el } = await attached('b');
		expect(picker(el, 'model').disabled).toBe(false);
		open(el, 'model')[1]?.click?.();
		await settle(12);
		expect(seed.app.requests.filter((request) => request.method === 'thread/settings/update').map((request) => request.params)).toEqual([
			{ threadId: seed.threadId, model: 'gpt-6.1-terra' },
		]);
		await surface.detach();
		model.dispose();
	});

	it('waits while a turn runs, and is back once it ends', async () => {
		const { a, seed, model, surface, el } = await attached();
		seed.app.autoComplete = false;
		await a.prompt.send(seed.tui ?? '', 'go on');
		seed.app.announce(seed.threadId, 'thread/status/changed', { threadId: seed.threadId, status: { type: 'active', activeFlags: [] } });
		await settle(12);
		expect(model.agentStatus).toBe('working');
		expect(picker(el, 'model').disabled).toBe(true);
		seed.app.finish(seed.threadId);
		seed.app.announce(seed.threadId, 'thread/status/changed', { threadId: seed.threadId, status: { type: 'idle' } });
		await settle(12);
		expect(picker(el, 'model').disabled).toBe(false);
		await surface.detach();
		model.dispose();
	});
});
