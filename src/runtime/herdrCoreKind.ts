/**
 * The herdr-core kind (ADR-0005): the headless `hc` runtime, on this machine
 * or over SSH, behind the {@link RuntimeKindAdapter} seam.
 *
 * - **Connection.** A child process on both targets: `hc connect` locally
 *   (the binary is searched for like herdr's, by the name `hc`), and
 *   `ssh -T <host> sh -c '… connect'` remotely. There is no tunnel and no
 *   socket path: `hc connect` follows the core's own socket rules and starts
 *   the core if none runs. The client (`hc/client.ts`) speaks framed mode,
 *   subscribes to events and redials on its own.
 * - **Scope.** `HcScope`: the `herdr-app` document's space named by the
 *   override or like the vault, else terminals whose cwd is under the vault
 *   root; federated `machine/tN` terminals are left out (ADR-0004).
 * - **Prime.** Reads the `herdr-app` document's spaces on every `connected`
 *   edge and again on its `doc` event. The terminals themselves come with
 *   the subscription, not with the prime.
 * - **Terminal tabs.** One terminal link per runtime (ADR-0020,
 *   `hc/terminalLink.ts`): an `hc connect` child (`ssh -T` on an `ssh`
 *   target) dialled in the background once the runtime is up, with every
 *   tab's `terminal.attach` on it as a channel (`hc/terminalSession.ts`). A local
 *   runtime's binary is its override (`~` expanded), else the one its last
 *   discovery by this kind found, else it is searched for when the tab
 *   starts, so a tab pinned to an hc runtime still opens while a runtime of
 *   either kind is active.
 * - **Native view** (ADR-0006). The session is the label the Claude hook
 *   writes, read by `hc/sessionWatcher.ts` with the foreground pid check.
 *   Transcripts are this machine's files on a local runtime, and read with
 *   `file.read` over the runtime's own connection on an SSH one
 *   (`hc/transcriptSource.ts`). One watcher and one source per connection,
 *   so a session model never reopens a tail for a source that did not change.
 *   The prompt box's `/` list follows the same rule: this machine's files on
 *   a local runtime, the remote's through one `machine.exec` on an SSH one
 *   (`hc/commandCatalog.ts`).
 * - **Controlled Claude** (ADR-0021). A terminal running Claude in
 *   stream-json mode behind the wrapper is read and answered as the `claude`
 *   kind's agents are: the watcher lays the stream over hc's
 *   (`hc/controlledWatcher.ts`), and prompts, Stop, cards, pickers and the
 *   context breakdown go by protocol (`claude/nativeSenders.ts`) through the
 *   connection's controlled agents (`hc/controlledAgents.ts`), each on its
 *   own channel of the runtime's terminal link. Every other pane is as before.
 */

import type { ConnectionScope, ConnectionTunnel } from '../connection';
import { binaryNotFound, defaultDeps, expandHome, resolveHerdrBinary, type DiscoveryDeps, type DiscoveryResult } from '../herdr/binary';
import { probeLocal, probeOverHc, readHcTemplates } from '../agents/probe';
import { HcActions, hcAgentStatus, hcKeySender, hcPromptSender, hcScreenAccess, primeCoreIsWindows } from '../hc/actions';
import { screenSettingsSender } from '../native/screenSettings';
import { hcClaudeDefaults } from './claudeDefaults';
import { hcHookMachine } from '../sessionHook/installer';
import { gatePromptSender } from '../native/paneGate';
import { HcClient, sshConnectArgv, type HcTimers } from '../hc/client';
import { type HcMismatch, type HcSpawn } from '../hc/connection';
import { spawnHcProcess } from '../hc/spawnProcess';
import { HcTerminalSession, type HcSessionTimers } from '../hc/terminalSession';
import { HcTerminalLink, LINK_IDLE_MS } from '../hc/terminalLink';
import { HERDR_APP_DOC, LABEL_SEEN } from '../hc/model';
import { loadSpaces, SPACES_REQUEST } from '../hc/spaces';
import { clearTimer, setTimer } from '../timers';
import { HcScope } from '../hc/scope';
import { HcTabLabels } from '../hc/tabLabels';
import { hcSessionWatcher } from '../hc/sessionWatcher';
import { controlledClient, HcControlledAgents } from '../hc/controlledAgents';
import { controlledSessionWatcher } from '../hc/controlledWatcher';
import {
	controlledPromptSender,
	guardedKeySender,
	guardedPromptSender,
	guardedScreenAccess,
} from '../hc/controlledSenders';
import {
	protocolContextUsage,
	protocolPromptSender,
	protocolResponder,
	protocolSessionSettings,
} from '../claude/nativeSenders';
import { localSettingsTarget, nodeProjectRootEnv } from '../claude/projectRoot';
import type { PromptClient } from '../native/promptSender';
import { HcTranscriptSource } from '../hc/transcriptSource';
import { HcTranscriptCache } from '../hc/transcriptCache';
import { HcCommandCatalog } from '../hc/commandCatalog';
import { BUILTIN_CATALOG_SOURCE } from '../agents/claude/commands';
import { agentFormat } from '../agents/format';
import { LocalTranscriptSource } from '../native/transcriptSource';
import type { SessionWatcher } from '../native/sessionWatcher';
import { isRemoteTarget, runtimeVaultPath, type RuntimeConfig } from '../runtimes';
import type { HostOs } from '../platform';
import { wslConnectArgv, wslUnavailable } from '../hc/wsl';
import { HERDR_CORE_CAPABILITIES, unconnectedStatusLines, withStatusError, type RuntimeKindAdapter, type StatusLine } from './kind';

export { HERDR_APP_DOC, loadSpaces };

/** Node's timers for the client's redial and stall clocks: a hidden window does not throttle them. */
const NODE_TIMERS: HcTimers = {
	set: (callback, ms) => setTimer(callback, ms),
	clear: (handle) => clearTimer(handle as ReturnType<typeof setTimer>),
};

/** How long a line (the runtime's, or a terminal link) gets to answer a liveness check before it is redialled. */
const LINK_CHECK_MS = 3000;

/** The same, in the shape a terminal tab's session takes them. */
const NODE_SESSION_TIMERS: HcSessionTimers = {
	setTimeout: (callback, ms) => setTimer(callback, ms),
	clearTimeout: (handle) => clearTimer(handle as ReturnType<typeof setTimer>),
};

export interface HerdrCoreKindHost {
	/** Colon-separated PATH additions from the settings, read per attempt. */
	extraPath(): string;
	/** The environment `hc` or `ssh` is spawned with (PATH widened). */
	spawnEnv(): NodeJS.ProcessEnv;
	/** This vault's absolute path on this machine. */
	vaultPath(): string;
	/** The vault folder's name, compared against space names. */
	vaultName(): string;
	/** The core speaks another generation: warn, never refuse (ADR-0005). */
	onMismatch(mismatch: HcMismatch, runtime: Readonly<RuntimeConfig>): void;
	/** The published connection's scope, for the space a started agent joins. */
	currentScope(): ConnectionScope | null;
	/** Injected in tests; the real child process otherwise. */
	spawn?: HcSpawn;
	/** The agent probe's filesystem and login shell on a local runtime (issue #125); injected in tests. */
	discoveryDeps?: DiscoveryDeps;
	timers?: HcTimers;
	/** This machine's OS and whether a path exists, for the WSL target; the real ones otherwise. */
	platform?: HostOs;
	exists?: (path: string) => boolean;
}

export type HerdrCoreKind = RuntimeKindAdapter<HcClient, HcScope, ConnectionTunnel>;

/** What `discover` reports for a target; herdr's status fields stay empty. */
function discovery(binary: DiscoveryResult['binary'], error: string | null): DiscoveryResult {
	return { binary, status: null, identity: null, socketPath: '', error };
}

/** The transport line as the settings tab shows it. */
export function transportText(runtime: Readonly<RuntimeConfig>, argv: readonly string[]): string {
	if (runtime.target === 'wsl') {
		const binary = runtime.binary.trim() || 'hc';
		return `wsl.exe ${runtime.host.trim() ? `-d ${runtime.host.trim()} ` : ''}--exec ${binary} connect`;
	}
	if (runtime.target === 'ssh') {
		const binary = runtime.binary.trim() || 'hc';
		return `ssh -T ${runtime.host} ${binary} connect`;
	}
	return argv.join(' ');
}

export function createHerdrCoreKind(host: HerdrCoreKindHost): HerdrCoreKind {
	/** The local `hc` each runtime's last discovery found, by runtime id. */
	const discovered = new Map<string, string>();
	const localTranscripts = new LocalTranscriptSource();
	// Per connection, keyed by its scope, which lives exactly as long.
	const watchers = new WeakMap<HcScope, SessionWatcher>();
	/**
	 * The controlled agents of each connection (ADR-0021), by its client and
	 * by its scope, which live exactly as long; let go of, never stopped,
	 * when the connection is retired or the plugin unloads.
	 */
	const controlled = new WeakMap<object, HcControlledAgents>();
	const liveControlled = new Set<HcControlledAgents>();
	const controlledOf = (client: PromptClient | null): HcControlledAgents | null =>
		client ? (controlled.get(client) ?? null) : null;
	/** The `agent.*` client of a connection's controlled agents, as the `claude` kind's senders speak to. */
	const controlledClientOf = (client: () => PromptClient | null) => (): PromptClient | null => {
		const agents = controlledOf(client());
		return agents ? controlledClient(agents) : null;
	};
	const isControlled = (client: () => PromptClient | null, paneId: string): boolean =>
		controlledOf(client())?.controls(paneId) ?? false;
	/** What keeps keys off a connection's controlled terminals (`hc/controlledSenders.ts`). */
	const routingOf = (client: () => PromptClient | null) => () => controlledOf(client());
	const remoteTranscripts = new WeakMap<HcScope, HcTranscriptSource>();
	// The newest lines of the files read over every connection, by runtime:
	// what a view reopened, or one reconnect later, paints at once.
	const transcriptCache = new HcTranscriptCache();
	const remoteCatalogs = new WeakMap<HcScope, HcCommandCatalog>();
	/** Scopes of connections over SSH, whose core may be Windows. */
	const sshScopes = new WeakSet<HcScope>();
	/** The transport of a runtime on another machine: `ssh -T …` or `wsl.exe … --exec`. */
	const remoteArgv = (runtime: Readonly<RuntimeConfig>): string[] =>
		runtime.target === 'wsl'
			? wslConnectArgv(runtime.host, runtime.binary, host.spawnEnv())
			: sshConnectArgv(runtime.host, runtime.binary);
	const localArgv = (runtime: Readonly<RuntimeConfig>): string[] | null => {
		// Spawned without a shell, so a `~` in the override is expanded here.
		const override = runtime.binary.trim();
		const path = override ? expandHome(override) : discovered.get(runtime.id) || '';
		return path ? [path, 'connect'] : null;
	};
	/** A local runtime's `hc connect`, searched for when no discovery has found it yet. */
	const findLocalArgv = async (runtime: Readonly<RuntimeConfig>): Promise<string[]> => {
		const known = localArgv(runtime);
		if (known) return known;
		const binary = await resolveHerdrBinary({
			override: runtime.binary,
			extraPath: host.extraPath(),
			binaryName: 'hc',
		});
		if (!binary) throw new Error(binaryNotFound('hc', process.platform));
		if (binary.source !== 'setting') discovered.set(runtime.id, binary.path);
		return [binary.path, 'connect'];
	};
	/**
	 * Each runtime's terminal link (ADR-0020), by runtime id, with the
	 * transport it dials: every tab of the runtime attaches on it. A runtime
	 * whose transport was edited gets a new link; the old one closes once its
	 * tabs have let go.
	 */
	const links = new Map<string, { key: string; link: HcTerminalLink }>();
	const linkFor = (runtime: Readonly<RuntimeConfig>): HcTerminalLink => {
		const key = JSON.stringify([runtime.target, runtime.host.trim(), runtime.binary.trim()]);
		const known = links.get(runtime.id);
		if (known?.key === key) return known.link;
		const link = new HcTerminalLink({
			// Asked per dial: a WSL line reads the environment, and a local
			// runtime may have been discovered since.
			argv: isRemoteTarget(runtime.target)
				? () => Promise.resolve(remoteArgv(runtime))
				: () => findLocalArgv(runtime),
			env: () => host.spawnEnv(),
			spawn: host.spawn ?? spawnHcProcess,
			timers: NODE_SESSION_TIMERS,
			idleMs: LINK_IDLE_MS,
		});
		links.set(runtime.id, { key, link });
		return link;
	};
	return {
		kind: 'herdr-core',
		unavailable: null,
		terminalUnavailable: null,
		capabilities: HERDR_CORE_CAPABILITIES,
		nativeUnavailable: null,
		native: {
			transcriptAccess: (endpoint) => (isRemoteTarget(endpoint.runtime.target) ? 'rpc' : 'local'),
			watcher: (connection) => {
				const scope = connection.scope;
				let watcher = watchers.get(scope);
				if (!watcher) {
					const client = connection.client;
					// Over the plugin's own connection: a native view has no attach
					// connection, so this is the one that is there while it shows.
					watcher = hcSessionWatcher(scope, {
						writeSeen: (address, turn) =>
							client.request('terminal.label', { terminal: address, labels: { [LABEL_SEEN]: String(turn) } }),
					});
					const agents = controlled.get(scope);
					if (agents) {
						watcher = controlledSessionWatcher(watcher, scope, agents, {
							// This machine's home holds the transcripts of a local runtime only.
							localTranscripts: !isRemoteTarget(connection.endpoint.runtime.target),
						});
					}
					watchers.set(scope, watcher);
				}
				return watcher;
			},
			// A local runtime's files stay readable while another runtime is
			// active; a remote one's only through its own live connection.
			transcripts: (endpoint, connection) => {
				if (!isRemoteTarget(endpoint.runtime.target)) return localTranscripts;
				if (!connection) return null;
				const scope = connection.scope;
				let source = remoteTranscripts.get(scope);
				if (!source) {
					const client = connection.client;
					source = new HcTranscriptSource(
						{ request: (method, params) => client.request(method, params) },
						scope,
						{ timers: host.timers, cache: transcriptCache, cacheKey: endpoint.id },
					);
					remoteTranscripts.set(scope, source);
				}
				return source;
			},
			// The `/` list of the machine the agent runs on: this one's files on
			// a local runtime, one `machine.exec` over the connection on an SSH
			// one, and only the built-ins while that connection is not there.
			// The reader over the connection is Claude's directory layout; any
			// other agent on an SSH runtime gets its format's built-ins (ADR-0010).
			commandCatalog: (endpoint, connection, agent) => {
				if (!isRemoteTarget(endpoint.runtime.target)) return null;
				if (agent !== 'claude') return { catalog: () => agentFormat(agent)?.commands.builtin() ?? [] };
				if (!connection) return BUILTIN_CATALOG_SOURCE;
				const scope = connection.scope;
				let catalog = remoteCatalogs.get(scope);
				if (!catalog) {
					const client = connection.client;
					catalog = new HcCommandCatalog(
						{ request: (method, params) => client.request(method, params) },
						{ timers: host.timers },
					);
					remoteCatalogs.set(scope, catalog);
				}
				return catalog;
			},
		},
		connection: {
			discover: async (endpoint) => {
				const runtime = endpoint.runtime;
				// The remote binary is the remote's business; only ssh or wsl.exe runs here.
				if (isRemoteTarget(runtime.target)) return discovery(null, null);
				const binary = await resolveHerdrBinary({
					override: runtime.binary,
					extraPath: host.extraPath(),
					binaryName: 'hc',
				});
				if (binary) {
					if (binary.source !== 'setting') discovered.set(runtime.id, binary.path);
					return discovery(binary, null);
				}
				return discovery(
					null,
					runtime.binary.trim() ? `hc is not executable at ${runtime.binary.trim()}` : binaryNotFound('hc', process.platform),
				);
			},
			discoveryIssue: (endpoint, found) => {
				const runtime = endpoint.runtime;
				if (runtime.target === 'ssh') {
					return runtime.host.length === 0 ? 'the runtime has no SSH host' : null;
				}
				if (runtime.target === 'wsl') {
					return wslUnavailable(host.platform ?? process.platform, host.spawnEnv(), host.exists);
				}
				return found.binary ? null : (found.error ?? 'hc binary not found');
			},
			createTunnel: () => null,
			createClient: (_socketPath, endpoint, found) => {
				const runtime = endpoint.runtime;
				const argv = isRemoteTarget(runtime.target)
					? remoteArgv(runtime)
					: [found.binary?.path ?? 'hc', 'connect'];
				// The runtime's terminal link is dialled in the background once
				// the runtime is up, and held while it is the active one, so a
				// tab opened then attaches without a handshake (ADR-0020).
				const link = linkFor(runtime);
				let releaseLink: (() => void) | null = null;
				// Where Claude writes a project rule is known on this machine only.
				const local = !isRemoteTarget(runtime.target);
				// The client is made below; the label writes go through it once it is.
				let labelClient: HcClient | null = null;
				const agents = new HcControlledAgents({
					link,
					timers: NODE_SESSION_TIMERS,
					...(local ? { settings: (cwd: string) => localSettingsTarget(cwd, nodeProjectRootEnv()) } : {}),
					writeLabels: (address, labels) =>
						labelClient ? labelClient.request('terminal.label', { terminal: address, labels }) : Promise.reject(new Error('not connected')),
				});
				liveControlled.add(agents);
				const client = new HcClient({
					argv,
					env: host.spawnEnv(),
					spawn: host.spawn ?? spawnHcProcess,
					timers: host.timers ?? NODE_TIMERS,
					onMismatch: (mismatch) => host.onMismatch(mismatch, runtime),
					// One round trip after the handshake: the subscribe and the
					// prime's document go with the `hello` (the coordinator pings first).
					primeRequests: [SPACES_REQUEST],
					subscribeEagerly: true,
					onDispose: () => {
						// Its controlled agents run on; this connection lets go of them.
						agents.dispose();
						liveControlled.delete(agents);
						releaseLink?.();
						releaseLink = null;
					},
				});
				controlled.set(client, agents);
				labelClient = client;
				client.on('connected', () => {
					releaseLink ??= link.hold();
					// After a redial the link may have gone down with the runtime's
					// line: ask it, so its tabs redial now, then make sure it is up.
					void link.checkAlive(LINK_CHECK_MS).then(() => link.warm());
				});
				return client;
			},
			createScope: (endpoint, client) => {
				const runtime = endpoint.runtime;
				const scope = new HcScope({
					space: runtime.workspace,
					vaultPath: host.vaultPath(),
					vaultName: host.vaultName(),
					remoteVaultPath: runtimeVaultPath(runtime, host.vaultPath()),
				});
				if (runtime.target === 'ssh') sshScopes.add(scope);
				const agents = controlled.get(client);
				if (agents) {
					agents.setTerminals(
						(address) => scope.terminal(address),
						(listener) => scope.onIngested((address) => listener(address)),
					);
					controlled.set(scope, agents);
				}
				// herdr-app wrote its document: spaces or tab names may have moved.
				// A failure here is a dropped connection, which redials and primes.
				scope.onDocChanged(() => {
					void loadSpaces(client, scope, () => client.state === 'disposed').catch(() => undefined);
				});
				return scope;
			},
			prime: async (client, scope, retired) => {
				await loadSpaces(client, scope, retired);
				// What an agent start on an SSH core would otherwise ask first,
				// asked now and not waited for (once per connection).
				if (!retired() && host.currentScope() === scope && sshScopes.has(scope)) {
					void primeCoreIsWindows(scope, (method, params) => client.request(method, params));
				}
			},
			start: (client, scope) => {
				// What a controlled agent's start reads (ADR-0021); a redial may reach an updated core.
				scope.coreVersion = client.hello?.version || null;
				client.on('connected', () => {
					scope.coreVersion = client.hello?.version || null;
				});
				client.on('snapshot', (seq, terminals) => scope.reset(seq, terminals));
				client.on('event', (event) => scope.ingest(event));
				client.subscribe();
			},
		},
		// Every tab of a runtime attaches on its terminal link (ADR-0020):
		// `ssh -T <host> sh -c '… connect'`, `wsl.exe … --exec sh -c '…
		// connect'` or `[<hc>, 'connect']`, dialled once for all of them; while
		// the local binary is still to be found, the dial finds it. A runtime
		// with no host throws its reason here, before anything is dialled.
		createTerminalSession: (options, endpoint) => {
			const runtime = endpoint.runtime;
			if (isRemoteTarget(runtime.target)) remoteArgv(runtime);
			return new HcTerminalSession({
				link: linkFor(runtime),
				target: options.target,
				mode: options.mode,
				cols: options.cols,
				rows: options.rows,
				provisionalSize: options.provisionalSize,
				env: options.env,
				timers: NODE_SESSION_TIMERS,
			});
		},
		// The window or the network came back: a line that died meanwhile is
		// found in seconds, and a redial waiting out its backoff goes now.
		wake: (connection) => {
			const client = connection?.client;
			if (client instanceof HcClient) {
				client.retryNow();
				void client.checkAlive(LINK_CHECK_MS);
			}
			for (const { link } of links.values()) void link.checkAlive(LINK_CHECK_MS);
		},
		// The plugin unloads: every link closes, and the tabs on it with it.
		dispose: () => {
			// Controlled agents are let go of before their links close: none is stopped.
			for (const agents of liveControlled) agents.dispose();
			liveControlled.clear();
			for (const { link } of links.values()) link.dispose();
			links.clear();
			return Promise.resolve();
		},
		// A runtime gone from the registry takes its link along.
		registryChanged: (runtimes) => {
			const ids = new Set(runtimes.map((runtime) => runtime.id));
			for (const [id, { link }] of [...links]) {
				if (ids.has(id)) continue;
				link.dispose();
				links.delete(id);
			}
		},
		createActions: (actionHost) =>
			new HcActions(
				actionHost,
				() => {
					const scope = host.currentScope();
					return scope instanceof HcScope ? scope : null;
				},
				// The view switch's session and mode, and Stop's interrupt (ADR-0021).
				() => {
					const scope = host.currentScope();
					return scope ? (controlled.get(scope)?.access() ?? null) : null;
				},
			),
		// The agent catalog's probe (issue #125): this machine's binary search
		// on a local runtime, one `machine.exec` over the connection on an SSH
		// one, and hc's templates either way.
		probeAgents: async (connection, programs) => {
			const client = connection.client;
			const requester = { request: <T,>(method: string, params: unknown) => client.request<T>(method, params) };
			// Shims are resolved from where agents start: the vault root.
			const runtime = connection.endpoint.runtime;
			const [probe, templates] = await Promise.all([
				isRemoteTarget(runtime.target)
					? probeOverHc(
							requester,
							programs,
							runtimeVaultPath(runtime, host.vaultPath()),
							// The prime's Windows check, never a new one: the same scope's promise.
							sshScopes.has(connection.scope)
								? primeCoreIsWindows(connection.scope, (method, params) => client.request(method, params))
								: undefined,
						)
					: probeLocal(
							programs,
							{ extraPath: host.extraPath(), vaultRoot: host.vaultPath() },
							host.discoveryDeps ?? defaultDeps(),
						),
				readHcTemplates(requester),
			]);
			return { ...probe, templates };
		},
		// Behind the pane gate, as on herdr (review of #169); a controlled
		// agent's prompts and Stop go by protocol instead (ADR-0021).
		promptSender: (client) => controlledPromptSender(
			gatePromptSender(hcPromptSender(client), () => client()),
			protocolPromptSender(controlledClientOf(client)),
			routingOf(client),
		),
		// Never into a controlled agent's terminal, from any path (#216 review).
		keySender: (client) => guardedKeySender(hcKeySender(client), routingOf(client)),
		screen: (client) => guardedScreenAccess(hcScreenAccess(client), routingOf(client)),
		// A controlled agent's cards come with its requests (`PaneSnapshot.request`).
		responder: (client) => protocolResponder(controlledClientOf(client)),
		// The context breakdown by `get_context_usage` for a controlled agent;
		// every other pane is sent the format's `/context`.
		contextUsage: (client, paneId) =>
			paneId && isControlled(client, paneId) ? protocolContextUsage(controlledClientOf(client)) : null,
		// The session bar's pickers: by control request on a controlled agent,
		// else Claude's own pickers on its screen (#169, #170), as on herdr.
		sessionSettings: (client, format, paneId) =>
			paneId && isControlled(client, paneId)
				? protocolSessionSettings(controlledClientOf(client), hcStartDefaults(client), 'A controlled agent')
				: format?.screenSettings
				? screenSettingsSender({
						screen: guardedScreenAccess(hcScreenAccess(client), routingOf(client)),
						prompt: guardedPromptSender(hcPromptSender(client), routingOf(client)),
						reader: format.screenSettings,
						status: hcAgentStatus(client),
						owner: () => client(),
						models: format.models,
						modeLabels: format.modeLabels,
						// Claude's effort default per model, from its settings on the core's machine.
						...(format.agent === 'claude' ? { startDefaults: hcStartDefaults(client) } : {}),
					})
				: null,
		createTabLabels: (connection) => new HcTabLabels(connection.scope),
		sessionHookMachine: ({ client }) => hcHookMachine((method, params) => client.request(method, params)),
		statusLines: (connection, context) =>
			connection ? withStatusError(hcStatusLines(connection), context.error) : unconnectedStatusLines(context),
	};
}

/** Claude's start values from its user settings on the core's machine, over the connection. */
function hcStartDefaults(client: () => PromptClient | null) {
	return hcClaudeDefaults(<T,>(method: string, params: unknown): Promise<T> => {
		const current = client();
		return current ? current.request<T>(method, params) : Promise.reject(new Error('not connected'));
	});
}


/** The settings tab's status for a herdr-core connection. */
export function hcStatusLines(connection: {
	endpoint: { runtime: Readonly<RuntimeConfig> };
	client: Pick<HcClient, 'argv' | 'state' | 'hello' | 'mismatch' | 'lastError'>;
	scope: Pick<HcScope, 'workspaceId' | 'workspaceLabel' | 'method' | 'size' | 'spacesLoaded'>;
}): StatusLine[] {
	const { client, scope } = connection;
	const runtime = connection.endpoint.runtime;
	const lines: StatusLine[] = [{ text: `Transport: ${transportText(runtime, client.argv)}` }];
	const hello = client.hello;
	if (client.state === 'connected' && hello) {
		const core = hello.core?.name ? `${hello.core.name}, ` : '';
		lines.push({
			text: `Core: ${core}version ${hello.version || 'unknown'}, generation ${hello.generation ?? 'unknown'}`,
		});
	} else if (client.state === 'reconnecting') {
		lines.push({
			text: `Reconnecting to herdr-core${client.lastError ? `: ${client.lastError.message}` : ''}`,
			warning: true,
		});
	} else {
		lines.push({ text: 'Connecting to herdr-core…' });
	}
	const mismatch = client.mismatch;
	if (mismatch) {
		lines.push({
			text: `Generation mismatch: herdr-core ${mismatch.version || ''} speaks generation ${mismatch.server ?? 'unknown'}, this plugin speaks ${mismatch.expected}. Everything still works unless a method is missing.`,
			warning: true,
		});
	}
	if (!scope.spacesLoaded) {
		lines.push({ text: 'Scope: reading the herdr-app spaces…' });
	} else if (scope.method === 'cwd') {
		lines.push({ text: `Scope: ${scope.workspaceLabel ?? scope.workspaceId ?? ''} (no space matched), ${scope.size} agents` });
	} else if (scope.workspaceId) {
		lines.push({
			text: `Space: ${scope.workspaceLabel ?? scope.workspaceId} (${scope.workspaceId}, matched by ${scope.method}), ${scope.size} agents`,
		});
	} else {
		lines.push({ text: 'Scope: nothing matches this vault yet.', warning: true });
	}
	return lines;
}
