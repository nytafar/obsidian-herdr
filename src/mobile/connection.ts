/**
 * The mobile half's one connection (ADR-0012): the hc client and scope the
 * desktop herdr-core kind uses, over a WebSocket to the relay on the host
 * instead of a child process.
 *
 * One runtime at a time, as on desktop. The client redials on its own with a
 * backoff, which is also what brings the list back after Obsidian was frozen
 * in the background and the socket dropped.
 */
import { HcClient, type HcClientState, type HcTimers } from '../hc/client';
import type { HcProcess, HcSpawn } from '../hc/connection';
import { HcScope } from '../hc/scope';
import { loadSpaces } from '../hc/spaces';
import {
	webSocketHcProcess,
	type HcWebSocketConstructor,
	type RelayClose,
	type RelaySessionKeys,
} from '../hc/webSocketProcess';
import type { PaneState } from '../herdr/scope';
import type { RelayCloseKind, RelayHello } from '../relay/protocol';
import type { RuntimeConfig } from '../runtimes';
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
	/** The relay's WebSocket URL, already normalised (`relayUrl`). */
	url: string;
	vaultName: string;
	/** Something a view shows has changed: state, error or rows. */
	onChange: () => void;
	/**
	 * The paired relay's keys and the host's name for messages; null or absent
	 * is plain mode, the unpaired `websocat` trial (spec section 6).
	 */
	relay?: { keys: RelaySessionKeys; hostLabel: string } | null;
	/** A close only a new pairing can answer (4001, 4002, 4003), from any socket of this connection. */
	onPairingLost?: (kind: RelayCloseKind) => void;
	/** The relay answered a handshake. */
	onRelayHello?: (hello: RelayHello) => void;
	/** "Pair again" was asked for, in the sheet or a session tab. */
	pairAgain?: () => void;
	/** The global `WebSocket` and the window's timers unless a test says otherwise. */
	WebSocketImpl?: HcWebSocketConstructor;
	timers?: HcTimers;
}

/** A transport for a surface that needs a connection of its own (a terminal attach is one per tab). */
export interface RelayTransport {
	/** For labels only: the relay's URL. */
	url: string;
	spawn: HcSpawn;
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

	constructor(private readonly options: MobileConnectionOptions) {
		const { runtime } = options;
		this.client = new HcClient({
			// The relay runs `hc connect` itself; this only names the transport.
			argv: ['relay', options.url],
			spawn: () => this.dial(true),
			timers: options.timers ?? WINDOW_TIMERS,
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
	}

	get runtime(): Readonly<RuntimeConfig> {
		return this.options.runtime;
	}

	/** The relay's URL, for labels. */
	get url(): string {
		return this.options.url;
	}

	/** Whether this connection runs the Noise handshake with paired keys; false in plain mode. */
	get paired(): boolean {
		return Boolean(this.options.relay);
	}

	/** The relay's answer to the last handshake; null before one, and in plain mode. */
	get relayHello(): RelayHello | null {
		return this.helloValue;
	}

	/** A dial of its own on this connection's relay and keys, for a terminal tab. */
	transport(): RelayTransport {
		return { url: this.options.url, spawn: () => this.dial(false) };
	}

	/**
	 * What the relay's last close means for the person holding the phone, when
	 * it needs words of its own: not paired, revoked, hc missing, too many
	 * sessions, a protocol error that stopped the redial. Null while connected.
	 */
	get relayIssue(): RelayIssueLine | null {
		if (this.client.state === 'connected') return null;
		return relayIssueLine(this.lastCloseKind, this.options.relay?.hostLabel ?? '', this.client.stopped);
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

	private dial(events: boolean): HcProcess {
		const relay = this.options.relay;
		// A key the relay refused is not offered again until the phone pairs anew.
		if (relay && needsPairing(this.lastCloseKind)) {
			return refusedProcess(new Error(relayIssueLine(this.lastCloseKind, relay.hostLabel, true)?.text ?? 'not paired'));
		}
		return webSocketHcProcess(this.options.url, {
			WebSocketImpl: this.options.WebSocketImpl,
			keys: relay?.keys ?? null,
			onClose: (close) => this.closed(close, events),
			onHello: (hello) => {
				this.helloValue = hello;
				this.options.onRelayHello?.(hello);
			},
		});
	}

	private closed(close: RelayClose, events: boolean): void {
		if (this.disposed || close.byUs) return;
		if (close.kind === 'protocol-error') console.warn(`Gjetr: relay protocol error (${close.code ?? '-'}): ${close.reason}`);
		if (events) this.pendingClose = close.kind;
		if (close.kind !== 'normal') this.lastCloseKind = close.kind;
		if (this.options.relay && needsPairing(close.kind)) {
			this.options.onPairingLost?.(close.kind);
		}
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
	}
}
