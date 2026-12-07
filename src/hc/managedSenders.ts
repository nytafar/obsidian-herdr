/**
 * The native view's senders for managed Codex panes on herdr-core (spec
 * 0.12.0, §10.2): every prompt, Stop and card answer becomes an intent to
 * the agent's App Server, sent whenever the view is connected (nobody owns
 * the input, ADR-0023), and **nothing is ever typed or read on a managed
 * agent's TUI screen** to answer it (§10.2: keys and screen are refused).
 * Every other pane goes as before.
 *
 * - `prompt.send`: a `prompt` intent (the start itself before the first
 *   message, §21.1); "Send now" while a turn runs is a `steer` of it. It
 *   resolves when the receipt is `accepted`, and otherwise rejects with the
 *   receipt's words, so the box keeps the text. A held queue row that finds
 *   a turn running right before it goes (§21.5) is held back, not failed.
 *   A prompt not known to have arrived is this window's own "Not
 *   confirmed", with "Try again" (`recheck`) and "Send anyway".
 * - `prompt.interrupt`: Stop.
 * - `responder.respond`: the card's answer, by the request's opaque id.
 * - the session bar (§17): the model, effort and mode pickers change the
 *   thread's settings as Codex's own pickers do (`ManagedAgent.updateSettings`),
 *   from the models the App Server lists with each model's own efforts, and
 *   Codex's `/permissions` presets; the readout's breakdown is the newest
 *   call's usage. Nothing is shown as changed until Codex says it is.
 *   Before the first message they show what its turn will run with, and a
 *   pick is held by the agent and shown at once, until the first message
 *   carries it to the new thread.
 * - the `/` list (slash recordings): the thread's skills from its own App
 *   Server, and `/compact` and `/review`, which `prompt.send` runs as their
 *   calls (`ManagedAgent.prompt`). A Codex pane that is not managed has none.
 */

import { codexPreset } from '../agents/codex/vocabulary';
import { contextTokens, type ContextBreakdown, type ContextUsageReader } from '../native/contextBreakdown';
import { PromptHeldBack, PromptUnconfirmed, SEND_NOW, type KeySender, type PromptSender } from '../native/promptSender';
import { effortText, type SessionSettingsSender, type SettingChoice } from '../native/sessionSettings';
import type { IntentReceipt } from '../agentSession/intent';
import type { WaitingResponder } from '../native/pendingRequest';
import type { ScreenAccess } from '../native/screenAccess';
import type { AgentControls, WireGuard } from '../native/agentControls';
import type { CommandCatalogSource } from '../native/commandCatalog';
import type { HcManagedAgents } from './managedAgents';

/** Said when keys or the screen are asked of a managed agent's terminal from the native view. */
export const MANAGED_NO_KEYS = 'managed Codex is answered from its native view or its terminal, never by keys from here';

/** What the box says of a prompt Codex folded into the turn that runs (§21.5): nothing is sent again. */
export const ADDED_TO_RUNNING_TURN = 'Added to the running turn';

/** Said for images in a managed agent's prompt box. */
export const MANAGED_NO_IMAGES = 'Images are not sent to managed Codex yet.';

type Agents = () => HcManagedAgents | null;

/** Codes a held queue row waits out rather than fails on: a turn that started before it went (§21.5), or the first message still on its way. */
const HOLD_CODES = new Set(['send-pending', 'turn-running']);

/** Resolves for a receipt that says the agent took it; throws its words otherwise. */
function settleReceipt(receipt: IntentReceipt, held: boolean): void {
	if (receipt.status === 'accepted' || receipt.status === 'settled') return;
	if (receipt.status === 'rejected' && held && HOLD_CODES.has(receipt.code)) throw new PromptHeldBack(receipt.message);
	throw new Error(receipt.message);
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
				// A queue row: checked for a running turn right before it goes (§21.5).
				...(options?.held ? { held: true } : {}),
				// "Send anyway": the earlier unconfirmed prompt is decided once this one goes.
				...(options?.sendAnyway ? { sendAnyway: options.sendAnyway } : {}),
			});
			// Not known to have arrived (§10.3): the box keeps the text and offers "Try again" and "Send anyway".
			if (receipt.status === 'unconfirmed' && receipt.intentId) {
				// The first message's is the agent's to settle by asking Codex (§21.1): no "Send anyway" for it.
				const record = agent.unconfirmedPrompt();
				throw new PromptUnconfirmed(receipt.message, receipt.intentId, !(record?.intentId === receipt.intentId && !record.sendAnyway));
			}
			settleReceipt(receipt, options?.held === true);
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
		// Only a TUI that moved to another thread (B25); nobody owns the input.
		blocked: (paneId) => (agentAt(paneId) ? (agents()?.blockedReason(paneId) ?? null) : (plain.blocked?.(paneId) ?? null)),
		// This window's own record of a prompt not confirmed (§10.3), whichever of its boxes asks.
		unconfirmed: (paneId) => {
			const agent = agentAt(paneId);
			return agent ? agent.unconfirmedPrompt() : (plain.unconfirmed?.(paneId) ?? null);
		},
		// Delivered after all (§10.3), from the agent's ledger: the box says so and clears an unchanged draft.
		delivered: (paneId, intentId) => {
			const agent = agentAt(paneId);
			return agent ? agent.deliveredPrompt(intentId) : (plain.delivered?.(paneId, intentId) ?? null);
		},
		// "Try again": Codex asked whether the thread has it.
		recheck: (paneId, intentId) => {
			const agent = agentAt(paneId);
			return agent ? agent.checkPrompt(intentId) : (plain.recheck?.(paneId, intentId) ?? Promise.resolve(false));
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
 * The `/` list of a Codex pane: a managed agent's, read from its own App
 * Server for the pane's folder; nothing for any other Codex pane.
 */
export function managedCommandCatalog(agents: Agents): CommandCatalogSource {
	const agentAt = (paneId: string | undefined) => (paneId ? (agents()?.pane(paneId)?.agent ?? null) : null);
	return {
		catalog: (cwd, paneId) => agentAt(paneId)?.commandCatalog(cwd) ?? [],
		prefetch: (cwd, paneId) => agentAt(paneId)?.prefetchCommands(cwd),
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
			return agent.settingsUnavailable();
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
