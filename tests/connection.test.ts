/**
 * Orchestration tests for the connection coordinator (issue #57). The
 * scenarios come from `docs/reviews/2026-09-06/lifecycle-repros.mjs`, which
 * asserted the defects; here they assert the fixed behaviour. Discovery, the
 * tunnel, the client and the scope are all fakes with deferred promises so the
 * tests decide in which order asynchronous steps complete.
 */
import { describe, expect, it } from 'vitest';
import type { DiscoveryResult } from '../src/herdr/binary';
import type { HerdrEvent } from '../src/herdr/client';
import type { SessionSnapshot } from '../src/herdr/types.gen';
import {
	ConnectionCoordinator,
	EndpointSessions,
	endpointLabel,
	endpointOf,
	isRemoteEndpoint,
	LOCAL_ENDPOINT_ID,
	resolveEndpoint,
	type ConnectionClient,
	type ConnectionDeps,
	type ConnectionDriver,
	type ConnectionScope,
	type ConnectionTunnel,
} from '../src/connection';
import { primeHerdrScope, startHerdrStream } from '../src/herdr/connect';
import type { PaneState, ScopeEventMap } from '../src/herdr/scope';
import {
	defaultLocalRuntime,
	legacySshRuntimeId,
	type RuntimeConfig,
} from '../src/runtimes';

/** The remote runtime a pre-registry remote profile migrates to. */
const XL: RuntimeConfig = {
	id: 'ssh:lasse@xl:~/.config/herdr/herdr.sock',
	name: 'xl',
	kind: 'herdr',
	target: 'ssh',
	host: 'lasse@xl',
	binary: '/home/lasse/.local/bin/herdr',
	socketPath: '~/.config/herdr/herdr.sock',
	remoteVaultPath: '/home/lasse/hvelv',
	workspace: '',
};

interface Deferred<T> {
	promise: Promise<T>;
	resolve: (value: T) => void;
	reject: (error: Error) => void;
}

function deferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

/** Lets every microtask queued so far run. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

const DISCOVERY: DiscoveryResult = {
	binary: { path: '/fake/herdr', source: 'setting' },
	status: null,
	identity: null,
	socketPath: '/fake/api.sock',
	error: null,
};

const EMPTY_SNAPSHOT: SessionSnapshot = {
	workspaces: [],
	panes: [],
	agents: [],
	layouts: [],
	tabs: [],
	protocol: 22,
	version: '0.8.2',
};

class FakeClient implements ConnectionClient {
	disposed = false;
	subscribed = 0;
	socketPath: string;
	readonly handlers = new Map<string, ((...args: never) => void)[]>();
	/** Deferred answers to `ping`, `snapshot`; resolved by the test. */
	readonly pings: Deferred<unknown>[] = [];
	readonly snapshots: Deferred<SessionSnapshot | null>[] = [];

	constructor(socketPath: string) {
		this.socketPath = socketPath;
	}

	ping(): Promise<unknown> {
		const d = deferred<unknown>();
		this.pings.push(d);
		return d.promise;
	}

	snapshot(): Promise<SessionSnapshot | null> {
		const d = deferred<SessionSnapshot | null>();
		this.snapshots.push(d);
		return d.promise;
	}

	listAgents = () => Promise.resolve([]);
	listWorkspaces = () => Promise.resolve([]);
	listPanes = () => Promise.resolve([]);

	subscribe(): void {
		this.subscribed++;
	}

	isUnsupported(): boolean {
		return false;
	}

	request<T>(): Promise<T> {
		return Promise.reject(new Error('not used'));
	}

	on(type: string, handler: (...args: never) => void): void {
		const list = this.handlers.get(type) ?? [];
		list.push(handler);
		this.handlers.set(type, list);
	}

	emit(type: string, ...args: unknown[]): void {
		for (const handler of this.handlers.get(type) ?? []) (handler as (...rest: unknown[]) => void)(...args);
	}

	setSocketPath(path: string): void {
		this.socketPath = path;
	}

	dispose(): void {
		this.disposed = true;
	}
}

class FakeScope implements ConnectionScope {
	readonly missingBinding = null;
	primed = 0;
	endpointId = '';
	/** The remote vault path of the endpoint the scope was built for. */
	vaultPath = '';
	ingested: HerdrEvent[] = [];
	setAgentNames(): void {}
	prime(): void {
		this.primed++;
	}
	ingest(event: HerdrEvent): void {
		this.ingested.push(event);
	}
	readonly workspaceId = null;
	readonly workspaceLabel = null;
	readonly method = 'none' as const;
	readonly size = 0;
	list(): PaneState[] {
		return [];
	}
	get(): PaneState | undefined {
		return undefined;
	}
	on<K extends keyof ScopeEventMap>(_type: K, _handler: (...args: ScopeEventMap[K]) => void): () => void {
		return () => undefined;
	}
	forget(): void {}
	refresh(): Promise<void> {
		return Promise.resolve();
	}
	agentNames(): Set<string> {
		return new Set();
	}
}

class FakeTunnel implements ConnectionTunnel {
	stopped = false;
	readonly started = deferred<string>();
	constructor(readonly onSocket: (path: string) => void) {}
	start(): Promise<string> {
		return this.started.promise;
	}
	stop(): Promise<void> {
		this.stopped = true;
		return Promise.resolve();
	}
}

function harness(
	options: {
		remote?: boolean;
		tunnelThrows?: boolean;
		unavailable?: string;
		prepare?: ConnectionDeps['prepare'];
	} = {},
) {
	const discoveries: Deferred<DiscoveryResult>[] = [];
	const clients: FakeClient[] = [];
	const scopes: FakeScope[] = [];
	const tunnels: FakeTunnel[] = [];
	const notices: string[] = [];
	const errors: (string | null)[] = [];
	let replaced = 0;
	let primed = 0;
	// The herdr kind's driver, with fakes for what it builds: a local runtime
	// needs the local binary and opens the discovered socket, an SSH one
	// forwards it and needs nothing local.
	const driver: ConnectionDriver<FakeClient, FakeScope, FakeTunnel> = {
		discover: () => {
			const d = deferred<DiscoveryResult>();
			discoveries.push(d);
			return d.promise;
		},
		discoveryIssue: (endpoint, discovery) =>
			isRemoteEndpoint(endpoint) || discovery.binary
				? null
				: (discovery.error ?? 'herdr binary not found'),
		createTunnel: (endpoint, onSocket) => {
			if (!isRemoteEndpoint(endpoint)) return null;
			if (options.tunnelThrows) throw new Error('the runtime has no SSH host');
			const tunnel = new FakeTunnel(onSocket);
			tunnels.push(tunnel);
			return tunnel;
		},
		createClient: (socketPath) => {
			const client = new FakeClient(socketPath);
			clients.push(client);
			return client;
		},
		createScope: (endpoint) => {
			const scope = new FakeScope();
			scope.endpointId = endpoint.id;
			scope.vaultPath = endpoint.runtime.remoteVaultPath;
			scopes.push(scope);
			return scope;
		},
		prime: (client, scope, retired) => primeHerdrScope(client, scope, retired),
		start: (client, scope) =>
			startHerdrStream(client, scope, { subscriptions: [{ kind: 'pane.updated' } as never] }),
	};
	const deps: ConnectionDeps<FakeClient, FakeScope, FakeTunnel> = {
		endpoint: () => endpointOf(options.remote ? XL : defaultLocalRuntime()),
		...(options.prepare ? { prepare: options.prepare } : {}),
		driver: () => (options.unavailable ? { unavailable: options.unavailable } : driver),
		notice: (message) => notices.push(message),
		errorChanged: (message) => errors.push(message),
		onReplaced: () => {
			replaced++;
		},
		onPrimed: () => {
			primed++;
		},
	};
	const coordinator = new ConnectionCoordinator(deps);
	return {
		coordinator,
		discoveries,
		clients,
		scopes,
		tunnels,
		notices,
		errors,
		replaced: () => replaced,
		primed: () => primed,
	};
}

/** Runs a connect through to a subscribed client. */
async function connected(h: ReturnType<typeof harness>): Promise<FakeClient> {
	const connecting = h.coordinator.connect();
	await settle();
	h.discoveries.at(-1)?.resolve(DISCOVERY);
	await settle();
	const client = h.clients.at(-1);
	if (!client) throw new Error('no client created');
	client.pings.at(-1)?.resolve({ type: 'pong' });
	await connecting;
	return client;
}

describe('ConnectionCoordinator: a plain connect', () => {
	it('publishes the client and scope, pings, subscribes and announces once', async () => {
		const h = harness();
		const client = await connected(h);
		expect(h.coordinator.current?.client).toBe(client);
		expect(h.coordinator.current?.scope).toBe(h.scopes[0]);
		expect(h.coordinator.discovery).toBe(DISCOVERY);
		expect(client.subscribed).toBe(1);
		expect(h.replaced()).toBe(1);
		expect(h.notices).toEqual([]);
	});

	it('fails an unavailable kind at once, discovering and creating nothing', async () => {
		const h = harness({ unavailable: 'herdr-core runtimes are not available yet' });
		await h.coordinator.connect();
		expect(h.discoveries).toHaveLength(0);
		expect(h.clients).toHaveLength(0);
		expect(h.tunnels).toHaveLength(0);
		expect(h.coordinator.current).toBeNull();
		expect(h.coordinator.discovery).toBeNull();
		expect(h.notices).toEqual(['Gjetr: herdr-core runtimes are not available yet']);
		expect(h.errors.at(-1)).toBe('herdr-core runtimes are not available yet');
	});

	it('reports a missing local binary without creating anything', async () => {
		const h = harness();
		const connecting = h.coordinator.connect();
		await settle();
		h.discoveries[0]?.resolve({ ...DISCOVERY, binary: null, error: 'herdr not on PATH' });
		await connecting;
		expect(h.clients).toHaveLength(0);
		expect(h.coordinator.current).toBeNull();
		expect(h.notices).toEqual(['Gjetr: herdr not on PATH']);
		expect(h.errors.at(-1)).toBe('herdr not on PATH');
	});

	it('keeps the client published when ping fails, and reports the error', async () => {
		const h = harness();
		const connecting = h.coordinator.connect();
		await settle();
		h.discoveries[0]?.resolve(DISCOVERY);
		await settle();
		h.clients[0]?.pings[0]?.reject(new Error('cannot reach herdr'));
		await connecting;
		expect(h.coordinator.current?.client).toBe(h.clients[0]);
		expect(h.clients[0]?.subscribed).toBe(0);
		expect(h.errors.at(-1)).toBe('cannot reach herdr');
		expect(h.notices).toEqual(['Gjetr: cannot reach herdr']);
	});

	it('routes events from the stream into the scope of the same connection', async () => {
		const h = harness();
		const client = await connected(h);
		const event: HerdrEvent = { event: 'pane_updated', data: {} };
		client.emit('*', event);
		expect(h.scopes[0]?.ingested).toEqual([event]);
	});
});

describe('ConnectionCoordinator: preparing the endpoint (issue #124)', () => {
	it('builds the client and scope from the prepared endpoint, and publishes it', async () => {
		const h = harness({
			remote: true,
			prepare: (endpoint) => Promise.resolve(endpointOf({ ...endpoint.runtime, remoteVaultPath: '/Users/lasse/Vaults/hvelv' })),
		});
		const connecting = h.coordinator.connect();
		await settle();
		h.discoveries[0]?.resolve(DISCOVERY);
		await settle();
		h.tunnels[0]?.started.resolve('/tmp/fwd.sock');
		await settle();
		h.clients[0]?.pings[0]?.resolve({ type: 'pong' });
		await connecting;
		expect(h.scopes[0]?.vaultPath).toBe('/Users/lasse/Vaults/hvelv');
		expect(h.coordinator.current?.endpoint.runtime.remoteVaultPath).toBe('/Users/lasse/Vaults/hvelv');
	});

	it('waits for the search before building anything, while discovery and the tunnel go ahead', async () => {
		const search = deferred<ReturnType<typeof endpointOf>>();
		const h = harness({ remote: true, prepare: () => search.promise });
		const connecting = h.coordinator.connect();
		await settle();
		h.discoveries[0]?.resolve(DISCOVERY);
		await settle();
		expect(h.tunnels).toHaveLength(1);
		h.tunnels[0]?.started.resolve('/tmp/fwd.sock');
		await settle();
		expect(h.clients).toHaveLength(0);
		search.resolve(endpointOf(XL));
		await settle();
		h.clients[0]?.pings[0]?.resolve({ type: 'pong' });
		await connecting;
		expect(h.scopes[0]?.vaultPath).toBe(XL.remoteVaultPath);
	});

	it('keeps the endpoint as read when preparing throws', async () => {
		const h = harness({ remote: true, prepare: () => Promise.reject(new Error('boom')) });
		const connecting = h.coordinator.connect();
		await settle();
		h.discoveries[0]?.resolve(DISCOVERY);
		await settle();
		h.tunnels[0]?.started.resolve('/tmp/fwd.sock');
		await settle();
		h.clients[0]?.pings[0]?.resolve({ type: 'pong' });
		await connecting;
		expect(h.scopes[0]?.vaultPath).toBe(XL.remoteVaultPath);
		expect(h.notices).toEqual([]);
	});

	it('builds nothing when the attempt was disposed while the search ran', async () => {
		const search = deferred<ReturnType<typeof endpointOf>>();
		const h = harness({ remote: true, prepare: () => search.promise });
		const connecting = h.coordinator.connect();
		await settle();
		h.discoveries[0]?.resolve(DISCOVERY);
		await settle();
		h.tunnels[0]?.started.resolve('/tmp/fwd.sock');
		await settle();
		h.coordinator.dispose();
		search.resolve(endpointOf(XL));
		await connecting;
		expect(h.clients).toHaveLength(0);
		expect(h.tunnels[0]?.stopped).toBe(true);
	});
});

describe('ConnectionCoordinator: dispose during an attempt', () => {
	it('never publishes when discovery resolves after dispose', async () => {
		const h = harness();
		const connecting = h.coordinator.connect();
		h.coordinator.dispose();
		await settle();
		h.discoveries[0]?.resolve(DISCOVERY);
		await connecting;
		expect(h.clients).toHaveLength(0);
		expect(h.scopes).toHaveLength(0);
		expect(h.coordinator.current).toBeNull();
		expect(h.coordinator.discovery).toBeNull();
		expect(h.notices).toEqual([]);
	});

	it('disposes a client whose ping answers after dispose, and never subscribes', async () => {
		const h = harness();
		const connecting = h.coordinator.connect();
		await settle();
		h.discoveries[0]?.resolve(DISCOVERY);
		await settle();
		const client = h.clients[0];
		expect(h.coordinator.current?.client).toBe(client);
		h.coordinator.dispose();
		expect(client?.disposed).toBe(true);
		expect(h.coordinator.current).toBeNull();
		client?.pings[0]?.resolve({ type: 'pong' });
		await connecting;
		expect(client?.subscribed).toBe(0);
	});

	it('stops a tunnel that comes up after dispose and creates no client', async () => {
		const h = harness({ remote: true });
		const connecting = h.coordinator.connect();
		await settle();
		h.discoveries[0]?.resolve({ ...DISCOVERY, binary: null });
		await settle();
		const tunnel = h.tunnels[0];
		expect(tunnel).toBeDefined();
		h.coordinator.dispose();
		tunnel?.started.resolve('/tmp/forward.sock');
		await connecting;
		expect(tunnel?.stopped).toBe(true);
		expect(h.clients).toHaveLength(0);
	});

	it('refuses to connect once disposed', async () => {
		const h = harness();
		h.coordinator.dispose();
		await h.coordinator.connect();
		expect(h.discoveries).toHaveLength(0);
	});

	it('announces the disconnected state to views when the connection is retired', async () => {
		const h = harness();
		await connected(h);
		expect(h.replaced()).toBe(1);
		h.coordinator.dispose();
		expect(h.replaced()).toBe(2);
		expect(h.coordinator.current).toBeNull();
	});
});

describe('ConnectionCoordinator: overlapping attempts', () => {
	it('keeps only the newest client when the older discovery finishes last', async () => {
		const h = harness();
		const first = h.coordinator.connect();
		await settle();
		const second = h.coordinator.connect();
		await settle();
		expect(h.discoveries).toHaveLength(2);
		const [oldDiscovery, newDiscovery] = h.discoveries;
		newDiscovery?.resolve(DISCOVERY);
		await settle();
		const newClient = h.clients[0];
		newClient?.pings[0]?.resolve({ type: 'pong' });
		await second;
		expect(h.coordinator.current?.client).toBe(newClient);

		oldDiscovery?.resolve(DISCOVERY);
		await first;
		expect(h.clients).toHaveLength(1);
		expect(h.coordinator.current?.client).toBe(newClient);
		expect(newClient?.disposed).toBe(false);
		expect(h.coordinator.discovery).toBe(DISCOVERY);
	});

	it('retires an older client that was already published when a newer attempt starts', async () => {
		const h = harness();
		const first = h.coordinator.connect();
		await settle();
		h.discoveries[0]?.resolve(DISCOVERY);
		await settle();
		const oldClient = h.clients[0];
		expect(h.coordinator.current?.client).toBe(oldClient);

		const second = h.coordinator.connect();
		expect(oldClient?.disposed).toBe(true);
		expect(h.coordinator.current).toBeNull();
		await settle();
		h.discoveries[1]?.resolve(DISCOVERY);
		await settle();
		const newClient = h.clients[1];
		newClient?.pings[0]?.resolve({ type: 'pong' });
		await second;
		// The old ping answering late must not subscribe or re-publish.
		oldClient?.pings[0]?.resolve({ type: 'pong' });
		await first;
		expect(oldClient?.subscribed).toBe(0);
		expect(newClient?.subscribed).toBe(1);
		expect(h.coordinator.current?.client).toBe(newClient);
	});

	it('stops a tunnel started by a superseded attempt', async () => {
		const h = harness({ remote: true });
		const first = h.coordinator.connect();
		await settle();
		h.discoveries[0]?.resolve({ ...DISCOVERY, binary: null });
		await settle();
		const oldTunnel = h.tunnels[0];
		const second = h.coordinator.connect();
		await settle();
		h.discoveries[1]?.resolve({ ...DISCOVERY, binary: null });
		await settle();
		const newTunnel = h.tunnels[1];
		newTunnel?.started.resolve('/tmp/new.sock');
		await settle();
		h.clients[0]?.pings[0]?.resolve({ type: 'pong' });
		await second;
		oldTunnel?.started.resolve('/tmp/old.sock');
		await first;
		expect(oldTunnel?.stopped).toBe(true);
		expect(newTunnel?.stopped).toBe(false);
		expect(h.clients).toHaveLength(1);
		expect(h.clients[0]?.socketPath).toBe('/tmp/new.sock');
		expect(h.coordinator.current?.tunnel).toBe(newTunnel);
	});

	it('waits for the previous tunnel to stop before discovering again', async () => {
		const h = harness({ remote: true });
		const first = h.coordinator.connect();
		await settle();
		h.discoveries[0]?.resolve({ ...DISCOVERY, binary: null });
		await settle();
		const tunnel = h.tunnels[0];
		let released!: () => void;
		if (tunnel) {
			tunnel.stop = () => {
				tunnel.stopped = true;
				return new Promise<void>((resolve) => {
					released = resolve;
				});
			};
		}
		tunnel?.started.resolve('/tmp/old.sock');
		await settle();
		h.clients[0]?.pings[0]?.resolve({ type: 'pong' });
		await first;

		const second = h.coordinator.connect();
		await settle();
		expect(tunnel?.stopped).toBe(true);
		expect(h.discoveries).toHaveLength(1);
		released();
		await settle();
		expect(h.discoveries).toHaveLength(2);
		// Discovery of the second attempt is never answered: it must not hold
		// dispose up, and dispose must not wait for it.
		h.coordinator.dispose();
		h.discoveries[1]?.resolve(DISCOVERY);
		await second;
		expect(h.clients).toHaveLength(1);
	});

	it('reports a tunnel that cannot be built and leaves nothing behind', async () => {
		const h = harness({ remote: true, tunnelThrows: true });
		const connecting = h.coordinator.connect();
		await settle();
		h.discoveries[0]?.resolve({ ...DISCOVERY, binary: null });
		await connecting;
		expect(h.clients).toHaveLength(0);
		expect(h.notices).toEqual(['Gjetr: the runtime has no SSH host']);
	});

	it('routes a tunnel reconnect socket to the client of the same attempt', async () => {
		const h = harness({ remote: true });
		const connecting = h.coordinator.connect();
		await settle();
		h.discoveries[0]?.resolve({ ...DISCOVERY, binary: null });
		await settle();
		const tunnel = h.tunnels[0];
		tunnel?.onSocket('/tmp/early.sock');
		tunnel?.started.resolve('/tmp/forward.sock');
		await settle();
		const client = h.clients[0];
		client?.pings[0]?.resolve({ type: 'pong' });
		await connecting;
		expect(client?.socketPath).toBe('/tmp/forward.sock');
		tunnel?.onSocket('/tmp/later.sock');
		expect(client?.socketPath).toBe('/tmp/later.sock');
	});
});

describe('Connection: priming', () => {
	it('primes the new connection while the old snapshot is still pending', async () => {
		const h = harness();
		const oldClient = await connected(h);
		const oldConnection = h.coordinator.current;
		oldClient.emit('connected');
		expect(oldClient.snapshots).toHaveLength(1);

		const newClient = await connected(h);
		const newConnection = h.coordinator.current;
		expect(newConnection).not.toBe(oldConnection);
		newClient.emit('connected');
		expect(newClient.snapshots).toHaveLength(1);
		newClient.snapshots[0]?.resolve(EMPTY_SNAPSHOT);
		await settle();
		expect(h.scopes[1]?.primed).toBe(1);

		// The old snapshot answering afterwards must not touch anything.
		oldClient.snapshots[0]?.resolve(EMPTY_SNAPSHOT);
		await settle();
		expect(h.scopes[0]?.primed).toBe(0);
	});

	it('queues one re-prime when a prime is requested while one is in flight', async () => {
		const h = harness();
		const client = await connected(h);
		const connection = h.coordinator.current;
		const first = connection?.prime();
		void connection?.prime();
		void connection?.prime();
		expect(client.snapshots).toHaveLength(1);
		client.snapshots[0]?.resolve(EMPTY_SNAPSHOT);
		await first;
		await settle();
		expect(client.snapshots).toHaveLength(2);
		client.snapshots[1]?.resolve(EMPTY_SNAPSHOT);
		await settle();
		expect(client.snapshots).toHaveLength(2);
		expect(h.scopes[0]?.primed).toBe(2);
	});

	it('falls back to the three list calls when the server has no snapshot', async () => {
		const h = harness();
		const client = await connected(h);
		const priming = h.coordinator.current?.prime();
		client.snapshots[0]?.resolve(null);
		await priming;
		expect(h.scopes[0]?.primed).toBe(1);
		expect(h.coordinator.error).toBeNull();
		expect(h.coordinator.state).toBe('connected');
	});

	it('is connecting until the published connection primes, and again after a reconnect', async () => {
		const h = harness();
		expect(h.coordinator.state).toBe('connecting');
		const client = await connected(h);
		expect(h.coordinator.state).toBe('connecting');
		const priming = h.coordinator.current?.prime();
		client.snapshots[0]?.resolve(EMPTY_SNAPSHOT);
		await priming;
		expect(h.coordinator.state).toBe('connected');
		await connected(h);
		expect(h.coordinator.state).toBe('connecting');
	});

	it('records a prime failure on the live connection only', async () => {
		const h = harness();
		const client = await connected(h);
		const priming = h.coordinator.current?.prime();
		client.snapshots[0]?.reject(new Error('timed out'));
		await priming;
		expect(h.errors.at(-1)).toBe('timed out');
		expect(h.coordinator.error).toBe('timed out');
		expect(h.coordinator.state).toBe('not connected');

		const replacedBefore = h.replaced();
		const next = await connected(h);
		const stale = h.coordinator.current;
		const stalePrime = stale?.prime();
		h.coordinator.dispose();
		h.errors.length = 0;
		next.snapshots[0]?.reject(new Error('disposed'));
		await stalePrime;
		expect(h.errors).toEqual([]);
		// Retire of the first, publish of the second, retire on dispose; a prime
		// never rebinds views, it only reports through `onPrimed`.
		expect(h.replaced()).toBe(replacedBefore + 3);
		expect(h.primed()).toBe(1);
	});

	it('does not run a queued re-prime on a retired connection', async () => {
		const h = harness();
		const client = await connected(h);
		const connection = h.coordinator.current;
		const first = connection?.prime();
		void connection?.prime();
		h.coordinator.dispose();
		client.snapshots[0]?.resolve(EMPTY_SNAPSHOT);
		await first;
		await settle();
		expect(client.snapshots).toHaveLength(1);
		expect(h.scopes[0]?.primed).toBe(0);
	});
});

describe('endpoint identity (issue #54, ADR-0004)', () => {
	it('keeps the ids a pre-registry local and remote derived', () => {
		expect(endpointOf(defaultLocalRuntime()).id).toBe(LOCAL_ENDPOINT_ID);
		expect(legacySshRuntimeId(' lasse@xl ', '~/.config/herdr/herdr.sock ')).toBe(XL.id);
		expect(endpointOf(XL).id).toBe(XL.id);
	});

	it('snapshots a trimmed runtime into a frozen copy', () => {
		const live: RuntimeConfig = { ...XL, host: ' lasse@xl ', binary: ' /bin/herdr ' };
		const endpoint = endpointOf(live);
		expect(endpoint.runtime.host).toBe('lasse@xl');
		expect(endpoint.runtime.binary).toBe('/bin/herdr');
		expect(Object.isFrozen(endpoint.runtime)).toBe(true);
		// The snapshot does not follow the live settings object.
		live.host = 'other';
		expect(endpoint.runtime.host).toBe('lasse@xl');
		// Nor does the id, which is the runtime's and never re-derived.
		expect(endpointOf(live).id).toBe(XL.id);
	});

	it('resolves an id against the registry as it is now', () => {
		const settings = { runtimes: [defaultLocalRuntime(), XL], activeRuntime: XL.id };
		const local = resolveEndpoint(LOCAL_ENDPOINT_ID, settings);
		expect(local?.id).toBe(LOCAL_ENDPOINT_ID);
		expect(local && isRemoteEndpoint(local)).toBe(false);
		// The list may have switched to local; the remote runtime is still there.
		const pinned = resolveEndpoint(XL.id, { ...settings, activeRuntime: LOCAL_ENDPOINT_ID });
		expect(pinned && isRemoteEndpoint(pinned)).toBe(true);
		expect(pinned?.runtime.binary).toBe('/home/lasse/.local/bin/herdr');
		// An edited host keeps the id, so a pinned tab follows the edit.
		const edited = resolveEndpoint(XL.id, {
			...settings,
			runtimes: [defaultLocalRuntime(), { ...XL, host: 'lasse@xl2' }],
		});
		expect(edited?.runtime.host).toBe('lasse@xl2');
		expect(resolveEndpoint('ssh:someone@else:/x.sock', settings)).toBeNull();
	});

	it('labels endpoints for status lines and tooltips', () => {
		expect(endpointLabel(endpointOf(defaultLocalRuntime()))).toBe('local');
		expect(endpointLabel(endpointOf(XL))).toBe('ssh lasse@xl');
	});

	it('pins each connection to the endpoint read at the start of its attempt', async () => {
		const h = harness({ remote: true });
		const connecting = h.coordinator.connect();
		await settle();
		h.discoveries[0]?.resolve(DISCOVERY);
		await settle();
		h.tunnels[0]?.started.resolve('/tmp/forward.sock');
		await settle();
		h.clients[0]?.pings[0]?.resolve({ type: 'pong' });
		await connecting;
		expect(h.coordinator.current?.endpoint.id).toBe('ssh:lasse@xl:~/.config/herdr/herdr.sock');
		expect(h.coordinator.current?.endpoint.runtime.target).toBe('ssh');
		expect(h.scopes[0]?.endpointId).toBe('ssh:lasse@xl:~/.config/herdr/herdr.sock');
		const local = harness();
		await connected(local);
		expect(local.coordinator.current?.endpoint.id).toBe(LOCAL_ENDPOINT_ID);
	});
});

/** The tab-label cache as the session registry sees it: something disposable. */
class FakeLabels {
	disposed = false;
	constructor(readonly client: FakeClient) {}
	dispose(): void {
		this.disposed = true;
	}
}

/** An `EndpointSessions` over a coordinator harness, counting cache builds. */
function sessionsOver(h: ReturnType<typeof harness>) {
	const built: FakeLabels[] = [];
	const sessions = new EndpointSessions<FakeClient, FakeScope, FakeLabels, FakeTunnel>({
		current: () => h.coordinator.current,
		createTabLabels: (connection) => {
			const labels = new FakeLabels(connection.client);
			built.push(labels);
			return labels;
		},
	});
	return { sessions, built };
}

describe('EndpointSessions: one lookup per connection generation (issue #81)', () => {
	const REMOTE_ID = 'ssh:lasse@xl:~/.config/herdr/herdr.sock';

	it('serves the published connection to the endpoint id it was opened for', async () => {
		const h = harness();
		const client = await connected(h);
		const { sessions, built } = sessionsOver(h);

		const session = sessions.for(LOCAL_ENDPOINT_ID);
		expect(session?.endpoint.id).toBe(LOCAL_ENDPOINT_ID);
		expect(session?.client).toBe(client);
		expect(session?.scope).toBe(h.scopes[0]);
		// The cache waits for someone to ask for a label, then is shared.
		expect(built).toHaveLength(0);
		expect(session?.tabLabels).toBe(built[0]);
		expect(sessions.for(LOCAL_ENDPOINT_ID)?.tabLabels).toBe(built[0]);
		expect(built).toHaveLength(1);
	});

	it('serves nothing to another endpoint id and builds no cache for it', async () => {
		const h = harness();
		await connected(h);
		const { sessions, built } = sessionsOver(h);

		expect(sessions.for(REMOTE_ID)).toBeNull();
		expect(built).toHaveLength(0);
		// The local one is unaffected by the miss.
		expect(sessions.for(LOCAL_ENDPOINT_ID)?.endpoint.id).toBe(LOCAL_ENDPOINT_ID);
	});

	it('answers before the first ping lands: published is published', async () => {
		const h = harness();
		const connecting = h.coordinator.connect();
		await settle();
		h.discoveries[0]?.resolve(DISCOVERY);
		await settle();
		const { sessions } = sessionsOver(h);

		expect(sessions.for(LOCAL_ENDPOINT_ID)?.client).toBe(h.clients[0]);
		h.clients[0]?.pings[0]?.resolve({ type: 'pong' });
		await connecting;
	});

	it('keeps serving the published generation through a transport outage', async () => {
		const h = harness();
		const client = await connected(h);
		const { sessions } = sessionsOver(h);
		const labels = sessions.for(LOCAL_ENDPOINT_ID)?.tabLabels;

		// The stream dropped; the coordinator reports it and keeps the connection.
		client.emit('disconnected', new Error('socket closed'));
		expect(h.errors.at(-1)).toBe('socket closed');
		expect(h.coordinator.current?.client).toBe(client);
		expect(sessions.for(LOCAL_ENDPOINT_ID)?.client).toBe(client);
		expect(labels?.disposed).toBe(false);
		// And the same cache survives the reconnect edge.
		client.emit('connected');
		expect(sessions.for(LOCAL_ENDPOINT_ID)?.tabLabels).toBe(labels);
	});

	it('disposes the old session when a new connection takes the same endpoint', async () => {
		const h = harness();
		const first = await connected(h);
		const { sessions, built } = sessionsOver(h);
		const stale = sessions.for(LOCAL_ENDPOINT_ID)?.tabLabels;
		expect(stale?.client).toBe(first);

		const second = await connected(h);
		expect(second).not.toBe(first);
		const session = sessions.for(LOCAL_ENDPOINT_ID);
		expect(stale?.disposed).toBe(true);
		expect(session?.client).toBe(second);
		expect(session?.scope).toBe(h.scopes[1]);
		expect(session?.tabLabels).not.toBe(stale);
		expect(built).toHaveLength(2);
	});

	it('drops the session as soon as the connection is retired, not on next lookup', async () => {
		const h = harness();
		await connected(h);
		const { sessions } = sessionsOver(h);
		const labels = sessions.for(LOCAL_ENDPOINT_ID)?.tabLabels;

		h.coordinator.dispose();
		// What the plugin does from `onReplaced`; the caches go with the connection.
		sessions.sync();
		expect(labels?.disposed).toBe(true);
		expect(sessions.for(LOCAL_ENDPOINT_ID)).toBeNull();
	});

	it('drops the session on unload whatever the coordinator reports', async () => {
		const h = harness();
		await connected(h);
		const { sessions } = sessionsOver(h);
		const labels = sessions.for(LOCAL_ENDPOINT_ID)?.tabLabels;

		sessions.dispose();
		expect(labels?.disposed).toBe(true);
	});
});
