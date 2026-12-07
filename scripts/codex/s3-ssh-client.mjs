#!/usr/bin/env node
// Spec 0.12.0 §14 S3: the App Server over SSH pipes. Run on the client
// machine: `node s3-ssh-client.mjs <host> <codex on host> <socket on host> <threadId>`.
// Spawns `ssh -T <host> <codex> app-server proxy --sock <socket>` (pipes, no
// PTY, no shell on this side), upgrades to WebSocket, resumes the thread, runs
// one turn and answers one command approval from here. Prints results as JSON.
import { AppServerClient, isNote } from './lib/appServerClient.mjs';

const [host, codex, socket, threadId] = process.argv.slice(2);
const t0 = performance.now();
const out = { host, platform: process.platform };
const argv = ['ssh', '-T', '-o', 'BatchMode=yes', host, codex, 'app-server', 'proxy', '--sock', socket];
let c;
try {
	const t = performance.now();
	c = await AppServerClient.connect({ argv, env: process.env }, { recording: process.env.S3_RECORDING ?? '', label: 'ssh', t0 });
	out.upgradeMs = Math.round(performance.now() - t);
	await c.initialize();
	out.initializedMs = Math.round(performance.now() - t);
	const res = await c.call('thread/resume', { threadId, excludeTurns: true, initialTurnsPage: { limit: 2 } });
	out.resumeTurns = res.initialTurnsPage?.data.length ?? null;
	const rtt = [];
	for (let i = 0; i < 10; i++) {
		const s = performance.now();
		await c.call('thread/loaded/list', {});
		rtt.push(performance.now() - s);
	}
	rtt.sort((a, b) => a - b);
	out.rpcMs = { p50: Math.round(rtt[5]), max: Math.round(rtt[9]) };
	const start = (text, extra = {}) => c.call('turn/start', { threadId, input: [{ type: 'text', text, text_elements: [] }], ...extra });
	const a = await start('hello ssh');
	const done = await c.waitFor(isNote('turn/completed', (p) => p.turn?.id === a.turn.id), 20000);
	out.turn = done.params.turn.status;
	const b = await start('run ssh1', { approvalPolicy: 'untrusted' });
	const req = await c.waitFor((m) => m.method === 'item/commandExecution/requestApproval' && m.id !== undefined, 15000);
	out.request = { id: req.id, idType: typeof req.id };
	c.respond(req.id, { decision: 'accept' });
	await c.waitFor((m) => m.method === 'serverRequest/resolved' && m.params?.requestId === req.id, 15000);
	const d2 = await c.waitFor(isNote('turn/completed', (p) => p.turn?.id === b.turn.id), 20000);
	out.approvalTurn = d2.params.turn.status;
	out.ok = out.turn === 'completed' && out.approvalTurn === 'completed';
} catch (e) {
	out.error = e.message;
	out.stderr = c?.duplex?.stderr?.() ?? null;
}
c?.close();
console.log(JSON.stringify(out));
process.exit(0);
