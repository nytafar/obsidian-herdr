// A stream-json link over one hc attach: drops the first paint, splits the live
// bytes into lines (CR stripped: JSON never holds a raw CR), and writes lines
// through the plugin's own strict writer shape.
import { HC, sleep } from './hc.mjs';
export { HC, sleep };
export function encodeLine(message) {
	const json = JSON.stringify(message);
	if (!json.startsWith('{') || json.includes('\n')) throw new Error('one JSON object');
	return json + '\n';
}
export async function link(hc, terminal, opts = {}) {
	const a = await hc.attach(terminal, opts);
	const l = { a, lines: [], junk: [], waiters: [], paint: null, closed: () => a.closed };
	// attach() may already have consumed the paint from the early buffer.
	let first = a.chunks.length === 0, buf = '';
	if (!first) l.paint = a.chunks[0];
	const origOn = hc.chan.get(a.channel);
	hc.on(a.channel, (k, pl) => {
		origOn(k, pl);
		if (k !== 0) return;
		if (first) { first = false; l.paint = pl; return; }
		buf += pl.toString('utf8');
		let nl;
		while ((nl = buf.indexOf('\n')) >= 0) {
			// The wrapper's OSC 7501/7577 reports share the stream: strip them.
			const raw = buf.slice(0, nl).replace(/\r$/, '').replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, ''); buf = buf.slice(nl + 1);
			if (!raw) continue;
			let m;
			try { m = JSON.parse(raw); } catch { l.junk.push(raw.slice(0, 200)); continue; }
			l.lines.push(m);
			for (const w of [...l.waiters]) if (w.pred(m)) { l.waiters.splice(l.waiters.indexOf(w), 1); w.res(m); }
		}
	});
	l.send = m => a.write(encodeLine(m));
	l.wait = (pred, ms = 60000) => new Promise((res, rej) => {
		const hit = l.lines.find(pred); if (hit) return res(hit);
		const w = { pred, res }; l.waiters.push(w);
		setTimeout(() => { const i = l.waiters.indexOf(w); if (i >= 0) { l.waiters.splice(i, 1); rej(new Error('timeout')); } }, ms);
	});
	l.waitNew = (pred, ms) => { const from = l.lines.length; return l.wait(m => l.lines.indexOf(m) >= from && pred(m), ms); };
	l.detach = () => a.detach();
	l.counts = () => l.lines.reduce((c, m) => { const k = m.type === 'stream_event' ? 'stream_event' : `${m.type}${m.subtype ? ':' + m.subtype : ''}`; c[k] = (c[k] ?? 0) + 1; return c; }, {});
	return l;
}
export const user = (text, content) => ({ type: 'user', message: { role: 'user', content: content ?? text } });
export const control = (id, request) => ({ type: 'control_request', request_id: id, request });
export const respond = (id, response) => ({ type: 'control_response', response: { subtype: 'success', request_id: id, response } });
/** The JSON lines a terminal still holds, rejoined from soft-wrapped rows. */
export async function readLines(hc, terminal) {
	const r = await hc.call('terminal.read', { terminal, lines: 1000000 });
	const out = [];
	for (const raw of r.text.split('\n')) {
		const i = raw.indexOf('{'); if (i < 0) continue;
		try { out.push(JSON.parse(raw.slice(i).trimEnd())); } catch { /* partial */ }
	}
	return { lines: out, chars: r.text.length, how: r.how };
}
