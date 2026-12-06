/**
 * The import rules of the 0.12.0 spec (§6.0) that a lint rule cannot hold on
 * its own, or that are cheap to hold twice:
 *
 * 2. `src/agentSession/` imports nothing from `src/codex/`, `src/hc/`,
 *    `src/claude/` or `src/voice/` (also in `eslint.config.mts`).
 * 3. Codex's method names live only in `src/codex/`: no string in the rest of
 *    `src/` holds `thread/`, `turn/`, `item/` or `serverRequest/`.
 * 4. `src/codex/` has no top-level `node:*` import and no regex lookbehind;
 *    only `duplex.ts` reaches Node, through `src/nodeOnDemand.ts` (also in
 *    `eslint.config.mts`; `tests/bundle.test.ts` loads the bundle as mobile).
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');

function walk(dir: string): string[] {
	const out: string[] = [];
	for (const name of readdirSync(dir)) {
		const full = path.join(dir, name);
		if (statSync(full).isDirectory()) out.push(...walk(full));
		else if (name.endsWith('.ts')) out.push(full);
	}
	return out;
}

const rel = (file: string): string => path.relative(SRC, file).split(path.sep).join('/');
const files = walk(SRC).map((file) => ({ file: rel(file), text: readFileSync(file, 'utf8') }));

/** Module specifiers a file imports or re-exports, statically or as a type query. */
function specifiers(text: string): string[] {
	const out: string[] = [];
	for (const match of text.matchAll(/\b(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)) out.push(match[1] ?? '');
	for (const match of text.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]/g)) out.push(match[1] ?? '');
	return out;
}

describe('spec 0.12.0 §6.0 import rules', () => {
	it('rule 2: src/agentSession/ imports nothing from codex, hc, claude or voice', () => {
		const inFolder = files.filter((f) => f.file.startsWith('agentSession/'));
		expect(inFolder.length).toBeGreaterThan(0);
		const offending = inFolder.flatMap((f) =>
			specifiers(f.text)
				.filter((s) => /(^|\/)(codex|hc|claude|voice)(\/|$)/.test(s))
				.map((s) => `${f.file}: ${s}`),
		);
		expect(offending).toEqual([]);
	});

	it('rule 3: Codex method strings appear only under src/codex/', () => {
		const method = /['"`][^'"`\n]*\b(thread|turn|item|serverRequest)\/[^'"`\n]*['"`]/;
		const offending = files
			.filter((f) => !f.file.startsWith('codex/'))
			.flatMap((f) =>
				f.text
					.split('\n')
					.map((line, at) => ({ line, at }))
					.filter(({ line }) => method.test(line))
					.map(({ line, at }) => `${f.file}:${at + 1}: ${line.trim()}`),
			);
		expect(offending).toEqual([]);
	});

	it('rule 4: src/codex/ imports no Node module, and only duplex.ts reaches nodeOnDemand', () => {
		const inFolder = files.filter((f) => f.file.startsWith('codex/'));
		expect(inFolder.length).toBeGreaterThan(0);
		const node = inFolder.flatMap((f) =>
			specifiers(f.text)
				.filter((s) => s.startsWith('node:') || s === 'electron' || /^(net|child_process|fs|os|path|crypto)$/.test(s))
				.map((s) => `${f.file}: ${s}`),
		);
		expect(node).toEqual([]);
		const onDemand = inFolder.filter((f) => specifiers(f.text).some((s) => s.endsWith('/nodeOnDemand'))).map((f) => f.file);
		expect(onDemand).toEqual(['codex/duplex.ts']);
	});

	it('rule 4: no regex lookbehind in src/codex/', () => {
		const offending = files.filter((f) => f.file.startsWith('codex/') && /\(\?<[=!]/.test(f.text)).map((f) => f.file);
		expect(offending).toEqual([]);
	});
});
