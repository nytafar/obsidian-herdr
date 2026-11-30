/**
 * The table of contents on mobile (`src/mobile/tocModal.ts`): desktop's list
 * over the pane's model, kept current while open, and a tap that scrolls the
 * tab; and the session tab's menu entry that opens it.
 */
import { describe, expect, it, vi } from 'vitest';
import type { App } from 'obsidian';
import { hostEl } from './fixtures/dom';
import { Menu } from './fixtures/obsidian';
import { MobileTocList } from '../src/mobile/tocModal';
import { MobileNativeSurface, type ConnectionNative } from '../src/mobile/nativeSurface';
import { emptyTranscript, type TranscriptState } from '../src/agents/claude/transcript';
import type { Turn } from '../src/native/conversation';
import type { SessionChange, SessionHandleOf, SessionModels, SessionModelView } from '../src/native/sessionModel';
import type { SessionWatcher } from '../src/native/sessionWatcher';

class FakeModel implements SessionModelView {
	state: TranscriptState = emptyTranscript();
	path: string | null = null;
	loaded = true;
	agentSession = 's';
	agentStatus = 'idle' as const;
	blockKind = null;
	connected = true;
	loads = 0;
	private readonly listeners = new Set<(change: SessionChange) => void>();
	on(listener: (change: SessionChange) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}
	claimBlock(): boolean {
		return true;
	}
	loadEarlier(): void {
		this.loads++;
	}
	push(turns: Turn[], unread = false): void {
		this.state = { ...this.state, turns, window: { turns: 100, bytes: Infinity, earlier: [], weights: new Map(), held: 0, unread } };
		for (const listener of [...this.listeners]) listener({ changedTurnIds: [], reset: false });
	}
}

function modelsOf(model: FakeModel) {
	const log: string[] = [];
	const models: SessionModels = {
		acquire: (endpointId, paneId): SessionHandleOf<SessionModelView> => {
			log.push(`acquire ${endpointId} ${paneId}`);
			return { model, release: () => log.push('release') };
		},
	};
	return { models, log };
}

const turn = (id: string, prompt: string, headings: Turn['headings'] = []): Turn => ({ id, prompt, entries: [], headings });

describe('the table of contents on mobile', () => {
	it('lists the turns and their headings, follows the model while open, and lets it go on close', () => {
		const model = new FakeModel();
		model.push([turn('u1', 'Plan the release', [{ level: 2, text: 'Steps' }])]);
		const { models, log } = modelsOf(model);
		const onPick = vi.fn();
		const list = new MobileTocList({ models, endpointId: 'relay', paneId: 't1', onPick });
		const { el, host } = hostEl();
		list.mount(host);
		expect(log).toEqual(['acquire relay t1']);
		expect(el.findAll('herdr-toc-item').map((item) => item.textContent)).toEqual(['Plan the release', 'Steps']);

		el.findAll('herdr-toc-item')[1]?.dispatch('click');
		expect(onPick).toHaveBeenLastCalledWith('u1', 0);
		el.findAll('herdr-toc-item')[0]?.dispatch('click');
		expect(onPick).toHaveBeenLastCalledWith('u1', undefined);

		// A turn that arrives while it is open, after a session opened at its tail.
		model.push([turn('m9', ''), turn('u2', 'Ship it')], true);
		expect(el.findAll('herdr-toc-item').map((item) => item.textContent)).toEqual(['Ship it']);
		expect(el.textContent).toContain('Earlier turns are not loaded.');
		el.find('herdr-native-earlier-load').dispatch('click');
		expect(model.loads).toBe(1);

		list.unmount();
		expect(log).toEqual(['acquire relay t1', 'release']);
	});

	it('is in the session tab’s menu while the native view is up, and not over a message', () => {
		const handlers: ((paneId: string) => void)[] = [];
		let unavailable: string | null = null;
		const watcher = {
			snapshot: () => null,
			onSession: () => () => {},
			onStatus: () => () => {},
			onMembership: () => () => {},
			onAvailability: (handler: (paneId: string) => void) => {
				handlers.push(handler);
				return () => {};
			},
			unavailable: () => unavailable,
		} as unknown as SessionWatcher;
		const model = new FakeModel();
		const native: ConnectionNative = { watcher, models: modelsOf(model).models };
		const surface = new MobileNativeSurface({
			app: { loadLocalStorage: () => null, saveLocalStorage: () => undefined, workspace: {}, vault: { getConfig: () => false, on: () => ({}), offref: () => {} } } as unknown as App,
			paneId: 't1',
			endpointId: 'relay',
			native,
			remoteVaultPath: () => '',
			cwd: () => '',
			sender: { send: () => Promise.resolve() },
			keySender: { sendKeys: () => Promise.resolve() },
			showTerminal: () => {},
			leaf: () => null,
			notify: () => {},
		});
		const { host } = hostEl();
		surface.mount(host);
		const menu = new Menu();
		surface.onMenu(menu as never);
		expect(menu.items.map((item) => item.title)).toEqual([
			'Table of contents',
			'Prompt box: rounded',
			'Prompt box: divided',
			'Prompt box: joined',
			'Prompt box: floating',
		]);

		unavailable = 'no Claude session in this terminal';
		for (const handler of handlers) handler('t1');
		const over = new Menu();
		surface.onMenu(over as never);
		expect(over.items).toEqual([]);
		surface.unmount();
	});
});
