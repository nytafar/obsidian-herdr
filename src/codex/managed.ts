/**
 * Managed Codex (spec 0.12.0, §7, §8): one private App Server and one thread
 * per agent, the official TUI and Gjetr's native view as two clients of it.
 * This module is the pure part: what a binding is, the labels it is stored
 * in, the scope key, the platform rule, the preflight script and its answer,
 * and the two command lines. Running them over herdr-core is
 * `../hc/managedCodex.ts`.
 *
 * - **Labels, written by whoever starts, read by everyone** (§7). The server
 *   terminal carries the binding, its role, the scope key it was started in,
 *   the generation, the socket and the Codex program with its version; the
 *   thread is written on it only once the thread exists, which is the commit
 *   point (§21.1). The TUI terminal carries binding, role, scope, thread and
 *   generation.
 * - **The platform rule** ({@link managedPlatform}) is one table, asked in the
 *   menu, at start and when rows are rebuilt, with the same answer each time.
 * - **The preflight** (§8.1) is one `sh` script run with one `machine.exec`
 *   before every start of a server or a TUI: the host is Linux, the Codex
 *   program is found and resolved to one absolute path for both terminals,
 *   its version is new enough, its `app-server` listens on `unix://` and its
 *   `resume` takes `--remote`, and the socket folder is absolute.
 *
 * Pure: no Node, no hc, no Obsidian; loads on both halves (ADR-0012).
 */

import type { AgentSessionRef } from '../agentSession/ref';

/** The catalog id of the agent. */
export const MANAGED_AGENT = 'codex';

/** The binding id, on both terminals. */
export const LABEL_CODEX = 'gjetr.codex';
/** `server` or `tui`, on both. */
export const LABEL_CODEX_ROLE = 'gjetr.codex.role';
/** The scope key the binding was started in ({@link scopeKey}), on both. */
export const LABEL_CODEX_SCOPE = 'gjetr.codex.scope';
/** The thread id, on both: written on the server at the commit point. */
export const LABEL_CODEX_THREAD = 'gjetr.codex.thread';
/** The generation, on both. */
export const LABEL_CODEX_GEN = 'gjetr.codex.gen';
/** The absolute socket path, on the server. */
export const LABEL_CODEX_SOCK = 'gjetr.codex.sock';
/** The absolute path of the Codex program, on the server. */
export const LABEL_CODEX_BIN = 'gjetr.codex.bin';
/** The version that program had when the server started, on the server. */
export const LABEL_CODEX_VER = 'gjetr.codex.ver';
/** When the start began, in epoch ms, on the server: how long another client waits before calling it unfinished. */
export const LABEL_CODEX_STARTED = 'gjetr.codex.started';
/**
 * The thread the first message went to, on the server, written beside the
 * first `turn/start`: not the commit point (§21.1), only what a later read
 * of the core tries the commit again from once the client that started it
 * is gone, and only on Codex's word that the thread has a turn.
 */
export const LABEL_CODEX_FIRST = 'gjetr.codex.first';
/**
 * The agent's terminal name (finding `agent-names`), on the server: chosen
 * from the name pattern at the start, as every agent's is, and the name its
 * TUI runs under, so hc's `name_taken` still keeps two clients from starting
 * two TUIs on the thread (§21.1). Absent on a binding started before 0.12.0's
 * names, whose TUI keeps `gjetr-codex-<id8>-t` ({@link tuiTerminalName}).
 */
export const LABEL_CODEX_NAME = 'gjetr.codex.name';

/**
 * How long a server without a thread may be another Obsidian's start in
 * progress (Lasse, 2026-12-06): until then no client lists it as an
 * "Unfinished managed start", since Remove would end a start still running.
 */
export const UNFINISHED_GRACE_MS = 2 * 60_000;

/** What "Remove" on an unfinished start asks first: it may be another Obsidian's start, still under way. */
export const REMOVE_UNFINISHED_QUESTION =
	'Remove this managed Codex start? Another Obsidian may still be starting it; removing it ends that start.';

export type ManagedRole = 'server' | 'tui';

/** A managed agent as every client can read it off the core (§7). */
export interface ManagedBinding {
	/** agent, endpointId, scope, bindingId, threadId (as `sessionId`), generation. */
	session: AgentSessionRef;
	/** Absolute path on the agent's host. */
	socket: string;
	codex: { path: string; version: string };
	/** The server terminal's address now; it can change. */
	server: string | null;
	/** The TUI terminal's address now; it can change, and is null while there is none. */
	tui: string | null;
	/** The agent's terminal name ({@link LABEL_CODEX_NAME}); absent or null on a binding started without one. */
	name?: string | null;
}

// ---------------------------------------------------------------------------
// Scope key (§7 rule 1)

/** A resolved scope, as far as the key reads it. */
export type ManagedScope = { kind: 'space'; id: string } | { kind: 'cwd'; root: string };

/**
 * The scope key a binding is started in and found by: `space:<id>` or
 * `cwd:<absolute root>`. Null for a scope that is missing, none or not read,
 * where nothing is shown and nothing is started.
 */
export function scopeKey(scope: ManagedScope | null): string | null {
	if (!scope) return null;
	if (scope.kind === 'space') return scope.id ? `space:${scope.id}` : null;
	return scope.root ? `cwd:${scope.root}` : null;
}

/** The scope a key names, or null for anything {@link scopeKey} did not make. */
export function parseScopeKey(key: string): ManagedScope | null {
	if (key.startsWith('space:') && key.length > 'space:'.length) return { kind: 'space', id: key.slice('space:'.length) };
	if (key.startsWith('cwd:') && key.length > 'cwd:'.length) return { kind: 'cwd', root: key.slice('cwd:'.length) };
	return null;
}

// ---------------------------------------------------------------------------
// Labels

/** A terminal's `gjetr.codex.*` labels, read; null when it carries no binding. */
export interface CodexLabels {
	bindingId: string;
	role: ManagedRole | null;
	scope: string | null;
	thread: string | null;
	generation: number | null;
	socket: string | null;
	bin: string | null;
	version: string | null;
	/** When the start began (epoch ms); null when the label is missing or not a number. */
	startedAt: number | null;
	/** The thread an uncommitted start's first message went to ({@link LABEL_CODEX_FIRST}); null without one. */
	first: string | null;
	/** The agent's terminal name ({@link LABEL_CODEX_NAME}); null without one. */
	name: string | null;
}

function label(labels: Readonly<Record<string, string>>, key: string): string | null {
	const value = labels[key];
	return typeof value === 'string' && value !== '' ? value : null;
}

export function readCodexLabels(labels: Readonly<Record<string, string>> | undefined): CodexLabels | null {
	if (!labels) return null;
	const bindingId = label(labels, LABEL_CODEX);
	if (!bindingId) return null;
	const role = label(labels, LABEL_CODEX_ROLE);
	const gen = label(labels, LABEL_CODEX_GEN);
	const generation = gen !== null && /^[1-9][0-9]*$/.test(gen) ? Number(gen) : null;
	return {
		bindingId,
		role: role === 'server' || role === 'tui' ? role : null,
		scope: label(labels, LABEL_CODEX_SCOPE),
		thread: label(labels, LABEL_CODEX_THREAD),
		generation,
		socket: label(labels, LABEL_CODEX_SOCK),
		bin: label(labels, LABEL_CODEX_BIN),
		version: label(labels, LABEL_CODEX_VER),
		startedAt: startedAtOf(label(labels, LABEL_CODEX_STARTED)),
		first: label(labels, LABEL_CODEX_FIRST),
		name: label(labels, LABEL_CODEX_NAME),
	};
}

function startedAtOf(value: string | null): number | null {
	return value !== null && /^[0-9]+$/.test(value) ? Number(value) : null;
}

/** Whether a terminal is a managed agent's App Server, which no list shows as an agent (§7 rule 3). */
export function isManagedServer(labels: Readonly<Record<string, string>> | undefined): boolean {
	return label(labels ?? {}, LABEL_CODEX) !== null && labels?.[LABEL_CODEX_ROLE] === 'server';
}

/** What a server terminal is started with, before its thread exists. */
export interface ServerStart {
	bindingId: string;
	scope: string;
	generation: number;
	socket: string;
	codex: { path: string; version: string };
	/** When the start began (epoch ms), for the grace before another client calls it unfinished. */
	startedAt?: number;
	/** The agent's terminal name from the name pattern ({@link LABEL_CODEX_NAME}). */
	name?: string | null;
}

/** The server terminal's labels: no thread yet, and no `herdr.space`, so Herdr's app leaves it out of its tabs. */
export function serverLabels(start: ServerStart): Record<string, string> {
	return {
		[LABEL_CODEX]: start.bindingId,
		[LABEL_CODEX_ROLE]: 'server',
		[LABEL_CODEX_SCOPE]: start.scope,
		[LABEL_CODEX_GEN]: String(start.generation),
		[LABEL_CODEX_SOCK]: start.socket,
		[LABEL_CODEX_BIN]: start.codex.path,
		[LABEL_CODEX_VER]: start.codex.version,
		...(start.startedAt !== undefined ? { [LABEL_CODEX_STARTED]: String(Math.floor(start.startedAt)) } : {}),
		...(start.name ? { [LABEL_CODEX_NAME]: start.name } : {}),
	};
}

/** The label the first message's thread is written under before its turn is known ({@link LABEL_CODEX_FIRST}). */
export function firstLabels(threadId: string): Record<string, string> {
	return { [LABEL_CODEX_FIRST]: threadId };
}

/** The one label the commit point writes on the server terminal. */
export function commitLabels(threadId: string): Record<string, string> {
	return { [LABEL_CODEX_THREAD]: threadId };
}

/** The TUI terminal's own labels; the runtime adds its space and agent labels. */
export function tuiLabels(binding: ManagedBinding): Record<string, string> {
	return {
		[LABEL_CODEX]: binding.session.bindingId,
		[LABEL_CODEX_ROLE]: 'tui',
		[LABEL_CODEX_SCOPE]: binding.session.scope,
		[LABEL_CODEX_THREAD]: binding.session.sessionId,
		[LABEL_CODEX_GEN]: String(binding.session.generation),
	};
}

// ---------------------------------------------------------------------------
// Names and command lines (§8.2, §21.1)

/** A fresh binding id: a UUID, lowercase, so its first eight characters make an hc name. */
export function newBindingId(): string {
	return crypto.randomUUID();
}

/** Whether a binding id is one this module would put in a name and a path. */
export function validBindingId(id: string): boolean {
	return /^[0-9a-f][0-9a-f-]{7,63}$/.test(id);
}

/**
 * The server terminal's name (§7 rule 4): `gjetr-codex-<id8>` for the first
 * generation, `gjetr-codex-<id8>-g<gen>` for a restart's. hc's `name_taken`
 * keeps two restarts apart, since both ask for the same next generation's
 * name, and the old server can stand until the new one runs, so a restart
 * that fails loses no row.
 */
export function serverTerminalName(bindingId: string, generation = 1): string {
	const base = `gjetr-codex-${bindingId.slice(0, 8)}`;
	return generation > 1 ? `${base}-g${generation}` : base;
}

/**
 * The TUI terminal's name of a binding started without a name of its own,
 * `gjetr-codex-<id8>-t`: `name_taken` keeps two clients from starting two (§21.1).
 */
export function tuiTerminalName(bindingId: string): string {
	return `${serverTerminalName(bindingId)}-t`;
}

/** The name a binding's TUI runs under: its own terminal name, else {@link tuiTerminalName}. */
export function tuiNameOf(binding: Pick<ManagedBinding, 'name' | 'session'>): string {
	return binding.name || tuiTerminalName(binding.session.bindingId);
}

/**
 * The names a TUI tries, in order, when other terminals hold its name: the
 * name, then `<name>-2`, `-3`, … within hc's 32 characters. Every client
 * computes the same list from the same core, so two that start the TUI at
 * once still meet on one name and hc's `name_taken` keeps it to one TUI.
 */
export function tuiNameCandidates(name: string, count = 8): string[] {
	const out = [name];
	for (let n = 2; out.length < count; n++) {
		const suffix = `-${n}`;
		out.push(`${name.slice(0, 32 - suffix.length)}${suffix}`);
	}
	return out;
}

/** The socket's file name in the socket folder: a new one per generation. */
export function socketFileName(bindingId: string, generation: number): string {
	return `${bindingId}.${generation}.sock`;
}

/** The socket path for a folder the preflight resolved. */
export function socketPath(dir: string, bindingId: string, generation: number): string {
	return `${dir.replace(/\/+$/, '')}/${socketFileName(bindingId, generation)}`;
}

/** A binding id as long as every one is (a UUID), for the preflight's check of the socket path a start would use. */
const SAMPLE_BINDING_ID = '00000000-0000-4000-8000-000000000000';

/** The longest socket path a Unix socket takes here, in bytes (§8.1, under 100). */
export const MAX_SOCKET_PATH_BYTES = 99;

/** Why a socket path cannot be used, or null. */
export function socketPathIssue(path: string): string | null {
	if (!path.startsWith('/')) return `the socket path ${path} is not absolute`;
	const bytes = new TextEncoder().encode(path).length;
	if (bytes > MAX_SOCKET_PATH_BYTES) return `the socket path ${path} is ${bytes} bytes, more than a Unix socket takes`;
	return null;
}

/**
 * The server terminal's argv (§8.2): the folder made private, then the App
 * Server listening on the private socket only, never on `ws://`.
 */
export function serverArgv(dir: string, codex: string, bindingId: string, generation: number): string[] {
	return [
		'sh',
		'-c',
		'umask 077; mkdir -p "$1" && exec "$2" app-server --listen "unix://$1/$3"',
		'sh',
		dir,
		codex,
		socketFileName(bindingId, generation),
	];
}

/** The TUI terminal's argv (§8.2): the same program as the server, on its socket and thread. */
export function tuiArgv(codex: string, socket: string, threadId: string): string[] {
	return [codex, 'resume', '--remote', `unix://${socket}`, threadId];
}

// ---------------------------------------------------------------------------
// Platform rule (§8.1)

/** Said wherever the platform rule says no (§8.1). */
export const MANAGED_UNAVAILABLE = 'managed Codex is not available from this device yet';

export interface ManagedPlatformQuery {
	/** How the client reaches the core: on this machine, over SSH, or into WSL. */
	target: 'local' | 'ssh' | 'wsl';
	/**
	 * A phone reaches it through the relay: managed there only when the
	 * relay carries an App Server's bytes ({@link appServerStreams}).
	 */
	device: 'desktop' | 'phone';
	/** This machine's OS (`process.platform`); null when not known. */
	clientOs: string | null;
	/** The agent's host OS (`uname -s`) once a preflight said; for a local core it is this machine's. */
	hostOs?: string | null;
	/**
	 * The hidden `codexManagedRemotePreview` setting (only in `data.json`, off):
	 * opens a Linux host over SSH from a Linux or macOS desktop for the main
	 * test there (R4), before the table's row is turned on for everyone.
	 */
	preview?: boolean;
	/**
	 * A phone only: whether its transport to the host can carry a stream to a
	 * managed agent's App Server socket (`./appServerStreams.ts`). Without
	 * one a phone gets the TUI's terminal, as in 0.12.0's first cut (§13.3).
	 */
	appServerStreams?: boolean;
}

/**
 * The combinations managed Codex is offered on, as one table (§8.1). A row is
 * offered only after its run has passed: a local Linux core from Linux once
 * phase S was green, and a local macOS core from macOS once phase S passed
 * there (2026-12-07); Linux over SSH waits for the main test over SSH, and a
 * Mac for the main test from a Mac. A phone is offered it where its relay
 * carries App Server streams; Windows as host and WSL are not offered.
 */
export const MANAGED_PLATFORMS: readonly {
	host: 'Linux' | 'Darwin';
	client: 'linux' | 'darwin' | 'phone';
	path: 'socket' | 'ssh' | 'relay';
	offered: boolean;
}[] = [
	{ host: 'Linux', client: 'linux', path: 'socket', offered: true },
	// Phase S on macOS passed on 2026-12-07 (Codex 0.174.0, hc 0.1.23): tests/fixtures/codex-app-server/darwin-0.174.0.
	{ host: 'Darwin', client: 'darwin', path: 'socket', offered: true },
	{ host: 'Linux', client: 'linux', path: 'ssh', offered: false },
	{ host: 'Linux', client: 'darwin', path: 'ssh', offered: false },
	// A phone through a relay that carries App Server streams (Lasse, 2026-12-07): the relay
	// stands beside the socket on the host, as the desktop's own socket path does.
	{ host: 'Linux', client: 'phone', path: 'relay', offered: true },
	{ host: 'Darwin', client: 'phone', path: 'relay', offered: true },
];

/** Null when managed Codex is offered for this combination, else the reason. */
export function managedPlatform(query: ManagedPlatformQuery): string | null {
	if (query.device === 'phone') {
		if (query.appServerStreams !== true) return MANAGED_UNAVAILABLE;
		const row = MANAGED_PLATFORMS.find((entry) => entry.host === (query.hostOs ?? 'Linux') && entry.client === 'phone');
		return row?.offered ? null : MANAGED_UNAVAILABLE;
	}
	if (!query.clientOs) return MANAGED_UNAVAILABLE;
	if (query.target === 'wsl') return MANAGED_UNAVAILABLE;
	const path = query.target === 'local' ? 'socket' : 'ssh';
	const local = query.clientOs === 'linux' ? 'Linux' : query.clientOs === 'darwin' ? 'Darwin' : query.clientOs;
	const host = query.target === 'local' ? local : (query.hostOs ?? 'Linux');
	const row = MANAGED_PLATFORMS.find((entry) => entry.host === host && entry.client === query.clientOs && entry.path === path);
	if (row?.offered) return null;
	return query.preview === true && path === 'ssh' && row ? null : MANAGED_UNAVAILABLE;
}

// ---------------------------------------------------------------------------
// Versions (§8.4)

/** The oldest Codex managed mode starts. */
export const MIN_CODEX_VERSION = '0.172.0';

/** The versions phase S ran in Herdr Core; updated only after the matrix ran against one. */
export const TESTED_CODEX_VERSIONS: readonly string[] = ['0.172.0', '0.174.0'];

/** Said in the status lines for a version not in {@link TESTED_CODEX_VERSIONS}. */
export const UNTESTED_VERSION = 'not tested with this Codex version';

/** `0.174.0` from `codex-cli 0.174.0`, or null. */
export function parseCodexVersion(text: string): string | null {
	const match = /(\d+)\.(\d+)\.(\d+)/.exec(text);
	return match ? `${match[1]}.${match[2]}.${match[3]}` : null;
}

/** Compares two `x.y.z` versions. */
export function compareVersions(a: string, b: string): number {
	const pa = a.split('.').map(Number);
	const pb = b.split('.').map(Number);
	for (let i = 0; i < 3; i++) {
		const d = (pa[i] ?? 0) - (pb[i] ?? 0);
		if (d !== 0) return d < 0 ? -1 : 1;
	}
	return 0;
}

// ---------------------------------------------------------------------------
// Preflight (§8.1)

/**
 * The preflight, as `sh -c` runs it with `$1` the agent's folder and `$2` the
 * Codex program (the catalog's, else `codex`). The user's login PATH is
 * added, as the agent probe does. A mise or asdf shim is resolved to the
 * program it runs in that folder (`mise which codex`), never run itself: a
 * shim can install a tool when run, and two terminals must run one binary.
 * Prints `key=value` lines and `ok` last.
 */
export const PREFLIGHT_SCRIPT =
	't=; u=; if command -v timeout >/dev/null 2>&1; then t="timeout 10"; u="timeout 10"; fi; ' +
	'x=; if [ -n "${SHELL:-}" ]; then ' +
	'x=$($t "$SHELL" -l -i -c "printenv PATH" </dev/null 2>/dev/null | tail -n 1); fi; ' +
	'case $x in /*) PATH=$x:$PATH ;; esac; ' +
	'cd "$1" 2>/dev/null || cd "$HOME" 2>/dev/null; ' +
	'echo "os=$(uname -s 2>/dev/null)"; ' +
	'p=$2; f=; ' +
	'case $p in ' +
	'"~/"*) f=$HOME/${p#??} ;; ' +
	'/*) f=$p ;; ' +
	'*) f=$(command -v "$p" 2>/dev/null) || f=; ' +
	'[ -n "$f" ] || for d in /opt/homebrew/bin /usr/local/bin "$HOME/.local/bin"; do ' +
	'[ -x "$d/$p" ] && { f=$d/$p; break; }; done ;; ' +
	'esac; ' +
	'w=; case $f in */mise/shims/*) w=mise ;; */.asdf/shims/*) w=asdf ;; esac; ' +
	'if [ -n "$w" ]; then b=$(command -v $w 2>/dev/null) || b=; ' +
	'[ -n "$b" ] || for d in /opt/homebrew/bin /usr/local/bin "$HOME/.local/bin" "$HOME/.asdf/bin"; do ' +
	'[ -x "$d/$w" ] && { b=$d/$w; break; }; done; ' +
	'g=; [ -n "$b" ] && g=$($u "$b" which "${f##*/}" </dev/null 2>/dev/null | tail -n 1); ' +
	'echo "shim=$f"; f=$g; fi; ' +
	'[ -n "$f" ] && [ -x "$f" ] || f=; ' +
	'echo "bin=$f"; ' +
	'if [ -n "$f" ]; then ' +
	'echo "ver=$($u "$f" --version </dev/null 2>/dev/null | head -n 1)"; ' +
	'if $u "$f" app-server --help </dev/null 2>&1 | grep -q "unix://"; then echo listen=1; else echo listen=0; fi; ' +
	'if $u "$f" resume --help </dev/null 2>&1 | grep -q -- "--remote"; then echo remote=1; else echo remote=0; fi; ' +
	'fi; ' +
	'd=${XDG_RUNTIME_DIR:-$HOME/.cache}/gjetr/codex; echo "dir=$d"; ' +
	'echo ok';

/** What follows `sh -c <script>`: `$0`, the folder (`$1`), the program (`$2`). */
export function preflightArgs(cwd: string, program: string): string[] {
	return ['sh', cwd, program];
}

/** A preflight that passed: what a start uses. */
export interface PreflightOk {
	ok: true;
	/** The absolute path both terminals run. */
	codex: string;
	version: string;
	/** The absolute socket folder on the host. */
	dir: string;
	/** Null for a tested version, else {@link UNTESTED_VERSION}. */
	note: string | null;
}

export interface PreflightFailed {
	ok: false;
	reason: string;
}

export type PreflightResult = PreflightOk | PreflightFailed;

/**
 * The preflight's answer, read. Every failure is a sentence the settings'
 * agent table and the refused start show.
 */
export function parsePreflight(stdout: string, program: string): PreflightResult {
	const lines = stdout
		.split('\n')
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
	if (lines.at(-1) !== 'ok') return { ok: false, reason: 'the check on the agent host did not finish' };
	const facts = new Map<string, string>();
	for (const line of lines.slice(0, -1)) {
		const at = line.indexOf('=');
		if (at > 0) facts.set(line.slice(0, at), line.slice(at + 1));
	}
	const os = facts.get('os') ?? '';
	if (os !== 'Linux' && os !== 'Darwin') return { ok: false, reason: `managed Codex needs a Linux or macOS host, and this one is ${os || 'unknown'}` };
	const codex = facts.get('bin') ?? '';
	if (!codex.startsWith('/')) {
		const shim = facts.get('shim');
		return {
			ok: false,
			reason: shim
				? `${program} is a version manager's shim (${shim}) that names no installed Codex for this folder`
				: `${program} was not found on the agent host`,
		};
	}
	const version = parseCodexVersion(facts.get('ver') ?? '');
	if (!version) return { ok: false, reason: `${codex} did not say its version` };
	if (compareVersions(version, MIN_CODEX_VERSION) < 0) {
		return { ok: false, reason: `Codex ${version} is older than ${MIN_CODEX_VERSION}, the first that managed mode runs` };
	}
	if (facts.get('listen') !== '1') return { ok: false, reason: `Codex ${version} cannot listen on a Unix socket` };
	if (facts.get('remote') !== '1') return { ok: false, reason: `Codex ${version} cannot open a remote session in its TUI` };
	const dir = (facts.get('dir') ?? '').replace(/\/+$/, '');
	if (!dir.startsWith('/')) return { ok: false, reason: 'the socket folder on the agent host is not an absolute path' };
	// The whole path a start would listen on, not the folder alone: a folder that leaves no room is no offer (§8.1).
	const longest = socketPath(dir, SAMPLE_BINDING_ID, 1);
	const bytes = new TextEncoder().encode(longest).length;
	if (bytes > MAX_SOCKET_PATH_BYTES) {
		return { ok: false, reason: `the socket path in ${dir} would be ${bytes} bytes, more than a Unix socket takes` };
	}
	return { ok: true, codex, version, dir, note: TESTED_CODEX_VERSIONS.includes(version) ? null : UNTESTED_VERSION };
}

// ---------------------------------------------------------------------------
// What the user reads

/** Said when the first message's thread was never confirmed (§21.1). */
export const NOT_CONFIRMED = 'Codex did not confirm the new thread. Nothing was started.';

/** Said by the terminal surface before the first message (§21.1). */
export const TERMINAL_OPENS_LATER = 'The terminal opens when the first message is sent';

/** Said when the program changed under a running server (§8.3). */
export const CODEX_UPDATED = 'Codex was updated since this agent started. Restart the App Server to open the terminal.';
