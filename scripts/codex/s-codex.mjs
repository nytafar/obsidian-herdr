#!/usr/bin/env node
// Spec 0.12.0 phase S (S0–S2) against one Codex binary, in Herdr Core:
// managed bootstrap, Validation B again (h1–h3), reconnect and replay to our
// own client, N1 (Native answers while the TUI shows the dialog), interrupt,
// steer, turn/start during a turn, file change request form, a prompt typed
// in the TUI, /new in the TUI, server restart and resume failure.
//
//   scripts/codex/run-isolated.sh scripts/codex/s-codex.mjs --codex <path> [--only a,b] [--out DIR]
//   node scripts/codex/s-codex.mjs --codex <path> ...   (macOS: no network namespace)
//
// hc is GJETR_HC, else /usr/bin/hc, else ~/.local/bin/hc.
//
// Every App Server message in and out is in messages.jsonl; run.log is the
// run log of spec §15; results.json has every scenario's facts.
import { writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { Rig, sleep, DIALOG, tuiReady } from './lib/rig.mjs';
import { startStub } from './lib/responsesStub.mjs';
import { AppServerClient, isRequest, isNote } from './lib/appServerClient.mjs';

const args = process.argv.slice(2);
const opt = (n, f) => (args.indexOf(n) < 0 ? f : args[args.indexOf(n) + 1]);
const CODEX = opt('--codex', '/usr/bin/codex');
const ONLY = opt('--only', '') ? new Set(opt('--only', '').split(',')) : null;
const stamp = new Date().toISOString().replace(/[:.]/g, '').slice(0, 15);
const rig = new Rig({ codex: CODEX, out: opt('--out', `${process.env.GJETR_SCRATCH ?? '/tmp'}/codex-${stamp}`) });
const results = { codex: { path: CODEX, version: rig.version }, scenarios: {}, counters: rig.counters };
let gitCommit = 'unknown';
try {
	gitCommit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
} catch {
	/* not in a checkout */
}
results.commit = gitCommit;
// run-isolated.sh says when it put the rig in its own network namespace; macOS has none.
const netns = process.env.GJETR_RIG_NETNS === '1';
results.command = `${netns ? 'scripts/codex/run-isolated.sh' : 'node'} scripts/codex/s-codex.mjs ${args.join(' ')}`;
results.platform = { os: process.platform, arch: process.arch, node: process.version };
results.isolation = netns
	? 'network namespace (loopback only), own hc session, scratch XDG paths and Codex home'
	: 'NO network namespace: own hc session, scratch XDG paths and HOME, scratch Codex home whose only provider is the stub';

const watchdog = setTimeout(() => {
	rig.log('WATCHDOG: stopping');
	finish(2);
}, Number(opt('--max-seconds', '600')) * 1000);

const stub = await startStub({ countFile: rig.countFile, log: (l) => rig.log(l) });
rig.writeConfig(stub.url);
rig.log(`codex ${CODEX} (${rig.version}); stub ${stub.url}; commit ${gitCommit}`);
rig.log(`command ${results.command}`);
rig.log(`platform ${process.platform} ${process.arch}, node ${process.version}; isolation: ${results.isolation}`);
const coreStatus = rig.startCore();
results.core = { version: coreStatus.version, pid: coreStatus.pid };

const bindingId = randomUUID().replace(/-/g, '');
let generation = 1;
let server = null;
let native = null;
let threadId = null;
let tui = null;
let tuiSeq = 0;
const reqKey = (m) => `${typeof m.id}:${m.id}`;

function finish(code) {
	clearTimeout(watchdog);
	try {
		native?.close();
	} catch {
		/* gone */
	}
	results.stub = stub.requests;
	results.rollouts = rig.rollouts().map((p) => p.slice(rig.codexHome.length));
	results.executions = readFileSync(rig.countFile, 'utf8').split('\n').filter(Boolean);
	writeFileSync(`${rig.out}/results.json`, JSON.stringify(results, null, 2));
	rig.log(`core stopped: ${rig.stop()}`);
	stub.close();
	rig.log(`wrote ${rig.out}`);
	process.exit(code);
}

async function scenario(name, fn) {
	if (ONLY && !ONLY.has(name)) return;
	rig.log(`===== ${name} =====`);
	// A scenario that never sets ok has passed; one that sets it must set exactly true.
	const r = {};
	results.scenarios[name] = r;
	try {
		Object.assign(r, (await fn(r)) ?? {});
		// Never assigned: passed. Assigned anything but true (undefined from a short-circuit included): failed.
		r.ok = 'ok' in r ? r.ok === true : true;
	} catch (e) {
		r.ok = false;
		r.error = e.message;
		if (e.screen) r.screen = e.screen.slice(-1500);
		rig.log(`!! ${name}: ${e.message}`);
	}
	rig.log(`----- ${name}: ${r.ok ? 'ok' : 'FAILED'} ${r.why ?? ''}`);
}

const turnDone = (c, turnId, timeout = 20000) => c.waitFor(isNote('turn/completed', (p) => (p.turn?.id ?? p.turnId) === turnId), timeout);
const turnIdOf = (res) => res?.turn?.id;

async function startTurn(c, text, extra = {}) {
	const clientUserMessageId = `intent-${randomUUID()}`;
	const res = await c.call('turn/start', { threadId, input: [{ type: 'text', text, text_elements: [] }], clientUserMessageId, ...extra });
	return { turnId: turnIdOf(res), clientUserMessageId, res };
}

async function newTui(label) {
	tuiSeq++;
	tui = rig.startTui(`gs-tui-${tuiSeq}`, server.socket, threadId);
	const s = await rig.waitScreen(tui, tuiReady, 15000).catch((e) => {
		rig.saveScreen(tui, `${label}-not-ready`);
		throw e;
	});
	rig.saveScreen(tui, `${label}-ready`);
	return s;
}

/** Loaded threads the user can see: App Server also loads ephemeral ones of its own (the title call). */
const ephemeral = new Set();
function harvest(c) {
	for (const m of c?.messages ?? []) if (m.method === 'thread/started' && m.params?.thread?.ephemeral) ephemeral.add(m.params.thread.id);
}
async function loaded(c = native) {
	const r = await c.call('thread/loaded/list', {});
	harvest(c);
	results.ephemeralThreads = [...ephemeral];
	return r.data.filter((id) => !ephemeral.has(id));
}

// ---------------------------------------------------------------- S1 / G1: one start order, exactly one thread
async function freshServer(tag) {
	const id = randomUUID().replace(/-/g, '');
	const s = rig.startServer(id, 1);
	const c = await rig.connect(s.socket, `native-${tag}`);
	return { id, s, c };
}
/** Is the TUI still live a few seconds on, and what did it print? */
async function tuiSurvives(address, label, ms = 4000) {
	await sleep(ms);
	const st = rig.state(address);
	const screen = rig.saveScreen(address, label);
	return { live: st.state === 'live', state: st, error: (screen.match(/Error:.*$/m) ?? [null])[0] };
}
function cleanup(...addresses) {
	for (const a of addresses) if (a) rig.kill(a);
}

await scenario('g1-b10-tui-on-empty-thread', async (r) => {
	const { s, c } = await freshServer('b10');
	const st = await c.call('thread/start', { cwd: rig.work });
	r.rolloutsBeforeTui = rig.rollouts().filter((p) => p.includes(st.thread.id)).length;
	const t = rig.startTui('gs-b10', s.socket, st.thread.id);
	r.tui = await tuiSurvives(t, 'b10-empty-thread', 5000);
	// And when a turn then starts?
	if (r.tui.live) {
		const res = await c.call('turn/start', { threadId: st.thread.id, input: [{ type: 'text', text: 'hello b10', text_elements: [] }] });
		await turnDone(c, res.turn.id).catch(() => null);
		r.tuiAfterTurn = await tuiSurvives(t, 'b10-after-turn', 3000);
	}
	r.loaded = (await c.call('thread/loaded/list', {})).data.length;
	r.ok = r.tui.live && (!r.tuiAfterTurn || r.tuiAfterTurn.live);
	if (!r.ok) r.why = `TUI did not survive on a thread without turns: ${r.tuiAfterTurn?.error ?? r.tui.error}`;
	c.close();
	cleanup(t, s.address);
});

await scenario('g1-reserve2-tui-first', async (r) => {
	const { s, c } = await freshServer('r2');
	r.loadedBefore = (await c.call('thread/loaded/list', {})).data;
	const t = rig.hc(['run', '--bg', '--no-parent', '--no-notify', '--name', 'gs-r2', '--cwd', rig.work, '--', rig.codex, '--remote', `unix://${s.socket}`]).address;
	await rig.waitScreen(t, tuiReady, 15000).catch(() => null);
	await sleep(2000);
	const ids = (await c.call('thread/loaded/list', {})).data;
	r.loadedAfterTui = ids;
	r.tui = await tuiSurvives(t, 'r2-tui-first', 500);
	if (ids.length === 1) {
		const res = await c.request('thread/resume', { threadId: ids[0], excludeTurns: true });
		r.adopt = res.error ? { error: res.error } : { ok: true };
		if (!res.error) {
			const ts = await c.call('turn/start', { threadId: ids[0], input: [{ type: 'text', text: 'hello r2', text_elements: [] }] });
			await turnDone(c, ts.turn.id);
			r.tuiShowsReply = await rig.waitScreen(t, (x) => x.includes('ok hello r2'), 5000).then(() => true, () => false);
			r.tuiAfterTurn = await tuiSurvives(t, 'r2-after-turn', 1000);
			r.loadedAfterTurn = (await c.call('thread/loaded/list', {})).data.length;
		}
	}
	r.ok = ids.length === 1 && r.adopt?.ok && r.tuiAfterTurn?.live && r.loadedAfterTurn === 1;
	if (!r.ok) r.why = `loaded ${ids.length}, adopt ${JSON.stringify(r.adopt)}, TUI live ${r.tuiAfterTurn?.live}`;
	c.close();
	cleanup(t, s.address);
});

// Before the first message: the link that made the thread is gone. Can a new
// link find the same thread and send the first prompt (review r1 P0)?
await scenario('pre-first-turn-new-link', async (r) => {
	const { s, c } = await freshServer('pf');
	const st = await c.call('thread/start', { cwd: rig.work });
	const tid = st.thread.id;
	c.close();
	await sleep(300);
	const c2 = await rig.connect(s.socket, 'native-pf2');
	r.loaded = (await c2.call('thread/loaded/list', {})).data;
	r.stillLoaded = r.loaded.includes(tid);
	const read = await c2.request('thread/read', { threadId: tid });
	r.read = read.error ? { error: read.error } : { ok: true, turns: read.result.thread?.turns?.length ?? null };
	const resume = await c2.request('thread/resume', { threadId: tid, excludeTurns: true });
	r.resume = resume.error ? { error: resume.error } : { ok: true };
	const ts = await c2.request('turn/start', { threadId: tid, input: [{ type: 'text', text: 'hello pf', text_elements: [] }], clientUserMessageId: 'gjetr:test:pf' });
	r.turnStart = ts.error ? { error: ts.error } : { ok: true, turnId: ts.result.turn?.id };
	if (!ts.error) {
		const tid2 = ts.result.turn.id;
		r.eventsWithoutResume = await c2.waitFor(isNote('turn/started', (p) => p.turn?.id === tid2), 5000).then(() => true, () => false);
		await sleep(1500);
		const again = await c2.request('thread/resume', { threadId: tid, excludeTurns: true });
		r.resumeAfterFirstTurn = again.error ? { error: again.error } : { ok: true };
		const t = rig.startTui('gs-pf', s.socket, tid);
		r.tui = await tuiSurvives(t, 'pf-tui', 3000);
		cleanup(t);
	}
	r.oneThread = (await c2.call('thread/loaded/list', {})).data.filter((x) => !ephemeral.has(x)).length;
	r.ok = r.stillLoaded && !ts.error && r.tui?.live === true;
	if (!r.ok) r.why = `a new link could not send the first prompt: ${JSON.stringify(r.turnStart)}`;
	c2.close();
	cleanup(s.address);
});

// Reserve 1: Gjetr starts the thread, sends the first message, and starts the
// TUI once the first turn has started. This binding carries the rest of the run.
await scenario('g1-reserve1-tui-after-first-turn', async (r) => {
	server = rig.startServer(bindingId, generation);
	const t = Date.now();
	native = await rig.connect(server.socket, 'native');
	r.socketUpMs = Date.now() - t;
	const st = await native.call('thread/start', { cwd: rig.work });
	threadId = st.thread.id;
	r.threadId = threadId;
	r.threadStartKeys = Object.keys(st);
	rig.hc(['label', server.address, `gjetr.codex.thread=${threadId}`]);
	r.serverPid = rig.pid(server.address);
	r.loadedAfterStart = await loaded();
	const { turnId, clientUserMessageId } = await startTurn(native, 'hello first');
	await native.waitFor(isNote('turn/started', (p) => p.turn?.id === turnId), 10000);
	r.rolloutAtTurnStarted = rig.rollouts().filter((p) => p.includes(threadId)).length;
	await newTui('r1-after-turn-started');
	const done = await turnDone(native, turnId);
	r.firstTurn = { turnId, status: done.params.turn?.status };
	r.tui = await tuiSurvives(tui, 'r1-settled', 3000);
	r.tuiShowsReply = rig.screen(tui).includes('ok hello first');
	r.tuiPid = rig.pid(tui);
	const userItems = native.messages.filter((m) => m.method === 'item/completed' && m.params?.item?.type === 'userMessage');
	r.clientIdEcho = userItems.map((m) => m.params.item.clientId ?? null);
	r.clientIdMatches = r.clientIdEcho.includes(clientUserMessageId);
	// A second prompt from Native shows in the TUI.
	const second = await startTurn(native, 'hello second');
	await turnDone(native, second.turnId);
	r.tuiShowsSecond = await rig.waitScreen(tui, (x) => x.includes('ok hello second'), 5000).then(() => true, () => false);
	r.loadedAfterTurns = await loaded();
	r.rolloutsForThread = rig.rollouts().filter((p) => p.includes(threadId)).length;
	r.oneThread = r.loadedAfterTurns.length === 1 && r.loadedAfterTurns[0] === threadId;
	r.ok = r.oneThread && r.tui.live && r.tuiShowsSecond && r.firstTurn.status === 'completed';
	if (!r.ok) r.why = `one thread ${r.oneThread}, TUI live ${r.tui.live} (${r.tui.error}), shows second ${r.tuiShowsSecond}`;
});

// ---------------------------------------------------------------- S0 / G4: Validation B again
async function approvalByKey(label, { killBeforeAnswer = false, tuiAfter = false } = {}) {
	const r = { label };
	if (tuiAfter) {
		rig.kill(tui);
		await sleep(500);
	}
	const before = native.messages.length;
	const { turnId } = await startTurn(native, `run ${label}`, { approvalPolicy: 'untrusted' });
	const req = await native.waitFor((m) => native.messages.indexOf(m) >= before && m.method === 'item/commandExecution/requestApproval', 15000);
	r.request = { id: req.id, idType: typeof req.id, itemId: req.params.itemId, turnId: req.params.turnId, sameTurn: req.params.turnId === turnId };
	if (killBeforeAnswer) {
		await rig.waitScreen(tui, (s) => s.includes(DIALOG));
		rig.saveScreen(tui, `${label}-dialog-before-kill`);
		rig.kill(tui);
		await sleep(2000);
		r.resolvedWhileDetached = native.since(before).some((m) => m.method === 'serverRequest/resolved');
	}
	if (killBeforeAnswer || tuiAfter) await newTui(`${label}-resumed`);
	await rig.waitScreen(tui, (s) => s.includes(DIALOG), 15000);
	rig.saveScreen(tui, `${label}-dialog`);
	r.tuiPid = rig.pid(tui);
	rig.keys(tui, 'y');
	rig.counters.keyAnswers++;
	const resolved = await native.waitFor((m) => m.method === 'serverRequest/resolved' && m.params?.requestId === req.id && native.messages.indexOf(m) >= before);
	r.resolved = resolved.params;
	const done = await turnDone(native, turnId);
	r.turnStatus = done.params.turn?.status;
	await sleep(300);
	rig.saveScreen(tui, `${label}-after`);
	r.executions = rig.executions(label);
	r.ok = r.executions === 1 && r.turnStatus === 'completed' && r.request.sameTurn && !r.resolvedWhileDetached;
	if (!r.ok) r.why = `executions ${r.executions}, turn ${r.turnStatus}`;
	return r;
}

await scenario('h1-preconnected', () => approvalByKey('h1'));
await scenario('h2-kill-and-resume', () => approvalByKey('h2', { killBeforeAnswer: true }));
await scenario('h3-tui-after-request', () => approvalByKey('h3', { tuiAfter: true }));

// ---------------------------------------------------------------- S1 / G3: replay to our own client
async function reconnectNative(label, { experimentalApi = true, initialTurnsPage = true } = {}) {
	harvest(native);
	native.close();
	await sleep(200);
	const c = await rig.connect(server.socket, label, { experimentalApi });
	const params = { threadId, excludeTurns: true };
	if (initialTurnsPage) params.initialTurnsPage = { limit: 5, itemsView: 'full' };
	const sent = performance.now();
	const res = await c.request('thread/resume', params);
	const answeredAt = performance.now();
	native = c;
	return { res, rtt: answeredAt - sent, answeredAt: c.now() };
}

await scenario('g3-replay-to-native', async (r) => {
	const before = native.messages.length;
	const { turnId } = await startTurn(native, 'run g3', { approvalPolicy: 'untrusted' });
	const req = await native.waitFor((m) => native.messages.indexOf(m) >= before && m.method === 'item/commandExecution/requestApproval', 15000);
	await rig.waitScreen(tui, (s) => s.includes(DIALOG));
	r.original = { id: req.id, idType: typeof req.id };
	const { res, answeredAt } = await reconnectNative('native-g3');
	if (res.error) throw new Error(`resume: ${res.error.message}`);
	const page = res.result.initialTurnsPage;
	r.initialTurnsPage = page ? { turns: page.data.length, backwardsCursor: page.backwardsCursor ?? null } : null;
	const snapTurn = page?.data.find((t) => t.id === turnId);
	r.snapshotTurn = snapTurn ? { status: snapTurn.status, items: snapTurn.items.map((i) => `${i.type}:${i.status ?? ''}`) } : null;
	r.threadStatusInResume = res.result.thread?.status ?? null;
	const replay = await native.waitFor((m) => m.method === 'item/commandExecution/requestApproval', 5000).catch(() => null);
	r.replayed = replay ? { id: replay.id, idType: typeof replay.id, sameId: replay.id === req.id, msAfterResume: Math.round((replay.at - answeredAt) * 10) / 10 } : null;
	// The TUI answers; Native's new epoch sees resolved and the end.
	rig.keys(tui, 'y');
	rig.counters.keyAnswers++;
	await native.waitFor((m) => m.method === 'serverRequest/resolved' && m.params?.requestId === req.id);
	const done = await turnDone(native, turnId);
	r.turnStatus = done.params.turn.status;
	// One end state: snapshot + events of this epoch against a fresh read.
	const read = await native.call('thread/read', { threadId, includeTurns: true });
	const truth = read.thread.turns.find((t) => t.id === turnId);
	const merged = mergeTurn(snapTurn, native.messages, turnId);
	r.mergedEqualsRead = JSON.stringify(merged) === JSON.stringify(summaryOfTurn(truth));
	r.merged = merged;
	r.read = summaryOfTurn(truth);
	r.executions = rig.executions('g3');
	r.ok = !!r.replayed && r.replayed.sameId && r.mergedEqualsRead && r.executions === 1;
	if (!r.ok) r.why = !r.replayed ? 'no replay to our client' : 'merge or count mismatch';
});

function summaryOfTurn(t) {
	if (!t) return null;
	return { id: t.id, status: t.status, items: t.items.map((i) => ({ id: i.id, type: i.type, status: i.status ?? null, text: i.text ?? null })) };
}
/** The spec's monotone merge (§9.2), the minimum: snapshot first, then completed items and the turn's end. */
function mergeTurn(snap, messages, turnId) {
	const items = new Map();
	let status = snap?.status ?? 'inProgress';
	for (const i of snap?.items ?? []) items.set(i.id, { id: i.id, type: i.type, status: i.status ?? null, text: i.text ?? null });
	const done = new Set();
	for (const m of messages) {
		const p = m.params ?? {};
		if ((p.turnId ?? p.turn?.id) !== turnId) continue;
		if (m.method === 'item/started' && !items.has(p.item.id)) items.set(p.item.id, { id: p.item.id, type: p.item.type, status: p.item.status ?? null, text: p.item.text ?? null });
		if (m.method === 'item/completed' && !done.has(p.item.id)) {
			items.set(p.item.id, { id: p.item.id, type: p.item.type, status: p.item.status ?? null, text: p.item.text ?? null });
			done.add(p.item.id);
		}
		if (m.method === 'turn/completed') status = p.turn.status;
	}
	return { id: turnId, status, items: [...items.values()] };
}

await scenario('g3-no-experimental', async (r) => {
	// Same, but the client does not opt into the experimental API.
	const before = native.messages.length;
	const { turnId } = await startTurn(native, 'run g3b', { approvalPolicy: 'untrusted' });
	const req = await native.waitFor((m) => native.messages.indexOf(m) >= before && m.method === 'item/commandExecution/requestApproval', 15000);
	await rig.waitScreen(tui, (s) => s.includes(DIALOG));
	const { res, answeredAt } = await reconnectNative('native-g3b', { experimentalApi: false, initialTurnsPage: false });
	r.resumeError = res.error?.message ?? null;
	const replay = await native.waitFor((m) => m.method === 'item/commandExecution/requestApproval', 5000).catch(() => null);
	r.replayed = replay ? { id: replay.id, sameId: replay.id === req.id, msAfterResume: Math.round((replay.at - answeredAt) * 10) / 10 } : null;
	rig.keys(tui, 'y');
	rig.counters.keyAnswers++;
	await turnDone(native, turnId);
	// Back to an experimental client for the rest.
	await reconnectNative('native-main');
	r.executions = rig.executions('g3b');
	r.ok = !r.resumeError && r.executions === 1;
	r.replayWithoutExperimental = !!r.replayed;
});

// ---------------------------------------------------------------- S2 / N1
async function nativeAnswers(label, decision) {
	const r = { decision };
	const before = native.messages.length;
	const { turnId } = await startTurn(native, `run ${label}`, { approvalPolicy: 'untrusted' });
	const req = await native.waitFor((m) => native.messages.indexOf(m) >= before && m.method === 'item/commandExecution/requestApproval', 15000);
	await rig.waitScreen(tui, (s) => s.includes(DIALOG));
	rig.saveScreen(tui, `${label}-dialog`);
	r.availableDecisions = req.params.availableDecisions ?? null;
	native.respond(req.id, { decision });
	rig.counters.nativeAnswers++;
	const resolved = await native.waitFor((m) => m.method === 'serverRequest/resolved' && m.params?.requestId === req.id && native.messages.indexOf(m) >= before);
	r.resolved = !!resolved;
	const done = await turnDone(native, turnId);
	r.turnStatus = done.params.turn.status;
	const item = native.messages.find((m) => m.method === 'item/completed' && m.params?.item?.id === req.params.itemId);
	r.itemStatus = item?.params.item.status ?? null;
	// The TUI's dialog closes without a key.
	try {
		await rig.waitScreen(tui, (s) => !s.includes(DIALOG), 5000);
		r.tuiDialogClosed = true;
	} catch (e) {
		r.tuiDialogClosed = false;
	}
	rig.saveScreen(tui, `${label}-after-native-answer`);
	r.executions = rig.executions(label);
	// The TUI takes the next prompt without a restart; what does our client see of it (E10)?
	const pidBefore = rig.pid(tui);
	const mark = native.messages.length;
	rig.send(tui, `typed in tui after ${label}`);
	const started = await native.waitFor((m) => native.messages.indexOf(m) >= mark && m.method === 'turn/started', 10000).catch(() => null);
	r.tuiNextPrompt = !!started;
	if (started) {
		const tid = started.params.turn.id;
		await turnDone(native, tid).catch(() => null);
		const user = native.messages.find((m) => native.messages.indexOf(m) >= mark && m.method === 'item/completed' && m.params?.item?.type === 'userMessage');
		r.typedInTuiSeenAs = user ? { clientId: user.params.item.clientId ?? null, content: user.params.item.content } : null;
		r.typedInTuiMethods = [...new Set(native.since(mark).map((m) => m.method))];
	}
	r.tuiSamePid = rig.pid(tui) === pidBefore;
	const expected = decision === 'accept' ? 1 : 0;
	r.ok = r.executions === expected && r.tuiDialogClosed && r.tuiNextPrompt && r.tuiSamePid;
	if (!r.ok) r.why = `executions ${r.executions} (want ${expected}), dialog closed ${r.tuiDialogClosed}, next prompt ${r.tuiNextPrompt}`;
	return r;
}
await scenario('n1-accept', () => nativeAnswers('n1a', 'accept'));
await scenario('n1-decline', () => nativeAnswers('n1d', 'decline'));

// ---------------------------------------------------------------- S2: Native link breaks before / after its answer
await scenario('break-after-answer', async (r) => {
	const before = native.messages.length;
	const { turnId } = await startTurn(native, 'run brk', { approvalPolicy: 'untrusted' });
	const req = await native.waitFor((m) => native.messages.indexOf(m) >= before && m.method === 'item/commandExecution/requestApproval', 15000);
	await rig.waitScreen(tui, (s) => s.includes(DIALOG));
	native.respond(req.id, { decision: 'accept' });
	rig.counters.nativeAnswers++;
	const { res } = await reconnectNative('native-brk');
	r.resumeOk = !res.error;
	const replay = await native.waitFor((m) => m.method === 'item/commandExecution/requestApproval', 3000).catch(() => null);
	r.replayedAfterAnswer = !!replay;
	const done = await turnDone(native, turnId).catch(() => null);
	r.turnStatus = done?.params.turn.status ?? 'not seen in new epoch';
	if (!done) {
		const read = await native.call('thread/read', { threadId, includeTurns: true });
		r.turnStatus = read.thread.turns.find((t) => t.id === turnId)?.status;
	}
	await rig.waitScreen(tui, (s) => !s.includes(DIALOG), 5000).catch(() => null);
	r.executions = rig.executions('brk');
	r.ok = r.executions === 1 && !r.replayedAfterAnswer;
});

await scenario('break-before-answer-native-answers-replay', async (r) => {
	const before = native.messages.length;
	const { turnId } = await startTurn(native, 'run brk2', { approvalPolicy: 'untrusted' });
	const req = await native.waitFor((m) => native.messages.indexOf(m) >= before && m.method === 'item/commandExecution/requestApproval', 15000);
	await rig.waitScreen(tui, (s) => s.includes(DIALOG));
	await reconnectNative('native-brk2');
	const replay = await native.waitFor((m) => m.method === 'item/commandExecution/requestApproval', 5000);
	r.replayedId = replay.id;
	native.respond(replay.id, { decision: 'accept' });
	rig.counters.nativeAnswers++;
	await native.waitFor((m) => m.method === 'serverRequest/resolved' && m.params?.requestId === req.id);
	await turnDone(native, turnId);
	r.tuiDialogClosed = await rig.waitScreen(tui, (s) => !s.includes(DIALOG), 5000).then(() => true, () => false);
	r.executions = rig.executions('brk2');
	r.ok = r.executions === 1 && r.tuiDialogClosed;
});

// ---------------------------------------------------------------- S1: snapshot during streamed text; S2: interrupt
await scenario('snapshot-mid-text-and-interrupt', async (r) => {
	const before = native.messages.length;
	const { turnId } = await startTurn(native, 'slow s1');
	await native.waitFor((m) => native.messages.indexOf(m) >= before && m.method === 'item/agentMessage/delta', 10000);
	await sleep(1200);
	// A second client resumes mid-text: does the snapshot carry the unfinished text?
	const other = await rig.connect(server.socket, 'observer');
	const res = await other.call('thread/resume', { threadId, excludeTurns: true, initialTurnsPage: { limit: 2, itemsView: 'full' } });
	const t = res.initialTurnsPage?.data.find((x) => x.id === turnId);
	const msg = t?.items.find((i) => i.type === 'agentMessage');
	r.snapshotTurnStatus = t?.status ?? null;
	r.snapshotAgentMessage = msg ? { status: msg.status ?? null, textLength: (msg.text ?? '').length } : null;
	r.observerGetsDeltas = await other.waitFor((m) => m.method === 'item/agentMessage/delta', 2000).then(() => true, () => false);
	r.threadStatusMidTurn = res.thread?.status ?? null;
	// Interrupt, then the same interrupt again.
	const i1 = await native.request('turn/interrupt', { threadId, turnId });
	rig.counters.interrupts++;
	r.interrupt1 = i1.error ? { error: i1.error } : { result: i1.result };
	const done = await turnDone(native, turnId, 10000);
	r.turnStatus = done.params.turn.status;
	const i2 = await native.request('turn/interrupt', { threadId, turnId });
	r.interrupt2 = i2.error ? { error: i2.error } : { result: i2.result };
	other.close();
	r.ok = r.turnStatus === 'interrupted';
});

await scenario('steer', async (r) => {
	const before = native.messages.length;
	const { turnId } = await startTurn(native, 'slow s2');
	await native.waitFor((m) => native.messages.indexOf(m) >= before && m.method === 'item/agentMessage/delta', 10000);
	// Does a steer's clientUserMessageId come back as the userMessage's clientId (spec §21.2, §21.4)?
	const steerMessageId = `gjetr:rig:steer-${randomUUID()}`;
	const s = await native.request('turn/steer', {
		threadId,
		expectedTurnId: turnId,
		input: [{ type: 'text', text: 'steered text', text_elements: [] }],
		clientUserMessageId: steerMessageId,
	});
	r.steer = s.error ? { error: s.error } : { result: s.result };
	const done = await turnDone(native, turnId, 20000);
	r.turnStatus = done.params.turn.status;
	const userItems = native
		.since(before)
		.filter((m) => (m.method === 'item/started' || m.method === 'item/completed') && m.params?.item?.type === 'userMessage' && m.params.turnId === turnId);
	r.userMessagesInTurn = userItems.filter((m) => m.method === 'item/completed').length;
	r.steerMessageId = steerMessageId;
	r.userMessageClientIds = userItems.map((m) => ({ method: m.method, id: m.params.item.id, clientId: m.params.item.clientId ?? null }));
	r.steerEchoesClientId = userItems.some((m) => m.params.item.clientId === steerMessageId);
	// And in the thread's own record: a fresh resume's page.
	const page = await native.request('thread/turns/list', { threadId, limit: 2 });
	const turn = page.result?.data?.find((t) => t.id === turnId);
	r.snapshotUserClientIds = turn ? turn.items.filter((i) => i.type === 'userMessage').map((i) => i.clientId ?? null) : null;
	const late = await native.request('turn/steer', { threadId, expectedTurnId: turnId, input: [{ type: 'text', text: 'too late', text_elements: [] }] });
	r.steerAfterEnd = late.error ? { error: late.error } : { result: late.result };
	r.ok = !s.error;
});

await scenario('turn-start-during-turn', async (r) => {
	const before = native.messages.length;
	const { turnId } = await startTurn(native, 'slow s3');
	await native.waitFor((m) => native.messages.indexOf(m) >= before && m.method === 'item/agentMessage/delta', 10000);
	const second = await native.request('turn/start', { threadId, input: [{ type: 'text', text: 'second while running', text_elements: [] }] });
	r.second = second.error ? { error: second.error } : { turnId: second.result.turn?.id, sameTurn: second.result.turn?.id === turnId };
	await turnDone(native, turnId, 20000).catch(() => null);
	if (second.result?.turn?.id && second.result.turn.id !== turnId) await turnDone(native, second.result.turn.id, 20000).catch(() => null);
	r.turnsStarted = native.since(before).filter((m) => m.method === 'turn/started').map((m) => m.params.turn.id);
	r.ok = true;
});

// ---------------------------------------------------------------- S2: other request forms, for the card's text only
await scenario('file-change-request-form', async (r) => {
	const before = native.messages.length;
	const { turnId } = await startTurn(native, 'patch pf', { approvalPolicy: 'untrusted' });
	const req = await native.waitFor((m) => native.messages.indexOf(m) >= before && m.id !== undefined && m.method?.includes('requestApproval'), 15000).catch(() => null);
	r.method = req?.method ?? null;
	r.params = req ? Object.keys(req.params) : null;
	r.sample = req?.params ?? null;
	if (req) {
		const screen = await rig.waitScreen(tui, (s) => s.includes('Would you like'), 8000).catch((e) => e.screen);
		writeFileSync(`${rig.out}/screen-patch-dialog.txt`, screen ?? '');
		rig.keys(tui, 'y');
		rig.counters.keyAnswers++;
	}
	await turnDone(native, turnId, 15000).catch(() => null);
	r.ok = !!req;
});

// ---------------------------------------------------------------- S2: the TUI moves to another thread
await scenario('tui-new-thread', async (r) => {
	const mark = native.messages.length;
	await rig.waitScreen(tui, (s) => !s.includes('Would you like') && s.includes('Ask Codex'), 8000).catch(() => null);
	const loadedBefore = await loaded();
	rig.send(tui, '/new');
	await sleep(2500);
	rig.saveScreen(tui, 'after-slash-new');
	r.methodsSeen = [...new Set(native.since(mark).map((m) => m.method))];
	r.threadStarted = native.since(mark).filter((m) => m.method === 'thread/started').map((m) => ({ id: m.params.thread?.id, ephemeral: m.params.thread?.ephemeral }));
	r.loadedBefore = loadedBefore;
	r.loadedAfter = await loaded();
	r.detectable = r.threadStarted.some((t) => !t.ephemeral) || r.loadedAfter.length !== loadedBefore.length;
	// The TUI is on another thread now: put it back on ours for the rest.
	rig.kill(tui);
	await sleep(300);
	await newTui('after-new-resumed');
	r.ok = true;
});

// ---------------------------------------------------------------- S2: server restart and resume
await scenario('server-restart', async (r) => {
	r.oldServerPid = rig.pid(server.address);
	rig.kill(tui);
	rig.kill(server.address);
	harvest(native);
	native.close();
	rig.counters.restarts++;
	await sleep(500);
	generation++;
	server = rig.startServer(bindingId, generation);
	native = await rig.connect(server.socket, `native-gen${generation}`);
	const res = await native.request('thread/resume', { threadId, excludeTurns: true, initialTurnsPage: { limit: 3 } });
	r.resume = res.error ? { error: res.error } : { ok: true, turns: res.result.initialTurnsPage?.data.length ?? null };
	r.newServerPid = rig.pid(server.address);
	await newTui('gen2');
	const before = native.messages.length;
	const { turnId } = await startTurn(native, 'run gen2', { approvalPolicy: 'untrusted' });
	const req = await native.waitFor((m) => native.messages.indexOf(m) >= before && m.method === 'item/commandExecution/requestApproval', 15000);
	r.firstRequestIdOnNewServer = { id: req.id, type: typeof req.id };
	await rig.waitScreen(tui, (s) => s.includes(DIALOG));
	rig.keys(tui, 'y');
	rig.counters.keyAnswers++;
	await turnDone(native, turnId);
	r.executions = rig.executions('gen2');
	const bad = await native.request('thread/resume', { threadId: '00000000-0000-0000-0000-000000000000', excludeTurns: true });
	r.resumeUnknownThread = bad.error ? { error: bad.error } : { unexpectedlyOk: true };
	r.loaded = await loaded();
	r.ok = !res.error && r.executions === 1;
});

// ---------------------------------------------------------------- S1: an aborted start
await scenario('aborted-start', async (r) => {
	const before = rig.rollouts().length;
	const st = await native.call('thread/start', { cwd: rig.work });
	r.extraThread = st.thread.id;
	await sleep(500);
	r.rolloutsBefore = before;
	r.rolloutsAfterStartNoTurn = rig.rollouts().length;
	r.fileForEmptyThread = rig.rollouts().some((p) => p.includes(st.thread.id));
	r.ok = true;
});

// ---------------------------------------------------------------- parity: the session bar's settings and context
// What the native view's pickers and context readout can stand on: model/list,
// the settings a thread answers with, whether a turn's overrides stay for the
// next turn and a resume, the usage notification, and what the TUI shows.
const settingsOf = (res) =>
	res && {
		model: res.model ?? null,
		reasoningEffort: res.reasoningEffort ?? null,
		approvalPolicy: res.approvalPolicy ?? null,
		sandbox: res.sandbox ?? null,
		approvalsReviewer: res.approvalsReviewer ?? null,
		threadModel: res.thread?.model ?? null,
		threadReasoningEffort: res.thread?.reasoningEffort ?? null,
	};
async function tuiPopup(command, label) {
	rig.send(tui, command);
	await sleep(1500);
	const screen = rig.saveScreen(tui, label);
	rig.keys(tui, 'Escape');
	await sleep(500);
	return screen.split('\n').filter((line) => line.trim()).slice(-24);
}

await scenario('parity', async (r) => {
	await rig.waitScreen(tui, (s) => !s.includes('Would you like') && tuiReady(s), 8000).catch(() => null);
	const list = await native.request('model/list', {});
	r.modelList = list.error
		? { error: list.error }
		: {
				keys: Object.keys(list.result),
				nextCursor: list.result.nextCursor ?? null,
				models: list.result.data.map((m) => ({
					id: m.id,
					model: m.model,
					displayName: m.displayName,
					isDefault: m.isDefault,
					hidden: m.hidden,
					defaultReasoningEffort: m.defaultReasoningEffort,
					supportedReasoningEfforts: m.supportedReasoningEfforts.map((e) => e.reasoningEffort),
				})),
				first: list.result.data[0] ?? null,
			};
	const hidden = await native.request('model/list', { includeHidden: true });
	r.modelListHiddenCount = hidden.error ? { error: hidden.error } : hidden.result.data.length;
	const listed = list.result?.data ?? [];
	const pick = listed.find((m) => !m.isDefault) ?? listed[0] ?? null;
	const overrideModel = pick?.model ?? 'parity-model';
	const overrideEffort = pick?.supportedReasoningEfforts?.at(-1)?.reasoningEffort ?? 'high';
	r.override = { model: overrideModel, effort: overrideEffort, approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly' } };

	const read0 = await native.request('thread/read', { threadId, includeTurns: false });
	r.readBefore = read0.error ? { error: read0.error } : { model: read0.result.thread.model ?? null, reasoningEffort: read0.result.thread.reasoningEffort ?? null };
	r.tuiBefore = await tuiPopup('/status', 'parity-status-before');

	const mark = native.messages.length;
	const stubMark = stub.requests.length;
	const first = await startTurn(native, 'hello parity1', { model: overrideModel, effort: overrideEffort, approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly' } });
	await turnDone(native, first.turnId);
	await sleep(500);
	const notes = native.since(mark);
	r.settingsUpdated = notes.filter((m) => m.method === 'thread/settings/updated').map((m) => {
		const s = m.params.threadSettings;
		return { model: s.model, effort: s.effort ?? null, approvalPolicy: s.approvalPolicy, sandboxPolicy: s.sandboxPolicy, collaborationMode: s.collaborationMode?.mode ?? null };
	});
	r.settingsUpdatedBeforeTurnStarted = (() => {
		const a = notes.findIndex((m) => m.method === 'thread/settings/updated');
		const b = notes.findIndex((m) => m.method === 'turn/started');
		return a >= 0 && b >= 0 ? a < b : null;
	})();
	r.tokenUsage = notes.filter((m) => m.method === 'thread/tokenUsage/updated').map((m) => m.params.tokenUsage);
	r.methodsSeen = [...new Set(notes.map((m) => m.method))];

	const second = await startTurn(native, 'hello parity2');
	await turnDone(native, second.turnId);
	await sleep(500);
	r.settingsUpdatedOnPlainTurn = native.since(mark).filter((m) => m.method === 'thread/settings/updated').length - r.settingsUpdated.length;
	r.stubRequests = stub.requests.slice(stubMark).map((e) => ({ decision: e.decision, lastUser: e.lastUser, model: e.model, reasoning: e.reasoning }));

	const read1 = await native.request('thread/read', { threadId, includeTurns: false });
	r.readAfter = read1.error ? { error: read1.error } : { model: read1.result.thread.model ?? null, reasoningEffort: read1.result.thread.reasoningEffort ?? null };
	const other = await rig.connect(server.socket, 'native-parity');
	const resumed = await other.request('thread/resume', { threadId, excludeTurns: true });
	r.resumeAfter = resumed.error ? { error: resumed.error } : settingsOf(resumed.result);
	r.resumeCarriesUsage = resumed.error ? null : Object.keys(resumed.result).filter((k) => /usage|token/i.test(k));
	// Overrides on a resume of a loaded thread: taken, or ignored?
	const mark2 = native.messages.length;
	const resumeOverride = await other.request('thread/resume', { threadId, excludeTurns: true, model: 'parity-resume-model', approvalPolicy: 'on-request' });
	r.resumeWithOverride = resumeOverride.error ? { error: resumeOverride.error } : settingsOf(resumeOverride.result);
	await sleep(500);
	r.settingsUpdatedAfterResumeOverride = native.since(mark2).filter((m) => m.method === 'thread/settings/updated').map((m) => m.params.threadSettings.model);
	const again = await other.request('thread/resume', { threadId, excludeTurns: true });
	r.resumeAfterOverride = again.error ? { error: again.error } : settingsOf(again.result);
	other.close();

	r.tuiAfter = await tuiPopup('/status', 'parity-status-after');
	r.tuiPermissions = await tuiPopup('/permissions', 'parity-permissions');
	r.tuiModel = await tuiPopup('/model', 'parity-model');
	// Each preset the TUI's /permissions offers, picked there, then a prompt
	// typed there: the settings its turn/start carries are the preset's pair.
	r.presets = [];
	for (let i = 0; i < 4; i++) {
		const p = { index: i + 1 };
		// From before the pick: the TUI applies a preset when it is picked, not with its next turn.
		const mark = native.messages.length;
		rig.send(tui, '/permissions');
		await sleep(1500);
		for (let k = 0; k < i; k++) rig.keys(tui, 'Down');
		await sleep(300);
		p.picked = (rig.screen(tui).split('\n').find((l) => l.includes('›') && /\d\./.test(l)) ?? '').trim();
		rig.keys(tui, 'Enter');
		await sleep(1500);
		p.afterPick = rig.saveScreen(tui, `parity-preset-${i + 1}-picked`).split('\n').filter((l) => l.trim()).slice(-8);
		// A confirmation (Full Access): take the first, affirmative choice.
		if (/enter (select|confirm)/i.test(p.afterPick.join('\n'))) {
			rig.keys(tui, 'Enter');
			await sleep(1000);
			p.confirmed = rig.saveScreen(tui, `parity-preset-${i + 1}-confirmed`).split('\n').filter((l) => l.trim()).slice(-8);
		}
		p.updatedBeforePrompt = native.since(mark).some((m) => m.method === 'thread/settings/updated');
		rig.send(tui, `hello preset${i + 1}`);
		const started = await native.waitFor((m) => native.messages.indexOf(m) >= mark && m.method === 'turn/started', 10000).catch(() => null);
		if (started) await turnDone(native, started.params.turn.id).catch(() => null);
		await sleep(300);
		p.settings = native.since(mark).filter((m) => m.method === 'thread/settings/updated').map((m) => {
			const s = m.params.threadSettings;
			return { approvalPolicy: s.approvalPolicy, approvalsReviewer: s.approvalsReviewer, sandboxPolicy: s.sandboxPolicy, activePermissionProfile: s.activePermissionProfile ?? null };
		});
		r.presets.push(p);
	}
	// The TUI changes settings without a turn: the experimental thread/settings/update.
	// Does it take a change from another client, at once, and does the TUI follow?
	const settingsCalls = [
		{ model: listed[0]?.model ?? 'parity-model', effort: 'medium', approvalPolicy: 'on-request', approvalsReviewer: 'user', permissions: ':read-only' },
		{ approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', permissions: ':workspace' },
		{ approvalPolicy: 'never', approvalsReviewer: 'user', permissions: ':danger-full-access' },
		{ approvalPolicy: 'on-request', approvalsReviewer: 'user', sandboxPolicy: { type: 'workspaceWrite' } },
		{ model: 'parity-unlisted-model' },
	];
	r.settingsUpdate = [];
	for (const [i, change] of settingsCalls.entries()) {
		const mark = native.messages.length;
		const res = await native.request('thread/settings/update', { threadId, ...change });
		await sleep(700);
		const s = native.since(mark).filter((m) => m.method === 'thread/settings/updated').map((m) => m.params.threadSettings);
		r.settingsUpdate.push({
			sent: change,
			answer: res.error ? { error: res.error } : { result: res.result },
			updated: s.map((x) => ({ model: x.model, effort: x.effort ?? null, approvalPolicy: x.approvalPolicy, approvalsReviewer: x.approvalsReviewer, sandboxPolicy: x.sandboxPolicy, activePermissionProfile: x.activePermissionProfile ?? null })),
			tuiFooter: rig.saveScreen(tui, `parity-settings-update-${i + 1}`).split('\n').filter((l) => l.trim()).slice(-3),
		});
	}
	{
		const stubMark2 = stub.requests.length;
		const t = await startTurn(native, 'hello parity3');
		await turnDone(native, t.turnId).catch(() => null);
		r.turnAfterSettingsUpdate = stub.requests.slice(stubMark2).map((e) => ({ lastUser: e.lastUser, model: e.model, reasoning: e.reasoning }));
	}
	r.tuiPermissionsAfterUpdate = await tuiPopup('/permissions', 'parity-permissions-after-update');
	// Last: a version without it leaves the text in the composer.
	r.tuiApprovals = await tuiPopup('/approvals', 'parity-approvals');
	r.persisted = r.resumeAfter?.model === overrideModel && r.stubRequests.at(-1)?.model === overrideModel;
	r.ok = !list.error && r.settingsUpdated.length > 0;
	if (!r.ok) r.why = `model/list ${JSON.stringify(list.error ?? null)}, settings updates ${r.settingsUpdated.length}`;
});

// ---------------------------------------------------------------- slash: skills, compact, review
// What the native view's `/` menu stands on: what skills/list answers for a
// cwd with skills in it, what a turn carrying a skill item sends the model
// beside plain `$name` text, and what thread/compact/start and review/start
// emit on the thread.
const noteSummary = (m) => {
	const p = m.params ?? {};
	const item = p.item ? { type: p.item.type, id: p.item.id, ...(p.item.type === 'userMessage' ? { content: p.item.content } : {}), ...(p.item.type === 'enteredReviewMode' || p.item.type === 'exitedReviewMode' ? { review: typeof p.item.review === 'string' ? p.item.review.slice(0, 300) : p.item.review } : {}), ...(p.item.type === 'agentMessage' ? { text: (p.item.text ?? '').slice(0, 200) } : {}) } : undefined;
	return { method: m.method, ...(m.id !== undefined ? { request: true } : {}), ...(p.threadId ? { threadId: p.threadId === threadId ? 'thread' : p.threadId } : {}), ...(p.turn ? { turn: { id: p.turn.id, status: p.turn.status } } : {}), ...(p.turnId ? { turnId: p.turnId } : {}), ...(item ? { item } : {}) };
};
const skillFile = (dir, name, description, body) => {
	mkdirSync(dir, { recursive: true });
	writeFileSync(`${dir}/SKILL.md`, `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`);
};
async function settle(c, mark, pred, ms = 20000) {
	await c.waitFor((m) => c.messages.indexOf(m) >= mark && pred(m), ms).catch(() => null);
	await sleep(800);
}

await scenario('slash', async (r) => {
	stub.capture = true;
	execFileSync('git', ['init', '-q', rig.work]);
	execFileSync('git', ['-C', rig.work, '-c', 'user.name=rig', '-c', 'user.email=rig@invalid', 'commit', '-q', '--allow-empty', '-m', 'rig']);
	const listed = async (params) => {
		const res = await native.request('skills/list', params);
		return res.error
			? { error: res.error }
			: res.result.data.map((e) => ({ cwd: e.cwd, errors: e.errors, skills: e.skills.map((s) => ({ name: s.name, description: s.description, shortDescription: s.shortDescription ?? null, path: s.path, scope: s.scope, enabled: s.enabled, interface: s.interface ?? null, keys: Object.keys(s) })) }));
	};
	r.listBefore = await listed({ cwds: [rig.work] });
	const markChanged = native.messages.length;
	skillFile(`${rig.work}/.agents/skills/rig-skill`, 'rig-skill', 'Answers with the rig marker when asked to.', 'RIG SKILL BODY: reply with the word rigskill.');
	skillFile(`${rig.work}/.codex/skills/rig-codex-dir`, 'rig-codex-dir', 'A skill under .codex/skills in the repo.', 'RIG CODEX DIR BODY.');
	skillFile(`${rig.codexHome}/skills/rig-user-skill`, 'rig-user-skill', 'A user skill in CODEX_HOME.', 'RIG USER SKILL BODY.');
	await sleep(2500);
	r.skillsChangedNotes = native.since(markChanged).filter((m) => m.method === 'skills/changed').length;
	r.listCached = await listed({ cwds: [rig.work] });
	r.listReloaded = await listed({ cwds: [rig.work], forceReload: true });
	r.listNoCwds = await listed({});
	const all = (r.listReloaded[0]?.skills ?? []);
	const skill = all.find((s) => s.name === 'rig-skill');
	r.skillUsed = skill ?? null;

	// The same ask three ways: plain text $name, a skill item beside the text, a mention item.
	const ways = [
		{ label: 'text-dollar', input: [{ type: 'text', text: '$rig-skill hello slash1', text_elements: [] }] },
		{ label: 'skill-item', input: [{ type: 'text', text: 'hello slash2', text_elements: [] }, ...(skill ? [{ type: 'skill', name: skill.name, path: skill.path }] : [])] },
		{ label: 'skill-item-dollar', input: [{ type: 'text', text: '$rig-skill hello slash3', text_elements: [] }, ...(skill ? [{ type: 'skill', name: skill.name, path: skill.path }] : [])] },
		{ label: 'skill-item-alone', input: skill ? [{ type: 'skill', name: skill.name, path: skill.path }] : [] },
		{ label: 'mention-item', input: [{ type: 'text', text: 'hello slash5', text_elements: [] }, ...(skill ? [{ type: 'mention', name: skill.name, path: skill.path }] : [])] },
	];
	r.turns = [];
	for (const w of ways) {
		const mark = native.messages.length;
		const stubMark = stub.requests.length;
		const res = await native.request('turn/start', { threadId, input: w.input, clientUserMessageId: `intent-${w.label}` });
		const t = { label: w.label, sent: w.input, answer: res.error ? { error: res.error } : { turnId: res.result.turn?.id } };
		if (!res.error) await turnDone(native, res.result.turn.id).catch(() => null);
		await sleep(400);
		t.notes = native.since(mark).filter((m) => m.method?.startsWith('item/') && (m.params?.item?.type === 'userMessage')).map(noteSummary);
		t.model = stub.requests.slice(stubMark).filter((e) => e.decision !== 'title').map((e) => ({ decision: e.decision, lastUser: e.lastUser, inputTail: e.inputTail }));
		r.turns.push(t);
	}
	r.tuiAfterSkills = rig.saveScreen(tui, 'slash-after-skills').split('\n').filter((l) => l.trim()).slice(-30);

	// /compact
	{
		const mark = native.messages.length;
		const stubMark = stub.requests.length;
		const res = await native.request('thread/compact/start', { threadId });
		r.compact = { answer: res.error ? { error: res.error } : res.result };
		await settle(native, mark, (m) => m.method === 'turn/completed', 20000);
		r.compact.notes = native.since(mark).map(noteSummary);
		r.compact.model = stub.requests.slice(stubMark).map((e) => ({ decision: e.decision, lastUser: e.lastUser, inputTail: e.inputTail }));
		r.compact.tui = rig.saveScreen(tui, 'slash-after-compact').split('\n').filter((l) => l.trim()).slice(-12);
	}
	// /review: the working tree, then custom instructions.
	writeFileSync(`${rig.work}/review-me.txt`, 'an uncommitted change\n');
	r.review = [];
	for (const target of [{ type: 'uncommittedChanges' }, { type: 'custom', instructions: 'Review the rig for problems.' }]) {
		const mark = native.messages.length;
		const stubMark = stub.requests.length;
		const res = await native.request('review/start', { threadId, target });
		const v = { target, answer: res.error ? { error: res.error } : { keys: Object.keys(res.result), reviewThreadId: res.result.reviewThreadId === threadId ? 'thread' : res.result.reviewThreadId, turn: { id: res.result.turn?.id, status: res.result.turn?.status, items: res.result.turn?.items?.length ?? null } } };
		if (!res.error) await turnDone(native, res.result.turn.id, 30000).catch(() => null);
		await sleep(800);
		v.notes = native.since(mark).map(noteSummary);
		v.model = stub.requests.slice(stubMark).map((e) => ({ decision: e.decision, lastUser: e.lastUser, inputTail: e.inputTail }));
		v.tui = rig.saveScreen(tui, `slash-after-review-${target.type}`).split('\n').filter((l) => l.trim()).slice(-16);
		r.review.push(v);
	}
	// How the thread keeps them: what a reopened tab reads back.
	const read = await native.request('thread/read', { threadId, includeTurns: true });
	r.readBack = read.error
		? { error: read.error }
		: read.result.thread.turns.slice(-9).map((t) => ({ id: t.id, status: t.status, items: t.items.map((i) => ({ type: i.type, ...(i.type === 'userMessage' ? { content: i.content } : {}), ...(i.type === 'enteredReviewMode' || i.type === 'exitedReviewMode' ? { review: typeof i.review === 'string' ? i.review.slice(0, 200) : i.review } : {}) })) }));
	stub.capture = false;
	r.ok = Array.isArray(r.listReloaded) && !!skill && !r.compact.answer.error && r.review.every((v) => !v.answer.error);
	if (!r.ok) r.why = `skill ${!!skill}, compact ${JSON.stringify(r.compact.answer)}, review ${JSON.stringify(r.review.map((v) => v.answer.error ?? null))}`;
});

// ---------------------------------------------------------------- pickers: settings before the first message
// What the session bar's pickers can show and set before the thread exists:
// which call gives the settings the first message's thread/start will run
// with (model/list's isDefault, config/read, the thread/start answer), per
// config, and whether thread/settings/update right after thread/start and
// before turn/start carries the pick to the first turn. Each case on a fresh
// server, its config written before it starts.
const BASE_TOP = ['model = "mock-model"', 'approval_policy = "on-request"', 'sandbox_mode = "danger-full-access"'];
const configOf = (res) =>
	res.error
		? { error: res.error }
		: {
				keys: Object.keys(res.result),
				model: res.result.config?.model ?? null,
				model_reasoning_effort: res.result.config?.model_reasoning_effort ?? null,
				approval_policy: res.result.config?.approval_policy ?? null,
				approvals_reviewer: res.result.config?.approvals_reviewer ?? null,
				sandbox_mode: res.result.config?.sandbox_mode ?? null,
				default_permissions: res.result.config?.default_permissions ?? null,
				origins: Object.fromEntries(Object.entries(res.result.origins ?? {}).filter(([k]) => /^(model|model_reasoning_effort|approval_policy|approvals_reviewer|sandbox_mode)$/.test(k))),
			};
const startSettings = (res) =>
	res.error
		? { error: res.error }
		: {
				model: res.result.model ?? null,
				reasoningEffort: res.result.reasoningEffort ?? null,
				approvalPolicy: res.result.approvalPolicy ?? null,
				approvalsReviewer: res.result.approvalsReviewer ?? null,
				sandbox: res.result.sandbox ?? null,
				activePermissionProfile: res.result.activePermissionProfile ?? null,
			};
const updatedOf = (notes) =>
	notes
		.filter((m) => m.method === 'thread/settings/updated')
		.map((m) => {
			const s = m.params.threadSettings;
			return { model: s.model, effort: s.effort ?? null, approvalPolicy: s.approvalPolicy, approvalsReviewer: s.approvalsReviewer, sandboxPolicy: s.sandboxPolicy?.type ?? null, activePermissionProfile: s.activePermissionProfile ?? null };
		});

async function pickersCase(r, label, top, run, { trusted = true } = {}) {
	rig.writeConfig(stub.url, top, { trusted });
	const { s, c } = await freshServer(`pick-${label}`);
	const k = { config: top, trusted };
	try {
		const list = await c.request('model/list', {});
		const listed = list.result?.data ?? [];
		const def = listed.find((m) => m.isDefault);
		k.modelListDefault = def ? { model: def.model, defaultReasoningEffort: def.defaultReasoningEffort } : null;
		k.configRead = configOf(await c.request('config/read', { cwd: rig.work }));
		k.configReadNoCwd = configOf(await c.request('config/read', {}));
		k.loadedBeforeStart = (await c.call('thread/loaded/list', {})).data.length;
		await run(c, k, listed, s);
	} finally {
		r[label] = k;
		c.close();
		cleanup(s.address);
		await sleep(300);
	}
	return k;
}

await scenario('pickers', async (r) => {
	// A: the rig's config, an unlisted model and no effort; the pick by thread/settings/update before turn/start.
	await pickersCase(r, 'configModelUnlisted', BASE_TOP, async (c, k, listed, s) => {
		const st = await c.request('thread/start', { cwd: rig.work });
		k.threadStart = startSettings(st);
		const tid = st.result.thread.id;
		const pick = listed.find((m) => !m.isDefault) ?? listed[0];
		const change = { model: pick.model, effort: pick.supportedReasoningEfforts.at(-1).reasoningEffort, approvalPolicy: 'on-request', approvalsReviewer: 'user', permissions: ':read-only' };
		const mark = c.messages.length;
		const up = await c.request('thread/settings/update', { threadId: tid, ...change });
		k.update = { sent: change, answer: up.error ? { error: up.error } : up.result };
		const stubMark = stub.requests.length;
		const ts = await c.request('turn/start', { threadId: tid, input: [{ type: 'text', text: 'hello pickers', text_elements: [] }], clientUserMessageId: 'intent-pickers' });
		if (!ts.error) await turnDone(c, ts.result.turn.id).catch(() => null);
		await sleep(500);
		const notes = c.since(mark);
		k.updated = updatedOf(notes);
		k.order = notes.filter((m) => m.method === 'thread/settings/updated' || m.method === 'turn/started' || (m.id !== undefined && m.result !== undefined)).map((m) => m.method ?? 'answer');
		k.firstTurnModel = stub.requests.slice(stubMark).filter((e) => e.decision !== 'title').map((e) => ({ model: e.model, reasoning: e.reasoning }));
		k.resumeAfter = startSettings(await c.request('thread/resume', { threadId: tid, excludeTurns: true }));
		// The TUI on that thread: does its footer show the pick?
		const t = rig.startTui('gs-pick', s.socket, tid);
		await rig.waitScreen(t, tuiReady, 15000).catch(() => null);
		await sleep(1000);
		k.tuiFooter = rig.saveScreen(t, 'pickers-tui').split('\n').filter((l) => l.trim()).slice(-3);
		cleanup(t);
		// Refused updates: an effort Codex does not know, and a thread it does not have.
		const bad = await c.request('thread/settings/update', { threadId: tid, effort: 'bogus' });
		k.updateBadEffort = bad.error ? { error: bad.error } : { result: bad.result };
		const noThread = await c.request('thread/settings/update', { threadId: '00000000-0000-0000-0000-000000000000', model: pick.model });
		k.updateUnknownThread = noThread.error ? { error: noThread.error } : { result: noThread.result };
	});
	// B: a listed model that is not model/list's default, with an effort and permissions in the config.
	await pickersCase(r, 'configModelListed', ['model = "gpt-6.1-terra"', 'model_reasoning_effort = "high"', 'approval_policy = "never"', 'sandbox_mode = "read-only"'], async (c, k) => {
		k.threadStart = startSettings(await c.request('thread/start', { cwd: rig.work }));
	});
	// C: no model, effort or permissions in the config: what the first turn asks the model for.
	const firstTurnOf = async (c, k, threadId) => {
		const stubMark = stub.requests.length;
		const ts = await c.request('turn/start', { threadId, input: [{ type: 'text', text: 'hello defaults', text_elements: [] }] });
		if (!ts.error) await turnDone(c, ts.result.turn.id).catch(() => null);
		k.firstTurnModel = stub.requests.slice(stubMark).filter((e) => e.decision !== 'title').map((e) => ({ model: e.model, reasoning: e.reasoning }));
	};
	await pickersCase(r, 'configEmpty', [], async (c, k) => {
		const st = await c.request('thread/start', { cwd: rig.work });
		k.threadStart = startSettings(st);
		if (!st.error) await firstTurnOf(c, k, st.result.thread.id);
	});
	// C': the same in a folder the config does not trust.
	await pickersCase(
		r,
		'configEmptyUntrusted',
		[],
		async (c, k) => {
			k.threadStart = startSettings(await c.request('thread/start', { cwd: rig.work }));
		},
		{ trusted: false },
	);
	// D: the pick in thread/start's own params (they have no effort; a config override carries it).
	await pickersCase(r, 'startParams', BASE_TOP, async (c, k, listed) => {
		const pick = listed.find((m) => !m.isDefault) ?? listed[0];
		const params = { cwd: rig.work, model: pick.model, approvalPolicy: 'on-request', approvalsReviewer: 'user', permissions: ':read-only', config: { model_reasoning_effort: 'high' } };
		const mark = c.messages.length;
		const st = await c.request('thread/start', params);
		k.sent = params;
		k.threadStart = startSettings(st);
		k.updatedOnStart = updatedOf(c.since(mark));
		if (!st.error) {
			const stubMark = stub.requests.length;
			const ts = await c.request('turn/start', { threadId: st.result.thread.id, input: [{ type: 'text', text: 'hello start params', text_elements: [] }] });
			if (!ts.error) await turnDone(c, ts.result.turn.id).catch(() => null);
			k.firstTurnModel = stub.requests.slice(stubMark).filter((e) => e.decision !== 'title').map((e) => ({ model: e.model, reasoning: e.reasoning }));
		}
	});
	rig.writeConfig(stub.url);
	const a = r.configModelUnlisted;
	r.ok = !!a && !a.update?.answer?.error && a.firstTurnModel?.some((m) => m.model === a.update.sent.model);
	if (!r.ok) r.why = `update ${JSON.stringify(a?.update)}, first turn ${JSON.stringify(a?.firstTurnModel)}`;
});

// ---------------------------------------------------------------- S3: hold the server for a client over SSH
// With --hold-ssh, write ssh-ready.json and wait (≤ 180 s) for ssh-done: a client
// outside this namespace reaches the socket through `codex app-server proxy`.
if (args.includes('--hold-ssh')) {
	await scenario('hold-for-ssh', async (r) => {
		const { existsSync } = await import('node:fs');
		writeFileSync(`${rig.out}/ssh-ready.json`, JSON.stringify({ socket: server.socket, threadId, codex: CODEX, countFile: rig.countFile }));
		rig.log(`holding for SSH: ${server.socket}`);
		const until = Date.now() + 180000;
		while (!existsSync(`${rig.out}/ssh-done`) && Date.now() < until) await sleep(250);
		r.done = existsSync(`${rig.out}/ssh-done`);
		r.executionsSsh = rig.executions('ssh1');
		r.ok = r.done;
	});
}

results.ids = { bindingId, threadId, generation, serverAddress: server?.address, tuiAddress: tui, serverPid: server ? rig.pid(server.address) : null, tuiPid: tui ? rig.pid(tui) : null };
results.totalExecutions = readFileSync(rig.countFile, 'utf8').split('\n').filter(Boolean).length;
finish(0);
