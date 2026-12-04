// Claude in stream-json mode inside an hc terminal, driven over attach DATA.
// usage: node t3-claude.mjs <name> <cwd> [phases, e.g. ABCDEFG]
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { HC, sleep, link, user, control, respond, readLines } from './link.mjs';
const [name, cwd, phases = 'ABCDEFG'] = process.argv.slice(2);
const sid = randomUUID();
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);
const status = async hc => { const t = await hc.call('terminal.get', { terminal: name }); return JSON.stringify({ status: t.status, reported: t.reported, turn: t.turn, fg: t.foreground?.name, title: t.title }); };
const isReq = m => m.type === 'control_request' && m.request?.subtype === 'can_use_tool';
const isResult = m => m.type === 'result';
const argv = ['claude', '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
	'--include-partial-messages', '--permission-prompt-tool', 'stdio', '--permission-mode', 'default',
	'--session-id', sid, '--model', 'haiku'];
const q = s => `'${s.replace(/'/g, `'\\''`)}'`;
let hc = new HC();
await hc.hello();
const t0 = Date.now();
const run = await hc.call('terminal.run', { argv: ['sh', '-c', process.env.WRAP ?? `stty -icanon -echo; cat | ${argv.map(q).join(' ')}`], name, cwd, labels: { 'oh-test': '175' } });
log('run', run.address, 'sid', sid);
let L = await link(hc, name);
const results = [];
try {
	if (phases.includes('A')) {
		log('A: first prompt');
		L.send(user('Reply with just the word: pong'));
		const init = await L.wait(m => m.type === 'system' && m.subtype === 'init');
		log('A init session', init.session_id, init.session_id === sid ? '(= --session-id)' : '(DIFFERENT)', 'after', Date.now() - t0, 'ms');
		await L.waitNew(m => m.type === 'stream_event', 30000).catch(() => null);
		log('A while working', await status(hc));
		const r = await L.wait(isResult, 90000);
		log('A result', r.subtype, r.is_error, JSON.stringify(r.result).slice(0, 60), 'counts', JSON.stringify(L.counts()), 'junk', L.junk.length, JSON.stringify(L.junk.slice(0, 3)));
		await sleep(500);
		log('A after', await status(hc));
	}
	if (phases.includes('B')) {
		log('B: permission request, then Obsidian "closes"');
		L.send(user('Use the Write tool to create the file notes.txt containing the word hi. Do nothing else.'));
		const req = await L.waitNew(isReq, 90000);
		log('B request', req.request_id, req.request.tool_name, JSON.stringify(req.request.input));
		hc.close(); // the whole hc connect child dies, as with Obsidian quitting
		await sleep(3000);
		hc = new HC(); await hc.hello();
		log('B detached status', await status(hc));
		const L2 = await link(hc, name, { history: 100000 });
		await sleep(800);
		const paint = L2.paint?.toString() ?? '';
		log('B paint has request id:', paint.includes(req.request_id), 'paint bytes', paint.length);
		const rl = await readLines(hc, name);
		const again = rl.lines.find(m => isReq(m) && m.request_id === req.request_id);
		log('B terminal.read has request:', !!again, 'lines', rl.lines.length, 'chars', rl.chars, 'how', rl.how);
		L2.send(respond(req.request_id, { behavior: 'allow', updatedInput: req.request.input }));
		const r = await L2.wait(isResult, 90000);
		log('B result', r.subtype, r.is_error, 'file exists', existsSync(`${cwd}/notes.txt`), existsSync(`${cwd}/notes.txt`) ? readFileSync(`${cwd}/notes.txt`, 'utf8').trim() : '');
		L = L2;
	}
	if (phases.includes('C')) {
		log('C: turn in flight while nobody is attached');
		L.send(user('Write the numbers 1 to 60 separated by spaces, nothing else.'));
		await L.waitNew(m => m.type === 'stream_event', 60000);
		hc.close();
		await sleep(15000);
		hc = new HC(); await hc.hello();
		log('C status on return', await status(hc));
		const rl = await readLines(hc, name);
		const r = rl.lines.filter(isResult).at(-1);
		const inits = rl.lines.filter(m => m.type === 'system' && m.subtype === 'init').map(m => m.session_id);
		log('C read: lines', rl.lines.length, 'chars', rl.chars, 'results', rl.lines.filter(isResult).length, 'last result', r?.num_turns, JSON.stringify(r?.result)?.slice(0, 50), 'init ids', [...new Set(inits)].join(','));
		L = await link(hc, name);
	}
	if (phases.includes('D')) {
		log('D: two writers answer one request');
		const hcB = new HC(); await hcB.hello();
		const B = await link(hcB, name);
		const hcC = new HC(); await hcC.hello();
		const C = await link(hcC, name, { observe: true });
		L.send(user('Use the Write tool to create the file second.txt containing the word two. Do nothing else.'));
		const [ra, rb, rc] = await Promise.all([L, B, C].map(x => x.waitNew(isReq, 90000)));
		log('D all three saw request', ra.request_id === rb.request_id && rb.request_id === rc.request_id);
		C.send(respond(ra.request_id, { behavior: 'deny', message: 'observer says no' }));
		await sleep(1500);
		log('D after observer answer: result yet?', !!L.lines.slice(-5).find(isResult));
		B.send(respond(ra.request_id, { behavior: 'deny', message: 'B says no' }));
		await sleep(50);
		L.send(respond(ra.request_id, { behavior: 'allow', updatedInput: ra.request.input }));
		const r = await L.wait(m => isResult(m) && L.lines.indexOf(m) > L.lines.indexOf(ra), 90000);
		log('D result', r.subtype, JSON.stringify(r.result)?.slice(0, 80), 'file', existsSync(`${cwd}/second.txt`));
		await sleep(1000);
		const tail = L.lines.slice(L.lines.indexOf(ra) + 1).filter(m => m.type !== 'stream_event').map(m => `${m.type}${m.subtype ? ':' + m.subtype : ''}`);
		log('D lines after request', tail.join(' '), 'junk', JSON.stringify(L.junk.slice(-3)));
		B.detach(); C.detach(); hcB.close(); hcC.close();
	}
	if (phases.includes('E')) {
		log('E: multi-line prompt with a >4 KB base64 image');
		const data = readFileSync('/tmp/sj/proj/red.png').toString('base64');
		L.send(user(null, [{ type: 'text', text: 'Line one is this.\nLine two: what is the dominant colour of the image? One word.' },
			{ type: 'image', source: { type: 'base64', media_type: 'image/png', data } }]));
		const r = await L.waitNew(isResult, 90000);
		log('E base64 chars', data.length, 'result', r.subtype, r.is_error, JSON.stringify(r.result)?.slice(0, 60));
	}
	if (phases.includes('F')) {
		log('F: interrupt a running turn over the protocol');
		L.send(user('Count from 1 to 300, one number per line.'));
		await L.waitNew(m => m.type === 'stream_event' && m.event?.type === 'content_block_delta', 60000);
		await sleep(500);
		L.send(control('int-1', { subtype: 'interrupt' }));
		const resp = await L.waitNew(m => m.type === 'control_response' && m.response?.request_id === 'int-1', 20000);
		const r = await L.waitNew(isResult, 30000);
		log('F interrupt response', resp.response.subtype, 'result', r.subtype, r.is_error, JSON.stringify(r.result)?.slice(0, 40));
	}
	if (phases.includes('G')) {
		log('G: set_model and set_permission_mode over the protocol');
		L.send(control('m-1', { subtype: 'set_model', model: 'haiku' }));
		L.send(control('p-1', { subtype: 'set_permission_mode', mode: 'plan' }));
		const a = await L.waitNew(m => m.type === 'control_response' && m.response?.request_id === 'm-1', 20000);
		const b = await L.wait(m => m.type === 'control_response' && m.response?.request_id === 'p-1', 20000);
		log('G set_model', a.response.subtype, 'set_permission_mode', b.response.subtype);
	}
} catch (e) {
	log('ERROR', e.message, 'counts', JSON.stringify(L.counts()), 'junk', JSON.stringify(L.junk.slice(-5)));
	console.log((await hc.call('terminal.read', { terminal: name, lines: 40 })).text.slice(-3000));
}
log('final', await status(hc));
if (!process.env.KEEP) {
	await hc.call('terminal.kill', { terminal: name });
	await sleep(500);
	await hc.call('terminal.rm', { terminal: name }).catch(e => log('rm', e.message));
}
hc.close();
console.log('session', sid);
