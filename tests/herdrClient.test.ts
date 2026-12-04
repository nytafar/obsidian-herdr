import { afterEach, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
	CLIENT_ERROR_CODES,
	EVENTS_LOST_CODE,
	HerdrClient,
	HerdrError,
	expandHome,
	parseEventLine,
	parseResponse,
	parseStreamError,
	type HerdrEvent,
} from '../src/herdr/client';
import { ConnectionCoordinator, endpointOf, type ConnectionDriver } from '../src/connection';
import { primeHerdrScope, startHerdrStream } from '../src/herdr/connect';
import { WorkspaceScope } from '../src/herdr/scope';
import { defaultLocalRuntime } from '../src/runtimes';
import type { PaneInfo, WorkspaceInfo } from '../src/herdr/types.gen';
import { unsupportedMethodMessage } from '../src/notify';
import { FakeApiServer, FakeError } from './fixtures/fakeApiServer';

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function startServer(options: ConstructorParameters<typeof FakeApiServer>[0] = {}) {
	const server = new FakeApiServer(options);
	await server.start();
	cleanups.push(() => server.stop());
	return server;
}

function makeClient(server: FakeApiServer, options: Partial<{ requestTimeoutMs: number; backoffMs: number; maxBackoffMs: number; expectedProtocol: number; onProtocolMismatch: (m: { server: number; expected: number; version: string }) => void }> = {}) {
	const client = new HerdrClient({ socketPath: server.socketPath, requestTimeoutMs: 2000, ...options });
	cleanups.push(() => client.dispose());
	return client;
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error('timed out waiting for condition');
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

describe('parseResponse', () => {
	it('returns the result and ignores unknown envelope fields (M3)', () => {
		expect(parseResponse<{ type: string }>('{"id":"1","result":{"type":"pong"},"extra":9}')).toEqual({
			type: 'pong',
		});
	});

	it('turns an error body into a HerdrError carrying the code', () => {
		try {
			parseResponse('{"id":"f","error":{"code":"pane_not_found","message":"pane w99:p99 not found"}}', 'pane.focus');
			throw new Error('should have thrown');
		} catch (error) {
			expect(error).toBeInstanceOf(HerdrError);
			expect((error as HerdrError).code).toBe('pane_not_found');
			expect((error as HerdrError).method).toBe('pane.focus');
			expect((error as HerdrError).isUnsupportedMethod).toBe(false);
		}
	});

	it('flags a removed method (0.9.2+ `unknown_method`) as unsupported', () => {
		// Shape verified against herdr 0.9.5 for `pane.graphics.info`.
		try {
			parseResponse('{"id":"1","error":{"code":"unknown_method","message":"unknown method: pane.graphics.info"}}');
			throw new Error('should have thrown');
		} catch (error) {
			expect((error as HerdrError).isUnsupportedMethod).toBe(true);
		}
	});

	it('flags an unknown method as an unsupported method, not a broken connection', () => {
		try {
			parseResponse('{"id":"","error":{"code":"invalid_request","message":"invalid request: unknown variant `no.such.method`, expected one of `ping`"}}');
			throw new Error('should have thrown');
		} catch (error) {
			expect((error as HerdrError).isUnsupportedMethod).toBe(true);
		}
	});
});

describe('parseEventLine', () => {
	it('accepts a push envelope and ignores an RPC reply', () => {
		expect(parseEventLine('{"event":"pane_updated","data":{"type":"pane_updated"}}')).toEqual({
			event: 'pane_updated',
			data: { type: 'pane_updated' },
		});
		expect(parseEventLine('{"id":"1","result":{}}')).toBeNull();
		expect(parseEventLine('not json')).toBeNull();
	});
});

describe('parseStreamError', () => {
	it('reads the error line herdr ends a lagging subscription with', () => {
		const error = parseStreamError(
			'{"id":"7","error":{"code":"events_lost","message":"event subscription fell behind retained history; resubscribe and resync with session.snapshot"}}',
		);
		expect(error).toBeInstanceOf(HerdrError);
		expect(error?.code).toBe(EVENTS_LOST_CODE);
		expect(error?.method).toBe('events.subscribe');
	});

	it('is null for events, results and garbage', () => {
		expect(parseStreamError('{"event":"pane_updated","data":{}}')).toBeNull();
		expect(parseStreamError('{"id":"1","result":{}}')).toBeNull();
		expect(parseStreamError('not json')).toBeNull();
	});
});

describe('expandHome', () => {
	it('expands only a leading tilde', () => {
		expect(expandHome('/absolute/path')).toBe('/absolute/path');
		expect(expandHome('~/x').endsWith('/x')).toBe(true);
		expect(expandHome('~/x').startsWith('~')).toBe(false);
	});
});

describe('HerdrClient.request', () => {
	it('sends id, method and a params object, and returns the result', async () => {
		const server = await startServer();
		const client = makeClient(server);
		const pong = await client.ping();
		expect(pong.version).toBe('0.8.0');
		expect(server.requests).toHaveLength(1);
		expect(server.requests[0]?.method).toBe('ping');
		// `params` is mandatory even for ping (notes/herdr-api.md).
		expect(server.requests[0]?.hasParams).toBe(true);
		expect(server.requests[0]?.id).toBeTruthy();
	});

	it('uses one connection per request, because the server reads one line only', async () => {
		const server = await startServer();
		const client = makeClient(server);
		await Promise.all([client.ping(), client.listPanes(), client.listWorkspaces()]);
		expect(server.requests.map((request) => request.method).sort()).toEqual([
			'pane.list',
			'ping',
			'workspace.list',
		]);
		expect(server.connections).toBe(3);
		// Ids are still distinct, even though matching is positional.
		expect(new Set(server.requests.map((request) => request.id)).size).toBe(3);
	});

	it('reassembles a response split across chunks', async () => {
		const server = await startServer({ chunked: true });
		const client = makeClient(server);
		await expect(client.ping()).resolves.toMatchObject({ type: 'pong' });
	});

	it('surfaces an unsupported method as a typed error', async () => {
		const server = await startServer();
		const client = makeClient(server);
		await expect(client.request('no.such.method', {})).rejects.toMatchObject({
			code: 'invalid_request',
		});
		const error = await client.request('no.such.method', {}).catch((e: HerdrError) => e);
		expect((error as HerdrError).isUnsupportedMethod).toBe(true);
	});

	it('propagates a server error code even when the id is echoed empty', async () => {
		const server = await startServer({
			methods: {
				'pane.focus': () => {
					throw new FakeError('pane_not_found', 'pane w99:p99 not found');
				},
			},
		});
		const client = makeClient(server);
		await expect(client.request('pane.focus', { pane_id: 'w99:p99' })).rejects.toMatchObject({
			code: 'pane_not_found',
		});
	});

	it('times out per request', async () => {
		const server = await startServer({ hang: true });
		const client = makeClient(server, { requestTimeoutMs: 120 });
		await expect(client.ping()).rejects.toMatchObject({ code: CLIENT_ERROR_CODES.timeout });
	});

	it('reports a missing socket as a connect failure', async () => {
		const client = new HerdrClient({
			socketPath: join(tmpdir(), 'herdr-does-not-exist.sock'),
			requestTimeoutMs: 500,
		});
		cleanups.push(() => client.dispose());
		await expect(client.ping()).rejects.toMatchObject({ code: CLIENT_ERROR_CODES.connect });
	});

	it('reports a connection closed without an answer', async () => {
		const server = await startServer({ closeWithoutAnswer: true });
		const client = makeClient(server, { requestTimeoutMs: 1000 });
		await expect(client.ping()).rejects.toMatchObject({ code: CLIENT_ERROR_CODES.protocol });
	});

	it('reports a non-JSON response line', async () => {
		const server = await startServer({ garbage: true });
		const client = makeClient(server);
		await expect(client.ping()).rejects.toMatchObject({ code: CLIENT_ERROR_CODES.protocol });
	});

	it('turns an unsupported optional method into null, once (M3)', async () => {
		const server = await startServer();
		const unsupported: string[] = [];
		const client = new HerdrClient({
			socketPath: server.socketPath,
			requestTimeoutMs: 2000,
			onUnsupportedMethod: (method) => unsupported.push(method),
		});
		cleanups.push(() => client.dispose());
		await expect(client.requestOptional('no.such.method', {})).resolves.toBeNull();
		// Remembered: the second call never reaches the socket, and the user is
		// told exactly once.
		const before = server.requests.length;
		await expect(client.requestOptional('no.such.method', {})).resolves.toBeNull();
		expect(server.requests.length).toBe(before);
		expect(unsupported).toEqual(['no.such.method']);
		expect(client.isUnsupported('no.such.method')).toBe(true);
	});

	it('degrades agent names once when agent.list is missing (M3)', async () => {
		// The fake server knows ping, workspace.list and pane.list only, so
		// `agent.list` comes back as herdr's "unknown variant" invalid_request.
		const server = await startServer();
		const messages: string[] = [];
		const client = new HerdrClient({
			socketPath: server.socketPath,
			requestTimeoutMs: 2000,
			onUnsupportedMethod: (method) => messages.push(unsupportedMethodMessage(method)),
		});
		cleanups.push(() => client.dispose());

		// Empty, not a rejection: a prime that falls back to the list calls still
		// gets its workspaces and panes.
		await expect(client.listAgents()).resolves.toEqual([]);
		expect(messages).toEqual([
			'Gjetr: this herdr does not support agent.list; agent rows show titles instead of names.',
		]);

		// Second time: no wire traffic, no second notice, still off.
		const before = server.requests.length;
		await expect(client.listAgents()).resolves.toEqual([]);
		expect(server.requests.length).toBe(before);
		expect(messages).toHaveLength(1);
		expect(client.isUnsupported('agent.list')).toBe(true);
	});

	it('still rejects an optional call that failed for another reason', async () => {
		const server = await startServer({
			methods: {
				'session.snapshot': () => {
					throw new FakeError('internal', 'boom');
				},
			},
		});
		const client = makeClient(server);
		await expect(client.snapshot()).rejects.toMatchObject({ code: 'internal' });
		expect(client.isUnsupported('session.snapshot')).toBe(false);
	});

	it('reads a session snapshot in one call (PRD section 7)', async () => {
		const server = await startServer({
			methods: {
				'session.snapshot': () => ({
					type: 'session_snapshot',
					snapshot: {
						version: '0.8.0',
						protocol: 19,
						workspaces: [],
						tabs: [],
						panes: [],
						layouts: [],
						agents: [{ pane_id: 'w4:p1', name: 'vault-maintenance' }],
					},
				}),
			},
		});
		const client = makeClient(server);
		const snapshot = await client.snapshot();
		expect(snapshot?.agents?.[0]?.name).toBe('vault-maintenance');
		expect(server.requests).toHaveLength(1);
	});

	it('refuses requests after dispose', async () => {
		const server = await startServer();
		const client = makeClient(server);
		client.dispose();
		await expect(client.ping()).rejects.toMatchObject({ code: CLIENT_ERROR_CODES.disposed });
	});

	it('rejects requests still in flight when disposed, before their timeout (#57)', async () => {
		const server = await startServer({ hang: true });
		const client = makeClient(server, { requestTimeoutMs: 10_000 });
		const pending = client.ping();
		const snapshot = client.snapshot();
		await waitFor(() => server.requests.length === 2);
		const started = Date.now();
		client.dispose();
		await expect(pending).rejects.toMatchObject({ code: CLIENT_ERROR_CODES.disposed });
		await expect(snapshot).rejects.toMatchObject({ code: CLIENT_ERROR_CODES.disposed });
		expect(Date.now() - started).toBeLessThan(1000);
	});

	it('is unaffected by a request that settled before dispose', async () => {
		const server = await startServer();
		const client = makeClient(server);
		await client.ping();
		client.dispose();
		await expect(client.ping()).rejects.toMatchObject({ code: CLIENT_ERROR_CODES.disposed });
	});
});

describe('HerdrClient.ping protocol handling (M3)', () => {
	it('warns on a mismatch and still resolves', async () => {
		const server = await startServer({ protocol: 22, version: '0.8.2' });
		const mismatches: { server: number; expected: number; version: string }[] = [];
		const client = makeClient(server, {
			expectedProtocol: 19,
			onProtocolMismatch: (mismatch) => mismatches.push(mismatch),
		});
		const pong = await client.ping();
		expect(pong.protocol).toBe(22);
		expect(mismatches).toEqual([{ server: 22, expected: 19, version: '0.8.2' }]);
		expect(client.lastMismatch).not.toBeNull();
	});

	it('clears the mismatch when protocols agree', async () => {
		const server = await startServer({ protocol: 19 });
		const client = makeClient(server, { expectedProtocol: 19 });
		await client.ping();
		expect(client.lastMismatch).toBeNull();
	});

	it('records the server version and capabilities, even when the protocol matches', async () => {
		const server = await startServer({ protocol: 22, version: '0.9.5' });
		const client = makeClient(server, { expectedProtocol: 22 });
		expect(client.serverInfo).toBeNull();
		expect(client.serverVersion).toBeNull();
		expect(client.supportsVersion('0.9.0')).toBe(false);
		await client.ping();
		expect(client.serverVersion).toBe('0.9.5');
		expect(client.serverInfo).toEqual({
			version: '0.9.5',
			protocol: 22,
			capabilities: { live_handoff: true, unknown_future_field: 'ignored' },
		});
		expect(client.supportsVersion('0.9.2')).toBe(true);
		expect(client.supportsVersion('0.9.5')).toBe(true);
		expect(client.supportsVersion('0.9.6')).toBe(false);
		expect(client.supportsVersion('0.10.0')).toBe(false);
	});

	it('tells 0.9.0 from 0.9.5 although both report protocol 22', async () => {
		const server = await startServer({ protocol: 22, version: '0.9.0' });
		const client = makeClient(server, { expectedProtocol: 22 });
		await client.ping();
		expect(client.lastMismatch).toBeNull();
		expect(client.supportsVersion('0.9.0')).toBe(true);
		expect(client.supportsVersion('0.9.2')).toBe(false);
	});

	it('records the version of an 0.8.x server while warning about protocol 20', async () => {
		const server = await startServer({ protocol: 20, version: '0.8.2' });
		const mismatches: unknown[] = [];
		const client = makeClient(server, { expectedProtocol: 22, onProtocolMismatch: (m) => mismatches.push(m) });
		await client.ping();
		expect(mismatches).toEqual([{ server: 20, expected: 22, version: '0.8.2' }]);
		expect(client.serverInfo?.protocol).toBe(20);
		expect(client.supportsVersion('0.8.0')).toBe(true);
		expect(client.supportsVersion('0.9.0')).toBe(false);
	});
});

describe('HerdrClient events', () => {
	it('subscribes, fans out by event name and to the wildcard, and unsubscribes', async () => {
		const server = await startServer();
		const client = makeClient(server);
		const updates: HerdrEvent[] = [];
		const all: HerdrEvent[] = [];
		const off = client.on('pane_updated', (event) => updates.push(event));
		client.on('*', (event) => all.push(event));

		client.subscribe([{ type: 'pane.updated' }, { type: 'pane.created' }]);
		await waitFor(() => server.subscriberCount === 1);
		// The server sees the subscriber before its ack reaches the client and
		// flips the stream to open; wait for that edge instead of asserting it.
		await waitFor(() => client.eventStreamState === 'open');
		expect(client.eventStreamState).toBe('open');

		server.push('pane_updated', { type: 'pane_updated', pane: { pane_id: 'w4:p1' } });
		server.push('pane_created', { type: 'pane_created', pane: { pane_id: 'w4:p2' } });
		await waitFor(() => all.length === 2);
		expect(updates).toHaveLength(1);
		expect(updates[0]?.data.pane).toEqual({ pane_id: 'w4:p1' });

		off();
		server.push('pane_updated', { type: 'pane_updated', pane: { pane_id: 'w4:p1' } });
		await waitFor(() => all.length === 3);
		expect(updates).toHaveLength(1);

		const request = server.requests.find((entry) => entry.method === 'events.subscribe');
		expect(request?.params).toEqual({ subscriptions: [{ type: 'pane.updated' }, { type: 'pane.created' }] });
	});

	it('ignores unparseable push lines instead of dropping the stream', async () => {
		const server = await startServer();
		const client = makeClient(server);
		const seen: HerdrEvent[] = [];
		client.on('*', (event) => seen.push(event));
		client.subscribe([{ type: 'pane.updated' }]);
		await waitFor(() => server.subscriberCount === 1);
		server.pushRaw('}{ not json');
		server.push('pane_focused', { type: 'pane_focused', pane_id: 'w4:p1' });
		await waitFor(() => seen.length === 1);
		expect(seen[0]?.event).toBe('pane_focused');
	});

	it('reports an oversized push line as a protocol error and destroys the stream socket (#60)', async () => {
		// Exercise the wiring end-to-end (framing lives in lineSplitter.test.ts):
		// a record over the 32 MiB event budget must surface as a HerdrError with
		// the protocol code, not throw out of the socket handler.
		const server = await startServer();
		const client = makeClient(server, { backoffMs: 10, maxBackoffMs: 20 });
		const errors: HerdrError[] = [];
		client.on('error', (error: Error) => errors.push(error as HerdrError));
		client.subscribe([{ type: 'pane.updated' }]);
		await waitFor(() => server.subscriberCount === 1);

		server.pushRaw('x'.repeat(33 * 1024 * 1024));
		await waitFor(() => errors.length === 1, 15_000);
		expect(errors[0]?.code).toBe(CLIENT_ERROR_CODES.protocol);
		expect(errors[0]?.message).toMatch(/oversized/);
	}, 20_000);

	it('reconnects with backoff and re-sends every subscription (M4)', async () => {
		const server = await startServer();
		const client = makeClient(server, { backoffMs: 20, maxBackoffMs: 40 });
		let connects = 0;
		let drops = 0;
		client.on('connected', () => (connects += 1));
		client.on('disconnected', () => (drops += 1));
		client.subscribe([{ type: 'pane.updated' }]);
		await waitFor(() => connects === 1);

		server.dropSubscribers();
		await waitFor(() => drops >= 1);
		await waitFor(() => connects === 2);
		expect(client.eventStreamState).toBe('open');
		expect(server.requests.filter((entry) => entry.method === 'events.subscribe')).toHaveLength(2);

		const events: HerdrEvent[] = [];
		client.on('pane_updated', (event) => events.push(event));
		server.push('pane_updated', { type: 'pane_updated' });
		await waitFor(() => events.length === 1);
	});

	it('resubscribes at once, without backoff or an error, when herdr reports events_lost', async () => {
		const server = await startServer();
		// A backoff far longer than the wait below: only the immediate path passes.
		const client = makeClient(server, { backoffMs: 60_000, maxBackoffMs: 60_000 });
		let connects = 0;
		const drops: (Error | null)[] = [];
		const lost: HerdrError[] = [];
		const errors: Error[] = [];
		client.on('connected', () => (connects += 1));
		client.on('disconnected', (error) => drops.push(error));
		client.on('eventsLost', (error) => lost.push(error));
		client.on('error', (error) => errors.push(error));
		client.subscribe([{ type: 'pane.updated' }]);
		await waitFor(() => connects === 1);

		server.endSubscribers();
		await waitFor(() => connects === 2, 2000);
		expect(lost.map((error) => error.code)).toEqual([EVENTS_LOST_CODE]);
		expect(drops).toEqual([null]);
		expect(errors).toEqual([]);
		expect(client.eventStreamState).toBe('open');
		const subscribes = server.requests.filter((entry) => entry.method === 'events.subscribe');
		expect(subscribes).toHaveLength(2);
		expect(subscribes[1]?.params).toEqual({ subscriptions: [{ type: 'pane.updated' }] });
	});

	it('reports any other error that ends a subscription and reconnects with backoff', async () => {
		const server = await startServer();
		const client = makeClient(server, { backoffMs: 10, maxBackoffMs: 20 });
		let connects = 0;
		const errors: HerdrError[] = [];
		const drops: (Error | null)[] = [];
		client.on('connected', () => (connects += 1));
		client.on('error', (error) => errors.push(error as HerdrError));
		client.on('disconnected', (error) => drops.push(error));
		client.subscribe([{ type: 'pane.updated' }]);
		await waitFor(() => connects === 1);

		server.endSubscribers('server_unavailable', 'event history is unavailable');
		await waitFor(() => connects === 2);
		expect(errors.map((error) => error.code)).toEqual(['server_unavailable']);
		expect(drops).toHaveLength(1);
		expect((drops[0] as HerdrError).code).toBe('server_unavailable');
	});

	it('stops reconnecting once disposed', async () => {
		const server = await startServer();
		const client = makeClient(server, { backoffMs: 10 });
		client.subscribe([{ type: 'pane.updated' }]);
		await waitFor(() => server.subscriberCount === 1);
		client.dispose();
		await waitFor(() => server.subscriberCount === 0);
		const before = server.requests.length;
		await new Promise((resolve) => setTimeout(resolve, 120));
		expect(server.requests).toHaveLength(before);
		expect(client.eventStreamState).toBe('closed');
	});

	it('re-opens the stream when new subscriptions are added', async () => {
		const server = await startServer();
		const client = makeClient(server, { backoffMs: 10 });
		client.subscribe([{ type: 'pane.updated' }]);
		await waitFor(() => server.subscriberCount === 1);
		client.subscribe([{ type: 'pane.updated' }, { type: 'tab.created' }]);
		await waitFor(() => server.requests.filter((entry) => entry.method === 'events.subscribe').length === 2);
		const last = server.requests.filter((entry) => entry.method === 'events.subscribe').at(-1);
		expect(last?.params).toEqual({
			subscriptions: [{ type: 'pane.updated' }, { type: 'tab.created' }],
		});
	});
});

describe('events_lost recovery through the connection', () => {
	it('re-snapshots the scope after herdr drops events, instead of carrying on stale', async () => {
		let snapshots = 0;
		const server = await startServer({
			protocol: 22,
			version: '0.9.5',
			methods: {
				'session.snapshot': () => {
					snapshots += 1;
					return {
						type: 'session_snapshot',
						snapshot: { workspaces: [], panes: [], agents: [], layouts: [], tabs: [], protocol: 22, version: '0.9.5' },
					};
				},
			},
		});
		let primes = 0;
		const ingested: HerdrEvent[] = [];
		const scope = new WorkspaceScope({ vaultPath: '/nowhere' });
		const prime = scope.prime.bind(scope);
		scope.prime = (workspaces: WorkspaceInfo[], panes: PaneInfo[]) => {
			primes += 1;
			prime(workspaces, panes);
		};
		const ingest = scope.ingest.bind(scope);
		scope.ingest = (event: HerdrEvent) => {
			ingested.push(event);
			ingest(event);
		};
		const clients: HerdrClient[] = [];
		const driver: ConnectionDriver<HerdrClient, WorkspaceScope> = {
			discover: () =>
				Promise.resolve({
					binary: { path: '/fake/herdr', source: 'setting' },
					status: null,
					identity: null,
					socketPath: server.socketPath,
					error: null,
				}),
			discoveryIssue: () => null,
			createTunnel: () => null,
			createClient: (socketPath) => {
				const client = new HerdrClient({ socketPath, backoffMs: 60_000, maxBackoffMs: 60_000 });
				clients.push(client);
				return client;
			},
			createScope: () => scope,
			prime: (client, target, retired) => primeHerdrScope(client, target, retired),
			start: (client, target) =>
				startHerdrStream(client, target, { subscriptions: [{ type: 'pane.updated' }] }),
		};
		const coordinator = new ConnectionCoordinator({
			endpoint: () => endpointOf(defaultLocalRuntime()),
			driver: () => driver,
			notice: () => undefined,
			errorChanged: () => undefined,
			onReplaced: () => undefined,
			onPrimed: () => undefined,
		});
		cleanups.push(() => coordinator.dispose());

		await coordinator.connect();
		await waitFor(() => primes === 1);
		expect(clients[0]?.serverVersion).toBe('0.9.5');

		server.endSubscribers();
		await waitFor(() => primes === 2, 2000);
		expect(snapshots).toBe(2);
		// The stream is live again: events after the resync reach the scope.
		server.push('pane_updated', { type: 'pane_updated' });
		await waitFor(() => ingested.length === 1);
	});
});
