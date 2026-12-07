/**
 * The phone's relay state (spec-relay-daemon, sections 1, 3 and 6): what is
 * stored per runtime after a pairing, a revoke and a forget; which runtime a
 * link pairs and with which key; what each close does to the redial and what
 * the sheet and the session tab say.
 */
import { describe, expect, it } from 'vitest';
import { MobileConnection } from '../src/mobile/connection';
import { tabConnectionStatus } from '../src/mobile/connectionStatus';
import { pairDevice, pairingReplaces, pairingRuntimeId, pairsSameRelay } from '../src/mobile/relayPairing';
import {
	HC_MISSING_RETRY_MS,
	needsPairing,
	relayIssueLine,
	relayRetryDelay,
	TOO_MANY_RETRY_MS,
	terminalRetry,
} from '../src/mobile/relayState';
import {
	forgetRelay,
	markRelayRevoked,
	noteRelayVersion,
	pairedRelay,
	savePairedRelay,
	sheetRelay,
	storedRelay,
	type PairedRelay,
} from '../src/mobile/relayStore';
import { generateKeyPair } from '../src/relay/noise';
import { PairError, type PairOptions } from '../src/relay/pairing';
import type { PairLink, RelayCloseKind } from '../src/relay/protocol';
import { relayVersionOutdated } from '../src/relay/version';
import { newRuntime } from '../src/runtimes';
import { fakeLocalStorage } from './fixtures/localStorage';

function paired(overrides: Partial<PairedRelay> = {}): PairedRelay {
	return {
		url: 'wss://oma.example.ts.net:18767/',
		relayKey: generateKeyPair().publicKey,
		device: generateKeyPair(),
		deviceId: 'd_0123456789ab',
		deviceName: 'Pixel',
		hostLabel: 'oma',
		pairedAt: '2026-11-29T10:00:00.000Z',
		relayVersion: '1.0.0',
		...overrides,
	};
}

function link(relayKey: Uint8Array, runtimeId = 'rt-1'): PairLink {
	return {
		url: 'wss://oma.example.ts.net:18767/',
		relayKey,
		inviteSecret: generateKeyPair().privateKey,
		deviceName: 'Pixel',
		runtimeId,
		hostLabel: 'oma',
		vaultPath: '',
		space: '',
	};
}

describe('what the phone keeps per relay', () => {
	it('round-trips a pairing, keyed by runtime id', () => {
		const store = fakeLocalStorage();
		const relay = paired();
		savePairedRelay(store, 'rt-1', relay);
		expect(pairedRelay(store, 'rt-1')).toEqual(relay);
		expect(pairedRelay(store, 'rt-2')).toBeNull();
		const raw = JSON.parse(store.store.get('gjetr-relay-pair:rt-1') as string) as Record<string, string>;
		expect(Object.keys(raw).sort()).toEqual(
			['deviceId', 'deviceName', 'devicePrivate', 'devicePublic', 'hostLabel', 'pairedAt', 'relayKey', 'relayVersion', 'state', 'url'].sort(),
		);
		expect(raw.relayKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
	});

	it('a revoke deletes the keys and leaves a marker', () => {
		const store = fakeLocalStorage();
		savePairedRelay(store, 'rt-1', paired());
		markRelayRevoked(store, 'rt-1', new Date('2026-11-29T12:00:00Z'));
		expect(pairedRelay(store, 'rt-1')).toBeNull();
		expect(storedRelay(store, 'rt-1')).toEqual({
			state: 'revoked',
			relay: { url: 'wss://oma.example.ts.net:18767/', deviceName: 'Pixel', hostLabel: 'oma', revokedAt: '2026-11-29T12:00:00.000Z' },
		});
		expect(store.store.get('gjetr-relay-pair:rt-1')).not.toContain('devicePrivate');
	});

	it('forgetting removes keys and marker alike', () => {
		const store = fakeLocalStorage();
		savePairedRelay(store, 'rt-1', paired());
		forgetRelay(store, 'rt-1');
		expect(storedRelay(store, 'rt-1')).toBeNull();
		expect(store.store.size).toBe(0);
	});

	it('refuses a damaged record rather than dial with it', () => {
		const store = fakeLocalStorage();
		const relay = paired();
		savePairedRelay(store, 'rt-1', { ...relay, device: { ...relay.device, publicKey: generateKeyPair().publicKey } });
		expect(pairedRelay(store, 'rt-1')).toBeNull();
		store.store.set('gjetr-relay-pair:rt-2', '{not json');
		expect(storedRelay(store, 'rt-2')).toBeNull();
	});

	it('keeps the relay version its handshake said', () => {
		const store = fakeLocalStorage();
		savePairedRelay(store, 'rt-1', paired());
		noteRelayVersion(store, 'rt-1', '1.2.0');
		expect(pairedRelay(store, 'rt-1')?.relayVersion).toBe('1.2.0');
	});
});

describe('a runtime without keys', () => {
	it('has no relay to dial and shows the pairing screen, whatever an older release left', () => {
		// The unpaired trial address an older release kept per runtime.
		const store = fakeLocalStorage({ 'gjetr-relay:rt-1': 'wss://oma.example.ts.net:18765/secret' });
		expect(pairedRelay(store, 'rt-1')).toBeNull();
		expect(sheetRelay(store, 'rt-1')).toEqual({ mode: 'none' });
	});

	it('after a revoke still has none, and says revoked', () => {
		const store = fakeLocalStorage();
		savePairedRelay(store, 'rt-1', paired());
		markRelayRevoked(store, 'rt-1');
		expect(pairedRelay(store, 'rt-1')).toBeNull();
		expect(sheetRelay(store, 'rt-1')).toEqual({ mode: 'revoked', hostLabel: 'oma', deviceName: 'Pixel' });
	});

	it('paired, is the relay the connection dials, with a warning for an old relay', () => {
		const store = fakeLocalStorage();
		savePairedRelay(store, 'rt-1', paired());
		expect(sheetRelay(store, 'rt-1')).toMatchObject({ mode: 'paired', hostLabel: 'oma', deviceName: 'Pixel', warning: null });
		const old = sheetRelay(store, 'rt-1', '0.9.0');
		expect(old.mode === 'paired' ? old.warning : null).toContain('The relay is 0.9.0');
	});
});

describe('pairing from a link', () => {
	it('pairs the synced herdr-core runtime the link names, else this device\'s own', () => {
		const core = { ...newRuntime('herdr-core', 'ssh', []), id: 'rt-1' };
		expect(pairingRuntimeId(link(new Uint8Array(32), 'rt-1'), [core], 'device-relay')).toBe('rt-1');
		expect(pairingRuntimeId(link(new Uint8Array(32), 'rt-9'), [core], 'device-relay')).toBe('device-relay');
		expect(pairingRuntimeId(link(new Uint8Array(32), ''), [core], 'device-relay')).toBe('device-relay');
	});

	it('stores what the pairing gave, under the runtime', async () => {
		const store = fakeLocalStorage();
		const relayKey = generateKeyPair().publicKey;
		const device = generateKeyPair();
		const relay = await pairDevice(link(relayKey), {
			store,
			runtimeId: 'rt-1',
			client: 'gjetr 0.8.0',
			now: () => new Date('2026-11-29T10:00:00Z'),
			pair: (_link, options) => {
				expect(options.client).toBe('gjetr 0.8.0');
				expect(options.device).toBeUndefined();
				return Promise.resolve({ deviceId: 'd_aaaaaaaaaaaa', device, relayVersion: '1.0.0' });
			},
		});
		expect(relay.deviceId).toBe('d_aaaaaaaaaaaa');
		expect(pairedRelay(store, 'rt-1')).toEqual(relay);
		expect(relay.pairedAt).toBe('2026-11-29T10:00:00.000Z');
	});

	it('pairs again with the key it has for the same relay, and with a fresh one after 4002', async () => {
		const store = fakeLocalStorage();
		const before = paired();
		savePairedRelay(store, 'rt-1', before);
		const offered: (PairOptions['device'] | undefined)[] = [];
		const fresh = generateKeyPair();
		await pairDevice(link(before.relayKey), {
			store,
			runtimeId: 'rt-1',
			client: 'gjetr',
			pair: (_link, options) => {
				offered.push(options.device);
				if (options.device) return Promise.reject(new PairError('revoked', 'revoked', 4002));
				return Promise.resolve({ deviceId: 'd_bbbbbbbbbbbb', device: fresh, relayVersion: '1.0.0' });
			},
		});
		expect(offered).toEqual([before.device, undefined]);
		expect(pairedRelay(store, 'rt-1')?.device).toEqual(fresh);
	});

	it('says when a link would replace this runtime\'s pairing with another relay', () => {
		const store = fakeLocalStorage();
		expect(pairingReplaces(link(generateKeyPair().publicKey), store, 'rt-1')).toBeNull();
		const before = paired();
		savePairedRelay(store, 'rt-1', before);
		expect(pairingReplaces(link(before.relayKey), store, 'rt-1')).toBeNull();
		expect(pairingReplaces(link(generateKeyPair().publicKey), store, 'rt-1')).toEqual({
			hostLabel: 'oma',
			url: before.url,
			keyChanged: true,
		});
		expect(pairingReplaces({ ...link(before.relayKey), url: 'wss://other.example.ts.net:18767/' }, store, 'rt-1')).toEqual({
			hostLabel: 'oma',
			url: before.url,
			keyChanged: false,
		});
		expect(pairingReplaces(link(generateKeyPair().publicKey), store, 'rt-2')).toBeNull();
	});

	it('tells a pairing with the same relay from one with another, or after its keys went (review F5)', () => {
		const store = fakeLocalStorage();
		const before = paired();
		expect(pairsSameRelay(link(before.relayKey), store, 'rt-1')).toBe(false);
		savePairedRelay(store, 'rt-1', before);
		expect(pairsSameRelay(link(before.relayKey), store, 'rt-1')).toBe(true);
		expect(pairsSameRelay({ ...link(before.relayKey), url: 'wss://other.example.ts.net:18767/' }, store, 'rt-1')).toBe(true);
		expect(pairsSameRelay(link(generateKeyPair().publicKey), store, 'rt-1')).toBe(false);
		markRelayRevoked(store, 'rt-1');
		expect(pairsSameRelay(link(before.relayKey), store, 'rt-1')).toBe(false);
	});

	it('a refused pairing stores nothing', async () => {
		const store = fakeLocalStorage();
		await expect(
			pairDevice(link(generateKeyPair().publicKey), {
				store,
				runtimeId: 'rt-1',
				client: 'gjetr',
				pair: () => Promise.reject(new PairError('expired', 'invite-invalid', 4003)),
			}),
		).rejects.toMatchObject({ kind: 'invite-invalid' });
		expect(store.store.size).toBe(0);
	});
});

describe('what each close does', () => {
	const kinds: RelayCloseKind[] = [
		'normal',
		'not-paired',
		'revoked',
		'invite-invalid',
		'hc-exited',
		'hc-missing',
		'shutting-down',
		'too-many',
		'protocol-error',
		'network',
	];

	it('maps every close to its redial', () => {
		const delays = Object.fromEntries(kinds.map((kind) => [kind, relayRetryDelay(kind, 4000, null)]));
		expect(delays).toEqual({
			normal: 4000,
			'not-paired': null,
			revoked: null,
			'invite-invalid': null,
			'hc-exited': 4000,
			'hc-missing': HC_MISSING_RETRY_MS,
			'shutting-down': 0,
			'too-many': TOO_MANY_RETRY_MS,
			'protocol-error': 0,
			network: 4000,
		});
		expect(TOO_MANY_RETRY_MS).toBe(10_000);
		expect(relayRetryDelay(null, 2000, null)).toBe(2000);
	});

	it('a restart redials at once, then backs off; a protocol error redials once', () => {
		expect(relayRetryDelay('shutting-down', 2000, 'shutting-down')).toBe(2000);
		expect(relayRetryDelay('protocol-error', 2000, 'protocol-error')).toBeNull();
	});

	it('only a refused key or invite needs a new pairing', () => {
		expect(kinds.filter(needsPairing)).toEqual(['not-paired', 'revoked', 'invite-invalid']);
	});

	it('says pair again for a refused key, never reconnect', () => {
		for (const kind of kinds) {
			const line = relayIssueLine(kind, 'oma', true);
			if (needsPairing(kind)) expect(line).toMatchObject({ pairAgain: true, reconnect: false });
			else expect(line?.pairAgain ?? false).toBe(false);
		}
		expect(relayIssueLine('not-paired', 'oma', false)?.text).toBe('This phone is not paired with oma.');
		expect(relayIssueLine('revoked', 'oma', false)?.text).toBe('This phone was revoked on oma.');
		expect(relayIssueLine('hc-missing', 'oma', false)?.text).toBe('herdr-core is not running on oma.');
		expect(relayIssueLine('too-many', 'oma', false)?.text).toContain('Too many open sessions');
		expect(relayIssueLine('protocol-error', 'oma', false)).toBeNull();
		expect(relayIssueLine('protocol-error', 'oma', true)?.reconnect).toBe(true);
		expect(relayIssueLine('network', 'oma', true)).toBeNull();
	});

	it('the session tab shows the relay issue in place of a reconnect spinner', () => {
		const status = tabConnectionStatus({
			state: 'reconnecting',
			error: new Error('relay exited with code 4002'),
			connectedOnce: true,
			relayIssue: relayIssueLine('revoked', 'oma', true),
		});
		expect(status).toEqual({ text: 'This phone was revoked on oma.', detail: null, reconnect: false, pairAgain: true });
		expect(tabConnectionStatus({ state: 'connected', error: null, connectedOnce: true, relayIssue: null })).toBeNull();
	});
});

describe('the minimum relay version', () => {
	it('warns about an older relay only', () => {
		expect(relayVersionOutdated('0.9.0', '1.0.0')).toBe(true);
		expect(relayVersionOutdated('1.0.0', '1.0.0')).toBe(false);
		expect(relayVersionOutdated('v1.2.0', '1.0.0')).toBe(false);
		expect(relayVersionOutdated('dev', '1.0.0')).toBe(false);
		expect(relayVersionOutdated('', '1.0.0')).toBe(false);
	});
});

describe('the mobile connection over a paired relay', () => {
	type Listener = (event: { data?: unknown; code?: number }) => void;
	class Socket {
		static readonly all: Socket[] = [];
		readyState = 0;
		binaryType = '';
		readonly sent: Uint8Array[] = [];
		private readonly listeners = new Map<string, Listener[]>();
		constructor(readonly url: string) {
			Socket.all.push(this);
		}
		addEventListener(type: string, listener: Listener): void {
			this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
		}
		send(data: Uint8Array): void {
			this.sent.push(data);
		}
		close(): void {
			this.readyState = 2;
		}
		emit(type: string, event: { code?: number } = {}): void {
			if (type === 'open') this.readyState = 1;
			for (const listener of this.listeners.get(type) ?? []) listener(event);
		}
	}

	function connect() {
		Socket.all.length = 0;
		const pending = new Map<number, { callback: () => void; ms: number }>();
		let next = 1;
		const lost: RelayCloseKind[] = [];
		const relay = paired();
		const connection = new MobileConnection({
			runtime: { ...newRuntime('herdr-core', 'ssh', []), id: 'rt-1' },
			url: relay.url,
			vaultName: 'hvelv',
			onChange: () => undefined,
			relay: {
				keys: { relayKey: relay.relayKey, device: relay.device, deviceName: 'Pixel', client: 'gjetr test' },
				hostLabel: 'oma',
			},
			onPairingLost: (kind) => lost.push(kind),
			WebSocketImpl: Socket,
			timers: {
				set: (callback, ms) => {
					pending.set(next, { callback, ms });
					return next++;
				},
				clear: (handle) => {
					pending.delete(handle as number);
				},
			},
		});
		connection.start();
		const socket = Socket.all[0];
		if (!socket) throw new Error('no socket');
		return { connection, socket, pending, lost };
	}

	const settle = (): Promise<void> => new Promise((done) => setImmediate(done));

	it('4002: says so, stops redialling, offers Pair again, and dials no more', async () => {
		const { connection, socket, pending, lost } = connect();
		socket.emit('open');
		socket.emit('close', { code: 4002 });
		await settle();
		expect(lost).toEqual(['revoked']);
		expect(connection.client.stopped).toBe(true);
		expect([...pending.values()].filter((entry) => entry.ms < 10_000)).toEqual([]);
		expect(connection.relayIssue).toMatchObject({ text: 'This phone was revoked on oma.', pairAgain: true });
		connection.reconnect();
		connection.resumed();
		await settle();
		expect(Socket.all).toHaveLength(1);
		// A terminal tab's own dial is refused here, never sent.
		connection.transport().spawn([], {});
		expect(Socket.all).toHaveLength(1);
		connection.dispose();
	});

	it('a terminal tab’s own socket closed with 4029 tries again in 10 s and says so; a network drop is left to the session', async () => {
		const { connection } = connect();
		const transport = connection.transport();
		expect(transport.lastClose()).toBeNull();
		transport.spawn([], {});
		const socket = Socket.all[1];
		if (!socket) throw new Error('no terminal socket');
		socket.emit('open');
		socket.emit('close', { code: 4029 });
		await settle();
		expect(transport.lastClose()).toBe('too-many');
		expect(terminalRetry(transport.lastClose(), 'oma')).toEqual({
			delayMs: TOO_MANY_RETRY_MS,
			message: 'Too many open sessions. Trying again in 10 seconds.',
		});
		expect(terminalRetry('network', 'oma')).toBeNull();
		expect(terminalRetry('revoked', 'oma')).toBeNull();
		connection.dispose();
	});

	it('gives every terminal tab the one transport and its link, and closes the link with the connection (ADR-0020)', async () => {
		const { connection } = connect();
		const transport = connection.transport();
		expect(connection.transport()).toBe(transport);
		const link = transport.link;
		if (!link) throw new Error('no link');
		const opening = link.open();
		opening.catch(() => undefined);
		await settle();
		// One socket for the tabs, beside the event connection's.
		expect(Socket.all).toHaveLength(2);
		void link.open().catch(() => undefined);
		await settle();
		expect(Socket.all).toHaveLength(2);
		connection.dispose();
		await expect(link.open()).rejects.toThrow(/closed/);
	});

	it('keeps the core’s version from each hello in its scope, which a controlled start reads (ADR-0021)', () => {
		const { connection } = connect();
		let version = '0.1.22';
		Object.defineProperty(connection.client, 'hello', { get: () => ({ version }) });
		const emit = (connection.client as unknown as { emit(type: string): void }).emit.bind(connection.client);
		emit('connected');
		expect(connection.scope.coreVersion).toBe('0.1.22');
		// A redial may reach an updated core.
		version = '0.1.23';
		emit('connected');
		expect(connection.scope.coreVersion).toBe('0.1.23');
		connection.dispose();
	});

	it('dispose closes every socket it opened: the event connection’s and the terminal link’s, open or still connecting', async () => {
		const { connection, socket } = connect();
		socket.emit('open');
		const link = connection.transport().link;
		if (!link) throw new Error('no link');
		link.open().catch(() => undefined);
		await settle();
		const terminal = Socket.all[1];
		if (!terminal) throw new Error('no terminal socket');
		// The terminal socket is still in CONNECTING.
		connection.dispose();
		expect(Socket.all).toHaveLength(2);
		expect(Socket.all.map((each) => each.readyState)).toEqual([2, 2]);
	});

	it('hands a generation mismatch to the plugin, to say and connect anyway (ADR-0005)', () => {
		const relay = paired();
		const onMismatch = (): void => undefined;
		const connection = new MobileConnection({
			runtime: { ...newRuntime('herdr-core', 'ssh', []), id: 'rt-1' },
			url: relay.url,
			vaultName: 'hvelv',
			onChange: () => undefined,
			relay: { keys: { relayKey: relay.relayKey, device: relay.device, deviceName: 'Pixel', client: 'gjetr test' }, hostLabel: 'oma' },
			onMismatch,
			WebSocketImpl: Socket,
		});
		expect((connection.client as unknown as { options: { onMismatch?: unknown } }).options.onMismatch).toBe(onMismatch);
		connection.dispose();
	});

	it('4029: tries again in 10 s', async () => {
		const { connection, socket, pending } = connect();
		socket.emit('open');
		socket.emit('close', { code: 4029 });
		await settle();
		expect([...pending.values()].map((entry) => entry.ms)).toContain(TOO_MANY_RETRY_MS);
		expect(connection.relayIssue?.text).toContain('Too many open sessions');
		connection.dispose();
	});

	it('4400 twice: redials once at once, then waits for Reconnect', async () => {
		const { connection, socket, pending } = connect();
		socket.emit('open');
		socket.emit('close', { code: 4400 });
		await settle();
		const first = [...pending.entries()].find(([, entry]) => entry.ms === 0);
		if (!first) throw new Error('no redial at once');
		pending.delete(first[0]);
		first[1].callback();
		await settle();
		const second = Socket.all[1];
		if (!second) throw new Error('no second socket');
		second.emit('open');
		second.emit('close', { code: 4400 });
		await settle();
		expect(connection.client.stopped).toBe(true);
		expect(connection.relayIssue).toMatchObject({ reconnect: true, pairAgain: false });
		connection.reconnect();
		await settle();
		expect(Socket.all).toHaveLength(3);
		connection.dispose();
	});
});
