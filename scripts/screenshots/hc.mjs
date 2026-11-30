/**
 * herdr-core's JSON-RPC API over `hc connect` (one JSON object per line), for
 * the screenshot run: start and remove its terminals, label them, and add and
 * remove its own space in the `herdr-app` document.
 */

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';

export const HERDR_APP_DOC = 'herdr-app';

export class HcRpc {
	constructor(hc) {
		this.child = spawn(hc, ['connect'], { stdio: ['pipe', 'pipe', 'inherit'] });
		this.nextId = 1;
		this.pending = new Map();
		createInterface({ input: this.child.stdout }).on('line', (line) => {
			let message;
			try {
				message = JSON.parse(line);
			} catch {
				return;
			}
			const done = message.id && this.pending.get(message.id);
			if (!done) return;
			this.pending.delete(message.id);
			if (message.error) done.reject(Object.assign(new Error(`${done.method}: ${message.error.message}`), { rpc: message.error }));
			else done.resolve(message.result);
		});
		this.child.on('exit', () => {
			for (const { reject, method } of this.pending.values()) reject(new Error(`${method}: hc connect ended`));
			this.pending.clear();
		});
	}

	request(method, params = {}) {
		return new Promise((resolve, reject) => {
			const id = this.nextId++;
			this.pending.set(id, { resolve, reject, method });
			this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
		});
	}

	dispose() {
		this.child.stdin.end();
		this.child.kill();
	}
}

/** A herdr-app style id: a prefix and 32 hex digits. */
export function docId(prefix) {
	return `${prefix}${randomBytes(16).toString('hex')}`;
}

/**
 * Rewrites the `herdr-app` document with `change` applied to a copy, retrying
 * on a version conflict: herdr-app (Herdr UI) may write it at the same time.
 * `change` returns the new value, or null to write nothing.
 */
export async function editAppDoc(rpc, change) {
	for (let attempt = 0; attempt < 8; attempt++) {
		const doc = await rpc.request('doc.get', { name: HERDR_APP_DOC });
		const value = doc?.value && typeof doc.value === 'object' ? structuredClone(doc.value) : { spaces: [] };
		if (!Array.isArray(value.spaces)) value.spaces = [];
		const next = change(value);
		if (!next) return;
		try {
			await rpc.request('doc.set', { name: HERDR_APP_DOC, value: next, ...(doc?.version !== undefined ? { version: doc.version } : {}) });
			return;
		} catch (error) {
			if (attempt === 7) throw error;
			await new Promise((done) => setTimeout(done, 150));
		}
	}
}

/** The space as herdr-app writes one: each tab a row of terminal blocks. */
export function spaceDoc(space, tabs) {
	return {
		id: space.id,
		name: space.name,
		folder: space.folder,
		tabs: tabs.map((tab) => ({
			id: tab.id,
			name: tab.name,
			root: {
				id: tab.id,
				type: 'row',
				children: tab.terminals.map((terminal) => ({ id: docId('p'), type: 'block', content: { terminal } })),
			},
		})),
	};
}
