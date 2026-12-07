/**
 * A managed agent's App Server reached through something that stands beside
 * its socket on the host (spec 0.12.0, §13.3): on a phone, the relay. What
 * the rest of `src/codex/` needs from it is a {@link ByteDuplex} per stream,
 * so the transport stays a small seam: an {@link AppServerStreamOpener},
 * which a relay protocol 2 "Codex pipe" supplies (or anything else that
 * carries an App Server socket's raw bytes).
 *
 * - **Named by binding, never by path.** A stream is asked for by binding id
 *   and generation. The host side reads the socket from the binding's own
 *   labels and checks it there; no path from this device is ever used.
 * - **One answer for whether it can.** {@link AppServerStreams.unavailable}
 *   is null when streams can be opened now, else why not, in words; the
 *   platform rule reads it (`managedPlatform`'s `appServerStreams`).
 *
 * Pure: no Node, no Obsidian; loads on both halves (ADR-0012).
 */

import { socketFileName, validBindingId, type ManagedBinding } from './managed';
import type { ByteDuplex } from './duplex';
import { openWebSocket, type MessageChannel, type WebSocketOptions } from './wsClient';

/** Which App Server a stream goes to: a binding's server of one generation. */
export interface AppServerTarget {
	bindingId: string;
	generation: number;
}

/**
 * Opens a byte stream to the target's App Server socket on the agent's host:
 * the socket's raw bytes both ways, the client's WebSocket upgrade included,
 * as `codex app-server proxy` passes them. The host side finds the socket
 * from the binding's own labels (the live server terminal with
 * `gjetr.codex` = `bindingId`, `gjetr.codex.role` = `server`,
 * `gjetr.codex.gen` = `generation`, its `gjetr.codex.sock`) and checks it
 * there. Rejects, or ends the stream at once, when the host refuses the
 * target (no live managed App Server of that binding) or cannot reach it;
 * the stream ends when the socket goes.
 */
export type AppServerStreamOpener = (target: AppServerTarget) => Promise<ByteDuplex>;

/** Streams to managed agents' App Servers, opened by binding. */
export interface AppServerStreams {
	/** Null when a stream can be opened now; else why not, for the platform rule and the status lines. */
	unavailable(): string | null;
	/** A byte stream to the target's App Server socket ({@link AppServerStreamOpener}). */
	open: AppServerStreamOpener;
	/** Calls back when {@link unavailable} may answer otherwise; returns the release. */
	onChange?(listener: () => void): () => void;
}

/** A binding's server, as a stream names it. */
export function appServerTarget(binding: Pick<ManagedBinding, 'session'>): AppServerTarget {
	return { bindingId: binding.session.bindingId, generation: binding.session.generation };
}

/**
 * The target a socket path names, by its file name `<binding>.<gen>.sock`
 * (`socketFileName`): what the start's probe is given before any binding is
 * read back. Null for a name this module would not make.
 */
export function targetOfSocket(path: string): AppServerTarget | null {
	const name = path.slice(path.lastIndexOf('/') + 1);
	const match = /^(.+)\.([1-9][0-9]{0,8})\.sock$/.exec(name);
	if (!match) return null;
	const bindingId = match[1] ?? '';
	const generation = Number(match[2]);
	if (!validBindingId(bindingId) || socketFileName(bindingId, generation) !== name) return null;
	return { bindingId, generation };
}

/** A WebSocket to a binding's App Server over a stream, as the desktop's socket gives one. */
export async function streamChannel(
	streams: AppServerStreams,
	binding: Pick<ManagedBinding, 'session'>,
	options?: WebSocketOptions,
): Promise<MessageChannel> {
	return openWebSocket(await streams.open(appServerTarget(binding)), options);
}

/** The stream for a socket path the start's probe is given, or a refusal for a path that names no binding. */
export function streamForSocket(streams: AppServerStreams, socket: string): Promise<ByteDuplex> {
	const target = targetOfSocket(socket);
	if (!target) return Promise.reject(new Error(`${socket} names no managed App Server`));
	return streams.open(target);
}
