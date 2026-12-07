/**
 * The shipped bundle, built for real (issue #63).
 *
 * ghostty-web inlines `ghostty-vt.wasm` as a base64 data URL inside its own
 * dist file; `esbuild.config.mjs` rewrites that literal into a Brotli-encoded
 * one plus a decode shim. That transform runs at build time and never at test
 * time, so it needs a test that actually builds: this file bundles `src/main.ts`
 * into a temp directory with the production options and then reads the output.
 *
 * What it pins:
 *
 * 1. The Brotli marker is in the bundle, and the base64 wasm is not — the two
 *    halves the release workflow greps for.
 * 2. The literal in the bundle decompresses to bytes identical to
 *    `node_modules/ghostty-web/dist/ghostty-vt.wasm`, so the compression is not
 *    merely small but correct.
 * 3. Those bytes are a valid WebAssembly module that exports libghostty-vt's
 *    entry points. `tests/unicodeWidth.test.ts` instantiates the same wasm from
 *    the file; this one proves the copy inside `main.js` is that wasm.
 * 4. The transform fails loudly rather than silently emitting an unpatched
 *    bundle if ghostty-web stops inlining exactly one data URL.
 *
 * Nothing is written into the working tree: the outfile is under `os.tmpdir()`.
 */
import { brotliDecompressSync } from 'node:zlib';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { compileFunction, runInNewContext } from 'node:vm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import esbuild from 'esbuild';
import * as obsidianStub from 'obsidian';
// @ts-expect-error -- the build config is plain ESM JavaScript and carries no types.
import * as buildConfig from '../esbuild.config.mjs';

/** The slice of `esbuild.config.mjs` this file uses, typed by hand. */
interface BuildConfig {
	readonly BROTLI_MARKER: string;
	readonly buildOptions: (options: { prod?: boolean; outfile?: string }) => esbuild.BuildOptions;
	readonly rewriteGhosttyWeb: (source: string) => string;
}

const { BROTLI_MARKER, buildOptions, rewriteGhosttyWeb } = buildConfig as unknown as BuildConfig;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GHOSTTY_WASM = path.join(ROOT, 'node_modules/ghostty-web/dist/ghostty-vt.wasm');

/**
 * `main.js` on 2026-12-06 with managed Codex's start (spec 0.12.0, B-5): the
 * App Server probe pulls in the Codex WebSocket client, its SHA-1 and the
 * socket duplex, which nothing imported before, besides the bootstrap and
 * its preflight (about 21 KB), 1,804,250 bytes up from 1,782,999, which was
 * within 1 KB of the old ceiling. Before that,
 * `main.js` on 2026-12-02 with voice input (#193, #195): the recorder, the
 * OpenAI-compatible backend and its retry and warmup, the profiles and their
 * settings, the mic and its recording bar, and the microphone test (about
 * 30 KB), 1,551,221 bytes. The 0.8 and 0.9 work had brought the bundle to
 * about 1,521,500 bytes, within 9 KB of the old ceiling, so the voice code
 * tripped it: the ceiling moves with the baseline. Before that,
 * `main.js` on 2026-11-29 with phone access through gjetr-relay
 * (spec-relay-daemon): the Noise handshake's @noble crypto, X25519,
 * ChaCha20-Poly1305 and SHA-256 (about 45 KB, which nothing imported before),
 * `qrcode-generator` for the pairing code (about 21 KB), and the phone's
 * pairing and encrypted transport with the desktop's setup checklist (about
 * 50 KB), 1,332,234 bytes up from 1,216,461. Before that, `main.js` on 2026-11-28 with the `/` list checked against Claude Code
 * 2.1.332: its built-ins and bundled skills, their aliases and the chip on
 * each row (about 2.5 KB). The mobile half (ADR-0012) and the 0.7 work had
 * already brought the bundle to 1,180,464 bytes, within 1.5 KB of the old
 * ceiling. Before that, the 1,026,967-byte bundle on 2026-11-06 with the
 * native-view parity work of #153: the
 * session bar and its context breakdown (#161, #171), a subagent followed
 * while it works (#147), the screen answers, find, images, the TOC and the
 * rest, which had grown the bundle past the last baseline. Before
 * that, the 876,395-byte bundle with the `claude` kind's terminal view and shell
 * tabs (ADR-0007's D2: the `script(1)` pty and its fd-3 watchdog, the shared
 * pty and replay buffer, OSC 7501, the view switch; about 30 KB minified) on
 * top of the 846,466-byte `claude` runtime kind (ADR-0007's D1: the
 * stream-json process and its stop order, the agent table, the answerable
 * waiting card, stopped rows and graduation; about 33 KB minified) on top of
 * the 812,830-byte herdr-core native view. Before that, on 2026-11-05, the
 * 768,713-byte herdr-core terminal tab (ADR-0005: the
 * attach session, `herdr.seen`, reply routing; about 14 KB minified) on top of
 * the 754,286-byte herdr-core kind (framed codec, client, scope, actions;
 * about 29 KB) and the 724,527-byte runtimes registry. The first baseline was 644,292 bytes on 2026-09-06, right
 * after #63 (Brotli-compressing the inlined ghostty wasm) landed: the bundle we
 * actually intend to ship, not the pre-#63 one (issue #64).
 */
const MAIN_JS_BASELINE_BYTES = 1_804_250;

/**
 * About 15% above the baseline, rounded. Leaves room for ordinary feature
 * work without hiding a regression: an unexpectedly large dependency, an
 * accidental second copy of something already embedded, or a base64 fallback
 * creeping back in.
 */
const MAIN_JS_CEILING_BYTES = 2_075_000;

/** The base64 of the wasm magic number `\0asm\1\0\0\0`, i.e. an unencoded wasm. */
const WASM_BASE64_HEAD = 'AGFzbQEAAAA';

/**
 * The Brotli payload is the only very long string literal in the bundle, and
 * minification cannot rename a string. 10 000 characters is far above anything
 * else we bundle and far below the ~132 000 the payload occupies.
 */
const LONG_BASE64_LITERAL = /"([A-Za-z0-9+/]{10000,}={0,2})"/g;

/** The Brotli payload, extracted from the built bundle. Asserts it is unique. */
function brotliLiteral(bundle: string): string {
	const matches = [...bundle.matchAll(LONG_BASE64_LITERAL)];
	expect(matches).toHaveLength(1);
	const literal = matches[0]?.[1];
	if (literal === undefined) throw new Error('no brotli literal in the bundle');
	return literal;
}

describe('the production bundle', () => {
	let dir: string;
	let bundle: string;

	beforeAll(async () => {
		dir = await mkdtemp(path.join(tmpdir(), 'herdr-bundle-'));
		const outfile = path.join(dir, 'main.js');
		await esbuild.build({
			...buildOptions({ prod: true, outfile }),
			absWorkingDir: ROOT,
			logLevel: 'silent',
		});
		bundle = await readFile(outfile, 'utf8');
	}, 120_000);

	afterAll(async () => {
		if (dir !== undefined) await rm(dir, { recursive: true, force: true });
	});

	it('carries the brotli marker exactly once', () => {
		expect(bundle.split(BROTLI_MARKER).length - 1).toBe(1);
	});

	it('no longer carries the wasm as base64', () => {
		expect(bundle).not.toContain(WASM_BASE64_HEAD);
		expect(bundle).not.toContain('data:application/wasm;base64');
	});

	it('stays under the size ceiling', () => {
		const size = Buffer.byteLength(bundle, 'utf8');
		expect(
			size,
			`main.js is ${size} bytes, over the ${MAIN_JS_CEILING_BYTES} byte ceiling ` +
				`(baseline ${MAIN_JS_BASELINE_BYTES}, set 2026-12-06 with managed Codex). If this ` +
				'growth is a deliberate size change, update MAIN_JS_BASELINE_BYTES and ' +
				'MAIN_JS_CEILING_BYTES together in tests/bundle.test.ts, in the same commit.',
		).toBeLessThanOrEqual(MAIN_JS_CEILING_BYTES);
	});

	it('decodes to exactly the ghostty-vt.wasm on disk', async () => {
		const decoded = brotliDecompressSync(Buffer.from(brotliLiteral(bundle), 'base64'));
		const onDisk = await readFile(GHOSTTY_WASM);
		expect(decoded.length).toBe(onDisk.length);
		expect(decoded.equals(onDisk)).toBe(true);
	});

	it('decodes to a wasm module the ghostty engine can instantiate', async () => {
		const decoded = brotliDecompressSync(Buffer.from(brotliLiteral(bundle), 'base64'));
		const module = await WebAssembly.compile(decoded);
		const exports = WebAssembly.Module.exports(module).map((entry) => entry.name);
		expect(exports).toContain('memory');
		// The handful GhosttyWebRenderer drives; if these move, so does init().
		for (const name of [
			'ghostty_terminal_new',
			'ghostty_terminal_write',
			'ghostty_terminal_resize',
			'ghostty_render_state_update',
		]) {
			expect(exports).toContain(name);
		}
	});

	it('is smaller than the base64 form it replaced', async () => {
		const onDisk = await readFile(GHOSTTY_WASM);
		const base64Cost = Math.ceil(onDisk.length / 3) * 4;
		expect(brotliLiteral(bundle).length).toBeLessThan(base64Cost / 3);
	});
});

/**
 * The loading split (ADR-0012): `src/entry.ts` exports the mobile half's
 * plugin class on mobile and the desktop half's on desktop, and neither half
 * is evaluated on the other platform. The bundle is run here the way Obsidian
 * runs it, as a CommonJS module with an injected `require`.
 */
describe('the loading split in the production bundle', () => {
	let dir: string;
	let bundle: string;

	beforeAll(async () => {
		dir = await mkdtemp(path.join(tmpdir(), 'herdr-bundle-split-'));
		const outfile = path.join(dir, 'main.js');
		await esbuild.build({
			...buildOptions({ prod: true, outfile }),
			absWorkingDir: ROOT,
			logLevel: 'silent',
		});
		bundle = await readFile(outfile, 'utf8');
	}, 120_000);

	afterAll(async () => {
		if (dir !== undefined) await rm(dir, { recursive: true, force: true });
	});

	/** Evaluates the bundle with `require` replaced, and returns what it exports as the plugin class. */
	function pluginClass(requireModule: (id: string) => unknown): { half?: string } {
		const module = { exports: {} as { default?: { half?: string } } };
		const run = compileFunction(bundle, ['module', 'exports', 'require']) as (...args: unknown[]) => void;
		run(module, module.exports, requireModule);
		const exported = module.exports.default;
		if (typeof exported !== 'function') throw new Error('the bundle exports no plugin class');
		return exported;
	}

	it('loads on mobile without requiring anything but obsidian', () => {
		const required: string[] = [];
		const exported = pluginClass((id) => {
			required.push(id);
			if (id === 'obsidian') return { ...obsidianStub, Platform: { isMobile: true, isDesktop: false } };
			throw new Error(`the mobile half required "${id}", which Obsidian mobile does not have`);
		});
		expect(exported.half).toBe('mobile');
		expect([...new Set(required)]).toEqual(['obsidian']);
	});

	it('loads on mobile where Node’s globals do not exist either', () => {
		// A fresh context has the language's own globals and nothing of Node's:
		// no `process`, no `Buffer`, no `require` but the one handed in. What a
		// WebView has and the bundle may touch at load is added by hand.
		const module = { exports: {} as { default?: { half?: string } } };
		const sandbox: Record<string, unknown> = {
			module,
			exports: module.exports,
			require: (id: string): unknown => {
				if (id === 'obsidian') return { ...obsidianStub, Platform: { isMobile: true, isDesktop: false } };
				throw new Error(`the mobile half required "${id}"`);
			},
			console,
			setTimeout,
			clearTimeout,
			TextEncoder,
			TextDecoder,
			URL,
			navigator: { userAgent: 'test' },
			document: {},
		};
		sandbox.window = sandbox;
		sandbox.self = sandbox;
		runInNewContext(bundle, sandbox);
		expect(module.exports.default?.half).toBe('mobile');
	});

	it('loads the desktop half on desktop, and only there is Node required', () => {
		const nodeRequire = createRequire(import.meta.url);
		const required: string[] = [];
		const exported = pluginClass((id) => {
			required.push(id);
			if (id === 'obsidian') return { ...obsidianStub, Platform: { isMobile: false, isDesktop: true } };
			if (id === 'electron') return {};
			return nodeRequire(id) as unknown;
		});
		expect(exported.half).toBeUndefined();
		expect(required.some((id) => id.startsWith('node:'))).toBe(true);
	});
});

/**
 * What loading the mobile half evaluates (survey backlog 14). esbuild wraps
 * every ES module in `var init_<name> = __esm({ "<path>"() { init_a(); … } })`
 * and starts a module's own imports as bare `init_x();` statements at the top
 * of its body; a module reached through a `require()` is started where that
 * call is, as `(init_x(), __toCommonJS(x_exports))`, and a CommonJS package
 * such as xterm.js is `require_x()`. Built unminified so the names survive,
 * with the production options otherwise. The eager closure of the mobile
 * plugin is what runs when Obsidian loads it on a phone.
 */
describe('what the mobile half evaluates at load', () => {
	let dir: string;
	let bundle: string;

	beforeAll(async () => {
		dir = await mkdtemp(path.join(tmpdir(), 'herdr-bundle-lazy-'));
		const outfile = path.join(dir, 'main.js');
		await esbuild.build({
			...buildOptions({ prod: true, outfile }),
			minify: false,
			absWorkingDir: ROOT,
			logLevel: 'silent',
		});
		bundle = await readFile(outfile, 'utf8');
	}, 120_000);

	afterAll(async () => {
		if (dir !== undefined) await rm(dir, { recursive: true, force: true });
	});

	/** Each wrapped module's name, and the modules its body starts eagerly. */
	function eagerImports(): Map<string, string[]> {
		const modules = new Map<string, string[]>();
		const starts = [...bundle.matchAll(/^var (init_\w+) = __esm\(\{$/gm)];
		starts.forEach((start, index) => {
			const from = start.index ?? 0;
			const to = starts[index + 1]?.index ?? bundle.length;
			const body = bundle.slice(from, to);
			const name = start[1] ?? '';
			modules.set(
				name,
				[...body.matchAll(/^\s+(init_\w+)\(\);$/gm)].map((call) => call[1] ?? '').filter((call) => call !== name),
			);
		});
		return modules;
	}

	function closure(root: string): Set<string> {
		const modules = eagerImports();
		const seen = new Set<string>();
		const queue = [root];
		while (queue.length > 0) {
			const next = queue.pop() ?? '';
			if (seen.has(next)) continue;
			seen.add(next);
			queue.push(...(modules.get(next) ?? []));
		}
		return seen;
	}

	it('finds the mobile plugin and the terminal surface in the bundle', () => {
		const modules = eagerImports();
		expect(modules.has('init_plugin')).toBe(true);
		expect(modules.has('init_terminalSurface')).toBe(true);
		// The surface does start the renderer once it is required.
		expect(closure('init_terminalSurface').has('init_xtermJs')).toBe(true);
	});

	it('starts neither the terminal surface nor the xterm.js renderer', () => {
		const eager = closure('init_plugin');
		expect(eager.has('init_lazyTerminal')).toBe(true);
		expect(eager.has('init_terminalSurface')).toBe(false);
		expect(eager.has('init_xtermJs')).toBe(false);
		expect(eager.has('init_paneTerminal')).toBe(false);
		expect(bundle).toContain('init_terminalSurface(), __toCommonJS(terminalSurface_exports)');
	});

	it('installs dictation into notes but starts none of its editor code (#204)', () => {
		const eager = closure('init_plugin');
		expect(eager.has('init_noteDictation')).toBe(true);
		expect(eager.has('init_noteEditor')).toBe(false);
		expect(eager.has('init_noteLanding')).toBe(false);
		expect(bundle).toContain('init_noteEditor(), __toCommonJS(noteEditor_exports)');
	});
});

describe('the ghostty-web transform', () => {
	it('refuses a module that does not inline exactly one wasm data URL', () => {
		expect(() => rewriteGhosttyWeb('const a = 1;')).toThrow(
			/expected exactly 1 embedded wasm data URL, found 0/,
		);
	});
});
