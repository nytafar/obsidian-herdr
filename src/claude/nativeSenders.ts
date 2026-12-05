/**
 * The native view's senders for an agent driven over Claude's stream-json
 * protocol: the `claude` kind's (ADR-0007) and herdr-core's controlled
 * agents (ADR-0021). Both answer the same `agent.*` methods on a client
 * (`./scope.ts`'s `ClaudeClient`, `../hc/controlledAgents.ts`'s
 * `controlledClient`), so the prompt box, the waiting card, the session
 * bar's pickers and the context readout are one set for both.
 *
 * No Obsidian, no Node.
 */

import type { ContextBreakdown, ContextUsageReader } from '../native/contextBreakdown';
import type { SessionInfo } from '../native/conversation';
import type { WaitingResponder } from '../native/pendingRequest';
import { NO_CONNECTION_MESSAGE, type PromptClient, type PromptSender } from '../native/promptSender';
import type { SessionSettingsSender, SettingScope } from '../native/sessionSettings';
import type { ContextUsage } from './protocol';
import { contextBreakdownOf } from './sessionInfo';

type Client = () => PromptClient | null;

function connected(client: Client): PromptClient {
	const current = client();
	if (!current) throw new Error(NO_CONNECTION_MESSAGE);
	return current;
}

/**
 * Prompts as user messages, images as stream-json image blocks (#144), and
 * Stop as the `interrupt` control request. A held row and Send now (#159)
 * are the same line: a turn that runs takes it in at its next tool boundary.
 */
export function protocolPromptSender(client: Client): Required<Pick<PromptSender, 'send' | 'imagesUnavailable' | 'interrupt'>> {
	return {
		async send(paneId, text, images = []) {
			await connected(client).request('agent.prompt', {
				target: paneId,
				text,
				...(images.length ? { images: [...images] } : {}),
			});
		},
		imagesUnavailable: () => null,
		async interrupt(paneId) {
			await connected(client).request('agent.interrupt', { target: paneId });
		},
	};
}

/** The waiting card's answers, as `control_response`. */
export function protocolResponder(client: Client): WaitingResponder {
	return {
		async respond(paneId, requestId, answer) {
			await connected(client).request('agent.respond', { target: paneId, request: requestId, answer });
		},
	};
}

/**
 * The session bar's pickers (#162): control requests over the agent's
 * stream, session only, mid-turn too (they apply from the next turn). The
 * default is never saved from here: how a `/model <alias>` user message
 * behaves over stream-json is not measured. `startDefaults` reads Claude's
 * user settings for what a new session starts with; `who` names the agent
 * in the one refusal.
 */
export function protocolSessionSettings(
	client: Client,
	startDefaults: (model: SessionInfo['model'] | null) => Promise<SessionInfo | null>,
	who: string,
): SessionSettingsSender {
	const request = async (method: string, params: Record<string, string>): Promise<void> => {
		await connected(client).request(method, params);
	};
	const sessionOnly = (scope: SettingScope): void => {
		if (scope !== 'session') throw new Error(`${who} changes this session only`);
	};
	return {
		scopes: ['session'],
		settings: ['model', 'effort', 'mode'],
		midTurn: true,
		async setModel(paneId, model, scope) {
			sessionOnly(scope);
			await request('agent.set_model', { target: paneId, model });
		},
		async setEffort(paneId, effort, scope) {
			sessionOnly(scope);
			await request('agent.set_effort', { target: paneId, effort });
		},
		setMode: (paneId, mode) => request('agent.set_permission_mode', { target: paneId, mode }),
		// Before the first `system:init`: the mode the process is started with,
		// and the model and effort Claude's user settings give a new session.
		// `manual` is what `--permission-mode` takes for the mode Claude writes
		// as `default`.
		async readStart(paneId) {
			const current = client();
			if (!current) return null;
			const start = await current
				.request<{ permissionMode?: unknown } | null>('agent.start_info', { target: paneId })
				.catch(() => null);
			const info = { ...((await startDefaults(null).catch(() => null)) ?? {}) };
			const mode = typeof start?.permissionMode === 'string' ? start.permissionMode : '';
			if (mode) info.permissionMode = mode === 'manual' ? 'default' : mode;
			return Object.keys(info).length > 0 ? info : null;
		},
	};
}

/** Every breakdown read here gets its own id, whichever reader read it. */
let contextReads = 0;

/**
 * The readout's breakdown (#171): `get_context_usage`, which writes nothing
 * to the conversation, where a TUI pane is sent `/context`.
 */
export function protocolContextUsage(client: Client): ContextUsageReader {
	return {
		async read(paneId): Promise<ContextBreakdown> {
			const usage = await connected(client).request<ContextUsage>('agent.context_usage', { target: paneId });
			return contextBreakdownOf(usage, `get_context_usage-${++contextReads}`);
		},
	};
}
