#!/usr/bin/env node
// Spec 0.12.0 §14 S5 / gate G5: can a Herdr Core document decide input
// ownership between two Gjetr clients? Starts an isolated herdr-core (own
// HC_SESSION, scratch XDG), connects two clients over `hc connect`, and
// races versioned `doc.set` writes against the same version many times.
//
//   node scripts/codex/s5-lease.mjs [--rounds N] [--ssh-via "mac oma"] [--out DIR]
//
// --ssh-via runs the second client as `ssh <a> ssh <b> env -i … hc connect`
// (a double hop back to this machine), for doc-event latency over SSH.
import { writeFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { HC, HcClient, IsolatedCore, envPrefix, scratch } from './lib/hcIsolated.mjs';

const args = process.argv.slice(2);
const opt = (name, fallback) => {
	const i = args.indexOf(name);
	return i < 0 ? fallback : args[i + 1];
};
const ROUNDS = Number(opt('--rounds', '500'));
const SSH_VIA = opt('--ssh-via', '');
const OUT = opt('--out', `${process.env.HOME}/scratch/gjetr-012/s5-${new Date().toISOString().replace(/[:.]/g, '')}`);
mkdirSync(OUT, { recursive: true });

const DOC = 'gjetr-codex';
const BINDING = 'b-test';
const log = [];
const note = (line) => {
	log.push(line);
	console.log(line);
};

const dir = scratch('g12s5');
const core = new IsolatedCore(dir, 'g12s5');
const status = core.start();
note(`core ${core.version} pid ${core.pid} id ${core.coreId} scratch ${dir}`);
note(`hc binary ${HC} (${execFileSync(HC, ['--version'], { encoding: 'utf8' }).trim()})`);
note(`gjetr commit ${execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()}`);
note(`command node scripts/codex/s5-lease.mjs ${args.join(' ')}`);

/** One Gjetr client: an RPC connection and an event connection (a plain
 * `events.subscribe` takes its connection over, as framed mode gives it a channel). */
function client(name, viaSsh) {
	const rpc = connection(name, viaSsh);
	rpc.ev = connection(`${name}-events`, viaSsh);
	rpc.on = (listener) => rpc.ev.on(listener);
	Object.defineProperty(rpc, 'listeners', { get: () => rpc.ev.listeners, set: (v) => (rpc.ev.listeners = v) });
	const close = rpc.close.bind(rpc);
	rpc.close = () => Promise.all([close(), rpc.ev.close()]);
	return rpc;
}

function connection(name, viaSsh) {
	const local = [HC, 'connect', '--json'];
	if (!viaSsh) return new HcClient(name, local, core.env);
	const hops = viaSsh.split(/\s+/);
	const remote = [...envPrefix(core.env), ...local].map((a) => `'${a}'`).join(' ');
	// ssh a ssh b '<remote>': quote once for each shell on the way.
	const argv = ['ssh', '-T', '-o', 'BatchMode=yes', hops[0]];
	if (hops.length === 2) argv.push(`ssh -T -o BatchMode=yes ${hops[1]} ${JSON.stringify(remote)}`);
	else argv.push(remote);
	return new HcClient(name, argv, process.env);
}

async function hello(c) {
	const r = await c.call('hello', { generation: 1 });
	if (r.msg.error) throw new Error(`${c.name} hello: ${JSON.stringify(r.msg.error)}`);
	await c.ev.call('hello', { generation: 1 });
	const sub = await c.ev.call('events.subscribe', { docs: [DOC] });
	if (sub.msg.error) throw new Error(`${c.name} subscribe: ${JSON.stringify(sub.msg.error)}`);
	return r.msg.result;
}

const get = async (c) => {
	const r = await c.call('doc.get', { name: DOC });
	if (r.msg.error) throw new Error(`${c.name} doc.get ${JSON.stringify(r.msg.error)}`);
	return r.msg.result;
};
const set = (c, value, version) => c.call('doc.set', { name: DOC, value, version });
const kind = (r) => (r.msg.error ? r.msg.error.data?.kind ?? 'error' : 'ok');

// Pure lease transitions, the minimum of spec §10.1 E2/E3/E6 needed to race.
const leaseOf = (doc) => doc?.value?.leases?.[BINDING] ?? null;
const withLease = (doc, lease) => ({ v: 1, leases: { ...(doc?.value?.leases ?? {}), [BINDING]: lease } });
function permit(lease, me, intentId) {
	if (!lease) return { reject: 'owner-unknown' };
	if (lease.owner !== 'native' || lease.holder !== me) return { reject: 'not-owner' };
	if (lease.pending) return { reject: 'send-pending' };
	return { lease: { ...lease, pending: { intentId, by: me, type: 'prompt', generation: 1, at: Date.now(), state: 'sent' } } };
}
function takeOver(lease, me, surface) {
	const base = lease ?? { owner: 'terminal', holder: null, term: 0, pending: null };
	return { lease: { owner: surface, holder: surface === 'native' ? me : null, term: base.term + 1, pending: base.pending } };
}
function settle(lease, intentId) {
	if (!lease?.pending || lease.pending.intentId !== intentId) return { reject: 'no-pending' };
	return { lease: { ...lease, pending: null } };
}

/** E2: read, check, write pending against that version; one re-read on conflict. */
async function tryPermit(c, me, intentId) {
	for (let attempt = 0; attempt < 2; attempt++) {
		const doc = await get(c);
		const t = permit(leaseOf(doc), me, intentId);
		if (t.reject) return { ok: false, reason: t.reject, version: doc.version };
		const r = await set(c, withLease(doc, t.lease), doc.version);
		if (kind(r) === 'ok') return { ok: true, version: doc.version, wrote: r.msg.result.version, lease: t.lease };
		if (kind(r) !== 'conflict') return { ok: false, reason: kind(r) };
	}
	return { ok: false, reason: 'conflict-twice' };
}
/** E6: an explicit user action always goes through; retries on conflict. */
async function tryTakeOver(c, me, surface) {
	for (let attempt = 0; attempt < 10; attempt++) {
		const doc = await get(c);
		const t = takeOver(leaseOf(doc), me, surface);
		const r = await set(c, withLease(doc, t.lease), doc.version);
		if (kind(r) === 'ok') return { ok: true, attempts: attempt + 1, version: doc.version, lease: t.lease };
	}
	return { ok: false };
}
async function trySettle(c, intentId) {
	for (let attempt = 0; attempt < 10; attempt++) {
		const doc = await get(c);
		const t = settle(leaseOf(doc), intentId);
		if (t.reject) return { ok: false, reason: t.reject };
		const r = await set(c, withLease(doc, t.lease), doc.version);
		if (kind(r) === 'ok') return { ok: true };
	}
	return { ok: false, reason: 'conflict' };
}

/** Starts two actions in a random order with a random 0–1.5 ms skew, so both orders occur. */
const jitter = () => new Promise((r) => setTimeout(r, Math.random() * 1.5));
/** Extra random delay (ms) for side A, so a local client can lose to one over SSH. */
let SKEW = 0;
async function both(fa, fb) {
	const first = Math.random() < 0.5;
	const skew = SKEW ? new Promise((r) => setTimeout(r, Math.random() * SKEW)) : Promise.resolve();
	const pa = skew.then(() => (first ? undefined : jitter())).then(fa);
	const pb = (first ? jitter() : Promise.resolve()).then(fb);
	return Promise.all([pa, pb]);
}

const pct = (xs, p) => {
	const s = [...xs].sort((a, b) => a - b);
	return s.length ? s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] : null;
};
const summary = (xs) => ({ n: xs.length, p50: pct(xs, 50), p95: pct(xs, 95), max: xs.length ? Math.max(...xs) : null });
const ms = (x) => (x == null ? null : Math.round(x * 100) / 100);
const fmt = (s) => `n=${s.n} p50=${ms(s.p50)}ms p95=${ms(s.p95)}ms max=${ms(s.max)}ms`;

async function raceRaw(a, b, rounds, label) {
	let oneWinner = 0;
	const wins = { A: 0, B: 0 };
	const bad = [];
	const setRtt = [];
	const eventLag = [];
	for (let i = 0; i < rounds; i++) {
		const [da, db] = await Promise.all([get(a), get(b)]);
		if (da.version !== db.version) {
			bad.push({ round: i, why: 'read different versions', da: da.version, db: db.version });
			continue;
		}
		// Each waits for the doc event that follows the winning write.
		const target = da.version + 1;
		const seen = (c) =>
			new Promise((resolve) => {
				const h = (msg, at) => {
					if (msg.method === 'event' && msg.params?.type === 'doc' && msg.params.data?.version === target) {
						c.listeners = c.listeners.filter((l) => l !== h);
						resolve(at);
					}
				};
				c.on(h);
			});
		const [ea, eb] = [seen(a), seen(b)];
		const [ra, rb] = await both(() => set(a, { round: i, by: 'A' }, da.version), () => set(b, { round: i, by: 'B' }, db.version));
		const kinds = [kind(ra), kind(rb)];
		const winners = kinds.filter((k) => k === 'ok').length;
		const conflicts = kinds.filter((k) => k === 'conflict').length;
		if (winners === 1 && conflicts === 1) oneWinner++;
		else bad.push({ round: i, kinds });
		const w = kinds[0] === 'ok' ? 'A' : 'B';
		wins[w]++;
		const after = await get(a);
		if (after.value?.by !== w || after.version !== target) bad.push({ round: i, why: 'stored value is not the winner', after, w });
		setRtt.push((w === 'A' ? ra : rb).at - (w === 'A' ? ra : rb).sentAt);
		const [ta, tb] = await Promise.all([ea, eb]);
		// Lag: winner's reply to the other client's doc event.
		eventLag.push(w === 'A' ? tb - ra.at : ta - rb.at);
	}
	note(`[${label}] raw race: ${rounds} rounds, exactly one winner in ${oneWinner} (A won ${wins.A}, B won ${wins.B}), anomalies ${bad.length}`);
	note(`[${label}] doc.set round trip (winner): ${fmt(summary(setRtt))}`);
	note(`[${label}] doc event at the other client after the winner's reply: ${fmt(summary(eventLag))}`);
	return { rounds, oneWinner, wins, bad, setRtt: summary(setRtt), eventLag: summary(eventLag) };
}

async function sequential(c, rounds, label) {
	const rtt = [];
	for (let i = 0; i < rounds; i++) {
		const d = await get(c);
		const t0 = performance.now();
		const r = await set(c, { seq: i }, d.version);
		rtt.push(performance.now() - t0);
		if (kind(r) !== 'ok') throw new Error(`sequential write ${i} failed: ${kind(r)}`);
	}
	note(`[${label}] doc.set round trip, sequential: ${fmt(summary(rtt))}`);
	return summary(rtt);
}

async function raceLease(a, b, rounds, label) {
	// a and b are clients "A" and "B"; a2 is a second window of client A on its own connection.
	const result = { rounds, e2VsE6: { permitFirst: 0, takeoverFirst: 0 }, sameClient: { first: 0, second: 0 }, noPermitAtAll: 0, permits: { A: 0, B: 0 }, doublePermits: 0, permitWithoutHolder: 0, takeoversFailed: 0, pendingLost: 0, rows: [] };
	for (let i = 0; i < rounds; i++) {
		// Reset: A holds native, nothing pending.
		const d0 = await get(a);
		const r0 = await set(a, withLease(d0, { owner: 'native', holder: 'A', term: (leaseOf(d0)?.term ?? 0) + 1, pending: null }), d0.version);
		if (kind(r0) !== 'ok') throw new Error('reset failed');
		const scenario = i % 3;
		let pa, pb;
		if (scenario === 0) {
			// E2 by A races E6 (take over to native) by B.
			[pa, pb] = await both(() => tryPermit(a, 'A', `i${i}`), () => tryTakeOver(b, 'B', 'native'));
			result.e2VsE6[pa.ok ? 'permitFirst' : 'takeoverFirst']++;
			if (!pb.ok) result.takeoversFailed++;
			if (pa.ok) result.permits.A++;
			// After both: if A got its permit, the pending must have followed into B's lease.
			const end = leaseOf(await get(a));
			if (pa.ok && end.pending?.intentId !== `i${i}`) result.pendingLost++;
			// B may not send while the pending stands (E4/E6).
			const pbSend = await tryPermit(b, 'B', `j${i}`);
			if (pbSend.ok) result.permits.B++;
			if (pa.ok && pbSend.ok) result.doublePermits++;
			if (pa.ok) await trySettle(a, `i${i}`);
		} else if (scenario === 1) {
			// Two windows of client A ask for a permit at once (same holder).
			[pa, pb] = await both(() => tryPermit(a, 'A', `i${i}`), () => tryPermit(b, 'A', `k${i}`));
			if (pa.ok || pb.ok) result.sameClient[pa.ok ? 'first' : 'second']++;
			if (pa.ok) result.permits.A++;
			if (pb.ok) result.permits.A++;
			if (pa.ok && pb.ok) result.doublePermits++;
		} else {
			// B (not holder, stale copy believing it holds) asks for a permit while A does too.
			[pa, pb] = await both(() => tryPermit(a, 'A', `i${i}`), () => tryPermit(b, 'B', `j${i}`));
			if (pa.ok) result.permits.A++;
			if (pb.ok) {
				result.permits.B++;
				result.permitWithoutHolder++;
			}
			if (pa.ok && pb.ok) result.doublePermits++;
		}
		if (!pa.ok && !(pb.ok && scenario !== 0) && scenario !== 0) result.noPermitAtAll++;
		if (result.rows.length < 30) result.rows.push({ i, scenario, a: pa, b: pb });
	}
	note(
		`[${label}] lease race: ${rounds} rounds (E2 vs E6, E2 vs E2 same client, E2 vs non-holder): double permits ${result.doublePermits}, permit without holder ${result.permitWithoutHolder}, pending lost ${result.pendingLost}, takeovers failed ${result.takeoversFailed}, permits A ${result.permits.A} B ${result.permits.B}; E2 vs E6 orders ${JSON.stringify(result.e2VsE6)}; same-client winner ${JSON.stringify(result.sameClient)}; rounds with no permit where one was due ${result.noPermitAtAll}`,
	);
	return result;
}

const results = { status, started: new Date().toISOString() };
const watchdog = setTimeout(() => {
	note('WATCHDOG: run took too long, stopping the isolated core');
	try {
		core.stop();
	} finally {
		process.exit(2);
	}
}, Number(opt('--max-seconds', '900')) * 1000);
watchdog.unref();
const a = client('A', '');
const b = client('B', '');
try {
	await Promise.all([hello(a), hello(b)]);
	results.localRtt = await sequential(a, 200, 'local');
	results.local = await raceRaw(a, b, ROUNDS, 'local');
	results.leaseLocal = await raceLease(a, b, ROUNDS, 'local');
	if (SSH_VIA) {
		const r = client('R', SSH_VIA);
		await hello(r);
		const rounds = Math.min(ROUNDS, 200);
		results.sshRtt = await sequential(r, 50, `ssh ${SSH_VIA}`);
		// Delay the local side by up to the remote round trip, so arrivals overlap and both orders occur.
		SKEW = results.sshRtt.p50;
		note(`[ssh ${SSH_VIA}] local side delayed by uniform 0–${ms(SKEW)} ms per race`);
		results.ssh = await raceRaw(a, r, rounds, `ssh ${SSH_VIA}`);
		// A lease step is a read then a write: two round trips on the remote side.
		SKEW = 2 * results.sshRtt.p50;
		note(`[ssh ${SSH_VIA}] lease race: local side delayed by uniform 0–${ms(SKEW)} ms`);
		results.leaseSsh = await raceLease(a, r, rounds, `ssh ${SSH_VIA}`);
		await r.close();
	}
} catch (e) {
	note(`ERROR ${e.stack}`);
	results.error = String(e);
	process.exitCode = 1;
} finally {
	await Promise.all([a.close(), b.close()]);
	note(`core stopped: ${core.stop()}`);
}
// Every counter that would show a broken lease is a check, on both transports.
const rawOk = (r) => r.oneWinner === r.rounds && r.bad.length === 0 && r.wins.A > 0 && r.wins.B > 0;
const leaseOk = (l) => l.doublePermits === 0 && l.permitWithoutHolder === 0 && l.pendingLost === 0 && l.takeoversFailed === 0 && l.noPermitAtAll === 0;
const pass = !results.error && rawOk(results.local) && leaseOk(results.leaseLocal) && (!results.ssh || (rawOk(results.ssh) && leaseOk(results.leaseSsh)));
results.G5 = pass ? 'PASS' : 'FAIL';
note(`G5 ${results.G5}`);
writeFileSync(`${OUT}/results.json`, JSON.stringify(results, null, 2));
writeFileSync(`${OUT}/run.log`, `${log.join('\n')}\n`);
console.log(`wrote ${OUT}`);
