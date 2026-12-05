/**
 * The native view's senders on herdr-core with controlled Claude agents
 * among the panes (ADR-0021, #216): a controlled agent's prompts and Stop go
 * by protocol, every other pane's as before, and **nothing is ever typed
 * into a controlled agent's terminal**, from any path: the prompt box, the
 * waiting card's trust keys and screen answers, the session bar's pickers.
 *
 * Why it matters (#216 review): the terminal's stdin is the stream-json
 * protocol behind the wrapper's gate, which drops a stray line; but a kept
 * terminal lost twice within 10 s comes back as the login shell, where a
 * typed prompt holding `$(…)` would run on the host. The terminal keeps its
 * `gjetr.stream` label through that, so the label, read off the record the
 * scope holds, is what refuses. A pane the scope has not listed yet (a tab
 * opened as its agent starts) is waited for briefly, then refused.
 *
 * Shared by the desktop kind (`../runtime/herdrCoreKind.ts`) and the phone
 * (`../mobile/nativeSurface.ts`): no Node, no Obsidian.
 */

import type { protocolPromptSender } from '../claude/nativeSenders';
import { imagesUnavailable, type KeySender, type PromptSender } from '../native/promptSender';
import type { ScreenAccess } from '../native/screenAccess';
import type { WireGuard } from '../native/agentControls';
import { CONTROLLED_NO_KEYS, NOT_LISTED, type HcControlledAgents } from './controlledAgents';
import { isStreamFace } from './model';

/** What the senders read of a connection's controlled agents and its scope. */
export type ControlledRouting = Pick<HcControlledAgents, 'controls' | 'knows' | 'whenKnown' | 'terminal'>;

/**
 * Throws unless keys may go to the pane: never to a controlled agent's stream
 * face, whatever runs there, and not to a pane the scope does not list
 * within a short wait. With no routing (a client without controlled agents)
 * everything may.
 */
export async function checkKeysAllowed(routing: ControlledRouting | null, paneId: string): Promise<void> {
	if (!routing) return;
	if (!routing.knows(paneId) && !(await routing.whenKnown(paneId))) throw new Error(NOT_LISTED);
	if (isStreamFace(routing.terminal(paneId))) throw new Error(CONTROLLED_NO_KEYS);
}

/** Keys, refused for a controlled agent's terminal ({@link checkKeysAllowed}). */
export function guardedKeySender(inner: KeySender, routing: () => ControlledRouting | null): KeySender {
	return {
		async sendKeys(paneId, keys) {
			await checkKeysAllowed(routing(), paneId);
			await inner.sendKeys(paneId, keys);
		},
	};
}

/** Screen access whose keys and typing are refused for a controlled agent's terminal; reading is left alone. */
export function guardedScreenAccess(inner: ScreenAccess, routing: () => ControlledRouting | null): ScreenAccess {
	return {
		...inner,
		read: (paneId) => inner.read(paneId),
		async press(paneId, key) {
			await checkKeysAllowed(routing(), paneId);
			await inner.press(paneId, key);
		},
		async type(paneId, text) {
			await checkKeysAllowed(routing(), paneId);
			await inner.type(paneId, text);
		},
	};
}

/** A typing prompt sender whose sends are refused for a controlled agent's terminal. */
export function guardedPromptSender(inner: PromptSender, routing: () => ControlledRouting | null): PromptSender {
	return {
		...inner,
		async send(paneId, text, images, options) {
			await checkKeysAllowed(routing(), paneId);
			await inner.send(paneId, text, images, options);
		},
	};
}

/**
 * herdr-core's prompt box sender: a controlled agent's by protocol, with
 * images and Stop; every other pane's through `plain`, which types. A pane
 * the scope has not listed yet is waited for before it is routed, so a
 * prompt sent as a controlled agent starts is not typed.
 */
export function controlledPromptSender(
	plain: PromptSender,
	protocol: ReturnType<typeof protocolPromptSender>,
	routing: () => ControlledRouting | null,
): PromptSender {
	const controls = (paneId: string): boolean => routing()?.controls(paneId) ?? false;
	const typing = guardedPromptSender(plain, routing);
	return {
		async send(paneId, text, images, options) {
			const route = routing();
			if (route && !route.knows(paneId)) await route.whenKnown(paneId);
			if (controls(paneId)) return protocol.send(paneId, text, images, options);
			return typing.send(paneId, text, images, options);
		},
		imagesUnavailable: (paneId) => (controls(paneId) ? null : imagesUnavailable(plain, paneId)),
		// Stop by protocol on a controlled agent; elsewhere the plain sender's
		// own Stop where it has one (the phone's Esc), else none.
		interrupt: (paneId) => {
			if (controls(paneId)) return protocol.interrupt(paneId);
			return plain.interrupt ? plain.interrupt(paneId) : Promise.reject(new Error(NO_INTERRUPT_HERE));
		},
		canInterrupt: (paneId) => controls(paneId) || (plain.interrupt ? (plain.canInterrupt?.(paneId) ?? true) : false),
		blocked: (paneId) => (controls(paneId) ? null : (plain.blocked?.(paneId) ?? null)),
	};
}

/** Said if Stop reaches a pane that is no controlled agent; the box does not offer it there. */
export const NO_INTERRUPT_HERE = 'only a controlled agent can be stopped from here';

/** The guards above as one {@link WireGuard}, for `multiplexerControls`. */
export function controlledGuard(routing: () => ControlledRouting | null): WireGuard {
	return {
		keys: (inner) => guardedKeySender(inner, routing),
		screen: (inner) => guardedScreenAccess(inner, routing),
		prompt: (inner) => guardedPromptSender(inner, routing),
	};
}
