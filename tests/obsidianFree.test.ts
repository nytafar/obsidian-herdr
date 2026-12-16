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
import { builtinModules } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import esbuild from 'esbuild';
import { useNodeHost, nodeOs, type NodeHost } from '../src/nodeOnDemand';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const FORBIDDEN = new Set(['obsidian', 'electron', ...builtinModules, ...builtinModules.map((name) => `node:${name}`)]);

/** Every forbidden module the runtime import graph of `entry` reaches, as `importer -> module`. */
export async function forbiddenImports(entry: string, allowed: (name: string) => boolean = () => false): Promise<string[]> {
	const result = await esbuild.build({
		absWorkingDir: ROOT,
		entryPoints: [entry],
		bundle: true,
		write: false,
		metafile: true,
		format: 'esm',
		logLevel: 'silent',
		external: [...FORBIDDEN],
	});
	const found: string[] = [];
	for (const [file, input] of Object.entries(result.metafile.inputs)) {
		for (const imported of input.imports) {
			if (imported.external && FORBIDDEN.has(imported.path) && !allowed(imported.path)) found.push(`${file} -> ${imported.path}`);
		}
	}
	return found.sort();
}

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
