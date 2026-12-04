// OSC 7577 (hc 0.1.23): a kept terminal whose wrapper published a resume
// command; SIGTERM its first process from outside (loss, not an hc kill) and
// see what comes back. Fake agent only. usage: node t4-resume.mjs <name>
import { execFileSync } from 'node:child_process';
import { HC, sleep } from './hc.mjs';
import { wrap } from './wrapper.mjs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const here = path.dirname(fileURLToPath(import.meta.url));
const name = process.argv[2];
const hc = new HC();
await hc.hello();
const ev = await hc.call('events.subscribe', { terminal: name }).catch(() => null);
const argv = wrap({ program: ['python3', '-u', `${here}/fake.py`], resumeProgram: ['sh', '-c', `echo RESUMED-WITH-ID-1234; exec python3 -u ${here}/fake.py`], cwd: here, status: false });
console.log('wrapper bytes', argv[2].length);
const run = await hc.call('terminal.run', { argv, name, cwd: here, keep: true });
await sleep(1500);
const t1 = await hc.call('terminal.get', { terminal: name });
console.log('before: pid', t1.pid, 'state', t1.state, 'keep', t1.keep);
const sub = await hc.call('events.subscribe', { terminal: name });
const events = [];
hc.on(sub.channel, (k, pl) => { if (k === 0) { hc.credit(sub.channel, pl.length); for (const l of pl.toString().split('\n').filter(Boolean)) { try { const m = JSON.parse(l); if (m.params?.type) events.push(`${m.params.type}${m.params.data?.reason ? ':' + m.params.data.reason : ''}`); } catch { } } } });
execFileSync('kill', ['-TERM', String(t1.pid)]);
for (let i = 0; i < 30 && !events.includes('restarted'); i++) await sleep(500);
await sleep(1500);
const t2 = await hc.call('terminal.get', { terminal: name });
const read = await hc.call('terminal.read', { terminal: name, lines: 50 });
console.log('events', events.join(' '));
console.log('after: pid', t2.pid, 'state', t2.state, 'reason', t2.reason, 'fg', t2.foreground?.name, JSON.stringify(t2.foreground?.argv));
console.log('screen has RESUMED:', read.text.includes('RESUMED-WITH-ID-1234'), JSON.stringify(read.text.trim().slice(-200)));
await hc.call('terminal.kill', { terminal: name });
await sleep(500);
await hc.call('terminal.rm', { terminal: name }).catch(e => console.log('rm', e.message));
hc.close();
