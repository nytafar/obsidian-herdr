// How much of a JSON-lines stream can terminal.read give back after the fact
// (no client attached while it was written)? usage: node t2-history.mjs <name>
import { HC, sleep, jsonLines } from './hc.mjs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const here = path.dirname(fileURLToPath(import.meta.url));
const name = process.argv[2];
const hc = new HC();
await hc.hello();
await hc.call('terminal.run', { argv: ['sh', '-c', `stty -icanon -echo; exec python3 -u ${here}/fake.py`], name, cwd: here });
await sleep(800);
// No attach: input through terminal.send (paste + Enter). Enter is CR; icrnl
// (kept by -icanon) turns it into the LF the reader splits on.
const sizes = [500000, ...Array(30).fill(200000), 10];
for (const big of sizes) {
	const r = await hc.call('terminal.send', { terminal: name, text: JSON.stringify({ big }) });
	if (big === 10 || big === 500000) console.log('send', big, JSON.stringify(r));
}
await sleep(3000);
for (const lines of [100, 100000, 10000000]) {
	const t0 = Date.now();
	const read = await hc.call('terminal.read', { terminal: name, lines });
	const ls = jsonLines(Buffer.from(read.text));
	const good = ls.filter(m => !m.__bad);
	console.log(`read lines=${lines}: ${Date.now() - t0} ms how=${read.how} complete=${read.complete} why=${read.why ?? ''} chars=${read.text.length} good=${good.length} bad=${ls.length - good.length} pads=${good.map(m => m.pad?.length ?? 0).filter(Boolean).slice(0, 3)}… first=${JSON.stringify(good[0])?.slice(0, 60)}`);
}
await hc.call('terminal.kill', { terminal: name });
await sleep(300);
await hc.call('terminal.rm', { terminal: name });
hc.close();
