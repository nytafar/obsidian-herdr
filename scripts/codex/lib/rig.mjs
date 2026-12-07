// The Codex measurement rig: scratch Codex home pointed at the Responses
// stub, an isolated herdr-core whose terminals inherit that environment, the
// App Server in one hc terminal and the official TUI in another, as the spec's
// managed bootstrap (§8.2) runs them. Meant to run inside its own network
// namespace (scripts/codex/run-isolated.sh): loopback only. Where there is
// none (macOS), the isolation is the hc session, scratch paths and the
// scratch Codex home with the stub as its only provider; the run log says so.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, statSync, appendFileSync } from 'node:fs';
import { HC, IsolatedCore, scratch } from './hcIsolated.mjs';
import { AppServerClient } from './appServerClient.mjs';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Rig {
	constructor({ codex, out, session = 'g12c' }) {
		this.codex = codex;
		this.out = out;
		mkdirSync(out, { recursive: true });
		this.t0 = performance.now();
		// Not under /tmp: Codex refuses to put its helper binaries in a temporary dir.
		this.dir = scratch('g12c', `${process.env.HOME}/scratch`);
		this.work = `${this.dir}/work space`;
		this.codexHome = `${this.dir}/codex`;
		this.sockDir = `${this.dir}/run/gjetr/codex`;
		this.countFile = `${this.dir}/count`;
		mkdirSync(this.work, { recursive: true });
		mkdirSync(this.codexHome, { recursive: true, mode: 0o700 });
		writeFileSync(this.countFile, '');
		this.core = new IsolatedCore(this.dir, session, { CODEX_HOME: this.codexHome, TERM: 'xterm-256color', LANG: 'C.UTF-8' });
		this.recording = `${out}/messages.jsonl`;
		this.logFile = `${out}/run.log`;
		this.counters = { restarts: 0, interrupts: 0, nativeAnswers: 0, keyAnswers: 0 };
		this.version = execFileSync(codex, ['--version'], { encoding: 'utf8' }).trim();
	}

	log(line) {
		const t = ((performance.now() - this.t0) / 1000).toFixed(2).padStart(7);
		const s = `[${t}] ${line}`;
		console.log(s);
		appendFileSync(this.logFile, `${s}\n`);
	}

	/**
	 * The scratch Codex home's config; `top` replaces the model and permission
	 * lines, and `trusted: false` leaves the work folder untrusted (the pickers scenario).
	 */
	writeConfig(stubUrl, top = ['model = "mock-model"', 'approval_policy = "on-request"', 'sandbox_mode = "danger-full-access"'], { trusted = true } = {}) {
		writeFileSync(
			`${this.codexHome}/config.toml`,
			[
				...top,
				'model_provider = "mock_provider"',
				'check_for_update_on_startup = false',
				'',
				'[model_providers.mock_provider]',
				'name = "Mock provider for test"',
				`base_url = "${stubUrl}/v1"`,
				'wire_api = "responses"',
				'request_max_retries = 0',
				'stream_max_retries = 0',
				'supports_websockets = false',
				'',
				...(trusted ? [`[projects."${this.work}"]`, 'trust_level = "trusted"', ''] : []),
			].join('\n'),
		);
	}

	hc(args, { json = true } = {}) {
		// --json right after the subcommand: anything after `--` belongs to the program.
		const argv = json ? [args[0], '--json', ...args.slice(1)] : args;
		const out = execFileSync(HC, argv, { env: this.core.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
		return json && out.trim() ? JSON.parse(out) : out;
	}

	startCore() {
		const s = this.core.start();
		this.log(`isolated hc core ${s.version} pid ${s.pid} session ${this.core.session}, scratch ${this.dir}`);
		return s;
	}

	/**
	 * The spec's server command line (§8.2), in its own hc terminal, in the
	 * agent's folder as the plugin starts it. Never hc's default folder: on
	 * macOS that is the real home, whose .codex is the user's own.
	 */
	startServer(bindingId, generation) {
		const sock = `${bindingId}.${generation}.sock`;
		const name = `gjetr-codex-${bindingId.slice(0, 8)}`;
		const labels = { 'gjetr.codex': bindingId, 'gjetr.codex.role': 'server', 'gjetr.codex.gen': String(generation), 'gjetr.codex.sock': `${this.sockDir}/${sock}` };
		const r = this.hc([
			'run', '--bg', '--no-parent', '--no-notify', '--name', name, '--cwd', this.work,
			...Object.entries(labels).flatMap(([k, v]) => ['--label', `${k}=${v}`]),
			'--', 'sh', '-c', 'umask 077; mkdir -p "$1" && exec "$2" app-server --listen "unix://$1/$3"', 'sh', this.sockDir, this.codex, sock,
		]);
		this.log(`server terminal ${r.address} name ${name} gen ${generation}`);
		return { address: r.address, name, socket: `${this.sockDir}/${sock}` };
	}

	pid(address) {
		try {
			return this.hc(['get', address]).pid ?? null;
		} catch {
			return null;
		}
	}

	/** state, pid, exit of a terminal as hc reports them. */
	state(address) {
		try {
			const g = this.hc(['get', address]);
			return { state: g.state ?? null, status: g.status ?? null, pid: g.pid ?? null, exit: g.exit_code ?? g.exit ?? null, reason: g.reason ?? null };
		} catch (e) {
			return { error: e.message };
		}
	}

	async connect(socket, label, { experimentalApi = true, deadlineMs = 10000 } = {}) {
		const until = Date.now() + deadlineMs;
		let last;
		while (Date.now() < until) {
			if (existsSync(socket)) {
				try {
					const c = await AppServerClient.connect({ socket }, { recording: this.recording, label, t0: this.t0 });
					await c.initialize({ experimentalApi });
					return c;
				} catch (e) {
					last = e;
				}
			}
			await sleep(100);
		}
		throw new Error(`no answer on ${socket} within ${deadlineMs} ms: ${last?.message ?? 'socket missing'}`);
	}

	startTui(name, socket, threadId, extraArgs = []) {
		const r = this.hc(['run', '--bg', '--no-parent', '--no-notify', '--name', name, '--cwd', this.work, '--label', 'gjetr.codex.role=tui', '--', this.codex, 'resume', '--remote', `unix://${socket}`, ...extraArgs, threadId]);
		this.log(`TUI terminal ${r.address} name ${name}`);
		return r.address;
	}

	/** The terminal's screen; throws when hc cannot read it (never a failed read passed off as text). */
	screen(t) {
		return this.hc(['read', t], { json: false });
	}

	saveScreen(t, label) {
		let text;
		try {
			text = this.screen(t);
		} catch (e) {
			text = `<<read failed: ${e.message}>>`;
		}
		writeFileSync(`${this.out}/screen-${label}.txt`, text);
		return text;
	}

	async waitScreen(t, pred, timeoutMs = 10000) {
		const until = Date.now() + timeoutMs;
		let text = '';
		while (Date.now() < until) {
			try {
				text = this.screen(t);
			} catch {
				await sleep(150);
				continue;
			}
			if (pred(text)) return text;
			await sleep(150);
		}
		throw Object.assign(new Error(`screen of ${t} never matched`), { screen: text });
	}

	keys(t, ...keys) {
		const r = this.hc(['keys', t, ...keys]);
		this.log(`hc keys ${t} ${keys.join(' ')} -> ${JSON.stringify(r)}`);
		return r;
	}

	send(t, text) {
		const r = this.hc(['send', t, text]);
		this.log(`hc send ${t} ${JSON.stringify(text)} -> ${JSON.stringify(r)}`);
		return r;
	}

	kill(t) {
		try {
			this.hc(['kill', t]);
		} catch (e) {
			this.log(`kill ${t}: ${e.message}`);
		}
	}

	executions(label) {
		return readFileSync(this.countFile, 'utf8')
			.split('\n')
			.filter((l) => l === label).length;
	}

	rollouts() {
		const root = `${this.codexHome}/sessions`;
		const found = [];
		const walk = (d) => {
			if (!existsSync(d)) return;
			for (const e of readdirSync(d)) {
				const p = `${d}/${e}`;
				if (statSync(p).isDirectory()) walk(p);
				else if (e.endsWith('.jsonl')) found.push(p);
			}
		};
		walk(root);
		return found;
	}

	stop() {
		try {
			return this.core.stop();
		} catch (e) {
			this.log(`stop: ${e.message}`);
			return false;
		}
	}
}

export const DIALOG = 'Would you like to run';
export const PATCH_DIALOG = 'make the following edits';
export const tuiReady = (s) => s.includes('›');
