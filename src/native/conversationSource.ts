/**
 * The conversation source (spec 0.12.0, §6.1): the seam between the session
 * model and whatever reads a session's content.
 *
 * A source opens one session and hands back a {@link Conversation}: a state,
 * notes that it changed, and a lifetime. That is all two readers have in
 * common — a transcript file followed by its tail (`./transcriptConversation.ts`)
 * and an agent's own thread over its protocol. What only a transcript has
 * (a path, images by line, a plan file, subagents) stays on the transcript
 * reader, which the session model knows as a concrete class beside it.
 *
 * The invariants every source keeps, which `tests/conversationContract.test.ts`
 * checks:
 *
 * - `replaced` comes before the first `turns` of a new state;
 * - after `close()` nothing is said;
 * - a turn's id is stable through a `resync`, so a view keeps its place;
 * - nothing goes backwards through a `resync`: what was finished stays finished;
 * - `key` says "the same session": an equal key is not opened again.
 *
 * A source never calls a runtime and does not know a pane exists. No Obsidian
 * here, and no `node:*`.
 */

import type { AgentFormat, AgentVocabulary } from '../agents/format';
import type { ConversationState, SessionInfo } from './conversation';
import type { PendingRequest } from './pendingRequest';

/**
 * Which agent session a thread target names. A placeholder until
 * `src/agentSession/ref.ts` exists (spec §6.2), which will define it and be
 * imported here instead; the fields are the ones the spec gives it.
 */
// TODO(spec 0.12.0 §6.2): replace with the type from src/agentSession/ref.ts.
export interface AgentSessionRef {
	/** The catalog id: `codex`. */
	agent: string;
	/** The runtime, meaning the host. */
	endpointId: string;
	/** The scope key the binding was started in. */
	scope: string;
	/** Minted at start, stable through a server restart and a terminal swap. */
	bindingId: string;
	/** The agent's own session id. */
	sessionId: string;
	generation: number;
}

/** The session to read, as the session model had it from the watcher. */
export type ConversationTarget =
	| { via: 'transcript'; key: string; format: AgentFormat; path: string }
	| { via: 'thread'; key: string; vocabulary: AgentVocabulary; session: AgentSessionRef };

/** The key of a transcript target: equal keys are the same session. */
export function transcriptKey(path: string): string {
	return `t:${path}`;
}

/** Opens sessions of one kind of reader. */
export interface ConversationSource {
	/** Opens one session: says what there is first, then every change, until `close()`. */
	open(target: ConversationTarget, changed: (change: ConversationChange) => void): Conversation;
}

export type ConversationChange =
	/**
	 * The state was swapped: the first read, a file replaced, a resync after
	 * a break, or earlier turns loaded (`earlier`).
	 */
	| { type: 'replaced'; earlier?: boolean; resync?: boolean }
	/** Turns in the state changed, or were removed without a replace. */
	| { type: 'turns'; changed: readonly string[]; removed: readonly string[] }
	/** Something in `facts()` is new. */
	| { type: 'facts' };

/** One open session. */
export interface Conversation {
	/** The conversation now. The same object, changed in place between notes. */
	readonly state: ConversationState;
	/** What the model shows beside the turns. Read again after `facts`. */
	facts(): ConversationFacts;
	/** Whether anybody looks: a source may read more cheaply when nobody does. */
	setLive(live: boolean): void;
	/** Tries again after a read problem. */
	retry(): void;
	/** Fetches earlier turns. Does nothing unless `facts().earlier` is `more`. */
	loadEarlier(): void;
	close(): void;
}

export interface ConversationFacts {
	/** Whether the session's content has been read at all yet. */
	loaded: boolean;
	/** Why it cannot be read, in words for the view, or null. */
	problem: string | null;
	sessionInfo: SessionInfo;
	earlier: 'none' | 'more' | 'loading';
	/** Requests the source itself holds. Always empty for a transcript. */
	requests: readonly PendingRequest[];
	/** The source says the agent waits on the user, also when it does not know the request. */
	waiting: 'approval' | 'input' | null;
}
