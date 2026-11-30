/**
 * `npm run screenshots`: retakes the README's and `docs/mobile.md`'s
 * screenshots from the demo vault, with real agents. See
 * `docs/development.md`, "Screenshots".
 *
 *   1. copies the demo vault to ~/tindved, with Obsidian's look and this
 *      checkout's build of Gjetr;
 *   2. starts a gjetr-relay of its own on loopback and pairs a phone with it;
 *   3. adds a `tindved` space to herdr-core and starts the agents in it
 *      (`./scenario.mjs`), each in a vault folder, and waits for each state;
 *   4. starts a headless Obsidian on the vault and takes each shot over CDP
 *      (`./shots.mjs`), desktop, then phone layout through the relay;
 *   5. removes everything it made: terminals, the space, the vault copy, the
 *      relay and its folder, Obsidian's profile and the Claude transcripts.
 *
 * A run with new agents saves the finished ones (their Claude sessions and the
 * notes as they left them) once it succeeds; the next run resumes those with
 * `claude --resume` instead of asking the models again, so their answers, and
 * the alt texts, stay as they were. Only the blocked and the working agent
 * start anew each time.
 *
 * Options:
 *   --fresh           new sessions for every agent, saved for later runs
 *   --only <regex>    take only the shots whose name matches
 *   --keep            leave everything running; `--shots` and `--cleanup` reuse it
 *   --shots           take the shots again on what a --keep run left
 *   --cleanup         remove what a --keep run left
 *   --vault <dir>     the demo vault to copy (default: the docs root's demo-vault)
 *   --theme <name>    another community theme: from the vault's .obsidian/themes,
 *                     else ~/hvelv/.obsidian/themes (--themes <dir> for another)
 *   --light           the light variant instead of dark
 *   --out <dir>       where the WebP files go (default: images/)
 */

import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { connectPage } from './cdp.mjs';
import { docId, editAppDoc, HcRpc, spaceDoc } from './hc.mjs';
import { AGENTS, claudeArgs, resumable, SPACE, TABS } from './scenario.mjs';
import { SHOTS } from './shots.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
/** In the home folder, so session headers read `~/tindved`; it must not exist before a run. */
const VAULT = path.join(homedir(), SPACE);
const WORK = '/tmp/gjetr-screens';
const STATE = path.join(WORK, 'state.json');
/**
 * The saved run: the finished agents' Claude sessions and the notes as they
 * left them, kept between runs on this machine (the sessions are this
 * machine's). Not removed by the cleanup; `--fresh` replaces it.
 */
const SAVED = path.join(process.env.XDG_STATE_HOME ?? path.join(homedir(), '.local/state'), 'gjetr-screens');
/** Where a failed shot's window is saved; not removed by the cleanup. */
const FAILED = '/tmp/gjetr-screens-failed';
const CDP_PORT = 9347;
const RELAY_PORT = 18793;
const RUNTIME_ID = 'demo-hc';
/** The name the runtime shows: no hostname of the machine that runs this. */
const RUNTIME_NAME = 'Field station';

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const log = (message) => process.stdout.write(`${message}\n`);

function options(argv) {
	const out = { fresh: false, only: null, keep: false, shots: false, cleanup: false, vault: null, out: path.join(ROOT, 'images'), theme: null, themes: path.join(homedir(), 'hvelv/.obsidian/themes'), light: false };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === '--fresh') out.fresh = true;
		else if (arg === '--only') out.only = new RegExp(argv[++i]);
		else if (arg === '--keep') out.keep = true;
		else if (arg === '--shots') out.shots = true;
		else if (arg === '--cleanup') out.cleanup = true;
		else if (arg === '--vault') out.vault = path.resolve(argv[++i]);
		else if (arg === '--out') out.out = path.resolve(argv[++i]);
		else if (arg === '--theme') out.theme = argv[++i];
		else if (arg === '--themes') out.themes = path.resolve(argv[++i]);
		else if (arg === '--light') out.light = true;
		else throw new Error(`unknown option ${arg}`);
	}
	return out;
}

// --- Tools ------------------------------------------------------------------

function executable(file) {
	try {
		accessSync(file, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/** The first `name` on the PATH that is not a mise shim or wrapper. */
function onPath(name) {
	for (const dir of (process.env.PATH ?? '').split(':')) {
		if (!dir || /\/mise\/(?:shims|command-wrappers)(?:\/|$)/.test(dir)) continue;
		const file = path.join(dir, name);
		if (executable(file)) return file;
	}
	return null;
}

function tools() {
	const home = homedir();
	const claude = onPath('claude') ?? path.join(home, '.local/share/mise/installs/claude/latest/claude');
	// ~/.local/bin first: an older hc may sit earlier on the PATH.
	const hc = [path.join(home, '.local/bin/hc'), onPath('hc')].find((file) => file && executable(file));
	const electron = ['/usr/lib/electron43/electron', '/usr/lib/electron42/electron', '/usr/lib/electron39/electron', onPath('electron')].find(
		(file) => file && executable(file),
	);
	const asar = ['/usr/lib/obsidian/app.asar', '/opt/Obsidian/resources/app.asar'].find((file) => existsSync(file));
	const go = onPath('go') ?? path.join(home, '.local/share/mise/installs/go/latest/bin/go');
	const magick = onPath('magick');
	const missing = Object.entries({ claude, hc, electron, 'Obsidian app.asar': asar, go, magick })
		.filter(([, file]) => !file || !existsSync(file))
		.map(([name]) => name);
	if (missing.length) throw new Error(`not found: ${missing.join(', ')}`);
	return { claude, hc, electron, asar, go, magick };
}

// --- State ------------------------------------------------------------------

function loadState() {
	if (!existsSync(STATE)) return null;
	return JSON.parse(readFileSync(STATE, 'utf8'));
}

function saveState(state) {
	writeFileSync(STATE, `${JSON.stringify(state, null, '\t')}\n`);
}

// --- 1. The vault -----------------------------------------------------------

/** The vault's look: its own theme, or `--theme` and `--light` over it. */
function applyTheme(opts) {
	if (!opts.theme && !opts.light) return;
	const config = path.join(VAULT, '.obsidian');
	const file = path.join(config, 'appearance.json');
	const appearance = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
	if (opts.theme) {
		const target = path.join(config, 'themes', opts.theme);
		if (!existsSync(target)) {
			const from = path.join(opts.themes, opts.theme);
			if (!existsSync(path.join(from, 'theme.css'))) throw new Error(`no theme "${opts.theme}" in the vault or ${opts.themes}`);
			cpSync(from, target, { recursive: true });
		}
		appearance.cssTheme = opts.theme;
	}
	appearance.theme = opts.light ? 'moonstone' : 'obsidian';
	writeFileSync(file, `${JSON.stringify(appearance, null, '\t')}\n`);
}

/** The vault copy: the demo vault's notes, or a saved run's, and the demo vault's `.obsidian` either way. */
function makeVault(source, saved) {
	if (existsSync(VAULT)) throw new Error(`${VAULT} exists (left from an earlier run?); run with --cleanup first`);
	if (saved) {
		cpSync(path.join(SAVED, 'vault'), VAULT, { recursive: true });
		const look = path.join(source, '.obsidian');
		if (existsSync(look)) cpSync(look, path.join(VAULT, '.obsidian'), { recursive: true });
	} else cpSync(source, VAULT, { recursive: true });
	const config = path.join(VAULT, '.obsidian');
	mkdirSync(config, { recursive: true });
	const plugin = path.join(config, 'plugins', 'gjetr');
	mkdirSync(plugin, { recursive: true });
	for (const file of ['main.js', 'manifest.json', 'styles.css']) cpSync(path.join(ROOT, file), path.join(plugin, file));
	writeFileSync(path.join(config, 'community-plugins.json'), '["gjetr"]\n');
	writeFileSync(
		path.join(config, 'core-plugins.json'),
		`${JSON.stringify(['file-explorer', 'global-search', 'switcher', 'graph', 'backlink', 'outgoing-link', 'tag-pane', 'page-preview', 'command-palette', 'outline', 'file-recovery'])}\n`,
	);
	writeFileSync(
		path.join(plugin, 'data.json'),
		`${JSON.stringify(
			{
				runtimes: [
					{ id: RUNTIME_ID, name: RUNTIME_NAME, kind: 'herdr-core', target: 'local', host: '', binary: '', socketPath: '', remoteVaultPath: '', workspace: '' },
				],
				activeRuntime: RUNTIME_ID,
				defaultView: 'native',
				terminalPlacement: 'split-right',
			},
			null,
			'\t',
		)}\n`,
	);
}

// --- 2. The relay -----------------------------------------------------------

async function startRelay(tool, state) {
	const home = path.join(WORK, 'relay');
	mkdirSync(home, { recursive: true });
	const binary = path.join(WORK, 'gjetr-relay');
	log('Building gjetr-relay…');
	execFileSync(tool.go, ['build', '-o', binary, './cmd/gjetr-relay'], {
		cwd: path.join(ROOT, 'relay'),
		env: { ...process.env, CGO_ENABLED: '0' },
		stdio: 'inherit',
	});
	writeFileSync(path.join(home, 'config.toml'), `hc_path = ${JSON.stringify(tool.hc)}\nport = ${RELAY_PORT}\n`);
	const env = { ...process.env, GJETR_RELAY_HOME: home };
	const child = spawn(binary, ['serve', '--port', String(RELAY_PORT)], { env, stdio: ['ignore', 'ignore', 'ignore'], detached: true });
	child.unref();
	state.relayPid = child.pid;
	state.relayBinary = binary;
	saveState(state);
}

/** A pairing link for the phone, made when the phone shots start: an invite lasts ten minutes. */
function pairLink(state) {
	const out = execFileSync(
		state.relayBinary,
		['pair', '--json', '--name', 'Phone', '--runtime', RUNTIME_ID, '--host-label', RUNTIME_NAME, '--url', `ws://127.0.0.1:${RELAY_PORT}/`, '--vault-path', VAULT, '--space', SPACE],
		{ env: { ...process.env, GJETR_RELAY_HOME: path.join(WORK, 'relay') }, encoding: 'utf8' },
	);
	return JSON.parse(out).link;
}

// --- 3. The agents ----------------------------------------------------------

async function startAgents(rpc, tool, state, saved) {
	const live = await rpc.request('terminal.list', {});
	const taken = new Set((live?.terminals ?? live ?? []).map((terminal) => terminal.name).filter(Boolean));
	const clash = AGENTS.filter((agent) => taken.has(agent.name)).map((agent) => agent.name);
	if (clash.length) throw new Error(`terminals with these names are live already: ${clash.join(', ')}`);

	const space = { id: docId('sp'), name: SPACE, folder: VAULT };
	const tabs = TABS.map((name) => ({ id: docId('tb'), name, terminals: [] }));
	state.space = space.id;
	state.terminals = [];
	saveState(state);
	// The space first, empty, so herdr-app has it before any terminal names it.
	await editAppDoc(rpc, (doc) => ({ ...doc, spaces: [...doc.spaces, spaceDoc(space, [])] }));

	for (const agent of AGENTS) {
		const tab = tabs.find((candidate) => candidate.name === agent.tab);
		const cwd = path.join(VAULT, agent.folder);
		const kept = saved?.sessions.find((entry) => entry.name === agent.name);
		const session = kept?.id ?? randomUUID();
		if (kept) restoreSession(cwd, session);
		// A resumed session reports turn 0: seen at -1 keeps a finished one unseen, as it is after a new turn.
		const seen = kept && agent.state === 'done' ? '-1' : '0';
		const result = await rpc.request('terminal.run', {
			argv: [tool.claude, ...claudeArgs(agent, VAULT, { session, resume: Boolean(kept) })],
			cwd,
			name: agent.name,
			labels: { 'herdr.space': space.id, 'herdr.tab': tab.id, 'herdr.seen': seen },
			env: { PATH: process.env.PATH ?? '' },
			size: { cols: 110, rows: 40 },
			no_parent: true,
			no_notify: true,
		});
		const address = result?.address ?? result?.terminal?.address;
		if (!address) throw new Error(`hc started ${agent.name} without an address`);
		tab.terminals.push(address);
		state.terminals.push({ name: agent.name, address, session, resumed: Boolean(kept) });
		saveState(state);
		log(`  ${agent.name} (${kept ? 'resumed' : agent.model}) in ${agent.folder || '/'}: ${address}`);
	}
	// Our space's tabs, wholesale: it is ours alone, and herdr-app may have
	// adopted a terminal into a tab of its own meanwhile.
	await editAppDoc(rpc, (doc) => ({
		...doc,
		spaces: doc.spaces.map((candidate) => (candidate.id === space.id ? spaceDoc(space, tabs) : candidate)),
	}));
}

async function terminal(rpc, address) {
	return rpc.request('terminal.get', { terminal: address });
}

/** Whether the terminal shows Claude's folder trust prompt. */
async function trustPrompt(rpc, address) {
	const screen = JSON.stringify(await rpc.request('terminal.read', { terminal: address, lines: 40 }).catch(() => ''));
	return screen.includes('trust this folder');
}

/** Waits until every agent is in its state; marks the idle ones seen. */
async function awaitStates(rpc, state, timeoutMs = 8 * 60_000) {
	const deadline = Date.now() + timeoutMs;
	const want = (agent, status) =>
		agent.state === 'working' ? true : agent.state === 'blocked' ? status === 'blocked' : status === 'done' || status === 'idle';
	for (;;) {
		const pending = [];
		for (const { name, address } of state.terminals) {
			const agent = AGENTS.find((candidate) => candidate.name === name);
			const info = await terminal(rpc, address);
			const status = info?.status?.state ?? null;
			// Claude asks once per folder whether to trust it. The vault is the
			// run's own copy: yes, which Claude remembers for the next run.
			if (status === 'blocked' && (await trustPrompt(rpc, address))) {
				await rpc.request('terminal.keys', { terminal: address, keys: ['down', 'enter'] });
				log(`  ${name}: trusted ${info?.cwd ?? 'its folder'}`);
				pending.push(`${name}: trusting`);
				continue;
			}
			if (!want(agent, status)) pending.push(`${name}: ${status ?? 'starting'}`);
			if (status === 'blocked' && agent.state !== 'blocked') throw new Error(`${name} is blocked on something; read it with hc read ${address}`);
		}
		if (pending.length === 0) break;
		if (Date.now() > deadline) throw new Error(`agents never settled: ${pending.join(', ')}`);
		log(`  waiting: ${pending.join(', ')}`);
		await sleep(10_000);
	}
	for (const { name, address } of state.terminals) {
		const agent = AGENTS.find((candidate) => candidate.name === name);
		if (agent.state !== 'idle') continue;
		const info = await terminal(rpc, address);
		await rpc.request('terminal.label', { terminal: address, labels: { 'herdr.seen': String(info?.turn ?? 1) } });
	}
}

// --- Saved runs -------------------------------------------------------------

/** The saved run, when there is one and all its sessions are still on disk. */
function loadSaved() {
	const file = path.join(SAVED, 'run.json');
	if (!existsSync(file)) return null;
	const saved = JSON.parse(readFileSync(file, 'utf8'));
	const whole = existsSync(path.join(SAVED, 'vault')) && saved.sessions.every((entry) => existsSync(path.join(SAVED, `${entry.id}.jsonl`)));
	if (!whole) {
		log(`The saved run in ${SAVED} is incomplete: starting new agents.`);
		return null;
	}
	return saved;
}

/** Puts a saved session back where Claude looks for it, as it was saved: a resume appends to it. */
function restoreSession(cwd, id) {
	const dir = projectDir(cwd);
	mkdirSync(dir, { recursive: true });
	cpSync(path.join(SAVED, `${id}.jsonl`), path.join(dir, `${id}.jsonl`));
	// Large tool results live beside the transcript, in a folder named after the session.
	if (existsSync(path.join(SAVED, id))) cpSync(path.join(SAVED, id), path.join(dir, id), { recursive: true });
}

/** Stages the finished agents' sessions and the notes for saving; `commitSave` keeps them once the run succeeds. */
function stageSave(state) {
	const stage = path.join(WORK, 'save');
	rmSync(stage, { recursive: true, force: true });
	mkdirSync(stage, { recursive: true });
	const sessions = [];
	for (const agent of AGENTS.filter(resumable)) {
		const { session } = state.terminals.find((entry) => entry.name === agent.name);
		const dir = projectDir(path.join(VAULT, agent.folder));
		const transcript = path.join(dir, `${session}.jsonl`);
		if (!existsSync(transcript)) throw new Error(`no transcript for ${agent.name} at ${transcript}`);
		cpSync(transcript, path.join(stage, `${session}.jsonl`));
		if (existsSync(path.join(dir, session))) cpSync(path.join(dir, session), path.join(stage, session), { recursive: true });
		sessions.push({ name: agent.name, id: session });
	}
	// The notes as the agents left them; Obsidian's settings come from the demo vault each run.
	cpSync(VAULT, path.join(stage, 'vault'), { recursive: true, filter: (file) => path.relative(VAULT, file).split(path.sep)[0] !== '.obsidian' });
	const version = JSON.parse(readFileSync(path.join(ROOT, 'manifest.json'), 'utf8')).version;
	writeFileSync(path.join(stage, 'run.json'), `${JSON.stringify({ saved: new Date().toISOString(), version, sessions }, null, '\t')}\n`);
}

function commitSave() {
	const stage = path.join(WORK, 'save');
	if (!existsSync(stage)) return;
	rmSync(SAVED, { recursive: true, force: true });
	mkdirSync(path.dirname(SAVED), { recursive: true });
	cpSync(stage, SAVED, { recursive: true });
	log(`Saved the finished agents in ${SAVED}: the next run resumes them (--fresh for new ones).`);
}

// --- 4. Obsidian ------------------------------------------------------------

async function startObsidian(tool, state) {
	// One a --keep run left up is reused as it is.
	if (state.obsidianPid) {
		try {
			return await connectPage(CDP_PORT, { timeoutMs: 2000 });
		} catch {
			state.obsidianPid = null;
		}
	}
	const profile = path.join(WORK, 'obsidian');
	mkdirSync(profile, { recursive: true });
	writeFileSync(path.join(profile, 'obsidian.json'), JSON.stringify({ vaults: { tindved0000000001: { path: VAULT, ts: Date.now(), open: true } } }));
	const child = spawn(
		tool.electron,
		['--ozone-platform=headless', '--disable-gpu', `--user-data-dir=${profile}`, `--remote-debugging-port=${CDP_PORT}`, '--remote-allow-origins=*', tool.asar],
		{ stdio: ['ignore', 'ignore', 'ignore'], detached: true },
	);
	child.unref();
	state.obsidianPid = child.pid;
	saveState(state);
	const page = await connectPage(CDP_PORT);
	await page.until('typeof app !== "undefined" && app.workspace?.layoutReady', 'Obsidian to open the vault', 60_000);
	// Community plugins on, as the vault's owner would have them.
	await page.eval(`(async () => {
		document.querySelectorAll('.modal-close-button').forEach((button) => button.click());
		await app.plugins.setEnable(true);
		await app.plugins.enablePluginAndSave('gjetr');
	})()`);
	await page.until('!!app.plugins.plugins.gjetr', 'Gjetr to load');
	return page;
}

function alive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** Stops a process group the run started and waits up to 10 s for it to go. */
async function stopAndWait(pid) {
	stopPid(pid);
	for (let i = 0; pid && alive(pid) && i < 50; i++) await sleep(200);
	if (pid && alive(pid)) stopPid(pid, 'SIGKILL');
}

function stopPid(pid, signal = 'SIGTERM') {
	if (!pid) return;
	try {
		process.kill(-pid, signal);
	} catch {
		try {
			process.kill(pid, signal);
		} catch {
			// Gone already.
		}
	}
}

// --- 5. Cleanup -------------------------------------------------------------

/** Claude's per-folder transcript folder: every non-alphanumeric a `-`. */
function projectDir(folder) {
	return path.join(process.env.CLAUDE_CONFIG_DIR ?? path.join(homedir(), '.claude'), 'projects', folder.replace(/[^a-zA-Z0-9]/g, '-'));
}

async function cleanup(state, tool) {
	const left = [];
	await stopAndWait(state.obsidianPid);
	await stopAndWait(state.relayPid);
	if (state.terminals?.length || state.space) {
		const rpc = new HcRpc(tool.hc);
		try {
			for (const { name, address } of state.terminals ?? []) {
				// Only what this run started, by address, and only if it still has the run's name.
				const info = await terminal(rpc, address).catch(() => null);
				if (!info) continue;
				if (info.name !== name) {
					left.push(`${address} is now ${info.name}, not ${name}: left alone`);
					continue;
				}
				await rpc.request('terminal.kill', { terminal: address }).catch(() => undefined);
				let removed = false;
				for (let i = 0; i < 25 && !removed; i++) {
					try {
						await rpc.request('terminal.rm', { terminal: address });
						removed = true;
					} catch {
						await sleep(200);
					}
				}
				if (!removed) left.push(`terminal ${name} (${address})`);
			}
			if (state.space) await editAppDoc(rpc, (doc) => (doc.spaces.some((space) => space.id === state.space) ? { ...doc, spaces: doc.spaces.filter((space) => space.id !== state.space) } : null));
		} finally {
			rpc.dispose();
		}
	}
	await sleep(1500);
	// Claude's files for every folder an agent ran in: the run made these folders, so all of it is the run's.
	const config = process.env.CLAUDE_CONFIG_DIR ?? path.join(homedir(), '.claude');
	const folders = new Set([VAULT, ...AGENTS.map((agent) => path.join(VAULT, agent.folder))]);
	for (const folder of folders) {
		const dir = projectDir(folder);
		if (!existsSync(dir)) continue;
		for (const entry of readdirSync(dir)) {
			const id = /^([0-9a-f-]{36})\.jsonl$/.exec(entry)?.[1];
			if (!id) continue;
			rmSync(path.join(config, 'file-history', id), { recursive: true, force: true });
			rmSync(path.join(config, 'session-env', id), { recursive: true, force: true });
		}
		rmSync(dir, { recursive: true, force: true });
		if (existsSync(dir)) left.push(dir);
	}
	rmSync(VAULT, { recursive: true, force: true, maxRetries: 5 });
	rmSync(WORK, { recursive: true, force: true, maxRetries: 5 });
	for (const dir of [VAULT, WORK]) if (existsSync(dir)) left.push(dir);
	log(left.length ? `LEFT BEHIND:\n  ${left.join('\n  ')}` : 'Cleaned up: no terminals, space, folders or Claude files left.');
	return left.length === 0;
}

// --- Main -------------------------------------------------------------------

async function takeShots(tool, state, opts) {
	const page = await startObsidian(tool, state);
	// An Obsidian a --keep run left up reads appearance.json only at start.
	if (opts.theme || opts.light) {
		const appearance = JSON.parse(readFileSync(path.join(VAULT, '.obsidian', 'appearance.json'), 'utf8'));
		await page.eval(`(async () => { app.changeTheme(${JSON.stringify(appearance.theme)}); app.customCss.setTheme(${JSON.stringify(appearance.cssTheme ?? '')}); await new Promise((done) => setTimeout(done, 1500)); return true; })()`);
	}
	mkdirSync(opts.out, { recursive: true });
	const raw = path.join(WORK, 'raw');
	mkdirSync(raw, { recursive: true });
	const rpc = new HcRpc(tool.hc);
	const ctx = {
		page,
		rpc,
		state,
		vault: VAULT,
		sleep,
		log,
		pairLink: () => pairLink(state),
		agent: (name) => state.terminals.find((entry) => entry.name === name),
		async save(name, clip) {
			const png = path.join(raw, `${name}.png`);
			await page.capture(png, clip);
			const out = path.join(opts.out, `${name}.webp`);
			const crop = clip ? ['-crop', `${clip.crop.w}x${clip.crop.h}+0+0`, '+repage'] : [];
			execFileSync(tool.magick, [png, ...crop, '-quality', '88', '-define', 'webp:method=6', out]);
			log(`  saved ${path.relative(ROOT, out)}`);
		},
	};
	try {
		for (const shot of SHOTS) {
			if (opts.only && !opts.only.test(shot.name)) continue;
			log(`${shot.name}`);
			try {
				await shot.take(ctx);
			} catch (error) {
				// What the window showed when it went wrong.
				// Outside the run's folder, which the cleanup removes.
				mkdirSync(FAILED, { recursive: true });
				const file = path.join(FAILED, `${shot.name}.png`);
				await page.capture(file).then(() => log(`  what it showed: ${file}`), () => undefined);
				throw error;
			}
		}
	} finally {
		rpc.dispose();
		page.close();
		if (!opts.keep) {
			await stopAndWait(state.obsidianPid);
			state.obsidianPid = null;
			saveState(state);
		}
	}
}

async function main() {
	const opts = options(process.argv.slice(2));
	const tool = tools();
	if (opts.cleanup) {
		const state = loadState();
		if (!state) {
			log('Nothing to clean up.');
			return 0;
		}
		return (await cleanup(state, tool)) ? 0 : 1;
	}
	if (opts.shots) {
		const state = loadState();
		if (!state) throw new Error('no run to take shots on; run without --shots first');
		// A new look on the same agents: no new sessions needed.
		applyTheme(opts);
		await takeShots(tool, state, opts);
		return 0;
	}
	if (existsSync(WORK)) throw new Error(`${WORK} exists: an earlier run is still up; --shots or --cleanup`);
	const source = opts.vault ?? path.join(homedir(), 'hvelv/repos/obsidian-herdr/demo-vault');
	// A saved run belongs to the demo vault it was made from; another --vault always starts anew and saves nothing.
	const saved = opts.fresh || opts.vault ? null : loadSaved();
	if (!existsSync(path.join(source, 'tindved.md'))) throw new Error(`no demo vault at ${source}; pass --vault`);
	if (!existsSync(path.join(ROOT, 'main.js'))) throw new Error('no main.js: npm run build first');
	mkdirSync(WORK, { recursive: true });
	const state = { started: new Date().toISOString(), terminals: [] };
	saveState(state);
	let ok = false;
	const interrupted = () => {
		log('\nInterrupted: cleaning up…');
		void cleanup(loadState() ?? state, tool).then(() => process.exit(1));
	};
	process.on('SIGINT', interrupted);
	process.on('SIGTERM', interrupted);
	try {
		log(`Vault: ${VAULT}`);
		if (saved) log(`Resuming the finished agents saved ${saved.saved} (on ${saved.version}); --fresh for new ones.`);
		makeVault(source, saved);
		applyTheme(opts);
		await startRelay(tool, state);
		log('Agents:');
		const rpc = new HcRpc(tool.hc);
		try {
			await startAgents(rpc, tool, state, saved);
			await awaitStates(rpc, state);
		} finally {
			rpc.dispose();
		}
		if (!saved && !opts.vault) stageSave(state);
		await takeShots(tool, state, opts);
		ok = true;
		commitSave();
	} finally {
		if (opts.keep) log(`Kept: ${WORK}, ${VAULT}, the agents and the relay. --shots to retake, --cleanup to remove.`);
		else if (!(await cleanup(loadState() ?? state, tool))) ok = false;
	}
	return ok ? 0 : 1;
}

main().then(
	(code) => process.exit(code),
	(error) => {
		process.stderr.write(`screenshots: ${error instanceof Error ? error.message : String(error)}\n`);
		process.exit(1);
	},
);
