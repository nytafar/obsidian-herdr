import obsidianmd from 'eslint-plugin-obsidianmd';
import tseslint from 'typescript-eslint';
import { globalIgnores, defineConfig } from 'eslint/config';
import { DEFAULT_BRANDS } from 'eslint-plugin-obsidianmd/dist/lib/rules/ui/brands.js';
import { builtinModules } from 'node:module';
import globals from 'globals';
import { PACKAGE_FILES } from './eslint.packages.mjs';

/** Syntax older iOS lacks; see the block that applies it to all of `src/`. */
const IOS_SYNTAX = [
	{
		selector: 'Literal[regex.flags=/v/]',
		message: 'No RegExp v flag: WebKit has it from iOS 17.',
	},
	{
		selector: 'NewExpression[callee.name=/^(De)?[Cc]ompressionStream$/]',
		message: 'CompressionStream is missing on iOS before 16.4.',
	},
];

/** Obsidian's DOM helpers: globals, and methods it adds to every node. */
const OBSIDIAN_DOM = ['createDiv', 'createEl', 'createSpan', 'createSvg', 'createFragment'];
const PACKAGE_GLOBALS = [...OBSIDIAN_DOM, 'activeDocument', 'activeWindow'].map((name) => ({
	name,
	message: 'A package runs outside Obsidian (src/packages/README.md): no Obsidian DOM helpers.',
}));
const NODE_GLOBALS_FOR_CODEX = ['Buffer', 'process', 'require', '__dirname', '__filename'].map((name) => ({
	name,
	message: 'Only src/codex/duplex.ts reaches Node (spec 0.12.0, §6.0).',
}));

// Setup follows https://github.com/obsidianmd/eslint-plugin/blob/master/docs/configuration.md.
// The recommended config already brings @eslint/js, typescript-eslint
// (type-checked), browser globals and Obsidian's DOM helper globals, so none of
// that is repeated here. It brings node globals only for a desktop-only
// plugin, which this no longer is; see the desktop half's block below.
export default defineConfig(
	globalIgnores([
		'node_modules',
		'dist',
		// Agent worktrees: whole checkouts of this repo, not ours to lint.
		'.claude/**',
		'esbuild.config.mjs',
		'eslint.packages.mjs',
		'version-bump.mjs',
		// Build-time scripts (the screenshot harness too), not plugin code,
		// and not in tsconfig's project.
		'scripts/**/*.mjs',
		// Standalone audit reproductions, outside the plugin TypeScript project.
		'docs/reviews/**/*.mjs',
		// Generated from `herdr api schema --json`; `npm run gen:types` owns it.
		'src/herdr/types.gen.ts',
		'versions.json',
		'main.js',
		'package-lock.json',
		'tsconfig.json',
		// Test double for the herdr binary: plain node script, not plugin code.
		'tests/fixtures/*.mjs',
	]),
	...obsidianmd.configs.recommended,
	{
		languageOptions: {
			parserOptions: {
				projectService: {
					allowDefaultProject: ['eslint.config.mts', 'manifest.json'],
				},
				tsconfigRootDir: import.meta.dirname,
				extraFileExtensions: ['.json'],
			},
		},
	},
	{
		files: ['src/**/*.ts'],
		rules: {
			// `brands` replaces the plugin's default list rather than extending it,
			// so start from that. The list is not a public export; recheck the
			// import path after upgrading the plugin.
			'obsidianmd/ui/sentence-case': [
				'warn',
				{
					// "cursor" is the terminal cursor, not the Cursor editor.
					// The speech services the voice settings name (#205).
					brands: [...DEFAULT_BRANDS.filter((b) => b !== 'Cursor'), 'Gjetr', 'Opper', 'Modal', 'Mistral', 'Speaches', 'Kokoro-FastAPI', 'Parakeet', 'nb-whisper-api'],
					ignoreRegex: [
						// A placeholder showing the format, not prose.
						'^user@host$',
						// A placeholder showing a relay address, not prose.
						'^wss://',
						// A placeholder showing a base URL, not prose.
						'^https://',
						// Strings naming the PATH variable. Brands and acronyms
						// match case-insensitively, so PATH cannot be an acronym
						// without turning every "path" into "PATH".
						'\\bPATH\\b',
					],
				},
			],
		},
	},
	{
		// Obsidian iOS runs on WebKit from iOS 15.6 (findings/mobile-ios.md,
		// section 4), and both halves share code, so all of `src/` stays within
		// it. esbuild's `safari15.6` target catches syntax, but it rewrites a
		// regex literal it cannot keep into `new RegExp(…)`, which then throws
		// where it runs; and built-ins are not syntax at all. Lookbehind is
		// the recommended config's `obsidianmd/regex-lookbehind`; the `v` flag
		// and the built-ins are here. tsconfig's `lib` misses most of them
		// too, but a newer `lib` would let them through silently.
		files: ['src/**/*.ts'],
		rules: {
			'no-restricted-syntax': ['error', ...IOS_SYNTAX],
			'no-restricted-properties': [
				'error',
				...['toSorted', 'toReversed', 'toSpliced', 'with'].map((property) => ({
					property,
					message: 'Missing on iOS before 16 (Array change-by-copy); copy and mutate instead.',
				})),
				...['union', 'intersection', 'difference', 'symmetricDifference', 'isSubsetOf', 'isSupersetOf', 'isDisjointFrom'].map(
					(property) => ({ property, message: 'The Set methods are missing on iOS before 17.' }),
				),
				{ object: 'Object', property: 'groupBy', message: 'Missing on iOS before 17.4.' },
				{ object: 'Map', property: 'groupBy', message: 'Missing on iOS before 17.4.' },
				{ object: 'Promise', property: 'withResolvers', message: 'Missing on iOS before 17.4.' },
				{ object: 'AbortSignal', property: 'timeout', message: 'Missing on iOS before 16; use a timer and an AbortController.' },
				{ object: 'Atomics', property: 'waitAsync', message: 'Missing on iOS before 16.4.' },
			],
		},
	},
	{
		// The recommended config matches only JS/TS, so the manifest check never
		// ran. The rule walks an ESTree AST, which the TS parser gives for JSON.
		files: ['manifest.json'],
		languageOptions: { parser: tseslint.parser },
		plugins: { obsidianmd },
		extends: [tseslint.configs.disableTypeChecked],
		// The recommended severity for this rule.
		rules: { 'obsidianmd/validate-manifest': 'warn' },
	},
	{
		// With `isDesktopOnly` false the recommended config drops the Node
		// globals. The desktop half is all of `src/` outside `src/mobile/`, and
		// it is only ever loaded behind the platform check in `src/entry.ts`;
		// the tests run under node. Node's modules stay under the recommended
		// `obsidianmd/no-nodejs-modules`, as in the community directory's review:
		// `src/` reaches them only through `src/nodeOnDemand.ts`, whose host in
		// Obsidian, `src/obsidianNode.ts`, holds the guarded requires.
		files: ['src/**/*.ts', 'tests/**'],
		ignores: ['src/mobile/**', 'src/entry.ts'],
		// `NodeJS` is the type namespace (`NodeJS.ProcessEnv`), which `no-undef` reads as a global.
		languageOptions: { globals: { ...globals.node, NodeJS: 'readonly' } },
	},
	{
		// The tests run under node and import its modules directly.
		files: ['tests/**'],
		rules: { 'obsidianmd/no-nodejs-modules': 'off' },
	},
	{
		// The entry's one `require` is esbuild's, resolved inside the bundle.
		files: ['src/entry.ts'],
		languageOptions: { globals: { require: 'readonly' } },
	},
	{
		// The mobile half (ADR-0012) runs where there is no Node. This rule
		// covers what the folder imports directly; `tests/bundle.test.ts` covers
		// what those imports pull in, by loading the built bundle as mobile.
		files: ['src/mobile/**/*.ts'],
		rules: {
			'no-restricted-imports': [
				'error',
				{
					paths: [...builtinModules, 'electron'].map((name) => ({
						name,
						message: 'The mobile half runs without Node and Electron.',
					})),
					patterns: [
						{ group: ['node:*'], message: 'The mobile half runs without Node.' },
						{ group: ['**/main'], message: 'The desktop plugin is never loaded on mobile.' },
					],
				},
			],
			'no-restricted-globals': [
				'error',
				...['Buffer', 'process', 'require', '__dirname', '__filename'].map((name) => ({
					name,
					message: 'The mobile half runs without Node.',
				})),
			],
		},
	},
	{
		// Import rule 2 of the 0.12.0 spec (§6.0): the agent session primitives
		// are data and pure functions, below every runtime and agent adapter.
		files: ['src/agentSession/**/*.ts'],
		rules: {
			'no-restricted-imports': [
				'error',
				{
					patterns: [
						{
							regex: '(^|/)(codex|hc|claude|voice)(/|$)',
							message: 'src/agentSession/ imports nothing from codex, hc, claude or voice (spec 0.12.0, §6.0).',
						},
					],
				},
			],
		},
	},
	{
		// Import rule 4 of the 0.12.0 spec (§6.0): no Node at load anywhere in
		// the Codex module, so the mobile half can load it later (§13.3).
		// `duplex.ts` reaches Node only through `src/nodeOnDemand.ts`.
		files: ['src/codex/**/*.ts'],
		rules: {
			'no-restricted-imports': [
				'error',
				{
					paths: [...builtinModules, 'electron'].map((name) => ({
						name,
						message: 'src/codex/ reaches Node only through src/nodeOnDemand.ts (spec 0.12.0, §6.0).',
					})),
					patterns: [{ group: ['node:*'], message: 'src/codex/ reaches Node only through src/nodeOnDemand.ts.' }],
				},
			],
		},
	},
	{
		// The rest of the Codex module runs without Node's globals too.
		files: ['src/codex/**/*.ts'],
		ignores: ['src/codex/duplex.ts'],
		rules: {
			'no-restricted-globals': [
				'error',
				...['Buffer', 'process', 'require', '__dirname', '__filename'].map((name) => ({
					name,
					message: 'Only src/codex/duplex.ts reaches Node (spec 0.12.0, §6.0).',
				})),
			],
		},
	},
	{
		// The terminal surface's lazy load: like the entry's, this `require` is
		// esbuild's, resolved inside the bundle, and names one of our own
		// modules. The other Node globals stay forbidden here.
		files: ['src/mobile/lazyTerminal.ts'],
		languageOptions: { globals: { require: 'readonly' } },
		rules: {
			'no-restricted-globals': [
				'error',
				...['Buffer', 'process', '__dirname', '__filename'].map((name) => ({
					name,
					message: 'The mobile half runs without Node.',
				})),
			],
		},
	},
	{
		// The packages (`src/packages/README.md`, issue #223): the layers that
		// also run outside Obsidian. Their files import no `obsidian`, no
		// `electron` and no Node module (Node is reached on first use through
		// `src/nodeOnDemand.ts`, from the installed host), and use none of
		// Obsidian's DOM helpers. `tests/packages.test.ts` keeps the list
		// whole and loads each entry where those are missing. After the Codex
		// blocks above, which this repeats for the one Codex file in a package.
		files: [...(PACKAGE_FILES as string[]), 'src/packages/**/*.ts'],
		rules: {
			'no-restricted-imports': [
				'error',
				{
					paths: [...builtinModules, 'electron', 'obsidian'].map((name) => ({
						name,
						message: 'A package runs outside Obsidian and reaches Node only through src/nodeOnDemand.ts (src/packages/README.md).',
					})),
					patterns: [{ group: ['node:*'], message: 'A package reaches Node only through src/nodeOnDemand.ts.' }],
				},
			],
			'no-restricted-globals': ['error', ...PACKAGE_GLOBALS],
			'no-restricted-syntax': [
				'error',
				...IOS_SYNTAX,
				{
					selector: `CallExpression[callee.type="MemberExpression"][callee.property.name=/^(${OBSIDIAN_DOM.join('|')})$/]`,
					message: 'A package runs outside Obsidian (src/packages/README.md): no Obsidian DOM helpers.',
				},
			],
		},
	},
	{
		files: ['src/codex/threadReducer.ts'],
		rules: { 'no-restricted-globals': ['error', ...PACKAGE_GLOBALS, ...NODE_GLOBALS_FOR_CODEX] },
	},
	{
		// Tests run in node under vitest, not in an Obsidian window, and the
		// community plugin scanner skips them. Popout-window rules do not apply.
		files: ['tests/**'],
		rules: {
			'obsidianmd/prefer-window-timers': 'off',
			'obsidianmd/no-global-this': 'off',
			'obsidianmd/prefer-create-el': 'off',
		},
	},
);
