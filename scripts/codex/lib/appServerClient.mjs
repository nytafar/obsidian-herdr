// A recording App Server client for the measurement rig: JSON-RPC without the
// `jsonrpc` field (as Codex speaks it), server requests kept with their id as it
// came on the wire, every message in and out appended to a JSONL recording.
import { appendFileSync } from 'node:fs';
import { openWebSocket, unixDuplex, processDuplex } from './ws.mjs';

let epochCounter = 0;

export class AppServerClient {
	/** @param {{ recording: string, label: string, t0: number }} opts */
	static async connect(target, opts) {
		const duplex = target.socket ? unixDuplex(target.socket) : processDuplex(target.argv, target.env);
		const ws = await openWebSocket(duplex);
		return new AppServerClient(ws, opts, duplex);
	}

	constructor(ws, { recording, label, t0 }, duplex) {
		this.ws = ws;
		this.duplex = duplex;
		this.recording = recording;
		this.label = label;
		this.epoch = ++epochCounter;
		this.t0 = t0;
		this.next = 1;
		this.pending = new Map();
		this.messages = [];
		this.waiters = [];
		this.closed = false;
		ws.onMessage((text) => this.onText(text));
		ws.onClose((why) => {
			this.closed = true;
			this.record('close', { why });
			for (const { reject } of this.pending.values()) reject(new Error(`closed: ${why}`));
			this.pending.clear();
		});
	}

	now() {
		return Math.round((performance.now() - this.t0) * 10) / 10;
	}

	record(dir, msg) {
		if (!this.recording) return;
		appendFileSync(this.recording, `${JSON.stringify({ t: this.now(), client: this.label, epoch: this.epoch, dir, msg })}\n`);
	}

	onText(text) {
		let msg;
		try {
			msg = JSON.parse(text);
		} catch {
			this.record('in-unparsed', text);
			return;
		}
		this.record('in', msg);
		const at = this.now();
		if (msg.id !== undefined && msg.method === undefined && this.pending.has(msg.id)) {
			const { resolve } = this.pending.get(msg.id);
			this.pending.delete(msg.id);
			resolve(msg);
			return;
		}
		const entry = { ...msg, at };
		this.messages.push(entry);
		for (const w of [...this.waiters]) {
			if (w.pred(entry)) {
				this.waiters = this.waiters.filter((x) => x !== w);
				w.resolve(entry);
			}
		}
	}

	/** A request; resolves with the whole response ({result} or {error}). */
	request(method, params, timeoutMs = 20000) {
		const id = this.next++;
		const msg = { id, method, params };
		this.record('out', msg);
		this.ws.send(JSON.stringify(msg));
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`${method} timed out`));
			}, timeoutMs);
			this.pending.set(id, {
				resolve: (m) => {
					clearTimeout(timer);
					resolve(m);
				},
				reject: (e) => {
					clearTimeout(timer);
					reject(e);
				},
			});
		});
	}

	async call(method, params, timeoutMs) {
		const r = await this.request(method, params, timeoutMs);
		if (r.error) throw Object.assign(new Error(`${method}: ${r.error.message}`), { rpc: r.error });
		return r.result;
	}

	notify(method, params) {
		const msg = params === undefined ? { method } : { method, params };
		this.record('out', msg);
		this.ws.send(JSON.stringify(msg));
	}

	/** Answers a server request, with its id exactly as it came. */
	respond(id, result) {
		const msg = { id, result };
		this.record('out', msg);
		this.ws.send(JSON.stringify(msg));
	}

	/** Waits for a message (notification or server request) matching pred, past or future. */
	waitFor(pred, timeoutMs = 20000, { past = true } = {}) {
		if (past) {
			const hit = this.messages.find(pred);
			if (hit) return Promise.resolve(hit);
		}
		return new Promise((resolve, reject) => {
			const w = { pred, resolve };
			const timer = setTimeout(() => {
				this.waiters = this.waiters.filter((x) => x !== w);
				reject(new Error(`${this.label}: timed out waiting`));
			}, timeoutMs);
			w.resolve = (m) => {
				clearTimeout(timer);
				resolve(m);
			};
			this.waiters.push(w);
		});
	}

	since(index, pred = () => true) {
		return this.messages.slice(index).filter(pred);
	}

	async initialize({ experimentalApi = true, version = '0.12.0-s' } = {}) {
		const r = await this.call('initialize', {
			clientInfo: { name: 'gjetr', title: 'Gjetr', version },
			capabilities: { experimentalApi },
		});
		this.notify('initialized');
		return r;
	}

	close() {
		this.ws.close();
	}
}

export const isRequest = (method) => (m) => m.method === method && m.id !== undefined;
export const isNote = (method, pred = () => true) => (m) => m.method === method && m.id === undefined && pred(m.params ?? {});
