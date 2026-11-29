/**
 * What a phone keeps about the `gjetr-relay` it paired with, per runtime
 * (spec-relay-daemon, section 3): the relay's URL and public key, this
 * device's key pair, the device id, and for the connection settings the host
 * label, the device name and when it paired. In Obsidian's per-vault local
 * storage, keyed by runtime id, never in `data.json`. Only a paired relay is
 * dialled: a runtime with no keys here has no connection (section 6), and
 * the unpaired address an older release kept (`gjetr-relay:<id>`) is never
 * read.
 *
 * After a revoke (close 4002) the keys are deleted and a marker is left in
 * their place, so the sheet can say "revoked" and offer to pair again
 * instead of falling back to anything else.
 *
 * Residual risk, accepted for v1 and named in `relay/README.md`: any plugin
 * in this vault on this phone can read this storage.
 */
import { keyPairFromPrivate, type NoiseKeyPair } from '../relay/noise';
import { base64urlEncode, decodeKey } from '../relay/protocol';
import { MIN_RELAY_VERSION, relayVersionOutdated } from '../relay/version';
import type { SheetRelay } from './agentSheet';

/** The part of Obsidian's `App` this needs; a fake in tests. */
export interface LocalStore {
	loadLocalStorage(key: string): unknown;
	saveLocalStorage(key: string, value: unknown): void;
}

const PAIR_KEY = 'gjetr-relay-pair:';

/** A relay this device is paired with. */
export interface PairedRelay {
	url: string;
	relayKey: Uint8Array;
	device: NoiseKeyPair;
	deviceId: string;
	deviceName: string;
	hostLabel: string;
	/** ISO time of the pairing. */
	pairedAt: string;
	/** The relay's version when it paired, or as its last handshake said; empty when unknown. */
	relayVersion: string;
}

/** A relay that revoked this device; the keys are gone. */
export interface RevokedRelay {
	url: string;
	deviceName: string;
	hostLabel: string;
	/** ISO time the phone heard of it. */
	revokedAt: string;
}

export type StoredRelay = { state: 'paired'; relay: PairedRelay } | { state: 'revoked'; relay: RevokedRelay };

function text(value: unknown): string {
	return typeof value === 'string' ? value : '';
}

/** What this device keeps for a runtime's relay; null when it never paired (or it was forgotten). */
export function storedRelay(store: LocalStore, runtimeId: string): StoredRelay | null {
	const raw = store.loadLocalStorage(PAIR_KEY + runtimeId);
	if (typeof raw !== 'string' || raw.length === 0) return null;
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		return null;
	}
	if (typeof value !== 'object' || value === null) return null;
	const record = value as Record<string, unknown>;
	const url = text(record.url);
	if (!url) return null;
	const deviceName = text(record.deviceName);
	const hostLabel = text(record.hostLabel);
	if (record.state === 'revoked') {
		return { state: 'revoked', relay: { url, deviceName, hostLabel, revokedAt: text(record.revokedAt) } };
	}
	if (record.state !== 'paired') return null;
	const relayKey = decodeKey(text(record.relayKey));
	const privateKey = decodeKey(text(record.devicePrivate));
	const publicKey = decodeKey(text(record.devicePublic));
	const deviceId = text(record.deviceId);
	if (!relayKey || !privateKey || !publicKey || !deviceId) return null;
	const device = keyPairFromPrivate(privateKey);
	// A public key that is not the private key's is a damaged record, not a key to dial with.
	if (base64urlEncode(device.publicKey) !== base64urlEncode(publicKey)) return null;
	return {
		state: 'paired',
		relay: {
			url,
			relayKey,
			device,
			deviceId,
			deviceName,
			hostLabel,
			pairedAt: text(record.pairedAt),
			relayVersion: text(record.relayVersion),
		},
	};
}

/** The paired relay of a runtime, or null when there is none with keys. */
export function pairedRelay(store: LocalStore, runtimeId: string): PairedRelay | null {
	const stored = storedRelay(store, runtimeId);
	return stored?.state === 'paired' ? stored.relay : null;
}

/**
 * What the connection settings say about a runtime's relay: paired, with a
 * warning when the relay is older than this build expects (`liveVersion`,
 * the one the last handshake named, wins over the stored one), revoked, or
 * none, which is the pairing screen.
 */
export function sheetRelay(store: LocalStore, runtimeId: string, liveVersion = ''): SheetRelay {
	const stored = storedRelay(store, runtimeId);
	if (stored?.state === 'paired') {
		const { hostLabel, deviceName, pairedAt } = stored.relay;
		const version = liveVersion || stored.relay.relayVersion;
		return {
			mode: 'paired',
			hostLabel,
			deviceName,
			pairedAt,
			warning: relayVersionOutdated(version)
				? `The relay is ${version}; this Gjetr expects ${MIN_RELAY_VERSION} or newer. Update it on the host.`
				: null,
		};
	}
	if (stored?.state === 'revoked') {
		return { mode: 'revoked', hostLabel: stored.relay.hostLabel, deviceName: stored.relay.deviceName };
	}
	return { mode: 'none' };
}

export function savePairedRelay(store: LocalStore, runtimeId: string, relay: PairedRelay): void {
	store.saveLocalStorage(
		PAIR_KEY + runtimeId,
		JSON.stringify({
			state: 'paired',
			url: relay.url,
			relayKey: base64urlEncode(relay.relayKey),
			devicePrivate: base64urlEncode(relay.device.privateKey),
			devicePublic: base64urlEncode(relay.device.publicKey),
			deviceId: relay.deviceId,
			deviceName: relay.deviceName,
			hostLabel: relay.hostLabel,
			pairedAt: relay.pairedAt,
			relayVersion: relay.relayVersion,
		}),
	);
}

/** Close 4002: the keys go, and a marker says why (spec section 1). */
export function markRelayRevoked(store: LocalStore, runtimeId: string, now: Date = new Date()): void {
	const stored = storedRelay(store, runtimeId);
	if (!stored) return;
	const { url, deviceName, hostLabel } = stored.relay;
	store.saveLocalStorage(
		PAIR_KEY + runtimeId,
		JSON.stringify({ state: 'revoked', url, deviceName, hostLabel, revokedAt: now.toISOString() }),
	);
}

/** "Forget this relay": keys and marker both. */
export function forgetRelay(store: LocalStore, runtimeId: string): void {
	store.saveLocalStorage(PAIR_KEY + runtimeId, null);
}

/** The relay's version as its last handshake said, kept when it changed. */
export function noteRelayVersion(store: LocalStore, runtimeId: string, version: string): void {
	const paired = pairedRelay(store, runtimeId);
	if (!paired || !version || paired.relayVersion === version) return;
	savePairedRelay(store, runtimeId, { ...paired, relayVersion: version });
}
