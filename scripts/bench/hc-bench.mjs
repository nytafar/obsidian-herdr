#!/usr/bin/env node
/**
 * Where the wall-clock time goes when Gjetr talks to a herdr-core (`hc`)
 * runtime, locally or over SSH. Drives the plugin's own modules from Node
 * (`harness.ts`, bundled with esbuild, `obsidian` stubbed), so a fix to the
 * plugin is measured by re-running this.
 *
 *   node scripts/bench/hc-bench.mjs <ssh-target|local> [options]
 *
 *   --runs N          repetitions of each timed step (default 7)
 *   --sizes 1,10,50   synthetic transcript sizes in MB (default 1,10,50)
 *   --only a,b        suites: link, connect, rpc, events, transcripts, attach, experiments
 *   --binary PATH     hc on the remote (default: hc.exe on Windows, herdr-core's lookup elsewhere)
 *   --local-hc PATH   hc on this machine for `local` (default: discovery, as the plugin does)
 *   --json FILE       also write every sample as JSON
 *
 * It creates only `oh-test-perf-*` terminals (removed by address) and one
 * scratch folder (`C:\oh-test\oh-test-perf-<pid>` on Windows,
 * `/tmp/oh-test-perf-<pid>` elsewhere), removed at the end, also on Ctrl-C.
 * It never starts, stops or restarts an hc server: a remote without a
 * running core is reported and the suites that need one are skipped.
 */

import esbuild from 'esbuild';
import { execFile, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, appendFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import net from 'node:net';
import { performance } from 'node:perf_hooks';
import { appendText, writeTranscript } from './transcripts.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..', '..');
const now = () => performance.now();

// ----------------------------------------------------------------- args ----

function parseArgs(argv) {
	const options = { target: null, runs: 7, sizes: [1, 10, 50], only: null, binary: null, localHc: '', json: null };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		const value = () => argv[++i];
		if (arg === '--runs') options.runs = Math.max(1, Number(value()));
		else if (arg === '--sizes') options.sizes = value().split(',').map(Number).filter((n) => n > 0);
		else if (arg === '--only') options.only = new Set(value().split(','));
		else if (arg === '--binary') options.binary = value();
		else if (arg === '--local-hc') options.localHc = value();
		else if (arg === '--json') options.json = value();
		else if (arg === '-h' || arg === '--help') {
			console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0]);
			process.exit(0);
		} else if (!options.target) options.target = arg;
		else throw new Error(`unknown argument ${arg}`);
	}
	if (!options.target) throw new Error('usage: hc-bench.mjs <ssh-target|local> [--runs N] [--sizes 1,10,50] [--only …]');
	return options;
}

const options = parseArgs(process.argv.slice(2));
const remote = options.target !== 'local';
const want = (suite) => !options.only || options.only.has(suite);
const samples = {};
const record = (key, value) => (samples[key] ??= []).push(value);

// ---------------------------------------------------------------- stats ----

function stats(values) {
	const sorted = [...values].filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
	if (!sorted.length) return null;
	const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1) + 0.5))];
	return { n: sorted.length, median: at(0.5), min: sorted[0], max: sorted[sorted.length - 1], p25: at(0.25), p75: at(0.75) };
}

const fmt = (ms) => (ms === null || ms === undefined || !Number.isFinite(ms) ? '-' : ms >= 100 ? ms.toFixed(0) : ms.toFixed(1));
const fmtBytes = (b) =>
	b === null || b === undefined ? '-' : b >= 1048576 ? `${(b / 1048576).toFixed(2)} MB` : b >= 1024 ? `${(b / 1024).toFixed(1)} KB` : `${b} B`;

function statCell(values) {
	const s = stats(values);
	return s ? `${fmt(s.median)} [${fmt(s.min)}–${fmt(s.max)}] n=${s.n}` : '-';
}

function table(title, header, rows) {
	const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i] ?? '').length)));
	const line = (cells) => '| ' + cells.map((c, i) => String(c ?? '').padEnd(widths[i])).join(' | ') + ' |';
	console.log(`\n### ${title}\n`);
	console.log(line(header));
	console.log('|' + widths.map((w) => '-'.repeat(w + 2)).join('|') + '|');
	for (const row of rows) console.log(line(row));
}

// -------------------------------------------------------------- process ----

function run(file, args, { input, timeoutMs = 120000 } = {}) {
	return new Promise((resolve) => {
		const started = now();
		const child = spawn(file, args, { stdio: ['pipe', 'pipe', 'pipe'] });
		let stdout = Buffer.alloc(0);
		let stderr = '';
		let firstOut = null;
		const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
		child.stdout.on('data', (chunk) => {
			firstOut ??= now() - started;
			stdout = Buffer.concat([stdout, chunk]);
		});
		child.stderr.on('data', (chunk) => (stderr += chunk.toString()));
		child.on('close', (code) => {
			clearTimeout(timer);
			resolve({ code, stdout, stderr, ms: now() - started, firstOut });
		});
		if (input !== undefined) child.stdin.end(input);
		else child.stdin.end();
	});
}

const SSH_BASE = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10'];
const ssh = (args, opts) => run('ssh', [...SSH_BASE, options.target, ...args], opts);
const sshRaw = (sshOptions, args, opts) => run('ssh', [...SSH_BASE, ...sshOptions, options.target, ...args], opts);

// --------------------------------------------------------------- bundle ----

async function loadHarness() {
	const out = mkdtempSync(join(tmpdir(), 'oh-test-perf-bundle-'));
	const file = join(out, 'harness.cjs');
	await esbuild.build({
		entryPoints: [join(here, 'harness.ts')],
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
	rmSync(out, { recursive: true, force: true });
	return harness.default ?? harness;
}

// --------------------------------------------------------------- remote ----

/** What the scratch folder and file commands look like on the target. */
async function targetInfo() {
	if (!remote) {
		const dir = mkdtempSync(join(tmpdir(), 'oh-test-perf-'));
		return { windows: false, dir, path: (name) => join(dir, name) };
	}
	const probe = await ssh(['ver']);
	const windows = /Microsoft Windows/i.test(probe.stdout.toString());
	const id = `oh-test-perf-${process.pid}`;
	if (windows) {
		const dir = `C:\\oh-test\\${id}`;
		const made = await ssh([`mkdir ${dir}`]);
		if (made.code !== 0) throw new Error(`could not make ${dir}: ${made.stderr}`);
		return { windows, dir, path: (name) => `${dir}\\${name}`, scpPath: (name) => `C:/oh-test/${id}/${name}` };
	}
	const dir = `/tmp/${id}`;
	await ssh([`mkdir -p ${dir}`]);
	return { windows, dir, path: (name) => `${dir}/${name}`, scpPath: (name) => `${dir}/${name}` };
}

async function upload(info, localFile, name) {
	if (!remote) {
		writeFileSync(info.path(name), readFileSync(localFile));
		return;
	}
	const result = await run('scp', ['-q', ...SSH_BASE, localFile, `${options.target}:${info.scpPath(name)}`], { timeoutMs: 600000 });
	if (result.code !== 0) throw new Error(`scp failed: ${result.stderr}`);
}

/** Appends `text` to a file on the target, outside any timing. */
async function append(info, name, text, scratch) {
	if (!remote) {
		appendFileSync(info.path(name), text);
		return;
	}
	const chunk = join(scratch, 'append.jsonl');
	writeFileSync(chunk, text);
	await upload(info, chunk, 'append.chunk');
	const target = info.path(name);
	const source = info.path('append.chunk');
	const result = info.windows ? await ssh([`type ${source} >> ${target}`]) : await ssh([`cat ${source} >> ${target}`]);
	if (result.code !== 0) throw new Error(`append failed: ${result.stderr}`);
}

async function removeScratch(info) {
	if (!info) return;
	if (!remote) {
		rmSync(info.dir, { recursive: true, force: true });
		return;
	}
	const result = info.windows ? await ssh([`rmdir /s /q ${info.dir}`]) : await ssh([`rm -rf ${info.dir}`]);
	const check = info.windows ? await ssh([`if exist ${info.dir} (echo LEFT) else (echo GONE)`]) : await ssh([`test -e ${info.dir} && echo LEFT || echo GONE`]);
	return { removed: result.code === 0, check: check.stdout.toString().trim() };
}

// ------------------------------------------------------------------ main ----

const cleanup = { terminals: new Set(), connections: [], client: null, info: null, scratch: null, masters: [] };

async function removeTerminals(client) {
	for (const address of [...cleanup.terminals]) {
		try {
			await client.request('terminal.kill', { terminal: address });
		} catch {
			// gone already
		}
		try {
			await client.request('terminal.rm', { terminal: address });
			cleanup.terminals.delete(address);
		} catch (error) {
			if (/not_found|not found/i.test(String(error?.message ?? error))) cleanup.terminals.delete(address);
		}
	}
}

async function stopMasters() {
	for (const control of cleanup.masters.splice(0)) {
		await sshRaw(['-S', control, '-O', 'exit'], []);
		rmSync(control, { force: true });
	}
}

/** A ControlMaster for this target, the way connection reuse would work. */
async function startMaster(scratch) {
	const control = join(scratch, `cm-${cleanup.masters.length}`);
	const result = await sshRaw(['-M', '-S', control, '-o', 'ControlPersist=no', '-f', '-N'], []);
	if (result.code !== 0) throw new Error(`ControlMaster did not start: ${result.stderr}`);
	cleanup.masters.push(control);
	return control;
}

let H = null;

async function main() {
	H = await loadHarness();
	const scratch = mkdtempSync(join(tmpdir(), 'oh-test-perf-local-'));
	cleanup.scratch = scratch;
	console.log(`# hc-bench: ${remote ? options.target : 'local'}, ${options.runs} runs, ${new Date().toISOString()}`);

	const info = await targetInfo();
	cleanup.info = info;
	const binary = options.binary ?? (info.windows ? 'hc.exe' : '');
	const runtime = {
		id: 'bench',
		name: 'bench',
		kind: 'herdr-core',
		target: remote ? 'ssh' : 'local',
		host: remote ? options.target : '',
		binary: remote ? binary : options.localHc,
		socketPath: '',
		remoteVaultPath: '',
		workspace: '',
	};
	const vaultPath = join(scratch, 'vault');
	const wire = new H.Wire();
	const connectOnce = (extra = {}) =>
		H.connect({ runtime, vaultPath, vaultName: 'vault', wire, probe: true, timeoutMs: 40000, ...extra });

	// Is there a core? The plugin's own connect says, and never starts one over SSH on Windows.
	const versionCheck = remote ? await ssh(info.windows ? [`${binary} server status`] : ['sh', '-c', "'hc server status || ~/.local/bin/herdr-core server status'"]) : await run(options.localHc || 'hc', ['server', 'status']);
	const status = (() => {
		try {
			return JSON.parse(versionCheck.stdout.toString().replace(/\0/g, ''));
		} catch {
			return null;
		}
	})();
	console.log(`core: ${status ? `${status.core?.name ?? '?'} hc ${status.version}, pid ${status.pid}, ${status.live} live terminals` : `none running (${versionCheck.stderr.trim().slice(0, 200)})`}`);
	if (!status) {
		console.log('No core runs there. This benchmark never starts one; start it yourself and re-run.');
	}

	// ------------------------------------------------------- 1. raw link ----
	if (remote && want('link')) {
		const host = options.target.replace(/^.*@/, '');
		const ping = await run('ping', ['-c', '20', '-i', '0.2', host]);
		const rtts = [...ping.stdout.toString().matchAll(/time=([\d.]+) ms/g)].map((m) => Number(m[1]));
		const tcp = [];
		for (let i = 0; i < Math.max(10, options.runs); i++) {
			tcp.push(
				await new Promise((resolve) => {
					const t = now();
					const socket = net.connect(22, host, () => {
						resolve(now() - t);
						socket.destroy();
					});
					socket.on('error', () => resolve(NaN));
				}),
			);
		}
		// Cold handshakes, stage by stage from `ssh -v`'s stderr as it arrives.
		const stages = { tcp: [], kex: [], auth: [], session: [], exit: [] };
		const cold = [];
		for (let i = 0; i < options.runs; i++) {
			const t = now();
			const marks = {};
			await new Promise((resolve) => {
				const child = spawn('ssh', [...SSH_BASE, '-v', options.target, 'exit'], { stdio: ['ignore', 'ignore', 'pipe'] });
				let buffer = '';
				child.stderr.on('data', (chunk) => {
					const at = now() - t;
					buffer += chunk.toString();
					const lines = buffer.split('\n');
					buffer = lines.pop();
					for (const line of lines) {
						if (/Connection established/.test(line)) marks.tcp ??= at;
						else if (/SSH2_MSG_NEWKEYS received/.test(line)) marks.kex ??= at;
						else if (/Authenticated to/.test(line)) marks.auth ??= at;
						else if (/Sending command/.test(line)) marks.session ??= at;
					}
				});
				child.on('close', () => {
					marks.exit = now() - t;
					resolve();
				});
			});
			cold.push(marks.exit);
			for (const key of Object.keys(stages)) stages[key].push(marks[key]);
		}
		const hcVersion = [];
		for (let i = 0; i < options.runs; i++) hcVersion.push((await ssh([info.windows ? `${binary} --version` : 'true'])).ms);
		const control = await startMaster(scratch);
		const muxed = [];
		for (let i = 0; i < options.runs; i++) muxed.push((await sshRaw(['-S', control], ['exit'])).ms);
		const muxedHc = [];
		for (let i = 0; i < options.runs; i++) muxedHc.push((await sshRaw(['-S', control], [info.windows ? `${binary} --version` : 'true'])).ms);
		await stopMasters();
		record('link.icmp', rtts);
		record('link.tcp', tcp);
		record('link.ssh_cold', cold);
		record('link.ssh_mux', muxed);
		table('1. Raw link (ms, median [min–max])', ['measure', 'value'], [
			['ICMP RTT (20 pings)', statCell(rtts)],
			['TCP connect to :22', statCell(tcp)],
			['ssh exit, cold: TCP up', statCell(stages.tcp)],
			['ssh exit, cold: key exchange done', statCell(stages.kex)],
			['ssh exit, cold: authenticated', statCell(stages.auth)],
			['ssh exit, cold: command sent', statCell(stages.session)],
			['ssh exit, cold: total', statCell(cold)],
			[`ssh ${info.windows ? `${binary} --version` : 'true'}, cold total`, statCell(hcVersion)],
			['ssh exit over a ControlMaster', statCell(muxed)],
			[`ssh ${info.windows ? `${binary} --version` : 'true'} over a ControlMaster`, statCell(muxedHc)],
		]);
	}

	if (!status) return;

	// ----------------------------------------------- 2. connect sequence ----
	let main = null;
	if (want('connect') || want('rpc') || want('events') || want('transcripts') || want('attach') || want('experiments')) {
		const runs = want('connect') ? options.runs : 1;
		const perMilestone = new Map();
		let example = null;
		for (let i = 0; i < runs; i++) {
			wire.phase(`connect run ${i + 1}`);
			const before = wire.spawns.length;
			const connected = await connectOnce();
			const spawned = wire.spawns.slice(before);
			for (const m of connected.marks) {
				const key = m.what.replace(/\(.*\)|\d+ (found|terminals|rows)/g, '').replace(/ (core|discovered) .*$/, ' $1').trim();
				if (!perMilestone.has(key)) perMilestone.set(key, []);
				perMilestone.get(key).push(m.at);
			}
			const proc = spawned[0];
			if (proc?.firstOut) {
				const key = 'first byte from hc connect (after spawn)';
				if (!perMilestone.has(key)) perMilestone.set(key, []);
				perMilestone.get(key).push(proc.firstOut - connected.t0);
			}
			if (i === runs - 1) {
				example = { connected, spawned };
				main = connected;
			} else connected.dispose();
		}
		if (want('connect')) {
			table(`2a. Connect sequence, ms from connect() (${runs} runs; median [min–max])`, ['milestone', 'ms'], [...perMilestone.entries()].map(([k, v]) => [k, statCell(v)]).sort((a, b) => parseFloat(a[1]) - parseFloat(b[1])));
			const { connected, spawned } = example;
			table('2b. One connect, every RPC (ms from connect())', ['RPC', 'sent', 'answered', 'took', 'result'], connected.rpcs.map((r) =>
				// A call still in flight when the table is printed has no answer yet.
				r.answered == null
					? [r.method, fmt(r.sent - connected.t0), 'pending', 'pending', 'pending']
					: [r.method, fmt(r.sent - connected.t0), fmt(r.answered - connected.t0), fmt(r.answered - r.sent), r.ok ? 'ok' : (r.error ?? '').slice(0, 60)],
			));
			console.log(`\nProcesses spawned for one connect: ${spawned.length} (${spawned.map((s) => s.argv.slice(0, 2).join(' ') + ' … ' + s.argv.slice(-1)[0]).join('; ')})`);
			console.log(`Bytes for one connect over the pipe: in ${fmtBytes(spawned.reduce((a, s) => a + s.bytesIn, 0))}, out ${fmtBytes(spawned.reduce((a, s) => a + s.bytesOut, 0))}`);
			for (const [k, v] of perMilestone) record(`connect.${k}`, v);
			if (remote) {
				// The same sequence with the transport riding an existing ControlMaster.
				const control = await startMaster(scratch);
				const muxed = new Map();
				for (let i = 0; i < runs; i++) {
					const c = await connectOnce({ mutateArgv: (argv) => [argv[0], '-S', control, ...argv.slice(1)] });
					for (const m of c.marks) {
						const key = m.what.replace(/\(.*\)|\d+ (found|terminals|rows)/g, '').replace(/ (core|discovered) .*$/, ' $1').trim();
						if (!muxed.has(key)) muxed.set(key, []);
						muxed.get(key).push(m.at);
					}
					c.dispose();
				}
				await stopMasters();
				table('2c. Connect sequence over an existing ControlMaster (experiment: `-S <control>` added)', ['milestone', 'ms'], [...muxed.entries()].map(([k, v]) => [k, statCell(v)]).sort((a, b) => parseFloat(a[1]) - parseFloat(b[1])));
				for (const [k, v] of muxed) record(`connect_mux.${k}`, v);
			}
		}
	}
	const client = main.client;
	const mainProc = main.proc;
	cleanup.client = client;
	cleanup.connections.push(main);

	// --------------------------------------------------- 3. RPC + events ----
	if (want('rpc')) {
		const calls = [
			['server.status', {}, 30, 'cheap call (checkAlive)'],
			['terminal.list', {}, 10, ''],
			['doc.get', { name: 'herdr-app' }, 10, 'prime: spaces'],
			['templates.list', {}, 5, 'agent catalog'],
			['machine.exec', { line: 'echo %OS%', timeout: 5 }, 5, 'Windows check before start agent'],
		];
		const rows = [];
		for (const [method, params, n, note] of calls) {
			const times = [];
			for (let i = 0; i < n; i++) {
				try {
					times.push(await H.timeRequest(client, method, params));
				} catch (error) {
					times.push(NaN);
					note && rows.push([method, `error: ${error.message.slice(0, 60)}`, note]);
				}
			}
			record(`rpc.${method}`, times);
			rows.push([method, statCell(times), note]);
		}
		table('3a. Steady-state RPC round trip over the established connection (ms)', ['method', 'ms', 'used for'], rows);
	}
	if (want('events')) {
		const created = [];
		const createdEvent = [];
		const labelRpc = [];
		const labelEvent = [];
		const removedEvent = [];
		const argv = info.windows ? ['cmd.exe', '/d', '/k', 'echo oh-test-perf'] : ['sh', '-c', 'echo oh-test-perf; exec sh'];
		for (let i = 0; i < options.runs; i++) {
			const name = `oh-test-perf-ev${process.pid % 1000}-${i}`;
			const t = H.now();
			const result = await client.request('terminal.run', { argv, name, wait: false });
			const address = result?.address ?? result?.terminal?.address;
			if (address) cleanup.terminals.add(address);
			created.push(H.now() - t);
			createdEvent.push((await H.waitEvent(main, (e) => e.type === 'created' && e.address === address, t)) - t);
			const tl = H.now();
			await client.request('terminal.label', { terminal: address, labels: { 'oh-test.bench': String(i) } });
			labelRpc.push(H.now() - tl);
			labelEvent.push((await H.waitEvent(main, (e) => e.type === 'labels' && e.address === address, tl)) - tl);
			const tk = H.now();
			await client.request('terminal.kill', { terminal: address }).catch(() => undefined);
			await H.waitEvent(main, (e) => (e.type === 'finished' || e.type === 'lost') && e.address === address, tk).catch(() => undefined);
			await client.request('terminal.rm', { terminal: address }).catch(() => undefined);
			removedEvent.push((await H.waitEvent(main, (e) => e.type === 'removed' && e.address === address, tk).catch(() => NaN)) - tk);
			cleanup.terminals.delete(address);
		}
		record('events.run_rpc', created);
		record('events.created', createdEvent);
		record('events.label_rpc', labelRpc);
		record('events.labels', labelEvent);
		table('3b. Event latency (ms from the request being sent)', ['step', 'ms'], [
			['terminal.run answered', statCell(created)],
			['`created` event arrived', statCell(createdEvent)],
			['terminal.label answered', statCell(labelRpc)],
			['`labels` event arrived', statCell(labelEvent)],
			['kill + rm until `removed` event', statCell(removedEvent)],
		]);
	}

	// --------------------------------------------------- 4. transcripts ----
	const files = [];
	if (want('transcripts') || want('experiments')) {
		for (const mb of options.sizes) {
			const name = `oh-test-${mb}mb.jsonl`;
			const local = join(scratch, name);
			const made = writeTranscript(local, mb * 1024 * 1024, mb);
			const t = now();
			await upload(info, local, name);
			files.push({ mb, name, local, path: info.path(name), ...made, uploadMs: now() - t });
		}
		console.log(`\nSynthetic transcripts: ${files.map((f) => `${f.mb} MB = ${fmtBytes(f.bytes)}, ${f.lines} lines`).join('; ')}`);
	}
	if (want('transcripts')) {
		const source = H.rpcSource(main);
		const rows = [];
		const parseRows = [];
		for (const file of files) {
			const opens = [];
			const ttfb = [];
			const bytes = [];
			const reads = [];
			const spawnsBefore = wire.spawns.length;
			let delivered = null;
			for (let i = 0; i < options.runs; i++) {
				const rpcBefore = main.rpcs.length;
				const inBefore = mainProc.bytesIn;
				wire.arm(mainProc);
				// A source of its own each run: one that remembers the file
				// (`src/hc/transcriptCache.ts`) would paint it with no read at all.
				const opened = await H.openTail(H.rpcSourceWith(main, {}), file.path);
				opens.push(opened.ms);
				ttfb.push(mainProc.firstAfterArm - mainProc.armedAt);
				bytes.push(mainProc.bytesIn - inBefore);
				reads.push(main.rpcs.slice(rpcBefore).filter((r) => r.method === 'file.read').length);
				delivered = opened;
				if (i < options.runs - 1) opened.stream.close();
			}
			// The anchored idle poll: what runs every 2 s while the agent works.
			const polls = [];
			for (let i = 0; i < options.runs; i++) {
				polls.push(await H.timeRequest(client, 'file.read', { path: file.path, offset: file.lines, limit: 4000 }));
			}
			// The core's whole-file cost alone: one line from the head.
			const head = [];
			for (let i = 0; i < options.runs; i++) head.push(await H.timeRequest(client, 'file.read', { path: file.path, offset: 1, limit: 1 }));
			// Follow-up: a few lines appended, then the tail kicked as a status event would.
			const follow = [];
			const followBytes = [];
			for (let i = 0; i < Math.min(3, options.runs); i++) {
				await append(info, file.name, appendText(100 + i), scratch);
				file.lines += appendText(100 + i).split('\n').length - 1;
				const inBefore = mainProc.bytesIn;
				const result = await H.kickAndWait(delivered, false);
				follow.push(result.ms);
				followBytes.push(mainProc.bytesIn - inBefore);
			}
			delivered.stream.close();
			// The whole file, paged: "Load earlier turns", a subagent's report.
			const full = [];
			const fullBytes = [];
			for (let i = 0; i < Math.min(3, options.runs); i++) {
				const inBefore = mainProc.bytesIn;
				const t = now();
				const text = await source.read(file.path);
				full.push(now() - t);
				fullBytes.push(mainProc.bytesIn - inBefore);
				if (text === null) full[full.length - 1] = NaN;
			}
			const spawned = wire.spawns.length - spawnsBefore;
			record(`transcript.${file.mb}.open`, opens);
			record(`transcript.${file.mb}.follow`, follow);
			record(`transcript.${file.mb}.full`, full);
			rows.push([`${file.mb} MB`, statCell(opens), statCell(ttfb), fmtBytes(stats(bytes).median), String(stats(reads).median), statCell(polls), statCell(head), statCell(follow), fmtBytes(stats(followBytes).median), statCell(full), fmtBytes(stats(fullBytes).median), String(spawned)]);
			// Parse, with the plugin's parser: the suffix the open delivers, and everything.
			const text = readFileSync(file.local, 'utf8');
			const all = text.split('\n').filter((l) => l !== '');
			const suffix = H.suffixLines(text);
			const pAll = [];
			const pSuffix = [];
			let turns = 0;
			for (let i = 0; i < Math.min(5, options.runs); i++) {
				const a = H.parse(all);
				turns = a.turns;
				pAll.push(a.ms);
				pSuffix.push(H.parse(suffix).ms);
			}
			parseRows.push([`${file.mb} MB`, `${all.length} lines, ${turns} turns`, statCell(pAll), `${suffix.length} lines`, statCell(pSuffix)]);
		}
		table('4a. Native view transcript reads over the runtime connection (`HcTranscriptSource`, ms)', ['file', 'open → first lines', 'TTFB', 'bytes in (open)', 'file.read calls (open)', 'idle poll (1 anchored read)', 'file.read line 1 only (core cost)', 'append → kick → lines', 'bytes (follow)', 'full read (Load earlier)', 'bytes (full)', 'new processes'], rows);
		table('4b. Parse with the Claude parser (`reduce`) in Node (ms)', ['file', 'all lines', 'parse all', '256 KB suffix', 'parse suffix'], parseRows);
		if (!remote) {
			const local = H.localSource();
			const lrows = [];
			for (const file of files) {
				const opens = [];
				const whole = [];
				for (let i = 0; i < options.runs; i++) {
					const t = now();
					const opened = await H.openTail(local, file.path);
					opens.push(opened.ms);
					// The tail opens near the end (since 0.11.0): the lines before it are `skipped`.
					while (opened.skipped + opened.delivered.length < file.lines && now() - t < 60000) await new Promise((r) => setTimeout(r, 1));
					whole.push(now() - t);
					opened.stream.close();
				}
				lrows.push([`${file.mb} MB`, statCell(opens), statCell(whole)]);
			}
			table('4c. Local runtime: `LocalTranscriptSource` (opens near the end, then follows, ms)', ['file', 'first lines delivered', 'up to the last line'], lrows);
		}
	}

	// ---------------------------------------------------------- 5. attach ----
	if (want('attach')) {
		const name = `oh-test-perf-tab${process.pid % 1000}`;
		const argv = info.windows ? ['cmd.exe', '/d', '/k', 'echo oh-test-perf attach target'] : ['sh', '-c', 'echo oh-test-perf attach target; exec sh'];
		const result = await client.request('terminal.run', { argv, name, wait: false });
		const address = result?.address ?? result?.terminal?.address;
		cleanup.terminals.add(address);
		await new Promise((r) => setTimeout(r, 1500));
		// Tabs attach on the runtime's terminal link (ADR-0020), which the kind
		// dials in the background once the runtime is up. Timed: a tab on a
		// runtime that has not connected (it dials the link itself), the first
		// tab once the link is up, a second tab beside an open one, and a tab
		// closed and opened again (what a reveal, an observe/control toggle or
		// a pane change does).
		const cold = [];
		const coldSpawns = [];
		for (let i = 0; i < options.runs; i++) {
			wire.phase(`cold tab ${i + 1}`);
			const before = wire.spawns.length;
			const host = H.coldKind({ runtime, vaultPath, vaultName: 'vault', wire });
			const tab = await H.openTab(host, address, 'control');
			cold.push(tab.firstFrame);
			coldSpawns.push(wire.spawns.length - before);
			await tab.session.dispose();
			await host.kind.dispose();
		}
		const up = await H.linkUp(main, wire);
		const firsts = [];
		const seconds = [];
		const reopened = [];
		const sizes = [];
		let spawned = 0;
		for (let i = 0; i < options.runs; i++) {
			wire.phase(`tab ${i + 1}`);
			const before = wire.spawns.length;
			const tab = await H.openTab(main, address, 'control');
			(i === 0 ? firsts : reopened).push(tab.firstFrame);
			sizes.push(tab.firstBytes);
			const second = await H.openTab(main, address, 'observe');
			seconds.push(second.firstFrame);
			spawned += wire.spawns.length - before;
			await second.session.dispose();
			await tab.session.dispose();
		}
		record('attach.cold', cold);
		record('attach.first_frame', firsts);
		record('attach.second_tab', seconds);
		record('attach.reopened', reopened);
		const rows = [
			['tab on a runtime not connected yet (dials the link itself)', statCell(cold)],
			['processes spawned by that tab', String(stats(coldSpawns)?.median ?? '-')],
			['terminal link up after the runtime connected', up ? 'yes' : 'NO (timed out)'],
			['first tab on the warm link: first frame (paint)', statCell(firsts)],
			['second tab beside an open one', statCell(seconds)],
			['tab closed and opened again (reveal, toggle, pane change)', statCell(reopened)],
			['first frame size', fmtBytes(stats(sizes)?.median)],
			['processes spawned per tab on the warm link', String(spawned / options.runs)],
		];
		if (remote) {
			// Experiment: the link's `ssh -T` riding a ControlMaster that is already up.
			const control = await startMaster(scratch);
			const host = H.coldKind({ runtime, vaultPath, vaultName: 'vault', wire, mutateArgv: (a) => [a[0], '-S', control, ...a.slice(1)] });
			const muxFirsts = [];
			for (let i = 0; i < options.runs; i++) {
				// A fresh kind each time, so every tab dials its link over the master.
				const each = i === 0 ? host : H.coldKind({ runtime, vaultPath, vaultName: 'vault', wire, mutateArgv: (a) => [a[0], '-S', control, ...a.slice(1)] });
				const tab = await H.openTab(each, address, 'control');
				muxFirsts.push(tab.firstFrame);
				await tab.session.dispose();
				await each.kind.dispose();
			}
			await stopMasters();
			record('attach.first_frame_mux', muxFirsts);
			rows.push(['cold tab, link ssh over a ControlMaster (experiment)', statCell(muxFirsts)]);
		}
		table('5. Terminal tab: attach request → first screen content (ms)', ['step', 'value'], rows);
		await removeTerminals(client);
	}

	// ----------------------------------------------------- 6. experiments ----
	if (want('experiments')) {
		const file = files.find((f) => f.mb === 10) ?? files[0];
		const rows = [];
		const variants = remote
			? [
					['plugin argv (no -C, default cipher)', (a) => a],
					['-C (zlib compression)', (a) => [a[0], '-C', ...a.slice(1)]],
					['-c aes128-gcm@openssh.com', (a) => [a[0], '-c', 'aes128-gcm@openssh.com', ...a.slice(1)]],
					['-C and -c aes128-gcm', (a) => [a[0], '-C', '-c', 'aes128-gcm@openssh.com', ...a.slice(1)]],
				]
			: [['local hc connect', (a) => a]];
		for (const [label, mutate] of variants) {
			const log = join(scratch, `ssh-${rows.length}.log`);
			const c = await connectOnce({
				probe: false,
				mutateArgv: remote ? (a) => { const m = mutate(a); return [m[0], '-v', '-E', log, ...m.slice(1)]; } : mutate,
			});
			const proc = wire.spawns[wire.spawns.length - 1];
			const source = H.rpcSource(c);
			const full = [];
			const open = [];
			for (let i = 0; i < Math.min(3, options.runs); i++) {
				const t = now();
				await source.read(file.path);
				full.push(now() - t);
				const o = await H.openTail(H.rpcSourceWith(c, {}), file.path);
				open.push(o.ms);
				o.stream.close();
			}
			c.dispose();
			await new Promise((r) => setTimeout(r, 500));
			let wireBytes = '-';
			if (remote && existsSync(log)) {
				const m = /Transferred: sent (\d+), received (\d+) bytes/.exec(readFileSync(log, 'utf8'));
				if (m) wireBytes = `${fmtBytes(Number(m[2]))} received`;
			}
			rows.push([label, statCell(full), statCell(open), fmtBytes(proc.bytesIn), wireBytes]);
		}
		table(`6a. ${file.mb} MB transcript over variants of the transport (each a fresh connection; ${Math.min(3, options.runs)} full reads + ${Math.min(3, options.runs)} tail opens)`, ['transport', 'full read (ms)', 'tail open (ms)', 'payload bytes in', 'ssh wire bytes (whole connection)'], rows);

		// The tail open with larger pages back from the end: fewer `file.read`
		// calls, each of which reads the whole file on the core.
		const paging = [];
		for (const file of files.filter((f) => f.mb >= 10)) {
			for (const tailPageLines of [32, 128, 512]) {
				const source = H.rpcSourceWith(main, { tailPageLines });
				const opens = [];
				const bytes = [];
				const reads = [];
				let lines = 0;
				for (let i = 0; i < options.runs; i++) {
					const rpcBefore = main.rpcs.length;
					const inBefore = mainProc.bytesIn;
					const opened = await H.openTail(H.rpcSourceWith(main, { tailPageLines }), file.path);
					opens.push(opened.ms);
					bytes.push(mainProc.bytesIn - inBefore);
					reads.push(main.rpcs.slice(rpcBefore).filter((r) => r.method === 'file.read').length);
					lines = opened.lines;
					opened.stream.close();
				}
				paging.push([`${file.mb} MB`, String(tailPageLines), statCell(opens), String(stats(reads).median), fmtBytes(stats(bytes).median), String(lines)]);
			}
		}
		if (paging.length) table('6c. Tail open by page size back from the end (default 32 lines)', ['file', 'page lines', 'open → first lines (ms)', 'file.read calls', 'bytes in', 'lines delivered'], paging);

		// Raw bytes, no hc: what the link carries without JSON or the core.
		const raw = [];
		for (const file of files) {
			const plain = [];
			const comp = [];
			const tail = [];
			for (let i = 0; i < Math.min(3, options.runs); i++) {
				if (remote) {
					const from = `${options.target}:${info.scpPath(file.name)}`;
					plain.push((await run('scp', ['-q', ...SSH_BASE, from, '/dev/null'], { timeoutMs: 600000 })).ms);
					comp.push((await run('scp', ['-q', '-C', ...SSH_BASE, from, '/dev/null'], { timeoutMs: 600000 })).ms);
				}
				// A byte-range tail over the connection (what a byte-offset seam could cost).
				const t = now();
				const argv = info.windows
					? ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', `$f=[IO.File]::OpenRead('${file.path}'); $n=[Math]::Min(262144,$f.Length); [void]$f.Seek(-$n,'End'); $b=New-Object byte[] $n; [void]$f.Read($b,0,$n); $f.Close(); [Console]::OpenStandardOutput().Write($b,0,$n)`]
					: ['tail', '-c', '262144', file.path];
				const result = await client.request('machine.exec', { argv, timeout: 30 }).catch((e) => ({ error: e.message }));
				tail.push(result?.error ? NaN : now() - t);
			}
			raw.push([`${file.mb} MB`, remote ? statCell(plain) : '-', remote ? statCell(comp) : '-', statCell(tail)]);
		}
		table('6b. Raw comparisons (ms)', ['file', 'scp download, new ssh (whole file)', 'same with -C', 'last 256 KB via machine.exec on the open connection'], raw);
	}
}

let finished = false;
async function finish() {
	if (finished) return;
	finished = true;
	const report = [];
	if (cleanup.client && cleanup.terminals.size) await removeTerminals(cleanup.client).catch(() => undefined);
	for (const connection of cleanup.connections) connection.dispose();
	await stopMasters().catch(() => undefined);
	if (cleanup.info) {
		const removed = await removeScratch(cleanup.info).catch((e) => ({ error: e.message }));
		report.push(`scratch ${cleanup.info.dir}: ${removed ? JSON.stringify(removed) : 'removed'}`);
	}
	if (cleanup.scratch) rmSync(cleanup.scratch, { recursive: true, force: true });
	if (options.json) writeFileSync(options.json, JSON.stringify(samples, null, 1));
	console.log(`\nCleanup: ${report.join('; ')}${cleanup.terminals.size ? `; terminals NOT removed: ${[...cleanup.terminals].join(', ')}` : '; no oh-test-perf terminals left'}`);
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
