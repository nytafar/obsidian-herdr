/**
 * Where a managed Codex request's waiting card stands (spec 0.12.0, §10.4,
 * §11.3, as §21.2 and §21.3 sharpen them), as a value the view draws:
 *
 * ```
 * [*] --> open: delivered in this epoch
 * open --> sent: the user answers, the permit is given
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
 * conversation, so a card that is gone is no card here. What is left is
 * read off three things the agent holds: the request as the conversation
 * holds it (delivered on the open epoch, or carried), the answers sent to it
 * that are not settled (the ledger), and the input lease's local copy.
 *
 * Answer buttons only in `open`, only for a supported request (a command
 * approval without a network context, §10.4), only while {@link
 * NATIVE_ANSWERS} is on, and only while this client holds the native view's
 * input with nothing pending, or with only an unconfirmed answer to this
 * very request pending (the same-key exception of §21.2). That answer is
 * read off the lease, not only the ledger, so a request replayed after
 * Obsidian restarted is "still asking" and answerable again too.
 *
 * The words are the view's (`../native/waitingCard.ts`). Pure: no link, no
 * timers.
 */

import { requestKeyId, type RequestKey } from '../agentSession/ref';
import type { LedgerEntry } from '../agentSession/intent';
import { pendingUnconfirmed, type InputLease } from '../agentSession/inputLease';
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
	/** The answers to it the ledger holds that are not settled (`IntentLedger.openAnswers`). */
	answers: readonly LedgerEntry[];
	/** The input lease's local copy, or null while it cannot be read. */
	lease: InputLease | null;
	/** This Gjetr client. */
	clientId: string;
	/** This Obsidian process: a `pending` of this client from another one is an earlier answer whose fate is unknown (§21.2). */
	session: string;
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
	const { held, answers, lease, key } = input;
	const supported = supportedRequest(held.request);
	const asking = supported ? null : askingText(held.request);
	const base = { supported, asking, stillAsking: false, answers: [] as ManagedRequestCard['answers'] };
	if (held.state === 'checking' || held.state === 'hidden') return { ...base, state: 'carried', waiting: false };
	if (held.state === 'waiting') return { ...base, state: 'carried', waiting: true };
	// Delivered on the open epoch: what was answered on this epoch decides, and one answered on an earlier one makes it "still asking".
	const here = answers.filter((entry) => entry.epoch === held.epoch);
	if (here.some((entry) => entry.state === 'sent')) return { ...base, state: 'sent', waiting: false };
	if (here.length) return { ...base, state: 'uncertain', waiting: false };
	const mine = lease !== null && lease.owner === 'native' && lease.holder === input.clientId && lease.generation === key.generation;
	const pending = lease?.pending ?? null;
	// An earlier answer to this very request that may still arrive, as the lease has it: no local history needed, so it holds after a restart too.
	const earlier =
		pending !== null &&
		pending.type === 'answer' &&
		pending.request === requestKeyId(key) &&
		pendingUnconfirmed(pending, { clientId: input.clientId, session: input.session });
	const stillAsking = answers.length > 0 || earlier;
	const free = pending === null || earlier;
	const answerable = (input.nativeAnswers ?? NATIVE_ANSWERS) && supported && mine && free;
	return {
		...base,
		state: 'open',
		waiting: false,
		stillAsking,
		answers: answerable ? offeredAnswers(held.request, input.serverVersion) : [],
	};
}
