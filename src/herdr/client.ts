/**
 * herdr JSON API client (PRD M1, M3, M4; contract in PRD section 7 and
 * notes/herdr-api.md).
 *
 * Framing, verified against herdr 0.8.0 `src/api/server.rs`:
 * the server reads exactly ONE request line per connection and never reads
 * again. Pipelining `ping` then `pane.list` on one socket returns only the pong.
 * So:
 *
 *   - `request()` opens a fresh `net.createConnection`, writes one JSON line,
 *     reads one line, and closes. No multiplexing, no keep-alive.
 *   - `events.subscribe` is the only long-lived connection: it answers
 *     `{"id":…,"result":{"type":"subscription_started"}}` and then streams
 *     event lines. That stream is what reconnects with backoff.
 *
 * Ids are still sent and echoed, but parse-stage errors come back with `id: ""`,
 * so a single-request connection matches on "the first line back", not on the id.
 *
 * Everything here is Node-side (`node:net`); it must stay importable from plain
 * node so the tests can drive it against a fake NDJSON server on a temp socket.
 */

import { connect, type Socket } from 'node:net';
import { homedir } from 'node:os';

import { ipcPath } from '../platform';
import { LineSplitter } from './lineSplitter';
import { herdrVersionAtLeast } from './version';
import {
	HERDR_PROTOCOL,
	type AgentInfo,
	type HerdrMethod,
	type PaneInfo,
	type SessionSnapshot,
	type PaneProcessInfo,
	type Subscription,
	type WorkspaceInfo,
} from './types.gen';

import { clearTimer, setTimer } from '../timers';

/** Request line cap on the server side; keep well under it. */
export const MAX_REQUEST_BYTES = 1024 * 1024;
/** A single event line: layout snapshots and session snapshots can be large. */
export const MAX_LINE_BYTES = 32 * 1024 * 1024;

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_BACKOFF_MS = 500;
const DEFAULT_MAX_BACKOFF_MS = 30_000;

/** An error carrying herdr's own `error.code`, or a locally minted one. */
export class HerdrError extends Error {
	readonly code: string;
	readonly method?: string;

	constructor(code: string, message: string, method?: string) {
		super(message);
		this.name = 'HerdrError';
		this.code = code;
		this.method = method;
	}

	/**
	 * herdr rejects an unknown method at deserialisation time, as
	 * `invalid_request` with "unknown variant `x`, expected one of …". PRD M3
	 * wants that to disable one action, not the connection.
	 */
	get isUnsupportedMethod(): boolean {
		// 0.9.2+ answers a method it has removed (`pane.graphics.*`) with its own
		// code, `unknown_method`, verified against herdr 0.9.5.
		if (this.code === 'unknown_method') return true;
		return this.code === 'invalid_request' && this.message.includes('unknown variant');
	}
}

/**
 * herdr 0.9.2+ ends a subscription whose reader fell behind the server's
 * retained event history with this error code, then closes the stream. The
 * events in between are gone: the client resubscribes and the `connected` edge
 * re-snapshots (`docs/architecture.md`, "When the stream loses events").
 */
export const EVENTS_LOST_CODE = 'events_lost';

/** Codes minted by the client itself, never by the server. */
export const CLIENT_ERROR_CODES = {
	timeout: 'client_timeout',
	connect: 'client_connect_failed',
	protocol: 'client_protocol_error',
	disposed: 'client_disposed',
} as const;

export interface ProtocolMismatch {
	/** Protocol the running server reports. */
	server: number;
	/** Protocol this bundle's generated types were built against. */
	expected: number;
	version: string;
}

/** What the last successful `ping()` said about the server. */
export interface ServerInfo {
	/** Release version, `"0.9.5"`; `"unknown"` when the pong carried none. */
	version: string;
	/** Protocol number, or null when the pong carried none. */
	protocol: number | null;
	capabilities: Record<string, unknown> | null;
}

/** Lifecycle event stream states, surfaced for the settings tab and list header. */
export type EventStreamState = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'closed';

export interface HerdrClientOptions {
	/** Unix socket path. `~` is expanded. */
	socketPath: string;
	/** Per-request timeout, connect plus response. */
	requestTimeoutMs?: number;
	/** First reconnect delay for the event stream; doubles up to the max. */
	backoffMs?: number;
	maxBackoffMs?: number;
	/**
	 * Called once per successful `ping()` whose protocol differs from the one the
	 * bundle was generated against. A warning, never a refusal (PRD M3).
	 */
	onProtocolMismatch?: (mismatch: ProtocolMismatch) => void;
	/** Protocol to compare against. Defaults to the generated `HERDR_PROTOCOL`. */
	expectedProtocol?: number;
	/**
	 * Called the first time an optional method turns out to be unsupported
	 * (PRD M3): the feature that needs it is switched off, once, visibly.
	 */
	onUnsupportedMethod?: (method: string) => void;
}

/** `{"type":"pong",…}` as returned by `ping`. */
export interface PongResult {
	type: 'pong';
	version: string;
	protocol: number;
	capabilities?: Record<string, unknown> | null;
}

/**
 * A push line from the event stream. Lifecycle events use snake_case names
 * (`pane_updated`); subscription-specific events keep the dotted name
 * (`pane.agent_status_changed`). Both arrive on the same stream.
 */
export interface HerdrEvent {
	event: string;
	data: Record<string, unknown>;
}

/** Meta events the client emits itself, alongside server event names. */
export interface ClientEventMap {
	/** The event stream is up and every subscription has been re-sent. */
	connected: [];
	/** The event stream dropped; a reconnect is scheduled unless disposed. */
	disconnected: [error: Error | null];
	/** Non-fatal problem: bad line, oversized line, failed re-subscribe. */
	error: [error: Error];
	/**
	 * herdr ended the subscription with `events_lost` (0.9.2+): events were
	 * dropped. The client resubscribes at once; the next `connected` is the cue
	 * to re-snapshot, which a `connected` listener already does.
	 */
	eventsLost: [error: HerdrError];
}

/**
 * A generated method name, or any other string: a newer herdr knows methods this
 * bundle's schema does not, and an unknown one is an ordinary error (PRD M3).
 * The intersection keeps editor completion for the known names.
 */
export type HerdrMethodName = HerdrMethod | (string & Record<never, never>);

/** A server event name, or `'*'` for every event. */
export type EventName = string;

type EventHandler = (event: HerdrEvent) => void;
type MetaHandler = (...args: never[]) => void;
export type Unsubscribe = () => void;

/** Expands a leading `~` and nothing else; herdr paths are otherwise absolute. */
export function expandHome(path: string): string {
	if (path === '~') return homedir();
	if (path.startsWith('~/')) return `${homedir()}/${path.slice(2)}`;
	return path;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Turns one response line into a result, or throws a `HerdrError`.
 * Unknown fields are ignored by construction: nothing is validated beyond the
 * `result` / `error` split (PRD M3).
 */
export function parseResponse<T>(line: string, method?: string): T {
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch {
		throw new HerdrError(
			CLIENT_ERROR_CODES.protocol,
			`herdr sent a non-JSON response: ${line.slice(0, 200)}`,
			method,
		);
	}
	if (!isRecord(parsed)) {
		throw new HerdrError(CLIENT_ERROR_CODES.protocol, 'herdr sent a non-object response', method);
	}
	const error = parsed.error;
	if (isRecord(error)) {
		const code = typeof error.code === 'string' ? error.code : 'unknown';
		const message = typeof error.message === 'string' ? error.message : 'herdr returned an error';
		throw new HerdrError(code, message, method);
	}
	if (!('result' in parsed)) {
		throw new HerdrError(
			CLIENT_ERROR_CODES.protocol,
			'herdr response had neither result nor error',
			method,
		);
	}
	return parsed.result as T;
}

/**
 * An error response on an acknowledged event stream: the server ends a
 * subscription this way (`events_lost`, `server_unavailable`) and closes.
 * Null for anything else, events included.
 */
export function parseStreamError(line: string): HerdrError | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch {
		return null;
	}
	if (!isRecord(parsed) || 'event' in parsed || !isRecord(parsed.error)) return null;
	try {
		parseResponse(line, 'events.subscribe');
	} catch (error) {
		if (error instanceof HerdrError) return error;
	}
	return null;
}

/** Classifies a push line. `id` present means it is an RPC reply, not an event. */
export function parseEventLine(line: string): HerdrEvent | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch {
		return null;
	}
	if (!isRecord(parsed) || typeof parsed.event !== 'string') return null;
	const data = isRecord(parsed.data) ? parsed.data : {};
	return { event: parsed.event, data };
}

export type { Subscription };

export class HerdrClient {
	private socketPath: string;
	private readonly requestTimeoutMs: number;
	private readonly backoffMs: number;
	private readonly maxBackoffMs: number;
	private readonly expectedProtocol: number;
	private readonly onProtocolMismatch?: (mismatch: ProtocolMismatch) => void;
	private readonly onUnsupportedMethod?: (method: string) => void;
	/** Methods this server rejected as unknown; never retried (PRD M3). */
	private readonly unsupported = new Set<string>();

	private nextId = 1;
	private disposed = false;
	/**
	 * Aborts for requests still waiting on a socket. `dispose()` runs them so a
	 * cancelled request rejects at once instead of surviving until its answer
	 * or timeout and updating status that no longer belongs to it (issue #57).
	 */
	private readonly pendingRequests = new Set<() => void>();

	private stream: Socket | null = null;
	private streamState: EventStreamState = 'idle';
	private reconnectTimer: ReturnType<typeof setTimer> | null = null;
	private currentBackoff: number;
	private subscriptions: Subscription[] = [];
	private readonly handlers = new Map<string, Set<EventHandler | MetaHandler>>();

	/** Last mismatch seen by `ping()`, for the settings tab. */
	lastMismatch: ProtocolMismatch | null = null;

	/** What the last successful `ping()` reported; null before the first. */
	private server: ServerInfo | null = null;

	constructor(options: HerdrClientOptions) {
		this.socketPath = expandHome(options.socketPath);
		this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
		this.backoffMs = options.backoffMs ?? DEFAULT_BACKOFF_MS;
		this.maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
		this.currentBackoff = this.backoffMs;
		this.expectedProtocol = options.expectedProtocol ?? HERDR_PROTOCOL;
		this.onProtocolMismatch = options.onProtocolMismatch;
		this.onUnsupportedMethod = options.onUnsupportedMethod;
	}

	/** Socket path in use, already `~`-expanded. */
	get socket(): string {
		return this.socketPath;
	}

	get eventStreamState(): EventStreamState {
		return this.streamState;
	}

	/**
	 * Version, protocol and capabilities from the last successful `ping()`, or
	 * null before one answered. Protocol alone cannot tell 0.9.0 from 0.9.5
	 * (both report 22); the version can.
	 */
	get serverInfo(): ServerInfo | null {
		return this.server;
	}

	/** Server version from the last `ping()`, or null before one answered. */
	get serverVersion(): string | null {
		return this.server?.version ?? null;
	}

	/**
	 * True when the server is herdr `minimum` (`"0.9.2"`) or newer, judged by
	 * the last `ping()`. False before a ping answered or when the version is
	 * unreadable, so a gated feature stays off until the build is known.
	 */
	supportsVersion(minimum: string): boolean {
		return herdrVersionAtLeast(this.server?.version, minimum);
	}

	/** Points the client at another socket. Reconnects the stream if one is up. */
	setSocketPath(path: string): void {
		const expanded = expandHome(path);
		if (expanded === this.socketPath) return;
		this.socketPath = expanded;
		if (this.stream || this.reconnectTimer) {
			this.closeStream(null);
			this.openStream();
		}
	}

	/**
	 * One request over its own connection (see the framing note at the top).
	 *
	 * @throws HerdrError with the server's `error.code`, or one of
	 *   `CLIENT_ERROR_CODES` for connect failures and timeouts.
	 */
	request<T = unknown>(method: HerdrMethodName, params: unknown = {}): Promise<T> {
		if (this.disposed) {
			return Promise.reject(
				new HerdrError(CLIENT_ERROR_CODES.disposed, 'herdr client is disposed', method),
			);
		}
		const id = String(this.nextId++);
		// `params` is mandatory even for `ping`: omitting the key is a parse error.
		const line = `${JSON.stringify({ id, method, params: params ?? {} })}\n`;
		if (Buffer.byteLength(line) > MAX_REQUEST_BYTES) {
			return Promise.reject(
				new HerdrError(CLIENT_ERROR_CODES.protocol, 'request line is too large', method),
			);
		}

		return new Promise<T>((resolve, reject) => {
			const socket = connect(ipcPath(this.socketPath, process.platform));
			const splitter = new LineSplitter(MAX_LINE_BYTES);
			let settled = false;

			const timer = setTimer(() => {
				finish(
					new HerdrError(
						CLIENT_ERROR_CODES.timeout,
						`herdr did not answer ${method} within ${this.requestTimeoutMs} ms`,
						method,
					),
				);
			}, this.requestTimeoutMs);

			const abort = () =>
				finish(new HerdrError(CLIENT_ERROR_CODES.disposed, 'herdr client is disposed', method));
			const pending = this.pendingRequests;
			pending.add(abort);

			function finish(error: Error | null, result?: T): void {
				if (settled) return;
				settled = true;
				pending.delete(abort);
				clearTimer(timer);
				socket.destroy();
				if (error) reject(error);
				else resolve(result as T);
			}

			socket.on('connect', () => {
				// The server has a read timeout on the first line: write immediately.
				socket.write(line);
			});
			socket.on('data', (chunk: Buffer) => {
				let oversizedError: HerdrError | null = null;
				const lines = splitter.push(chunk, (bytes) => {
					oversizedError = new HerdrError(
						CLIENT_ERROR_CODES.protocol,
						`herdr sent an oversized line (${bytes} bytes)`,
						method,
					);
				});
				if (oversizedError) {
					finish(oversizedError);
					return;
				}
				// Match the first line back, not the id: parse errors echo `id: ""`.
				const first = lines.find((candidate) => candidate.length > 0);
				if (first === undefined) return;
				try {
					finish(null, parseResponse<T>(first, method));
				} catch (error) {
					finish(error as Error);
				}
			});
			socket.on('error', (error: NodeJS.ErrnoException) => {
				finish(
					new HerdrError(
						CLIENT_ERROR_CODES.connect,
						`cannot reach herdr at ${this.socketPath}: ${error.message}`,
						method,
					),
				);
			});
			socket.on('close', () => {
				finish(
					new HerdrError(
						CLIENT_ERROR_CODES.protocol,
						`herdr closed the connection without answering ${method}`,
						method,
					),
				);
			});
		});
	}

	/**
	 * `ping`, and the protocol comparison PRD M3 asks for. A mismatch calls
	 * `onProtocolMismatch` and is recorded; it never rejects. The version and
	 * capabilities are recorded too, for {@link serverInfo} and
	 * {@link supportsVersion}.
	 */
	async ping(): Promise<PongResult> {
		const pong = await this.request<PongResult>('ping', {});
		this.server = {
			version: typeof pong.version === 'string' ? pong.version : 'unknown',
			protocol: typeof pong.protocol === 'number' ? pong.protocol : null,
			capabilities: isRecord(pong.capabilities) ? pong.capabilities : null,
		};
		if (typeof pong.protocol === 'number' && pong.protocol !== this.expectedProtocol) {
			const mismatch: ProtocolMismatch = {
				server: pong.protocol,
				expected: this.expectedProtocol,
				version: typeof pong.version === 'string' ? pong.version : 'unknown',
			};
			this.lastMismatch = mismatch;
			this.onProtocolMismatch?.(mismatch);
		} else {
			this.lastMismatch = null;
		}
		return pong;
	}

	/** `workspace.list`. */
	async listWorkspaces(): Promise<WorkspaceInfo[]> {
		const result = await this.request<{ workspaces?: WorkspaceInfo[] }>('workspace.list', {});
		return result.workspaces ?? [];
	}

	/** `pane.list`, optionally scoped to one workspace server-side. */
	async listPanes(workspaceId?: string): Promise<PaneInfo[]> {
		const result = await this.request<{ panes?: PaneInfo[] }>('pane.list', {
			workspace_id: workspaceId ?? null,
		});
		return result.panes ?? [];
	}

	/**
	 * `pane.process_info`: a pane's shell and foreground processes, each with
	 * pid, name, argv and cwd (issue #132). Null when herdr does not have the
	 * method; other errors reject.
	 */
	async paneProcessInfo(paneId: string): Promise<PaneProcessInfo | null> {
		const result = await this.requestOptional<{ process_info?: PaneProcessInfo }>('pane.process_info', {
			pane_id: paneId,
		});
		return result?.process_info ?? null;
	}

	/**
	 * `agent.list`. Only agents carry the user-visible name; `PaneInfo` does not.
	 *
	 * Optional (PRD M3): a server without the method says so once through
	 * `onUnsupportedMethod` and then answers `[]` without touching the wire, so
	 * rows fall back to titles instead of the whole prime failing.
	 */
	async listAgents(): Promise<AgentInfo[]> {
		const result = await this.requestOptional<{ agents?: AgentInfo[] }>('agent.list', {});
		return result?.agents ?? [];
	}

	/**
	 * `session.snapshot`: workspaces, panes and agents in one round trip instead
	 * of three (PRD section 7). Optional — an older or stripped-down server that
	 * does not know the method returns null and the caller falls back to the
	 * three list calls.
	 */
	snapshot(): Promise<SessionSnapshot | null> {
		return this.requestOptional<{ snapshot?: SessionSnapshot }>('session.snapshot', {}).then(
			(result) => result?.snapshot ?? null,
		);
	}

	/**
	 * A call the plugin can live without (PRD M3). An unsupported method resolves
	 * to `null`, is remembered so the wire is never touched for it again, and is
	 * reported once through {@link HerdrClientOptions.onUnsupportedMethod}. Every
	 * other error still rejects — a socket problem is not a missing feature.
	 */
	async requestOptional<T = unknown>(
		method: HerdrMethodName,
		params: unknown = {},
	): Promise<T | null> {
		if (this.unsupported.has(method)) return null;
		try {
			return await this.request<T>(method, params);
		} catch (error) {
			if (error instanceof HerdrError && error.isUnsupportedMethod) {
				this.unsupported.add(method);
				this.onUnsupportedMethod?.(method);
				return null;
			}
			throw error;
		}
	}

	/** True once {@link requestOptional} has seen herdr reject this method. */
	isUnsupported(method: HerdrMethodName): boolean {
		return this.unsupported.has(method);
	}

	/**
	 * Registers a handler for a server event name (`pane_updated`,
	 * `pane.agent_status_changed`), for `'*'` (every event), or for one of the
	 * client meta events in `ClientEventMap`.
	 *
	 * @returns an unsubscribe function. Safe to call twice.
	 */
	on<K extends keyof ClientEventMap>(
		type: K,
		handler: (...args: ClientEventMap[K]) => void,
	): Unsubscribe;
	on(type: EventName, handler: EventHandler): Unsubscribe;
	on(type: string, handler: EventHandler | MetaHandler): Unsubscribe {
		let set = this.handlers.get(type);
		if (!set) {
			set = new Set();
			this.handlers.set(type, set);
		}
		set.add(handler);
		let live = true;
		return () => {
			if (!live) return;
			live = false;
			const current = this.handlers.get(type);
			current?.delete(handler);
			if (current && current.size === 0) this.handlers.delete(type);
		};
	}

	/**
	 * Adds subscriptions and makes sure the event stream is up. Subscriptions
	 * accumulate and are re-sent verbatim after every reconnect (PRD M4:
	 * nothing arrives before subscribing).
	 */
	subscribe(subscriptions: Subscription[]): void {
		if (this.disposed) return;
		const seen = new Set(this.subscriptions.map((sub) => JSON.stringify(sub)));
		let added = false;
		for (const sub of subscriptions) {
			const key = JSON.stringify(sub);
			if (seen.has(key)) continue;
			seen.add(key);
			this.subscriptions.push(sub);
			added = true;
		}
		if (this.stream && added) {
			// The stream connection is also single-request: new subscriptions need a
			// fresh one. Cheap, and only happens when the view set changes.
			this.closeStream(null);
			this.openStream();
			return;
		}
		if (!this.stream && !this.reconnectTimer) this.openStream();
	}

	/** Drops every subscription and closes the event stream. */
	unsubscribeAll(): void {
		this.subscriptions = [];
		this.closeStream(null);
	}

	/**
	 * Closes the event stream, rejects every pending request with
	 * `client_disposed` and refuses further ones.
	 */
	dispose(): void {
		this.disposed = true;
		this.subscriptions = [];
		this.closeStream(null);
		this.handlers.clear();
		for (const abort of [...this.pendingRequests]) abort();
		this.pendingRequests.clear();
	}

	private openStream(): void {
		if (this.disposed || this.stream || this.subscriptions.length === 0) return;
		this.streamState = this.streamState === 'reconnecting' ? 'reconnecting' : 'connecting';

		const socket = connect(ipcPath(this.socketPath, process.platform));
		this.stream = socket;
		const splitter = new LineSplitter(MAX_LINE_BYTES);
		let acked = false;

		socket.on('connect', () => {
			const id = String(this.nextId++);
			socket.write(
				`${JSON.stringify({
					id,
					method: 'events.subscribe',
					params: { subscriptions: this.subscriptions },
				})}\n`,
			);
		});

		socket.on('data', (chunk: Buffer) => {
			let oversizedError: HerdrError | null = null;
			const lines = splitter.push(chunk, (bytes) => {
				oversizedError = new HerdrError(
					CLIENT_ERROR_CODES.protocol,
					`herdr sent an oversized line (${bytes} bytes)`,
					'events.subscribe',
				);
			});
			if (oversizedError) {
				this.emitError(oversizedError);
				socket.destroy();
				return;
			}
			for (const line of lines) {
				if (line.length === 0) continue;
				if (!acked) {
					acked = true;
					try {
						parseResponse(line, 'events.subscribe');
					} catch (error) {
						// A rejected subscribe is worth reporting, but the stream still
						// reconnects: the server may simply have been restarting.
						this.emitError(error as Error);
						socket.destroy();
						return;
					}
					this.streamState = 'open';
					this.currentBackoff = this.backoffMs;
					this.emitMeta('connected');
					continue;
				}
				const streamError = parseStreamError(line);
				if (streamError) {
					this.endStream(socket, streamError);
					return;
				}
				const event = parseEventLine(line);
				if (!event) continue;
				this.dispatch(event);
			}
		});

		socket.on('error', (error: Error) => {
			if (this.stream !== socket) return;
			this.stream = null;
			this.emitMeta('disconnected', error);
			this.scheduleReconnect();
		});

		socket.on('close', () => {
			if (this.stream !== socket) return;
			this.stream = null;
			this.emitMeta('disconnected', null);
			this.scheduleReconnect();
		});
	}

	/**
	 * The server ended an acknowledged subscription with an error line. herdr
	 * closes the connection after it, but the client does not wait for that.
	 * `events_lost` resubscribes at once, without backoff and without an error
	 * on the disconnect: nothing is wrong with the connection, the picture is
	 * just stale until the `connected` edge re-snapshots it. Any other code
	 * reconnects with the usual backoff and is reported.
	 */
	private endStream(socket: Socket, error: HerdrError): void {
		if (this.stream !== socket) return;
		this.stream = null;
		socket.removeAllListeners();
		socket.on('error', () => undefined);
		socket.destroy();
		const lost = error.code === EVENTS_LOST_CODE;
		if (lost) this.emitMeta('eventsLost', error);
		else this.emitError(error);
		this.emitMeta('disconnected', lost ? null : error);
		this.scheduleReconnect(lost ? 0 : undefined);
	}

	private scheduleReconnect(delayOverride?: number): void {
		if (this.disposed || this.reconnectTimer || this.subscriptions.length === 0) {
			if (!this.disposed && this.subscriptions.length === 0) this.streamState = 'idle';
			return;
		}
		this.streamState = 'reconnecting';
		const delay = delayOverride ?? this.currentBackoff;
		if (delayOverride === undefined) {
			this.currentBackoff = Math.min(this.currentBackoff * 2, this.maxBackoffMs);
		}
		this.reconnectTimer = setTimer(() => {
			this.reconnectTimer = null;
			this.openStream();
		}, delay);
		// Never keep the process (or an Obsidian reload) waiting on a retry.
		this.reconnectTimer.unref?.();
	}

	private closeStream(error: Error | null): void {
		if (this.reconnectTimer) {
			clearTimer(this.reconnectTimer);
			this.reconnectTimer = null;
		}
		const socket = this.stream;
		this.stream = null;
		this.currentBackoff = this.backoffMs;
		this.streamState = this.disposed ? 'closed' : 'idle';
		if (socket) {
			socket.removeAllListeners();
			socket.destroy();
			if (error) this.emitMeta('disconnected', error);
		}
	}

	private dispatch(event: HerdrEvent): void {
		this.fan(this.handlers.get(event.event), event);
		this.fan(this.handlers.get('*'), event);
	}

	private fan(set: Set<EventHandler | MetaHandler> | undefined, event: HerdrEvent): void {
		if (!set) return;
		for (const handler of [...set]) {
			try {
				(handler as EventHandler)(event);
			} catch (error) {
				this.emitError(error as Error);
			}
		}
	}

	private emitMeta(type: 'connected'): void;
	private emitMeta(type: 'disconnected', error: Error | null): void;
	private emitMeta(type: 'eventsLost', error: HerdrError): void;
	private emitMeta(type: string, ...args: unknown[]): void {
		const set = this.handlers.get(type);
		if (!set) return;
		for (const handler of [...set]) {
			try {
				(handler as (...rest: unknown[]) => void)(...args);
			} catch {
				// A meta handler that throws must not take the stream down.
			}
		}
	}

	private emitError(error: Error): void {
		const set = this.handlers.get('error');
		if (!set) return;
		for (const handler of [...set]) {
			try {
				(handler as (err: Error) => void)(error);
			} catch {
				// Same reasoning as emitMeta.
			}
		}
	}
}
