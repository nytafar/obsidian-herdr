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
import { HcScope } from '../hc/scope';
import { loadSpaces } from '../hc/spaces';
import { webSocketHcSpawn } from '../hc/webSocketProcess';
import type { PaneState } from '../herdr/scope';
import type { RuntimeConfig } from '../runtimes';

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

	constructor(private readonly options: MobileConnectionOptions) {
		const { runtime } = options;
		this.client = new HcClient({
			// The relay runs `hc connect` itself; this only names the transport.
			argv: ['relay', options.url],
			spawn: webSocketHcSpawn(options.url),
			timers: WINDOW_TIMERS,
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

	/** The relay's URL, for a surface that needs a connection of its own (a terminal attach is one per tab). */
	get url(): string {
		return this.options.url;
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
