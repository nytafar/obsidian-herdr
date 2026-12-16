/**
 * The modules that must run outside Obsidian (issue #222): a Node server that
 * parses transcripts and runs the prompt queue with this code, or a plain web
 * page. Each is bundled from its source, and nothing in what it pulls in at
 * run time may import `obsidian`, `electron` or a Node built-in. Type-only
 * imports load nothing and do not count; esbuild drops them, as the plugin's
 * own build does.
 *
 * Node is reached through `src/nodeOnDemand.ts`, on first use, from the host
 * the embedder installs.
 */
import { describe, expect, it } from 'vitest';
import { useNodeHost, nodeOs, type NodeHost } from '../src/nodeOnDemand';
import { forbiddenImports } from './fixtures/importGraph';

describe('modules that run outside Obsidian', () => {
	for (const entry of [
		'src/nodeOnDemand.ts',
		'src/native/sessionModel.ts',
		'src/native/promptQueue.ts',
		'src/agents/format.ts',
		'src/native/promptImages.ts',
		'src/hc/managedAgents.ts',
	]) {
		it(`${entry} reaches no obsidian, electron or Node import`, async () => {
			expect(await forbiddenImports(entry)).toEqual([]);
		});
	}

	it('the check sees an import it should refuse', async () => {
		expect(await forbiddenImports('src/obsidianNode.ts')).toContain('src/obsidianNode.ts -> obsidian');
	});
});

describe('the Node host', () => {
	it('is the one the embedder installs, and nothing without one', () => {
		const os = { homedir: () => '/elsewhere' } as unknown as typeof import('node:os');
		// Obsidian's, which `tests/setup/nodeHost.ts` installed.
		const obsidians = useNodeHost({ os: () => os } as unknown as NodeHost);
		try {
			expect(nodeOs().homedir()).toBe('/elsewhere');
			useNodeHost(null);
			expect(() => nodeOs()).toThrow('node:os is only available on desktop');
		} finally {
			useNodeHost(obsidians);
		}
		expect(nodeOs().homedir()).not.toBe('/elsewhere');
	});
});
