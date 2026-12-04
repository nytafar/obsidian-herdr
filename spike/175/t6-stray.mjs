// Stray input: a person typing into the shared terminal (herdr-app, `hc attach`),
// `hc send` from another agent, `hc interrupt`. Does Claude survive, with and
// without the stdin gate? usage: node t6-stray.mjs <name> <cwd> gate|nogate
import { randomUUID } from 'node:crypto';
import { HC, sleep, link, user } from './link.mjs';
import { wrap } from './wrapper.mjs';
const [name, cwd, mode] = process.argv.slice(2);
const gate = mode === 'gate';
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);
const argv = wrap({ program: ['claude', '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
	'--permission-prompt-tool', 'stdio', '--permission-mode', 'default', '--model', 'haiku', '--session-id', randomUUID()], cwd, gate, resume: false });
const hc = new HC();
await hc.hello();
await hc.call('terminal.run', { argv, name, cwd });
await sleep(1500);
const L = await link(hc, name);
const hcB = new HC(); await hcB.hello();
const B = await hcB.attach(name); // "a person in herdr-app"
B.write('hello there\r');
await sleep(300);
B.write('\x03'); // ctrl+c
await sleep(300);
const intr = await hc.call('terminal.interrupt', { terminal: name, timeout: 2 }).catch(e => ({ error: e.message }));
log('hc interrupt', JSON.stringify(intr));
const sent = await hc.call('terminal.send', { terminal: name, text: 'a note from another agent', force: true }).catch(e => ({ error: e.message }));
log('hc send', JSON.stringify(sent));
await sleep(1500);
let t = await hc.call('terminal.get', { terminal: name });
log('after stray input: state', t.state, 'reason', t.reason, 'exit', t.exit_code, 'signal', t.signal);
if (t.state === 'live') {
	// The plugin's writes start with a newline, so a stray partial line ends there.
	L.a.write('\n' + JSON.stringify(user('Reply with just the word: alive')) + '\n');
	const r = await L.waitNew(m => m.type === 'result', 60000).catch(() => null);
	log('prompt after stray input:', r ? JSON.stringify(r.result) : 'NO RESULT', 'junk', JSON.stringify(L.junk.slice(-3)));
	t = await hc.call('terminal.get', { terminal: name });
}
log('screen tail', JSON.stringify((await hc.call('terminal.read', { terminal: name, lines: 5 })).text.trim().slice(-300)));
await hc.call('terminal.kill', { terminal: name }).catch(() => {});
await sleep(800);
await hc.call('terminal.rm', { terminal: name }).catch(e => log('rm', e.message));
hcB.close(); hc.close();
