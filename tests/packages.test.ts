/**
 * The packages (issue #223, `src/packages/README.md`): the layers that also
 * run outside Obsidian, each behind an entry in `src/packages/`.
 *
 * What it pins, per entry:
 *
 * 1. Nothing it pulls in at run time imports `obsidian`, `electron` or a Node
 *    built-in.
 * 2. It bundles into one script with nothing left outside, and that script
 *    loads: under a `require` that throws for everything, and, for all but
 *    the Node-only entry, in a context with no `process`, `require` or
 *    `Buffer` at all. That is how `tests/bundle.test.ts` holds the mobile half.
 * 3. The files it is made of are under the lint rule in `eslint.config.mts`
 *    (`PACKAGE_FILES` there), so a new file in the closure is listed or the
 *    test says which.
 *
 * And once: the entries' types come out of `tsc -p tsconfig.packages.json`,
 * which is how a consumer that bundles them gets its types.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile, appendFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { compileFunction, runInNewContext } from 'node:vm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bundleCjs, importGraph, ROOT } from './fixtures/importGraph';
// @ts-expect-error -- the lint config is not in tsconfig's project; only the list is read.
import { PACKAGE_FILES } from '../eslint.packages.mjs';

type Exports = Record<string, unknown>;

/** Entry, and a few of the names a consumer imports from it. */
const PORTABLE: Record<string, string[]> = {
	'src/packages/turns.ts': ['turnWindow', 'TurnDraft', 'answerEntries', 'answerMarkdown', 'claude', 'codex', 'codexWire', 'codexWireContract', 'codexVocabulary'],
	'src/packages/transcripts.ts': ['HcTranscriptSource', 'HcTranscriptCache'],
	'src/packages/hc.ts': ['HcClient', 'HcConnection', 'FrameDecoder', 'encodeFrame'],
	'src/packages/queue.ts': ['PromptQueues', 'PaneQueue'],
	'src/packages/session.ts': ['TranscriptConversation', 'SessionModelRegistry', 'agentFormat'],
	'src/packages/settings.ts': ['screenSettingsSender', 'SessionStartReads', 'withStartInfo', 'checkScreenKey', 'isCurrentModel'],
	'src/packages/voice.ts': ['claudeVoiceBackend', 'claudeVoiceLacks', 'VoiceError', 'Resampler', 'LABEL_DICTATION'],
};
const NODE_ONLY = 'src/packages/transcripts-node.ts';

function refuse(name: string): never {
	throw new Error(`a package required "${name}"`);
}

/** Loads a CommonJS script where there is no Node: no `process`, `require` or `Buffer`. */
function loadWithoutNode(script: string): Exports {
	const module = { exports: {} as Exports };
	runInNewContext(script, {
		module,
		exports: module.exports,
		console,
		setTimeout,
		clearTimeout,
		setInterval,
		clearInterval,
		TextEncoder,
		TextDecoder,
		URL,
	});
	return module.exports;
}

/** Loads a CommonJS script under Node, with a `require` that refuses everything. */
function loadUnderNode(script: string): Exports {
	const module = { exports: {} as Exports };
	(compileFunction(script, ['module', 'exports', 'require']) as (...args: unknown[]) => void)(module, module.exports, refuse);
	return module.exports;
}

describe('the packages', () => {
	for (const [entry, names] of Object.entries(PORTABLE)) {
		it(`${entry} loads with no Obsidian, no Electron and no Node`, async () => {
			const graph = await importGraph(entry);
			expect(graph.forbidden).toEqual([]);
			const loaded = loadWithoutNode(await bundleCjs(entry));
			for (const name of names) expect(loaded[name], name).toBeDefined();
			if (entry.endsWith('/turns.ts')) {
				expect((loaded['claude'] as Exports)['claudeParser']).toBeDefined();
				expect((loaded['codex'] as Exports)['reduceEvent']).toBeTypeOf('function');
				expect((loaded['codexWire'] as Exports)['parseNotification']).toBeTypeOf('function');
				expect((loaded['codexWire'] as Exports)['WireError']).toBeTypeOf('function');
				expect((loaded['codexWireContract'] as Exports)['CODEX_METHOD']).toMatchObject({ reasoningSummaryDelta: 'item/reasoning/summaryTextDelta' });
				// The bundle ran in its own realm: its arrays are not this realm's `Array`.
				expect(Array.isArray((loaded['codexWireContract'] as Exports)['WIRE_CONTRACT'])).toBe(true);
				expect((loaded['codexVocabulary'] as Exports)['CODEX_VOCABULARY']).toBeDefined();
				expect((loaded['codexVocabulary'] as Exports)['codexMode']).toBeTypeOf('function');
			}
		});
	}

	it(`${NODE_ONLY} loads under plain Node and reads a file's tail`, async () => {
		const graph = await importGraph(NODE_ONLY);
		// It asks Node for its modules (`process.getBuiltinModule`), and imports none.
		expect(graph.forbidden).toEqual([]);
		const loaded = loadUnderNode(await bundleCjs(NODE_ONLY));
		const host = loaded['NODE_HOST'] as { os(): typeof import('node:os') };
		expect(host.os().homedir()).toBe(homedir());

		const dir = await mkdtemp(path.join(tmpdir(), 'gjetr-packages-'));
		const file = path.join(dir, 'transcript.jsonl');
		try {
			await writeFile(file, '{"n":1}\n{"n":2}\n');
			type Source = new () => { open(path: string, onLines: (lines: string[]) => void, options?: object): { close(): void } };
			const source = new (loaded['LocalTranscriptSource'] as Source)();
			const got: string[] = [];
			const stream = source.open(file, (lines) => got.push(...lines), { debounceMs: 5, pollMs: 50 });
			try {
				await expect.poll(() => got).toEqual(['{"n":1}', '{"n":2}']);
				await appendFile(file, '{"n":3}\n');
				await expect.poll(() => got.length).toBe(3);
			} finally {
				stream.close();
			}
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it('every file an entry is made of is under the lint rule', async () => {
		const listed = new Set(PACKAGE_FILES as string[]);
		const missing = new Set<string>();
		for (const entry of [...Object.keys(PORTABLE), NODE_ONLY]) {
			for (const file of (await importGraph(entry)).files) {
				if (!file.startsWith('src/packages/') && !listed.has(file)) missing.add(file);
			}
		}
		expect([...missing].sort(), 'add these to PACKAGE_FILES in eslint.packages.mjs').toEqual([]);
		for (const file of listed) expect(existsSync(path.join(ROOT, file)), file).toBe(true);
	});
});

describe("the packages' types", () => {
	let out = '';
	beforeAll(async () => {
		out = await mkdtemp(path.join(tmpdir(), 'gjetr-packages-types-'));
	});
	afterAll(async () => {
		await rm(out, { recursive: true, force: true });
	});

	it('come out of tsc -p tsconfig.packages.json', async () => {
		const tsc = path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
		await promisify(execFile)(process.execPath, [tsc, '-p', 'tsconfig.packages.json', '--outDir', out], { cwd: ROOT });
		for (const entry of [...Object.keys(PORTABLE), NODE_ONLY]) {
			const declared = path.join(out, 'packages', `${path.basename(entry, '.ts')}.d.ts`);
			expect(existsSync(declared), declared).toBe(true);
		}
	}, 120_000);
});
