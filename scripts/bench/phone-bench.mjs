#!/usr/bin/env node
/**
 * The phone rig: Gjetr on a real Android phone, plugged into a Mac by USB,
 * driven from here over ssh to the Mac, adb, and the Obsidian WebView's
 * DevTools socket. Measures what a person meets when Obsidian comes forward,
 * and installs or restores a build. How-to and the baseline: the vault docs
 * root, `findings/phone-rig.md`.
 *
 *   node scripts/bench/phone-bench.mjs [bench] [options]   measure, print a table
 *   node scripts/bench/phone-bench.mjs keepalive start|stop|status
 *   node scripts/bench/phone-bench.mjs status               device, versions, link, plugin
 *   node scripts/bench/phone-bench.mjs eval '<js>'          evaluate in Obsidian's page
 *   node scripts/bench/phone-bench.mjs shot FILE.png        screenshot to this machine
 *   node scripts/bench/phone-bench.mjs reload               disable and enable the plugin
 *   node scripts/bench/phone-bench.mjs install DIR          push DIR's main.js, manifest.json, styles.css; reload
 *   node scripts/bench/phone-bench.mjs restore [MACDIR]     push the backup taken on the Mac; reload
 *   node scripts/bench/phone-bench.mjs q11                  does IndexedDB survive an app kill?
 *   node scripts/bench/phone-bench.mjs kept                 the plugin's kept turns across kills, and the write on hidden
 *   node scripts/bench/phone-bench.mjs page FILE.js         evaluate the expression in FILE in Obsidian's page
 *
 * Options:
 *   --mac TARGET      ssh target of the Mac the phone is plugged into
 *                     (default lasse@100.104.237.20; `local` when run on the Mac)
 *   --serial S        adb serial (default: the only device attached)
 *   --runs N          runs of each scenario (default 5; long background: ceil(N/2))
 *   --only a,b        scenarios: short, long, cold, open, terminal (default all);
 *                     deferred (with cold): after each cold start, open --other,
 *                     whose tab Obsidian restored but has not loaded
 *   --short S         seconds in the background for a short return (default 5)
 *   --long S          seconds for a long return (default 70)
 *   --session PANE    the session open on screen (default: the one shown now)
 *   --other PANE      the session to open and come back from (default: another
 *                     agent in the list with turns)
 *   --json FILE       every mark of every run (default ~/scratch/ohperf/phone-<time>.json)
 *   --port N          local port for the DevTools tunnel (default 19333; 9333 on the Mac)
 *
 * Timestamps are taken on the phone (`date` in adb shell and Date.now() in
 * the page share its clock), so ssh and tunnel latency do not enter them.
 * The page is observed, not changed: listeners on the plugin's connection
 * and a wrapper around its `file.read` calls, gone on the next reload, and a
 * requestAnimationFrame sampler of what the visible tab shows.
 *
 * What it touches: the foreground app (home key, `am start`, `am
 * force-stop md.obsidian` for cold starts), which session tab is visible (it
 * puts the starting one back), and nothing in the plugin's settings. While
 * it runs it creates ~/gjetr-rig/pause-foreground on the Mac so the
 * keep-alive's foreground watchdog does not fight it.
 */

import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import net from 'node:net';

const PKG = 'md.obsidian';
const ACTIVITY = 'md.obsidian/.MainActivity';
const RIG_DIR = '~/gjetr-rig'; // on the Mac
const PLUGIN_FILES = ['main.js', 'manifest.json', 'styles.css'];

// ----------------------------------------------------------------- args ----

function parseArgs(argv) {
	const opts = {
		cmd: 'bench',
		rest: [],
		mac: 'lasse@100.104.237.20',
		serial: '',
		runs: 5,
		only: ['short', 'long', 'cold', 'open', 'terminal'],
		short: 5,
		long: 70,
		session: '',
		other: '',
		json: '',
		port: 19333,
		macPort: 9333,
	};
	const args = [...argv];
	const positional = [];
	while (args.length) {
		const a = args.shift();
		const val = () => {
			if (!args.length) throw new Error(`${a} needs a value`);
			return args.shift();
		};
		if (a === '--mac') opts.mac = val();
		else if (a === '--serial') opts.serial = val();
		else if (a === '--runs') opts.runs = Number(val());
		else if (a === '--only') opts.only = val().split(',').map((s) => s.trim()).filter(Boolean);
		else if (a === '--short') opts.short = Number(val());
		else if (a === '--long') opts.long = Number(val());
		else if (a === '--session') opts.session = val();
		else if (a === '--other') opts.other = val();
		else if (a === '--json') opts.json = val();
		else if (a === '--port') opts.port = Number(val());
		else if (a === '-h' || a === '--help') {
			console.log(readFileSync(new URL(import.meta.url), 'utf8').split('*/')[0]);
			process.exit(0);
		} else positional.push(a);
	}
	if (positional.length) {
		opts.cmd = positional[0];
		opts.rest = positional.slice(1);
	}
	if (opts.mac === 'local') opts.port = opts.macPort;
	return opts;
}

const opts = parseArgs(process.argv.slice(2));
const local = opts.mac === 'local';
const controlPath = join(tmpdir(), `gjetr-phone-bench-${process.getuid?.() ?? 'u'}-%C`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// -------------------------------------------------------- shell on the Mac ----

/** Single-quotes `s` for a POSIX shell (zsh on the Mac, mksh on the phone). */
function q(s) {
	return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

/** Runs `cmd` in a shell on the Mac (or here with --mac local). Resolves stdout; rejects on non-zero. */
function mac(cmd, { timeout = 120_000, allowFail = false, input = null } = {}) {
	const full = `export PATH=/opt/homebrew/bin:$PATH; ${cmd}`;
	const [bin, argv] = local
		? ['/bin/sh', ['-c', full]]
		: [
				'ssh',
				[
					'-o', 'ControlMaster=auto',
					'-o', `ControlPath=${controlPath}`,
					'-o', 'ControlPersist=300',
					'-o', 'ConnectTimeout=15',
					'-o', 'ServerAliveInterval=15',
					opts.mac,
					full,
				],
			];
	return new Promise((resolveP, reject) => {
		const child = spawn(bin, argv, { stdio: [input === null ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
		let out = '';
		let err = '';
		child.stdout.on('data', (d) => (out += d));
		child.stderr.on('data', (d) => (err += d));
		if (input !== null) child.stdin.end(input);
		const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
		child.on('close', (code) => {
			clearTimeout(timer);
			if (code === 0 || allowFail) resolveP(out);
			else reject(new Error(`on the Mac: ${cmd}\nexit ${code}: ${err.trim() || out.trim()}`));
		});
	});
}

let serial = opts.serial;
const adb = (args, o) => mac(`adb -s ${q(serial)} ${args} </dev/null`, o);
const phone = (cmd, o) => adb(`shell ${q(cmd)}`, o);
/** The phone's clock in ms, read on the phone. */
const phoneNow = async () => Number((await phone('date +%s%3N')).trim());

async function pickSerial() {
	if (serial) return serial;
	const out = await mac('adb devices');
	const devices = out
		.split('\n')
		.slice(1)
		.map((l) => l.trim().split(/\s+/))
		.filter((p) => p[1] === 'device')
		.map((p) => p[0]);
	if (devices.length !== 1) throw new Error(`expected one adb device, found ${devices.length}: ${out.trim()}`);
	serial = devices[0];
	return serial;
}

// ------------------------------------------------------------- DevTools ----

let tunnel = null;

async function portOpen(port) {
	return new Promise((r) => {
		const s = net.connect(port, '127.0.0.1');
		s.once('connect', () => (s.destroy(), r(true)));
		s.once('error', () => r(false));
	});
}

async function ensureTunnel() {
	if (local || tunnel) return;
	if (await portOpen(opts.port)) {
		// Someone else's tunnel (or ours from before) on the port: use it if it answers as DevTools.
		tunnel = 'external';
		return;
	}
	tunnel = spawn(
		'ssh',
		['-N', '-o', 'ExitOnForwardFailure=yes', '-o', `ControlPath=none`, '-L', `${opts.port}:127.0.0.1:${opts.macPort}`, opts.mac],
		{ stdio: 'ignore' },
	);
	for (let i = 0; i < 50 && !(await portOpen(opts.port)); i++) await sleep(200);
}

function closeTunnel() {
	if (tunnel && tunnel !== 'external') tunnel.kill();
	tunnel = null;
}

async function obsidianPid() {
	return (await phone(`pidof ${PKG}`, { allowFail: true })).trim().split(/\s+/)[0] || '';
}

/** Forwards the Mac's port to the WebView's DevTools socket of the running Obsidian; waits for it. */
async function forwardDevtools(timeoutMs = 30_000) {
	const end = Date.now() + timeoutMs;
	for (;;) {
		const pid = await obsidianPid();
		if (pid) {
			const unix = await phone(`grep -a webview_devtools_remote_${pid} /proc/net/unix`, { allowFail: true });
			if (unix.includes(`webview_devtools_remote_${pid}`)) {
				await adb(`forward tcp:${opts.macPort} localabstract:webview_devtools_remote_${pid}`);
				return pid;
			}
		}
		if (Date.now() > end) throw new Error('Obsidian WebView DevTools socket did not appear (is Obsidian running?)');
		await sleep(50);
	}
}

class Cdp {
	static async attach(timeoutMs = 30_000) {
		await ensureTunnel();
		const end = Date.now() + timeoutMs;
		let lastError = null;
		while (Date.now() < end) {
			try {
				const list = await (await fetch(`http://127.0.0.1:${opts.port}/json`)).json();
				const page = list.find((t) => t.type === 'page' && String(t.url).startsWith('http://localhost'));
				if (page) {
					const cdp = new Cdp(page.webSocketDebuggerUrl.replace(/:\d+\//, `:${opts.port}/`));
					await cdp.opened;
					return cdp;
				}
			} catch (e) {
				lastError = e;
			}
			await sleep(50);
		}
		throw new Error(`no Obsidian page on DevTools: ${lastError?.message ?? 'none listed'}`);
	}

	constructor(url) {
		this.id = 0;
		this.pending = new Map();
		this.ws = new WebSocket(url);
		this.opened = new Promise((res, rej) => {
			this.ws.addEventListener('open', res, { once: true });
			this.ws.addEventListener('error', () => rej(new Error('DevTools socket error')), { once: true });
		});
		this.ws.addEventListener('message', (e) => {
			const m = JSON.parse(e.data);
			const p = this.pending.get(m.id);
			if (!p) return;
			this.pending.delete(m.id);
			if (m.error) p.reject(new Error(m.error.message));
			else p.resolve(m.result);
		});
		this.ws.addEventListener('close', () => {
			for (const p of this.pending.values()) p.reject(new Error('DevTools socket closed'));
			this.pending.clear();
		});
	}

	send(method, params = {}, timeoutMs = 60_000) {
		const id = ++this.id;
		if (this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('DevTools socket not open'));
		return new Promise((resolveP, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`DevTools ${method} timed out`));
			}, timeoutMs);
			const done = (fn) => (v) => (clearTimeout(timer), fn(v));
			this.pending.set(id, { resolve: done(resolveP), reject: done(reject) });
			this.ws.send(JSON.stringify({ id, method, params }));
		});
	}

	/** Evaluates `expr` in the page (promises awaited) and returns its value. */
	async eval(expr) {
		const r = await this.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
		if (r.exceptionDetails) {
			const d = r.exceptionDetails;
			throw new Error(`in page: ${d.exception?.description ?? d.text}`);
		}
		return r.result?.value;
	}

	close() {
		try {
			this.ws.close();
		} catch {
			/* closed */
		}
	}
}

// ------------------------------------------------------ the page observer ----

/**
 * Runs in Obsidian's page. Installs `window.__gjetrRig` once: marks with the
 * phone's Date.now(), from visibility changes, the connection's client
 * events, `file.read` calls, and a requestAnimationFrame sampler of what the
 * visible session tab shows. `__gjetrRig.remove()` takes it all out again.
 */
function rigInstall() {
	const w = window;
	if (w.__gjetrRig) return 'present';
	const rig = { marks: [], seq: 0, until: 0, looping: false, lastSig: '', undo: [] };
	w.__gjetrRig = rig;
	const mark = (name, data) => rig.marks.push(data === undefined ? { name, t: Date.now() } : { name, t: Date.now(), data });
	rig.mark = mark;
	const plugin = () => w.app?.plugins?.plugins?.gjetr;
	const onVis = () => {
		mark(document.visibilityState);
		if (document.visibilityState === 'visible') requestAnimationFrame(() => mark('frame'));
	};
	document.addEventListener('visibilitychange', onVis);
	rig.undo.push(() => document.removeEventListener('visibilitychange', onVis));
	rig.hooked = new WeakSet();
	rig.hook = () => {
		const client = plugin()?.connection?.client;
		if (!client || rig.hooked.has(client) || typeof client.on !== 'function') return;
		rig.hooked.add(client);
		const offs = [
			client.on('connected', () => mark('connected')),
			client.on('disconnected', () => mark('disconnected')),
			client.on('snapshot', (_seq, terminals) => mark('snapshot', { n: terminals?.length ?? 0 })),
		];
		const request = client.request;
		client.request = function (method, params) {
			const p = request.call(this, method, params);
			if (method === 'file.read') {
				const id = ++rig.seq;
				const file = String(params?.path ?? '').split('/').pop();
				mark('read>', { id, file, offset: params?.offset, limit: params?.limit });
				p.then(
					(r) => mark('read<', { id, file, lines: r?.lines, last: r?.last, bytes: r?.text?.length }),
					(e) => mark('read!', { id, file, error: String(e?.message ?? e) }),
				);
			}
			return p;
		};
		const checkAlive = client.checkAlive;
		client.checkAlive = async function (ms) {
			mark('check>');
			try {
				return await checkAlive.call(this, ms);
			} finally {
				mark('check<', { state: this.state });
			}
		};
		rig.undo.push(() => {
			for (const off of offs) off?.();
			delete client.request;
			delete client.checkAlive;
		});
	};
	const visible = (el) => !!el && el.offsetParent !== null;
	rig.leaf = () =>
		w.app?.workspace?.getLeavesOfType?.('herdr-mobile-session').find((l) => visible(l.view?.contentEl)) ?? null;
	rig.transcript = (pane) => {
		const scope = plugin()?.connection?.scope;
		const t = scope?.terminals?.().find((x) => x.address === pane);
		try {
			return String(JSON.parse(t?.labels?.['obsidian-herdr.session'] ?? '{}').transcript ?? '').split('/').pop();
		} catch {
			return '';
		}
	};
	rig.screen = () => {
		const c = plugin()?.connection;
		const leaf = rig.leaf();
		const el = leaf?.view?.contentEl;
		const st = leaf?.getViewState().state ?? {};
		const turns = el ? el.querySelectorAll('.herdr-native-turn') : [];
		const empty = el ? [...el.querySelectorAll('.herdr-native-empty, .herdr-mobile-session-empty')].find(visible) : null;
		const status = el ? [...el.querySelectorAll('.herdr-mobile-native-status, .herdr-mobile-terminal-status')].find(visible) : null;
		const rows = el?.querySelector('.herdr-mobile-terminal-host .xterm-rows');
		// What the agent list would show now: last time's rows, the live ones, or none.
		let list = '';
		try {
			const m = plugin()?.model?.();
			if (m) list = `${m.cached ? 'cached' : m.connected ? 'live' : 'none'}:${m.agents.length}`;
		} catch {
			list = 'error';
		}
		return {
			ready: !!w.app?.workspace?.layoutReady,
			conn: c?.state ?? 'none',
			agents: c ? c.agents().length : -1,
			pane: st.paneId ?? null,
			surface: st.surface ?? null,
			turns: turns.length,
			lastTurn: turns.length ? turns[turns.length - 1].textContent.length : 0,
			empty: (empty?.textContent ?? '').slice(0, 50),
			status: (status?.textContent ?? '').slice(0, 70),
			term: (rows?.textContent ?? '').trim().length,
			// Painted from what the phone kept, not yet confirmed by the host.
			stale: !!el?.querySelector('.herdr-mobile-native-stale'),
			list,
		};
	};
	rig.watch = (ms) => {
		rig.until = Math.max(rig.until, Date.now() + ms);
		if (rig.looping) return;
		rig.looping = true;
		const tick = () => {
			rig.hook();
			const s = rig.screen();
			// How long one file call through Obsidian's adapter takes right now:
			// the plugin reads its data.json this way before it dials.
			if (s.ready && !rig.fsProbed) {
				rig.fsProbed = true;
				mark('fs>');
				w.app.vault.adapter
					.stat(w.app.plugins.getPluginFolder() + '/gjetr/data.json')
					.then(() => mark('fs<'), () => mark('fs<', { error: true }));
			}
			const sig = JSON.stringify(s);
			if (sig !== rig.lastSig) {
				rig.lastSig = sig;
				mark('screen', s);
			}
			if (Date.now() < rig.until) requestAnimationFrame(tick);
			else rig.looping = false;
		};
		requestAnimationFrame(tick);
	};
	rig.take = (since) => rig.marks.filter((m) => m.t >= since);
	rig.clear = () => {
		rig.marks = [];
		rig.lastSig = '';
	};
	rig.remove = () => {
		rig.until = 0;
		for (const f of rig.undo.splice(0)) f();
		delete w.__gjetrRig;
	};
	rig.hook();
	mark('installed', rig.screen());
	return 'installed';
}

const RIG = `(${rigInstall.toString()})()`;

// ---------------------------------------------------------- the device ----

async function foreground() {
	await phone('input keyevent KEYCODE_WAKEUP');
	await phone(`am start -n ${ACTIVITY}`);
}

async function focusedPackage() {
	const out = await phone('dumpsys window | grep -E "mCurrentFocus"', { allowFail: true });
	return /md\.obsidian/.test(out) ? PKG : out.trim();
}

async function linkInfo(cdp) {
	const conn = await phone('dumpsys connectivity | grep -E "NetworkAgentInfo\\{" ', { allowFail: true });
	const transports = [...conn.matchAll(/ni\{([A-Z_]+(?:\[[^\]]*\])?) CONNECTED/g)].map((m) => m[1]);
	const vpn = /VPN CONNECTED/.test(conn);
	let relayUrl = '';
	try {
		relayUrl = (await cdp.eval('app.plugins.plugins.gjetr?.connection?.options?.url ?? ""')) || '';
	} catch {
		/* no plugin */
	}
	let rtt = '';
	const host = relayUrl ? new URL(relayUrl).hostname : '';
	if (host) {
		const ping = await phone(`ping -c 6 -i 0.3 -W 2 ${host} | tail -1`, { allowFail: true });
		const m = ping.match(/= ([\d.]+)\/([\d.]+)\/([\d.]+)/);
		rtt = m ? `${m[1]}/${m[2]}/${m[3]} ms min/avg/max` : 'ping failed';
	}
	return { transports: [...new Set(transports.filter((t) => !t.startsWith('VPN')))], vpn, relayHost: host, rtt };
}

async function deviceInfo() {
	const get = async (p) => (await phone(`getprop ${p}`)).trim();
	const pkg = await phone(`dumpsys package ${PKG} | grep -m1 versionName`, { allowFail: true });
	const wv = await phone('dumpsys webviewupdate | grep -m1 "Current WebView package"', { allowFail: true });
	return {
		model: await get('ro.product.model'),
		android: await get('ro.build.version.release'),
		obsidian: pkg.split('=')[1]?.trim() ?? '?',
		webview: wv.match(/\(([^)]*)\)\s*$/)?.[1] ?? wv.trim(),
	};
}

// ------------------------------------------------------------ the bench ----

/** Waits until `pred(screen)` holds in the page, or the timeout. Returns the screen or null. */
async function waitScreen(cdp, pred, timeoutMs = 20_000) {
	const end = Date.now() + timeoutMs;
	while (Date.now() < end) {
		try {
			const s = await cdp.eval('window.__gjetrRig ? __gjetrRig.screen() : null');
			if (s && pred(s)) return s;
		} catch {
			/* page busy or reloading */
		}
		await sleep(150);
	}
	return null;
}

/** Panes seen with turns: for them "on screen" means turns, not the empty text a tab shows while it loads. */
const hasTurns = new Set();
const filled = (d, pane) => (hasTurns.has(pane) ? d.turns > 0 : d.turns > 0 || !!d.empty);

/** Waits until Obsidian's workspace is ready and Gjetr is loaded (after a launch it takes seconds). */
async function waitPlugin(cdp, timeoutMs = 60_000) {
	const end = Date.now() + timeoutMs;
	while (Date.now() < end) {
		try {
			if (await cdp.eval('!!(window.app?.workspace?.layoutReady && app.plugins?.plugins?.gjetr)')) return;
		} catch {
			/* page still loading */
		}
		await sleep(250);
	}
	throw new Error('Obsidian did not finish loading Gjetr within a minute');
}

async function settle(cdp, pane) {
	await cdp.eval(RIG);
	await cdp.eval(`__gjetrRig.watch(4000)`);
	const s = await waitScreen(cdp, (x) => x.conn === 'connected' && x.agents > 0 && x.pane === pane && x.surface === 'native' && (x.turns > 0 || x.empty), 30_000);
	if (!s) throw new Error(`the session ${pane} did not come up connected with turns`);
	await sleep(1500);
	const now = await cdp.eval('__gjetrRig.screen()');
	if (now.pane === pane && now.turns > 0) hasTurns.add(pane);
	return now;
}

async function showPane(cdp, pane, surface = 'native') {
	await cdp.eval(`(async () => {
		const p = app.plugins.plugins.gjetr;
		await p.openAgent(${JSON.stringify(pane)});
		const leaf = __gjetrRig.leaf();
		if (leaf) app.workspace.setActiveLeaf(leaf, { focus: false });
		if (leaf && leaf.getViewState().state.surface !== ${JSON.stringify(surface)}) leaf.view.switchTo();
		app.workspace.requestSaveLayout?.();
	})()`);
}

const first = (marks, name, after, pred = () => true) => marks.find((m) => m.name === name && m.t >= after && pred(m));

/** The end of the run of `file.read`s for `file` that starts at or after `after`: each next one starts within 150 ms of the last answer. */
function readBurst(marks, file, after) {
	const starts = marks.filter((m) => m.name === 'read>' && m.t >= after && (!file || m.data.file === file));
	if (!starts.length) return null;
	let end = null;
	let count = 0;
	for (const s of starts) {
		if (end !== null && s.t > end + 150) break;
		const done = marks.find((m) => (m.name === 'read<' || m.name === 'read!') && m.data.id === s.data.id);
		if (!done) break;
		count++;
		end = Math.max(end ?? 0, done.t);
	}
	return end === null ? null : { start: starts[0].t, end, count };
}

/** Reads the marks of a return to the foreground at phone time `t0`. */
function analyseResume(marks, t0, pane, file) {
	const frame = first(marks, 'frame', t0) ?? first(marks, 'visible', t0);
	const dropped = first(marks, 'disconnected', t0) ?? null;
	const connected = first(marks, 'connected', t0);
	const redial = !!(dropped || connected);
	let listAt = null;
	if (redial && connected) listAt = first(marks, 'snapshot', connected.t)?.t ?? null;
	else if (!redial) listAt = first(marks, 'check<', t0, (m) => m.data?.state === 'connected')?.t ?? null;
	let turnsAt = null;
	let how = '';
	const burst = readBurst(marks, file, redial && connected ? connected.t : t0);
	if (burst) {
		const painted = marks.find((m) => m.name === 'screen' && m.t >= burst.end && m.data.pane === pane && m.data.turns > 0);
		const changed = painted && painted.t - burst.end < 1000;
		turnsAt = changed ? painted.t : burst.end;
		how = `${burst.count} file.read, ${changed ? 'turns repainted' : 'nothing new'}`;
	} else {
		how = 'no transcript read within 12 s';
	}
	const screens = marks.filter((m) => m.name === 'screen' && m.t >= t0).map((m) => ({ ms: m.t - t0, ...m.data }));
	return {
		frame: frame ? frame.t - t0 : null,
		list: listAt ? listAt - t0 : null,
		turns: turnsAt ? turnsAt - t0 : null,
		path: redial ? 'redial' : 'kept socket',
		how,
		dropAt: dropped ? dropped.t - t0 : null,
		screens,
	};
}

async function runResume(cdp, pane, file, seconds) {
	await settle(cdp, pane);
	await cdp.eval(`__gjetrRig.clear(); __gjetrRig.watch(${(seconds + 25) * 1000})`);
	await phone('input keyevent KEYCODE_HOME');
	await sleep(seconds * 1000);
	const t0 = Number((await phone(`date +%s%3N; am start -n ${ACTIVITY} >/dev/null`)).trim().split('\n')[0]);
	// Wait for the outcome in the page, then read the marks.
	await waitScreen(cdp, (s) => s.conn === 'connected' && s.pane === pane, 25_000);
	// The first read of the open transcript after the return is when new turns
	// could appear: wait for it (up to 12 s), then a little for the paint.
	const end = Date.now() + 12_000;
	while (Date.now() < end) {
		const read = await cdp.eval(`__gjetrRig.take(${t0}).some((m) => m.name === 'read<' && m.data.file === ${JSON.stringify(file)})`);
		if (read) break;
		await sleep(250);
	}
	await sleep(1000);
	const marks = await cdp.eval(`__gjetrRig.take(${t0 - 60_000 - seconds * 1000})`);
	return { t0, ...analyseResume(marks, t0, pane, file), marks };
}

async function runCold(pane) {
	await phone(`am force-stop ${PKG}`);
	await sleep(2000);
	// `am start -W` waits for the first frame; run it on the phone in the
	// background so the rig can attach meanwhile, and read its answer after.
	const out = await phone(`date +%s%3N; am start -W -n ${ACTIVITY} > /data/local/tmp/gjetr-rig-am.txt 2>&1 &`);
	const t0 = Number(out.trim().split('\n')[0]);
	await forwardDevtools();
	const cdp = await Cdp.attach();
	await cdp.eval(RIG);
	const attachedAt = await cdp.eval('Date.now()');
	await cdp.eval('__gjetrRig.watch(30000)');
	const origin = await cdp.eval('performance.timeOrigin');
	const s = await waitScreen(cdp, (x) => x.conn === 'connected' && x.pane === pane && filled(x, pane), 30_000);
	await sleep(2500);
	const marks = await cdp.eval('__gjetrRig.take(0)');
	// The plugin's own steps, where it records them (0.11.0): ms since the epoch.
	const own = (await cdp.eval('app.plugins.plugins.gjetr?.timings ?? null')) ?? {};
	const timings = Object.fromEntries(Object.entries(own).map(([k, v]) => [k, typeof v === 'number' ? v - t0 : null]));
	const am = await phone('cat /data/local/tmp/gjetr-rig-am.txt; rm -f /data/local/tmp/gjetr-rig-am.txt', { allowFail: true });
	const totalTime = Number(am.match(/TotalTime:\s*(\d+)/)?.[1] ?? NaN);
	const installed = marks.find((m) => m.name === 'installed');
	const screens = marks.filter((m) => m.name === 'screen' || m.name === 'installed');
	const at = (pred) => {
		const m = screens.find((x) => pred(x.data));
		if (!m) return { ms: null, bound: '' };
		if (m === installed) return { ms: attachedAt - t0, bound: '<=' };
		return { ms: m.t - t0, bound: '' };
	};
	const ready = at((d) => d.ready);
	const connecting = at((d) => d.conn !== 'none');
	const list = at((d) => d.conn === 'connected' && d.agents > 0);
	const fsStart = marks.find((m) => m.name === 'fs>');
	const fsEnd = marks.find((m) => m.name === 'fs<');
	// Live turns: connected, and not the dimmed ones kept from last time.
	const turns = at((d) => d.conn === 'connected' && d.pane === pane && filled(d, pane) && !d.stale);
	// What the phone kept, painted before the host answers.
	const kept = at((d) => d.pane === pane && d.turns > 0);
	const keptRows = at((d) => /^cached:[1-9]/.test(d.list ?? ''));
	const since = (x) => (x.ms === null || ready.ms === null ? null : x.ms - ready.ms);
	return {
		t0,
		activityTotalTime: totalTime,
		pageStart: Math.round(origin - t0),
		attach: attachedAt - t0,
		ready: ready.ms,
		readyBound: ready.bound,
		connecting: connecting.ms,
		fileCall: fsStart && fsEnd ? fsEnd.t - fsStart.t : null,
		list: list.ms,
		listBound: list.bound,
		turns: turns.ms,
		turnsBound: turns.bound,
		kept: kept.ms,
		keptRows: keptRows.ms,
		timings,
		fromReady: { keptRows: since(keptRows), kept: since(kept), connecting: since(connecting), list: since(list), turns: since(turns) },
		ok: !!s,
		screens: screens.map((m) => ({ ms: m.t - t0, ...m.data })),
		marks,
		cdp,
	};
}

async function runOpen(cdp, from, to) {
	await settle(cdp, from);
	const before = await cdp.eval(`(() => { const l = app.workspace.getLeavesOfType('herdr-mobile-session').find(l => l.getViewState().state.paneId === ${JSON.stringify(to)}); return l ? (l.isDeferred ? 'deferred tab' : 'loaded tab') : 'no tab'; })()`);
	const t0 = await cdp.eval(`(() => { __gjetrRig.clear(); __gjetrRig.watch(20000); const t = Date.now(); __gjetrRig.mark('open>'); void app.plugins.plugins.gjetr.openAgent(${JSON.stringify(to)}); return t; })()`);
	await waitScreen(cdp, (s) => s.pane === to && filled(s, to), 20_000);
	await sleep(1000);
	const marks = await cdp.eval(`__gjetrRig.take(${t0})`);
	const shown = marks.find((m) => m.name === 'screen' && m.data.pane === to);
	const painted = marks.find((m) => m.name === 'screen' && m.data.pane === to && filled(m.data, to));
	const live = marks.find((m) => m.name === 'screen' && m.data.pane === to && m.data.turns > 0 && !m.data.stale);
	return { t0, before, tab: shown ? shown.t - t0 : null, turns: painted ? painted.t - t0 : null, confirmed: live ? live.t - t0 : null, marks };
}

async function runTerminal(cdp, pane) {
	await settle(cdp, pane);
	const t0 = await cdp.eval(`(() => { __gjetrRig.clear(); __gjetrRig.watch(20000); const t = Date.now(); __gjetrRig.mark('terminal>'); __gjetrRig.leaf().view.switchTo(); return t; })()`);
	await waitScreen(cdp, (s) => s.surface === 'terminal' && s.term > 0, 20_000);
	await sleep(1500);
	const t1 = await cdp.eval(`(() => { const t = Date.now(); __gjetrRig.mark('native>'); __gjetrRig.leaf().view.switchTo(); return t; })()`);
	await waitScreen(cdp, (s) => s.surface === 'native' && filled(s, pane), 20_000);
	await sleep(500);
	const marks = await cdp.eval(`__gjetrRig.take(${t0})`);
	const term = marks.find((m) => m.name === 'screen' && m.data.surface === 'terminal' && m.data.term > 0);
	const mounted = marks.find((m) => m.name === 'screen' && m.data.surface === 'terminal');
	const back = marks.find((m) => m.name === 'screen' && m.t >= t1 && m.data.surface === 'native' && filled(m.data, pane));
	return {
		t0,
		mounted: mounted ? mounted.t - t0 : null,
		firstPaint: term ? term.t - t0 : null,
		back: back ? back.t - t1 : null,
		marks,
	};
}

function stats(values) {
	const v = values.filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b);
	if (!v.length) return { n: 0, median: null, min: null, max: null };
	const mid = Math.floor(v.length / 2);
	const median = v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
	return { n: v.length, median: Math.round(median), min: Math.round(v[0]), max: Math.round(v[v.length - 1]) };
}

function row(label, values, note = '') {
	const s = stats(values);
	const f = (x) => (x === null ? '-' : String(x));
	return `| ${label} | ${s.n} | ${f(s.median)} | ${f(s.min)}-${f(s.max)} | ${note} |`;
}

const tally = (xs) =>
	Object.entries(xs.reduce((a, x) => ((a[x] = (a[x] ?? 0) + 1), a), {}))
		.map(([k, n]) => `${n}x ${k}`)
		.join(', ');

async function bench() {
	await pickSerial();
	await mac(`mkdir -p ${RIG_DIR} && touch ${RIG_DIR}/pause-foreground`);
	const results = { started: new Date().toISOString(), opts: { ...opts }, runs: {} };
	let cdp = null;
	try {
		await foreground();
		await sleep(1000);
		await forwardDevtools();
		cdp = await Cdp.attach();
		await waitPlugin(cdp);
		await cdp.eval(RIG);
		results.device = await deviceInfo();
		results.plugin = await cdp.eval(`app.plugins.manifests.gjetr?.version ?? 'not installed'`);
		results.link = await linkInfo(cdp);
		const start = await cdp.eval(`(() => { const l = __gjetrRig.leaf(); return l ? l.getViewState().state : null; })()`);
		results.startTab = start;
		const pane = opts.session || start?.paneId;
		if (!pane) throw new Error('no session tab is on screen; pass --session PANE');
		await showPane(cdp, pane);
		await settle(cdp, pane);
		const file = await cdp.eval(`__gjetrRig.transcript(${JSON.stringify(pane)})`);
		let other = opts.other;
		if (!other && opts.only.includes('open')) {
			other = await cdp.eval(`(() => { const c = app.plugins.plugins.gjetr.connection; return c.agents().map(a => a.paneId).find(id => id !== ${JSON.stringify(pane)} && __gjetrRig.transcript(id)) ?? ''; })()`);
		}
		results.session = pane;
		results.other = other;
		console.error(`device ${results.device.model}, Android ${results.device.android}, Obsidian ${results.device.obsidian}, WebView ${results.device.webview}, Gjetr ${results.plugin}`);
		console.error(`link ${results.link.transports.join('+') || '?'}${results.link.vpn ? ' + VPN' : ''}, relay ${results.link.relayHost}, phone ping ${results.link.rtt}`);
		console.error(`session ${pane} (${file || 'no transcript'}), other ${other || '-'}`);

		const log = (kind, i, r, keys) => console.error(`${kind} ${i + 1}: ${keys.map((k) => `${k}=${r[k] ?? '-'}`).join(' ')}`);
		for (const kind of ['short', 'long']) {
			if (!opts.only.includes(kind)) continue;
			const n = kind === 'long' ? Math.max(1, Math.ceil(opts.runs / 2)) : opts.runs;
			const secs = kind === 'long' ? opts.long : opts.short;
			results.runs[kind] = [];
			for (let i = 0; i < n; i++) {
				const r = await runResume(cdp, pane, file, secs);
				results.runs[kind].push(r);
				log(kind, i, r, ['frame', 'list', 'turns', 'path', 'how']);
			}
		}
		if (opts.only.includes('open') && other) {
			await showPane(cdp, other);
			await settle(cdp, other);
			await showPane(cdp, pane);
			results.runs.open = [];
			results.runs.openBack = [];
			for (let i = 0; i < opts.runs; i++) {
				const a = await runOpen(cdp, pane, other);
				results.runs.open.push(a);
				log('open', i, a, ['before', 'tab', 'turns']);
				const b = await runOpen(cdp, other, pane);
				results.runs.openBack.push(b);
				log('back', i, b, ['before', 'tab', 'turns']);
			}
		}
		if (opts.only.includes('terminal')) {
			results.runs.terminal = [];
			for (let i = 0; i < opts.runs; i++) {
				const r = await runTerminal(cdp, pane);
				results.runs.terminal.push(r);
				log('terminal', i, r, ['mounted', 'firstPaint', 'back']);
			}
		}
		if (opts.only.includes('cold')) {
			results.runs.cold = [];
			for (let i = 0; i < opts.runs; i++) {
				await showPane(cdp, pane);
				await settle(cdp, pane);
				await sleep(3000);
				cdp.close();
				const r = await runCold(pane);
				cdp = r.cdp;
				delete r.cdp;
				results.runs.cold.push(r);
				log('cold', i, r, ['activityTotalTime', 'pageStart', 'attach', 'ready', 'fileCall', 'keptRows', 'kept', 'connecting', 'list', 'turns']);
				// Right after the start, the other session's tab is restored but not loaded yet.
				if (opts.only.includes('deferred') && other) {
					const d = await runOpen(cdp, pane, other);
					results.runs.deferred ??= [];
					results.runs.deferred.push(d);
					log('deferred', i, d, ['before', 'tab', 'turns', 'confirmed']);
				}
			}
		}

		// Put the tab that was on screen back.
		if (start?.paneId) await showPane(cdp, start.paneId, start.surface ?? 'native');
	} catch (e) {
		// Keep what was measured: the table and the marks are written below either way.
		results.error = e.message;
		console.error(`stopped: ${e.message}`);
	} finally {
		try {
			await cdp?.eval('window.__gjetrRig?.remove()');
		} catch {
			/* gone */
		}
		cdp?.close();
		await mac(`rm -f ${RIG_DIR}/pause-foreground`, { allowFail: true });
	}

	// ------------------------------------------------------------- table ----
	const R = results.runs;
	const lines = [];
	if (!results.device) throw new Error(results.error ?? 'no device');
	lines.push(`Gjetr ${results.plugin} on ${results.device.model} (Android ${results.device.android}, Obsidian ${results.device.obsidian}, WebView ${results.device.webview})`);
	lines.push(`Link: ${results.link.transports.join('+') || '?'}${results.link.vpn ? ' over VPN' : ''} to ${results.link.relayHost}, phone ping ${results.link.rtt}`);
	lines.push(`Session ${results.session}, other ${results.other || '-'}. Times in ms from the action, on the phone's clock.`);
	lines.push('');
	lines.push('| Measure | n | median | min-max | note |');
	lines.push('|---|---|---|---|---|');
	for (const [kind, secs] of [
		['short', opts.short],
		['long', opts.long],
	]) {
		const rs = R[kind];
		if (!rs) continue;
		const paths = tally(rs.map((r) => r.path));
		lines.push(row(`${kind} background (${secs} s): first frame`, rs.map((r) => r.frame)));
		lines.push(row(`${kind} background (${secs} s): agent list live`, rs.map((r) => r.list), paths));
		lines.push(row(`${kind} background (${secs} s): latest turns on screen`, rs.map((r) => r.turns), tally(rs.map((r) => r.how))));
	}
	if (R.cold) {
		lines.push(row('cold start: activity first frame (am start -W)', R.cold.map((r) => r.activityTotalTime)));
		lines.push(row('cold start: page start', R.cold.map((r) => r.pageStart)));
		lines.push(row('cold start: rig attached', R.cold.map((r) => r.attach)));
		lines.push(row('cold start: workspace layout ready', R.cold.map((r) => r.ready), R.cold.some((r) => r.readyBound) ? 'some only bounded by attach' : ''));
		lines.push(row('cold start: one adapter file call at layout ready', R.cold.map((r) => r.fileCall), 'duration, not from start'));
		lines.push(row('cold start: plugin starts the dial', R.cold.map((r) => r.connecting)));
		lines.push(row('cold start: agent list live', R.cold.map((r) => r.list), R.cold.some((r) => r.listBound) ? 'some only bounded by attach' : ''));
		lines.push(row('cold start: latest turns on screen', R.cold.map((r) => r.turns), R.cold.some((r) => r.turnsBound) ? 'some only bounded by attach' : ''));
		if (R.cold.some((r) => r.timings?.onload != null)) {
			lines.push(row('cold start: plugin onload (its own clock)', R.cold.map((r) => r.timings?.onload)));
			lines.push(row('cold start: layout ready (the plugin\'s callback)', R.cold.map((r) => r.timings?.layoutReady)));
			lines.push(row('cold start: first dial (the plugin\'s own)', R.cold.map((r) => r.timings?.dial)));
			lines.push(row('cold start: data.json read and reconciled', R.cold.map((r) => r.timings?.settled)));
		}
		lines.push(row('cold start: kept rows in the list (from layout ready)', R.cold.map((r) => r.fromReady?.keptRows)));
		lines.push(row('cold start: kept turns on screen (from layout ready)', R.cold.map((r) => r.fromReady?.kept), 'dimmed until confirmed'));
		lines.push(row('cold start: dial (from layout ready)', R.cold.map((r) => r.fromReady?.connecting)));
		lines.push(row('cold start: list live (from layout ready)', R.cold.map((r) => r.fromReady?.list)));
		lines.push(row('cold start: turns confirmed (from layout ready)', R.cold.map((r) => r.fromReady?.turns)));
	}
	if (R.open) {
		lines.push(row(`open other session: tab shown`, R.open.map((r) => r.tab), tally(R.open.map((r) => r.before))));
		lines.push(row(`open other session: turns on screen`, R.open.map((r) => r.turns)));
		lines.push(row(`back to the first session: turns on screen`, R.openBack.map((r) => r.turns), tally(R.openBack.map((r) => r.before))));
	}
	if (R.deferred) {
		lines.push(row('after a cold start, open a session whose tab is not loaded: turns on screen', R.deferred.map((r) => r.turns), tally(R.deferred.map((r) => r.before))));
		lines.push(row('after a cold start, open a session whose tab is not loaded: turns confirmed', R.deferred.map((r) => r.confirmed)));
	}
	if (R.terminal) {
		lines.push(row('terminal: surface mounted', R.terminal.map((r) => r.mounted)));
		lines.push(row('terminal: first paint', R.terminal.map((r) => r.firstPaint)));
		lines.push(row('terminal: back to native, turns on screen', R.terminal.map((r) => r.back)));
	}
	const table = lines.join('\n');
	console.log(table);

	const out =
		opts.json ||
		(() => {
			const dir = join(homedir(), 'scratch', 'ohperf');
			mkdirSync(dir, { recursive: true });
			return join(dir, `phone-${results.started.replace(/[:.]/g, '-')}.json`);
		})();
	results.table = table;
	writeFileSync(out, JSON.stringify(results, null, 1));
	console.error(`marks: ${out}`);
	if (results.error) throw new Error(results.error);
}

// ------------------------------------------------------ other commands ----

async function withPage(fn) {
	await pickSerial();
	await forwardDevtools();
	const cdp = await Cdp.attach();
	try {
		await waitPlugin(cdp);
		return await fn(cdp);
	} finally {
		cdp.close();
	}
}

async function keepalive(action) {
	await pickSerial();
	const rig = RIG_DIR;
	if (action === 'start') {
		// The phone setting's value before the rig, recorded once.
		await mac(
			`mkdir -p ${rig}; [ -f ${rig}/phone-settings-original.txt ] || { echo "recorded $(date -u +%FT%TZ)"; echo "global stay_on_while_plugged_in=$(adb -s ${q(serial)} shell settings get global stay_on_while_plugged_in </dev/null)"; echo "system screen_off_timeout=$(adb -s ${q(serial)} shell settings get system screen_off_timeout </dev/null)"; } > ${rig}/phone-settings-original.txt`,
		);
		await phone('settings put global stay_on_while_plugged_in 3');
		// The Mac: caffeinate, detached from this ssh session.
		await mac(
			`if [ -f ${rig}/caffeinate.pid ] && kill -0 "$(cat ${rig}/caffeinate.pid)" 2>/dev/null; then :; else nohup caffeinate -dims >/dev/null 2>&1 & echo $! > ${rig}/caffeinate.pid; fi`,
		);
		// The phone: every 30 s, wake the screen and bring Obsidian forward, unless paused.
		const watchdog = `#!/bin/sh
# Gjetr phone rig: keeps the screen on and Obsidian in front. Pause: touch ${rig}/pause-foreground
export PATH=/opt/homebrew/bin:$PATH
while :; do
  if [ ! -e "$HOME/gjetr-rig/pause-foreground" ] && adb -s ${serial} get-state >/dev/null 2>&1; then
    adb -s ${serial} shell 'dumpsys power | grep -q "mWakefulness=Awake" || input keyevent KEYCODE_WAKEUP; dumpsys window | grep mCurrentFocus | grep -q md.obsidian || am start -n ${ACTIVITY} >/dev/null' </dev/null >/dev/null 2>&1
  fi
  sleep 30
done
`;
		await mac(`cat > ${rig}/foreground.sh && chmod +x ${rig}/foreground.sh`, { input: watchdog });
		await mac(
			`if [ -f ${rig}/foreground.pid ] && kill -0 "$(cat ${rig}/foreground.pid)" 2>/dev/null; then :; else nohup ${rig}/foreground.sh >/dev/null 2>&1 & echo $! > ${rig}/foreground.pid; fi`,
		);
	} else if (action === 'stop') {
		await mac(`for f in caffeinate foreground; do [ -f ${rig}/$f.pid ] && kill "$(cat ${rig}/$f.pid)" 2>/dev/null; rm -f ${rig}/$f.pid; done; true`);
		const orig = await mac(`cat ${rig}/phone-settings-original.txt 2>/dev/null`, { allowFail: true });
		const stay = orig.match(/stay_on_while_plugged_in=(\d+)/)?.[1] ?? '0';
		await phone(`settings put global stay_on_while_plugged_in ${stay}`);
		console.log(`stopped; phone stay_on_while_plugged_in back to ${stay}`);
	} else if (action !== 'status') throw new Error('keepalive start|stop|status');
	const st = await mac(
		`for f in caffeinate foreground; do if [ -f ${rig}/$f.pid ] && kill -0 "$(cat ${rig}/$f.pid)" 2>/dev/null; then echo "$f: running, pid $(cat ${rig}/$f.pid)"; else echo "$f: not running"; fi; done; [ -e ${rig}/pause-foreground ] && echo "foreground watchdog paused (${rig}/pause-foreground)"; true`,
	);
	console.log(st.trim());
	console.log(`phone stay_on_while_plugged_in=${(await phone('settings get global stay_on_while_plugged_in')).trim()}, focus ${await focusedPackage()}`);
}

const PLUGIN_DIR_EXPR = `app.vault.adapter.getFullPath(app.plugins.getPluginFolder() + '/gjetr')`;

async function reload(cdp) {
	const v = await cdp.eval(`(async () => { await app.plugins.disablePlugin('gjetr'); await app.plugins.loadManifests(); await app.plugins.enablePlugin('gjetr'); return app.plugins.manifests.gjetr?.version; })()`);
	console.log(`reloaded Gjetr ${v}`);
}

/** Pushes the three files in `macDir` (a folder on the Mac) into the plugin folder, checks them, reloads. */
async function pushFrom(macDir) {
	await withPage(async (cdp) => {
		const dir = await cdp.eval(PLUGIN_DIR_EXPR);
		for (const f of PLUGIN_FILES) await adb(`push ${q(`${macDir}/${f}`)} ${q(`${dir}/${f}`)}`);
		const mine = await mac(`cd ${q(macDir)} && shasum -a 256 ${PLUGIN_FILES.join(' ')}`);
		const theirs = await phone(`cd ${q(dir)} && sha256sum ${PLUGIN_FILES.join(' ')}`);
		const norm = (s) => s.trim().split('\n').map((l) => l.trim().split(/\s+/)[0]).join(' ');
		if (norm(mine) !== norm(theirs)) throw new Error(`checksums differ after push:\n${mine}\n${theirs}`);
		console.log(`pushed to ${dir}, checksums match`);
		await reload(cdp);
	});
}

async function install(localDir) {
	await pickSerial();
	const dir = resolve(localDir);
	for (const f of PLUGIN_FILES) if (!existsSync(join(dir, f))) throw new Error(`${join(dir, f)} missing`);
	let macDir = dir;
	if (!local) {
		macDir = (await mac(`mkdir -p ${RIG_DIR}/incoming && cd ${RIG_DIR}/incoming && pwd`)).trim();
		for (const f of PLUGIN_FILES) await mac(`cat > ${q(`${macDir}/${f}`)}`, { input: readFileSync(join(dir, f)) });
	}
	const version = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')).version;
	console.log(`installing Gjetr ${version}`);
	await pushFrom(macDir);
}

async function q11() {
	// Writes a record to a test IndexedDB database and a localStorage key, kills
	// Obsidian two ways, and reads both back. Removes both at the end.
	const DB = 'gjetr-rig-q11';
	const KEY = 'gjetr-rig-q11';
	const write = `(async () => {
		const db = await new Promise((res, rej) => { const r = indexedDB.open(${JSON.stringify(DB)}, 1); r.onupgradeneeded = () => r.result.createObjectStore('kv'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
		const v = 'written ' + Date.now();
		await new Promise((res, rej) => { const tx = db.transaction('kv', 'readwrite'); tx.objectStore('kv').put(v, 'probe'); tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
		db.close();
		localStorage.setItem(${JSON.stringify(KEY)}, v);
		return { v, persisted: await navigator.storage?.persisted?.(), estimate: await navigator.storage?.estimate?.() };
	})()`;
	const read = `(async () => {
		const names = (await indexedDB.databases?.())?.map(d => d.name) ?? null;
		const db = await new Promise((res, rej) => { const r = indexedDB.open(${JSON.stringify(DB)}, 1); r.onupgradeneeded = () => r.result.createObjectStore('kv'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
		const v = await new Promise((res) => { const g = db.transaction('kv').objectStore('kv').get('probe'); g.onsuccess = () => res(g.result ?? null); g.onerror = () => res(null); });
		db.close();
		return { idb: v, local: localStorage.getItem(${JSON.stringify(KEY)}), listed: names ? names.includes(${JSON.stringify(DB)}) : null, persisted: await navigator.storage?.persisted?.() };
	})()`;
	const clean = `(async () => { localStorage.removeItem(${JSON.stringify(KEY)}); await new Promise((res) => { const r = indexedDB.deleteDatabase(${JSON.stringify(DB)}); r.onsuccess = r.onerror = r.onblocked = res; }); return 'removed'; })()`;
	await pickSerial();
	await mac(`mkdir -p ${RIG_DIR} && touch ${RIG_DIR}/pause-foreground`);
	try {
		await foreground();
		const report = {};
		for (const how of ['background kill (am kill, as the system does)', 'force-stop (as a swipe-away or Settings does)']) {
			let wrote;
			await withPage(async (cdp) => (wrote = await cdp.eval(write)));
			await sleep(1500);
			if (how.startsWith('background')) {
				await phone('input keyevent KEYCODE_HOME');
				await sleep(2000);
				await phone(`am kill ${PKG}`);
			} else {
				await phone(`am force-stop ${PKG}`);
			}
			await sleep(1500);
			const dead = !(await obsidianPid());
			await phone(`am start -W -n ${ACTIVITY}`);
			let got;
			await withPage(async (cdp) => (got = await cdp.eval(read)));
			report[how] = { processEnded: dead, wrote: wrote.v, read: got, persistedBefore: wrote.persisted, quota: wrote.estimate };
		}
		await withPage(async (cdp) => cdp.eval(clean));
		console.log(JSON.stringify(report, null, 1));
	} finally {
		await mac(`rm -f ${RIG_DIR}/pause-foreground`, { allowFail: true });
	}
}

/**
 * The plugin's kept turns (IndexedDB `gjetr-turns`) across an app kill, and
 * whether the write on going to the background lands before the app is
 * ended. Reads the store, never writes it; opens one session tab and puts
 * the one on screen back.
 */
async function kept() {
	const list = `(async () => {
		const db = await new Promise((res, rej) => { const r = indexedDB.open('gjetr-turns'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
		if (!db.objectStoreNames.contains('tails')) { db.close(); return []; }
		const all = await new Promise((res) => { const g = db.transaction('tails').objectStore('tails').getAll(); g.onsuccess = () => res(g.result ?? []); g.onerror = () => res([]); });
		db.close();
		return all.map((t) => ({ file: String(t.key).split('/').pop(), used: t.used, first: t.first, lines: t.lines.length }));
	})()`;
	const relaunch = async () => {
		await phone(`am start -W -n ${ACTIVITY}`);
		await forwardDevtools();
		const cdp = await Cdp.attach();
		await waitPlugin(cdp);
		await cdp.eval(RIG);
		await cdp.eval('__gjetrRig.watch(15000)');
		return cdp;
	};
	/** The first screens after a relaunch: when the kept turns showed, dimmed, against the connection. */
	const firstPaint = async (cdp) => {
		await waitScreen(cdp, (s) => s.conn === 'connected' && s.turns > 0 && !s.stale, 20_000);
		const marks = await cdp.eval('__gjetrRig.take(0)');
		const screens = marks.filter((m) => m.name === 'screen' || m.name === 'installed');
		const keptAt = screens.find((m) => m.data.turns > 0 && m.data.conn !== 'connected');
		const dimmed = screens.find((m) => m.data.turns > 0 && m.data.stale);
		return { keptBeforeLive: !!keptAt, dimmedSeen: !!dimmed, firstScreen: screens[0]?.data ?? null };
	};
	await pickSerial();
	await mac(`mkdir -p ${RIG_DIR} && touch ${RIG_DIR}/pause-foreground`);
	const report = {};
	let cdp = null;
	try {
		await foreground();
		await forwardDevtools();
		cdp = await Cdp.attach();
		await waitPlugin(cdp);
		await cdp.eval(RIG);
		const start = await cdp.eval(`(() => { const l = __gjetrRig.leaf(); return l ? l.getViewState().state : null; })()`);
		report.version = await cdp.eval('app.plugins.manifests.gjetr?.version');
		report.before = await cdp.eval(list);
		for (const how of ['am kill (in the background)', 'am force-stop']) {
			const before = await cdp.eval(list);
			if (how.startsWith('am kill')) {
				await phone('input keyevent KEYCODE_HOME');
				await sleep(2000);
				await phone(`am kill ${PKG}`);
			} else {
				await phone(`am force-stop ${PKG}`);
			}
			await sleep(1500);
			const ended = !(await obsidianPid());
			cdp.close();
			cdp = await relaunch();
			const after = await cdp.eval(list);
			const same = JSON.stringify(before.map((t) => [t.file, t.used]).sort()) === JSON.stringify(after.map((t) => [t.file, t.used]).sort());
			report[how] = { ended, before: before.length, after: after.length, same, paint: await firstPaint(cdp) };
			console.error(`${how}: process ended ${ended}, ${before.length} kept before, ${after.length} after, unchanged ${same}`);
		}
		// The write on hidden: a session whose turns are not kept yet is opened,
		// and the app goes to the background before the 2 s quiet-time write.
		const stored = new Set((await cdp.eval(list)).map((t) => t.file));
		const agents = await cdp.eval(`app.plugins.plugins.gjetr.connection.agents().map((a) => [a.paneId, __gjetrRig.transcript(a.paneId)])`);
		// Up to two sessions not kept yet: one per way of ending the app.
		const fresh = agents.filter(([, file]) => file && !stored.has(file)).slice(0, 2);
		if (!fresh.length) {
			report.flush = 'skipped: every session with a transcript is kept already';
		} else {
			for (const [i, gap] of [1000, 0].entries()) {
				const target = fresh[i];
				if (!target) break;
				const [pane, file] = target;
				await cdp.eval(`(async () => { await app.plugins.plugins.gjetr.openAgent(${JSON.stringify(pane)}); })()`);
				await waitScreen(cdp, (s) => s.pane === pane && (s.turns > 0 || !!s.empty), 15_000);
				const t0 = await phoneNow();
				await phone('input keyevent KEYCODE_HOME');
				await sleep(gap);
				await phone(gap ? `am kill ${PKG}` : `am force-stop ${PKG}`);
				await sleep(1500);
				cdp.close();
				cdp = await relaunch();
				const after = await cdp.eval(list);
				const got = after.find((t) => t.file === file);
				report[`flush ${gap ? 'then am kill 1 s later' : 'then force-stop at once'}`] = { pane, file, kept: !!got, used: got ? got.used - t0 : null };
				console.error(`flush on hidden, ${gap ? 'am kill after 1 s' : 'force-stop at once'}: ${pane} ${got ? `kept (written ${got.used - t0} ms after home)` : 'NOT kept'}`);
			}
		}
		if (start?.paneId) await showPane(cdp, start.paneId, start.surface ?? 'native');
		report.after = await cdp.eval(list);
	} finally {
		try {
			await cdp?.eval('window.__gjetrRig?.remove()');
		} catch {
			/* gone */
		}
		cdp?.close();
		await mac(`rm -f ${RIG_DIR}/pause-foreground`, { allowFail: true });
	}
	console.log(JSON.stringify(report, null, 1));
}

async function status() {
	await pickSerial();
	await withPage(async (cdp) => {
		await cdp.eval(RIG);
		const info = {
			serial,
			...(await deviceInfo()),
			gjetr: await cdp.eval(`app.plugins.manifests.gjetr?.version`),
			pluginDir: await cdp.eval(PLUGIN_DIR_EXPR),
			screen: await cdp.eval('__gjetrRig.screen()'),
			link: await linkInfo(cdp),
		};
		await cdp.eval('__gjetrRig.remove()');
		console.log(JSON.stringify(info, null, 1));
	});
}

// ----------------------------------------------------------------- main ----

async function main() {
	switch (opts.cmd) {
		case 'bench':
			return bench();
		case 'keepalive':
			return keepalive(opts.rest[0] ?? 'status');
		case 'status':
			return status();
		case 'eval':
			return withPage(async (cdp) => console.log(JSON.stringify(await cdp.eval(opts.rest.join(' ')), null, 1)));
		case 'page': {
			// The same, with the expression read from a file: no shell quoting of page code.
			if (!opts.rest[0]) throw new Error('page FILE (a file holding one JavaScript expression)');
			const code = readFileSync(resolve(opts.rest[0]), 'utf8');
			return withPage(async (cdp) => console.log(JSON.stringify(await cdp.eval(code), null, 1)));
		}
		case 'shot': {
			await pickSerial();
			const file = resolve(opts.rest[0] ?? 'phone.png');
			{
				const png = await new Promise((res, rej) => {
					const cmd = `export PATH=/opt/homebrew/bin:$PATH; adb -s ${q(serial)} exec-out screencap -p </dev/null`;
					const child = local ? spawn('/bin/sh', ['-c', cmd]) : spawn('ssh', ['-o', `ControlPath=${controlPath}`, '-o', 'ControlMaster=auto', '-o', 'ControlPersist=300', opts.mac, cmd]);
					const chunks = [];
					child.stdout.on('data', (d) => chunks.push(d));
					child.on('close', (code) => (code === 0 ? res(Buffer.concat(chunks)) : rej(new Error(`screencap exit ${code}`))));
				});
				writeFileSync(file, png);
				console.log(file);
			}
			return;
		}
		case 'reload':
			return withPage(reload);
		case 'install':
			if (!opts.rest[0]) throw new Error('install DIR (a folder with main.js, manifest.json, styles.css)');
			return install(opts.rest[0]);
		case 'restore':
			await pickSerial();
			return pushFrom(opts.rest[0] ?? (await mac(`cd ${RIG_DIR}/backup/0.10.2-beta.3 && pwd`)).trim());
		case 'q11':
			return q11();
		case 'kept':
			return kept();
		default:
			throw new Error(`unknown command ${opts.cmd}`);
	}
}

main()
	.catch((e) => {
		console.error(e.message);
		process.exitCode = 1;
	})
	.finally(() => {
		closeTunnel();
		if (!local) spawn('ssh', ['-o', `ControlPath=${controlPath}`, '-O', 'exit', opts.mac], { stdio: 'ignore' });
	});
