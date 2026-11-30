/**
 * The phone's side of pairing (spec-relay-daemon, section 3, step 4): which
 * runtime a link pairs, the pairing itself, and what is stored after it.
 *
 * - **The runtime.** The synced runtime whose id the link names (`r`), when
 *   the vault's settings hold a herdr-core one by that id; otherwise this
 *   device's own runtime, made from the link alone, as the fallback runtime
 *   is when the settings hold nothing reachable.
 * - **The key.** A runtime paired with the same relay before pairs again with
 *   the key it has, so the relay keeps its device id. A relay that revoked
 *   that key answers 4002 before it spends the invite, and the pairing runs
 *   again at once with a fresh key.
 *
 * No DOM: the plugin asks first (`./pairModal.ts`) and connects after.
 */
import { pairWithRelay, PairError, type PairOptions, type PairResult } from '../relay/pairing';
import { base64urlEncode, type PairLink } from '../relay/protocol';
import type { RuntimeConfig } from '../runtimes';
import { pairedRelay, savePairedRelay, type LocalStore, type PairedRelay } from './relayStore';

/** The runtime a link pairs: the synced one it names, else this device's own. */
export function pairingRuntimeId(link: PairLink, candidates: readonly RuntimeConfig[], deviceRuntimeId: string): string {
	const named = link.runtimeId ? candidates.find((runtime) => runtime.id === link.runtimeId) : undefined;
	return named?.id ?? deviceRuntimeId;
}

/** What pairing with a link would replace: this runtime's pairing with another relay. */
export interface ReplacedPairing {
	hostLabel: string;
	url: string;
	/** The link names another relay key, not just another address for the same relay. */
	keyChanged: boolean;
}

/**
 * The pairing a link would replace on this runtime, when it points at
 * another relay key or address; null when there is none, or it is the same
 * relay. A link can come from anywhere (a web page, a message), so the
 * question says so before anything is overwritten.
 */
export function pairingReplaces(link: PairLink, store: LocalStore, runtimeId: string): ReplacedPairing | null {
	const before = pairedRelay(store, runtimeId);
	if (!before) return null;
	const keyChanged = base64urlEncode(before.relayKey) !== base64urlEncode(link.relayKey);
	if (!keyChanged && before.url === link.url) return null;
	return { hostLabel: before.hostLabel, url: before.url, keyChanged };
}

/**
 * Whether a link pairs this runtime again with the relay it is paired with
 * now (the same key). Not after a revoke or "Forget", whose keys are gone.
 */
export function pairsSameRelay(link: PairLink, store: LocalStore, runtimeId: string): boolean {
	const before = pairedRelay(store, runtimeId);
	return before !== null && base64urlEncode(before.relayKey) === base64urlEncode(link.relayKey);
}

export interface PairDeviceOptions {
	store: LocalStore;
	runtimeId: string;
	/** `gjetr <version>`. */
	client: string;
	now?: () => Date;
	/** The pairing handshake; {@link pairWithRelay} unless a test says otherwise. */
	pair?: (link: PairLink, options: PairOptions) => Promise<PairResult>;
}

/** Pairs and stores the result under the runtime's id; throws a {@link PairError} when the relay refused. */
export async function pairDevice(link: PairLink, options: PairDeviceOptions): Promise<PairedRelay> {
	const pair = options.pair ?? pairWithRelay;
	const before = pairedRelay(options.store, options.runtimeId);
	const sameRelay = before !== null && base64urlEncode(before.relayKey) === base64urlEncode(link.relayKey);
	const base: PairOptions = { client: options.client };
	let result: PairResult;
	try {
		result = await pair(link, sameRelay && before ? { ...base, device: before.device } : base);
	} catch (error) {
		if (!(sameRelay && error instanceof PairError && error.kind === 'revoked')) throw error;
		result = await pair(link, base);
	}
	const relay: PairedRelay = {
		url: link.url,
		relayKey: link.relayKey,
		device: result.device,
		deviceId: result.deviceId,
		deviceName: link.deviceName,
		hostLabel: link.hostLabel,
		pairedAt: (options.now?.() ?? new Date()).toISOString(),
		relayVersion: result.relayVersion,
	};
	savePairedRelay(options.store, options.runtimeId, relay);
	return relay;
}
