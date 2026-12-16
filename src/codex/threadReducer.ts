/**
 * A Codex thread folded into the neutral conversation model (spec 0.12.0,
 * §9.1, §9.2, §21.5): a resume snapshot first, then the events of the same
 * epoch, into a {@link ConversationState} built with {@link TurnDraft}.
 *
 * The protocol has no sequence numbers, so the fold promises no lossless
 * stream. It promises that the snapshot and completed items are the truth,
 * that deltas are a preview, and that nothing goes backwards (B22), wherever
 * a message comes from:
 *
 * | Message | Rule |
 * |---|---|
 * | `turn/started` | A turn that exists is left alone; an unknown one goes last. |
 * | `turn/completed` | Always applies: an outcome, never taken back. Its items are a summary (`itemsView: summary`, §21.5) and are never read as the item list. |
 * | `item/started` | An item that exists is left alone, from the snapshot or an event. |
 * | `item/completed` | Carries the whole item and replaces what is there, unless that has ended. |
 * | deltas | Only for an item this epoch saw `item/started` for, absent from the snapshot, and not ended. Every other delta is dropped. A message's text, a reasoning summary's text (each new section after a blank line, as the completed item joins them) and a command's output each grow their own entry. |
 * | an item running in the snapshot | Frozen with the snapshot's content; replaced whole by `item/completed`. |
 * | anything of another epoch | Dropped. |
 *
 * A snapshot merges the same way: a turn it has gains its outcome and the
 * items it lacked, an item that ended in it replaces one still running, and
 * nothing it lacks is removed. So the order snapshot and events are folded in
 * changes nothing at the end (the permutation test in
 * `tests/codexThreadReducer.test.ts`).
 *
 * Codex to the model (§9.1): `userMessage` first in a turn is its prompt,
 * later ones are steers; `agentMessage` is text with its phase; `reasoning` a
 * thought; `commandExecution`, `fileChange`, `mcpToolCall` and `webSearch`
 * are tool calls, named by their item type (`CODEX_VOCABULARY.toolKinds`);
 * `contextCompaction` a compaction with no readable summary; any other item a
 * generic tool call named by its type with its raw JSON as the result (PRD
 * G5). A command's row and an unknown item's open to their output
 * (`ToolEntry.row`, §11.2). A turn's plan is one to-do list entry, replaced
 * by each update, and its diff is the turn's `diff` (§11.4).
 *
 * Pure: no link, no timers.
 */

import { CODEX_TOOL_NAMES } from '../agents/codex/vocabulary';
import {
	TurnDraft,
	type CompactionEntry,
	type ConversationState,
	type NoticeEntry,
	type ReduceResult,
	type SteerEntry,
	type TextEntry,
	type ThinkingEntry,
	type ToolEntry,
	type ToolStatus,
	type Turn,
	type TurnEntry,
	type TurnOutcome,
} from '../native/conversation';
import type { CodexEvent, WireItem, WireItemStatus, WirePlanStep, WireTurn, WireTurnStatus } from './wire';

/** The most of a running command's output kept from its deltas (§9.2). */
export const COMMAND_OUTPUT_TAIL = 64 * 1024;

/** What the fold remembers of one item. */
export interface ThreadItemRecord {
	turnId: string;
	/** The entry it is shown as; null for the userMessage that is its turn's prompt. */
	entry: TurnEntry | null;
	/** Whether it has ended: nothing but nothing changes it now. */
	ended: boolean;
	/** The epoch whose `item/started` added it: the only epoch whose deltas it takes. Null otherwise. */
	liveEpoch: number | null;
	/** A reasoning item's: the highest summary section its deltas have brought. */
	summaryIndex?: number;
}

/** A turn's plan as `turn/plan/updated` last said it (§11.4). */
export interface ThreadPlan {
	explanation: string | null;
	steps: WirePlanStep[];
}

export interface ThreadState extends ConversationState {
	/** The epoch whose snapshot was folded last; events of any other are dropped. */
	epoch: number;
	readonly items: Map<string, ThreadItemRecord>;
	/** The userMessage item that is each turn's prompt, by turn id. */
	readonly prompts: Map<string, string>;
	readonly plans: Map<string, ThreadPlan>;
	readonly diffs: Map<string, string>;
	/** Turns whose failure message is in their entries already. */
	readonly failures: Set<string>;
	/**
	 * Per turn, the item the epoch's events last started (its entry, or
	 * `prompt`): an item the events bring that the state lacks goes right
	 * after it. A replay after a snapshot then puts an item the snapshot left
	 * out (a message still streaming) where it was, not after what followed.
	 */
	readonly cursors: Map<string, { epoch: number; after: TurnEntry | 'prompt' }>;
}

/** A user message the fold saw for the first time. */
export interface SeenUserMessage {
	itemId: string;
	turnId: string;
	/** The client message id it carries: Gjetr's `gjetr:…`, the TUI's own, or null. */
	clientId: string | null;
	/** From an event of the epoch, not a snapshot or an earlier page. */
	live: boolean;
}

export interface ThreadReduceResult extends ReduceResult<ThreadState> {
	/** User messages added by this fold. */
	messages: SeenUserMessage[];
	/** Items that ended in this fold (or were added already ended), by id. */
	endedItems: string[];
	/** Turns that got their outcome in this fold. */
	endedTurns: string[];
}

export function emptyThread(): ThreadState {
	return {
		turns: [],
		raw: {},
		epoch: 0,
		items: new Map(),
		prompts: new Map(),
		plans: new Map(),
		diffs: new Map(),
		failures: new Set(),
		cursors: new Map(),
	};
}

/** A turn's outcome, from its status; none while it runs (§9.1). */
export function turnOutcome(status: WireTurnStatus): TurnOutcome | null {
	if (status === 'completed') return 'completed';
	if (status === 'interrupted') return 'aborted';
	if (status === 'failed') return 'failed';
	return null;
}

function toolStatus(status: WireItemStatus): ToolStatus {
	if (status === 'inProgress') return 'running';
	if (status === 'completed') return 'done';
	if (status === 'failed') return 'error';
	if (status === 'declined') return 'declined';
	return 'unknown';
}

/**
 * What a voice session hands a thread: the envelope Codex's realtime
 * delegation wraps the spoken words in (0.174). The words are the prompt.
 * Only a message that is the envelope and nothing else is one: Codex renders
 * it as the whole message (`realtime_delegation.rs`), simple child elements
 * (`source`, `input`, `transcript_delta`) whose text is XML-escaped, so none
 * holds a `<`. A typed prompt that merely quotes an envelope stays typed.
 */
const DELEGATION = /^<realtime_delegation(?:\s[^>]*)?>((?:\s*<([a-z_]+)(?:\s[^>]*)?>[^<]*<\/\2>)*)\s*<\/realtime_delegation>$/;
const DELEGATED_INPUT = /<input(?:\s[^>]*)?>([^<]*)<\/input>/;

/** The escapes Codex's `escape_xml_text` writes, and only those, each undone once. */
const XML_ESCAPES: Record<string, string> = { amp: '&', lt: '<', gt: '>' };
function unescapeXmlText(text: string): string {
	return text.replace(/&(amp|lt|gt);/g, (escape, name: string) => XML_ESCAPES[name] ?? escape);
}

/** A user message's words, and whether they were spoken to a voice session rather than typed. */
function promptOf(item: Extract<WireItem, { type: 'userMessage' }>): { text: string; spoken: boolean } {
	const text = item.content
		.filter((input): input is { type: 'text'; text: string } => input.type === 'text')
		.map((input) => input.text)
		.join('\n');
	const children = DELEGATION.exec(text.trim())?.[1];
	const input = children === undefined ? undefined : DELEGATED_INPUT.exec(children)?.[1];
	return input === undefined ? { text, spoken: false } : { text: unescapeXmlText(input).trim(), spoken: true };
}

/** A time in milliseconds since the epoch as an ISO timestamp, or undefined for none. */
function isoOf(ms: number | undefined): string | undefined {
	if (ms === undefined) return undefined;
	const date = new Date(ms);
	return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** An item's times on the tool call it is shown as, where the server gave them. */
function timed(entry: ToolEntry, item: WireItem): ToolEntry {
	const startTs = isoOf(item.startedAtMs);
	const endTs = isoOf(item.completedAtMs);
	if (startTs) entry.startTs = startTs;
	if (endTs) entry.endTs = endTs;
	if (item.durationMs !== undefined) entry.durationMs = item.durationMs;
	return entry;
}

/** Whether an item is over by its own word: a tool's final status, or a kind that never changes. */
function endedByItself(item: WireItem): boolean {
	switch (item.type) {
		case 'commandExecution':
		case 'fileChange':
		case 'mcpToolCall':
			return item.status !== 'inProgress';
		case 'userMessage':
		case 'contextCompaction':
		case 'enteredReviewMode':
		case 'exitedReviewMode':
			return true;
		default:
			return false;
	}
}

function tool(
	id: string,
	name: string,
	input: Record<string, unknown>,
	result: string | null,
	status: ToolStatus,
	row?: ToolEntry['row'],
): ToolEntry {
	const entry: ToolEntry = { kind: 'tool', id, name, input, result, status, notification: null, report: null };
	if (row) entry.row = row;
	return entry;
}

/** The id of a turn's plan entry: one per turn, replaced by each update (§11.4). */
export function planEntryId(turnId: string): string {
	return `plan:${turnId}`;
}

/** A plan step's status, as the to-do list says it. */
function todoStatus(status: WirePlanStep['status']): 'pending' | 'in_progress' | 'completed' {
	if (status === 'inProgress') return 'in_progress';
	if (status === 'completed') return 'completed';
	return 'pending';
}

/**
 * The plan as a to-do list entry (§11.4): the list the view already draws,
 * with the explanation as a line over it.
 */
function planEntry(turnId: string, explanation: string | null, steps: readonly WirePlanStep[]): ToolEntry {
	const input: Record<string, unknown> = {
		todos: steps.map((step) => ({ content: step.step, status: todoStatus(step.status) })),
	};
	if (explanation) input.explanation = explanation;
	return tool(planEntryId(turnId), CODEX_TOOL_NAMES.plan, input, null, 'done');
}

/** The entry an item is shown as; `ended` for the kinds whose status the item does not carry. */
function entryOf(item: Exclude<WireItem, { type: 'userMessage' }>, ended: boolean): TurnEntry {
	switch (item.type) {
		case 'agentMessage': {
			const entry: TextEntry = { kind: 'text', messageId: item.id, text: item.text };
			if (item.phase === 'final_answer') entry.phase = 'final';
			else if (item.phase === 'commentary') entry.phase = 'commentary';
			return entry;
		}
		case 'reasoning': {
			const entry: ThinkingEntry = { kind: 'thinking', messageId: item.id, text: item.summary.join('\n\n') };
			return entry;
		}
		case 'commandExecution': {
			const input: Record<string, unknown> = { command: item.command };
			if (item.cwd !== null) input.cwd = item.cwd;
			if (item.exitCode !== null) input.exitCode = item.exitCode;
			return timed(
				tool(item.id, CODEX_TOOL_NAMES.command, input, item.aggregatedOutput, toolStatus(item.status), {
					kind: 'command',
					exitCode: item.exitCode,
				}),
				item,
			);
		}
		case 'fileChange': {
			const input: Record<string, unknown> = {
				changes: item.changes.map((change) => ({ ...change })),
			};
			const first = item.changes[0]?.path;
			if (first !== undefined) input.path = first;
			const result = item.status === 'inProgress' ? null : item.changes.map((change) => change.diff).join('\n');
			return timed(tool(item.id, CODEX_TOOL_NAMES.fileChange, input, result, toolStatus(item.status)), item);
		}
		case 'mcpToolCall':
			return timed(tool(item.id, CODEX_TOOL_NAMES.mcp, { server: item.server, tool: item.tool }, null, toolStatus(item.status)), item);
		case 'webSearch':
			return timed(tool(item.id, CODEX_TOOL_NAMES.webSearch, { query: item.query }, null, ended ? 'done' : 'running'), item);
		case 'contextCompaction': {
			const entry: CompactionEntry = { kind: 'compaction', summary: '' };
			return entry;
		}
		// As Codex's TUI says them; the review itself is the agent message that follows.
		case 'enteredReviewMode': {
			const entry: NoticeEntry = { kind: 'notice', text: item.review ? `Code review started: ${item.review}` : 'Code review started', at: isoOf(item.startedAtMs) ?? '' };
			return entry;
		}
		case 'exitedReviewMode': {
			const entry: NoticeEntry = { kind: 'notice', text: 'Code review finished', at: isoOf(item.startedAtMs) ?? '' };
			return entry;
		}
		case 'other':
			return timed(
				tool(item.id, item.itemType || 'item', { type: item.itemType }, rawJson(item.raw), ended ? 'unknown' : 'running', {
					kind: 'item',
				}),
				item,
			);
	}
}

function rawJson(raw: unknown): string {
	try {
		return JSON.stringify(raw, null, 2) ?? '';
	} catch {
		return '';
	}
}

/**
 * The turn a wire turn is shown as: its own, or the one it runs inside. A
 * review's model turn is started under its own id, while its items and its
 * outcome come under the turn `review/start` answered with (slash recordings).
 */
function turnIdOf(wire: WireTurn): string {
	return wire.rootTurnId ?? wire.id;
}

/** One fold: the draft over the state's turns, and what it saw. */
class Fold {
	readonly draft: TurnDraft;
	readonly messages: SeenUserMessage[] = [];
	readonly endedItems: string[] = [];
	readonly endedTurns: string[] = [];

	constructor(readonly state: ThreadState) {
		this.draft = new TurnDraft(state.turns);
	}

	finish(): ThreadReduceResult {
		const { changedTurnIds, removedTurnIds } = this.draft.finish();
		return {
			state: this.state,
			changedTurnIds,
			removedTurnIds,
			messages: this.messages,
			endedItems: this.endedItems,
			endedTurns: this.endedTurns,
		};
	}

	/** The turn `id`, made where `place` says when it is not there. */
	turn(id: string, place: { at: number } | 'last' = 'last'): Turn {
		const found = this.draft.turn(id);
		if (found) return found;
		if (place === 'last') return this.draft.open(id, '');
		const turn: Turn = { id, prompt: '', entries: [], headings: [] };
		this.state.turns.splice(place.at, 0, turn);
		this.draft.touch(id);
		return turn;
	}

	/** A turn's start, once, where the server says when. */
	started(turn: Turn, wire: WireTurn): void {
		if (turn.ts || !wire.startedAt) return;
		turn.ts = wire.startedAt;
		this.draft.touch(turn.id);
	}

	/**
	 * Sets a turn's outcome, once, with when it ended and how long it ran; a
	 * failure says its message once, as a notice.
	 */
	outcome(turn: Turn, wire: WireTurn): void {
		const outcome = turnOutcome(wire.status);
		if (!outcome || turn.outcome) return;
		turn.outcome = outcome;
		if (wire.completedAt) turn.endedTs = wire.completedAt;
		if (wire.durationMs !== undefined) turn.workedMs = wire.durationMs;
		else if (turn.ts && turn.endedTs) turn.workedMs = Date.parse(turn.endedTs) - Date.parse(turn.ts);
		this.draft.touch(turn.id);
		this.endedTurns.push(turn.id);
		if (outcome === 'failed' && wire.error && !this.state.failures.has(turn.id)) {
			this.state.failures.add(turn.id);
			turn.entries.push({ kind: 'notice', text: wire.error, at: turn.endedTs ?? '', tone: 'warn' });
		}
	}

	/**
	 * Adds an item the state does not hold yet, at `at` in its turn's entries
	 * (the end by default). Returns its record.
	 */
	add(turn: Turn, item: WireItem, ended: boolean, liveEpoch: number | null, live: boolean, at?: number): ThreadItemRecord {
		let entry: TurnEntry | null;
		if (item.type === 'userMessage') {
			const said = promptOf(item);
			if (!this.state.prompts.has(turn.id) && turn.prompt === '') {
				this.state.prompts.set(turn.id, item.id);
				turn.prompt = said.text;
				if (said.spoken) turn.promptFacts = { ...turn.promptFacts, spoken: true };
				entry = null;
			} else {
				const steer: SteerEntry = { kind: 'steer', text: said.text };
				if (said.spoken) steer.spoken = true;
				entry = steer;
			}
			this.messages.push({ itemId: item.id, turnId: turn.id, clientId: item.clientId, live });
		} else {
			entry = entryOf(item, ended);
		}
		if (entry) {
			const where = at === undefined ? turn.entries.length : Math.min(Math.max(at, 0), turn.entries.length);
			turn.entries.splice(where, 0, entry);
		}
		const record: ThreadItemRecord = { turnId: turn.id, entry, ended, liveEpoch };
		if (item.type === 'exitedReviewMode') this.dropReviewDraft(turn);
		this.state.items.set(item.id, record);
		if (ended) this.endedItems.push(item.id);
		this.draft.touch(turn.id);
		return record;
	}

	/**
	 * A review ended: the review model's own message, started and never
	 * completed, goes. Codex sends the review as a message of its own after
	 * it, and keeps only that one in the thread (slash recordings).
	 */
	private dropReviewDraft(turn: Turn): void {
		for (const [id, record] of this.state.items) {
			if (record.turnId !== turn.id || record.ended || record.entry?.kind !== 'text') continue;
			const at = turn.entries.indexOf(record.entry);
			if (at >= 0) turn.entries.splice(at, 1);
			record.entry = null;
			record.ended = true;
			record.liveEpoch = null;
			this.endedItems.push(id);
		}
	}

	/** Replaces a held item, not ended, with its whole new content. */
	replace(record: ThreadItemRecord, item: WireItem, ended: boolean): void {
		const turn = this.draft.turn(record.turnId);
		if (!turn) return;
		if (item.type === 'userMessage') {
			const said = promptOf(item);
			if (record.entry === null) {
				turn.prompt = said.text;
				if (said.spoken) turn.promptFacts = { ...turn.promptFacts, spoken: true };
			} else if (record.entry.kind === 'steer') {
				record.entry.text = said.text;
				if (said.spoken) record.entry.spoken = true;
			}
		} else {
			const next = entryOf(item, ended);
			const at = record.entry ? turn.entries.indexOf(record.entry) : -1;
			if (at >= 0) turn.entries[at] = next;
			else turn.entries.push(next);
			record.entry = next;
		}
		if (ended && !record.ended) this.endedItems.push(item.id);
		record.ended = record.ended || ended;
		record.liveEpoch = null;
		this.draft.touch(turn.id);
	}

	/** Adds an item an event brought, right after the item the epoch's events last started in its turn. */
	addLive(turnId: string, item: WireItem, ended: boolean, liveEpoch: number | null, epoch: number): ThreadItemRecord {
		const turn = this.turn(turnId);
		const cursor = this.state.cursors.get(turnId);
		let at: number | undefined;
		if (cursor?.epoch === epoch) {
			if (cursor.after === 'prompt') at = 0;
			else {
				const index = turn.entries.indexOf(cursor.after);
				if (index >= 0) at = index + 1;
			}
		}
		return this.add(turn, item, ended, liveEpoch, true, at);
	}

	/**
	 * The epoch's events have reached this item: what they add next in its
	 * turn goes after it. A prompt the epoch's events reach after they placed
	 * items of its turn (a review's, which comes after the review's start,
	 * slash recordings) leaves the place where it was.
	 */
	follow(record: ThreadItemRecord, epoch: number): void {
		const held = this.state.cursors.get(record.turnId);
		if (record.entry === null && held?.epoch === epoch && held.after !== 'prompt') return;
		this.state.cursors.set(record.turnId, { epoch, after: record.entry ?? 'prompt' });
	}

	/**
	 * Merges one turn of a snapshot or a page: its outcome, and the items it
	 * has that the state lacks or holds unfinished. A turn inside another (a
	 * review's model turn) gives its items to that one and no outcome: the
	 * thread keeps it `interrupted` though the review it ran in completed.
	 */
	mergeTurn(wire: WireTurn, place: { at: number } | 'last'): void {
		const inner = wire.rootTurnId !== undefined;
		const turn = this.turn(turnIdOf(wire), place);
		if (!inner) this.started(turn, wire);
		const over = !inner && turnOutcome(wire.status) !== null;
		let cursor = -1;
		wire.items.forEach((item, index) => {
			const ended = over || endedByItself(item);
			const held = this.state.items.get(item.id);
			if (held) {
				if (!held.ended && ended) this.replace(held, item, true);
				// Frozen: whatever runs on takes no delta from here on, only its item/completed.
				else held.liveEpoch = null;
				cursor = held.entry ? turn.entries.indexOf(held.entry) + 1 : Math.max(cursor, 0);
				return;
			}
			let at = cursor;
			if (at < 0) at = this.nextHeldIndex(turn, wire.items.slice(index + 1));
			const record = this.add(turn, item, ended, null, false, at);
			if (record.entry) cursor = turn.entries.indexOf(record.entry) + 1;
		});
		if (!inner) this.outcome(turn, wire);
	}

	/** Where the first of `items` the turn already shows stands; the end when none. */
	private nextHeldIndex(turn: Turn, items: readonly WireItem[]): number {
		for (const item of items) {
			const entry = this.state.items.get(item.id)?.entry;
			if (!entry) continue;
			const at = turn.entries.indexOf(entry);
			if (at >= 0) return at;
		}
		return turn.entries.length;
	}
}

/**
 * Where an unknown turn of a page goes among the held ones: right after the
 * page's previous turn when that is held, else before the page's next held
 * turn, else last (`newest`, a resume snapshot) or first (`earlier`, an
 * older page).
 */
function placeOf(state: ThreadState, page: readonly WireTurn[], index: number, side: 'newest' | 'earlier'): { at: number } | 'last' {
	const ids = state.turns.map((turn) => turn.id);
	for (let i = index - 1; i >= 0; i--) {
		const at = ids.indexOf(page[i]?.id ?? '');
		if (at >= 0) return { at: at + 1 };
	}
	for (let i = index + 1; i < page.length; i++) {
		const at = ids.indexOf(page[i]?.id ?? '');
		if (at >= 0) return { at };
	}
	return side === 'newest' ? 'last' : { at: 0 };
}

function mergePage(state: ThreadState, turns: readonly WireTurn[], side: 'newest' | 'earlier'): ThreadReduceResult {
	const fold = new Fold(state);
	turns.forEach((wire, index) => {
		const held = state.turns.some((turn) => turn.id === turnIdOf(wire));
		fold.mergeTurn(wire, held ? 'last' : placeOf(state, turns, index, side));
	});
	return fold.finish();
}

/**
 * Folds a resume snapshot (the newest page, oldest turn first) and makes
 * `epoch` the epoch events are taken from. Anything held and not in the
 * snapshot stays.
 */
export function reduceSnapshot(state: ThreadState, epoch: number, turns: readonly WireTurn[]): ThreadReduceResult {
	state.epoch = epoch;
	return mergePage(state, turns, 'newest');
}

/** Folds an earlier page (oldest turn first): what it has that is not held goes before the held turns. */
export function reduceEarlier(state: ThreadState, turns: readonly WireTurn[]): ThreadReduceResult {
	return mergePage(state, turns, 'earlier');
}

/** Folds one event of `epoch`. An event of any other epoch changes nothing. */
export function reduceEvent(state: ThreadState, epoch: number, event: CodexEvent): ThreadReduceResult {
	const fold = new Fold(state);
	if (epoch !== state.epoch) return fold.finish();
	switch (event.type) {
		case 'turnStarted': {
			const turn = fold.turn(turnIdOf(event.turn));
			if (event.turn.rootTurnId === undefined) fold.started(turn, event.turn);
			break;
		}
		case 'turnCompleted': {
			const turn = fold.turn(turnIdOf(event.turn));
			// A turn inside another ends with it: only the outer turn's outcome is the turn's.
			if (event.turn.rootTurnId === undefined) {
				fold.started(turn, event.turn);
				fold.outcome(turn, event.turn);
			}
			break;
		}
		case 'itemStarted': {
			const held = state.items.get(event.item.id);
			if (held) {
				fold.follow(held, epoch);
				break;
			}
			const ended = endedByItself(event.item);
			fold.follow(fold.addLive(event.turnId, event.item, ended, ended ? null : epoch, epoch), epoch);
			break;
		}
		case 'itemCompleted': {
			const held = state.items.get(event.item.id);
			if (held?.ended) break;
			if (held) fold.replace(held, event.item, true);
			else fold.follow(fold.addLive(event.turnId, event.item, true, null, epoch), epoch);
			break;
		}
		case 'agentMessageDelta':
		case 'reasoningSummaryDelta':
		case 'commandOutputDelta': {
			const held = state.items.get(event.itemId);
			if (!held || held.ended || held.liveEpoch !== epoch || !held.entry) break;
			const entry = held.entry;
			if (event.type === 'agentMessageDelta' && entry.kind === 'text') entry.text += event.delta;
			else if (event.type === 'reasoningSummaryDelta' && entry.kind === 'thinking') {
				// A new section starts after a blank line, as the completed item's sections are joined.
				const index = event.summaryIndex;
				if (index !== null && index > (held.summaryIndex ?? 0) && entry.text !== '') entry.text += '\n\n';
				if (index !== null && index > (held.summaryIndex ?? -1)) held.summaryIndex = index;
				entry.text += event.delta;
			}
			else if (event.type === 'commandOutputDelta' && entry.kind === 'tool') {
				const output = (entry.result ?? '') + event.delta;
				entry.result = output.length > COMMAND_OUTPUT_TAIL ? output.slice(-COMMAND_OUTPUT_TAIL) : output;
			} else break;
			fold.draft.touch(held.turnId);
			break;
		}
		case 'turnPlanUpdated': {
			state.plans.set(event.turnId, { explanation: event.explanation, steps: event.plan.map((step) => ({ ...step })) });
			// One entry per turn, where the first update came; each update replaces it (§11.4).
			const turn = fold.turn(event.turnId);
			const entry = planEntry(event.turnId, event.explanation, event.plan);
			const at = turn.entries.findIndex((held) => held.kind === 'tool' && held.id === entry.id);
			if (at >= 0) turn.entries[at] = entry;
			else turn.entries.push(entry);
			fold.draft.touch(turn.id);
			break;
		}
		case 'turnDiffUpdated': {
			state.diffs.set(event.turnId, event.diff);
			const turn = fold.turn(event.turnId);
			turn.diff = event.diff;
			fold.draft.touch(turn.id);
			break;
		}
		default:
			break;
	}
	return fold.finish();
}
