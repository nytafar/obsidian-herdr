/**
 * The table of contents in a sidebar on mobile (`src/mobile/tocPane.ts`): it
 * takes turns with Obsidian's outline by what is in front, without opening
 * the sidebar, and leaves a sidebar on any other view alone.
 */
import { describe, expect, it } from 'vitest';
import type { Workspace } from 'obsidian';
import { MobileSessionView } from '../src/mobile/sessionView';
import { MobileToc, outlineTurn } from '../src/mobile/tocPane';

interface FakeLeaf {
	type: string;
	getViewState(): { type: string };
	setViewState(state: { type: string }): Promise<void>;
	loadIfDeferred(): Promise<void>;
}

function leafOf(type: string): FakeLeaf {
	const leaf: FakeLeaf = {
		type,
		getViewState: () => ({ type: leaf.type }),
		setViewState: (state) => {
			leaf.type = state.type;
			return Promise.resolve();
		},
		loadIfDeferred: () => Promise.resolve(),
	};
	return leaf;
}

function drawer(types: string[], currentTab: number) {
	const side = {
		children: types.map(leafOf),
		currentTab,
		selectTab: (leaf: FakeLeaf) => {
			side.currentTab = side.children.indexOf(leaf);
		},
		shows: () => side.children[side.currentTab]?.type,
	};
	return side;
}

function setup(right: ReturnType<typeof drawer>) {
	const session = Object.assign(Object.create(MobileSessionView.prototype) as object, { toc: () => ({}) });
	const state = { agent: false };
	const toc = new MobileToc({
		leftSplit: drawer(['file-explorer'], 0),
		rightSplit: right,
		getLeavesOfType: () => [],
		getMostRecentLeaf: () => ({ view: state.agent ? session : {} }),
		getRightLeaf: () => {
			const leaf = leafOf('empty');
			right.children.push(leaf);
			return leaf;
		},
	} as unknown as Workspace);
	return { toc, state };
}

describe('the outline’s turn in a mobile sidebar', () => {
	it('is the table of contents’ while an agent is in front', async () => {
		const right = drawer(['backlink', 'outline'], 1);
		const { toc, state } = setup(right);
		await toc.update();
		expect(right.shows()).toBe('outline');
		state.agent = true;
		await toc.update();
		expect(right.shows()).toBe('herdr-toc');
		state.agent = false;
		await toc.update();
		expect(right.shows()).toBe('outline');
		state.agent = true;
		await toc.update();
		// The one it made, not another.
		expect(right.children.map((leaf) => leaf.type)).toEqual(['backlink', 'outline', 'herdr-toc']);
	});

	it('leaves a sidebar on any other view alone', async () => {
		const right = drawer(['backlink', 'outline', 'herdr-mobile-agents'], 2);
		const { toc, state } = setup(right);
		state.agent = true;
		await toc.update();
		expect(right.shows()).toBe('herdr-mobile-agents');
		expect(outlineTurn('file-explorer', true)).toBeNull();
		expect(outlineTurn('file-explorer', false)).toBeNull();
	});
});
