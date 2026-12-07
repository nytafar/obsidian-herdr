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

import { isRemoteEndpoint, type ConnectionScope, type ConnectionTunnel } from '../connection';
import { binaryNotFound, defaultDeps, expandHome, resolveHerdrBinary, type DiscoveryDeps } from '../herdr/binary';
import { probeLocal, probeOverHc, readHcTemplates } from '../agents/probe';
import { HcActions, missingSpaceSentence, primeCoreIsWindows } from '../hc/actions';
import { HC_WIRE } from '../hc/wire';
import { multiplexerControls } from '../native/agentControls';
import { hcClaudeDefaults } from './claudeDefaults';
import { hcHookMachine } from '../sessionHook/installer';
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
import { ControlledTranscripts } from '../hc/controlledTranscript';
import { controlledGuard, controlledPromptSender } from '../hc/controlledSenders';
import { HcManagedCodex } from '../hc/managedCodex';
import { appServerAnswers } from '../codex/probe';
import { processDuplex, unixSocketDuplex, type ByteDuplex } from '../codex/duplex';
import { openWebSocket } from '../codex/wsClient';
import { managedPlatform } from '../codex/managed';
import { HcLeaseStore } from '../hc/leaseStore';
import type { Requester } from '../actions';
import { HcManagedAgents, managedAgentsOf, PREFLIGHT_NOT_RUN, registerManagedAgents, type ManagedOffer } from '../hc/managedAgents';
import { managedSessionWatcher } from '../hc/managedWatcher';
import { managedGuard, managedPromptSender, managedResponder, managedSettingsControls } from '../hc/managedSenders';
import { InputListeners, managedInputOwnership } from '../hc/managedInput';
import { shellQuote, sshHost } from '../remoteLaunch';
import { HC_SSH_OPTIONS } from '../hc/client';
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
import { binaryDiscovery, HERDR_CORE_CAPABILITIES, perConnection, unconnectedStatusLines, withStatusError, type RuntimeKindAdapter } from './kind';
import type { StatusLine } from '../settings';
import { NO_SSH_HOST } from '../remoteLaunch';

export { HERDR_APP_DOC, loadSpaces };

/** How long after a failed read of the `herdr-app` document it is read again once. */
const SPACES_RETRY_MS = 2000;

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
	/** This Gjetr client's id, the input lease's holder (spec 0.12.0, §10.1); empty where there is none. */
	clientId?(): string;
	/** The plugin's version, for what Codex's App Server is told it is. */
	clientVersion?(): string;
	/** The hidden `codexManagedRemotePreview` setting (§8.1): managed Codex over SSH before it is offered. */
	codexRemotePreview?(): boolean;
	/** A connection's managed Codex preflight answered: the + menu's default and the settings' status draw again. */
	managedCodexChanged?(): void;
}

export type HerdrCoreKind = RuntimeKindAdapter<HcClient, HcScope, ConnectionTunnel>;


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
	/** The platform rule for this desktop (§8.1): one answer for the + menu, the settings and every connection. */
	const managedCodexIssue = (runtime: Readonly<RuntimeConfig>): string | null =>
		managedPlatform({
			target: runtime.target,
			device: 'desktop',
			clientOs: host.platform ?? process.platform,
			preview: host.codexRemotePreview?.() === true,
		});
	/** The local `hc` each runtime's last discovery found, by runtime id. */
	const discovered = new Map<string, string>();
	const localTranscripts = new LocalTranscriptSource();
	// Per connection, keyed by its scope, which lives exactly as long.
	const watchers = perConnection<HcScope, SessionWatcher>();
	/**
	 * The controlled agents of each connection (ADR-0021), by its client and
	 * by its scope, which live exactly as long; let go of, never stopped,
	 * when the connection is retired or the plugin unloads.
	 */
	const controlled = new WeakMap<object, HcControlledAgents>();
	/** This Obsidian process, for the input lease's `pending` (spec 0.12.0, §21.2). */
	const processSession = crypto.randomUUID();
	/** The managed Codex agents of the published connection, by the client a sender is given. */
	const managedOfClient = (client: () => PromptClient | null) => (): HcManagedAgents | null => {
		const current = client();
		return current ? (managedByClient.get(current) ?? null) : null;
	};
	const managedByClient = new WeakMap<object, HcManagedAgents>();
	/** Each runtime's managed agents on its connection now: the terminal gate and the view switch read them (E9, E6). */
	const managedByEndpoint = new Map<string, HcManagedAgents>();
	/** Input changes of every connection's managed panes, for listeners that outlive a reconnect. */
	const inputListeners = new InputListeners();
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
	const remoteTranscripts = perConnection<HcScope, HcTranscriptSource>();
	// The newest lines of the files read over every connection, by runtime:
	// what a view reopened, or one reconnect later, paints at once.
	const transcriptCache = new HcTranscriptCache();
	const remoteCatalogs = perConnection<HcScope, HcCommandCatalog>();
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
			// Over the plugin's own connection: a native view has no attach
			// connection, so this is the one that is there while it shows.
			// A connection with controlled agents has their stream laid over hc's
			// (ADR-0021).
			watcher: ({ scope, client, endpoint }) =>
				watchers(scope, () => {
					const watcher = hcSessionWatcher(scope, {
						writeSeen: (address, turn) =>
							client.request('terminal.label', { terminal: address, labels: { [LABEL_SEEN]: String(turn) } }),
					});
					const agents = controlled.get(scope);
					const laid = agents
						? controlledSessionWatcher(watcher, scope, agents, {
								// This machine's home holds the transcripts of a local runtime only.
								localTranscripts: !isRemoteTarget(endpoint.runtime.target),
							})
						: watcher;
					// Managed Codex panes read their thread (spec 0.12.0, §6.4).
					const codex = managedAgentsOf(scope);
					return codex ? managedSessionWatcher(laid, scope, codex) : laid;
				}),
			threads: ({ scope }) => managedAgentsOf(scope),
			// A local runtime's files stay readable while another runtime is
			// active; a remote one's only through its own live connection.
			transcripts: (endpoint, connection) => {
				if (!isRemoteTarget(endpoint.runtime.target)) return localTranscripts;
				if (!connection) return null;
				const { scope, client } = connection;
				return remoteTranscripts(
					scope,
					() =>
						new HcTranscriptSource({ request: (method, params) => client.request(method, params) }, scope, {
							timers: host.timers,
							cache: transcriptCache,
							cacheKey: endpoint.id,
						}),
				);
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
				const { scope, client } = connection;
				return remoteCatalogs(
					scope,
					() => new HcCommandCatalog({ request: (method, params) => client.request(method, params) }, { timers: host.timers }),
				);
			},
		},
		connection: {
			discover: async (endpoint) => {
				const runtime = endpoint.runtime;
				// The remote binary is the remote's business; only ssh or wsl.exe runs here.
				if (isRemoteTarget(runtime.target)) return binaryDiscovery(null, null);
				const binary = await resolveHerdrBinary({
					override: runtime.binary,
					extraPath: host.extraPath(),
					binaryName: 'hc',
				});
				if (binary) {
					if (binary.source !== 'setting') discovered.set(runtime.id, binary.path);
					return binaryDiscovery(binary, null);
				}
				return binaryDiscovery(
					null,
					runtime.binary.trim() ? `hc is not executable at ${runtime.binary.trim()}` : binaryNotFound('hc', process.platform),
				);
			},
			discoveryIssue: (endpoint, found) => {
				const runtime = endpoint.runtime;
				if (runtime.target === 'ssh') {
					return runtime.host.length === 0 ? NO_SSH_HOST : null;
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
					// Where their transcripts are on the core's machine, which no hook label names.
					transcripts: new ControlledTranscripts(<T,>(method: string, params: unknown) =>
						labelClient ? labelClient.request<T>(method, params) : Promise.reject(new Error('not connected')),
					),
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
						// Its managed Codex agents too: links closed, nothing on the core stopped.
						const codex = managedByClient.get(client);
						codex?.dispose();
						if (codex && managedByEndpoint.get(endpoint.id) === codex) managedByEndpoint.delete(endpoint.id);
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
				// Managed Codex (spec 0.12.0, §8): its App Server's socket on this
				// machine, or through `codex app-server proxy` over SSH where the
				// hidden preview opens that path (§8.1, S3).
				const transport = (socket: string, codex: string): ByteDuplex => {
					if (runtime.target === 'local') return unixSocketDuplex(socket);
					if (runtime.target === 'ssh') return processDuplex(codexProxyArgv(runtime.host, codex, socket), host.spawnEnv());
					throw new Error('the App Server is on another machine');
				};
				const send = (): Requester => <T,>(method: string, params: unknown) => client.request<T>(method, params);
				const leases = new HcLeaseStore({ send, client: { clientId: host.clientId?.() ?? '', session: processSession } });
				// The preflight runs from the vault's folder on the agents' host (§8.1).
				const agentsRoot = (isRemoteTarget(runtime.target) ? runtimeVaultPath(runtime, host.vaultPath()) : undefined) || host.vaultPath();
				const codexAgents = new HcManagedAgents({
					scope,
					leases,
					endpointId: endpoint.id,
					clientVersion: host.clientVersion?.() ?? '0.0.0',
					platformIssue: () => managedCodexIssue(runtime),
					preflightCwd: agentsRoot,
					live: () => client.state === 'connected',
					offerChanged: () => host.managedCodexChanged?.(),
					startsChanged: () => host.managedCodexChanged?.(),
					channel: (binding) => openWebSocket(transport(binding.socket, binding.codex.path)),
					bootstrap: new HcManagedCodex({
						send,
						terminals: () => scope.terminals(),
						probe: (socket, codex) => appServerAnswers(() => transport(socket, codex)),
						sleep: (ms) => new Promise((resolve) => setTimer(resolve, ms)),
						now: () => Date.now(),
						lease: leases,
					}),
				});
				registerManagedAgents(scope, codexAgents);
				scope.managedRows = () => codexAgents.rows();
				managedByEndpoint.get(endpoint.id)?.dispose();
				managedByEndpoint.set(endpoint.id, codexAgents);
				codexAgents.onChange((address) => inputListeners.emit(address));
				// The preflight, once per connection (§8.1): "Codex (managed)" is offered only once it passed (§11.1).
				// A read finding it not run while connected asks it too (`HcManagedAgents.offer`).
				client.on('connected', () => void codexAgents.checkPreflight(agentsRoot).catch(() => undefined));
				client.on('disconnected', () => codexAgents.forgetPreflight());
				managedByClient.set(client, codexAgents);
				scope.onDoc((name) => leases.docChanged(name));
				client.on('connected', () => void leases.refresh());
				client.on('disconnected', () => leases.disconnected());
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
				if (!(await loadSpaces(client, scope, retired)) && !retired()) {
					// Not read, and not "no spaces" either (G2): once more shortly,
					// besides the next document event and every redial.
					setTimer(() => {
						if (retired() || client.state === 'disposed') return;
						void loadSpaces(client, scope, retired).catch(() => undefined);
					}, SPACES_RETRY_MS);
				}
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
				// E9: a managed TUI takes keystrokes from a Gjetr tab only while the terminal has input.
				inputGate: (address) => managedByEndpoint.get(endpoint.id)?.terminalInputOpen(address) ?? true,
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
		// The hidden preview moved (§8.1): each connection's bindings are read again under it.
		settingsChanged: () => {
			for (const agents of managedByEndpoint.values()) agents.platformChanged();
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
				() => {
					const scope = host.currentScope();
					return scope ? managedAgentsOf(scope) : null;
				},
			),
		// The agent catalog's probe (issue #125): this machine's binary search
		// on a local runtime, one `machine.exec` over the connection on an SSH
		// one, and hc's templates either way.
		managedCodexIssue,
		// The platform rule, then the published connection's preflight (§11.1).
		managedCodexStartIssue: (runtime) => managedStartIssue(managedCodexIssue(runtime), managedByEndpoint.get(runtime.id)),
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
		// The prompt behind the pane gate, keys, screen and the session bar's
		// pickers (#169, #170), as on herdr; a controlled agent's prompts, Stop,
		// cards, pickers and context breakdown go by protocol instead, and
		// nothing is typed into its terminal from any path (ADR-0021, #216
		// review). Claude's effort default per model comes from its settings on
		// the core's machine.
		controls: (_endpoint, client) => {
			const routing = routingOf(client);
			const viaProtocol = controlledClientOf(client);
			const codex = managedOfClient(client);
			const base = multiplexerControls(HC_WIRE, client, {
				guard: managedGuard(controlledGuard(routing), codex),
				startDefaults: (format) => (format.agent === 'claude' ? hcStartDefaults(client) : undefined),
			});
			return {
				...base,
				// Who has a managed Codex pane's input (spec 0.12.0, §10.1).
				input: managedInputOwnership(codex, inputListeners),
				// A managed Codex pane's prompts, Stop and answers are intents (spec 0.12.0, §10.2).
				prompt: managedPromptSender(controlledPromptSender(base.prompt, protocolPromptSender(viaProtocol), routing), codex),
				// A controlled agent's cards come with its requests (`PaneSnapshot.request`).
				responder: managedResponder(protocolResponder(viaProtocol), codex),
				// The breakdown by `get_context_usage` for a controlled agent; every
				// other pane is sent the format's `/context`.
				// A managed Codex pane's pickers change its thread's settings, and its
				// breakdown is its newest call's usage (§17).
				...managedSettingsControls(
					{
						contextUsage: (paneId) => (isControlled(client, paneId) ? protocolContextUsage(viaProtocol) : null),
						sessionSettings: (format, paneId) =>
							paneId && isControlled(client, paneId)
								? protocolSessionSettings(viaProtocol, hcStartDefaults(client), 'A controlled agent')
								: (base.sessionSettings?.(format) ?? null),
					},
					codex,
				),
			};
		},
		createTabLabels: (connection) => new HcTabLabels(connection.scope),
		// The view switch moves a managed agent's input with it (§11.5, E6).
		paneViewChosen: (endpoint, paneId, view) => {
			void managedByEndpoint.get(endpoint.id)?.take(paneId, view).catch(() => undefined);
		},
		// "Open in terminal" on a managed pane: the input, then its TUI (§10.1).
		openInTerminal: (endpoint, paneId) => managedByEndpoint.get(endpoint.id)?.openTerminal(paneId) ?? Promise.resolve(null),
		// The App Server alone is no terminal to show (§7 rule 2).
		terminalPlaceholder: (endpoint, paneId) => managedByEndpoint.get(endpoint.id)?.terminalPlaceholder(paneId) ?? null,
		// Why the terminal tab's keys do not reach a managed TUI now (E9).
		terminalInputClosed: (endpoint, paneId) => managedByEndpoint.get(endpoint.id)?.terminalInputClosed(paneId) ?? null,
		sessionHookMachine: ({ client }) => hcHookMachine((method, params) => client.request(method, params)),
		dictationHost: ({ endpoint, client }, localVaultPath) => ({
			id: endpoint.id,
			// On another machine, never this one's path: that folder is not there.
			cwd: isRemoteEndpoint(endpoint) ? (runtimeVaultPath(endpoint.runtime, localVaultPath) ?? '') : localVaultPath,
			request: (method, params) => client.request(method, params),
		}),
		statusLines: (connection, context) => {
			if (!connection) return unconnectedStatusLines(context);
			const codex = managedAgentsOf(connection.scope);
			const offer = codex ? codex.offer() : null;
			return withStatusError([...hcStatusLines(connection), ...(offer ? [managedCodexStatusLine(offer)] : [])], context.error);
		},
	};
}

/** What the status lines call managed Codex. */
export const MANAGED_CODEX_STATUS = 'Codex (managed)';

/**
 * The settings' status line for managed Codex on a connection (§8.1, §11.1):
 * offered, with the Codex a start runs, or why not.
 */
export function managedCodexStatusLine(offer: ManagedOffer): StatusLine {
	const why = (reason: string): string => reason.trim().replace(/\.$/, '');
	switch (offer.state) {
		case 'offered':
			return offer.note
				? { text: `${MANAGED_CODEX_STATUS}: offered, Codex ${offer.version} at ${offer.codex}, ${why(offer.note)}.`, warning: true }
				: { text: `${MANAGED_CODEX_STATUS}: offered, Codex ${offer.version} at ${offer.codex}.` };
		case 'refused':
			return { text: `${MANAGED_CODEX_STATUS}: not offered, ${why(offer.reason)}.` };
		case 'checking':
			return { text: `${MANAGED_CODEX_STATUS}: checking Codex on the agent host…` };
		case 'unchecked':
			return { text: `${MANAGED_CODEX_STATUS}: not offered yet, ${PREFLIGHT_NOT_RUN}.` };
		case 'failed':
			return { text: `${MANAGED_CODEX_STATUS}: not offered, ${why(offer.reason)}.`, warning: true };
	}
}

/**
 * `ssh -T <host> <codex> app-server proxy --sock <socket>`: an App Server's
 * socket on the agent's host as plain bytes over ssh's pipes, no shell here
 * and no PTY (spec 0.12.0, §6.3; S3 measured it from a Mac).
 */
/**
 * Why "Codex (managed)" is not on offer for a runtime (§11.1): the platform
 * rule first, then the connection's preflight. A passed preflight is null and
 * must stay null, not fall through to "not run".
 */
export function managedStartIssue(platform: string | null, agents: { startIssue(): string | null } | undefined): string | null {
	if (platform !== null) return platform;
	return agents ? agents.startIssue() : PREFLIGHT_NOT_RUN;
}

export function codexProxyArgv(host: string, codex: string, socket: string): string[] {
	return ['ssh', '-T', ...HC_SSH_OPTIONS, sshHost(host), `exec ${shellQuote(codex)} app-server proxy --sock ${shellQuote(socket)}`];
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
	scope: Pick<HcScope, 'workspaceId' | 'workspaceLabel' | 'method' | 'size' | 'spacesLoaded'> &
		Partial<Pick<HcScope, 'missingBinding' | 'spacesReadError'>>;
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
	if (!scope.spacesLoaded && scope.spacesReadError) {
		lines.push({ text: `Scope: could not read the herdr-app spaces: ${scope.spacesReadError}`, warning: true });
	} else if (!scope.spacesLoaded) {
		lines.push({ text: 'Scope: reading the herdr-app spaces…' });
	} else if (scope.missingBinding) {
		lines.push({ text: `Scope: ${missingSpaceSentence(scope.missingBinding)}`, warning: true });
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
