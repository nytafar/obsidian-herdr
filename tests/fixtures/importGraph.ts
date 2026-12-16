/**
 * What a module pulls in at run time, read from an esbuild bundle of it.
 * Type-only imports load nothing and do not count; esbuild drops them, as the
 * plugin's own build does.
 */
import { builtinModules } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** What code that runs outside Obsidian may not import: Obsidian, Electron, a Node built-in. */
export const FORBIDDEN: ReadonlySet<string> = new Set([
	'obsidian',
	'electron',
	...builtinModules,
	...builtinModules.map((name) => `node:${name}`),
]);

export interface ImportGraph {
	/** Every source file the entry reaches at run time, relative to the repo. */
	files: string[];
	/** Every forbidden module reached, as `importer -> module`. */
	forbidden: string[];
}

export async function importGraph(entry: string): Promise<ImportGraph> {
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
	const forbidden: string[] = [];
	for (const [file, input] of Object.entries(result.metafile.inputs)) {
		for (const imported of input.imports) {
			if (imported.external && FORBIDDEN.has(imported.path)) forbidden.push(`${file} -> ${imported.path}`);
		}
	}
	return { files: Object.keys(result.metafile.inputs).sort(), forbidden: forbidden.sort() };
}

/** Every forbidden module the runtime import graph of `entry` reaches, as `importer -> module`. */
export async function forbiddenImports(entry: string): Promise<string[]> {
	return (await importGraph(entry)).forbidden;
}

/** `entry` as one CommonJS script, with nothing left outside it but the forbidden modules. */
export async function bundleCjs(entry: string): Promise<string> {
	const result = await esbuild.build({
		absWorkingDir: ROOT,
		entryPoints: [entry],
		bundle: true,
		write: false,
		format: 'cjs',
		target: 'es2021',
		logLevel: 'silent',
		external: [...FORBIDDEN],
	});
	return result.outputFiles[0]?.text ?? '';
}
