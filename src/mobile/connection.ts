/**
 * The mobile half's one connection (ADR-0012): the hc client and scope the
 * desktop herdr-core kind uses, over a WebSocket to the relay on the host
 * instead of a child process.
 *
 * One runtime at a time, as on desktop. The client redials on its own with a
 * backoff, which is also what brings the list back after Obsidian was frozen
 * in the background and the socket dropped.
 *
 * Where a process comes from is the relay session's business
 * (`../relay/session.ts`, spec-relay-v2): against a relay with protocol 2
 * the event connection and the terminal link are two pipes on one socket,
 * against an older relay each has a socket of its own, as before.
 */
import { HcClient, type HcClientState, type HcTimers } from '../hc/client';
import type { HcMismatch, HcProcess, HcSpawn } from '../hc/connection';
import { HcScope } from '../hc/scope';
import { HcTerminalLink } from '../hc/terminalLink';
import { loadSpaces, SPACES_REQUEST } from '../hc/spaces';
import type { HcWebSocketConstructor, RelayClose, RelaySessionKeys } from '../hc/webSocketProcess';
import type { PaneState } from '../herdr/scope';
import { base64urlEncode, type RelayCloseKind, type RelayEarly, type RelayHello, type RelayProtocol } from '../relay/protocol';
import { RelaySession } from '../relay/session';
import type { RuntimeConfig } from '../runtimes';
import type { AppServerStreams } from '../codex/appServerStreams';
import type { HcManagedAgents } from '../hc/managedAgents';
import { mobileManagedAgents } from './managedCodex';
import { needsPairing, relayIssueLine, relayRetryDelay, type RelayIssueLine } from './relayState';

/** Timers on the window: the mobile half is view code, with no Node behind it. */
const WINDOW_TIMERS: HcTimers = {
	set: (callback, ms) => window.setTimeout(callback, ms),
	clear: (handle) => window.clearTimeout(handle as number),
};

/** How long a core gets to answer after the app came back before the connection is redialled. */
const RESUME_CHECK_MS = 3000;

export interface MobileConnectionOptions {
	runtime: Readonly<RuntimeConfig>;
	/** The paired relay's WebSocket URL, as the pairing link gave it. */
	url: string;
	vaultName: string;
	/** Something a view shows has changed: state, error or rows. */
	onChange: () => void;
	/**
	 * The paired relay's keys and the host's name for messages. There is no
	 * unpaired connection: a device without keys does not dial (spec section 6).
	 */
	relay: { keys: RelaySessionKeys; hostLabel: string };
	/** A close only a new pairing can answer (4001, 4002, 4003), from any socket of this connection. */
	onPairingLost?: (kind: RelayCloseKind) => void;
	/** The relay answered a handshake. */
	onRelayHello?: (hello: RelayHello) => void;
	/** "Pair again" was asked for, in the sheet or a session tab. */
	pairAgain?: () => void;
	/** The core speaks another generation: said once, and the connection goes on (ADR-0005). */
	onMismatch?: (mismatch: HcMismatch) => void;
	/**
	 * The protocol this relay spoke when it was last heard from, when that is
	 * known (its stored version says). With 2, the terminal link waits for
	 * the phone's one socket even before the first handshake.
	 */
	relayProtocol?: RelayProtocol | null;
	/** What rides in message 1 of the next dial under protocol 2 (spec-relay-v2, 4.1); null for nothing. */
	early?: () => RelayEarly | null;
	/** Where the last `ts` of a message 1 is kept across restarts. */
	relayTs?: { get(): number; set(value: number): void };
	/** The global `WebSocket` and the window's timers unless a test says otherwise. */
	WebSocketImpl?: HcWebSocketConstructor;
	timers?: HcTimers;
	/**
	 * Managed Codex (spec 0.12.0, §13.3): streams to a managed agent's App
	 * Server through the relay, given this connection. Left out, or null,
	 * the transport carries none, and a managed agent is its TUI's terminal.
	 */
	appServerStreams?: (connection: MobileConnection) => AppServerStreams | null;
	/** This vault's Gjetr client id on this device, in a managed agent's messages; empty where none. */
	clientId?: string;
	/** The plugin's version, for what Codex's App Server is told it is. */
	clientVersion?: string;
	/** Overrides for managed Codex, in tests. */
	managed?: Pick<Parameters<typeof mobileManagedAgents>[0], 'agentOptions' | 'sleep' | 'now' | 'newBindingId'>;
}

/**
 * The terminal tabs' transport: one relay socket, its own beside the event
 * connection's, that every session tab attaches on (ADR-0020), so a tab
 * shown again costs an attach, not a WebSocket and relay handshake.
 */
export interface RelayTransport {
	/** For labels only: the relay's URL. */
	url: string;
	spawn: HcSpawn;
	/** The terminal link over {@link spawn}: every tab's attach is a channel on it. */
	link?: HcTerminalLink;
	/** The host's name, for messages. */
	hostLabel: string;
	/** How this transport's last socket was closed by the relay; null before one was. */
	lastClose(): RelayCloseKind | null;
}

/** A process that ends at once with `error`, after the caller has listened. */
function refusedProcess(error: Error): HcProcess {
	const exits: ((exit: { code: number | null; signal: string | null; error?: Error }) => void)[] = [];
	void Promise.resolve().then(() => {
		for (const handler of exits) handler({ code: null, signal: null, error });
	});
	return {
		write: () => undefined,
		end: () => undefined,
		kill: () => undefined,
		onStdout: () => undefined,
		onStderr: () => undefined,
		onExit: (handler) => {
			exits.push(handler);
		},
	};
}

export class MobileConnection {
	/** The event connection's client: requests ride on it too (`client.request`). */
	readonly client: HcClient;
	/** The scoped agents, and every terminal on the core (`scope.terminal`). */
	readonly scope: HcScope;
	private disposed = false;
	private connectedOnceValue = false;
	/** What goes with the connection, said once on {@link dispose}. */
	private readonly disposers = new Set<() => void>();
	/** The event connection's last close not yet read by the retry policy. */
	private pendingClose: RelayCloseKind | null = null;
	/** The close before it, with no session in between (4020 and 4400 look at it). */
	private previousClose: RelayCloseKind | null = null;
	/** The last close of any socket since the last session came up; null while up. */
	private lastCloseKind: RelayCloseKind | null = null;
	private helloValue: RelayHello | null = null;
	private terminalTransport: RelayTransport | null = null;
	/**
	 * The phone's session with the relay: what hands out the processes, and,
	 * under protocol 2, the mux with the early answers, the tails and the
	 * file requests (`relaySession.mux`, `onMux`, `onLegacy`, `onReplaced`).
	 */
	readonly relaySession: RelaySession;
	/** This connection's managed Codex agents (spec 0.12.0, §13.3), registered on its scope. */
	readonly managed: HcManagedAgents;

	constructor(private readonly options: MobileConnectionOptions) {
		const { runtime } = options;
		this.relaySession = new RelaySession({
			url: options.url,
			keys: options.relay.keys,
			WebSocketImpl: options.WebSocketImpl,
			expect: options.relayProtocol ?? null,
			...(options.early ? { early: options.early } : {}),
			...(options.relayTs ? { ts: options.relayTs } : {}),
			onHello: (hello) => {
				this.helloValue = hello;
				this.options.onRelayHello?.(hello);
			},
		});
		this.client = new HcClient({
			// The relay runs `hc connect` itself; this only names the transport.
			argv: ['relay', options.url],
			spawn: () => this.dial(true),
			timers: options.timers ?? WINDOW_TIMERS,
			// The prime's document goes with the subscribe, behind the `hello`.
			primeRequests: [SPACES_REQUEST],
			...(options.onMismatch ? { onMismatch: options.onMismatch } : {}),
			retryDelay: (backoff) => {
				const kind = this.pendingClose;
				this.pendingClose = null;
				const delay = relayRetryDelay(kind, backoff, this.previousClose);
				this.previousClose = kind;
				return delay;
			},
		});
		this.scope = new HcScope({
			space: runtime.workspace,
			// There is no vault path on this device that the host would know;
			// the cwd rule runs on the vault's path on the host.
			vaultPath: runtime.remoteVaultPath,
			vaultName: options.vaultName,
			remoteVaultPath: runtime.remoteVaultPath,
		});
		let streams: AppServerStreams | null | undefined;
		const managed = mobileManagedAgents({
			client: this.client,
			scope: this.scope,
			endpointId: runtime.id,
			clientId: options.clientId ?? '',
			clientVersion: options.clientVersion ?? '0.0.0',
			// Made on first use, once this connection exists to be given.
			streams: () => (streams === undefined ? (streams = options.appServerStreams?.(this) ?? null) : streams),
			preflightCwd: () => runtime.remoteVaultPath,
			changed: () => {
				if (!this.disposed) options.onChange();
			},
			...options.managed,
		});
		this.managed = managed.agents;
		this.disposers.add(managed.dispose);
	}

	get runtime(): Readonly<RuntimeConfig> {
		return this.options.runtime;
	}

	/**
	 * Which host this connection reaches: the runtime and the relay's key.
	 * The runtime's id alone does not say it: without synced settings every
	 * relay a phone pairs with is `device-relay`, and replacing one with
	 * another keeps the id. Session tabs and queued prompts are kept under it.
	 */
	get hostId(): string {
		return `${this.options.runtime.id}#${base64urlEncode(this.options.relay.keys.relayKey)}`;
	}

	/** The relay's URL, for labels. */
	get url(): string {
		return this.options.url;
	}

	/** The relay's answer to the last handshake; null before one. */
	get relayHello(): RelayHello | null {
		return this.helloValue;
	}

	/**
	 * The terminal tabs' dial on this connection's relay and keys, and the
	 * link over it, made once and closed with the connection.
	 */
	transport(): RelayTransport {
		if (this.terminalTransport) return this.terminalTransport;
		let last: RelayCloseKind | null = null;
		const spawn: HcSpawn = () => {
			last = null;
			return this.dial(false, (kind) => {
				last = kind;
			});
		};
		const timers = this.options.timers ?? WINDOW_TIMERS;
		const link = new HcTerminalLink({
			// The relay runs `hc connect` itself; this only names the transport.
			argv: ['relay', this.options.url],
			spawn,
			timers: { setTimeout: (callback, ms) => timers.set(callback, ms), clearTimeout: (handle) => timers.clear(handle) },
		});
		this.disposers.add(() => link.dispose());
		this.terminalTransport = {
			url: this.options.url,
			hostLabel: this.options.relay.hostLabel,
			spawn,
			link,
			lastClose: () => last,
		};
		return this.terminalTransport;
	}

	/**
	 * What the relay's last close means for the person holding the phone, when
	 * it needs words of its own: not paired, revoked, hc missing, too many
	 * sessions, a protocol error that stopped the redial. Null while connected.
	 */
	get relayIssue(): RelayIssueLine | null {
		if (this.client.state === 'connected') return null;
		return relayIssueLine(this.lastCloseKind, this.options.relay.hostLabel, this.client.stopped);
	}

	/** "Reconnect": at once, even after the redial stopped (4400 twice). */
	reconnect(): void {
		if (this.disposed) return;
		if (this.client.stopped) {
			// Not for a refused key: that needs a new pairing, not another try.
			if (needsPairing(this.lastCloseKind)) return;
			this.client.redial();
		} else {
			this.resumed();
		}
	}

	/** "Pair again". */
	pairAgain(): void {
		this.options.pairAgain?.();
	}

	private dial(events: boolean, onClosed?: (kind: RelayCloseKind) => void): HcProcess {
		const relay = this.options.relay;
		// A key the relay refused is not offered again until the phone pairs anew.
		if (needsPairing(this.lastCloseKind)) {
			return refusedProcess(new Error(relayIssueLine(this.lastCloseKind, relay.hostLabel, true)?.text ?? 'not paired'));
		}
		// The event connection is the session's primary process: its dial finds out what the relay speaks.
		return this.relaySession.spawn(events, (close) => {
			if (!close.byUs) onClosed?.(close.kind);
			this.closed(close, events);
		});
	}

	private closed(close: RelayClose, events: boolean): void {
		if (this.disposed || close.byUs) return;
		if (close.kind === 'protocol-error') console.warn(`Gjetr: relay protocol error (${close.code ?? '-'}): ${close.reason}`);
		if (events) this.pendingClose = close.kind;
		if (close.kind !== 'normal') this.lastCloseKind = close.kind;
		if (needsPairing(close.kind)) this.options.onPairingLost?.(close.kind);
		this.options.onChange();
	}

	get state(): HcClientState {
		return this.client.state;
	}

	get error(): Error | null {
		return this.client.lastError;
	}

	/** Whether this connection was ever up, so that a drop is a reconnect. */
	get connectedOnce(): boolean {
		return this.connectedOnceValue;
	}

	/** What the list is scoped to, once resolved: the space's name, or the folder. */
	get scopeLabel(): string | null {
		return this.scope.workspaceLabel;
	}

	agents(): PaneState[] {
		return this.scope.list();
	}

	start(): void {
		const { client, scope } = this;
		const changed = (): void => {
			if (!this.disposed) this.options.onChange();
		};
		const spaces = (): void => {
			void loadSpaces(client, scope, () => this.disposed)
				.catch(() => undefined)
				.then(changed);
		};
		client.on('connected', () => {
			// What a controlled agent's start reads (ADR-0021); a redial may reach an updated core.
			scope.coreVersion = client.hello?.version || null;
			this.connectedOnceValue = true;
			this.previousClose = null;
			this.lastCloseKind = null;
			spaces();
			changed();
		});
		// The client says it dropped before it moves to `reconnecting`: what
		// reads the state hears of it once the move has been made.
		client.on('disconnected', () => void Promise.resolve().then(changed));
		client.on('snapshot', (seq, terminals) => {
			scope.reset(seq, terminals);
			changed();
		});
		client.on('event', (event) => {
			scope.ingest(event);
			changed();
		});
		// herdr-app wrote its document: spaces or tab names may have moved.
		scope.onDocChanged(spaces);
		client.subscribe();
		changed();
	}

	/**
	 * The app is back in front, or the network is back. The system froze the
	 * app in between, so the socket may be dead without having said so, and a
	 * redial may be waiting on a long backoff: check the one, cut the other.
	 */
	resumed(): void {
		if (this.disposed) return;
		this.client.retryNow();
		void this.client.checkAlive(RESUME_CHECK_MS);
		void this.terminalTransport?.link?.checkAlive(RESUME_CHECK_MS);
	}

	/** Calls `listener` once, when the connection is disposed (replaced, or the plugin unloads). */
	onDispose(listener: () => void): void {
		if (this.disposed) listener();
		else this.disposers.add(listener);
	}

	dispose(): void {
		this.disposed = true;
		this.client.dispose();
		for (const listener of [...this.disposers]) listener();
		this.disposers.clear();
		// After what rode on it has closed its own processes.
		this.relaySession.dispose();
	}
}
