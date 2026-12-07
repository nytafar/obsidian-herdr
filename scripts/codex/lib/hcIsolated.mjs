// An isolated herdr-core for measurements: its own HC_SESSION, scratch XDG
// paths and HOME, started with `hc server start` and stopped only after
// checking that the pid answering is the one this script started. Never
// reaches the user's core: every hc call goes through env() below.
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, chmodSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline';

// GJETR_HC names the binary; else the system one (Linux packages), else the
// per-user install (macOS puts hc in ~/.local/bin).
export const HC = process.env.GJETR_HC ?? ['/usr/bin/hc', `${homedir()}/.local/bin/hc`].find((p) => existsSync(p)) ?? 'hc';

export function scratch(prefix, base = '/tmp') {
	mkdirSync(base, { recursive: true });
	const dir = mkdtempSync(`${base}/${prefix}.`);
	chmodSync(dir, 0o700);
	for (const sub of ['run', 'state', 'config', 'home']) mkdirSync(`${dir}/${sub}`, { mode: 0o700 });
	return dir;
}

export function isolatedEnv(dir, session, extra = {}) {
	return {
		HOME: `${dir}/home`,
		PATH: '/usr/bin:/bin',
		XDG_RUNTIME_DIR: `${dir}/run`,
		XDG_STATE_HOME: `${dir}/state`,
		XDG_CONFIG_HOME: `${dir}/config`,
		HC_SESSION: session,
		...extra,
	};
}

/** The same env as one `env -i K=V ...` prefix, for a command run over ssh. */
export function envPrefix(env) {
	return ['env', '-i', ...Object.entries(env).map(([k, v]) => `${k}=${v}`)];
}

export function hcJson(env, args) {
	const out = execFileSync(HC, [...args, '--json'], { env, encoding: 'utf8' });
	return out.trim() ? JSON.parse(out) : null;
}

export class IsolatedCore {
	constructor(dir, session, extraEnv = {}) {
		this.dir = dir;
		this.session = session;
		this.env = isolatedEnv(dir, session, extraEnv);
		this.pid = null;
		this.version = null;
	}
	start() {
		const status = hcJson(this.env, ['server', 'start']);
		this.pid = status.pid;
		this.version = status.version;
		this.coreId = status.core?.id ?? null;
		return status;
	}
	/** Stops the core only when the one answering is ours. */
	stop() {
		if (this.pid == null) return false;
		let status;
		try {
			status = hcJson(this.env, ['server', 'status']);
		} catch {
			return false;
		}
		if (status.pid !== this.pid) throw new Error(`refusing to stop: status pid ${status.pid} is not ours (${this.pid})`);
		hcJson(this.env, ['server', 'stop']);
		this.pid = null;
		return true;
	}
}

/** One JSON-RPC client over `hc connect` (plain, newline-delimited mode). */
export class HcClient {
	constructor(name, argv, env) {
		this.name = name;
		this.next = 1;
		this.pending = new Map();
		this.listeners = [];
		this.proc = spawn(argv[0], argv.slice(1), { env, stdio: ['pipe', 'pipe', 'pipe'] });
		this.stderr = '';
		this.proc.stderr.on('data', (d) => (this.stderr += d));
		const rl = createInterface({ input: this.proc.stdout });
		rl.on('line', (line) => this.onLine(line));
		this.closed = new Promise((resolve) => this.proc.on('exit', resolve));
	}
	onLine(line) {
		let msg;
		try {
			msg = JSON.parse(line);
		} catch {
			return;
		}
		const at = performance.now();
		if (msg.id != null && this.pending.has(msg.id)) {
			const { resolve } = this.pending.get(msg.id);
			this.pending.delete(msg.id);
			resolve({ msg, at });
			return;
		}
		for (const l of this.listeners) l(msg, at);
	}
	/** Resolves with { msg, at, sentAt } — msg has result or error. */
	call(method, params) {
		const id = this.next++;
		const sentAt = performance.now();
		const p = new Promise((resolve) => this.pending.set(id, { resolve }));
		this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
		return p.then((r) => ({ ...r, sentAt }));
	}
	on(listener) {
		this.listeners.push(listener);
	}
	close() {
		this.proc.stdin.end();
		return this.closed;
	}
}
