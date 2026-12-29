/**
 * The native surface's rendering (issues #93 and #94, ADR-0002, ADR-0003).
 *
 * A fake session model in place of a transcript, the DOM harness in place of a
 * document (`tests/fixtures/dom.ts`) and the recording `MarkdownRenderer` from
 * `tests/fixtures/obsidian.ts`: what is asserted is what the surface draws per
 * turn, which is the one thing about the native view that no other test covers.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hostEl, type FakeElement } from './fixtures/dom';
import { MarkdownRenderer } from './fixtures/obsidian';
import { READ_FAILURE_LINE } from '../src/native/sessionLines';
import { NativePaneSurface } from '../src/native/surface';
import type { FoldMemory } from '../src/native/foldMemory';
import { emptyTranscript, type TranscriptState } from '../src/agents/claude/transcript';
import type { ToolEntry, Turn } from '../src/native/conversation';
import type { ToolGroupPresentation } from '../src/native/toolCalls';
import type {
	BlockKind,
	SessionChange,
	SessionHandleOf,
	SessionModels,
	SessionModelView,
} from '../src/native/sessionModel';
import type { AgentStatus } from '../src/herdr/types.gen';
import type { SubagentTranscript } from '../src/native/subagents';
import type { App } from 'obsidian';
import type { StatusLine } from '../src/views/paneTerminal';

/** A session model a test drives by hand. */
class FakeModel implements SessionModelView {
	state: TranscriptState = emptyTranscript();
	path: string | null = null;
	/** The tail has delivered the file's lines, as a read transcript has (#99). */
	loaded = false;
	agentSession = '';
	agentStatus: AgentStatus = 'idle';
	blockKind: BlockKind | null = null;
	connected = true;
	readProblem: string | null = null;
	/** Views that say they show the session's subagents now (#147). */
	shown = 0;
	/** What `subagentTranscript` hands out, by call (#147). */
	transcripts = new Map<string, SubagentTranscript>();
	private readonly listeners = new Set<(change: SessionChange) => void>();

	showSubagents(): () => void {
		this.shown++;
		let live = true;
		return () => {
			if (live) this.shown--;
			live = false;
		};
	}

	subagentTranscript(callId: string): SubagentTranscript | null {
		return this.transcripts.get(callId) ?? null;
	}

	on(listener: (change: SessionChange) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/** Nothing here is blocked, so the claim is always free (#99). */
	claimBlock(): boolean {
		return true;
	}

	/** What the model does when the reducer moved: new state, then the change. */
	push(turns: Turn[], change: SessionChange): void {
		this.state = { ...this.state, turns };
		this.path = this.path ?? '/transcript.jsonl';
		for (const listener of [...this.listeners]) listener(change);
	}
}

class FakeModels implements SessionModels {
	readonly acquired: string[] = [];
	/** The runtime each acquire named, in the same order as {@link acquired}. */
	readonly endpoints: string[] = [];
	released = 0;
	constructor(readonly model: FakeModel) {}
	acquire(endpointId: string, paneId: string): SessionHandleOf<SessionModelView> {
		this.endpoints.push(endpointId);
		this.acquired.push(paneId);
		return {
			model: this.model,
			release: () => {
				this.released++;
			},
		};
	}
}

function turn(id: string, prompt: string, entries: Turn['entries'] = []): Turn {
	return { id, prompt, entries, headings: [] };
}

/** The vault the surface strips paths against, unless a case says otherwise. */
const VAULT = '/home/lasse/hvelv';

/**
 * The vault's configuration, as far as the surface reads it (#117): the
 * `readableLineLength` setting and the `config-changed` event Obsidian fires
 * when any setting moves. Neither is in `obsidian.d.ts`, which is exactly why
 * the surface reaches for them through one guarded helper.
 */
class FakeVault {
	readableLineLength = true;
	private readonly listeners = new Set<(key: string) => void>();

	getConfig(key: string): unknown {
		return key === 'readableLineLength' ? this.readableLineLength : undefined;
	}

	on(name: string, callback: (key: string) => void): (key: string) => void {
		if (name === 'config-changed') this.listeners.add(callback);
		return callback;
	}

	offref(ref: unknown): void {
		this.listeners.delete(ref as (key: string) => void);
	}

	/** The user moving the setting: the new value, then the event. */
	set(value: boolean): void {
		this.readableLineLength = value;
		for (const listener of [...this.listeners]) listener('readableLineLength');
	}

	/** How many listeners are still registered, for the teardown case. */
	get watchers(): number {
		return this.listeners.size;
	}
}

function surfaceOn(
	model: FakeModel,
	options: {
		presentation?: ToolGroupPresentation;
		vaultPath?: string;
		onStatus?: (line: StatusLine) => void;
		openSubagent?: (title: string, transcript: SubagentTranscript) => void;
		notify?: (message: string) => void;
	} = {},
): {
	surface: NativePaneSurface;
	models: FakeModels;
	el: FakeElement;
	host: HTMLElement;
	openLinkText: ReturnType<typeof vi.fn>;
	vault: FakeVault;
} {
	const { el, host } = hostEl();
	const models = new FakeModels(model);
	const openLinkText = vi.fn();
	const vault = new FakeVault();
	const app = { workspace: { openLinkText }, vault } as unknown as App;
	const surface = new NativePaneSurface({
		app,
		identity: { paneId: 'w4:p1', mode: 'control', endpointId: 'local' },
		onStatus: options.onStatus ?? (() => {}),
		models,
		// What a send does is `tests/promptBox.test.ts`; nothing here sends.
		sender: { send: async () => {} },
		// The waiting card is `tests/nativeWaiting.test.ts`; nothing here presses it.
		keySender: { sendKeys: async () => {} },
		openInTerminal: () => {},
		autoTrustFolders: () => false,
		// Both read fresh on every draw: the setting can change under an open
		// view, and the vault is the app's, never a path this file invents.
		presentation: () => options.presentation ?? 'highlight',
		vaultPath: () => options.vaultPath ?? VAULT,
		...(options.openSubagent ? { openSubagent: options.openSubagent } : {}),
		...(options.notify ? { notify: options.notify } : {}),
	});
	return { surface, models, el, host, openLinkText, vault };
}

/**
 * A tool call as the reducer hands it over: pending until a result answers it,
 * done once one has, which is what the reducer writes (#91). A case that wants
 * another status says so.
 */
function tool(
	id: string,
	name: string,
	input: Record<string, unknown> = {},
	result: string | null = null,
): ToolEntry {
	return {
		kind: 'tool',
		id,
		name,
		input,
		result,
		status: result === null ? 'pending' : 'done',
		notification: null,
		report: null,
	};
}

beforeEach(() => {
	MarkdownRenderer.reset();
});

describe('NativePaneSurface: no session yet', () => {
	it('says so, and shows no turns', async () => {
		const model = new FakeModel();
		const { surface, el, host, models } = surfaceOn(model);

		await surface.attach(host);

		expect(models.acquired).toEqual(['w4:p1']);
		expect(el.find('herdr-native-empty').textContent).toBe('No session yet.');
		expect(el.findAll('herdr-native-turn')).toEqual([]);
	});
});

/**
 * The classes the root carries, which is what decides whether the theme's own
 * rules reach the rendered Markdown (#108), and the wrapper inside the scroll
 * container, which is what makes the readable line width apply (#117).
 */
describe('NativePaneSurface: reading-view classes', () => {
	it('gives the root the pair Obsidian\u2019s own reading view uses', async () => {
		const model = new FakeModel();
		const { surface, el, host } = surfaceOn(model);

		await surface.attach(host);

		expect([...el.find('herdr-native-view').classList]).toEqual([
			'herdr-native-view',
			'markdown-preview-view',
			'markdown-rendered',
			'is-readable-line-width',
		]);
	});

	it('wraps the turns in the sizer the reading view builds, and draws into it', async () => {
		const model = new FakeModel();
		const { surface, el, host } = surfaceOn(model);
		await surface.attach(host);

		model.push([turn('u1', 'One')], { changedTurnIds: ['u1'], reset: false });

		// `previewEl.createDiv("markdown-preview-sizer markdown-preview-section")`
		// in Obsidian 1.10's own bundle: the scroll container stays the full
		// width of the tab, the wrapper inside it is what the width applies to.
		const sizer = el.find('herdr-native-turns').children[0];
		expect([...(sizer?.classList ?? [])]).toEqual([
			'herdr-native-sizer',
			'markdown-preview-sizer',
			'markdown-preview-section',
		]);
		expect(sizer?.findAll('herdr-native-turn')).toHaveLength(1);
	});

	it('constrains the prompt box, the waiting card and the lines around them', async () => {
		const model = new FakeModel();
		const { surface, el, host } = surfaceOn(model);
		await surface.attach(host);
		model.agentStatus = 'blocked';

		model.push([], { changedTurnIds: [], reset: false });

		// Everything the reader sees under the prose sits at the prose's width,
		// so nothing runs the width of the tab beneath a centred transcript.
		for (const cls of [
			'herdr-native-empty',
			'herdr-native-prompt-box',
			'herdr-native-waiting',
		]) {
			expect(el.find(cls).hasClass('herdr-native-sizer')).toBe(true);
		}
	});
});

/**
 * The readable line length setting (#117). `is-readable-line-width` on the
 * element that carries `markdown-preview-view` is what Obsidian's own views
 * toggle, and `.markdown-preview-view.is-readable-line-width .markdown-preview-sizer`
 * in `app.css` is the rule it turns on.
 */
describe('NativePaneSurface: readable line width', () => {
	it('leaves the class off when the vault has the setting off', async () => {
		const model = new FakeModel();
		const { surface, el, host, vault } = surfaceOn(model);
		vault.readableLineLength = false;

		await surface.attach(host);

		expect(el.find('herdr-native-view').hasClass('is-readable-line-width')).toBe(false);
	});

	it('follows the setting under an open view, without a redraw', async () => {
		const model = new FakeModel();
		const { surface, el, host, vault } = surfaceOn(model);
		await surface.attach(host);
		model.push([turn('u1', 'One')], { changedTurnIds: ['u1'], reset: false });
		const turnEl = el.find('herdr-native-turn');

		vault.set(false);
		expect(el.find('herdr-native-view').hasClass('is-readable-line-width')).toBe(false);
		vault.set(true);

		expect(el.find('herdr-native-view').hasClass('is-readable-line-width')).toBe(true);
		// Nothing was drawn again for it: the turn element is the same one.
		expect(el.find('herdr-native-turn')).toBe(turnEl);
	});

	it('stops watching the setting when the surface detaches', async () => {
		const model = new FakeModel();
		const { surface, host, vault } = surfaceOn(model);
		await surface.attach(host);
		expect(vault.watchers).toBe(1);

		await surface.detach();

		expect(vault.watchers).toBe(0);
	});
});

describe('NativePaneSurface: a turn', () => {
	it('renders the human prompt as plain text and the assistant prose as Markdown', async () => {
		const model = new FakeModel();
		const { surface, el, host } = surfaceOn(model);
		await surface.attach(host);

		model.push(
			[
				turn('u1', 'Summarise the design', [
					{ kind: 'text', messageId: 'm1', text: 'It settles **two** seams.' },
				]),
			],
			{ changedTurnIds: ['u1'], reset: false },
		);

		const turns = el.findAll('herdr-native-turn');
		expect(turns).toHaveLength(1);
		expect(turns[0]?.find('herdr-native-prompt').textContent).toBe('Summarise the design');
		// The prose goes through Obsidian's own renderer, so wikilinks, callouts
		// and embeds are the app's business and not this file's.
		expect(MarkdownRenderer.calls.map((call) => call.markdown)).toEqual([
			'It settles **two** seams.',
		]);
		expect(turns[0]?.find('herdr-native-block').textContent).toBe('It settles **two** seams.');
		expect(el.findAll('herdr-native-empty')).toEqual([]);
	});

	it('linkifies a wikilink in the prompt and opens it when it is clicked', async () => {
		const model = new FakeModel();
		const { surface, el, host, openLinkText } = surfaceOn(model);
		await surface.attach(host);

		model.push([turn('u1', 'Read [[native-view-design|the design]] first')], {
			changedTurnIds: ['u1'],
			reset: false,
		});

		const prompt = el.find('herdr-native-prompt');
		const link = prompt.find('internal-link');
		expect(link.tag).toBe('a');
		expect(link.textContent).toBe('the design');
		expect(link.attrs['data-href']).toBe('native-view-design');
		// The text around the link survives, whitespace and all.
		expect(prompt.textContent).toBe('Read the design first');

		// A mod-click is Obsidian's to place; where a plain click opens the note,
		// beside the view, is `tests/nativeLinks.test.ts` (#114).
		link.dispatch('click', { ctrlKey: true });

		expect(openLinkText).toHaveBeenCalledWith('native-view-design', '', true);
	});

	it('shows a steer where it entered the turn', async () => {
		const model = new FakeModel();
		const { surface, el, host } = surfaceOn(model);
		await surface.attach(host);

		model.push(
			[turn('u1', 'Run it', [{ kind: 'steer', text: 'and check the styles' }])],
			{ changedTurnIds: ['u1'], reset: false },
		);

		expect(el.find('herdr-native-steer').textContent).toBe('and check the styles');
	});
});

/**
 * The tool group (#95). The transcript below is one turn's worth of calls in
 * the order Claude made them, and the expected summary is the one the issue
 * names — "Read 4 files, ran 2 commands" — for exactly these calls.
 */
describe('NativePaneSurface: tool groups', () => {
	/** The classes of a turn's own items, in the order they were drawn. */
	function itemClasses(turnEl: FakeElement): string[] {
		return turnEl.children.map((child) => [...child.classList][0] ?? '');
	}

	/** Four reads, two commands, one vault change and one web search. */
	function busyTurn(): Turn {
		return turn('u1', 'Work through it', [
			{ kind: 'text', messageId: 'm1', text: 'Reading first.' },
			tool('t1', 'Read', { file_path: `${VAULT}/a.md` }),
			// With their results in: an answered call is a change that landed (#91).
			tool('t2', 'Write', { file_path: `${VAULT}/notes/b.md` }, 'File created successfully.'),
			tool('t3', 'Read', { file_path: `${VAULT}/c.md` }),
			tool('t4', 'WebSearch', { query: 'herdr protocol' }),
			tool('t5', 'Bash', { command: 'npm test' }),
			tool('t6', 'Read', { file_path: `${VAULT}/d.md` }),
			tool('t7', 'Read', { file_path: `${VAULT}/e.md` }),
			tool('t8', 'Bash', { command: 'ls' }),
			{ kind: 'text', messageId: 'm2', text: 'Done.' },
		]);
	}

	it('summarises the group without the vault change and the source, and leaves those outside it in chronological order', async () => {
		const model = new FakeModel();
		const { surface, el, host } = surfaceOn(model);
		await surface.attach(host);

		model.push([busyTurn()], { changedTurnIds: ['u1'], reset: false });

		const group = el.find('herdr-native-tools');
		expect(group.find('herdr-native-tools-counts').textContent).toBe(
			'read 4 files, ran 2 commands',
		);
		expect(group.findAll('herdr-native-tool').map((row) => row.textContent)).toEqual([
			'Read a.md',
			'Read c.md',
			'Bash npm test',
			'Read d.md',
			'Read e.md',
			'Bash ls',
		]);
		// The change and the source sit between the prose blocks, where they
		// happened: the write came before the search (native-view-design.md).
		expect(itemClasses(el.find('herdr-native-turn'))).toEqual([
			'herdr-native-prompt',
			'herdr-native-block',
			'herdr-native-tools',
			'herdr-native-change',
			'herdr-native-source',
			'herdr-native-block',
			'herdr-native-reply-actions',
		]);
		expect(el.find('herdr-native-change').textContent).toBe('Updated notes/b');
		expect(el.find('herdr-native-source').textContent).toBe('Searched the web for “herdr protocol”');
	});

	it('keeps one tool group across signature-only thinking blocks, with the counts combined', async () => {
		// The shape a real transcript has between two calls (#107, measured over
		// the last 60 transcripts on this machine): a thinking block carrying only
		// a signature, which the view draws nothing for. An entry that renders
		// nothing must not end the run, or one stretch of work reads as three
		// summaries in a row.
		const model = new FakeModel();
		const { surface, el, host } = surfaceOn(model);
		await surface.attach(host);

		model.push(
			[
				turn('u1', 'Work through it', [
					tool('t1', 'Read', { file_path: `${VAULT}/a.md` }),
					{ kind: 'thinking', messageId: 'm1', text: '' },
					tool('t2', 'Bash', { command: 'npm test' }),
					tool('t3', 'Read', { file_path: `${VAULT}/b.md` }),
					{ kind: 'thinking', messageId: 'm2', text: '' },
					tool('t4', 'Bash', { command: 'ls' }),
				]),
			],
			{ changedTurnIds: ['u1'], reset: false },
		);

		expect(itemClasses(el.find('herdr-native-turn'))).toEqual([
			'herdr-native-prompt',
			'herdr-native-tools',
		]);
		expect(el.find('herdr-native-tools-counts').textContent).toBe(
			'read 2 files, ran 2 commands',
		);
	});

	it('moves the vault change and the source inside the group when the setting collapses everything', async () => {
		const model = new FakeModel();
		const { surface, el, host } = surfaceOn(model, { presentation: 'collapse' });
		await surface.attach(host);

		model.push([busyTurn()], { changedTurnIds: ['u1'], reset: false });

		const group = el.find('herdr-native-tools');
		expect(group.find('herdr-native-tools-counts').textContent).toBe(
			'read 4 files, wrote 1 file, ran 1 web search, ran 2 commands',
		);
		expect(group.findAll('herdr-native-tool')).toHaveLength(8);
		expect(el.findAll('herdr-native-change')).toEqual([]);
		expect(el.findAll('herdr-native-source')).toEqual([]);
	});

	it('links a changed note inside the vault and names a file outside it plainly', async () => {
		const model = new FakeModel();
		const { surface, el, host, openLinkText } = surfaceOn(model);
		await surface.attach(host);

		model.push(
			[
				turn('u1', 'Edit both', [
					tool(
						't1',
						'Write',
						{ file_path: `${VAULT}/repos/obsidian-herdr/CONTEXT.md` },
						'File created successfully.',
					),
					tool('t2', 'Edit', { file_path: '/etc/hosts' }, 'The file has been updated.'),
				]),
			],
			{ changedTurnIds: ['u1'], reset: false },
		);

		const [inside, outside] = el.findAll('herdr-native-change');
		expect(inside?.textContent).toBe('Updated repos/obsidian-herdr/CONTEXT');
		const link = inside?.find('internal-link');
		expect(link?.attrs['data-href']).toBe('repos/obsidian-herdr/CONTEXT');
		link?.dispatch('click', { ctrlKey: true });
		expect(openLinkText).toHaveBeenCalledWith('repos/obsidian-herdr/CONTEXT', '', true);
		// Outside the vault there is nothing to strip and nothing to link to.
		expect(outside?.textContent).toBe('Updated /etc/hosts');
		expect(outside?.findAll('internal-link')).toEqual([]);
		// Every call escaped the group, so there is no group left to draw.
		expect(el.findAll('herdr-native-tools')).toEqual([]);
	});

	it('lists the sources a web search returned, as links', async () => {
		// A search's sources are in its `tool_result`, as a `Links:` line of
		// title/url objects ahead of the prose — the shape every WebSearch result
		// on this machine has (#95, #91 story 13). The input holds only a query,
		// so a view that reads the input alone shows no source at all.
		const model = new FakeModel();
		const { surface, el, host } = surfaceOn(model);
		await surface.attach(host);
		const search = tool(
			't1',
			'WebSearch',
			{ query: 'herdr protocol' },
			[
				'Web search results for query: "herdr protocol"',
				'',
				'Links: [{"title":"Herdr documentation | herdr","url":"https://herdr.dev/docs/"},{"title":"herdr - crates.io","url":"https://crates.io/crates/herdr"}]',
				'',
				'Based on the search results, herdr is a terminal workspace manager.',
			].join('\n'),
		);

		model.push([turn('u1', 'Look it up', [search])], { changedTurnIds: ['u1'], reset: false });

		const source = el.find('herdr-native-source');
		expect(source.children[0]?.textContent).toBe('Searched the web for “herdr protocol”');
		const links = source.findAll('herdr-native-source-link');
		expect(links.map((link) => link.textContent)).toEqual([
			'Herdr documentation | herdr',
			'herdr - crates.io',
		]);
		expect(links.map((link) => link.attrs.href)).toEqual([
			'https://herdr.dev/docs/',
			'https://crates.io/crates/herdr',
		]);
		expect([...(links[0]?.classList ?? [])]).toContain('external-link');
	});

	it('shows a web search with no sources yet as the query alone', async () => {
		const model = new FakeModel();
		const { surface, el, host } = surfaceOn(model);
		await surface.attach(host);

		model.push(
			[turn('u1', 'Look it up', [tool('t1', 'WebSearch', { query: 'herdr protocol' })])],
			{ changedTurnIds: ['u1'], reset: false },
		);

		expect(el.find('herdr-native-source').textContent).toBe(
			'Searched the web for “herdr protocol”',
		);
		expect(el.find('herdr-native-source').findAll('herdr-native-source-link')).toEqual([]);
	});

	it('links only web pages, and shows any other url as text', async () => {
		// Urls come out of tool output: a `javascript:` one must never become a
		// link Obsidian would follow.
		const model = new FakeModel();
		const { surface, el, host } = surfaceOn(model);
		await surface.attach(host);
		const search = tool(
			't1',
			'WebSearch',
			{ query: 'herdr' },
			[
				'Web search results for query: "herdr"',
				'',
				'Links: [{"title":"Bad","url":"javascript:alert(1)"},{"title":"Good","url":"https://herdr.dev/"}]',
			].join('\n'),
		);
		const fetch = tool('t2', 'WebFetch', { url: 'javascript:alert(1)' }, 'ok');

		model.push([turn('u1', 'Look it up', [search, fetch])], {
			changedTurnIds: ['u1'],
			reset: false,
		});

		const [searched, fetched] = el.findAll('herdr-native-source');
		expect(searched?.findAll('herdr-native-source-link').map((link) => link.attrs.href)).toEqual([
			'https://herdr.dev/',
		]);
		expect(fetched?.findAll('external-link')).toEqual([]);
		expect(fetched?.textContent).toBe('javascript:alert(1)');
	});

	it('says what became of a change: updated, updating or refused', async () => {
		// A vault change line reports the call's status (#91, #95): an edit that
		// failed or has not answered yet must not read as one that landed.
		const model = new FakeModel();
		const { surface, el, host } = surfaceOn(model);
		await surface.attach(host);
		const done = tool('t1', 'Write', { file_path: `${VAULT}/a.md` }, 'ok');
		const pending = tool('t2', 'Edit', { file_path: `${VAULT}/b.md` });
		const failed = tool('t3', 'Edit', { file_path: `${VAULT}/c.md` }, 'rejected');
		failed.status = 'error';

		model.push([turn('u1', 'Change three notes', [done, pending, failed])], {
			changedTurnIds: ['u1'],
			reset: false,
		});

		const changes = el.findAll('herdr-native-change');
		expect(changes.map((line) => line.textContent)).toEqual([
			'Updated a',
			'Updating b…',
			'Could not update c',
		]);
		// The state is in the class too, so `styles.css` can say it quietly.
		expect([...(changes[1]?.classList ?? [])]).toEqual([
			'herdr-native-change',
			'is-pending',
		]);
		expect([...(changes[2]?.classList ?? [])]).toEqual(['herdr-native-change', 'is-error']);
		// A note is still a link whatever became of the change.
		expect(changes[2]?.find('internal-link').attrs['data-href']).toBe('c');
	});

	it('shows a thought collapsed, and shows nothing for a thought that is only a signature', async () => {
		const model = new FakeModel();
		const { surface, el, host } = surfaceOn(model);
		await surface.attach(host);

		model.push(
			[
				turn('u1', 'Think it over', [
					{ kind: 'thinking', messageId: 'm1', text: 'Weighing the rule.' },
					{ kind: 'thinking', messageId: 'm2', text: '' },
				]),
			],
			{ changedTurnIds: ['u1'], reset: false },
		);

		const thought = el.find('herdr-native-thinking');
		expect(thought.tag).toBe('details');
		// Collapsed by default: a disclosure is open only with the attribute.
		expect(thought.attrs.open).toBeUndefined();
		expect(thought.find('herdr-native-thinking-summary').textContent).toBe('Thought');
		expect(MarkdownRenderer.calls.map((call) => call.markdown)).toEqual(['Weighing the rule.']);
	});
});

/**
 * Steers and subagent results (#96). A steer is a prompt taken while the agent
 * was working; a subagent's report is prose the transcript keeps somewhere else.
 */
describe('NativePaneSurface: steers and subagent reports', () => {
	/** The classes of a turn's own items, in the order they were drawn. */
	function itemClasses(turnEl: FakeElement): string[] {
		return turnEl.children.map((child) => [...child.classList][0] ?? '');
	}

	it('keeps a steer out of the tool group, at the point it entered the turn', async () => {
		const model = new FakeModel();
		const { surface, el, host } = surfaceOn(model);
		await surface.attach(host);

		model.push(
			[
				turn('u1', 'Start the long job', [
					tool('t1', 'Read', { file_path: `${VAULT}/a.md` }),
					{ kind: 'steer', text: 'also check the styles' },
					tool('t2', 'Bash', { command: 'npm test' }),
				]),
			],
			{ changedTurnIds: ['u1'], reset: false },
		);

		// Two groups, not one: the steer entered the context between the calls
		// and is never inside a group (CONTEXT.md, #96).
		expect(itemClasses(el.find('herdr-native-turn'))).toEqual([
			'herdr-native-prompt',
			'herdr-native-tools',
			'herdr-native-steer',
			'herdr-native-tools',
		]);
		expect(el.findAll('herdr-native-tools-counts').map((line) => line.textContent)).toEqual([
			'read 1 file',
			'ran 1 command',
		]);
		expect(el.find('herdr-native-steer').textContent).toBe('also check the styles');
	});

	it('renders a synchronous subagent report as prose, with the call still in the group', async () => {
		const model = new FakeModel();
		const { surface, el, host } = surfaceOn(model);
		await surface.attach(host);

		model.push(
			[
				turn('u1', 'Ask the researcher', [
					tool('t1', 'Agent', { description: 'Research it' }, 'It settles **two** seams.'),
				]),
			],
			{ changedTurnIds: ['u1'], reset: false },
		);

		expect(el.find('herdr-native-tools-counts').textContent).toBe('ran 1 subagent');
		expect(MarkdownRenderer.calls.map((call) => call.markdown)).toEqual([
			'It settles **two** seams.',
		]);
		expect(el.find('herdr-native-report').textContent).toBe('It settles **two** seams.');
	});

	it('ends the tool group at a subagent report, so a later call reads after it', async () => {
		const model = new FakeModel();
		const { surface, el, host } = surfaceOn(model);
		await surface.attach(host);

		model.push(
			[
				turn('u1', 'Ask the researcher', [
					tool('t1', 'Agent', { description: 'Research it' }, 'It settles it.'),
					tool('t2', 'Read', { file_path: '/tmp/a.md' }, 'ok'),
				]),
			],
			{ changedTurnIds: ['u1'], reset: false },
		);

		expect(el.findAll('herdr-native-tools-counts').map((summary) => summary.textContent)).toEqual([
			'ran 1 subagent',
			'read 1 file',
		]);
	});

	it('shows nothing for an asynchronous subagent that is still running', async () => {
		// Between the launch and the completion notification there is no
		// notification to recognise the call by, and its `tool_result` is the
		// launch notice: internal metadata that says in so many words not to
		// quote it (docs/architecture.md, #96). The text below is a real one,
		// trimmed.
		const model = new FakeModel();
		const { surface, el, host } = surfaceOn(model);
		await surface.attach(host);
		const launched = tool(
			't1',
			'Agent',
			{ description: 'Check the styles' },
			[
				'Async agent launched successfully. (This tool result is internal metadata —',
				'never quote or paste any part of it, including the agentId below, into a',
				'user-facing reply.)',
				'agentId: a043ce14b28b68b90 (internal ID - do not mention to user.)',
				'The agent is working in the background. You will be notified automatically',
				'when it completes.',
			].join('\n'),
		);
		// What the reducer says of a call whose work went to the background.
		launched.status = 'running';

		model.push([turn('u1', 'Start the long job', [launched])], {
			changedTurnIds: ['u1'],
			reset: false,
		});

		expect(el.findAll('herdr-native-report')).toEqual([]);
		expect(MarkdownRenderer.calls).toEqual([]);
		// The call itself is still in the group, as any other call is.
		expect(el.find('herdr-native-tools-counts').textContent).toBe('ran 1 subagent');
	});

	it('renders an asynchronous subagent report once it has been read, and never the launch notice', async () => {
		const model = new FakeModel();
		const { surface, el, host } = surfaceOn(model);
		await surface.attach(host);
		const launched = tool(
			't1',
			'Agent',
			{ description: 'Check the styles' },
			'Async agent launched successfully. agentId: a1f2',
		);
		launched.notification = { taskId: 'a1f2', kind: 'agent', outputFile: '/tmp/a1f2.output' };

		model.push([turn('u1', 'Start the long job', [launched])], {
			changedTurnIds: ['u1'],
			reset: false,
		});

		// While it runs there is nothing to show: the launch result is internal
		// metadata, not the report (docs/architecture.md).
		expect(el.findAll('herdr-native-report')).toEqual([]);
		expect(MarkdownRenderer.calls).toEqual([]);

		// The session model read the report and fed it back (#96).
		model.push(
			[
				turn('u1', 'Start the long job', [
					{ ...launched, report: 'The styles are **fine**.' },
				]),
			],
			{ changedTurnIds: ['u1'], reset: false },
		);

		expect(MarkdownRenderer.calls.map((call) => call.markdown)).toEqual([
			'The styles are **fine**.',
		]);
		expect(el.find('herdr-native-report').textContent).toBe('The styles are **fine**.');
	});
});

describe('NativePaneSurface: keeping up', () => {
	it('redraws the turns that changed and leaves the rest standing', async () => {
		const model = new FakeModel();
		const { surface, el, host } = surfaceOn(model);
		await surface.attach(host);
		model.push([turn('u1', 'First')], { changedTurnIds: ['u1'], reset: false });
		const first = el.find('herdr-native-turn');

		model.push([turn('u1', 'First'), turn('u2', 'Second')], {
			changedTurnIds: ['u2'],
			reset: false,
		});

		const turns = el.findAll('herdr-native-turn');
		expect(turns).toHaveLength(2);
		expect(turns[0]).toBe(first);
		expect(turns[1]?.find('herdr-native-prompt').textContent).toBe('Second');
	});

	it('starts from empty on a reset', async () => {
		// Session following is strict: `/clear` empties the view (ADR-0003).
		const model = new FakeModel();
		const { surface, el, host } = surfaceOn(model);
		await surface.attach(host);
		model.push([turn('u1', 'Before the clear')], { changedTurnIds: ['u1'], reset: false });

		model.push([], { changedTurnIds: [], reset: true });

		expect(el.findAll('herdr-native-turn')).toEqual([]);
		// The pane does have a session — a new one — so the empty line says that
		// rather than "no session yet".
		expect(el.find('herdr-native-empty').textContent).toBe('No turns in this session yet.');
	});
});

describe('NativePaneSurface: a transcript the runtime cannot read', () => {
	/** The failure line, which is built once and hidden rather than removed. */
	function shownFailure(el: FakeElement): FakeElement | null {
		const [line] = el.findAll('herdr-native-read-failure');
		return line && !line.hasClass('herdr-is-hidden') ? line : null;
	}

	it('says it failed above any turns, with the reason behind Details, and hides it once readable', async () => {
		const model = new FakeModel();
		const { surface, el, host } = surfaceOn(model);
		await surface.attach(host);
		model.path = '/transcript.jsonl';
		model.readProblem = 'cannot be read: over the limit';
		model.push([], { changedTurnIds: [], reset: false });
		const line = shownFailure(el);
		expect(line?.find('herdr-native-read-failure-text').textContent).toBe(READ_FAILURE_LINE);
		expect(line?.find('herdr-native-read-detail').textContent).toBe('cannot be read: over the limit');
		expect(line?.getAttribute('role')).toBe('alert');
		// A view that cannot read says so, and does not also guess "no turns yet".
		expect(el.findAll('herdr-native-empty')).toEqual([]);

		// Turns read before the file grew past the limit stay, under the reason.
		model.push([turn('u1', 'Before')], { changedTurnIds: ['u1'], reset: false });
		expect(shownFailure(el)).not.toBeNull();

		model.readProblem = null;
		model.push([turn('u1', 'Before')], { changedTurnIds: [], reset: false });
		expect(shownFailure(el)).toBeNull();
		expect(el.findAll('herdr-native-empty')).toEqual([]);
	});

	it('reads the transcript again when Try again is pressed (#146)', async () => {
		const model = new FakeModel();
		const retryRead = vi.fn();
		Object.assign(model, { retryRead });
		const { surface, el, host } = surfaceOn(model);
		await surface.attach(host);
		model.readProblem = 'cannot be read: over the limit';
		model.push([], { changedTurnIds: [], reset: false });
		// Shown twice: one button, one listener, one retry per press.
		model.push([], { changedTurnIds: [], reset: false });

		el.find('herdr-native-read-retry').dispatch('click');

		expect(retryRead).toHaveBeenCalledTimes(1);
	});
});

describe('NativePaneSurface: one runtime’s pane, never another’s (ADR-0006)', () => {
	it('takes another model for the same pane id on another runtime', async () => {
		// After a runtime switch, `w4:p1` on xl is a different pane from `w4:p1`
		// here; a surface that compared pane ids alone would keep this one's.
		const model = new FakeModel();
		const { surface, host, models } = surfaceOn(model);
		await surface.attach(host);

		await surface.setIdentity({ paneId: 'w4:p1', mode: 'control', endpointId: 'xl' });

		expect(models.acquired).toEqual(['w4:p1', 'w4:p1']);
		expect(models.endpoints).toEqual(['local', 'xl']);
		expect(models.released).toBe(1);
	});

	it('keeps its model across a mode change on the same runtime', async () => {
		const model = new FakeModel();
		const { surface, host, models } = surfaceOn(model);
		await surface.attach(host);

		await surface.setIdentity({ paneId: 'w4:p1', mode: 'observe', endpointId: 'local' });

		expect(models.endpoints).toEqual(['local']);
		expect(models.released).toBe(0);
	});

	it('keeps what it shows and says so while its runtime is not connected', async () => {
		const model = new FakeModel();
		const lines: StatusLine[] = [];
		const { surface, el, host } = surfaceOn(model, { onStatus: (line) => lines.push(line) });
		await surface.attach(host);
		model.agentSession = 'session-1';
		model.push([turn('u1', 'First')], { changedTurnIds: ['u1'], reset: false });
		expect(lines.at(-1)).toMatchObject({ text: 'Native view of w4:p1.', warning: false, quiet: true });

		// Another runtime became the active one (one at a time, ADR-0004).
		model.connected = false;
		model.agentStatus = 'unknown';
		model.push(model.state.turns, { changedTurnIds: [], reset: false });

		expect(lines.at(-1)).toMatchObject({
			text: 'Native view of w4:p1. Its runtime is not connected.',
			warning: true,
			quiet: false,
		});
		expect(el.findAll('herdr-native-turn')).toHaveLength(1);
	});
});

describe('NativePaneSurface: detach', () => {
	it('gives the model back and takes its element with it', async () => {
		const model = new FakeModel();
		const { surface, el, host, models } = surfaceOn(model);
		await surface.attach(host);
		model.push([turn('u1', 'First')], { changedTurnIds: ['u1'], reset: false });

		await surface.detach();

		expect(models.released).toBe(1);
		expect(el.children).toEqual([]);
		// Nothing arrives after a detach, and nothing is drawn if it does.
		model.push([turn('u2', 'After')], { changedTurnIds: ['u2'], reset: false });
		expect(el.children).toEqual([]);
	});
});

/**
 * The status line saying nothing: still there, as the live region it is
 * (#142), with no words and clipped out of sight.
 */
function expectSilentStatus(el: FakeElement): void {
	const status = el.find('herdr-native-status');
	expect(status.textContent).toBe('');
	expect(status.hasClass('herdr-native-visually-hidden')).toBe(true);
}

describe('NativePaneSurface: what the agent is doing (#94)', () => {
	it('is a live region from the first draw, shown once it has words (#142)', async () => {
		const model = new FakeModel();
		const { surface, el, host } = surfaceOn(model);
		await surface.attach(host);
		const status = el.find('herdr-native-status');
		expect(status.attrs.role).toBe('status');
		expect(status.attrs['aria-live']).toBe('polite');
		expectSilentStatus(el);
		model.agentStatus = 'working';
		model.push([], { changedTurnIds: [], reset: false });
		expect(el.find('herdr-native-status')).toBe(status);
		expect(status.hasClass('herdr-native-visually-hidden')).toBe(false);
	});

	it('says the agent is working, between blocks and while nothing arrives', async () => {
		const model = new FakeModel();
		const { surface, el, host } = surfaceOn(model);
		await surface.attach(host);
		model.push([turn('u1', 'Run it')], { changedTurnIds: ['u1'], reset: false });

		// herdr's `agent_status`, not anything read out of the transcript.
		model.agentStatus = 'working';
		model.push([turn('u1', 'Run it')], { changedTurnIds: [], reset: false });

		expect(el.find('herdr-native-status').textContent).toBe('Working…');
	});

	it('says nothing once the agent is idle or done', async () => {
		const model = new FakeModel();
		const { surface, el, host } = surfaceOn(model);
		await surface.attach(host);
		model.agentStatus = 'working';
		model.push([], { changedTurnIds: [], reset: false });
		expect(el.find('herdr-native-status').textContent).toBe('Working…');

		model.agentStatus = 'done';
		model.push([], { changedTurnIds: [], reset: false });

		expectSilentStatus(el);
	});

	it('says the agent is waiting when it is blocked', async () => {
		// The waiting card itself comes later; what #94 owes is that the state
		// shows at all.
		const model = new FakeModel();
		const { surface, el, host } = surfaceOn(model);
		await surface.attach(host);

		model.agentStatus = 'blocked';
		model.push([], { changedTurnIds: [], reset: false });

		expect(el.find('herdr-native-status').textContent).toBe('Waiting for you.');
	});

	it('takes a transition that lands after it bound, in the line and in the box', async () => {
		// Both halves of the stale-status defect, at the seam a view sees them:
		// a pane whose agent was only just detected binds at `unknown` — "no
		// agent in this pane", the box disabled — and a pane that was working
		// binds at `working`. Neither transition has an event of its own on the
		// stream the plugin holds (`docs/architecture.md`), so both arrive from
		// the scope's refresh, and both have to land here.
		const model = new FakeModel();
		model.agentStatus = 'unknown';
		const { surface, el, host } = surfaceOn(model);
		await surface.attach(host);
		expect(el.find('herdr-native-prompt-send').disabled).toBe(true);

		model.agentStatus = 'idle';
		model.push([], { changedTurnIds: [], reset: false });

		expectSilentStatus(el);
		expect(el.find('herdr-native-prompt-send').textContent).toBe('Send');
		expect(el.find('herdr-native-prompt-send').disabled).toBe(false);

		model.agentStatus = 'working';
		model.push([], { changedTurnIds: [], reset: false });
		expect(el.find('herdr-native-status').textContent).toBe('Working…');
		expect(el.find('herdr-native-prompt-send').textContent).toBe('Queue');

		model.agentStatus = 'idle';
		model.push([], { changedTurnIds: [], reset: false });

		expectSilentStatus(el);
		expect(el.find('herdr-native-prompt-send').textContent).toBe('Send');
	});

	it('keeps its model and keeps up while the leaf is hidden', async () => {
		// A hidden tab keeps its subscription and catches up on reveal (ADR-0003);
		// there is no process to hand back, so hiding costs nothing to keep.
		const model = new FakeModel();
		const { surface, el, host, models } = surfaceOn(model);
		await surface.attach(host);

		await surface.setVisible(false);
		model.push([turn('u1', 'Arrived while hidden')], { changedTurnIds: ['u1'], reset: false });
		await surface.setVisible(true);

		expect(models.released).toBe(0);
		expect(el.find('herdr-native-prompt').textContent).toBe('Arrived while hidden');
	});
});

describe('NativePaneSurface: the current to-do list (#143)', () => {
	it('keeps it under the turns, out of their scroll, and follows the latest update', async () => {
		const model = new FakeModel();
		const { surface, el, host } = surfaceOn(model);
		await surface.attach(host);
		const plan = el.find('herdr-native-plan');
		expect(plan.hasClass('herdr-is-hidden')).toBe(true);
		// Reachable without scrolling: not inside the one scroll container.
		expect(el.find('herdr-native-turns').findAll('herdr-native-plan')).toEqual([]);

		const todos = (status: string) => [{ content: 'Ship it', status, activeForm: 'Shipping it' }];
		const first = turn('u1', 'Go', [tool('t1', 'TodoWrite', { todos: todos('in_progress') }, 'ok')]);
		model.push([first], { changedTurnIds: ['u1'], reset: false });
		expect(plan.hasClass('herdr-is-hidden')).toBe(false);
		expect(plan.find('herdr-native-plan-current').textContent).toBe('Shipping it');

		model.push(
			[first, turn('u2', 'Next', [tool('t2', 'TodoWrite', { todos: todos('completed') }, 'ok')])],
			{ changedTurnIds: ['u2'], reset: false },
		);
		expect(plan.hasClass('herdr-is-hidden')).toBe(true);
	});

	it('lists the subagents and commands at work over the box, and opens a subagent’s transcript', async () => {
		const model = new FakeModel();
		const opened: string[] = [];
		const { surface, el, host } = surfaceOn(model, { openSubagent: (title) => opened.push(title) });
		await surface.attach(host);
		const list = el.find('herdr-native-jobs');
		expect(list.hasClass('herdr-is-hidden')).toBe(true);
		const transcript = { state: { turns: [], raw: {} }, running: true, on: () => () => undefined, release: () => undefined };
		Object.assign(model, {
			jobs: [
				{ id: 'b1', kind: 'command', title: 'Watch' },
				{ id: 'a1', kind: 'agent', title: 'Read the docs', callId: 't1' },
			],
			subagentTranscript: (callId: string) => (callId === 't1' ? transcript : null),
		});
		model.push([turn('u1', 'Go', [tool('t1', 'Agent', { description: 'Read the docs' }, null)])], { changedTurnIds: ['u1'], reset: false });
		expect(list.hasClass('herdr-is-hidden')).toBe(false);
		expect(list.find('herdr-native-plan-progress').textContent).toBe('1 subagent, 1 command');
		expect(list.findAll('herdr-native-job-title').map((title) => title.textContent)).toEqual(['Read the docs', 'Watch']);
		// Only the one whose call is held opens.
		const [openable] = list.findAll('herdr-is-openable');
		openable?.dispatch('click');
		expect(opened).toEqual(['Subagent: Read the docs']);
		Object.assign(model, { jobs: [] });
		model.push(model.state.turns, { changedTurnIds: [], reset: false });
		expect(list.hasClass('herdr-is-hidden')).toBe(true);
	});

	it('opens only the session’s newest list in the turns, whichever turn holds it', async () => {
		const model = new FakeModel();
		const { surface, el, host } = surfaceOn(model);
		await surface.attach(host);
		const todos = [{ content: 'Ship it', status: 'pending' }];
		const open = (): boolean[] => el.findAll('herdr-native-todo').map((update) => update.open);
		const first = turn('u1', 'Go', [tool('t1', 'TodoWrite', { todos }, 'ok')]);
		const quiet = turn('u2', 'Look', [tool('r1', 'Read', { file_path: '/x' }, 'ok')]);
		model.push([first, quiet], { changedTurnIds: ['u1', 'u2'], reset: false });
		expect(open()).toEqual([true]);

		// A later turn's list: the first turn is neither changed nor the one
		// that was latest, and its list still folds.
		const later = turn('u3', 'More', [tool('t2', 'TodoWrite', { todos }, 'ok')]);
		model.push([first, quiet, later], { changedTurnIds: ['u3'], reset: false });
		expect(open()).toEqual([false, true]);

		// A rewind drops that turn: the first list is the newest again.
		model.push([first, quiet], { changedTurnIds: [], removedTurnIds: ['u3'], reset: false });
		expect(open()).toEqual([true]);
	});

	it('opens no finished turn’s list when the whole session is drawn', async () => {
		const model = new FakeModel();
		const todos = [{ content: 'Ship it', status: 'pending' }];
		model.state = {
			...model.state,
			turns: [
				turn('u1', 'Go', [tool('t1', 'TodoWrite', { todos }, 'ok')]),
				turn('u2', 'Next', [tool('t2', 'TodoWrite', { todos }, 'ok')]),
			],
		};
		const { surface, el, host } = surfaceOn(model);
		await surface.attach(host);

		expect(el.findAll('herdr-native-todo').map((update) => update.open)).toEqual([false, true]);
	});

	it('reads the entries of no turn that did not change to find the list', async () => {
		const model = new FakeModel();
		const { surface, host } = surfaceOn(model);
		await surface.attach(host);
		// A long finished turn whose entries count their readers.
		let reads = 0;
		const entries = [tool('t1', 'TodoWrite', { todos: [{ content: 'Ship it', status: 'pending' }] }, 'ok')];
		const old: Turn = { id: 'u1', prompt: 'Go', headings: [], entries: [] };
		Object.defineProperty(old, 'entries', {
			get: () => {
				reads++;
				return entries;
			},
		});
		const latest = turn('u2', 'Next', [tool('r1', 'Read', { file_path: '/x' }, 'ok')]);
		model.push([old, latest], { changedTurnIds: ['u1', 'u2'], reset: false });
		reads = 0;

		// The status moves, then the latest turn grows: the old turn is unchanged.
		model.agentStatus = 'working';
		model.push([old, latest], { changedTurnIds: [], reset: false });
		const grown = turn('u2', 'Next', [...latest.entries, tool('r2', 'Read', { file_path: '/y' }, 'ok')]);
		model.push([old, grown], { changedTurnIds: ['u2'], reset: false });

		expect(reads).toBe(0);
	});
});

describe('NativePaneSurface: what the reader opened, bounded by the session (#127)', () => {
	/** The surface's fold memory, which no view exposes. */
	const foldsOf = (surface: NativePaneSurface): FoldMemory =>
		(surface as unknown as { folds: FoldMemory }).folds;

	/** The reader opening the first tool group on screen. */
	function openGroup(el: FakeElement): void {
		const details = el.find('herdr-native-tools');
		details.open = !details.open;
		details.dispatch('toggle');
	}

	it('lets go of a turn the model dropped while the tab was detached', async () => {
		const model = new FakeModel();
		const first = turn('u1', 'Go', [tool('t1', 'Read', { file_path: '/x' }, 'ok')]);
		model.state = { ...model.state, turns: [first] };
		const { surface, el, host } = surfaceOn(model);
		await surface.attach(host);
		openGroup(el);
		expect(foldsOf(surface).has('u1')).toBe(true);

		await surface.detach();
		// A rewind while nobody listened: the change never reached the renderer.
		model.push([turn('u2', 'Again')], { changedTurnIds: ['u2'], removedTurnIds: ['u1'], reset: false });
		await surface.attach(host);

		expect(foldsOf(surface).has('u1')).toBe(false);
	});

	it('lets go of the turns a reset took away', async () => {
		const model = new FakeModel();
		const first = turn('u1', 'Go', [tool('t1', 'Read', { file_path: '/x' }, 'ok')]);
		model.state = { ...model.state, turns: [first] };
		const { surface, el, host } = surfaceOn(model);
		await surface.attach(host);
		openGroup(el);

		// `/clear`: another session, none of these turns.
		model.push([turn('n1', 'Fresh')], { changedTurnIds: [], reset: true });

		expect(foldsOf(surface).has('u1')).toBe(false);
	});
});

describe('NativePaneSurface: where a tool group stands (#128)', () => {
	/** The title of every tool group on screen, in order. */
	function titles(el: FakeElement): string[] {
		return el.findAll('herdr-native-tools-title').map((title) => title.textContent);
	}

	it('follows the status on the latest turn, without a line of the transcript', async () => {
		const model = new FakeModel();
		model.agentStatus = 'working';
		const { surface, el, host } = surfaceOn(model);
		await surface.attach(host);
		const turns = [turn('u1', 'Go', [tool('t1', 'Bash', { command: 'make' })])];
		model.push(turns, { changedTurnIds: ['u1'], reset: false });
		expect(titles(el)).toEqual(['Working…']);

		model.agentStatus = 'blocked';
		model.push(turns, { changedTurnIds: [], reset: false });
		expect(titles(el)).toEqual(['Needs you']);

		model.agentStatus = 'idle';
		model.push(turns, { changedTurnIds: [], reset: false });
		expect(titles(el)).toEqual(['Worked']);
		expect(el.find('herdr-native-tools').open).toBe(false);
	});

	it('settles the turn that was latest once another arrives', async () => {
		const model = new FakeModel();
		model.agentStatus = 'working';
		const { surface, el, host } = surfaceOn(model);
		await surface.attach(host);
		const first = turn('u1', 'Go', [tool('t1', 'Read')]);
		model.push([first], { changedTurnIds: ['u1'], reset: false });

		model.push([first, turn('u2', 'Next', [tool('t2', 'Read')])], {
			changedTurnIds: ['u2'],
			reset: false,
		});

		expect(titles(el)).toEqual(['Worked', 'Working…']);
	});
});

describe('NativePaneSurface: a subagent at work (#147)', () => {
	it('says it shows the session’s subagents only while attached and shown', async () => {
		const model = new FakeModel();
		const { surface, host } = surfaceOn(model);
		expect(model.shown).toBe(0);
		await surface.attach(host);
		expect(model.shown).toBe(1);
		await surface.setVisible(false);
		expect(model.shown).toBe(0);
		await surface.setVisible(true);
		expect(model.shown).toBe(1);
		await surface.detach();
		expect(model.shown).toBe(0);
	});

	it('opens the transcript of the subagent working under a call', async () => {
		const model = new FakeModel();
		const opened: string[] = [];
		const notices: string[] = [];
		const { surface, el, host } = surfaceOn(model, {
			openSubagent: (title, transcript) => opened.push(`${title}: ${transcript.state.turns.length}`),
			notify: (message) => notices.push(message),
		});
		await surface.attach(host);
		const call: ToolEntry = {
			...tool('toolu_a1', 'Agent', { description: 'Check the styles' }, 'Async agent launched successfully.'),
			status: 'running',
			subagent: { running: true, latest: null, calls: 0 },
		};
		model.transcripts.set('toolu_a1', {
			state: { turns: [turn('s1', 'Check the styles')], raw: {} },
			running: true,
			on: () => () => {},
			release: () => {},
		});
		model.agentStatus = 'working';
		model.push([turn('u1', 'Start the long job', [call])], { changedTurnIds: ['u1'], reset: false });

		el.find('herdr-native-subagent-open').dispatch('click');
		expect(opened).toEqual(['Subagent: Check the styles: 1']);

		// One the model cannot read says so.
		model.transcripts.clear();
		el.find('herdr-native-subagent-open').dispatch('click');
		expect(notices).toEqual(['This subagent’s transcript cannot be read from here.']);
	});
});
