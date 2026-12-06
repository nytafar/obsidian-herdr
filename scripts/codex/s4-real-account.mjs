#!/usr/bin/env node
// Spec 0.12.0 §14 S4 / gate G2: a private App Server beside the user's own
// Codex daemon, on the same Codex home, completes one real turn with the TUI
// attached, without a new login and without disturbing the daemon.
//
//   node scripts/codex/s4-real-account.mjs [--codex <wrapper or binary>] [--out DIR]
//
// The TUI runs in an isolated herdr-core (own HC_SESSION and XDG paths, real
// HOME so Codex finds its home); the user's core is never reached. Records
// no account identity: only whether the server reports an account and its type.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { HC, IsolatedCore, scratch } from './lib/hcIsolated.mjs';
import { AppServerClient, isNote } from './lib/appServerClient.mjs';

const args = process.argv.slice(2);
const opt = (n, f) => (args.indexOf(n) < 0 ? f : args[args.indexOf(n) + 1]);
const CODEX = opt('--codex', `${process.env.HOME}/.local/share/omarchy/agent-accounts/bin/codex`);
const OUT = opt('--out', `${process.env.HOME}/scratch/gjetr-012/s4-${new Date().toISOString().replace(/[:.]/g, '').slice(0, 15)}`);
mkdirSync(OUT, { recursive: true });
const t0 = performance.now();
const lines = [];
const log = (l) => {
	const s = `[${((performance.now() - t0) / 1000).toFixed(2).padStart(7)}] ${l}`;
	lines.push(s);
	console.log(s);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = { codex: CODEX };

const daemon = () => {
	try {
		const out = execFileSync('sh', ['-c', "pgrep -f 'app-server.*--managed-daemon' | head -1"], { encoding: 'utf8' }).trim();
		if (!out) return null;
		const start = execFileSync('ps', ['-o', 'lstart=', '-p', out], { encoding: 'utf8' }).trim();
		return { pid: Number(out), start };
	} catch {
		return null;
	}
};

const dir = scratch('g12s4', `${process.env.HOME}/scratch`);
const work = `${dir}/work`;
mkdirSync(work, { recursive: true });
const sockDir = `${dir}/run/gjetr/codex`;
const PATH = process.env.PATH;
const core = new IsolatedCore(dir, 'g12s4', { HOME: process.env.HOME, PATH, TERM: 'xterm-256color', LANG: 'C.UTF-8' });
const hc = (a) => {
	const argv = [a[0], '--json', ...a.slice(1)];
	const out = execFileSync(HC, argv, { env: core.env, encoding: 'utf8' });
	return out.trim() ? JSON.parse(out) : null;
};
const screen = (t) => execFileSync(HC, ['read', t], { env: core.env, encoding: 'utf8' });

results.versionOfCodex = execFileSync(CODEX, ['--version'], { encoding: 'utf8' }).trim();
results.daemonBefore = daemon();
log(`codex ${CODEX} (${results.versionOfCodex}); daemon ${JSON.stringify(results.daemonBefore)}`);
const status = core.start();
results.core = { version: status.version, pid: status.pid };
log(`isolated core ${status.version} pid ${status.pid}`);

let client;
let server;
let tui;
try {
	const id = randomUUID().replace(/-/g, '');
	server = hc(['run', '--bg', '--no-parent', '--no-notify', '--name', 'oh-test-codex-s4', '--label', 'gjetr.codex.role=server', '--', 'sh', '-c', 'umask 077; mkdir -p "$1" && exec "$2" app-server --listen "unix://$1/$3"', 'sh', sockDir, CODEX, `${id}.1.sock`]).address;
	const sock = `${sockDir}/${id}.1.sock`;
	const until = Date.now() + 15000;
	while (!client && Date.now() < until) {
		try {
			client = await AppServerClient.connect({ socket: sock }, { recording: `${OUT}/messages.jsonl`, label: 'native', t0 });
			await client.initialize();
		} catch {
			client = null;
			await sleep(200);
		}
	}
	if (!client) throw new Error('private App Server did not answer within 15 s');
	results.serverPid = hc(['get', server]).pid;
	// Not recorded: the answer carries account identity.
	const recording = client.recording;
	client.recording = null;
	const account = await client.request('account/read', {});
	client.recording = recording;
	results.account = account.error ? { error: account.error.message } : { present: !!account.result?.account, type: account.result?.account?.type ?? null, requiresOpenaiAuth: account.result?.requiresOpenaiAuth ?? null };
	log(`account: ${JSON.stringify(results.account)}`);
	const st = await client.call('thread/start', { cwd: work });
	const threadId = st.thread.id;
	results.thread = { model: st.model, provider: st.modelProvider, approvalPolicy: st.approvalPolicy, sandbox: st.sandbox?.type ?? st.sandbox };
	const t = performance.now();
	const res = await client.call('turn/start', { threadId, input: [{ type: 'text', text: 'oh-test from Gjetr: reply with the single word OK and nothing else.', text_elements: [] }], clientUserMessageId: `intent-${randomUUID()}` });
	const turnId = res.turn.id;
	await client.waitFor(isNote('turn/started', (p) => p.turn?.id === turnId), 20000);
	tui = hc(['run', '--bg', '--no-parent', '--no-notify', '--name', 'oh-test-codex-s4-tui', '--cwd', work, '--', CODEX, 'resume', '--remote', `unix://${sock}`, threadId]).address;
	const done = await client.waitFor(isNote('turn/completed', (p) => p.turn?.id === turnId), 120000);
	results.turn = { status: done.params.turn.status, error: done.params.turn.error ?? null, seconds: Math.round((performance.now() - t) / 100) / 10 };
	const reply = client.messages.filter((m) => m.method === 'item/completed' && m.params?.item?.type === 'agentMessage').map((m) => m.params.item.text);
	results.reply = reply;
	results.errors = client.messages.filter((m) => m.method === 'error').map((m) => m.params?.error?.message ?? m.params);
	await sleep(4000);
	const tuiState = hc(['get', tui]);
	const s = screen(tui);
	writeFileSync(`${OUT}/screen-tui.txt`, s);
	results.tui = { state: tuiState.state, pid: tuiState.pid, showsReply: reply.some((r) => s.includes(r.trim().slice(0, 20))), error: (s.match(/Error:.*$/m) ?? [null])[0] };
	const loaded = await client.call('thread/loaded/list', {});
	const eph = new Set(client.messages.filter((m) => m.method === 'thread/started' && m.params?.thread?.ephemeral).map((m) => m.params.thread.id));
	results.loaded = { all: loaded.data.length, userVisible: loaded.data.filter((x) => !eph.has(x)).length, ephemeral: eph.size };
	results.titleCall = { threadNamed: client.messages.some((m) => m.method === 'thread/name/updated'), methods: [...new Set(client.messages.map((m) => m.method))] };
	results.threadId = threadId;
} catch (e) {
	results.error = e.message;
	log(`ERROR ${e.message}`);
} finally {
	client?.close();
	for (const t of [tui, server]) {
		if (!t) continue;
		try {
			hc(['kill', t]);
		} catch {
			/* already gone */
		}
	}
	await sleep(500);
	log(`isolated core stopped: ${core.stop()}`);
	results.daemonAfter = daemon();
	results.daemonUndisturbed = !!results.daemonBefore && JSON.stringify(results.daemonBefore) === JSON.stringify(results.daemonAfter);
	results.G2 =
		!results.error && results.account?.present && results.turn?.status === 'completed' && results.tui?.state === 'live' && results.loaded?.userVisible === 1 && results.daemonUndisturbed
			? 'PASS'
			: 'FAIL';
	log(`G2 ${results.G2}: ${JSON.stringify({ turn: results.turn, reply: results.reply, tui: results.tui, loaded: results.loaded, daemonUndisturbed: results.daemonUndisturbed })}`);
	writeFileSync(`${OUT}/results.json`, JSON.stringify(results, null, 2));
	writeFileSync(`${OUT}/run.log`, `${lines.join('\n')}\n`);
}
