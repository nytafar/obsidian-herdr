/**
 * Managed Codex's `/` list, as Obsidian draws it: the real session model
 * following the binding's thread, the real native surface and prompt box,
 * the `/` popover built from the pane context's prompt source with the
 * catalog `herdrCoreKind` gives a Codex pane (`managedCommandCatalog`), the
 * managed sender under the box, and the fake App Server behind all of it,
 * answering as the slash recordings (`fixtures/codex-app-server/slash-*`)
 * measured Codex to.
 *
 * - `/` lists the thread's enabled skills from `skills/list` for the pane's
 *   folder, on the agent's own App Server, and `compact` and `review`;
 * - a skill picked and sent is `$name` with the skill as an input item;
 * - `/compact` and `/review` run their calls, send no text, and the
 *   timeline shows what Codex emits for them; a review's inner turn leaves
 *   no turn running;
 * - a Codex pane that is not managed gets nothing.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import type { App } from 'obsidian';
import { hostEl, type FakeElement } from './fixtures/dom';
import { MarkdownRenderer, Menu } from './fixtures/obsidian';
import { ManagedRig, settle, VAULT, type RigClient } from './fixtures/managedRig';
import { NativePaneSurface } from '../src/native/surface';
import { SessionModel, type SessionModels } from '../src/native/sessionModel';
import { PromptSuggest, type PromptSuggestion } from '../src/native/promptSuggest';
import { PaneContext, type PaneContextHost } from '../src/views/paneContext';
import { managedCommandCatalog } from '../src/hc/managedSenders';
import { DEFAULT_SETTINGS, type HerdrSettings } from '../src/settings';

beforeEach(() => {
	MarkdownRenderer.reset();
	Menu.shown = [];
});

const NOTES = `${VAULT}/notes`;

/** `skills/list`'s skills as the slash recordings have them: a repo skill, a user skill, a disabled one, a bundled one. */
const SKILLS = [
	{ name: 'rig-skill', description: 'Answers with the rig marker when asked to.', shortDescription: null, path: `${NOTES}/.agents/skills/rig-skill/SKILL.md`, scope: 'repo', enabled: true, pluginId: null },
	{ name: 'rig-user-skill', description: 'A user skill in CODEX_HOME.', shortDescription: null, path: '/home/user/.codex/skills/rig-user-skill/SKILL.md', scope: 'user', enabled: true, pluginId: null },
	{ name: 'off-skill', description: 'Turned off.', shortDescription: null, path: '/home/user/.codex/skills/off-skill/SKILL.md', scope: 'user', enabled: false, pluginId: null },
	{
		name: 'imagegen',
		description: 'Generate or edit raster images when the task benefits from AI-created bitmap visuals.',
		shortDescription: null,
		path: '/home/user/.codex/skills/.system/imagegen/SKILL.md',
		scope: 'system',
		enabled: true,
		pluginId: null,
		interface: { displayName: 'Image Gen', shortDescription: 'Generate or edit images for websites, games, and more' },
	},
];

/** The tab's pane context, over the rig client's watcher and the catalog the herdr-core kind gives a Codex pane. */
function contextOver(client: RigClient, paneId: string, settings: HerdrSettings): PaneContext {
	const host = {
		endpoints: {
			endpoint: () => null,
			kindOf: () => null,
			watcher: () => client.watcher,
			controls: () => null,
			// As `herdrCoreKind.native.commandCatalog` answers for the agent `codex`.
			commandCatalog: (_endpointId: string, agent: string) => (agent === 'codex' ? managedCommandCatalog(() => client.agents) : null),
		},
		screenAnswerers: {},
		models: {},
		queues: {},
		settings: () => settings,
		saveSettings: () => undefined,
		vaultPath: () => VAULT,
		notify: () => undefined,
	} as unknown as PaneContextHost;
	return new PaneContext(host, () => ({ paneId, endpointId: 'local' }));
}

function surfaceOver(client: RigClient, address: string) {
	const model = new SessionModel({ endpointId: 'local', paneId: address, watcher: () => client.watcher, source: () => null, threads: () => client.agents });
	model.start();
	const models: SessionModels = { acquire: () => ({ model, release: () => {} }) };
	const { el, host } = hostEl();
	const vault = { getConfig: () => true, on: (_: string, callback: unknown) => callback, offref: () => {}, getFiles: () => [] };
	const app = { workspace: { openLinkText: () => {} }, vault } as unknown as App;
	const settings: HerdrSettings = structuredClone(DEFAULT_SETTINGS);
	const context = contextOver(client, address, settings);
	const notices: string[] = [];
	const suggests: PromptSuggest[] = [];
	const surface = new NativePaneSurface({
		app,
		identity: { paneId: address, mode: 'control', endpointId: 'local' },
		onStatus: () => {},
		models,
		sender: client.prompt,
		keySender: { sendKeys: async () => {} },
		responder: client.responder,
		sessionSettings: () => client.settings.sessionSettings(null, address),
		contextUsage: () => client.settings.contextUsage(address),
		notify: (message) => notices.push(message),
		openInTerminal: () => {},
		autoTrustFolders: () => false,
		presentation: () => 'highlight',
		vaultPath: () => VAULT,
		// As the terminal view attaches the popover (`attachPromptSuggest`), keeping the suggest to drive it.
		onPromptInput: (inputEl) => {
			const suggest = new PromptSuggest(inputEl, { app, ...context.promptSource() });
			suggest.prefetch();
			suggests.push(suggest);
			return { close: () => suggest.close(), isShowing: () => suggest.isShowing() };
		},
	});
	return { model, surface, el, host, notices, settings, suggests };
}

async function attached() {
	const rig = new ManagedRig();
	const a = rig.client('a');
	const seed = rig.seedBinding();
	seed.app.skills.set(NOTES, SKILLS);
	await settle();
	const view = surfaceOver(a, seed.tui ?? '');
	await view.surface.attach(view.host);
	await settle(12);
	return { rig, a, seed, ...view };
}

type Input = FakeElement & { value: string; setSelectionRange?: (start: number, end: number) => void };

const inputOf = (el: FakeElement): Input => {
	const input = el.find('herdr-native-prompt-input') as Input;
	input.setSelectionRange = () => {};
	return input;
};

/** What the popover offers for the box's text, as Obsidian asks it. */
async function offered(suggest: PromptSuggest, input: Input, text: string): Promise<PromptSuggestion[]> {
	input.value = text;
	return await (suggest as unknown as { getSuggestions(): PromptSuggestion[] | Promise<PromptSuggestion[]> }).getSuggestions();
}

const names = (suggestions: PromptSuggestion[]): string[] => suggestions.map((s) => (s.kind === 'command' ? s.entry.name : s.file.path));

async function send(el: FakeElement, text: string): Promise<void> {
	inputOf(el).value = text;
	el.find('herdr-native-prompt-send').dispatch('click');
	await settle(12);
}

describe('the `/` list of a managed Codex pane', () => {
	it('lists the thread’s enabled skills from its own App Server, and compact, rename and review', async () => {
		const { seed, model, surface, el, suggests } = await attached();
		const suggest = suggests.at(-1);
		if (!suggest) throw new Error('no popover attached');
		const listed = await offered(suggest, inputOf(el), '/');
		// Grouped by scope as Claude's are: the repo's, the user's, then Codex's own.
		expect(names(listed)).toEqual(['rig-skill', 'rig-user-skill', 'compact', 'imagegen', 'rename', 'review']);
		const rows = listed.flatMap((s) => (s.kind === 'command' ? [[s.entry.kind, s.entry.scope, s.entry.description]] : []));
		expect(rows).toContainEqual(['skill', 'project', 'Answers with the rig marker when asked to.']);
		// The skill's interface line, as Codex's own picker shows it.
		expect(rows).toContainEqual(['skill', 'builtin', 'Generate or edit images for websites, games, and more']);
		expect(rows).toContainEqual(['builtin', 'builtin', 'Summarize the conversation to free up context']);
		// For the pane's folder, over the agent's own connection; read once, and kept.
		const lists = () => seed.app.requests.filter((request) => request.method === 'skills/list');
		expect(lists().map((request) => request.params)).toEqual([{ cwds: [NOTES] }]);
		expect(names(await offered(suggest, inputOf(el), '/rig'))).toEqual(['rig-skill', 'rig-user-skill']);
		expect(lists()).toHaveLength(1);
		await surface.detach();
		model.dispose();
	});

	it('sends a picked skill as Codex does: `$name` in the text and the skill beside it, and counts the pick', async () => {
		const { seed, model, surface, el, suggests, settings } = await attached();
		const suggest = suggests.at(-1);
		if (!suggest) throw new Error('no popover attached');
		const input = inputOf(el);
		const pick = (await offered(suggest, input, '/rig-s')).find((s) => s.kind === 'command' && s.entry.name === 'rig-skill');
		if (!pick) throw new Error('rig-skill not offered');
		suggest.selectSuggestion(pick);
		expect(input.value).toBe('/rig-skill ');
		expect(settings.commandUsage).toEqual({ 'rig-skill': 1 });
		await send(el, `${input.value}hello`);
		const starts = seed.app.requests.filter((request) => request.method === 'turn/start');
		expect(starts.map((request) => request.params.input)).toEqual([
			[
				{ type: 'text', text: '$rig-skill hello', text_elements: [] },
				{ type: 'skill', name: 'rig-skill', path: `${NOTES}/.agents/skills/rig-skill/SKILL.md` },
			],
		]);
		expect(input.value).toBe('');
		expect(el.findAll('herdr-native-prompt').map((prompt) => prompt.textContent)).toContain('$rig-skill hello');
		await surface.detach();
		model.dispose();
	});

	it('runs /compact as Codex’s call, sends no text, and the timeline shows the compaction', async () => {
		const { seed, model, surface, el } = await attached();
		await send(el, '/compact');
		const methods = seed.app.requests.map((request) => request.method);
		expect(methods).toContain('thread/compact/start');
		expect(methods).not.toContain('turn/start');
		expect(seed.app.requests.find((request) => request.method === 'thread/compact/start')?.params).toEqual({ threadId: seed.threadId });
		expect(inputOf(el).value).toBe('');
		expect(el.find('herdr-native-compaction-summary').textContent).toBe('Context compacted');
		await surface.detach();
		model.dispose();
	});

	it('runs /rename as Codex’s call, sends no text, keeps the name on the server, and asks for a name when none came', async () => {
		const { seed, a, model, surface, el } = await attached();
		await send(el, '/rename Parser work');
		const methods = seed.app.requests.map((request) => request.method);
		expect(methods).not.toContain('turn/start');
		expect(seed.app.requests.find((request) => request.method === 'thread/name/set')?.params).toEqual({ threadId: seed.threadId, name: 'Parser work' });
		expect(inputOf(el).value).toBe('');
		await settle(6);
		const row = a.agents.rows().find((candidate) => candidate.address === seed.tui);
		expect(row?.sessionName).toBe('Parser work');

		await send(el, '/rename');
		expect(seed.app.requests.filter((request) => request.method === 'thread/name/set')).toHaveLength(1);
		expect(inputOf(el).value).toBe('/rename');
		await surface.detach();
		model.dispose();
	});

	it('names the thread from the row menu as /rename does, and no pane that is not managed', async () => {
		const { seed, a, model, surface } = await attached();
		expect(await a.agents.renameAgent(seed.tui ?? '', 'From the menu')).toBeNull();
		expect(seed.app.requests.find((request) => request.method === 'thread/name/set')?.params).toEqual({ threadId: seed.threadId, name: 'From the menu' });
		expect(seed.app.requests.some((request) => request.method === 'turn/start')).toBe(false);
		await settle(6);
		expect(a.agents.rows().find((row) => row.address === seed.tui)?.sessionName).toBe('From the menu');
		expect(a.agents.renameAgent('t404', 'x')).toBeNull();
		await surface.detach();
		model.dispose();
	});

	it('runs /review on the uncommitted changes, or on the words after it, and the review’s turn ends', async () => {
		const { seed, a, model, surface, el } = await attached();
		await send(el, '/review');
		await send(el, '/review look at the parser');
		const reviews = seed.app.requests.filter((request) => request.method === 'review/start').map((request) => request.params);
		expect(reviews).toEqual([
			{ threadId: seed.threadId, target: { type: 'uncommittedChanges' } },
			{ threadId: seed.threadId, target: { type: 'custom', instructions: 'look at the parser' } },
		]);
		expect(seed.app.requests.some((request) => request.method === 'turn/start')).toBe(false);
		const notices = el.findAll('herdr-native-notice').map((notice) => notice.textContent);
		expect(notices).toEqual(['Code review started: current changes', 'Code review finished', 'Code review started: look at the parser', 'Code review finished']);
		// The review once per review: the review model's own draft gives way to it.
		expect(model.state.turns.flatMap((turn) => turn.entries).filter((entry) => entry.kind === 'text' && entry.text === 'No problems found.')).toHaveLength(2);
		// The review's inner turn is no turn of its own: nothing runs once the review completed.
		expect(a.agents.pane(seed.tui ?? '')?.agent.runningTurnId()).toBeNull();
		expect(model.state.turns.filter((turn) => !turn.outcome)).toEqual([]);
		// So a prompt after it is a turn of its own, not a steer of a review that ended.
		await send(el, 'thanks');
		expect(seed.app.requests.filter((request) => request.method === 'turn/start')).toHaveLength(1);
		expect(el.findAll('herdr-native-prompt').map((prompt) => prompt.textContent)).toContain('thanks');
		await surface.detach();
		model.dispose();

		// A tab opened on the thread later reads the same: the inner turns fold into their reviews.
		const later = surfaceOver(a, seed.tui ?? '');
		await later.surface.attach(later.host);
		await settle(12);
		expect(later.model.state.turns.filter((turn) => !turn.outcome)).toEqual([]);
		expect(later.el.findAll('herdr-native-notice').map((notice) => notice.textContent)).toEqual(notices);
		await later.surface.detach();
		later.model.dispose();
	});

	it('says why /compact waits while a turn runs, and keeps the text', async () => {
		const { seed, model, surface, el } = await attached();
		seed.app.autoComplete = false;
		await send(el, 'work on it');
		await send(el, '/compact');
		expect(seed.app.requests.some((request) => request.method === 'thread/compact/start')).toBe(false);
		expect(inputOf(el).value).toBe('/compact');
		await surface.detach();
		model.dispose();
	});

	it('sends a `/word` that names nothing listed as the text it is', async () => {
		const { seed, model, surface, el } = await attached();
		await send(el, '/tmp/out.log is empty');
		const starts = seed.app.requests.filter((request) => request.method === 'turn/start');
		expect(starts.map((request) => request.params.input)).toEqual([[{ type: 'text', text: '/tmp/out.log is empty', text_elements: [] }]]);
		await surface.detach();
		model.dispose();
	});

	it('gives a Codex pane that is not managed nothing', async () => {
		const { a, model, surface } = await attached();
		const catalog = managedCommandCatalog(() => a.agents);
		expect(catalog.catalog(NOTES, 'plain-codex-pane')).toEqual([]);
		// Its format is none, so the popover asks no catalog at all.
		const context = contextOver(a, 'plain-codex-pane', structuredClone(DEFAULT_SETTINGS));
		expect(context.promptSource().format()).toBeUndefined();
		await surface.detach();
		model.dispose();
	});
});
