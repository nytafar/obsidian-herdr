/**
 * The mobile half's relay path, instrumented for `relay-bench.mjs` (bundled
 * with esbuild, `obsidian` stubbed). Nothing here reimplements the seam: the
 * connection is the phone's own `MobileConnection` over
 * `webSocketHcProcess` (Noise IK, the relay's wire), pairing is
 * `pairWithRelay`, transcripts go through `HcTranscriptSource` built as
 * `connectionNative` builds it, and prompts through `deliveringSender` over
 * `hcPromptSender`. What is added is only observation: every WebSocket
 * message (ciphertext, both ways), every chunk of hc's stream (plaintext,
 * both ways) and every JSON-RPC call is timestamped.
 *
 * For the "straight to the core" comparison, `directClient` is the same
 * `HcClient` over a local `hc connect` child, as the desktop's local
 * herdr-core runtime runs it.
 */

import { MobileConnection } from '../../src/mobile/connection';
import { HcClient } from '../../src/hc/client';
import type { HcProcess, HcSpawn } from '../../src/hc/connection';
import { spawnHcProcess } from '../../src/hc/spawnProcess';
import { HcTranscriptSource } from '../../src/hc/transcriptSource';
import { HcTranscriptCache } from '../../src/hc/transcriptCache';
import type { HcWebSocketConstructor, HcWebSocketLike, HcWebSocketEvent } from '../../src/hc/webSocketProcess';
import { pairWithRelay } from '../../src/relay/pairing';
import { parsePairLinkText, ClientHandshake } from '../../src/relay/protocol';
import { generateKeyPair, HandshakeState, openTransport, sealTransport } from '../../src/relay/noise';
import { deliveringSender } from '../../src/mobile/promptDelivery';
import { hcPromptSender } from '../../src/hc/actions';
import type { RuntimeConfig } from '../../src/runtimes';
import { openTail, kickAndWait } from './harness';
import { performance } from 'node:perf_hooks';

export const now = (): number => performance.now();
export { pairWithRelay, parsePairLinkText, openTail, kickAndWait, HcTranscriptSource, HcTranscriptCache, generateKeyPair };

// The mobile half times on `window` (`WINDOW_TIMERS`); under Node that is the global.
(globalThis as { window?: unknown }).window ??= globalThis;

// ------------------------------------------------------------------ wire ----

export interface WireEvent {
	at: number;
	dir: 'in' | 'out';
	bytes: number;
	/** Plaintext chunks only: the first bytes, to name the method or reply. */
	preview?: string;
}

/** One socket's life: ciphertext messages each way, and the moments that matter. */
export interface SocketRecord {
	id: number;
	label: string;
	url: string;
	constructed: number;
	opened: number | null;
	closed: number | null;
	closeCode: number | null;
	/** Message 1 sent, message 2 received: the Noise IK round trip. */
	msg1: number | null;
	msg2: number | null;
	messages: WireEvent[];
}

/** One plaintext stream (hc's stdin and stdout through the relay). */
export interface StreamRecord {
	id: number;
	label: string;
	started: number;
	chunks: WireEvent[];
	/** When armed, every stdout chunk is kept (for compression estimates). */
	capture: Uint8Array[] | null;
}

/** Everything the phone puts on and takes off the wire. */
export class Wire {
	readonly sockets: SocketRecord[] = [];
	readonly streams: StreamRecord[] = [];
	label = 'connect';
	/** When set, every ciphertext message received is kept (to show it does not compress). */
	cipherCapture: Uint8Array[] | null = null;

	/** A `WebSocket` constructor that records, over Node's global one. */
	webSocket(): HcWebSocketConstructor {
		const found = (globalThis as { WebSocket?: HcWebSocketConstructor }).WebSocket;
		if (!found) throw new Error('this Node has no global WebSocket');
		const Base: HcWebSocketConstructor = found;
		// eslint-disable-next-line @typescript-eslint/no-this-alias -- the class below records into this wire
		const wire = this;
		return class RecordingWebSocket implements HcWebSocketLike {
			private readonly inner: HcWebSocketLike;
			private readonly record: SocketRecord;
			constructor(url: string, protocols?: string | string[]) {
				this.record = {
					id: wire.sockets.length + 1,
					label: wire.label,
					url,
					constructed: now(),
					opened: null,
					closed: null,
					closeCode: null,
					msg1: null,
					msg2: null,
					messages: [],
				};
				wire.sockets.push(this.record);
				this.inner = new Base(url, protocols);
				// Recorders first, so their timestamps precede the client's handling.
				this.inner.addEventListener('open', () => (this.record.opened = now()));
				this.inner.addEventListener('message', (event: HcWebSocketEvent) => {
					const data = event.data as ArrayBuffer | ArrayBufferView | undefined;
					const bytes = data instanceof ArrayBuffer ? data.byteLength : ArrayBuffer.isView(data) ? data.byteLength : 0;
					const at = now();
					if (wire.cipherCapture && data instanceof ArrayBuffer) wire.cipherCapture.push(new Uint8Array(data.slice(0)));
					this.record.messages.push({ at, dir: 'in', bytes });
					this.record.msg2 ??= at;
				});
				this.inner.addEventListener('close', (event: HcWebSocketEvent) => {
					this.record.closed = now();
					this.record.closeCode = event.code ?? null;
				});
			}
			get binaryType(): string {
				return this.inner.binaryType;
			}
			set binaryType(value: string) {
				this.inner.binaryType = value;
			}
			get readyState(): number {
				return this.inner.readyState;
			}
			send(data: Uint8Array): void {
				const at = now();
				this.record.msg1 ??= at;
				this.record.messages.push({ at, dir: 'out', bytes: data.byteLength });
				this.inner.send(data);
			}
			close(code?: number, reason?: string): void {
				this.inner.close(code, reason);
			}
			addEventListener(type: 'open' | 'message' | 'error' | 'close', listener: (event: HcWebSocketEvent) => void): void {
				this.inner.addEventListener(type, listener);
			}
		};
	}

	/** Wraps an hc process (the relay's, or a local `hc connect`) to record its plaintext. */
	tap(process: HcProcess, label = this.label): { process: HcProcess; record: StreamRecord } {
		const record: StreamRecord = { id: this.streams.length + 1, label, started: now(), chunks: [], capture: null };
		this.streams.push(record);
		const preview = (chunk: Uint8Array): string => Buffer.from(chunk.subarray(0, 160)).toString('latin1');
		process.onStdout((chunk) => {
			record.chunks.push({ at: now(), dir: 'in', bytes: chunk.length, preview: preview(chunk) });
			if (record.capture) record.capture.push(new Uint8Array(chunk));
		});
		return {
			record,
			process: {
				...process,
				write: (data: Uint8Array) => {
					record.chunks.push({ at: now(), dir: 'out', bytes: data.length, preview: preview(data) });
					process.write(data);
				},
			},
		};
	}
}

/** Bytes and messages each way on `sockets` (or `streams`) after `since`. */
export function tally(events: WireEvent[], since = -Infinity, until = Infinity): { in: number; out: number; msgsIn: number; msgsOut: number } {
	const out = { in: 0, out: 0, msgsIn: 0, msgsOut: 0 };
	for (const e of events) {
		if (e.at < since || e.at > until) continue;
		if (e.dir === 'in') {
			out.in += e.bytes;
			out.msgsIn++;
		} else {
			out.out += e.bytes;
			out.msgsOut++;
		}
	}
	return out;
}

// ------------------------------------------------------------------ RPCs ----

export interface RpcRecord {
	method: string;
	/** `file.read`'s offset and limit, for the per-read table. */
	params?: string;
	sent: number;
	answered: number | null;
	ok: boolean;
	error?: string;
}

/** Wraps `client.request` in place, so every caller (scope, source, sender) is seen. */
export function instrument(client: HcClient, rpcs: RpcRecord[]): void {
	const request = client.request.bind(client);
	client.request = <T>(method: string, params?: unknown): Promise<T> => {
		const record: RpcRecord = { method, sent: now(), answered: null, ok: false };
		if (method === 'file.read' && params && typeof params === 'object') {
			const p = params as { offset?: unknown; limit?: unknown };
			record.params = `offset ${String(p.offset)}, limit ${String(p.limit)}`;
		}
		rpcs.push(record);
		return request<T>(method, params).then(
			(value) => {
				record.answered = now();
				if (method === 'file.read' && value && typeof value === 'object') {
					const v = value as { text?: unknown; first?: unknown; last?: unknown };
					record.params += ` → lines ${String(v.first)}–${String(v.last)}, ${typeof v.text === 'string' ? v.text.length : 0} chars`;
				}
				record.ok = true;
				return value;
			},
			(error: unknown) => {
				record.answered = now();
				record.error = error instanceof Error ? error.message : String(error);
				throw error;
			},
		);
	};
}

// -------------------------------------------------------- mobile connect ----

export interface Mark {
	at: number;
	what: string;
}

export interface RelayKeys {
	relayKey: Uint8Array;
	device: { publicKey: Uint8Array; privateKey: Uint8Array };
	deviceName: string;
}

export interface MobileConnected {
	t0: number;
	marks: Mark[];
	rpcs: RpcRecord[];
	connection: MobileConnection;
	events: { at: number; type: string; address: string | null }[];
	snapshots: { at: number; terminals: number }[];
	/** The last snapshot's terminals, as the client handed them over. */
	lastSnapshot: unknown[];
	connectedAt: number[];
	/** Resolves the next time the list is available (snapshot in and spaces read) after `since`. */
	listAvailable(since: number, timeoutMs?: number): Promise<number>;
	dispose(): void;
}

let dialPatched = false;
let currentWire: Wire | null = null;

/**
 * Taps the plaintext of every dial a `MobileConnection` makes (its event
 * connection and any terminal transport), by wrapping its private `dial`.
 */
function patchDial(): void {
	if (dialPatched) return;
	dialPatched = true;
	const proto = MobileConnection.prototype as unknown as { dial: (...args: unknown[]) => HcProcess };
	const dial = proto.dial;
	proto.dial = function (this: MobileConnection, ...args: unknown[]): HcProcess {
		const process = dial.apply(this, args);
		return currentWire ? currentWire.tap(process).process : process;
	};
}

export interface MobileConnectOptions {
	url: string;
	keys: RelayKeys;
	wire: Wire;
	/** The runtime's space and the vault's folder on the host, as a pairing link gives them. */
	space?: string;
	remoteVaultPath?: string;
	timeoutMs?: number;
}

/**
 * The phone's connect, as `src/mobile/plugin.ts` runs it: a new
 * `MobileConnection`, `start()`, and the list is there once the snapshot has
 * come and `doc.get herdr-app` has given the spaces.
 */
export async function mobileConnect(options: MobileConnectOptions): Promise<MobileConnected> {
	patchDial();
	currentWire = options.wire;
	const t0 = now();
	const marks: Mark[] = [];
	const rpcs: RpcRecord[] = [];
	const events: MobileConnected['events'] = [];
	const snapshots: MobileConnected['snapshots'] = [];
	const connectedAt: number[] = [];
	const mark = (what: string): void => {
		marks.push({ at: now() - t0, what });
	};
	const runtime: RuntimeConfig = {
		id: 'bench-relay',
		name: 'bench',
		kind: 'herdr-core',
		target: 'local',
		host: '',
		binary: '',
		socketPath: '',
		remoteVaultPath: options.remoteVaultPath ?? '',
		workspace: options.space ?? '',
	};
	let spacesAt: number[] = [];
	const waiters: { since: number; resolve: (at: number) => void }[] = [];
	const check = (): void => {
		for (const waiter of [...waiters]) {
			const snap = snapshots.find((s) => s.at >= waiter.since);
			const spaces = spacesAt.find((at) => at >= waiter.since);
			if (snap && spaces !== undefined) {
				waiters.splice(waiters.indexOf(waiter), 1);
				waiter.resolve(Math.max(snap.at, spaces));
			}
		}
	};
	const connection = new MobileConnection({
		runtime,
		url: options.url,
		vaultName: 'vault',
		onChange: () => undefined,
		relay: {
			keys: { relayKey: options.keys.relayKey, device: options.keys.device, deviceName: options.keys.deviceName, client: 'gjetr bench' },
			hostLabel: 'bench',
		},
		WebSocketImpl: options.wire.webSocket(),
	});
	instrument(connection.client, rpcs);
	// `doc.get herdr-app` answered and given to the scope: the spaces are read.
	const setSpaces = connection.scope.setSpaces.bind(connection.scope);
	connection.scope.setSpaces = (...args: Parameters<typeof setSpaces>) => {
		const result = setSpaces(...args);
		spacesAt.push(now());
		mark('spaces read (doc.get answered)');
		check();
		return result;
	};
	const held: { last: unknown[] } = { last: [] };
	connection.client.on('snapshot', (_seq, terminals) => {
		held.last = terminals;
		snapshots.push({ at: now(), terminals: terminals.length });
		mark(`snapshot (${terminals.length} terminals)`);
		check();
	});
	connection.client.on('connected', () => {
		connectedAt.push(now());
		mark('connected (subscribe answered)');
	});
	connection.client.on('event', (event) => {
		events.push({ at: now(), type: event.type, address: typeof event.terminal === 'string' ? event.terminal : null });
	});
	const listAvailable = (since: number, timeoutMs = options.timeoutMs ?? 30000): Promise<number> =>
		new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`list not available in ${timeoutMs} ms`)), timeoutMs);
			waiters.push({
				since,
				resolve: (at) => {
					clearTimeout(timer);
					resolve(at);
				},
			});
			check();
		});
	mark('start()');
	connection.start();
	await listAvailable(t0);
	mark('agent list available');
	return {
		t0,
		marks,
		rpcs,
		connection,
		events,
		snapshots,
		get lastSnapshot() {
			return held.last;
		},
		connectedAt,
		listAvailable,
		dispose: () => {
			spacesAt = [];
			connection.dispose();
		},
	};
}

/**
 * The transcript source the phone's native view reads with
 * (`connectionNative`): with `cache`, the device-wide cache the app keeps
 * across connections (`TRANSCRIPT_CACHE`, keyed by runtime id); without it,
 * a cache of its own, so the open is cold.
 */
export function mobileSource(connected: MobileConnected, cache?: HcTranscriptCache): HcTranscriptSource {
	const client = connected.connection.client;
	return new HcTranscriptSource({ request: (method, params) => client.request(method, params) }, connected.connection.scope, {
		timers: { set: (callback, ms) => setTimeout(callback, ms), clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) },
		...(cache ? { cache, cacheKey: connected.connection.runtime.id } : {}),
	});
}

/** The phone's prompt sender (`connectionSenders`): `deliveringSender` over `hcPromptSender`. */
export function mobileSender(connected: MobileConnected): ReturnType<typeof deliveringSender> {
	return deliveringSender({
		client: () => connected.connection.client,
		inner: (client) => hcPromptSender(client),
		texts: () => [],
	});
}

// ---------------------------------------------------------------- direct ----

export interface DirectConnected {
	client: HcClient;
	rpcs: RpcRecord[];
	events: { at: number; type: string; address: string | null }[];
	stream: StreamRecord;
	t0: number;
	hello: number;
	connected: number;
	dispose(): void;
}

/** The same client straight over a local `hc connect`, as a desktop local runtime runs it. */
export async function directConnect(hcPath: string, wire: Wire): Promise<DirectConnected> {
	const rpcs: RpcRecord[] = [];
	const events: DirectConnected['events'] = [];
	let stream: StreamRecord | null = null;
	const spawn: HcSpawn = (argv, env) => {
		const tapped = wire.tap(spawnHcProcess(argv, env), 'direct');
		stream = tapped.record;
		return tapped.process;
	};
	const client = new HcClient({ argv: [hcPath, 'connect'], spawn });
	instrument(client, rpcs);
	client.on('event', (event) => {
		events.push({ at: now(), type: event.type, address: typeof event.terminal === 'string' ? event.terminal : null });
	});
	const t0 = now();
	await client.ping();
	const hello = now();
	const up = new Promise<void>((resolve) => client.on('connected', () => resolve()));
	client.subscribe();
	await up;
	return { client, rpcs, events, stream: stream!, t0, hello, connected: now(), dispose: () => client.dispose() };
}

/** One request's round trip, in ms. */
export async function timeRequest(client: Pick<HcClient, 'request'>, method: string, params: unknown = {}): Promise<number> {
	const t = now();
	await client.request(method, params);
	return now() - t;
}

/** Waits for an event matching `match` that arrived at or after `since`. */
export function waitEvent(
	events: { at: number; type: string; address: string | null }[],
	match: (event: { type: string; address: string | null }) => boolean,
	since: number,
	timeoutMs = 15000,
): Promise<number> {
	return new Promise((resolve, reject) => {
		const started = now();
		const poll = (): void => {
			const hit = events.find((event) => event.at >= since && match(event));
			if (hit) return resolve(hit.at);
			if (now() - started > timeoutMs) return reject(new Error('event did not come'));
			setTimeout(poll, 1);
		};
		poll();
	});
}

// ---------------------------------------------------------------- crypto ----

/**
 * The phone's own crypto, in this Node: one IK handshake's client half
 * against a responder in-process, and ChaCha20-Poly1305 transport
 * throughput (`@noble`, pure JS, as on the phone).
 */
export function cryptoCost(mb = 8): { handshakeMs: number; sealMBps: number; openMBps: number } {
	const relay = generateKeyPair();
	const device = generateKeyPair();
	const t = now();
	const client = new ClientHandshake({ mode: 'session', relayKey: relay.publicKey, device, deviceName: 'bench', client: 'bench' });
	const responder = new HandshakeState({
		pattern: 'IK',
		initiator: false,
		prologue: new TextEncoder().encode('gjetr-relay/1 gjetr-relay.1'),
		s: relay,
	});
	responder.readMessage(client.first);
	const reply = responder.writeMessage(new TextEncoder().encode('{"relay":"x","device_id":"d"}'));
	const { transport } = client.readReply(reply);
	const handshakeMs = now() - t;
	const responderPair = responder.split();
	const chunk = new Uint8Array(65519).fill(97);
	const count = Math.ceil((mb * 1048576) / chunk.length);
	const sealed: Uint8Array[] = [];
	let t1 = now();
	for (let i = 0; i < count; i++) sealed.push(sealTransport(responderPair.send, chunk));
	const sealMs = now() - t1;
	t1 = now();
	for (const message of sealed) openTransport(transport.receive, message);
	const openMs = now() - t1;
	const total = (count * chunk.length) / 1048576;
	return { handshakeMs, sealMBps: total / (sealMs / 1000), openMBps: total / (openMs / 1000) };
}
