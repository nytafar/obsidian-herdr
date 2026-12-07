/**
 * Where a managed Codex request's waiting card stands (spec 0.12.0, §10.4,
 * §11.3, as §21.3 and ADR-0023 have them), as a value the view draws:
 *
 * ```
 * [*] --> open: delivered in this epoch
 * open --> sent: the user answers here
 * open --> [*]: evidence
 * sent --> [*]: evidence
 * sent --> uncertain: 5 s without evidence, or the link broke
 * open --> carried: the link broke
 * carried --> open: delivered again in a new epoch
 * uncertain --> open: delivered again in a new epoch ("Codex is still asking")
 * carried --> [*]: evidence
 * uncertain --> [*]: evidence
 * ```
 *
 * "Evidence" (§9.3 as §21.3 has it) removes the request from the
 * conversation, so a card that is gone is no card here: whoever answered,
 * this window, another one or the TUI, `serverRequest/resolved` closes it.
 * What is left is read off two things the agent holds: the request as the
 * conversation holds it (delivered on the open epoch, or carried), and this
 * client's own answers to it that are not settled (the ledger).
 *
 * Answer buttons in `open`, for a supported request (a command approval
 * without a network context, §10.4), while {@link NATIVE_ANSWERS} is on.
 * Nobody owns the input (ADR-0023): if another client answered first,
 * Codex refuses the second answer and the card closes on
 * `serverRequest/resolved`.
 *
 * The words are the view's (`../native/waitingCard.ts`). Pure: no link, no
 * timers.
 */

import type { RequestKey } from '../agentSession/ref';
import type { LedgerEntry } from '../agentSession/intent';
import type { ManagedRequestCard } from '../native/pendingRequest';
import { CODEX_METHOD } from './wireContract';
import { offeredAnswers } from './control';
import type { ThreadRequestState } from './threadConversation';
import type { CodexServerRequest } from './wire';

/**
 * Measuring gate N1 (§10.4): the native view answers a command approval
 * while the TUI shows the same dialog, and the command runs exactly once,
 * or not at all after a denial. Passed on Codex 0.172.0 and 0.174.0
 * (finding `codex-app-server`), so the answer buttons are on. Turned off,
 * every card is "Open in terminal" alone (B14).
 */
export const NATIVE_ANSWERS = true;

/** What Codex asks, in plain words, for a request the view cannot answer (§11.3). */
const ASKING: Readonly<Record<string, string>> = {
	[CODEX_METHOD.fileChangeApproval]: 'approval to change files',
	[CODEX_METHOD.commandApproval]: 'approval to run a command',
	'item/tool/requestUserInput': 'an answer to a question',
	'item/permissions/requestApproval': 'more permissions',
	'mcpServer/elicitation/request': 'input for an MCP server',
	applyPatchApproval: 'approval to change files',
	execCommandApproval: 'approval to run a command',
};

/** The request as the conversation holds it. */
export interface HeldRequest {
	request: CodexServerRequest;
	state: ThreadRequestState;
	/** The epoch it is delivered on; null while carried. */
	epoch: number | null;
}

export interface CardInput {
	key: RequestKey;
	held: HeldRequest;
	/** This client's answers to it that are not settled (`IntentLedger.openAnswers`). */
	answers: readonly LedgerEntry[];
	/** The server's Codex version, for the answers it takes (§21.5). */
	serverVersion: string | null;
	/** {@link NATIVE_ANSWERS}, unless a test says otherwise. */
	nativeAnswers?: boolean;
}

/** What Codex asks, in words, or null when the method is not one the view can name. */
export function askingText(request: CodexServerRequest): string | null {
	if (request.type === 'commandApproval') return request.network ? 'network access' : ASKING[CODEX_METHOD.commandApproval] ?? null;
	if (request.type === 'fileChangeApproval') return ASKING[CODEX_METHOD.fileChangeApproval] ?? null;
	return ASKING[request.method] ?? null;
}

/** Whether the view can answer this request at all (§10.4): a command approval without a network context. */
export function supportedRequest(request: CodexServerRequest): boolean {
	return request.type === 'commandApproval' && !request.network;
}

/** The card's state for one request, by the diagram above. */
export function managedRequestCard(input: CardInput): ManagedRequestCard {
	const { held, answers } = input;
	const supported = supportedRequest(held.request);
	const asking = supported ? null : askingText(held.request);
	const base = { supported, asking, stillAsking: false, answers: [] as ManagedRequestCard['answers'] };
	if (held.state === 'checking' || held.state === 'hidden') return { ...base, state: 'carried', waiting: false };
	if (held.state === 'waiting') return { ...base, state: 'carried', waiting: true };
	// Delivered on the open epoch: what was answered on this epoch decides, and one answered on an earlier one makes it "still asking".
	const here = answers.filter((entry) => entry.epoch === held.epoch);
	if (here.some((entry) => entry.state === 'sent')) return { ...base, state: 'sent', waiting: false };
	if (here.length) return { ...base, state: 'uncertain', waiting: false };
	const answerable = (input.nativeAnswers ?? NATIVE_ANSWERS) && supported;
	return {
		...base,
		state: 'open',
		waiting: false,
		stillAsking: answers.length > 0,
		answers: answerable ? offeredAnswers(held.request, input.serverVersion) : [],
	};
}
