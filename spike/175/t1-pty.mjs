// Q1 mechanics with a fake agent: do stdin lines and stdout lines cross an hc
// terminal's PTY intact, and what does a reattach (history) give back?
// usage: node t1-pty.mjs <name> "<stty args or ''>" [connect cmd...]
import { createHash } from 'node:crypto';
import { HC, sleep, jsonLines } from './hc.mjs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const here = path.dirname(fileURLToPath(import.meta.url));
const [name, stty, ...cmd] = process.argv.slice(2);
const hc = new HC(cmd.length ? cmd : ['hc', 'connect']);
await hc.hello();
const shLine = `${stty ? `stty ${stty}; ` : ''}exec python3 -u ${here}/fake.py`;
const run = await hc.call('terminal.run', { argv: ['sh', '-c', shLine], name, cwd: here, labels: { 'oh-test': '175' } });
console.log('run', run.address, run.state);
const a = await hc.attach(name);
await sleep(800);
const sha = s => createHash('sha256').update(s).digest('hex');
const cases = [
	{ text: 'short' },
	{ text: 'two\nlines' }, // JSON escapes the newline: one line on the wire
	{ text: 'a'.repeat(3000) },
	{ text: 'b'.repeat(5000) },
	{ text: 'c'.repeat(70000) },
	{ text: 'ø€😀 unicode' },
	{ big: 20000 },
];
const sent = [];
for (const c of cases) {
	const line = JSON.stringify({ type: 'user', ...c });
	sent.push(sha(line));
	a.write(line + '\n');
	await sleep(300);
}
await sleep(1500);
const live = a.data();
const got = jsonLines(live).filter(m => m.type === 'got' || m.__bad);
console.log('live bytes', live.length, 'CRLF count', (live.toString().match(/\r\n/g) ?? []).length, 'bare LF', (live.toString().match(/[^\r]\n/g) ?? []).length);
got.forEach((m, i) => console.log(i, m.__bad ? `BAD ${m.len}` : `len=${m.len} ok=${m.ok} shaMatch=${m.sha === sent[i]} crs=${m.crs}${m.pad ? ` pad=${m.pad.length}` : ''}`));
a.detach();
await sleep(300);
// Reattach as Obsidian would after a restart, with history.
for (const history of [0, 100000]) {
	const b = await hc.attach(name, { history, observe: true });
	await sleep(1500);
	const paint = b.data();
	const lines = jsonLines(paint);
	console.log(`reattach history=${history}: bytes=${paint.length} jsonLines=${lines.length} good=${lines.filter(m => !m.__bad).length} bad=${lines.filter(m => m.__bad).length}`);
	console.log('  sample bad:', JSON.stringify(lines.find(m => m.__bad))?.slice(0, 160));
	b.detach();
	await sleep(200);
}
const read = await hc.call('terminal.read', { terminal: name, lines: 100000 });
const rl = jsonLines(Buffer.from(read.text));
console.log(`terminal.read: how=${read.how} complete=${read.complete} chars=${read.text.length} good=${rl.filter(m => !m.__bad).length} bad=${rl.filter(m => m.__bad).length}`);
await hc.call('terminal.kill', { terminal: name });
await sleep(300);
await hc.call('terminal.rm', { terminal: name });
hc.close();
