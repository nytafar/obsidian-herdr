/**
 * JSON-RPC over a {@link MessageChannel}, as the Codex App Server speaks it
 * (spec 0.12.0, §6.3):
 *
 * - no `jsonrpc` field, either way;
 * - both sides send requests: the server asks the client for approvals;
 * - the id of a server request is kept exactly as it came, a number stays a
 *   number (`0` and `"0"` are two requests, §6.2), and an answer goes back
 *   on this peer, the connection the request came on, with that id;
 * - responses are matched to this side's requests by id, type included;
 * - unknown methods and unknown fields are passed on or ignored, never an
 *   error;
 * - this peer never answers a server request on its own, not even with an
 *   error (B20): only {@link JsonRpcPeer.respond} sends an answer.
 *
 * Written small and new for Codex: hc's client is not reused, as it speaks
 * framed channels and always sends `jsonrpc` (§6.3).
 */

import type { WireId } from '../agentSession/ref';
import { wireIdKey } from '../agentSession/ref';
import { clearTimer, setTimer, type HostTimer } from '../hostTimers';
import type { ChannelEnd, MessageChannel } from './wsClient';

/** A JSON-RPC error object as the server sent it. */
export interface RpcErrorBody {
	code: number;
	message: string;
	data?: unknown;
}

/** The server answered a request with an error. */
export class RpcCallError extends Error {
	readonly code: number;
	readonly data: unknown;

	constructor(
		readonly method: string,
		body: RpcErrorBody,
	) {
		super(`${method}: ${body.message}`);
		this.name = 'RpcCallError';
		this.code = body.code;
		this.data = body.data;
	}
}

/** The peer ended (or was closed) before a request was answered. */
export class PeerClosedError extends Error {
	constructor(
		readonly method: string,
		readonly end: ChannelEnd,
	) {
		super(`${method}: connection ended (${end.reason})`);
		this.name = 'PeerClosedError';
	}
}

/** A request had no answer in time. The request may still have been carried out. */
export class RpcTimeoutError extends Error {
	constructor(readonly method: string) {
		super(`${method}: no answer in time`);
		this.name = 'RpcTimeoutError';
	}
}

/** A request the server sent. `id` is exactly what came on the wire. */
export interface IncomingRequest {
	id: WireId;
	method: string;
	params: unknown;
}

/** A notification the server sent. */
export interface IncomingNotification {
	method: string;
	params: unknown;
}

export interface PeerHandlers {
	notification(note: IncomingNotification): void;
	/** A server request. The peer does not answer it; see {@link JsonRpcPeer.respond}. */
	request(request: IncomingRequest): void;
	/** The channel ended or was closed; once. */
	end(end: ChannelEnd): void;
	/** Something that is not JSON-RPC came: not JSON, or an id of the wrong kind. Ignored otherwise. */
	malformed?(text: string, why: string): void;
}

export interface RequestOptions {
	/** Rejects with {@link RpcTimeoutError} after this long. None by default. */
	timeoutMs?: number;
}

interface Pending {
	method: string;
	resolve(result: unknown): void;
	reject(error: Error): void;
	timer: HostTimer | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isWireId(value: unknown): value is WireId {
	return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));
}

function errorBody(value: unknown): RpcErrorBody {
	if (!isRecord(value)) return { code: 0, message: 'error without a body' };
	return {
		code: typeof value.code === 'number' ? value.code : 0,
		message: typeof value.message === 'string' ? value.message : 'error without a message',
		data: value.data,
	};
}

export class JsonRpcPeer {
	private nextId = 1;
	private readonly pending = new Map<number, Pending>();
	/** Server requests that came on this peer and are not answered yet, by typed id. */
	private readonly open = new Map<string, IncomingRequest>();
	private ended: ChannelEnd | null = null;

	constructor(
		private readonly channel: MessageChannel,
		private readonly handlers: PeerHandlers,
	) {
		channel.onMessage((text) => this.receive(text));
		channel.onEnd((end) => this.finish(end));
	}

	/** Whether the peer has ended. Nothing is sent or delivered after. */
	get isEnded(): boolean {
		return this.ended !== null;
	}

	/** Sends a request; resolves with its result, rejects with an {@link RpcCallError} or a {@link PeerClosedError}. */
	request(method: string, params?: unknown, options: RequestOptions = {}): Promise<unknown> {
		if (this.ended) return Promise.reject(new PeerClosedError(method, this.ended));
		const id = this.nextId++;
		return new Promise<unknown>((resolve, reject) => {
			const entry: Pending = { method, resolve, reject, timer: null };
			if (options.timeoutMs !== undefined) {
				entry.timer = setTimer(() => {
					if (this.pending.get(id) !== entry) return;
					this.pending.delete(id);
					reject(new RpcTimeoutError(method));
				}, options.timeoutMs);
			}
			this.pending.set(id, entry);
			this.channel.send(JSON.stringify(params === undefined ? { id, method } : { id, method, params }));
		});
	}

	/** Sends a notification. */
	notify(method: string, params?: unknown): void {
		if (this.ended) return;
		this.channel.send(JSON.stringify(params === undefined ? { method } : { method, params }));
	}

	/**
	 * Answers a server request that came on this peer and is not answered
	 * yet, with its id exactly as it came. Returns false, and sends nothing,
	 * for any other id or after the end.
	 */
	respond(id: WireId, result: unknown): boolean {
		if (this.ended) return false;
		const key = wireIdKey(id);
		const request = this.open.get(key);
		if (!request) return false;
		this.open.delete(key);
		this.channel.send(JSON.stringify({ id: request.id, result }));
		return true;
	}

	/** Whether a server request with this id came on this peer and is not answered yet. */
	isOpen(id: WireId): boolean {
		return !this.ended && this.open.has(wireIdKey(id));
	}

	/**
	 * Forgets an open server request without answering it: the server has
	 * said it is resolved. A later {@link respond} for it sends nothing.
	 */
	forget(id: WireId): void {
		this.open.delete(wireIdKey(id));
	}

	/** Ends the peer and closes the channel. Pending requests reject. */
	close(): void {
		this.channel.close();
		this.finish({ reason: 'closed', clean: true });
	}

	private finish(end: ChannelEnd): void {
		if (this.ended) return;
		this.ended = end;
		this.open.clear();
		const pending = [...this.pending.values()];
		this.pending.clear();
		for (const entry of pending) {
			clearTimer(entry.timer);
			entry.reject(new PeerClosedError(entry.method, end));
		}
		this.handlers.end(end);
	}

	private receive(text: string): void {
		if (this.ended) return;
		let message: unknown;
		try {
			message = JSON.parse(text);
		} catch {
			this.handlers.malformed?.(text, 'not JSON');
			return;
		}
		// Codex sends no batches; a batch is read one message at a time all the same.
		const messages = Array.isArray(message) ? message : [message];
		for (const one of messages) {
			if (this.ended) return;
			this.dispatch(one, text);
		}
	}

	private dispatch(message: unknown, text: string): void {
		if (!isRecord(message)) {
			this.handlers.malformed?.(text, 'not an object');
			return;
		}
		const { id, method } = message;
		if (typeof method === 'string') {
			if (id === undefined || id === null) {
				this.handlers.notification({ method, params: message.params });
				return;
			}
			if (!isWireId(id)) {
				this.handlers.malformed?.(text, 'request id is neither a string nor a number');
				return;
			}
			const request: IncomingRequest = { id, method, params: message.params };
			this.open.set(wireIdKey(id), request);
			this.handlers.request(request);
			return;
		}
		if ('result' in message || 'error' in message) {
			// This side's ids are numbers; a response with any other id is not ours.
			if (typeof id !== 'number') {
				this.handlers.malformed?.(text, 'response to an id this peer did not send');
				return;
			}
			const entry = this.pending.get(id);
			if (!entry) {
				this.handlers.malformed?.(text, 'response to an id this peer did not send');
				return;
			}
			this.pending.delete(id);
			clearTimer(entry.timer);
			if ('error' in message && message.error !== undefined && message.error !== null) {
				entry.reject(new RpcCallError(entry.method, errorBody(message.error)));
			} else {
				entry.resolve(message.result);
			}
			return;
		}
		this.handlers.malformed?.(text, 'neither a request, a notification nor a response');
	}
}
