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
 * - the session bar (§17): the model, effort and mode pickers change the
 *   thread's settings as Codex's own pickers do (`ManagedAgent.updateSettings`),
 *   from the models the App Server lists with each model's own efforts, and
 *   Codex's `/permissions` presets; the readout's breakdown is the newest
 *   call's usage. Nothing is shown as changed until Codex says it is.
 */

import { codexPreset } from '../agents/codex/vocabulary';
import { contextTokens, type ContextBreakdown, type ContextUsageReader } from '../native/contextBreakdown';
import { PromptHeldBack, PromptUnconfirmed, SEND_NOW, type KeySender, type PromptSender } from '../native/promptSender';
import { effortText, type SessionSettingsSender, type SettingChoice } from '../native/sessionSettings';
import type { IntentReceipt } from '../agentSession/intent';
import type { WaitingResponder } from '../native/pendingRequest';
import type { ScreenAccess } from '../native/screenAccess';
import type { AgentControls, WireGuard } from '../native/agentControls';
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

/**
 * The session bar's sender for a managed Codex pane (§17), or null for any
 * other pane. Built per draw: it holds nothing but the pane.
 */
export function managedSessionSettings(agents: Agents, paneId: string): SessionSettingsSender | null {
	if (!agents()?.pane(paneId)) return null;
	const agentAt = (pane: string) => {
		const agent = agents()?.pane(pane)?.agent;
		if (!agent) throw new Error('this pane has no managed Codex agent');
		return agent;
	};
	return {
		// The thread's settings, for its next turns: Codex has no default to save from here.
		scopes: ['session'],
		settings: ['model', 'effort', 'mode'],
		midTurn: false,
		unavailable: (pane) => {
			const agent = agents()?.pane(pane)?.agent;
			if (!agent) return 'Not connected to Codex.';
			return agent.settingsUnavailable() ?? agents()?.blockedReason(pane) ?? null;
		},
		choices: (pane, setting): SettingChoice[] | null => {
			if (setting === 'mode') return null;
			const agent = agents()?.pane(pane)?.agent;
			const models = agent?.models() ?? [];
			if (setting === 'model') return models.filter((model) => !model.hidden).map((model) => ({ value: model.model, label: model.displayName }));
			// The efforts the thread's model takes; none for a model the server does not list.
			const current = agent?.currentModel();
			const model = models.find((entry) => entry.model === current);
			return (model?.efforts ?? []).map((effort) => ({ value: effort, label: effortText(effort).full }));
		},
		setModel: (pane, model) => agentAt(pane).updateSettings({ model }),
		setEffort: (pane, effort) => agentAt(pane).updateSettings({ effort }),
		async setMode(pane, mode, ask) {
			const preset = codexPreset(mode);
			if (!preset) throw new Error(`Codex has no mode ${mode}`);
			// As Codex's own picker asks before full access; a "no" changes nothing.
			if (preset.confirm && ask && !(await ask(preset.confirm))) return;
			await agentAt(pane).updateSettings({
				approvalPolicy: preset.approvalPolicy,
				approvalsReviewer: preset.approvalsReviewer,
				permissions: preset.permissions,
			});
		},
	};
}

/**
 * The session bar's sender and the readout's breakdown for every pane: a
 * managed Codex pane's from its agent, every other pane's from `inner`.
 */
export function managedSettingsControls(
	inner: Pick<AgentControls, 'sessionSettings' | 'contextUsage'>,
	agents: Agents,
): Required<Pick<AgentControls, 'sessionSettings' | 'contextUsage'>> {
	return {
		sessionSettings: (format, paneId) =>
			(paneId ? managedSessionSettings(agents, paneId) : null) ?? inner.sessionSettings?.(format, paneId) ?? null,
		contextUsage: (paneId) => managedContextUsage(agents, paneId) ?? inner.contextUsage?.(paneId) ?? null,
	};
}

/** The readout's breakdown for a managed Codex pane: the newest call's usage, as Codex's `/status` counts it; null for any other pane. */
export function managedContextUsage(agents: Agents, paneId: string): ContextUsageReader | null {
	if (!agents()?.pane(paneId)) return null;
	return {
		read: (pane) => {
			const info = agents()?.pane(pane)?.agent.facts().sessionInfo;
			if (!info || info.contextUsed === undefined) return Promise.reject(new Error('Codex has not reported usage yet'));
			return Promise.resolve(usageBreakdown(info.contextUsed, info.contextWindow?.tokens ?? null, info.usage, info.model?.label ?? ''));
		},
	};
}

/** The breakdown of one call's tokens: input, cached input and output, each with its share of the window. */
export function usageBreakdown(
	used: number,
	window: number | null,
	usage: { input: number; output: number; cached?: number } | undefined,
	model: string,
): ContextBreakdown {
	const share = (tokens: number): string => (window ? `${((tokens / window) * 100).toFixed(1)}%` : '');
	const cached = usage?.cached ?? 0;
	const rows: [string, number][] = usage
		? [
				['Input', Math.max(0, usage.input - cached)],
				['Cached input', cached],
				['Output', usage.output],
			]
		: [];
	return {
		id: `codex-usage-${used}`,
		model,
		used: contextTokens(used),
		window: window ? contextTokens(window) : '',
		percent: window ? `${Math.round((used / window) * 100)}%` : '',
		categories: rows.map(([name, tokens]) => ({ name, tokens: contextTokens(tokens), share: share(tokens) })),
	};
}
