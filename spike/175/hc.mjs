// Throwaway framed hc client over `hc connect` pipes (spike #175). Not plugin code.
import { spawn } from 'node:child_process';
export const sleep = ms => new Promise(r => setTimeout(r, ms));
export class HC {
	constructor(cmd = ['hc', 'connect']) {
		this.p = spawn(cmd[0], cmd.slice(1), { stdio: ['pipe', 'pipe', 'pipe'] });
		this.buf = Buffer.alloc(0); this.framed = false; this.id = 1;
		this.pending = new Map(); this.chan = new Map(); this.early = new Map();
		this.p.stdout.on('data', d => { this.buf = Buffer.concat([this.buf, d]); this.pump(); });
		this.p.stderr.on('data', d => process.stderr.write('[hc] ' + d));
	}
	pump() {
		for (;;) {
			if (!this.framed) {
				const nl = this.buf.indexOf(10); if (nl < 0) return;
				const m = JSON.parse(this.buf.subarray(0, nl)); this.buf = this.buf.subarray(nl + 1); this.msg(m); continue;
			}
			if (this.buf.length < 9) return;
			const ch = this.buf.readUInt32LE(0), kind = this.buf[4], len = this.buf.readUInt32LE(5);
			if (this.buf.length < 9 + len) return;
			const pl = Buffer.from(this.buf.subarray(9, 9 + len)); this.buf = this.buf.subarray(9 + len);
			if (ch === 0) { this.msg(JSON.parse(pl)); continue; }
			const h = this.chan.get(ch);
			if (h) h(kind, pl); else { if (!this.early.has(ch)) this.early.set(ch, []); this.early.get(ch).push([kind, pl]); }
		}
	}
	msg(m) {
		const p = this.pending.get(m.id); if (!p) return; this.pending.delete(m.id);
		if (m.result?.framed === true) this.framed = true;
		m.error ? p.rej(Object.assign(new Error(JSON.stringify(m.error)), { rpc: m.error })) : p.res(m.result);
	}
	call(method, params = {}) {
		const id = this.id++; const s = JSON.stringify({ jsonrpc: '2.0', id, method, params });
		return new Promise((res, rej) => { this.pending.set(id, { res, rej }); this.framed ? this.frame(0, 0, Buffer.from(s)) : this.p.stdin.write(s + '\n'); });
	}
	hello() { return this.call('hello', { generation: 1, framed: true }); }
	on(ch, h) { this.chan.set(ch, h); for (const [k, p] of this.early.get(ch) ?? []) h(k, p); this.early.delete(ch); }
	frame(ch, kind, pl = Buffer.alloc(0)) {
		const h = Buffer.alloc(9); h.writeUInt32LE(ch, 0); h[4] = kind; h.writeUInt32LE(pl.length, 5);
		this.p.stdin.write(Buffer.concat([h, pl]));
	}
	credit(ch, n) { const b = Buffer.alloc(4); b.writeUInt32LE(n); this.frame(ch, 1, b); }
	async attach(terminal, opts = {}) {
		const r = await this.call('terminal.attach', { terminal, cols: 200, rows: 50, ...opts });
		const st = { channel: r.channel, chunks: [], closed: null, result: r };
		this.on(r.channel, (k, pl) => {
			if (k === 0) { st.chunks.push(pl); this.credit(r.channel, pl.length); }
			else if (k === 2) st.closed = pl.toString() || 'empty';
		});
		st.data = () => Buffer.concat(st.chunks);
		st.write = b => this.frame(r.channel, 0, Buffer.isBuffer(b) ? b : Buffer.from(b));
		st.detach = () => this.frame(r.channel, 2);
		return st;
	}
	close() { this.p.stdin.end(); setTimeout(() => this.p.kill(), 200); }
}
/** JSON objects found in a byte stream, one per line, tolerating junk before `{`. */
export function jsonLines(buf) {
	const out = [];
	for (const raw of buf.toString('utf8').split(/\r?\n/)) {
		const i = raw.indexOf('{'); if (i < 0) continue;
		try { out.push(JSON.parse(raw.slice(i))); } catch { out.push({ __bad: raw.slice(i, i + 100), len: raw.length }); }
	}
	return out;
}
