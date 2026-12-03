#!/usr/bin/env node
/**
 * Where the wall-clock time goes when Gjetr on a phone reaches a herdr-core
 * (`hc`) runtime through the Gjetr relay (`gjetr-relay`). Drives the mobile
 * half's own client (`relay-harness.ts`: `MobileConnection` over the Noise
 * WebSocket transport, `HcTranscriptSource`, the delivering prompt sender),
 * bundled with esbuild, `obsidian` stubbed, against a relay instance of its
 * own built from `relay/`, and the local hc core. A fix is measured by
 * re-running this.
 *
 *   node scripts/bench/relay-bench.mjs [options]
 *
 *   --runs N          repetitions of each timed step (default 7)
 *   --sizes 1,10,50   synthetic transcript sizes in MB (default 1,10,50)
 *   --rtt 0,50,150    links to measure on, as round-trip ms; 0 is the relay's
 *                     loopback port with no proxy, anything else goes through
 *                     a delaying TCP proxy (half the RTT each way) (default 0,50,150)
 *   --mbps N          also cap the emulated link at N Mbit/s each way (default: no cap)
 *   --only a,b        suites: connect, rpc, events, prompt, transcripts, resume, cost,
 *                     sizes, corpus, crypto (connect always runs once)
 *   --corpus DIR      real Claude transcripts for the compression figures, read
 *                     locally, only sizes printed (default ~/.claude/projects)
 *   --hc PATH         the hc the relay runs and the direct client uses (default ~/.local/bin/hc)
 *   --relay-bin PATH  a prebuilt gjetr-relay (default: go build ./cmd/gjetr-relay into the scratch folder)
 *   --idle-seconds N  how long the idle cost is sampled (default 20)
 *   --json FILE       also write every sample as JSON
 *
 * It never touches an installed relay: its own relay runs on a free loopback
 * port with `GJETR_RELAY_HOME` and `GJETR_RELAY_SOCKET` in its scratch folder
 * (`/tmp/oh-test-relay-<pid>-*`), pairs one device of its own there, and is
 * stopped at the end. It creates only `oh-test-relay-*` terminals (removed by
 * address) and `oh-test-*.jsonl` files in that scratch folder, removed at the
 * end, also on Ctrl-C. It never starts, stops or restarts an hc server.
 */

import esbuild from 'esbuild';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, appendFileSync, existsSync, readdirSync, statSync, openSync, readSync, closeSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { get } from 'node:http';
import net from 'node:net';
import zlib from 'node:zlib';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { appendText, writeTranscript } from './transcripts.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..', '..');
const now = () => performance.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ----------------------------------------------------------------- args ----

function parseArgs(argv) {
	const options = {
		runs: 7,
		sizes: [1, 10, 50],
		rtts: [0, 50, 150],
		mbps: 0,
		only: null,
		hc: join(homedir(), '.local', 'bin', 'hc'),
		relayBin: null,
		idleSeconds: 20,
		json: null,
		corpus: join(homedir(), '.claude', 'projects'),
	};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		const value = () => argv[++i];
		if (arg === '--runs') options.runs = Math.max(1, Number(value()));
		else if (arg === '--sizes') options.sizes = value().split(',').map(Number).filter((n) => n > 0);
		else if (arg === '--rtt') options.rtts = value().split(',').map(Number).filter((n) => n >= 0);
		else if (arg === '--mbps') options.mbps = Number(value());
		else if (arg === '--only') options.only = new Set(value().split(','));
		else if (arg === '--hc') options.hc = value();
		else if (arg === '--relay-bin') options.relayBin = value();
		else if (arg === '--idle-seconds') options.idleSeconds = Number(value());
		else if (arg === '--json') options.json = value();
		else if (arg === '--corpus') options.corpus = value();
		else if (arg === '-h' || arg === '--help') {
			console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0]);
			process.exit(0);
		} else throw new Error(`unknown argument ${arg}`);
	}
	return options;
}

const options = parseArgs(process.argv.slice(2));
const want = (suite) => !options.only || options.only.has(suite);
const samples = {};
const record = (key, value) => (samples[key] ??= []).push(...(Array.isArray(value) ? value : [value]));

// ---------------------------------------------------------------- stats ----

function stats(values) {
	const sorted = [...values].filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
	if (!sorted.length) return null;
	const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1) + 0.5))];
	return { n: sorted.length, median: at(0.5), min: sorted[0], max: sorted[sorted.length - 1] };
}
const median = (values) => stats(values)?.median ?? NaN;
const fmt = (ms) => (ms === null || ms === undefined || !Number.isFinite(ms) ? '-' : ms >= 100 ? ms.toFixed(0) : ms.toFixed(1));
const fmtBytes = (b) =>
	b === null || b === undefined || !Number.isFinite(b) ? '-' : b >= 1048576 ? `${(b / 1048576).toFixed(2)} MB` : b >= 1024 ? `${(b / 1024).toFixed(1)} KB` : `${Math.round(b)} B`;
function statCell(values) {
	const s = stats(values);
	return s ? `${fmt(s.median)} [${fmt(s.min)}–${fmt(s.max)}]` : '-';
}
function table(title, header, rows) {
	const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i] ?? '').length)));
	const line = (cells) => '| ' + cells.map((c, i) => String(c ?? '').padEnd(widths[i])).join(' | ') + ' |';
	console.log(`\n### ${title}\n`);
	console.log(line(header));
	console.log('|' + widths.map((w) => '-'.repeat(w + 2)).join('|') + '|');
	for (const row of rows) console.log(line(row));
}

// ------------------------------------------------------------ processes ----

const CLK_TCK = Number(spawnSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }).stdout.trim()) || 100;
/**
 * CPU time of a process in ms, user + system, exited threads included
 * (`/proc/<pid>/stat`; tick resolution, so per-step costs are taken over many steps).
 */
function cpuMs(pid) {
	if (!pid) return NaN;
	try {
		const fields = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ');
		return ((Number(fields[11]) + Number(fields[12])) * 1000) / CLK_TCK;
	} catch {
		return NaN;
	}
}
/** Resident memory in KB. */
function rssKb(pid) {
	try {
		const m = /VmRSS:\s+(\d+) kB/.exec(readFileSync(`/proc/${pid}/status`, 'utf8'));
		return m ? Number(m[1]) : NaN;
	} catch {
		return NaN;
	}
}
function childrenOf(pid) {
	const r = spawnSync('pgrep', ['-P', String(pid)], { encoding: 'utf8' });
	return r.stdout.split('\n').filter(Boolean).map(Number);
}

// -------------------------------------------------------------- the relay ----

const cleanup = { relay: null, scratch: null, proxies: [], terminals: new Set(), direct: null, mobiles: [], pairProc: null };

function freePort() {
	return new Promise((done, fail) => {
		const server = net.createServer();
		server.once('error', fail);
		server.listen(0, '127.0.0.1', () => {
			const port = server.address().port;
			server.close(() => done(port));
		});
	});
}
function statusOk(port) {
	return new Promise((done) => {
		const request = get({ host: '127.0.0.1', port, path: '/status' }, (response) => {
			response.resume();
			done(response.statusCode === 200);
		});
		request.on('error', () => done(false));
	});
}
async function waitFor(check, ms, what) {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		if (await check().catch(() => false)) return;
		await sleep(20);
	}
	throw new Error(`timed out waiting for ${what}`);
}

/** The bench's own relay: its home, socket and port, never the installed one's. */
class BenchRelay {
	constructor(bin, scratch, hc) {
		this.bin = bin;
		this.home = join(scratch, 'home');
		mkdirSync(this.home, { recursive: true, mode: 0o700 });
		this.env = { ...process.env, GJETR_RELAY_HOME: this.home, GJETR_RELAY_SOCKET: join(scratch, 'c.sock') };
		this.hc = hc;
		this.proc = null;
		this.log = '';
		this.starts = [];
	}
	async configure() {
		this.port = await freePort();
		// Session caps raised: the bench dials far faster than a phone does.
		writeFileSync(join(this.home, 'config.toml'), `port = ${this.port}\nhc_path = '${this.hc}'\nmax_sessions = 64\nmax_sessions_per_device = 48\n`, { mode: 0o600 });
		this.url = `ws://127.0.0.1:${this.port}/`;
	}
	async start() {
		const t = now();
		this.proc = spawn(this.bin, ['serve'], { env: this.env, stdio: ['ignore', 'ignore', 'pipe'] });
		this.proc.stderr.on('data', (chunk) => (this.log += chunk.toString()));
		await waitFor(() => statusOk(this.port), 15000, 'the bench relay to listen');
		this.starts.push(now() - t);
		return now() - t;
	}
	get pid() {
		return this.proc?.pid ?? 0;
	}
	async stop() {
		const proc = this.proc;
		if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
		const gone = new Promise((done) => proc.once('exit', done));
		proc.kill('SIGTERM');
		await Promise.race([gone, sleep(10000)]);
		if (proc.exitCode === null && proc.signalCode === null) {
			proc.kill('SIGKILL');
			await gone;
		}
		this.proc = null;
	}
	/** Pairs one device, as the phone does, from the link `pair --json --wait` prints. */
	async pair(H, NodeWebSocket) {
		const pair = spawn(this.bin, ['pair', '--name', 'bench', '--url', this.url, '--wait', '--json'], { env: this.env, stdio: ['ignore', 'pipe', 'pipe'] });
		cleanup.pairProc = pair;
		const lines = createInterface({ input: pair.stdout })[Symbol.asyncIterator]();
		const invite = JSON.parse(String((await lines.next()).value));
		const link = H.parsePairLinkText(invite.link);
		const t = now();
		const paired = await H.pairWithRelay(link, { client: 'gjetr bench', WebSocketImpl: NodeWebSocket });
		const ms = now() - t;
		await new Promise((r) => pair.once('close', r));
		cleanup.pairProc = null;
		return { keys: { relayKey: link.relayKey, device: paired.device, deviceName: 'bench' }, deviceId: paired.deviceId, version: paired.relayVersion, ms };
	}
}

async function buildRelay(scratch) {
	if (options.relayBin) return options.relayBin;
	const out = join(scratch, 'gjetr-relay');
	const t = now();
	const build = spawnSync('go', ['build', '-ldflags', '-X main.version=0.0.0-bench', '-o', out, './cmd/gjetr-relay'], {
		cwd: join(repo, 'relay'),
		env: { ...process.env, CGO_ENABLED: '0' },
		encoding: 'utf8',
		timeout: 300000,
	});
	if (build.status !== 0) throw new Error(`go build failed:\n${build.stderr}`);
	console.log(`relay built from relay/ in ${fmt(now() - t)} ms`);
	return out;
}

// ---------------------------------------------------------------- proxy ----

/**
 * A TCP proxy that holds every chunk for half the round trip in each
 * direction (and, with `mbps`, for its serialisation time), in order. It
 * counts the bytes on the wire, and can cut its connections (a dropped
 * network) or freeze them (a socket that is dead without saying so, as after
 * the phone froze the app).
 */
function startProxy(targetPort, rttMs, mbps) {
	const oneWay = rttMs / 2;
	const conns = new Set();
	const totals = { up: 0, down: 0, connections: 0 };
	const pipe = (from, to, counter, conn) => {
		const queue = [];
		let timer = null;
		let free = 0;
		const pump = () => {
			timer = null;
			const t = now();
			while (queue.length && queue[0].at <= t + 0.5) {
				const item = queue.shift();
				if (!conn.frozen && !to.destroyed) to.write(item.buf);
			}
			if (queue.length) timer = setTimeout(pump, Math.max(0, queue[0].at - now()));
		};
		from.on('data', (buf) => {
			if (conn.frozen) return;
			totals[counter] += buf.length;
			const t = now();
			let departs = t;
			if (mbps > 0) {
				departs = Math.max(t, free) + (buf.length * 8) / (mbps * 1000);
				free = departs;
			}
			queue.push({ at: departs + oneWay, buf });
			if (!timer) timer = setTimeout(pump, Math.max(0, queue[0].at - now()));
		});
	};
	const server = net.createServer((client) => {
		client.setNoDelay(true);
		const upstream = net.connect(targetPort, '127.0.0.1');
		upstream.setNoDelay(true);
		const conn = { client, upstream, frozen: false };
		conns.add(conn);
		totals.connections++;
		pipe(client, upstream, 'up', conn);
		pipe(upstream, client, 'down', conn);
		const end = () => {
			conns.delete(conn);
			// A frozen connection says nothing to the phone, as a dead link would not.
			if (!conn.frozen) {
				client.destroy();
				upstream.destroy();
			}
		};
		client.on('close', end);
		upstream.on('close', end);
		client.on('error', () => undefined);
		upstream.on('error', () => undefined);
	});
	return new Promise((resolve) => {
		server.listen(0, '127.0.0.1', () => {
			const proxy = {
				port: server.address().port,
				url: `ws://127.0.0.1:${server.address().port}/`,
				totals,
				/** The network drops: both ends see the connection go. */
				cut: () => {
					for (const c of conns) {
						c.client.destroy();
						c.upstream.destroy();
					}
				},
				/** The link goes dead silently: nothing more passes, nobody is told. */
				freeze: () => {
					for (const c of conns) c.frozen = true;
				},
				/** Lets frozen connections go (cleanup). */
				release: () => {
					for (const c of conns) {
						if (!c.frozen) continue;
						c.upstream.destroy();
						c.client.destroy();
					}
				},
				destroyAll: () => {
					for (const c of conns) {
						c.upstream.destroy();
						c.client.destroy();
					}
				},
				close: () =>
					new Promise((done) => {
						proxy.destroyAll();
						server.close(() => done());
					}),
			};
			cleanup.proxies.push(proxy);
			resolve(proxy);
		});
	});
}

// --------------------------------------------------------------- bundle ----

async function loadHarness(scratch) {
	const file = join(scratch, 'relay-harness.cjs');
	await esbuild.build({
		entryPoints: [join(here, 'relay-harness.ts')],
		bundle: true,
		platform: 'node',
		format: 'cjs',
		target: 'node22',
		outfile: file,
		logLevel: 'error',
		alias: { obsidian: join(repo, 'tests', 'fixtures', 'obsidian.ts') },
		external: ['electron'],
	});
	const harness = await import(pathToFileURL(file).href);
	return harness.default ?? harness;
}

// ------------------------------------------------------------------ main ----

let H = null;

/** What a plaintext chunk is, from its first bytes. */
function nameChunk(chunk) {
	const p = chunk.preview ?? '';
	const method = /"method":"([^"]+)"/.exec(p);
	if (method) return method[1];
	if (/"result"/.test(p)) return 'reply';
	if (/"error"/.test(p)) return 'error reply';
	return 'stream';
}

async function main() {
	const scratch = mkdtempSync('/tmp/oh-test-relay-' + process.pid + '-');
	cleanup.scratch = scratch;
	const head = spawnSync('git', ['-C', repo, 'log', '-1', '--format=%h %s'], { encoding: 'utf8' }).stdout.trim();
	console.log(`# relay-bench at ${head}`);
	console.log(`# relay-bench: ${options.runs} runs, links ${options.rtts.map((r) => (r ? `${r} ms RTT` : 'direct')).join(', ')}${options.mbps ? `, ${options.mbps} Mbit/s cap` : ''}, ${new Date().toISOString()}`);

	const status = (() => {
		try {
			return JSON.parse(execFileSync(options.hc, ['server', 'status'], { encoding: 'utf8' }));
		} catch {
			return null;
		}
	})();
	if (!status) {
		console.log('No hc core runs here. This benchmark never starts one; start it yourself and re-run.');
		return;
	}
	const corePid = status.pid;
	console.log(`core: ${status.core?.name ?? '?'} hc ${status.version}, pid ${corePid}, ${status.live} live terminals`);

	const bin = await buildRelay(scratch);
	H = await loadHarness(scratch);
	const NodeWebSocket = globalThis.WebSocket;
	const relay = new BenchRelay(bin, scratch, options.hc);
	cleanup.relay = relay;
	await relay.configure();
	const coldStart = await relay.start();
	const paired = await relay.pair(H, NodeWebSocket);
	console.log(`bench relay ${paired.version} on 127.0.0.1:${relay.port} (pid ${relay.pid}), started in ${fmt(coldStart)} ms; paired device ${paired.deviceId} in ${fmt(paired.ms)} ms`);

	const wire = new H.Wire();
	const keys = paired.keys;
	const dial = (url) => H.mobileConnect({ url, keys, wire, timeoutMs: 60000 });

	// The direct client: the same HcClient over a local `hc connect`.
	const direct = await H.directConnect(options.hc, wire);
	cleanup.direct = direct;

	// Transcripts, in the scratch folder the core reads them from.
	const files = [];
	if (want('transcripts') || want('resume') || want('cost')) {
		const dir = join(scratch, 'files');
		mkdirSync(dir);
		for (const mb of options.sizes) {
			const name = `oh-test-${mb}mb.jsonl`;
			const path = join(dir, name);
			files.push({ mb, name, path, ...writeTranscript(path, mb * 1024 * 1024, mb) });
		}
		console.log(`synthetic transcripts: ${files.map((f) => `${f.mb} MB = ${fmtBytes(f.bytes)}, ${f.lines} lines`).join('; ')}`);
	}

	const crypto = want('crypto') ? H.cryptoCost(16) : null;

	for (const rtt of options.rtts) {
		const proxy = rtt > 0 ? await startProxy(relay.port, rtt, options.mbps) : null;
		const url = proxy ? proxy.url : relay.url;
		const link = rtt > 0 ? `emulated ${rtt} ms RTT${options.mbps ? `, ${options.mbps} Mbit/s` : ''}` : 'direct to the relay (loopback, no proxy)';
		console.log(`\n## Link: ${link}`);
		const tag = `rtt${rtt}`;

		// ---------------------------------------------------- 1. connect ----
		let main = null;
		{
			const runs = want('connect') ? options.runs : 1;
			const ms = { open: [], noise: [], noiseRtt: [], hello: [], helloRtt: [], connected: [], snapshot: [], spaces: [], list: [], bytesIn: [], bytesOut: [], msgsIn: [], msgsOut: [], tcpIn: [], tcpOut: [] };
			let example = null;
			for (let i = 0; i < runs; i++) {
				wire.label = `connect ${tag} ${i}`;
				const sockBefore = wire.sockets.length;
				const tcpBefore = proxy ? { ...proxy.totals } : null;
				const c = await dial(url);
				const sock = wire.sockets[sockBefore];
				const stream = wire.streams.find((s) => s.label === wire.label);
				const t0 = c.t0;
				const listAt = c.t0 + c.marks.find((m) => m.what === 'agent list available').at;
				const outs = sock.messages.filter((m) => m.dir === 'out');
				const ins = sock.messages.filter((m) => m.dir === 'in');
				// Message 1 out, message 2 in; then hc's hello out (sealed) and its reply in.
				const helloOut = outs[1]?.at;
				const helloIn = ins[1]?.at;
				ms.open.push(sock.opened - t0);
				ms.noise.push(sock.msg2 - t0);
				ms.noiseRtt.push(sock.msg2 - sock.msg1);
				ms.hello.push(helloIn - t0);
				ms.helloRtt.push(helloIn - helloOut);
				ms.connected.push(c.connectedAt[0] - t0);
				ms.snapshot.push(c.snapshots[0].at - t0);
				ms.spaces.push(c.marks.find((m) => m.what.startsWith('spaces read')).at);
				ms.list.push(listAt - t0);
				const t = H.tally(sock.messages, -Infinity, listAt);
				ms.bytesIn.push(t.in);
				ms.bytesOut.push(t.out);
				ms.msgsIn.push(t.msgsIn);
				ms.msgsOut.push(t.msgsOut);
				if (proxy) {
					ms.tcpIn.push(proxy.totals.down - tcpBefore.down);
					ms.tcpOut.push(proxy.totals.up - tcpBefore.up);
				}
				if (i === runs - 1) {
					example = { c, sock, stream, listAt };
					main = c;
					main.sock = sock;
					main.stream = stream;
				} else {
					c.dispose();
					await sleep(50);
				}
			}
			if (want('connect')) {
				for (const [k, v] of Object.entries(ms)) record(`${tag}.connect.${k}`, v);
				table(`1a. Connect from nothing to "agent list available" (${link}; ms from \`new MobileConnection\` + \`start()\`, median [min–max], n=${runs})`, ['milestone', 'ms from start', 'this step'], [
					['WebSocket open (TCP + HTTP upgrade)', statCell(ms.open), statCell(ms.open)],
					['Noise IK done (message 2 in)', statCell(ms.noise), statCell(ms.noiseRtt)],
					['hc hello answered (relay starts `hc connect` on it)', statCell(ms.hello), statCell(ms.helloRtt)],
					['events.subscribe answered (snapshot, connected)', statCell(ms.connected), statCell(ms.connected.map((v, i) => v - ms.hello[i]))],
					['doc.get herdr-app answered (spaces read)', statCell(ms.spaces), statCell(ms.spaces.map((v, i) => v - ms.connected[i]))],
					['agent list available', statCell(ms.list), ''],
				]);
				if (rtt === 0) {
					// The same client straight over a local `hc connect`: what the relay and the WebSocket add.
					const hello = [];
					const up = [];
					for (let i = 0; i < runs; i++) {
						const d = await H.directConnect(options.hc, wire);
						hello.push(d.hello - d.t0);
						up.push(d.connected - d.t0);
						d.dispose();
					}
					record('direct.connect.hello', hello);
					record('direct.connect.connected', up);
					table('1a′. For comparison: the same HcClient over a local `hc connect` (ms from spawn)', ['milestone', 'ms'], [
						['hello answered (spawn + hello)', statCell(hello)],
						['events.subscribe answered', statCell(up)],
					]);
				}
				table(`1b. Bytes for one connect (${link})`, ['measure', 'median'], [
					['WebSocket payload in (ciphertext)', fmtBytes(median(ms.bytesIn))],
					['WebSocket payload out', fmtBytes(median(ms.bytesOut))],
					['messages in / out', `${median(ms.msgsIn)} / ${median(ms.msgsOut)}`],
					...(proxy ? [['TCP bytes in / out (incl. HTTP upgrade, WS framing)', `${fmtBytes(median(ms.tcpIn))} / ${fmtBytes(median(ms.tcpOut))}`]] : []),
				]);
				// One connect, message by message.
				const { c, sock, stream } = example;
				const rows = [];
				// Message 1 and 2 are Noise's; after them each message carries one
				// plaintext chunk, in order (a chunk over 64 KB would be several).
				const chunks = { out: stream ? stream.chunks.filter((ch) => ch.dir === 'out') : [], in: stream ? stream.chunks.filter((ch) => ch.dir === 'in') : [] };
				const seen = { out: 0, in: 0 };
				for (const m of sock.messages.filter((m) => m.at <= example.listAt + 1)) {
					const n = seen[m.dir]++;
					const what = n === 0 ? `Noise message ${m.dir === 'out' ? 1 : 2}` : chunks[m.dir][n - 1] ? nameChunk(chunks[m.dir][n - 1]) : '';
					rows.push([fmt(m.at - c.t0), m.dir === 'out' ? '→ relay' : '← relay', fmtBytes(m.bytes), what]);
				}
				table(`1c. One connect, every WebSocket message (${link})`, ['ms', 'dir', 'bytes', 'carries'], rows);
			}
		}
		cleanup.mobiles.push(main);
		const client = main.connection.client;
		const mainSock = main.sock;
		const mainStream = main.stream;

		// ---------------------------------------- 3. steady state (direct only) ----
		if (rtt === 0 && want('rpc')) {
			const calls = [
				['server.status', {}, 30],
				['terminal.list', {}, 10],
				['doc.get', { name: 'herdr-app' }, 10],
			];
			const rows = [];
			for (const [method, params, n] of calls) {
				const viaRelay = [];
				const straight = [];
				for (let i = 0; i < n; i++) {
					viaRelay.push(await H.timeRequest(client, method, params));
					straight.push(await H.timeRequest(direct.client, method, params));
				}
				record(`relay.rpc.${method}`, viaRelay);
				record(`direct.rpc.${method}`, straight);
				rows.push([method, statCell(viaRelay), statCell(straight), fmt(median(viaRelay) - median(straight))]);
			}
			table('3a. Steady-state round trip over an open connection, relay vs straight to the core (ms, loopback)', ['method', 'through the relay', 'local hc connect', 'relay adds'], rows);
		}
		if (rtt === 0 && (want('events') || want('prompt'))) {
			const rows = [];
			if (want('events')) {
				const relayCreated = [];
				const directCreated = [];
				const relayLabels = [];
				const directLabels = [];
				for (let i = 0; i < options.runs; i++) {
					const name = `oh-test-relay-ev${process.pid % 1000}-${i}`;
					const t = H.now();
					const result = await direct.client.request('terminal.run', { argv: ['sh', '-c', 'exec cat >/dev/null'], name, wait: false });
					const address = result?.address ?? result?.terminal?.address;
					cleanup.terminals.add(address);
					relayCreated.push((await H.waitEvent(main.events, (e) => e.type === 'created' && e.address === address, t)) - t);
					directCreated.push((await H.waitEvent(direct.events, (e) => e.type === 'created' && e.address === address, t)) - t);
					const tl = H.now();
					await direct.client.request('terminal.label', { terminal: address, labels: { 'oh-test.bench': String(i) } });
					relayLabels.push((await H.waitEvent(main.events, (e) => e.type === 'labels' && e.address === address, tl)) - tl);
					directLabels.push((await H.waitEvent(direct.events, (e) => e.type === 'labels' && e.address === address, tl)) - tl);
					await removeTerminal(address);
				}
				record('relay.events.created', relayCreated);
				record('direct.events.created', directCreated);
				rows.push(['terminal.run (oh-test) → `created` event seen', statCell(relayCreated), statCell(directCreated)]);
				rows.push(['terminal.label → `labels` event seen', statCell(relayLabels), statCell(directLabels)]);
			}
			if (want('prompt')) {
				const name = `oh-test-relay-prompt${process.pid % 1000}`;
				const result = await direct.client.request('terminal.run', { argv: ['sh', '-c', 'exec cat >/dev/null'], name, wait: false });
				const address = result?.address ?? result?.terminal?.address;
				cleanup.terminals.add(address);
				await sleep(800);
				const sender = H.mobileSender(main);
				const plain = [];
				const held = [];
				const straight = [];
				const rpcsPer = [];
				for (let i = 0; i < options.runs; i++) {
					const before = main.rpcs.length;
					let t = H.now();
					await sender.send(address, `oh-test prompt ${i}`);
					plain.push(H.now() - t);
					rpcsPer.push(main.rpcs.slice(before).map((r) => r.method).join(' + '));
					t = H.now();
					await sender.send(address, `oh-test held ${i}`, [], { held: true }).catch(() => undefined);
					held.push(H.now() - t);
					t = H.now();
					await direct.client.request('terminal.send', { terminal: address, text: `oh-test direct ${i}` });
					straight.push(H.now() - t);
				}
				record('relay.prompt.send', plain);
				record('relay.prompt.held', held);
				record('direct.prompt.send', straight);
				rows.push([`prompt sent (${rpcsPer[0]}), deliveringSender`, statCell(plain), statCell(straight)]);
				rows.push(['queued prompt sent when ready (held: terminal.get + terminal.send)', statCell(held), '-']);
				await removeTerminal(address);
			}
			table('3b. Prompt and event latency, relay vs straight to the core (ms from the request, loopback)', ['step', 'through the relay', 'local hc connect'], rows);
		}

		// -------------------------------------------------- 2. transcripts ----
		if (want('transcripts') && files.length) {
			// The app's device-wide cache, for the warm reopens; every cold open gets a fresh source.
			const appCache = new H.HcTranscriptCache();
			const rows = [];
			const costRows = [];
			const compRows = [];
			for (const file of files) {
				const opens = [];
				const reads = [];
				const bytesIn = [];
				const bytesOut = [];
				const plainIn = [];
				const delivered = [];
				const hcConnPid = Math.max(0, ...childrenOf(relay.pid));
				const cpuStart = [cpuMs(relay.pid), cpuMs(hcConnPid), cpuMs(corePid)];
				let last = null;
				for (let i = 0; i < options.runs; i++) {
					const rpcBefore = main.rpcs.length;
					const t0 = H.now();
					const capture = i === 0 ? (mainStream.capture = []) : null;
					if (i === 0) wire.cipherCapture = [];
					const opened = await H.openTail(H.mobileSource(main), file.path);
					const t1 = H.now();
					mainStream.capture = null;
					const cipher = wire.cipherCapture;
					wire.cipherCapture = null;
					opens.push(opened.ms);
					reads.push(main.rpcs.slice(rpcBefore).filter((r) => r.method === 'file.read').length);
					const w = H.tally(mainSock.messages, t0, t1);
					bytesIn.push(w.in);
					bytesOut.push(w.out);
					plainIn.push(H.tally(mainStream.chunks, t0, t1).in);
					delivered.push(opened.delivered.reduce((a, l) => a + Buffer.byteLength(l) + 1, 0));
					if (capture) {
						const plain = Buffer.concat(capture);
						const raw = Buffer.from(opened.delivered.join('\n') + '\n');
						const cipherBuf = Buffer.concat(cipher ?? []);
						compRows.push([
							`${file.mb} MB, tail open`,
							fmtBytes(raw.length),
							fmtBytes(plain.length),
							fmtBytes(zlib.deflateRawSync(plain, { level: 6 }).length),
							fmtBytes(zlib.brotliCompressSync(plain, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } }).length),
							`${(zlib.deflateRawSync(cipherBuf).length / Math.max(1, cipherBuf.length)).toFixed(3)}`,
						]);
					}
					if (last) last.stream.close();
					last = opened;
				}
				// Warm: the same file again on a source over the app's cache, after a first open filled it.
				const warm = [];
				const warmReads = [];
				{
					const first = await H.openTail(H.mobileSource(main, appCache), file.path);
					first.stream.close();
					for (let i = 0; i < Math.min(5, options.runs); i++) {
						const rpcBefore = main.rpcs.length;
						const opened = await H.openTail(H.mobileSource(main, appCache), file.path);
						warm.push(opened.ms);
						await sleep(200);
						warmReads.push(main.rpcs.slice(rpcBefore).filter((r) => r.method === 'file.read').length);
						opened.stream.close();
					}
				}
				await sleep(30);
				const cpuEnd = [cpuMs(relay.pid), cpuMs(hcConnPid), cpuMs(corePid)];
				const perOpen = cpuEnd.map((v, k) => (v - cpuStart[k]) / options.runs);
				// Follow-up: a few lines appended, the tail kicked as a status event would.
				const follow = [];
				const followIn = [];
				const followReads = [];
				for (let i = 0; i < Math.min(3, options.runs); i++) {
					appendFileSync(file.path, appendText(100 + i));
					const rpcBefore = main.rpcs.length;
					const t0 = H.now();
					const r = await H.kickAndWait(last, false);
					follow.push(r.ms);
					followIn.push(H.tally(mainSock.messages, t0, H.now()).in);
					followReads.push(main.rpcs.slice(rpcBefore).filter((x) => x.method === 'file.read').length);
				}
				// The core's whole-file cost alone: one line from the head, relay and direct.
				const head = [];
				const headDirect = [];
				for (let i = 0; i < options.runs; i++) {
					head.push(await H.timeRequest(client, 'file.read', { path: file.path, offset: 1, limit: 1 }));
					headDirect.push(await H.timeRequest(direct.client, 'file.read', { path: file.path, offset: 1, limit: 1 }));
				}
				// The idle poll a working agent's tab runs (anchored on the last line).
				const polls = [];
				const lines = file.lines + 0;
				for (let i = 0; i < Math.min(5, options.runs); i++) polls.push(await H.timeRequest(client, 'file.read', { path: file.path, offset: Math.max(1, lines - 1), limit: 4000 }));
				last.stream.close();
				for (const [k, v] of Object.entries({ open: opens, follow, head, poll: polls })) record(`${tag}.transcript.${file.mb}.${k}`, v);
				rows.push([
					`${file.mb} MB`,
					statCell(opens),
					`${statCell(warm)}, ${median(warmReads)} reads`,
					String(median(reads)),
					`${fmtBytes(median(bytesIn))} / ${fmtBytes(median(bytesOut))}`,
					fmtBytes(median(delivered)),
					statCell(follow),
					`${median(followReads)} / ${fmtBytes(median(followIn))}`,
					statCell(polls),
					statCell(head),
					rtt === 0 ? statCell(headDirect) : '-',
				]);
				costRows.push([`${file.mb} MB`, fmt(perOpen[0]), fmt(perOpen[1]), fmt(perOpen[2]), fmt(perOpen[2] / Math.max(1, median(reads)))]);
			}
			// The largest file's last open, read by read: these are serial.
			const big = files[files.length - 1];
			{
				const rpcBefore = main.rpcs.length;
				const t0 = H.now();
				const opened = await H.openTail(H.mobileSource(main), big.path);
				opened.stream.close();
				const reads = main.rpcs.slice(rpcBefore).filter((r) => r.method === 'file.read' && r.answered !== null);
				table(`2b. One open of the ${big.mb} MB file, read by read (${link})`, ['#', 'sent (ms)', 'answered (ms)', 'took', 'what'], reads.map((r, i) => [String(i + 1), fmt(r.sent - t0), fmt(r.answered - t0), fmt(r.answered - r.sent), r.params ?? '']));
			}
			table(`2a. Opening a transcript through the relay (\`HcTranscriptSource\`, startNearEnd; ${link}; ms, median [min–max], n=${options.runs})`, [
				'file', 'open → first lines (cold)', 'reopen, app cache (paint; reads within 200 ms)', 'file.read calls (cold)', 'WS bytes in / out', 'lines delivered (raw)', 'append → kick → lines', 'follow: reads / bytes in', 'anchored poll (1 read)', 'file.read line 1 (core cost)', 'same, local hc connect',
			], rows);
			if (rtt === 0) {
				table(`5b. CPU per transcript open (ms of CPU, user + system, mean over ${options.runs} opens; the core's includes its other clients)`, ['file', 'relay', "relay's hc connect", 'hc core', 'core per file.read'], costRows);
				table('6b. Compression of what one tail open carries (bytes)', ['what', 'lines delivered (raw JSONL)', 'hc stream (plaintext JSON-RPC)', 'deflate-raw (level 6)', 'brotli (q5)', 'deflate ratio of the ciphertext'], compRows);
			}
		}

		// ----------------------------------------------------- 4. resume ----
		if (want('resume')) {
			// Resume needs a proxy even on the direct link, to cut or freeze the socket.
			// Its own proxy, so cutting and freezing never touch the main connection.
			const rproxy = await startProxy(relay.port, rtt, options.mbps);
			const rows = [];
			const runs = Math.min(5, options.runs);
			const scenarios = {
				alive: { list: [], bytes: [], what: [] },
				cut: { list: [], bytes: [], what: [] },
				cutBackoff: { list: [], bytes: [], what: [] },
				frozen: { list: [], bytes: [], what: [] },
			};
			const file = files.find((f) => f.mb === 10) ?? files[0];
			const resumeCache = new H.HcTranscriptCache();
			for (let i = 0; i < runs; i++) {
				wire.label = `resume ${tag} ${i}`;
				const c = await H.mobileConnect({ url: rproxy.url, keys, wire, timeoutMs: 60000 });
				// An open native tab: its tail follows the file across the reconnect.
				const tail = file ? await H.openTail(H.mobileSource(c, resumeCache), file.path) : null;
				await sleep(300);
				const measure = async (scenario, act) => {
					const rpcBefore = c.rpcs.length;
					const sockBefore = wire.sockets.length;
					const t0 = H.now();
					const until = await act(t0);
					await sleep(1500);
					const socks = wire.sockets.slice(Math.max(0, sockBefore - 1));
					const bytes = socks.reduce((a, s) => a + H.tally(s.messages, t0, Infinity).in, 0);
					const methods = {};
					for (const r of c.rpcs.slice(rpcBefore)) methods[r.method] = (methods[r.method] ?? 0) + 1;
					scenario.list.push(until - t0);
					scenario.bytes.push(bytes);
					scenario.what.push(Object.entries(methods).map(([m, n]) => `${m}×${n}`).join(', ') + (wire.sockets.length > sockBefore ? ', new socket + hello + snapshot' : ''));
				};
				// App back in front, the socket still good: one check.
				await measure(scenarios.alive, async (t0) => {
					// checkAlive asks `server.status` on the connection itself, not
					// through client.request: its answer is the next chunk in.
					const stream = wire.streams.filter((x) => x.label === wire.label).at(-1);
					c.connection.resumed();
					for (;;) {
						const answer = stream.chunks.find((ch) => ch.dir === 'in' && ch.at >= t0);
						if (answer) return answer.at;
						await sleep(1);
					}
				});
				// The network dropped the socket while the app was frozen; resumed() cuts the backoff.
				await measure(scenarios.cut, async (t0) => {
					rproxy.cut();
					while (c.connection.state === 'connected') await sleep(1);
					const t = H.now();
					c.connection.resumed();
					return (await c.listAvailable(t)) - (t - t0);
				});
				// The same without resumed(): the client's own backoff (1 s first).
				await measure(scenarios.cutBackoff, async () => {
					rproxy.cut();
					while (c.connection.state === 'connected') await sleep(1);
					return c.listAvailable(H.now() - 1);
				});
				// The socket died without saying so (frozen app, iOS): resumed() checks, waits, redials.
				await measure(scenarios.frozen, async (t0) => {
					rproxy.freeze();
					c.connection.resumed();
					return c.listAvailable(t0);
				});
				rproxy.release();
				tail?.stream.close();
				c.dispose();
				await sleep(100);
			}
			const label = {
				alive: 'app back, socket alive: resumed() → server.status',
				cut: 'socket dropped while away, relay up: resumed() → list again',
				cutBackoff: 'same, no resumed(): the client’s 1 s backoff',
				frozen: 'socket dead silently (frozen app): resumed() → 3 s check → redial → list',
			};
			for (const [k, s] of Object.entries(scenarios)) {
				record(`${tag}.resume.${k}`, s.list);
				rows.push([label[k], statCell(s.list), fmtBytes(median(s.bytes)), s.what[s.what.length - 1] ?? '']);
			}
			table(`4a. Resume with a native tab open on the ${file?.mb ?? '-'} MB transcript (${link}; ms, n=${runs})`, ['scenario', 'until done / list available', 'bytes in after', 'what was asked'], rows);
			await rproxy.close();
		}

		// The relay restarted while the phone was away (an update, a reboot):
		// the first connect after it starts, against one to a relay that stayed up.
		if (want('resume')) {
			const warm = [];
			const cold = [];
			const coldStarts = [];
			const runs = Math.min(5, options.runs);
			main.dispose();
			cleanup.mobiles = cleanup.mobiles.filter((m) => m !== main);
			await sleep(200);
			for (let i = 0; i < runs; i++) {
				wire.label = `warm ${tag} ${i}`;
				let c = await dial(url);
				warm.push(c.marks.find((m) => m.what === 'agent list available').at);
				c.dispose();
				await sleep(300);
				await relay.stop();
				coldStarts.push(await relay.start());
				wire.label = `cold ${tag} ${i}`;
				c = await dial(url);
				cold.push(c.marks.find((m) => m.what === 'agent list available').at);
				c.dispose();
				await sleep(300);
			}
			record(`${tag}.resume.relayWarm`, warm);
			record(`${tag}.resume.relayCold`, cold);
			table(`4b. Connect after the relay stayed up vs. after it restarted (${link}; ms to agent list, n=${runs})`, ['case', 'ms'], [
				['relay stayed up', statCell(warm)],
				['first connect after the relay started', statCell(cold)],
				['relay start (spawn → /status answers)', statCell(coldStarts)],
			]);
			wire.label = `main ${tag}`;
			main = await dial(url);
			cleanup.mobiles.push(main);
		}

		// ------------------------------------------- list and snapshot sizes ----
		if (rtt === 0 && want('sizes')) {
			const deflated = (text) => zlib.deflateRawSync(Buffer.from(text), { level: 6 }).length;
			const listOf = (value) => (Array.isArray(value) ? value : Array.isArray(value?.terminals) ? value.terminals : []);
			const snapshot = main.lastSnapshot;
			const live = listOf(await direct.client.request('terminal.list', {}));
			const all = listOf(await direct.client.request('terminal.list', { all: true }));
			const doc = await direct.client.request('doc.get', { name: 'herdr-app' });
			const rows = [];
			for (const [what, value, n] of [
				['events.subscribe snapshot (terminals)', snapshot, snapshot.length],
				['terminal.list {}', live, live.length],
				['terminal.list {all: true}', all, all.length],
				['doc.get herdr-app', doc, ''],
			]) {
				const text = JSON.stringify(value);
				rows.push([what, String(n), fmtBytes(Buffer.byteLength(text)), fmtBytes(deflated(text)), (Buffer.byteLength(text) / deflated(text)).toFixed(1)]);
			}
			table('8a. What the list costs on this core (JSON as the client holds it; deflate-raw level 6)', ['what', 'terminals', 'raw', 'deflated', 'ratio'], rows);
			const addr = (t) => t?.address ?? t?.terminal ?? '';
			const keys = (list) => new Set(list.flatMap((t) => (t && typeof t === 'object' ? Object.keys(t) : [])));
			const snapSet = new Set(snapshot.map(addr));
			const allSet = new Set(all.map(addr));
			const snapKeys = keys(snapshot);
			const allKeys = keys(all);
			table('8b. Is terminal.list {all: true} the snapshot\'s set and shape?', ['check', 'result'], [
				['in the snapshot, not in the list', [...snapSet].filter((a) => !allSet.has(a)).join(', ') || 'none'],
				['in the list, not in the snapshot', [...allSet].filter((a) => !snapSet.has(a)).join(', ') || 'none'],
				['fields only in the snapshot', [...snapKeys].filter((k) => !allKeys.has(k)).join(', ') || 'none'],
				['fields only in the list', [...allKeys].filter((k) => !snapKeys.has(k)).join(', ') || 'none'],
			]);
		}

		// ------------------------------------------------------ 5. cost ----
		if (rtt === 0 && want('cost')) {
			const hcConn = childrenOf(relay.pid);
			const r0 = cpuMs(relay.pid);
			const h0 = hcConn.map(cpuMs);
			const c0 = cpuMs(corePid);
			const rssStart = rssKb(relay.pid);
			const t = H.now();
			await sleep(options.idleSeconds * 1000);
			const secs = (H.now() - t) / 1000;
			const idleRows = [
				['relay CPU while idle, one client attached', `${fmt((cpuMs(relay.pid) - r0) / secs)} ms/s`],
				[`relay's hc connect (${hcConn.length}) CPU while idle`, `${fmt(hcConn.map(cpuMs).reduce((a, v, i) => a + v - h0[i], 0) / secs)} ms/s`],
				['hc core CPU over the same window (all clients, not only ours)', `${fmt((cpuMs(corePid) - c0) / secs)} ms/s`],
				['relay RSS', `${fmt(rssStart / 1024)} → ${fmt(rssKb(relay.pid) / 1024)} MB`],
				["relay's hc connect RSS", hcConn.map((p) => `${fmt(rssKb(p) / 1024)} MB`).join(', ')],
				['WebSocket bytes in while idle (heartbeats)', fmtBytes(H.tally(wire.sockets[wire.sockets.length - 1].messages, t, Infinity).in)],
			];
			table(`5a. Relay cost while idle (${fmt(secs)} s sample)`, ['measure', 'value'], idleRows);
		}

		main.dispose();
		cleanup.mobiles = cleanup.mobiles.filter((m) => m !== main);
		if (proxy) await proxy.close();
		await sleep(300);
	}

	if (want('corpus') && existsSync(options.corpus)) {
		const c = corpusStats(options.corpus);
		if (c.files) {
			table(`9. Real transcript tails: the newest 256 KiB of the ${c.files} largest of ${c.of} transcripts over 256 KiB in ${options.corpus}, wrapped as a file.read reply (sizes only)`, ['measure', 'value'], [
				['lines, raw', fmtBytes(c.raw)],
				['as file.read replies (JSON string escaping)', `${fmtBytes(c.wrapped)} (+${((c.wrapped / c.raw - 1) * 100).toFixed(1)} %)`],
				['deflate-raw level 6', `${fmtBytes(c.deflated)}, ratio ${c.ratio.toFixed(2)} overall`],
				['ratio per tail: p10 / median / p90', `${c.ratioP10.toFixed(2)} / ${c.ratioMedian.toFixed(2)} / ${c.ratioP90.toFixed(2)}`],
				['deflate / inflate per 256 KiB tail, Node zlib (not a phone)', `${fmt(c.deflateMsPer)} / ${fmt(c.inflateMsPer)} ms`],
				['share of line bytes in JSON strings over 16 KiB', `${(c.bigStringShare * 100).toFixed(1)} %`],
			]);
		}
	}

	if (crypto) {
		table('7. The phone’s own crypto, measured in this Node (pure-JS @noble, as on the phone; a phone is slower)', ['measure', 'value'], [
			['IK handshake, client half + in-process responder', `${fmt(crypto.handshakeMs)} ms`],
			['ChaCha20-Poly1305 open (decrypt), 64 KB messages', `${fmt(crypto.openMBps)} MB/s`],
			['ChaCha20-Poly1305 seal (encrypt)', `${fmt(crypto.sealMBps)} MB/s`],
		]);
	}
	console.log(`\nbench relay: started ${relay.starts.length} times, start times ${relay.starts.map(fmt).join(', ')} ms`);
}

/**
 * The newest `tailBytes` of the largest transcripts in `dir`, as `file.read`
 * would carry them: deflate ratio and cost, and the share of bytes in long
 * strings. Reads only; reports sizes, never content.
 */
function corpusStats(dir, { minBytes = 256 * 1024, tailBytes = 256 * 1024, max = 400 } = {}) {
	const files = [];
	const walk = (d) => {
		let entries;
		try {
			entries = readdirSync(d, { withFileTypes: true });
		} catch {
			return;
		}
		for (const e of entries) {
			const p = join(d, e.name);
			if (e.isDirectory()) walk(p);
			else if (e.name.endsWith('.jsonl')) {
				const size = statSync(p).size;
				if (size >= minBytes) files.push({ p, size });
			}
		}
	};
	walk(dir);
	files.sort((a, b) => b.size - a.size);
	const pick = files.slice(0, max);
	let raw = 0, wrapped = 0, deflated = 0, deflateMs = 0, inflateMs = 0, bigStr = 0, linesBytes = 0;
	const ratios = [];
	for (const f of pick) {
		const fd = openSync(f.p, 'r');
		const n = Math.min(tailBytes, f.size);
		const buf = Buffer.alloc(n);
		readSync(fd, buf, 0, n, f.size - n);
		closeSync(fd);
		let text = buf.toString('utf8');
		const nl = text.indexOf('\n');
		if (f.size > n && nl >= 0) text = text.slice(nl + 1);
		// As file.read carries it: the lines as one JSON string in a reply.
		const reply = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { text, first: 1, last: 2, lines: 2 } }));
		let t = performance.now();
		const d = zlib.deflateRawSync(reply, { level: 6 });
		deflateMs += performance.now() - t;
		t = performance.now();
		zlib.inflateRawSync(d);
		inflateMs += performance.now() - t;
		raw += Buffer.byteLength(text);
		wrapped += reply.length;
		deflated += d.length;
		ratios.push(reply.length / d.length);
		for (const line of text.split('\n')) {
			if (!line) continue;
			linesBytes += Buffer.byteLength(line) + 1;
			let value;
			try {
				value = JSON.parse(line);
			} catch {
				continue;
			}
			const visit = (v) => {
				if (typeof v === 'string') {
					if (v.length > 16384) bigStr += Buffer.byteLength(JSON.stringify(v));
				} else if (Array.isArray(v)) v.forEach(visit);
				else if (v && typeof v === 'object') Object.values(v).forEach(visit);
			};
			visit(value);
		}
	}
	ratios.sort((a, b) => a - b);
	const q = (x) => ratios[Math.min(ratios.length - 1, Math.floor(x * (ratios.length - 1) + 0.5))];
	return {
		files: pick.length,
		of: files.length,
		raw,
		wrapped,
		deflated,
		ratio: wrapped / deflated,
		ratioMedian: q(0.5),
		ratioP10: q(0.1),
		ratioP90: q(0.9),
		deflateMsPer: deflateMs / pick.length,
		inflateMsPer: inflateMs / pick.length,
		bigStringShare: bigStr / linesBytes,
	};
}

async function removeTerminal(address) {
	const client = cleanup.direct?.client;
	if (!client || !address) return;
	await client.request('terminal.kill', { terminal: address }).catch(() => undefined);
	await sleep(100);
	try {
		await client.request('terminal.rm', { terminal: address });
		cleanup.terminals.delete(address);
	} catch (error) {
		if (/not_found|not found/i.test(String(error?.message ?? error))) cleanup.terminals.delete(address);
	}
}

let finished = false;
async function finish() {
	if (finished) return;
	finished = true;
	const report = [];
	for (const address of [...cleanup.terminals]) await removeTerminal(address);
	// Any oh-test-relay terminal this run may have lost track of.
	try {
		const list = await cleanup.direct?.client.request('terminal.list', {});
		const all = Array.isArray(list) ? list : (list?.terminals ?? []);
		for (const t of all) if (typeof t?.name === 'string' && t.name.startsWith(`oh-test-relay-`) && t.name.includes(String(process.pid % 1000))) await removeTerminal(t.address);
	} catch {
		// no client
	}
	for (const m of cleanup.mobiles) m?.dispose();
	cleanup.direct?.dispose();
	for (const p of cleanup.proxies) await p.close().catch(() => undefined);
	cleanup.pairProc?.kill('SIGTERM');
	const relayPid = cleanup.relay?.pid;
	const children = relayPid ? childrenOf(relayPid) : [];
	await cleanup.relay?.stop();
	if (relayPid) {
		await sleep(200);
		const left = children.filter((pid) => existsSync(`/proc/${pid}`));
		report.push(`bench relay pid ${relayPid} ${existsSync(`/proc/${relayPid}`) ? 'STILL RUNNING' : 'stopped'}${left.length ? `, hc connect left: ${left.join(', ')}` : ''}`);
	}
	if (cleanup.scratch) {
		rmSync(cleanup.scratch, { recursive: true, force: true });
		report.push(`scratch ${cleanup.scratch} ${existsSync(cleanup.scratch) ? 'LEFT' : 'removed'}`);
	}
	if (options.json) writeFileSync(options.json, JSON.stringify(samples, null, 1));
	console.log(`\nCleanup: ${report.join('; ')}${cleanup.terminals.size ? `; terminals NOT removed: ${[...cleanup.terminals].join(', ')}` : '; no oh-test-relay terminals left'}`);
}

process.on('SIGINT', async () => {
	console.error('interrupted, cleaning up');
	await finish();
	process.exit(130);
});

try {
	await main();
} catch (error) {
	console.error(`\nbench failed: ${error?.stack ?? error}`);
	process.exitCode = 1;
} finally {
	await finish();
	process.exit(process.exitCode ?? 0);
}
