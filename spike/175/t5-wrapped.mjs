// The full wrapper with Claude: status to hc through OSC 7501, a kept terminal
// that resumes the session through OSC 7577 after a loss, and the view switch.
// usage: node t5-wrapped.mjs <name> <cwd>
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { HC, sleep, link, user, respond } from './link.mjs';
import { wrap } from './wrapper.mjs';
const [name, cwd] = process.argv.slice(2);
const sid = randomUUID();
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);
const base = ['claude', '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
	'--include-partial-messages', '--permission-prompt-tool', 'stdio', '--permission-mode', 'default', '--model', 'haiku'];
const argv = wrap({ program: [...base, '--session-id', sid], resumeProgram: [...base, '--resume', sid], cwd });
log('wrapper bytes', argv[2].length);
let hc = new HC();
await hc.hello();
const labels = { 'oh-test': '175', 'gjetr.kind': 'claude-stream' };
await hc.call('terminal.run', { argv, name, cwd, keep: true, labels });
const sub = await hc.call('events.subscribe', { terminal: name });
const seen = [];
hc.on(sub.channel, (k, pl) => {
	if (k !== 0) return; hc.credit(sub.channel, pl.length);
	for (const l of pl.toString().split('\n').filter(Boolean)) {
		try {
			const m = JSON.parse(l).params; if (!m?.type) continue;
			if (m.type === 'status') seen.push(`status:${m.data.status?.state ?? 'null'}${m.data.status?.kind ? '/' + m.data.status.kind : ''}`);
			else if (m.type === 'turn') seen.push(`turn:${m.data.turn}`);
			else if (m.type !== 'foreground' && m.type !== 'size') seen.push(m.type + (m.data?.reason ? ':' + m.data.reason : ''));
		} catch { }
	}
});
let L = await link(hc, name);
const isResult = m => m.type === 'result';
try {
	L.send(user('Reply with just the word: pong'));
	await L.waitNew(isResult, 90000);
	await sleep(300);
	L.send(user('Use the Write tool to create the file third.txt containing the word three. Do nothing else.'));
	const req = await L.waitNew(m => m.type === 'control_request' && m.request?.subtype === 'can_use_tool', 90000);
	await sleep(500);
	const tb = await hc.call('terminal.get', { terminal: name });
	log('blocked: status', JSON.stringify(tb.status), 'fg', tb.foreground?.name);
	L.send(respond(req.request_id, { behavior: 'allow', updatedInput: req.request.input }));
	await L.waitNew(isResult, 90000);
	await sleep(500);
	const td = await hc.call('terminal.get', { terminal: name });
	log('done: status', JSON.stringify(td.status), 'turn', td.turn, 'events', seen.join(' '));
	log('junk lines (OSC between JSON?)', JSON.stringify(L.junk.slice(0, 3)), 'paint bytes', L.paint?.length);

	// Loss while idle: SIGTERM the first process from outside.
	seen.length = 0;
	const t0 = Date.now();
	execFileSync('kill', ['-TERM', String(td.pid)]);
	for (let i = 0; i < 60 && !seen.includes('restarted'); i++) await sleep(250);
	log('loss -> restarted in', Date.now() - t0, 'ms; events', seen.join(' '));
	await sleep(1500);
	L = await link(hc, name);
	L.send(user('Which single word did I ask you to reply with earlier? Answer with that word only.'));
	const init = await L.waitNew(m => m.type === 'system' && m.subtype === 'init', 60000);
	const r = await L.waitNew(isResult, 90000);
	log('resumed: init session', init.session_id === sid ? 'same id' : init.session_id, 'answer', JSON.stringify(r.result));

	// View switch: kill, then run the TUI on the same session with the same labels.
	await hc.call('terminal.kill', { terminal: name });
	await sleep(500);
	await hc.call('terminal.rm', { terminal: name });
	const tui = await hc.call('terminal.run', { argv: ['claude', '--permission-mode', 'default', '--resume', sid], name, cwd, keep: true, labels });
	await sleep(6000);
	const tt = await hc.call('terminal.get', { terminal: name });
	const screen = (await hc.call('terminal.read', { terminal: name })).text;
	log('TUI: address', tui.address, 'status', JSON.stringify(tt.status), 'fg', tt.foreground?.name, 'shows pong', screen.includes('pong'));
} catch (e) {
	log('ERROR', e.stack, JSON.stringify(L.counts()), JSON.stringify(L.junk.slice(-3)));
}
await hc.call('terminal.kill', { terminal: name }).catch(() => {});
await sleep(800);
await hc.call('terminal.rm', { terminal: name }).catch(e => log('rm', e.message));
hc.close();
log('session', sid);
