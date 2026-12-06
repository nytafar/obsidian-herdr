/**
 * Whether a managed agent's App Server answers on its socket yet (spec
 * 0.12.0, §8.2): the WebSocket upgrade succeeds, and the channel is closed
 * again at once. The start tries this until the socket answers or its time
 * is up; the conversation opens its own link afterwards.
 *
 * The transport is given, so a test, or later an SSH proxy, can stand in.
 */

import type { ByteDuplex } from './duplex';
import { openWebSocket } from './wsClient';

/** How long one try may take: the start's own deadline is longer. */
export const PROBE_UPGRADE_TIMEOUT_MS = 2_000;

/** Resolves once the server took a WebSocket upgrade; rejects with why it did not. */
export async function appServerAnswers(open: () => ByteDuplex, upgradeTimeoutMs = PROBE_UPGRADE_TIMEOUT_MS): Promise<void> {
	const channel = await openWebSocket(open(), { upgradeTimeoutMs });
	channel.close();
}
