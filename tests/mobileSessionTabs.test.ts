/**
 * A session tab on mobile keeps to its host (review of the relay line): a
 * pane id names a terminal on one host's core, and another host's core may
 * have another agent at the same address. And the prompt being written
 * stays with the tab through a switch to the terminal and back.
 */
import type { Menu as ObsidianMenu, WorkspaceLeaf } from 'obsidian';
import { Menu } from './fixtures/obsidian';
import { describe, expect, it } from 'vitest';
import { FakeElement } from './fixtures/dom';
import type { MobileConnection } from '../src/mobile/connection';
import {
	MobileSessionView,
	sameHost,
	type SessionSurface,
	type SessionSurfaceContext,
	type SessionViewHost,
} from '../src/mobile/sessionView';
import type { PromptDraft } from '../src/native/promptBox';
import type { ReadingPosition } from '../src/native/surface';
import { HcTranscriptCache } from '../src/hc/transcriptCache';
import { DevicePhoneMemory } from '../src/mobile/phoneMemory';
import { TabMemory } from '../src/mobile/tabMemory';
import type { TailStore } from '../src/mobile/tailStore';
import { fakeLocalStorage } from './fixtures/localStorage';

const A = { hostId: 'device-relay#KA', runtime: { id: 'device-relay' } } as unknown as MobileConnection;
const B = { hostId: 'device-relay#KB', runtime: { id: 'device-relay' } } as unknown as MobileConnection;

function rig(connection: MobileConnection | null, extra: Partial<SessionViewHost> = {}) {
	let current: MobileConnection | null = connection;
	const mounted: { kind: string; paneId: string; host: string }[] = [];
	/** The draft in the last native surface's prompt box. */
	const box: { draft: PromptDraft | null } = { draft: null };
	const surface =
		(kind: 'native' | 'terminal') =>
		(context: SessionSurfaceContext): SessionSurface => {
			const made: SessionSurface = {
				mount: () => mounted.push({ kind, paneId: context.paneId, host: context.connection.hostId }),
				unmount: () => undefined,
			};
			if (kind === 'native') {
				box.draft = null;
				made.draft = () => box.draft;
				made.restoreDraft = (draft) => {
					box.draft = draft;
				};
			}
			return made;
		};
	let saves = 0;
	const host: SessionViewHost = {
		connection: () => current,
		onChange: () => () => undefined,
		surfaces: { native: surface('native'), terminal: surface('terminal') },
		agentName: (paneId) => `agent ${paneId}`,
		showAgents: () => undefined,
		elsewhere: (on) => ({ text: `On ${on}.`, switchTo: null }),
		...extra,
	};
	const view = new MobileSessionView({} as WorkspaceLeaf, host);
	const contentEl = new FakeElement('div');
	Object.assign(view, {
		contentEl,
		app: { workspace: { requestSaveLayout: () => saves++ } },
	});
	const remount = (): void => (view as unknown as { remount(): void }).remount();
	return {
		view,
		contentEl,
		mounted,
		box,
		saves: () => saves,
		connectTo: (next: MobileConnection | null) => {
			current = next;
			remount();
		},
	};
}

describe('a session tab keeps to its host', () => {
	it('shows nothing of another host’s pane at the same address, and its agent again on its own host', async () => {
		const r = rig(A);
		await r.view.setState({ paneId: 't1', surface: 'native', host: A.hostId }, { history: false });
		expect(r.mounted).toEqual([{ kind: 'native', paneId: 't1', host: A.hostId }]);
		r.connectTo(B);
		expect(r.mounted).toHaveLength(1);
		expect(r.contentEl.textContent).toBe(`On ${A.hostId}.`);
		expect(r.view.getDisplayText()).toBe('agent t1');
		r.connectTo(A);
		expect(r.mounted.at(-1)).toEqual({ kind: 'native', paneId: 't1', host: A.hostId });
		expect(r.view.getState()).toMatchObject({ host: A.hostId });
	});

	it('a tab saved before tabs named their host takes the one it is first shown on', async () => {
		const r = rig(A);
		await r.view.setState({ paneId: 't1', surface: 'terminal' }, { history: false });
		expect(r.view.getState()).toMatchObject({ paneId: 't1', host: A.hostId });
		expect(r.saves()).toBe(1);
		r.connectTo(B);
		expect(r.mounted).toHaveLength(1);
	});

	it('offers Rename agent only on its own host, and names that host to the rename', async () => {
		const renamed: [string, string][] = [];
		const r = rig(A, { canRename: () => true, renameAgent: (paneId, host) => renamed.push([paneId, host]) });
		await r.view.setState({ paneId: 't1', surface: 'native', host: A.hostId }, { history: false });
		const titles = (): string[] => {
			const menu = new Menu();
			r.view.onPaneMenu(menu as unknown as ObsidianMenu, 'more-options');
			menu.items.find((item) => item.title === 'Rename agent')?.click?.();
			return menu.items.map((item) => item.title);
		};
		expect(titles()).toContain('Rename agent');
		expect(renamed).toEqual([['t1', A.hostId]]);
		// B's core has its own t1: this tab's menu must not reach it.
		r.connectTo(B);
		expect(titles()).not.toContain('Rename agent');
		expect(renamed).toHaveLength(1);
	});

	it('matches a host: the same one, or a tab that names none', () => {
		expect(sameHost(A.hostId, A.hostId)).toBe(true);
		expect(sameHost('', A.hostId)).toBe(true);
		expect(sameHost(undefined, A.hostId)).toBe(true);
		expect(sameHost(A.hostId, B.hostId)).toBe(false);
		expect(sameHost(A.hostId, undefined)).toBe(false);
	});
});

describe('the prompt being written', () => {
	it('comes back after a switch to the terminal and back, images and all', async () => {
		const r = rig(A);
		await r.view.setState({ paneId: 't1', surface: 'native', host: A.hostId }, { history: false });
		const draft: PromptDraft = { text: 'half a thought', images: [{ name: 'a.png', mediaType: 'image/png', data: 'AAAA' }] as PromptDraft['images'] };
		r.box.draft = draft;
		r.view.switchTo('terminal');
		expect(r.mounted.at(-1)?.kind).toBe('terminal');
		r.view.switchTo('native');
		expect(r.mounted.at(-1)?.kind).toBe('native');
		expect(r.box.draft).toEqual(draft);
	});

	it('goes with the agent to its other terminal: a managed Codex TUI opened again from the terminal tab', async () => {
		const r = rig(A);
		await r.view.setState({ paneId: 't1', surface: 'native', host: A.hostId }, { history: false });
		const draft: PromptDraft = { text: 'written while the TUI was closed', images: [] };
		r.box.draft = draft;
		r.view.switchTo('terminal');
		// "Open in terminal" started the TUI at another address and shows it here.
		r.view.showPane('t2', 'terminal');
		r.view.switchTo('native');
		expect(r.mounted.at(-1)).toEqual({ kind: 'native', paneId: 't2', host: A.hostId });
		expect(r.box.draft).toEqual(draft);
	});

	it('stays with its agent: another agent in the tab does not get it', async () => {
		const r = rig(A);
		await r.view.setState({ paneId: 't1', surface: 'native', host: A.hostId }, { history: false });
		r.box.draft = { text: 'for t1', images: [] };
		await r.view.setState({ paneId: 't2', surface: 'native', host: A.hostId }, { history: false });
		expect(r.box.draft).toBeNull();
	});
});

describe('a tab before its connection', () => {
	it('says it is connecting while the phone dials, and not connected once it is not', async () => {
		let starting = true;
		const r = rig(null, { starting: () => starting });
		await r.view.setState({ paneId: 't1', surface: 'native', host: A.hostId }, { history: false });
		expect(r.contentEl.textContent).toBe('Connecting…');
		starting = false;
		r.connectTo(null);
		expect(r.contentEl.textContent).toBe('Not connected.');
		r.connectTo(A);
		expect(r.mounted).toEqual([{ kind: 'native', paneId: 't1', host: A.hostId }]);
	});
});

describe('the reading position', () => {
	const memoryOver = (local: ReturnType<typeof fakeLocalStorage>) =>
		new DevicePhoneMemory(new HcTranscriptCache(), new TabMemory(local), {} as TailStore);

	it('survives the app being ended: kept when the app is hidden, put back when the tab comes back', async () => {
		const local = fakeLocalStorage();
		const restored: ReadingPosition[] = [];
		let reading: ReadingPosition | null = { turnId: 'u7', offset: 120 };
		const make = (): SessionSurface => ({
			mount: () => undefined,
			unmount: () => undefined,
			readingPosition: () => reading,
			restoreReadingPosition: (position) => restored.push(position),
		});
		const surfaces = { native: make, terminal: make };
		const keep = (view: MobileSessionView): void => (view as unknown as { keepReading(): void }).keepReading();
		const first = rig(A, { memory: memoryOver(local), surfaces });
		await first.view.setState({ paneId: 't1', surface: 'native', host: A.hostId }, { history: false });
		// The app goes to the background; the system ends it there, so nothing unmounts.
		keep(first.view);

		// The next start: a new view, a new memory over the same storage.
		const second = rig(A, { memory: memoryOver(local), surfaces });
		await second.view.setState({ paneId: 't1', surface: 'native', host: A.hostId }, { history: false });
		expect(restored).toEqual([{ turnId: 'u7', offset: 120 }]);
		// Another host's pane at the same address starts at its end.
		const other = rig(B, { memory: memoryOver(local), surfaces });
		await other.view.setState({ paneId: 't1', surface: 'native', host: B.hostId }, { history: false });
		expect(restored).toHaveLength(1);

		// Following the end again: nothing is kept, and the next start follows it.
		reading = null;
		keep(second.view);
		const third = rig(A, { memory: memoryOver(local), surfaces });
		await third.view.setState({ paneId: 't1', surface: 'native', host: A.hostId }, { history: false });
		expect(restored).toHaveLength(1);
	});
});
