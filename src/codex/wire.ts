/**
 * The Codex App Server messages Gjetr uses (spec 0.12.0, §9–§10), each with
 * a narrow, tolerant parser, and the params Gjetr sends. Hand-written on
 * purpose: types are not generated for the server's 190-odd methods (§6.3).
 *
 * Tolerance, as the repo's JSON API rule asks:
 *
 * - unknown fields are ignored;
 * - an unknown notification parses to null, and is ignored above;
 * - an unknown item type survives as `{ type: 'other', itemType, raw }`, so the
 *   view can show it generically (§9.1, PRD G5);
 * - an unknown server request survives as `{ type: 'other', method }`, which
 *   is never answered (B20);
 * - a known message missing a field Gjetr needs parses to null (a
 *   notification) or the generic shape (a server request); a response
 *   missing one throws a {@link WireError}, which fails that call only.
 *
 * Every field read or sent here is listed in `./wireContract.ts`, which the
 * schema check reads; `tests/codexWire.test.ts` holds the two together.
 */

import type { WireId } from '../agentSession/ref';
import { CODEX_METHOD } from './wireContract';

/** A response did not have the shape Gjetr needs. */
export class WireError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'WireError';
	}
}

type Json = Record<string, unknown>;

function record(value: unknown): Json | null {
	return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : null;
}

function text(value: unknown): string | null {
	return typeof value === 'string' ? value : null;
}

function int(value: unknown): number | null {
	return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function list(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

function isWireId(value: unknown): value is WireId {
	return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));
}

// ---------------------------------------------------------------------------
// Items, turns, threads

export type WireUserInput =
	| { type: 'text'; text: string }
	| { type: 'localImage'; path: string }
	| { type: 'image'; url: string }
	| { type: 'other'; inputType: string };

export type WireItemStatus = 'inProgress' | 'completed' | 'failed' | 'declined' | 'other';

export type WireFileChangeKind = 'add' | 'delete' | 'update' | 'other';

export interface WireFileChange {
	path: string;
	kind: WireFileChangeKind;
	/** Where an `update` moved the file, if it did. */
	movePath: string | null;
	diff: string;
}

/**
 * When an item started and ended, in milliseconds since the epoch, and how
 * long the server says it took, where it says (0.174). Absent fields are
 * ones the server left out or sent as null.
 */
export interface WireItemTimes {
	startedAtMs?: number;
	completedAtMs?: number;
	durationMs?: number;
}

export type WireItem = WireItemTimes & WireItemBody;

type WireItemBody =
	| { type: 'userMessage'; id: string; clientId: string | null; content: WireUserInput[] }
	| { type: 'agentMessage'; id: string; text: string; phase: 'final_answer' | 'commentary' | null }
	| { type: 'reasoning'; id: string; summary: string[] }
	| {
			type: 'commandExecution';
			id: string;
			command: string;
			cwd: string | null;
			status: WireItemStatus;
			aggregatedOutput: string | null;
			exitCode: number | null;
	  }
	| { type: 'fileChange'; id: string; status: WireItemStatus; changes: WireFileChange[] }
	| { type: 'mcpToolCall'; id: string; server: string; tool: string; status: WireItemStatus }
	| { type: 'webSearch'; id: string; query: string }
	| { type: 'contextCompaction'; id: string }
	/**
	 * A review's start or end (`review/start`, slash recordings): `review` is
	 * what is reviewed ("current changes", the instructions) when it starts,
	 * and the review's text when it ends.
	 */
	| { type: 'enteredReviewMode' | 'exitedReviewMode'; id: string; review: string }
	/** A type Gjetr does not read, or a known one missing what Gjetr needs: its type name and raw JSON. */
	| { type: 'other'; id: string; itemType: string; raw: unknown };

export type WireTurnStatus = 'inProgress' | 'completed' | 'interrupted' | 'failed' | 'other';
/** How much of a turn's items came: `summary` (as in `turn/completed`) is not all of them. */
export type WireItemsView = 'full' | 'summary' | 'notLoaded' | 'other';

export interface WireTurn {
	id: string;
	/**
	 * The turn this one runs inside, when it is not its own: a review's model
	 * turn names the turn `review/start` answered with, which carries all its
	 * items and its outcome (slash recordings). Absent for a turn of its own.
	 */
	rootTurnId?: string;
	status: WireTurnStatus;
	itemsView: WireItemsView;
	items: WireItem[];
	error: string | null;
	/** When the turn started, as an ISO timestamp, where the server says. */
	startedAt?: string;
	/** When it ended, as an ISO timestamp, where the server says. */
	completedAt?: string;
	/** How long it ran in milliseconds, as the server counts it. */
	durationMs?: number;
}

export interface WireThreadStatus {
	type: 'idle' | 'active' | 'systemError' | 'notLoaded' | 'other';
	waitingOnApproval: boolean;
	waitingOnUserInput: boolean;
}

export interface WireThread {
	id: string;
	/** A thread App Server made for itself (the title call); never the user's (finding `codex-app-server`). */
	ephemeral: boolean;
	name: string | null;
	status: WireThreadStatus;
	/** Empty when asked without turns. */
	turns: WireTurn[];
	/** The thread a subagent's thread was spawned from; null for a thread of its own (B25, §21.5). */
	parentThreadId: string | null;
	/** A subagent thread's role; null for a thread of its own. */
	agentRole: string | null;
}

export interface WireTurnsPage {
	/** Newest first, as the server pages by default. */
	turns: WireTurn[];
	/** Continues in the same direction: older turns. Null at the start of the thread. */
	nextCursor: string | null;
	/** For the opposite direction, anchor included: newer turns, and updates to the newest one here. */
	backwardsCursor: string | null;
}

function itemStatus(value: unknown, known: readonly string[] = ['inProgress', 'completed', 'failed', 'declined']): WireItemStatus {
	return typeof value === 'string' && known.includes(value) ? (value as WireItemStatus) : 'other';
}

function userInput(value: unknown): WireUserInput | null {
	const input = record(value);
	if (!input) return null;
	const type = text(input.type) ?? '';
	if (type === 'text') {
		const body = text(input.text);
		return body === null ? null : { type, text: body };
	}
	if (type === 'localImage') {
		const path = text(input.path);
		return path === null ? null : { type, path };
	}
	if (type === 'image') {
		const url = text(input.url);
		return url === null ? null : { type, url };
	}
	return { type: 'other', inputType: type };
}

function fileChange(value: unknown): WireFileChange | null {
	const change = record(value);
	if (!change) return null;
	const path = text(change.path);
	if (path === null) return null;
	const kindRecord = record(change.kind);
	const kindType = text(kindRecord?.type);
	const kind: WireFileChangeKind = kindType === 'add' || kindType === 'delete' || kindType === 'update' ? kindType : 'other';
	return {
		path,
		kind,
		movePath: kind === 'update' ? text(kindRecord?.move_path) : null,
		diff: text(change.diff) ?? '',
	};
}

/** A time the server gives in seconds or in milliseconds since the epoch, as an ISO timestamp. */
function isoTime(value: unknown): string | undefined {
	const at = int(value);
	if (at === null) return undefined;
	const date = new Date(at > 1e12 ? at : at * 1000);
	return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** An item's times, for the kinds shown with them; `duration` for the kinds the server times itself. */
function itemTimes(item: Json, duration: boolean): WireItemTimes {
	const startedAtMs = int(item.startedAtMs);
	const completedAtMs = int(item.completedAtMs);
	const durationMs = duration ? int(item.durationMs) : null;
	return {
		...(startedAtMs !== null ? { startedAtMs } : {}),
		...(completedAtMs !== null ? { completedAtMs } : {}),
		...(durationMs !== null ? { durationMs } : {}),
	};
}

/** One `ThreadItem`; null only when it has no id. */
export function parseItem(value: unknown): WireItem | null {
	const item = record(value);
	if (!item) return null;
	const type = text(item.type) ?? '';
	const id = text(item.id);
	if (id === null) return null;
	const other = (): WireItem => ({ type: 'other', id, itemType: type, raw: value });
	switch (type) {
		case 'userMessage':
			return {
				type,
				id,
				clientId: text(item.clientId),
				content: list(item.content)
					.map(userInput)
					.filter((input): input is WireUserInput => input !== null),
			};
		case 'agentMessage': {
			const body = text(item.text);
			if (body === null) return other();
			const phase = text(item.phase);
			return { type, id, text: body, phase: phase === 'final_answer' || phase === 'commentary' ? phase : null };
		}
		case 'reasoning':
			return { type, id, summary: list(item.summary).filter((s): s is string => typeof s === 'string') };
		case 'commandExecution': {
			const command = text(item.command);
			if (command === null) return other();
			return {
				type,
				id,
				command,
				cwd: text(item.cwd),
				status: itemStatus(item.status),
				aggregatedOutput: text(item.aggregatedOutput),
				exitCode: int(item.exitCode),
				...itemTimes(item, true),
			};
		}
		case 'fileChange':
			return {
				type,
				id,
				status: itemStatus(item.status),
				changes: list(item.changes)
					.map(fileChange)
					.filter((change): change is WireFileChange => change !== null),
				...itemTimes(item, false),
			};
		case 'mcpToolCall': {
			const server = text(item.server);
			const tool = text(item.tool);
			if (server === null || tool === null) return other();
			return { type, id, server, tool, status: itemStatus(item.status, ['inProgress', 'completed', 'failed']), ...itemTimes(item, true) };
		}
		case 'webSearch': {
			const query = text(item.query);
			return query === null ? other() : { type, id, query, ...itemTimes(item, false) };
		}
		case 'contextCompaction':
			return { type, id };
		case 'enteredReviewMode':
		case 'exitedReviewMode':
			return { type, id, review: text(item.review) ?? '', ...itemTimes(item, false) };
		default:
			return other();
	}
}

/** One `Turn`; null without an id. */
export function parseTurn(value: unknown): WireTurn | null {
	const turn = record(value);
	if (!turn) return null;
	const id = text(turn.id);
	if (id === null) return null;
	const status = text(turn.status);
	const view = text(turn.itemsView);
	const root = text(turn.rootTurnId);
	const startedAt = isoTime(turn.startedAt);
	const completedAt = isoTime(turn.completedAt);
	const durationMs = int(turn.durationMs);
	return {
		id,
		...(startedAt ? { startedAt } : {}),
		...(completedAt ? { completedAt } : {}),
		...(durationMs !== null ? { durationMs } : {}),
		...(root !== null && root !== id ? { rootTurnId: root } : {}),
		status:
			status === 'inProgress' || status === 'completed' || status === 'interrupted' || status === 'failed'
				? status
				: 'other',
		itemsView: view === 'full' || view === 'summary' || view === 'notLoaded' ? view : 'other',
		items: list(turn.items)
			.map(parseItem)
			.filter((item): item is WireItem => item !== null),
		error: text(record(turn.error)?.message),
	};
}

function turns(value: unknown): WireTurn[] {
	return list(value)
		.map(parseTurn)
		.filter((turn): turn is WireTurn => turn !== null);
}

/** A `ThreadStatus`. Anything unreadable is `other`, with no flags. */
export function parseThreadStatus(value: unknown): WireThreadStatus {
	const status = record(value);
	const type = text(status?.type);
	if (type === 'active') {
		const flags = list(status?.activeFlags);
		return {
			type,
			waitingOnApproval: flags.includes('waitingOnApproval'),
			waitingOnUserInput: flags.includes('waitingOnUserInput'),
		};
	}
	return {
		type: type === 'idle' || type === 'systemError' || type === 'notLoaded' ? type : 'other',
		waitingOnApproval: false,
		waitingOnUserInput: false,
	};
}

/** A `Thread`; null without an id. */
export function parseThread(value: unknown): WireThread | null {
	const thread = record(value);
	if (!thread) return null;
	const id = text(thread.id);
	if (id === null) return null;
	return {
		id,
		ephemeral: thread.ephemeral === true,
		name: text(thread.name),
		status: parseThreadStatus(thread.status),
		turns: turns(thread.turns),
		parentThreadId: text(thread.parentThreadId),
		agentRole: text(thread.agentRole),
	};
}

function turnsPage(value: unknown): WireTurnsPage | null {
	const page = record(value);
	if (!page) return null;
	return { turns: turns(page.data), nextCursor: text(page.nextCursor), backwardsCursor: text(page.backwardsCursor) };
}

// ---------------------------------------------------------------------------
// Responses

export interface InitializeResult {
	userAgent: string;
	/** The server's Codex version, from its user agent (`<client>/<version> (...)`); null if unreadable. */
	serverVersion: string | null;
	codexHome: string | null;
	platformOs: string | null;
}

function need<T>(value: T | null, what: string): T {
	if (value === null) throw new WireError(`${what} missing from the answer`);
	return value;
}

export function parseInitializeResult(value: unknown): InitializeResult {
	const result = need(record(value), CODEX_METHOD.initialize);
	const userAgent = need(text(result.userAgent), 'userAgent');
	const version = /^[^/\s]+\/(\d+\.\d+\.\d+[^\s]*)/.exec(userAgent);
	return {
		userAgent,
		serverVersion: version?.[1] ?? null,
		codexHome: text(result.codexHome),
		platformOs: text(result.platformOs),
	};
}

export interface ThreadResumeResult {
	thread: WireThread;
	/** The newest turns, when `initialTurnsPage` was asked for and the server gave it. */
	page: WireTurnsPage | null;
	/** What the thread runs with now (§17): the resume answer says, from 0.172.0 on (parity recordings). */
	settings: WireThreadSettings;
}

/**
 * What a thread's next turn runs with (§17, the session bar): its model,
 * reasoning effort, approval policy and reviewer, and its sandbox's type.
 * Each null where the server does not say, or says something Gjetr does not
 * read (a granular approval policy).
 */
export interface WireThreadSettings {
	model: string | null;
	effort: string | null;
	/** `untrusted`, `on-request`, `never`, …; null for a granular policy. */
	approvalPolicy: string | null;
	/** `user`, `auto_review`, …. */
	approvalsReviewer: string | null;
	/** The sandbox policy's `type`: `readOnly`, `workspaceWrite`, `dangerFullAccess`, …. */
	sandbox: string | null;
}

function threadSettings(model: unknown, effort: unknown, approvalPolicy: unknown, reviewer: unknown, sandbox: unknown): WireThreadSettings {
	return {
		model: text(model),
		effort: text(effort),
		approvalPolicy: text(approvalPolicy),
		approvalsReviewer: text(reviewer),
		sandbox: text(record(sandbox)?.type),
	};
}

export function parseThreadResult(value: unknown, method: string): WireThread {
	return need(parseThread(record(value)?.thread), `${method} thread`);
}

export function parseThreadResumeResult(value: unknown): ThreadResumeResult {
	const result = record(value);
	return {
		thread: parseThreadResult(value, CODEX_METHOD.threadResume),
		page: turnsPage(result?.initialTurnsPage),
		settings: threadSettings(result?.model, result?.reasoningEffort, result?.approvalPolicy, result?.approvalsReviewer, result?.sandbox),
	};
}

/** One model `model/list` offers, as a picker shows it (§17). */
export interface WireModel {
	/** The name `turn/start` and `thread/settings/update` take. */
	model: string;
	displayName: string;
	/** Hidden from the default picker list. */
	hidden: boolean;
	/** The reasoning efforts this model takes, in the server's order. */
	efforts: string[];
	/** Whether a thread runs it when the user's config names no model (pickers recordings). */
	isDefault: boolean;
	/** The effort it runs with when the thread names none; null where the server does not say. */
	defaultEffort: string | null;
}

/**
 * What the user's Codex config says a new thread runs with (`config/read`,
 * pickers recordings): each null where the config is silent. A new thread
 * with no overrides answers the same; a null model is `model/list`'s default,
 * a null effort the model's own default.
 */
export interface WireStartConfig {
	model: string | null;
	effort: string | null;
	/** Null for a granular policy too. */
	approvalPolicy: string | null;
	approvalsReviewer: string | null;
	/** As the config writes it: `read-only`, `workspace-write`, `danger-full-access`. */
	sandboxMode: string | null;
}

export function parseConfigReadResult(value: unknown): WireStartConfig {
	const config = need(record(record(value)?.config), CODEX_METHOD.configRead);
	return {
		model: text(config.model),
		effort: text(config.model_reasoning_effort),
		approvalPolicy: text(config.approval_policy),
		approvalsReviewer: text(config.approvals_reviewer),
		sandboxMode: text(config.sandbox_mode),
	};
}

/** `config/read` for the folder a new thread starts in; no layers. */
export function configReadParams(cwd: string | null): Json {
	return cwd ? { cwd } : {};
}

export interface ModelListResult {
	models: WireModel[];
	nextCursor: string | null;
}

export function parseModelListResult(value: unknown): ModelListResult {
	const result = need(record(value), CODEX_METHOD.modelList);
	const models: WireModel[] = [];
	for (const entry of list(result.data)) {
		const model = record(entry);
		const name = text(model?.model);
		if (!model || name === null) continue;
		models.push({
			model: name,
			displayName: text(model.displayName) ?? name,
			hidden: model.hidden === true,
			efforts: list(model.supportedReasoningEfforts)
				.map((option) => text(record(option)?.reasoningEffort))
				.filter((effort): effort is string => effort !== null),
			isDefault: model.isDefault === true,
			defaultEffort: text(model.defaultReasoningEffort),
		});
	}
	return { models, nextCursor: text(result.nextCursor) };
}

export function parseTurnsPageResult(value: unknown): WireTurnsPage {
	return need(turnsPage(value), CODEX_METHOD.threadTurnsList);
}

export interface LoadedThreadsResult {
	threadIds: string[];
	nextCursor: string | null;
}

export function parseLoadedThreadsResult(value: unknown): LoadedThreadsResult {
	const result = need(record(value), CODEX_METHOD.threadLoadedList);
	return {
		threadIds: list(result.data).filter((id): id is string => typeof id === 'string'),
		nextCursor: text(result.nextCursor),
	};
}

/** `turn/start` answers with the turn it started, or, while one runs, the running one (finding S2). */
export function parseTurnStartResult(value: unknown): WireTurn {
	return need(parseTurn(record(value)?.turn), `${CODEX_METHOD.turnStart} turn`);
}

export function parseTurnSteerResult(value: unknown): string {
	return need(text(record(value)?.turnId), `${CODEX_METHOD.turnSteer} turnId`);
}

/** `review/start` answers with the turn the review runs in, on the thread itself (inline). */
export function parseReviewStartResult(value: unknown): WireTurn {
	return need(parseTurn(record(value)?.turn), `${CODEX_METHOD.reviewStart} turn`);
}

/** Where a skill comes from, as `skills/list` says: `repo`, `user`, `system`, `admin`. */
export type WireSkillScope = 'repo' | 'user' | 'system' | 'admin' | 'other';

/** One skill `skills/list` offers (slash recordings). */
export interface WireSkill {
	name: string;
	/** What the skill says it does in a line: its interface's, else its own short one, else its description. */
	description: string;
	/** Its `SKILL.md`, absolute, on the agent's machine. */
	path: string;
	scope: WireSkillScope;
	enabled: boolean;
	/** The plugin it comes with, when it does. */
	pluginId: string | null;
}

/** `skills/list`: every folder's skills, in one list; an entry without a name or path is left out. */
export function parseSkillsListResult(value: unknown): WireSkill[] {
	const result = need(record(value), CODEX_METHOD.skillsList);
	const skills: WireSkill[] = [];
	for (const entry of list(result.data)) {
		for (const raw of list(record(entry)?.skills)) {
			const skill = record(raw);
			const name = text(skill?.name);
			const path = text(skill?.path);
			if (!skill || name === null || path === null) continue;
			const scope = text(skill.scope);
			skills.push({
				name,
				description: text(record(skill.interface)?.shortDescription) ?? text(skill.shortDescription) ?? text(skill.description) ?? '',
				path,
				scope: scope === 'repo' || scope === 'user' || scope === 'system' || scope === 'admin' ? scope : 'other',
				enabled: skill.enabled !== false,
				pluginId: text(skill.pluginId),
			});
		}
	}
	return skills;
}

// ---------------------------------------------------------------------------
// Notifications

export type CodexEvent =
	| { type: 'threadStarted'; thread: WireThread }
	| { type: 'threadStatusChanged'; threadId: string; status: WireThreadStatus }
	| { type: 'turnStarted'; threadId: string; turn: WireTurn }
	| { type: 'turnCompleted'; threadId: string; turn: WireTurn }
	| { type: 'itemStarted'; threadId: string; turnId: string; item: WireItem }
	| { type: 'itemCompleted'; threadId: string; turnId: string; item: WireItem }
	| { type: 'agentMessageDelta'; threadId: string; turnId: string; itemId: string; delta: string }
	/**
	 * Text of a reasoning item's summary as it streams, with the section it
	 * belongs to (`summaryIndex`, from 0); null where the server gave none.
	 */
	| { type: 'reasoningSummaryDelta'; threadId: string; turnId: string; itemId: string; delta: string; summaryIndex: number | null }
	| { type: 'commandOutputDelta'; threadId: string; turnId: string; itemId: string; delta: string }
	| { type: 'serverRequestResolved'; threadId: string; requestId: WireId }
	/** The turn's plan, whole: each update replaces the last (§11.4). */
	| { type: 'turnPlanUpdated'; threadId: string; turnId: string; explanation: string | null; plan: WirePlanStep[] }
	/** The turn's aggregated diff, whole: each update replaces the last (§11.4). */
	| { type: 'turnDiffUpdated'; threadId: string; turnId: string; diff: string }
	| { type: 'error'; threadId: string; turnId: string; message: string; willRetry: boolean }
	/** The thread's settings changed, by any client (§17): what its next turn runs with, whole. */
	| { type: 'settingsUpdated'; threadId: string; settings: WireThreadSettings }
	/** The context after a model call (§17): the last call's tokens, and the model's window. */
	| { type: 'tokenUsage'; threadId: string; usage: WireTokenUsage }
	/** The thread was named, by any client (`/rename` in the TUI, `thread/name/set`). */
	| { type: 'threadNamed'; threadId: string; name: string };

/** `thread/tokenUsage/updated`'s `last`, as the readout counts it: what the TUI calls "used". */
export interface WireTokenUsage {
	total: number;
	input: number;
	cachedInput: number;
	output: number;
	/** Null when the server does not know it. */
	contextWindow: number | null;
}

export interface WirePlanStep {
	step: string;
	status: 'pending' | 'inProgress' | 'completed' | 'other';
}

function planStep(value: unknown): WirePlanStep | null {
	const step = record(value);
	const body = text(step?.step);
	if (!step || body === null) return null;
	const status = text(step.status);
	return {
		step: body,
		status: status === 'pending' || status === 'inProgress' || status === 'completed' ? status : 'other',
	};
}

/** The thread an event is about; `threadStarted` names its own thread. */
export function eventThreadId(event: CodexEvent): string {
	return event.type === 'threadStarted' ? event.thread.id : event.threadId;
}

/** A server notification Gjetr reads; null for any other, or one missing what Gjetr needs. */
export function parseNotification(method: string, params: unknown): CodexEvent | null {
	const p = record(params);
	if (!p) return null;
	if (method === CODEX_METHOD.threadStarted) {
		const thread = parseThread(p.thread);
		return thread ? { type: 'threadStarted', thread } : null;
	}
	const threadId = text(p.threadId);
	switch (method) {
		case CODEX_METHOD.threadStatusChanged:
			return threadId === null ? null : { type: 'threadStatusChanged', threadId, status: parseThreadStatus(p.status) };
		case CODEX_METHOD.turnStarted:
		case CODEX_METHOD.turnCompleted: {
			const turn = parseTurn(p.turn);
			if (threadId === null || !turn) return null;
			return { type: method === CODEX_METHOD.turnStarted ? 'turnStarted' : 'turnCompleted', threadId, turn };
		}
		case CODEX_METHOD.itemStarted:
		case CODEX_METHOD.itemCompleted: {
			const turnId = text(p.turnId);
			const item = parseItem(p.item);
			if (threadId === null || turnId === null || !item) return null;
			return { type: method === CODEX_METHOD.itemStarted ? 'itemStarted' : 'itemCompleted', threadId, turnId, item };
		}
		case CODEX_METHOD.agentMessageDelta:
		case CODEX_METHOD.reasoningSummaryDelta:
		case CODEX_METHOD.commandOutputDelta: {
			const turnId = text(p.turnId);
			const itemId = text(p.itemId);
			const delta = text(p.delta);
			if (threadId === null || turnId === null || itemId === null || delta === null) return null;
			if (method === CODEX_METHOD.reasoningSummaryDelta) {
				return { type: 'reasoningSummaryDelta', threadId, turnId, itemId, delta, summaryIndex: int(p.summaryIndex) };
			}
			return {
				type: method === CODEX_METHOD.agentMessageDelta ? 'agentMessageDelta' : 'commandOutputDelta',
				threadId,
				turnId,
				itemId,
				delta,
			};
		}
		case CODEX_METHOD.serverRequestResolved: {
			const requestId = p.requestId;
			return threadId === null || !isWireId(requestId) ? null : { type: 'serverRequestResolved', threadId, requestId };
		}
		case CODEX_METHOD.turnPlanUpdated: {
			const turnId = text(p.turnId);
			if (threadId === null || turnId === null || !Array.isArray(p.plan)) return null;
			return {
				type: 'turnPlanUpdated',
				threadId,
				turnId,
				explanation: text(p.explanation),
				plan: list(p.plan)
					.map(planStep)
					.filter((step): step is WirePlanStep => step !== null),
			};
		}
		case CODEX_METHOD.turnDiffUpdated: {
			const turnId = text(p.turnId);
			const diff = text(p.diff);
			if (threadId === null || turnId === null || diff === null) return null;
			return { type: 'turnDiffUpdated', threadId, turnId, diff };
		}
		case CODEX_METHOD.threadSettingsUpdated: {
			const settings = record(p.threadSettings);
			if (threadId === null || !settings) return null;
			return {
				type: 'settingsUpdated',
				threadId,
				settings: threadSettings(settings.model, settings.effort, settings.approvalPolicy, settings.approvalsReviewer, settings.sandboxPolicy),
			};
		}
		case CODEX_METHOD.threadNameUpdated: {
			const name = text(p.threadName);
			return threadId === null || name === null ? null : { type: 'threadNamed', threadId, name };
		}
		case CODEX_METHOD.threadTokenUsageUpdated: {
			const usage = record(p.tokenUsage);
			const last = record(usage?.last);
			const total = int(last?.totalTokens);
			if (threadId === null || !usage || !last || total === null) return null;
			return {
				type: 'tokenUsage',
				threadId,
				usage: {
					total,
					input: int(last.inputTokens) ?? 0,
					cachedInput: int(last.cachedInputTokens) ?? 0,
					output: int(last.outputTokens) ?? 0,
					contextWindow: int(usage.modelContextWindow),
				},
			};
		}
		case CODEX_METHOD.error: {
			const turnId = text(p.turnId);
			const message = text(record(p.error)?.message);
			if (threadId === null || turnId === null || message === null) return null;
			return { type: 'error', threadId, turnId, message, willRetry: p.willRetry === true };
		}
		default:
			return null;
	}
}

// ---------------------------------------------------------------------------
// Server requests

export interface CommandApprovalRequest {
	type: 'commandApproval';
	id: WireId;
	threadId: string;
	turnId: string;
	itemId: string;
	/** Set when several callbacks share one item (zsh exec bridge, stdin). */
	approvalId: string | null;
	command: string | null;
	cwd: string | null;
	reason: string | null;
	/** A managed-network prompt, which Gjetr does not answer (§10.4). */
	network: boolean;
	/** The decisions offered, by name (an object decision by its one key); null when the server lists none. */
	availableDecisions: string[] | null;
}

export interface FileChangeApprovalRequest {
	type: 'fileChangeApproval';
	id: WireId;
	threadId: string;
	turnId: string;
	itemId: string;
	reason: string | null;
	grantRoot: string | null;
}

/** Any other server request, or a known one missing what Gjetr needs. Never answered (B20). */
export interface OtherServerRequest {
	type: 'other';
	id: WireId;
	method: string;
	threadId: string | null;
	/**
	 * The turn and item it is about, where it names them: never used to
	 * answer, only as evidence that it is gone once they end (§9.3), so a card
	 * whose `resolved` was lost in a break does not outlive its turn.
	 */
	turnId: string | null;
	itemId: string | null;
}

export type CodexServerRequest = CommandApprovalRequest | FileChangeApprovalRequest | OtherServerRequest;

function decisionName(value: unknown): string | null {
	if (typeof value === 'string') return value;
	const decision = record(value);
	if (!decision) return null;
	const keys = Object.keys(decision);
	return keys.length === 1 ? (keys[0] ?? null) : null;
}

/** A server request, with its id kept exactly as it came. */
export function parseServerRequest(id: WireId, method: string, params: unknown): CodexServerRequest {
	const p = record(params);
	const threadId = text(p?.threadId);
	const turnId = text(p?.turnId);
	const itemId = text(p?.itemId);
	const other: OtherServerRequest = { type: 'other', id, method, threadId, turnId, itemId };
	if (!p || threadId === null || turnId === null || itemId === null) return other;
	if (method === CODEX_METHOD.commandApproval) {
		const decisions = p.availableDecisions;
		return {
			type: 'commandApproval',
			id,
			threadId,
			turnId,
			itemId,
			approvalId: text(p.approvalId),
			command: text(p.command),
			cwd: text(p.cwd),
			reason: text(p.reason),
			network: p.networkApprovalContext !== undefined && p.networkApprovalContext !== null,
			availableDecisions: Array.isArray(decisions)
				? decisions.map(decisionName).filter((name): name is string => name !== null)
				: null,
		};
	}
	if (method === CODEX_METHOD.fileChangeApproval) {
		return {
			type: 'fileChangeApproval',
			id,
			threadId,
			turnId,
			itemId,
			reason: text(p.reason),
			grantRoot: text(p.grantRoot),
		};
	}
	return other;
}

// ---------------------------------------------------------------------------
// What Gjetr sends

export interface ClientInfo {
	name: string;
	title: string;
	version: string;
}

export function initializeParams(clientInfo: ClientInfo, experimentalApi: boolean): Json {
	return {
		clientInfo: { name: clientInfo.name, title: clientInfo.title, version: clientInfo.version },
		capabilities: { experimentalApi },
	};
}

export function threadStartParams(cwd: string): Json {
	return { cwd };
}

export interface TurnsPageRequest {
	limit: number;
}

export function threadResumeParams(threadId: string, initialTurnsPage: TurnsPageRequest | null): Json {
	const params: Json = { threadId, excludeTurns: true };
	if (initialTurnsPage) params.initialTurnsPage = { limit: initialTurnsPage.limit, itemsView: 'full' };
	return params;
}

export function threadReadParams(threadId: string, includeTurns: boolean): Json {
	return { threadId, includeTurns };
}

export interface TurnsListRequest {
	cursor: string | null;
	limit: number;
	/** `desc` (the default) pages towards older turns; `asc` with a backwards cursor towards newer ones. */
	sortDirection?: 'asc' | 'desc';
}

export function threadTurnsListParams(threadId: string, request: TurnsListRequest): Json {
	const params: Json = { threadId, cursor: request.cursor, limit: request.limit, itemsView: 'full' };
	if (request.sortDirection) params.sortDirection = request.sortDirection;
	return params;
}

export function threadLoadedListParams(): Json {
	return {};
}

/**
 * A skill sent beside a prompt's text, as Codex's own composer sends one
 * picked with `$`: the model gets the skill's `SKILL.md` after the text
 * (slash recordings).
 */
export interface WireSkillInput {
	name: string;
	/** The `SKILL.md` path `skills/list` gave. */
	path: string;
}

function textInput(body: string, skills: readonly WireSkillInput[]): Json[] {
	return [{ type: 'text', text: body, text_elements: [] }, ...skills.map((skill) => ({ type: 'skill', name: skill.name, path: skill.path }))];
}

/** `clientUserMessageId` comes back as the `userMessage`'s `clientId`: proof of delivery (§10.3). */
export function turnStartParams(threadId: string, body: string, clientUserMessageId: string, skills: readonly WireSkillInput[] = []): Json {
	return { threadId, input: textInput(body, skills), clientUserMessageId };
}

export function turnSteerParams(
	threadId: string,
	expectedTurnId: string,
	body: string,
	clientUserMessageId: string,
	skills: readonly WireSkillInput[] = [],
): Json {
	return { threadId, expectedTurnId, input: textInput(body, skills), clientUserMessageId };
}

/** `skills/list` for one folder; none is the thread's own folder. */
export function skillsListParams(cwd: string | null): Json {
	return cwd ? { cwds: [cwd] } : {};
}

export function threadCompactStartParams(threadId: string): Json {
	return { threadId };
}

/** `thread/name/set`: the thread's own name, which Codex's session list and every client's title show. */
export function threadNameSetParams(threadId: string, name: string): Json {
	return { threadId, name };
}

/** What a review looks at, as Codex's `/review` offers it: the working tree, or instructions of the user's own. */
export type ReviewTarget = { type: 'uncommittedChanges' } | { type: 'custom'; instructions: string };

/** `review/start`, inline on the thread (the default delivery). */
export function reviewStartParams(threadId: string, target: ReviewTarget): Json {
	return { threadId, target: target.type === 'custom' ? { type: 'custom', instructions: target.instructions } : { type: 'uncommittedChanges' } };
}

/** One page of `model/list`: the first without a cursor. */
export function modelListParams(cursor: string | null): Json {
	return cursor === null ? {} : { cursor };
}

/**
 * A change to what the thread's next turns run with (§17), as the TUI makes
 * it: a model, an effort, or a permission preset (approval policy, reviewer
 * and a named permissions profile). Only what is set is sent.
 */
export interface ThreadSettingsChange {
	model?: string;
	effort?: string;
	approvalPolicy?: string;
	approvalsReviewer?: string;
	/** A permissions profile id: `:read-only`, `:workspace`, `:danger-full-access`. */
	permissions?: string;
}

/** `thread/settings/update` (experimental): applied at once, then `thread/settings/updated` (parity recordings). */
export function threadSettingsUpdateParams(threadId: string, change: ThreadSettingsChange): Json {
	const params: Json = { threadId };
	for (const key of ['model', 'effort', 'approvalPolicy', 'approvalsReviewer', 'permissions'] as const) {
		const value = change[key];
		if (value !== undefined) params[key] = value;
	}
	return params;
}

export function turnInterruptParams(threadId: string, turnId: string): Json {
	return { threadId, turnId };
}

/** The decisions Gjetr may send for a command approval (§10.2). */
export type CommandDecision = 'accept' | 'acceptForSession' | 'decline';

export function commandApprovalResult(decision: CommandDecision): Json {
	return { decision };
}
