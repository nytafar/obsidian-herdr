/**
 * The reading position (ovis item 8): where a reader who scrolled away from
 * the end is, as the turn at the top of the view and its offset, and going
 * back there on a new surface once the turn is drawn. The fakes are
 * `tests/nativeScroll.test.ts`'s, trimmed: a model driven by hand and turns
 * whose tops a test sets where a layout would put them.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { App } from 'obsidian';
import { hostEl, type FakeElement } from './fixtures/dom';
import { MarkdownRenderer } from './fixtures/obsidian';
import { NativePaneSurface } from '../src/native/surface';
import { emptyTranscript, type TranscriptState } from '../src/agents/claude/transcript';
import type { Turn } from '../src/native/conversation';
import type {
	BlockKind,
	SessionChange,
	SessionHandleOf,
	SessionModels,
	SessionModelView,
} from '../src/native/sessionModel';
import type { AgentStatus } from '../src/herdr/types.gen';
import { parseReadingPosition } from '../src/mobile/sessionView';

class FakeModel implements SessionModelView {
	state: TranscriptState = emptyTranscript();
	path: string | null = '/transcript.jsonl';
	loaded = true;
	agentSession = '';
	agentStatus: AgentStatus = 'idle';
	blockKind: BlockKind | null = null;
	connected = true;
	private readonly listeners = new Set<(change: SessionChange) => void>();

	on(listener: (change: SessionChange) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	claimBlock(): boolean {
		return true;
	}

	push(turns: Turn[], change: SessionChange): void {
		this.state = { ...this.state, turns };
		for (const listener of [...this.listeners]) listener(change);
	}
}

class FakeModels implements SessionModels {
	constructor(readonly model: FakeModel) {}
	acquire(): SessionHandleOf<SessionModelView> {
		return { model: this.model, release: () => {} };
	}
}

function turn(id: string): Turn {
	return { id, prompt: `prompt ${id}`, entries: [{ kind: 'text', messageId: `m-${id}`, text: `answer ${id}` }], headings: [] };
}

function turnsEl(el: FakeElement): FakeElement {
	return el.find('herdr-native-turns');
}

/** Lays the turns out 1000 tall in a 400 view, with the turns' tops as given. */
function layOut(el: FakeElement, tops: number[]): void {
	const scroller = turnsEl(el);
	scroller.scrollHeight = 1000;
	scroller.clientHeight = 400;
	scroller.top = 0;
	el.findAll('herdr-native-turn').forEach((turnEl, index) => {
		turnEl.top = tops[index] ?? 0;
	});
}

async function surfaceOn(model: FakeModel): Promise<{ surface: NativePaneSurface; el: FakeElement }> {
	const { el, host } = hostEl();
	const surface = new NativePaneSurface({
		app: { workspace: { openLinkText: vi.fn() } } as unknown as App,
		identity: { paneId: 't1', mode: 'control', endpointId: 'r1' },
		onStatus: () => {},
		models: new FakeModels(model),
		sender: { send: async () => {} },
		keySender: { sendKeys: async () => {} },
		openInTerminal: () => {},
		autoTrustFolders: () => false,
		presentation: () => 'highlight',
		vaultPath: () => '',
	});
	await surface.attach(host);
	return { surface, el };
}

const settle = async (): Promise<void> => {
	for (let tick = 0; tick < 5; tick++) await Promise.resolve();
};

beforeEach(() => MarkdownRenderer.reset());

describe('the reading position', () => {
	it('is none while the view follows the end', async () => {
		const model = new FakeModel();
		model.state = { ...model.state, turns: [turn('u1'), turn('u2')] };
		const { surface } = await surfaceOn(model);
		expect(surface.readingPosition()).toBeNull();
	});

	it('is the turn at the top of the view, scrolled away from the end', async () => {
		const model = new FakeModel();
		model.state = { ...model.state, turns: [turn('u1'), turn('u2'), turn('u3')] };
		const { surface, el } = await surfaceOn(model);
		layOut(el, [-300, -50, 200]);
		turnsEl(el).scrollTop = 200;
		turnsEl(el).dispatch('scroll');
		expect(surface.readingPosition()).toEqual({ turnId: 'u2', offset: -50 });
		// A turn scrolled to the top lands a fraction of a pixel below it (measured in Obsidian).
		layOut(el, [-3577, 0.14, 353]);
		expect(surface.readingPosition()).toEqual({ turnId: 'u2', offset: 0.14 });
	});

	it('goes back there on a new surface once the session is read, and stops following', async () => {
		const model = new FakeModel();
		const { surface, el } = await surfaceOn(model);
		surface.restoreReadingPosition({ turnId: 'u2', offset: -50 });
		// Given before anything was read, it is still the position.
		expect(surface.readingPosition()).toEqual({ turnId: 'u2', offset: -50 });
		turnsEl(el).scrollHeight = 1000;
		turnsEl(el).clientHeight = 400;
		model.push([turn('u1'), turn('u2'), turn('u3')], { reset: true, changedTurnIds: [] });
		// Drawn at the top of the view, u2 is scrolled to 50 above it, where
		// the layout then has it, so the second pin after the renders holds.
		expect(turnsEl(el).scrollTop).toBe(50);
		el.findAll('herdr-native-turn')[1]!.top = -50;
		await settle();
		expect(turnsEl(el).scrollTop).toBe(50);
		// Not following: what the agent writes next does not take the view to the end.
		model.push([turn('u1'), turn('u2'), turn('u3')], { reset: false, changedTurnIds: ['u3'] });
		await settle();
		expect(turnsEl(el).scrollTop).toBe(50);
	});

	it('holds the position while the layout settles, until the reader touches the view', async () => {
		const model = new FakeModel();
		model.state = { ...model.state, turns: [turn('u1'), turn('u2'), turn('u3')] };
		const { surface, el } = await surfaceOn(model);
		layOut(el, [-300, -50, 200]);
		surface.restoreReadingPosition({ turnId: 'u2', offset: -50 });
		// Drawn short at first, the view clamps to its end: that is the
		// layout, not the reader, so the view does not follow the end.
		turnsEl(el).scrollTop = 600;
		turnsEl(el).dispatch('scroll');
		expect(surface.readingPosition()).toEqual({ turnId: 'u2', offset: -50 });
		// The reader's own touch ends the hold; at the end now, it follows.
		turnsEl(el).dispatch('pointerdown');
		turnsEl(el).dispatch('scroll');
		expect(surface.readingPosition()).toBeNull();
	});

	it('lets go of a position whose turn the session no longer has', async () => {
		const model = new FakeModel();
		model.state = { ...model.state, turns: [turn('u7')] };
		const { surface } = await surfaceOn(model);
		surface.restoreReadingPosition({ turnId: 'gone', offset: 10 });
		expect(surface.readingPosition()).toBeNull();
	});

	it('reads back from Obsidian’s history only what is a position', () => {
		expect(parseReadingPosition({ turnId: 'u2', offset: -50 })).toEqual({ turnId: 'u2', offset: -50 });
		expect(parseReadingPosition({ turnId: '', offset: 0 })).toBeNull();
		expect(parseReadingPosition({ turnId: 'u2', offset: Number.NaN })).toBeNull();
		expect(parseReadingPosition(undefined)).toBeNull();
	});
});
