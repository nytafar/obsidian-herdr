/**
 * App Server streams as a relay on the host would give them (spec 0.12.0,
 * §13.3), in memory: asked for by binding and generation, looked up on the
 * fake core by the server terminal's own labels, and carried as bytes, the
 * client's WebSocket upgrade and frames included, to the fake App Server on
 * the socket those labels name. A target that is no live managed App Server
 * ends at once, as a relay refuses it.
 */

import { readCodexLabels } from '../../src/codex/managed';
import type { AppServerStreams, AppServerTarget } from '../../src/codex/appServerStreams';
import type { ByteDuplex } from '../../src/codex/duplex';
import { FakeWebSocketServer, memoryDuplex } from './codexServer';
import type { FakeAppServer } from './fakeAppServer';
import type { FakeManagedCore } from './fakeManagedHc';

/** One WebSocket's bytes on `duplex`'s far end, bridged to `server`'s JSON-RPC once the upgrade is done. */
export function bridgeToAppServer(server: FakeAppServer): ByteDuplex {
	const { duplex, peer } = memoryDuplex();
	const ws = new FakeWebSocketServer(peer);
	let open: Promise<void> | null = null;
	const pending: string[] = [];
	let send: ((text: string) => void) | null = null;
	ws.onMessage = (text) => {
		if (send) send(text);
		else pending.push(text);
	};
	open = server.channel().then(
		(channel) => {
			channel.onMessage((text) => ws.sendText(text));
			channel.onEnd(() => peer.end('App Server closed'));
			duplex.onEnd(() => channel.close());
			send = (text) => channel.send(text);
			for (const text of pending.splice(0)) send(text);
		},
		(error: unknown) => peer.end(error instanceof Error ? error.message : String(error)),
	);
	void open;
	return duplex;
}

/** A duplex that ends at once with `reason`, after its opener can listen. */
export function refusedDuplex(reason: string): ByteDuplex {
	const { duplex, peer } = memoryDuplex();
	void Promise.resolve().then(() => peer.end(reason));
	return duplex;
}

export class FakeRelayStreams implements AppServerStreams {
	/** Every stream asked for, in order. */
	readonly opened: AppServerTarget[] = [];
	/** Why streams cannot be opened now; null when they can. */
	why: string | null = null;
	private readonly listeners = new Set<() => void>();

	constructor(
		private readonly core: FakeManagedCore,
		private readonly serverOn: (socket: string) => FakeAppServer,
	) {}

	unavailable(): string | null {
		return this.why;
	}

	/** Changes {@link why} and says so, as a relay's handshake answer does. */
	setWhy(why: string | null): void {
		this.why = why;
		for (const listener of [...this.listeners]) listener();
	}

	onChange(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	open(target: AppServerTarget): Promise<ByteDuplex> {
		this.opened.push({ ...target });
		if (this.why !== null) return Promise.reject(new Error(this.why));
		return Promise.resolve(this.find(target));
	}

	private find(target: AppServerTarget): ByteDuplex {
		// As the relay checks on the host: a live server terminal of this binding and generation, its socket from its labels.
		for (const terminal of this.core.terminals.values()) {
			const codex = readCodexLabels(terminal.labels);
			if (terminal.state !== 'live' || codex?.role !== 'server') continue;
			if (codex.bindingId !== target.bindingId || codex.generation !== target.generation || !codex.socket) continue;
			if (!this.core.listening.has(codex.socket)) return refusedDuplex('the App Server is not listening');
			return bridgeToAppServer(this.serverOn(codex.socket));
		}
		return refusedDuplex('no managed App Server of that binding');
	}
}
