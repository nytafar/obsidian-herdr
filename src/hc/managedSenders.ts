/**
 * The native view's senders for managed Codex panes on herdr-core (spec
 * 0.12.0, §10.2): every prompt, Stop and card answer becomes an intent to
 * the agent's App Server, behind the input lease, and **nothing is ever
 * typed or read on a managed agent's TUI screen** to answer it (§10.2: keys
 * and screen are refused). Every other pane goes as before.
 *
 * - `prompt.send`: a `prompt` intent (the start itself before the first
 *   message, §21.1); "Send now" while a turn runs is a `steer` of it. It
 *   resolves when the receipt is `accepted`, and otherwise rejects with the
 *   receipt's words, so the box keeps the text. A held queue row that is not
 *   permitted (another window or the terminal has input, an earlier message
 *   is not confirmed), or finds a turn running right before it goes
 *   (§21.5), is held back, not failed (E7).
 * - `prompt.interrupt`: Stop, behind the stop check (E5).
 * - `responder.respond`: the card's answer, by the request's opaque id.
 */

import { PromptHeldBack, PromptUnconfirmed, SEND_NOW, type KeySender, type PromptSender } from '../native/promptSender';
import type { IntentReceipt } from '../agentSession/intent';
import type { WaitingResponder } from '../native/pendingRequest';
import type { ScreenAccess } from '../native/screenAccess';
import type { WireGuard } from '../native/agentControls';
import type { HcManagedAgents } from './managedAgents';

/** Said when keys or the screen are asked of a managed agent's terminal from the native view. */
export const MANAGED_NO_KEYS = 'managed Codex is answered from its native view or its terminal, never by keys from here';

/** What the box says of a prompt Codex folded into the turn that runs (§21.5): nothing is sent again. */
export const ADDED_TO_RUNNING_TURN = 'Added to the running turn';

/** Said for images in a managed agent's prompt box. */
export const MANAGED_NO_IMAGES = 'Images are not sent to managed Codex yet.';

type Agents = () => HcManagedAgents | null;

/** Codes a held queue row waits out rather than fails on (E7), and a turn that started before it went (§21.5). */
const HOLD_CODES = new Set(['not-owner', 'owner-unknown', 'send-pending', 'turn-running']);

/**
 * Resolves for a receipt that says the agent took it; throws its words
 * otherwise. A refusal for not holding input says which surface has it, as
 * the local copy last told (`reason`).
 */
function settleReceipt(receipt: IntentReceipt, held: boolean, reason: string | null = null): void {
	if (receipt.status === 'accepted' || receipt.status === 'settled') return;
	const message = receipt.status === 'rejected' && receipt.code === 'not-owner' && reason ? reason : receipt.message;
	if (receipt.status === 'rejected' && held && HOLD_CODES.has(receipt.code)) throw new PromptHeldBack(message);
	throw new Error(message);
}

/** The prompt box's sender: a managed pane's by intent, every other pane's through `plain`. */
export function managedPromptSender(plain: PromptSender, agents: Agents): PromptSender {
	const agentAt = (paneId: string) => agents()?.pane(paneId)?.agent ?? null;
	return {
		async send(paneId, text, images, options) {
			const agent = agentAt(paneId);
			if (!agent) return plain.send(paneId, text, images, options);
			if (images?.length) throw new Error(MANAGED_NO_IMAGES);
			const receipt = await agent.prompt(text, {
				steer: options === SEND_NOW,
				...(options?.sendAnyway !== undefined ? { sendAnyway: options.sendAnyway } : {}),
				// A queue row: its last check for a running turn comes after the permit (§21.5).
				...(options?.held ? { held: true } : {}),
			});
			// Not known to have arrived (§10.3): the box keeps the text and offers "Send anyway" (§21.2).
			if (receipt.status === 'unconfirmed' && receipt.intentId) {
				// The first message's is the agent's to settle by asking Codex (§21.1): no "Send anyway" for it.
				const record = agent.unconfirmedPrompt();
				throw new PromptUnconfirmed(receipt.message, receipt.intentId, !(record?.intentId === receipt.intentId && !record.sendAnyway));
			}
			settleReceipt(receipt, options?.held === true, agents()?.blockedReason(paneId) ?? null);
			return receipt.status === 'accepted' && receipt.merged ? { note: ADDED_TO_RUNNING_TURN } : undefined;
		},
		imagesUnavailable: (paneId) => (agentAt(paneId) ? MANAGED_NO_IMAGES : (plain.imagesUnavailable?.(paneId) ?? null)),
		interrupt: async (paneId) => {
			const agent = agentAt(paneId);
			if (!agent) {
				if (!plain.interrupt) throw new Error('only a managed or controlled agent can be stopped from here');
				return plain.interrupt(paneId);
			}
			settleReceipt(await agent.interrupt(), false);
		},
		canInterrupt: (paneId) => {
			const agent = agentAt(paneId);
			if (agent) return agent.canInterrupt();
			return plain.interrupt ? (plain.canInterrupt?.(paneId) ?? true) : false;
		},
		// The local copy's reason (§10.1): drawn only; every send still asks the core (E1, E2).
		blocked: (paneId) => (agentAt(paneId) ? (agents()?.blockedReason(paneId) ?? null) : (plain.blocked?.(paneId) ?? null)),
		// "Send anyway" from the agent's own record (§21.2), whichever box asks.
		unconfirmed: (paneId) => {
			const agent = agentAt(paneId);
			return agent ? agent.unconfirmedPrompt() : (plain.unconfirmed?.(paneId) ?? null);
		},
		// Delivered after all (§10.3), from the agent's ledger: the box says so and clears an unchanged draft.
		delivered: (paneId, intentId) => {
			const agent = agentAt(paneId);
			return agent ? agent.deliveredPrompt(intentId) : (plain.delivered?.(paneId, intentId) ?? null);
		},
	};
}

/** The card's answers: a managed pane's request by intent, every other pane's through `inner`. */
export function managedResponder(inner: WaitingResponder | undefined, agents: Agents): WaitingResponder {
	return {
		async respond(paneId, requestId, answer) {
			const agent = agents()?.pane(paneId)?.agent;
			if (!agent) {
				if (!inner) throw new Error('this pane has no request the view can answer');
				return inner.respond(paneId, requestId, answer);
			}
			const receipt = await agent.answer(requestId, answer);
			// Not a failure: the answer went, and the card says it waits for Codex to confirm (§10.4).
			if (receipt.status === 'unconfirmed') return;
			settleReceipt(receipt, false);
		},
	};
}

/** Throws for a managed agent's pane: nothing is typed or read on its screen from here. */
function refuseManaged(agents: Agents, paneId: string): void {
	if (agents()?.pane(paneId)) throw new Error(MANAGED_NO_KEYS);
}

/** {@link WireGuard} for managed panes, laid over `inner` (the controlled agents' guard). */
export function managedGuard(inner: WireGuard, agents: Agents): WireGuard {
	return {
		keys: (sender): KeySender => {
			const guarded = inner.keys(sender);
			return {
				async sendKeys(paneId, keys) {
					refuseManaged(agents, paneId);
					await guarded.sendKeys(paneId, keys);
				},
			};
		},
		screen: (access): ScreenAccess => {
			const guarded = inner.screen(access);
			return {
				...guarded,
				async read(paneId) {
					refuseManaged(agents, paneId);
					return guarded.read(paneId);
				},
				async press(paneId, key) {
					refuseManaged(agents, paneId);
					await guarded.press(paneId, key);
				},
				async type(paneId, text) {
					refuseManaged(agents, paneId);
					await guarded.type(paneId, text);
				},
			};
		},
		prompt: (sender): PromptSender => {
			const guarded = inner.prompt(sender);
			return {
				...guarded,
				async send(paneId, text, images, options) {
					refuseManaged(agents, paneId);
					await guarded.send(paneId, text, images, options);
				},
			};
		},
	};
}
