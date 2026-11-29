/**
 * Pairing a phone with a `gjetr-relay` (spec-relay-daemon, sections 3 and 8):
 * one WebSocket, the `Noise_IKpsk2` handshake with the invite secret as the
 * PSK, the confirmation, and the relay's `{"paired":true}`, after which the
 * relay closes with 1000. A pairing never starts hc; the phone dials a normal
 * session afterwards.
 *
 * Shared by both halves (ADR-0012): no `node:*`, no `Buffer`. The WebSocket
 * constructor is injectable, the global one by default.
 */
import { clearTimer, setTimer, type HostTimer } from '../hostTimers';
import type { HcWebSocketConstructor, HcWebSocketLike } from '../hc/webSocketProcess';
import { generateKeyPair, type NoiseKeyPair, type TransportPair } from './noise';
import {
	ClientHandshake,
	RELAY_SUBPROTOCOL,
	pairConfirmation,
	readPaired,
	relayCloseKind,
	type PairLink,
	type RelayCloseKind,
} from './protocol';

/** What a finished pairing leaves the phone with. */
export interface PairResult {
	deviceId: string;
	device: NoiseKeyPair;
	/** The relay's version, from its handshake reply; empty when it named none. */
	relayVersion: string;
}

/** A pairing that did not finish, with the close code read as the phone acts on it. */
export class PairError extends Error {
	constructor(
		message: string,
		readonly kind: RelayCloseKind,
		readonly code: number | null,
	) {
		super(message);
		this.name = 'PairError';
	}
}

export interface PairOptions {
	/** The name the device pairs under; the link's by default. */
	deviceName?: string;
	/** `gjetr <version>`. */
	client: string;
	/** A key pair to pair with; a fresh one by default. */
	device?: NoiseKeyPair;
	WebSocketImpl?: HcWebSocketConstructor;
	/** Gives up after this long; 15 s by default, above the relay's 10 s. */
	timeoutMs?: number;
	timers?: { set(callback: () => void, ms: number): unknown; clear(handle: unknown): void };
}

const DEFAULT_TIMEOUT_MS = 15_000;

/** What a failed pairing says to the person holding the phone. */
export function pairErrorMessage(kind: RelayCloseKind, host: string): string {
	switch (kind) {
		case 'invite-invalid':
			return 'The pairing link has expired or was already used. Show a new pairing code on the desktop.';
		case 'revoked':
			return `This phone's key was revoked on ${host}. Try again: a new key is made for this pairing.`;
		case 'not-paired':
			return `${host} refused the pairing. Show a new pairing code on the desktop.`;
		case 'too-many':
			return `${host} has too many open sessions. Try again in a moment.`;
		case 'shutting-down':
			return `The relay on ${host} is restarting. Try again in a moment.`;
		case 'protocol-error':
			return `The relay on ${host} did not answer as expected. Check that it is up to date.`;
		default:
			return `Could not reach the relay on ${host}. Check that this phone is on the tailnet.`;
	}
}

/** Runs the pairing handshake against the relay a link names. */
export function pairWithRelay(link: PairLink, options: PairOptions): Promise<PairResult> {
	const WebSocketImpl = options.WebSocketImpl ?? WebSocket;
	const timers = options.timers ?? {
		set: (callback: () => void, ms: number) => setTimer(callback, ms),
		clear: (handle: unknown) => clearTimer(handle as HostTimer),
	};
	const device = options.device ?? generateKeyPair();
	const deviceName = options.deviceName?.trim() || link.deviceName;
	return new Promise<PairResult>((resolve, reject) => {
		let settled = false;
		let socket: HcWebSocketLike | null = null;
		let handshake: ClientHandshake | null = null;
		let transport: TransportPair | null = null;
		let relayVersion = '';
		let paired: PairResult | null = null;
		let opened = false;

		const settle = (outcome: PairResult | PairError): void => {
			if (settled) return;
			settled = true;
			timers.clear(timer);
			if (outcome instanceof PairError) {
				try {
					socket?.close(1000);
				} catch {
					// Going anyway.
				}
				reject(outcome);
			} else {
				resolve(outcome);
			}
		};
		const fail = (kind: RelayCloseKind, code: number | null): void =>
			settle(new PairError(pairErrorMessage(kind, link.hostLabel), kind, code));
		const timer = timers.set(() => fail(opened ? 'protocol-error' : 'network', null), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);

		try {
			socket = new WebSocketImpl(link.url, [RELAY_SUBPROTOCOL]);
			socket.binaryType = 'arraybuffer';
		} catch {
			fail('network', null);
			return;
		}
		const live = socket;
		live.addEventListener('open', () => {
			opened = true;
			try {
				handshake = new ClientHandshake({
					mode: 'pair',
					relayKey: link.relayKey,
					device,
					deviceName,
					client: options.client,
					inviteSecret: link.inviteSecret,
				});
				live.send(handshake.first);
			} catch {
				fail('protocol-error', null);
			}
		});
		live.addEventListener('message', (event) => {
			if (settled) return;
			const data = event.data;
			const bytes =
				data instanceof ArrayBuffer
					? new Uint8Array(data)
					: ArrayBuffer.isView(data)
						? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
						: null;
			if (!bytes) {
				fail('protocol-error', null);
				return;
			}
			try {
				if (!transport) {
					if (!handshake) throw new Error('no handshake');
					const reply = handshake.readReply(bytes);
					transport = reply.transport;
					relayVersion = reply.hello.relay;
					live.send(pairConfirmation(transport));
					return;
				}
				const { deviceId } = readPaired(transport, bytes);
				paired = { deviceId, device, relayVersion };
				// The relay closes with 1000 next; the pairing is done either way.
				settle(paired);
			} catch {
				// A reply that does not verify: not the relay the link names, or not its secret.
				fail('protocol-error', null);
			}
		});
		live.addEventListener('error', () => {
			if (!opened) fail('network', null);
		});
		live.addEventListener('close', (event) => {
			if (paired) {
				settle(paired);
				return;
			}
			const code = typeof event.code === 'number' ? event.code : null;
			const kind = relayCloseKind(code);
			fail(opened ? (kind === 'normal' ? 'protocol-error' : kind) : 'network', code);
		});
	});
}
