#!/usr/bin/env node
/**
 * What Gjetr costs inside a real Obsidian: plugin load, a native view opening
 * on a large local transcript, and one emit on a turn with hundreds of tool
 * calls. Drives a headless Obsidian over CDP, as `npm run screenshots` does
 * (`../screenshots/cdp.mjs`), on a scratch vault with this checkout's build.
 *
 *   node scripts/bench/obsidian-bench.mjs [options]
 *
 *   --runs N          repetitions of each timed step (default 5)
 *   --sizes 1,10,50   synthetic transcript sizes in MB (default 1,10,50)
 *   --tools N         tool calls in the open turn of the emit suite (default 500)
 *   --only a,b        suites: load, open, emit (default all)
 *   --names           build without minified identifiers, so profiles name functions
 *   --profile         print the top functions of a CPU profile per suite
 *   --json FILE       also write every sample as JSON
 *
 * Needs Electron and Obsidian's app.asar (the paths the screenshot run
 * looks in) and `hc` with a running core. It starts only `oh-test-perf-obs-*`
 * terminals (`sleep`, labelled with a Claude session whose transcript is a
 * synthetic file, `./transcripts.mjs`), removes them by address, and makes
 * one scratch folder, `/tmp/oh-test-perf-obs-<pid>`, removed at the end, also
 * on Ctrl-C. It never starts, stops or restarts the hc server.
 *
 * What the numbers are:
 * - load: `enablePlugin` from call to resolve (read, evaluate, `onload`), and
 *   the bundle's evaluation alone: `main.js` compiled with `eval` and its top
 *   level run with `obsidian` stubbed, without constructing the plugin.
 *   Obsidian 1.15 loads a plugin through a script URL, which may hit V8's
 *   code cache; this compile does not.
 * - open: from `openTerminal(…, 'native')` to the first frame with a turn in
 *   it (first paint), and to the view settling (no change in turns or
 *   elements for a second); the longest main-thread task and the sum of long
 *   tasks in between; the view's element count once settled. Each open is
 *   cold: the session model is dropped between runs.
 * - emit: the native view's own listener on the session model, synchronous
 *   time per emit: a status-only emit (no turn changed), and one call and its
 *   result appended to the open turn (the tail's whole `onLines`, reduce and
 *   draw, and the listener alone).
 */

import esbuild from 'esbuild';
import { spawn } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, rmSync, writeFileSync, readFileSync, accessSync, constants } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { buildOptions } from '../../esbuild.config.mjs';
import { connectPage } from '../screenshots/cdp.mjs';
import { HcRpc } from '../screenshots/hc.mjs';
import { openToolTurn, writeTranscript } from './transcripts.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const CDP_PORT = 9351;
const RUNTIME_ID = 'bench-hc';
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const log = (message) => process.stdout.write(`${message}\n`);

function parseArgs(argv) {
	const out = { runs: 5, sizes: [1, 10, 50], tools: 500, only: null, names: false, profile: false, json: null };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		const value = () => argv[++i];
		if (arg === '--runs') out.runs = Math.max(1, Number(value()));
		else if (arg === '--sizes') out.sizes = value().split(',').map(Number).filter((n) => n > 0);
		else if (arg === '--tools') out.tools = Math.max(1, Number(value()));
		else if (arg === '--only') out.only = new Set(value().split(','));
		else if (arg === '--names') out.names = true;
		else if (arg === '--profile') out.profile = true;
		else if (arg === '--json') out.json = value();
		else if (arg === '-h' || arg === '--help') {
			log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0]);
			process.exit(0);
		} else throw new Error(`unknown argument ${arg}`);
	}
	return out;
}

const opts = parseArgs(process.argv.slice(2));
const want = (suite) => !opts.only || opts.only.has(suite);
const samples = {};
const record = (key, value) => (samples[key] ??= []).push(value);

// ---------------------------------------------------------------- stats ----

function stats(values) {
	const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
	if (!sorted.length) return null;
	const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1) + 0.5))];
	return { n: sorted.length, median: at(0.5), min: sorted[0], max: sorted.at(-1) };
}
const fmt = (n) => (n === null || n === undefined || !Number.isFinite(n) ? '-' : n >= 100 ? n.toFixed(0) : n.toFixed(1));
const cell = (values) => {
	const s = stats(values);
	return s ? `${fmt(s.median)} (${fmt(s.min)}-${fmt(s.max)})` : '-';
};
function table(title, head, rows) {
	log(`\n${title}\n`);
	log(`| ${head.join(' | ')} |`);
	log(`|${head.map(() => '---').join('|')}|`);
	for (const row of rows) log(`| ${row.join(' | ')} |`);
}

// ---------------------------------------------------------------- tools ----

function executable(file) {
	try {
		accessSync(file, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

function tools() {
	const electron = ['/usr/lib/electron43/electron', '/usr/lib/electron42/electron', '/usr/lib/electron39/electron'].find(executable);
	const asar = ['/usr/lib/obsidian/app.asar', '/opt/Obsidian/resources/app.asar'].find((file) => existsSync(file));
	const hc = [path.join(homedir(), '.local/bin/hc')].find(executable);
	const missing = Object.entries({ electron, 'Obsidian app.asar': asar, hc }).filter(([, file]) => !file).map(([name]) => name);
	if (missing.length) throw new Error(`not found: ${missing.join(', ')}`);
	return { electron, asar, hc };
}

// ------------------------------------------------------------- scratch -----

const WORK = `/tmp/oh-test-perf-obs-${process.pid}`;
const VAULT = path.join(WORK, 'vault');
const TRANSCRIPTS = path.join(WORK, 'transcripts');
const cleanup = { terminals: new Set(), obsidianPid: null, rpc: null };

async function makeVault() {
	const config = path.join(VAULT, '.obsidian');
	const plugin = path.join(config, 'plugins', 'gjetr');
	mkdirSync(plugin, { recursive: true });
	mkdirSync(TRANSCRIPTS, { recursive: true });
	writeFileSync(path.join(VAULT, 'Welcome.md'), '# Bench\n');
	// This checkout's sources, as `npm run build` would, or with names kept.
	const build = { ...buildOptions({ prod: true, outfile: path.join(plugin, 'main.js') }), logLevel: 'warning' };
	if (opts.names) Object.assign(build, { minify: false, minifyWhitespace: true, minifySyntax: true, minifyIdentifiers: false });
	await esbuild.build(build);
	for (const file of ['manifest.json', 'styles.css']) cpSync(path.join(ROOT, file), path.join(plugin, file));
	// Off at start, so the run's first enable is the plugin's first load.
	writeFileSync(path.join(config, 'community-plugins.json'), '[]\n');
	writeFileSync(path.join(config, 'core-plugins.json'), `${JSON.stringify(['file-explorer', 'command-palette'])}\n`);
	writeFileSync(
		path.join(plugin, 'data.json'),
		`${JSON.stringify(
			{
				runtimes: [{ id: RUNTIME_ID, name: 'Bench', kind: 'herdr-core', target: 'local', host: '', binary: '', socketPath: '', remoteVaultPath: '', workspace: '' }],
				activeRuntime: RUNTIME_ID,
				defaultView: 'native',
				terminalPlacement: 'tab',
			},
			null,
			'\t',
		)}\n`,
	);
}

/** A `sleep` terminal in the vault labelled as running a Claude session on `transcript`. */
async function sessionTerminal(rpc, name, transcript) {
	const result = await rpc.request('terminal.run', {
		argv: ['sleep', '86400'],
		cwd: VAULT,
		name,
		size: { cols: 100, rows: 30 },
		// Started as Claude, so the plugin lists it as an agent.
		labels: { 'obsidian-herdr.agent': 'claude' },
		no_parent: true,
		no_notify: true,
	});
	const address = result?.address ?? result?.terminal?.address;
	if (!address) throw new Error(`hc started ${name} without an address`);
	cleanup.terminals.add(address);
	let pid = null;
	for (let i = 0; i < 40 && !pid; i++) {
		const info = await rpc.request('terminal.get', { terminal: address });
		pid = info?.foreground?.pid ?? null;
		if (!pid) await sleep(250);
	}
	if (!pid) throw new Error(`${name} never reported a foreground pid`);
	const label = JSON.stringify({ v: 1, session: `oh-test-perf-${name}`, pid, transcript });
	await rpc.request('terminal.label', { terminal: address, labels: { 'obsidian-herdr.session': label } });
	return address;
}

async function startObsidian(tool) {
	const profile = path.join(WORK, 'obsidian');
	mkdirSync(profile, { recursive: true });
	writeFileSync(path.join(profile, 'obsidian.json'), JSON.stringify({ vaults: { benchvault0000001: { path: VAULT, ts: Date.now(), open: true } } }));
	const child = spawn(
		tool.electron,
		['--ozone-platform=headless', '--disable-gpu', `--user-data-dir=${profile}`, `--remote-debugging-port=${CDP_PORT}`, '--remote-allow-origins=*', tool.asar],
		{ stdio: ['ignore', 'ignore', 'ignore'], detached: true },
	);
	child.unref();
	cleanup.obsidianPid = child.pid;
	const page = await connectPage(CDP_PORT);
	await page.until('typeof app !== "undefined" && app.workspace?.layoutReady', 'Obsidian to open the vault', 60_000);
	await page.call('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false });
	return page;
}

async function finish() {
	const rpc = cleanup.rpc;
	if (cleanup.obsidianPid) {
		for (const signal of ['SIGTERM', 'SIGKILL']) {
			try {
				process.kill(-cleanup.obsidianPid, signal);
			} catch {
				// Gone.
			}
			await sleep(1000);
		}
		cleanup.obsidianPid = null;
	}
	if (rpc) {
		for (const address of cleanup.terminals) {
			await rpc.request('terminal.kill', { terminal: address }).catch(() => undefined);
			await rpc.request('terminal.rm', { terminal: address }).catch(() => undefined);
		}
		cleanup.terminals.clear();
		rpc.dispose();
		cleanup.rpc = null;
	}
	rmSync(WORK, { recursive: true, force: true });
}

process.on('SIGINT', () => {
	void finish().finally(() => process.exit(130));
});

// -------------------------------------------------------------- profile ----

/** The top functions of a CDP profile by self time, and by total time for module inits. */
function summariseProfile(profile, top = 15) {
	const byId = new Map(profile.nodes.map((node) => [node.id, node]));
	const self = new Map();
	const counts = new Map();
	for (const id of profile.samples) counts.set(id, (counts.get(id) ?? 0) + 1);
	const interval = (profile.endTime - profile.startTime) / Math.max(1, profile.samples.length) / 1000;
	const key = (node) => {
		const f = node.callFrame;
		const file = f.url ? f.url.split('/').pop() : '';
		return `${f.functionName || '(anonymous)'} ${file}:${f.lineNumber + 1}`;
	};
	for (const [id, n] of counts) {
		const node = byId.get(id);
		const k = key(node);
		self.set(k, (self.get(k) ?? 0) + n * interval);
	}
	// Total time of the bundle's module wrappers: esbuild names each after its
	// path (`src/x.ts`, `node_modules/y/z.js`), or `init_x`/`require_x`.
	const isModule = (name) => /^(init|require)_/.test(name) || /^(src|node_modules)\/.*\.[cm]?[jt]s$/.test(name);
	const parent = new Map();
	for (const node of profile.nodes) for (const child of node.children ?? []) parent.set(child, node.id);
	const total = new Map();
	for (const [id, n] of counts) {
		const seen = new Set();
		for (let at = id; at !== undefined; at = parent.get(at)) {
			const name = byId.get(at).callFrame.functionName;
			if (!isModule(name) || seen.has(name)) continue;
			seen.add(name);
			total.set(name, (total.get(name) ?? 0) + n * interval);
		}
	}
	const sort = (map) => [...map].sort((a, b) => b[1] - a[1]).slice(0, top);
	return { self: sort(self), modules: sort(total) };
}

async function profiled(page, label, run) {
	if (!opts.profile) return run();
	await page.call('Profiler.enable');
	await page.call('Profiler.setSamplingInterval', { interval: 100 });
	await page.call('Profiler.start');
	const result = await run();
	const { profile } = await page.call('Profiler.stop');
	const summary = summariseProfile(profile);
	table(`Profile: ${label}, self time (ms)`, ['function', 'ms'], summary.self.map(([k, v]) => [k, fmt(v)]));
	if (summary.modules.length) table(`Profile: ${label}, module evaluation, total (ms)`, ['module', 'ms'], summary.modules.map(([k, v]) => [k, fmt(v)]));
	return result;
}

// ------------------------------------------------------------- in page -----

/** Long tasks are watched for the whole run; each step reads the ones in its window. */
const INSTALL = `(() => {
	if (window.__bench) return true;
	const tasks = [];
	new PerformanceObserver((list) => {
		for (const e of list.getEntries()) tasks.push({ start: e.startTime, end: e.startTime + e.duration, duration: e.duration });
	}).observe({ type: 'longtask', buffered: true });
	const frame = () => new Promise((done) => requestAnimationFrame(() => done(performance.now())));
	window.__bench = {
		tasks,
		frame,
		within(from, to) {
			const hit = tasks.filter((t) => t.end > from && t.start < to);
			return { longest: hit.reduce((m, t) => Math.max(m, t.duration), 0), sum: hit.reduce((s, t) => s + t.duration, 0), count: hit.length };
		},
		/** Drops every held session model now, rather than after the release grace. */
		dropModels() {
			const reg = app.plugins.plugins.gjetr?.sessionModels;
			if (!reg) return;
			for (const [key, entry] of [...reg.models]) {
				if (entry.holders > 0) continue;
				if (entry.grace !== null && entry.grace !== undefined) reg.timers().clear(entry.grace);
				reg.drop(key, entry);
			}
		},
		closeViews() {
			for (const leaf of app.workspace.getLeavesOfType('herdr-terminal')) leaf.detach();
		},
	};
	return true;
})()`;

const LOAD_ONCE = `(async () => {
	await new Promise((done) => setTimeout(done, 300));
	const t0 = performance.now();
	await app.plugins.enablePlugin('gjetr');
	const t1 = performance.now();
	await new Promise((done) => setTimeout(done, 1500));
	return { enable: t1 - t0, tasks: __bench.within(t0, t1 + 1500) };
})()`;

const EVAL_ONCE = `(async () => {
	const code = await app.vault.adapter.read(app.vault.configDir + '/plugins/gjetr/main.js');
	const t0 = performance.now();
	const fn = window.eval('(function anonymous(require,module,exports){' + code + '\\n})');
	const t1 = performance.now();
	// Obsidian's own module is not reachable from the page; a stub stands in,
	// which is enough to run the top level (class definitions, the lazy halves).
	const platform = { isDesktop: true, isDesktopApp: true, isMobile: false, isMobileApp: false, isLinux: true };
	const obsidian = new Proxy({ Platform: platform }, { get: (target, key) => (key === '__esModule' ? undefined : (target[key] ??= function () {})) });
	const req = (id) => (id === 'obsidian' ? obsidian : window.require(id));
	const m = { exports: {} };
	fn(req, m, m.exports);
	const t2 = performance.now();
	return { compile: t1 - t0, run: t2 - t1, bytes: code.length };
})()`;

function openExpr(address, lines) {
	return `(async () => {
		const plugin = app.plugins.plugins.gjetr;
		__bench.closeViews();
		__bench.dropModels();
		await __bench.frame();
		await new Promise((done) => setTimeout(done, 200));
		const t0 = performance.now();
		let viewOpen = null;
		const opened = plugin.terminals.open(${JSON.stringify(address)}, { view: 'native' }).then(() => {
			viewOpen = performance.now();
		});
		// When the model has the file's lines, polled between frames too.
		let read = null;
		const poll = setInterval(() => {
			const held = [...plugin.sessionModels.models.values()][0]?.model;
			if (read === null && held?.loaded) read = performance.now();
		}, 2);
		let first = null;
		let newest = null;
		let terminal = 0;
		let last = { turns: -1, nodes: -1 };
		let stableSince = null;
		let settled = null;
		const root = () => document.querySelector('.herdr-native-view');
		for (;;) {
			const now = await __bench.frame();
			const view = root();
			const turns = view ? view.querySelectorAll('.herdr-native-turn').length : 0;
			const nodes = view ? view.querySelectorAll('*').length : 0;
			if (first === null && turns > 0) first = now;
			// A terminal drawn in the tab on the way to the native view.
			if (document.querySelector('.herdr-terminal-host canvas, .herdr-terminal-host .xterm')) terminal++;
			// The file's last line read and drawn: the newest turn is on screen.
			const held = [...plugin.sessionModels.models.values()][0]?.model;
			// The transcript's reader: the model's conversation, or the model itself before it had one.
			const reader = held?.conversation ?? held;
			if (newest === null && turns > 0 && (reader?.linesRead ?? 0) >= ${lines}) newest = now;
			if (turns !== last.turns || nodes !== last.nodes) {
				last = { turns, nodes };
				stableSince = now;
			} else if (turns > 0 && now - stableSince > 1000) {
				settled = stableSince;
				break;
			}
			if (now - t0 > 90000) break;
		}
		await opened;
		clearInterval(poll);
		const tasks = __bench.within(t0, settled ?? performance.now());
		const model = [...plugin.sessionModels.models.values()][0]?.model;
		return {
			first: first === null ? null : first - t0,
			newest: newest === null ? null : newest - t0,
			terminalFrames: terminal,
			viewOpen: viewOpen === null ? null : viewOpen - t0,
			read: read === null ? null : read - t0,
			settled: settled === null ? null : settled - t0,
			longest: tasks.longest,
			blocked: tasks.sum,
			turns: last.turns,
			nodes: last.nodes,
			earlier: model ? (model.state.window?.earlier?.length ?? null) : null,
			linesRead: (model?.conversation ?? model)?.linesRead ?? null,
		};
	})()`;
}

/** Wraps the open model's listeners and its tail's `onLines` so each emit is timed in page. */
const WRAP = `(() => {
	const model = [...app.plugins.plugins.gjetr.sessionModels.models.values()][0].model;
	const timings = { listener: [], lines: [] };
	const listeners = [...model.listeners];
	model.listeners.clear();
	for (const listener of listeners) {
		model.listeners.add((change) => {
			const t = performance.now();
			listener(change);
			timings.listener.push(performance.now() - t);
		});
	}
	// The tail delivers to the model's conversation, or to the model before it had one.
	const reader = model.conversation ?? model;
	const onLines = reader.onLines.bind(reader);
	reader.onLines = (...args) => {
		const t = performance.now();
		onLines(...args);
		timings.lines.push(performance.now() - t);
	};
	window.__emit = { model, timings };
	return model.state.turns.at(-1)?.entries.length ?? 0;
})()`;

const STATUS_EMIT = `(async () => {
	const { model, timings } = window.__emit;
	await __bench.frame();
	const before = timings.listener.length;
	model.emit({ changedTurnIds: [], reset: false });
	const listener = timings.listener.slice(before).reduce((a, b) => a + b, 0);
	const t = performance.now();
	await __bench.frame();
	return { listener, frame: performance.now() - t };
})()`;

// ---------------------------------------------------------------- suites ---

async function loadSuite(page) {
	const enable = [];
	const longest = [];
	const compile = [];
	const run = [];
	let bytes = 0;
	for (let i = 0; i < opts.runs; i++) {
		await page.eval(`(async () => { await app.plugins.disablePlugin('gjetr'); return true; })()`);
		await sleep(1500);
		const once = i === 0 ? await profiled(page, 'plugin enable', () => page.eval(LOAD_ONCE)) : await page.eval(LOAD_ONCE);
		enable.push(once.enable);
		longest.push(once.tasks.longest);
	}
	for (let i = 0; i < opts.runs; i++) {
		const once = i === 0 ? await profiled(page, 'bundle evaluation', () => page.eval(EVAL_ONCE)) : await page.eval(EVAL_ONCE);
		compile.push(once.compile);
		run.push(once.run);
		bytes = once.bytes;
	}
	samples.load = { enable, longest, compile, run, bytes };
	table(`Plugin load (ms, median (min-max) of ${opts.runs}); main.js ${(bytes / 1e6).toFixed(2)} MB`, ['step', 'ms'], [
		['enablePlugin: read, evaluate, onload', cell(enable)],
		['longest task during it (+1.5 s)', cell(longest)],
		['bundle: compile', cell(compile)],
		['bundle: evaluate top level', cell(run)],
	]);
}

async function waitInScope(page, address) {
	try {
		await page.until(
			`(() => { const p = app.plugins.plugins.gjetr; return !!p?.listRuntime?.scope?.get(${JSON.stringify(address)}); })()`,
			`${address} in the plugin's scope`,
			30_000,
		);
	} catch (error) {
		const seen = await page.eval(`(() => {
			const s = app.plugins.plugins.gjetr?.listRuntime?.scope;
			return { scope: s?.constructor?.name ?? null, workspace: s?.workspaceId ?? null, rows: s?.rows ? [...s.rows.keys()] : null, status: document.querySelector('.status-bar')?.innerText ?? '' };
		})()`);
		throw new Error(`${error.message}: ${JSON.stringify(seen)}`);
	}
}

async function openSuite(page, rpc) {
	const rows = [];
	for (const size of opts.sizes) {
		const file = path.join(TRANSCRIPTS, `session-${size}mb.jsonl`);
		const written = writeTranscript(file, size * 1024 * 1024, size);
		const address = await sessionTerminal(rpc, `oh-test-perf-obs-${process.pid % 1000}-${size}mb`, file);
		await waitInScope(page, address);
		const runs = [];
		for (let i = 0; i < opts.runs; i++) {
			const expr = openExpr(address, written.lines);
			const once = i === opts.runs - 1 ? await profiled(page, `native open, ${size} MB (the last run)`, () => page.eval(expr)) : await page.eval(expr);
			runs.push(once);
		}
		record(`open.${size}`, runs);
		const col = (k) => cell(runs.map((r) => r[k] ?? NaN));
		rows.push([`${size} MB, ${written.lines} lines`, col('viewOpen'), col('read'), col('first'), col('newest'), col('settled'), col('longest'), col('blocked'), col('nodes'), col('turns'), col('terminalFrames')]);
		await page.eval('(__bench.closeViews(), __bench.dropModels(), true)');
	}
	table(`Native view open on a local transcript (ms, median (min-max) of ${opts.runs})`, [
		'transcript',
		'tab open',
		'lines read',
		'first paint',
		'newest turn drawn',
		'settled',
		'longest task',
		'long tasks, sum',
		'elements',
		'turns drawn',
		'frames with a terminal',
	], rows);
}

async function emitSuite(page, rpc) {
	const file = path.join(TRANSCRIPTS, `tools-${opts.tools}.jsonl`);
	const turn = openToolTurn(opts.tools);
	writeFileSync(file, turn.text);
	const address = await sessionTerminal(rpc, `oh-test-perf-obs-${process.pid % 1000}-tools`, file);
	await waitInScope(page, address);
	const opened = await page.eval(openExpr(address, turn.text.split('\n').length - 1));
	// Opened at its end, the view holds part of the turn: load it whole.
	await page.eval(`(() => { [...app.plugins.plugins.gjetr.sessionModels.models.values()][0].model.loadEarlier(); return true; })()`);
	await page.until(
		`(() => { const m = [...app.plugins.plugins.gjetr.sessionModels.models.values()][0].model; return !m.loadingEarlier && m.state.turns.at(-1)?.prompt !== ''; })()`,
		'the whole turn',
		30_000,
	);
	await sleep(1000);
	const entries = await page.eval(WRAP);
	const status = [];
	const frames = [];
	for (let i = 0; i < Math.max(opts.runs, 10); i++) {
		const once = i === 0 ? await profiled(page, 'status-only emit', () => page.eval(STATUS_EMIT)) : await page.eval(STATUS_EMIT);
		status.push(once.listener);
		frames.push(once.frame);
	}
	const lineTotal = [];
	const lineListener = [];
	for (let i = 0; i < Math.max(opts.runs, 10); i++) {
		const before = await page.eval('window.__emit.timings.lines.length');
		const listenersBefore = await page.eval('window.__emit.timings.listener.length');
		const append = async () => {
			appendFileSync(file, turn.more());
			await page.until(`window.__emit.timings.lines.length > ${before}`, 'the appended lines', 10_000);
			await sleep(200);
		};
		if (i === 1) await profiled(page, 'one call + result appended', append);
		else await append();
		const t = await page.eval(`(() => {
			const { timings } = window.__emit;
			return { lines: timings.lines.slice(${before}).reduce((a, b) => a + b, 0), listener: timings.listener.slice(${listenersBefore}).reduce((a, b) => a + b, 0) };
		})()`);
		lineTotal.push(t.lines);
		lineListener.push(t.listener);
	}
	samples.emit = { opened, entries, status, frames, lineTotal, lineListener };
	table(`One emit on a turn with ${opts.tools} tool calls (${entries} entries; ms, median (min-max))`, ['emit', 'ms'], [
		['open: first paint / settled', `${fmt(opened.first)} / ${fmt(opened.settled)}`],
		['status only: the view\'s listener', cell(status)],
		['status only: to the next frame after it', cell(frames)],
		['one call + result appended: onLines (reduce + emit)', cell(lineTotal)],
		['one call + result appended: the view\'s listener', cell(lineListener)],
	]);
	await page.eval('(__bench.closeViews(), __bench.dropModels(), true)');
}

// ------------------------------------------------------------------ main ---

async function main() {
	const tool = tools();
	rmSync(WORK, { recursive: true, force: true });
	mkdirSync(WORK, { recursive: true });
	log(`Building into ${VAULT}${opts.names ? ' (identifiers kept)' : ''}…`);
	await makeVault();
	const rpc = new HcRpc(tool.hc);
	cleanup.rpc = rpc;
	await rpc.request('terminal.list', {});
	log('Starting Obsidian…');
	const page = await startObsidian(tool);
	await page.eval(`(async () => {
		document.querySelectorAll('.modal-close-button').forEach((button) => button.click());
		await app.plugins.setEnable(true);
		return true;
	})()`);
	await page.eval(INSTALL);
	// The first load of the session, as Obsidian's start does it (the file cold).
	const first = await page.eval(`(async () => {
		const t0 = performance.now();
		await app.plugins.enablePluginAndSave('gjetr');
		return performance.now() - t0;
	})()`);
	await page.until('!!app.plugins.plugins.gjetr', 'Gjetr to load');
	log(`First enable in this Obsidian: ${fmt(first)} ms`);
	record('load.first', first);
	if (want('load')) await loadSuite(page);
	await page.until('!!app.plugins.plugins.gjetr?.listRuntime?.scope', 'Gjetr to connect', 30_000);
	if (want('open')) await openSuite(page, rpc);
	if (want('emit')) await emitSuite(page, rpc);
	if (opts.json) writeFileSync(opts.json, `${JSON.stringify(samples, null, '\t')}\n`);
	page.close();
}

try {
	await main();
} catch (error) {
	process.stderr.write(`${error?.stack ?? error}\n`);
	process.exitCode = 1;
} finally {
	await finish();
}
