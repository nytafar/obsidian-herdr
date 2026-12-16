/**
 * What Gjetr relies on in the Codex App Server protocol (spec 0.12.0, §6.3,
 * §8.4), in one place: every method, notification and server request
 * `./wire.ts` and `./link.ts` use, and every field they send or read.
 *
 * Two readers share it:
 *
 * - `./wire.ts` takes its method names from {@link CODEX_METHOD};
 * - `npm run codex:schema-check -- --binary <codex>`
 *   (`scripts/codex-schema-check.mjs`) generates the JSON schema from a Codex
 *   binary and checks every entry here against it. That is how a new Codex
 *   version is judged (§8.4).
 *
 * `tests/codexWire.test.ts` holds the two together: it runs the parsers over
 * the phase S recordings with every field read tracked, and the builders
 * with every field sent walked, and checks both against this list, both ways.
 *
 * Plain data, no imports: the schema check loads this file by itself.
 *
 * A path names a field from the message's `params` (or, for `result`, the
 * response's `result`):
 *
 * - `a.b` is field `b` of field `a`;
 * - `a[]` is an element of the array `a`;
 * - `a(type=x)` is `a` when its `type` is `x`: one variant of a tagged union;
 * - `a==v` says `a` may hold the value `v`, an enum value Gjetr acts on.
 */

/** Every Codex method name Gjetr uses. */
export const CODEX_METHOD = {
	// Client requests.
	initialize: 'initialize',
	threadStart: 'thread/start',
	threadResume: 'thread/resume',
	threadRead: 'thread/read',
	threadTurnsList: 'thread/turns/list',
	threadLoadedList: 'thread/loaded/list',
	turnStart: 'turn/start',
	turnSteer: 'turn/steer',
	turnInterrupt: 'turn/interrupt',
	modelList: 'model/list',
	configRead: 'config/read',
	threadSettingsUpdate: 'thread/settings/update',
	skillsList: 'skills/list',
	threadCompactStart: 'thread/compact/start',
	reviewStart: 'review/start',
	threadNameSet: 'thread/name/set',
	// Client notifications.
	initialized: 'initialized',
	// Server notifications.
	error: 'error',
	threadStarted: 'thread/started',
	threadStatusChanged: 'thread/status/changed',
	turnStarted: 'turn/started',
	turnCompleted: 'turn/completed',
	itemStarted: 'item/started',
	itemCompleted: 'item/completed',
	agentMessageDelta: 'item/agentMessage/delta',
	reasoningSummaryDelta: 'item/reasoning/summaryTextDelta',
	commandOutputDelta: 'item/commandExecution/outputDelta',
	serverRequestResolved: 'serverRequest/resolved',
	turnPlanUpdated: 'turn/plan/updated',
	turnDiffUpdated: 'turn/diff/updated',
	threadSettingsUpdated: 'thread/settings/updated',
	threadTokenUsageUpdated: 'thread/tokenUsage/updated',
	threadNameUpdated: 'thread/name/updated',
	// Server requests.
	commandApproval: 'item/commandExecution/requestApproval',
	fileChangeApproval: 'item/fileChange/requestApproval',
} as const;

export type CodexMethod = (typeof CODEX_METHOD)[keyof typeof CODEX_METHOD];

/**
 * `request`: the client asks, `params` is what Gjetr sends, `result` what it reads.
 * `clientNotification`: the client tells, `params` is what Gjetr sends.
 * `notification`: the server tells, `params` is what Gjetr reads.
 * `serverRequest`: the server asks, `params` is what Gjetr reads, `result` what it may answer.
 */
export type WireKind = 'request' | 'clientNotification' | 'notification' | 'serverRequest';

export interface WireContractEntry {
	kind: WireKind;
	method: CodexMethod;
	params: readonly string[];
	result?: readonly string[];
}

const USER_INPUT = (p: string): string[] => [
	`${p}.type`,
	`${p}(type=text).text`,
	`${p}(type=text).text_elements`,
	`${p}(type=localImage).path`,
	`${p}(type=image).url`,
];

const STATUS4 = ['inProgress', 'completed', 'failed', 'declined'];

/** When an item started and ended, on the kinds shown with their times. */
const ITEM_TIMES = ['startedAtMs', 'completedAtMs'];

/** A `ThreadItem`, as far as Gjetr reads one (§9.1). Any other type survives as its type and raw JSON. */
const ITEM = (p: string): string[] => [
	`${p}.type`,
	`${p}.id`,
	`${p}(type=userMessage).clientId`,
	...USER_INPUT(`${p}(type=userMessage).content[]`).filter((path) => !path.endsWith('text_elements')),
	`${p}(type=agentMessage).text`,
	`${p}(type=agentMessage).phase`,
	`${p}(type=agentMessage).phase==final_answer`,
	`${p}(type=agentMessage).phase==commentary`,
	`${p}(type=reasoning).summary[]`,
	`${p}(type=commandExecution).command`,
	`${p}(type=commandExecution).cwd`,
	`${p}(type=commandExecution).status`,
	...STATUS4.map((status) => `${p}(type=commandExecution).status==${status}`),
	`${p}(type=commandExecution).aggregatedOutput`,
	`${p}(type=commandExecution).exitCode`,
	...ITEM_TIMES.map((field) => `${p}(type=commandExecution).${field}`),
	`${p}(type=commandExecution).durationMs`,
	`${p}(type=fileChange).status`,
	...STATUS4.map((status) => `${p}(type=fileChange).status==${status}`),
	`${p}(type=fileChange).changes[].path`,
	`${p}(type=fileChange).changes[].diff`,
	`${p}(type=fileChange).changes[].kind.type`,
	`${p}(type=fileChange).changes[].kind(type=add).type`,
	`${p}(type=fileChange).changes[].kind(type=delete).type`,
	`${p}(type=fileChange).changes[].kind(type=update).move_path`,
	...ITEM_TIMES.map((field) => `${p}(type=fileChange).${field}`),
	`${p}(type=mcpToolCall).server`,
	`${p}(type=mcpToolCall).tool`,
	`${p}(type=mcpToolCall).status`,
	...['inProgress', 'completed', 'failed'].map((status) => `${p}(type=mcpToolCall).status==${status}`),
	...ITEM_TIMES.map((field) => `${p}(type=mcpToolCall).${field}`),
	`${p}(type=mcpToolCall).durationMs`,
	`${p}(type=webSearch).query`,
	...ITEM_TIMES.map((field) => `${p}(type=webSearch).${field}`),
	`${p}(type=contextCompaction).type`,
	`${p}(type=enteredReviewMode).review`,
	`${p}(type=exitedReviewMode).review`,
	...ITEM_TIMES.map((field) => `${p}(type=enteredReviewMode).${field}`),
	...ITEM_TIMES.map((field) => `${p}(type=exitedReviewMode).${field}`),
];

const TURN = (p: string): string[] => [
	`${p}.id`,
	`${p}.rootTurnId`,
	`${p}.status`,
	...['inProgress', 'completed', 'interrupted', 'failed'].map((status) => `${p}.status==${status}`),
	`${p}.itemsView`,
	...['full', 'summary', 'notLoaded'].map((view) => `${p}.itemsView==${view}`),
	`${p}.error.message`,
	`${p}.startedAt`,
	`${p}.completedAt`,
	`${p}.durationMs`,
	...ITEM(`${p}.items[]`),
];

const THREAD_STATUS = (p: string): string[] => [
	`${p}.type`,
	`${p}(type=idle).type`,
	`${p}(type=notLoaded).type`,
	`${p}(type=systemError).type`,
	`${p}(type=active).activeFlags[]`,
	`${p}(type=active).activeFlags[]==waitingOnApproval`,
	`${p}(type=active).activeFlags[]==waitingOnUserInput`,
];

const THREAD = (p: string): string[] => [
	`${p}.id`,
	`${p}.ephemeral`,
	`${p}.name`,
	`${p}.parentThreadId`,
	`${p}.agentRole`,
	...THREAD_STATUS(`${p}.status`),
	...TURN(`${p}.turns[]`),
];

/** A `thread/turns/list` page; `p` is empty where the page is the whole result. */
const TURNS_PAGE = (p: string): string[] => {
	const at = p ? `${p}.` : '';
	return [`${at}nextCursor`, `${at}backwardsCursor`, ...TURN(`${at}data[]`)];
};

/** A thread's settings as Gjetr reads them (§17), and the values its mode presets act on. */
const SETTINGS = (p: { model: string; effort: string; approval: string; reviewer: string; sandbox: string }): string[] => [
	p.model,
	p.effort,
	p.approval,
	...['on-request', 'never'].map((policy) => `${p.approval}==${policy}`),
	p.reviewer,
	...['user', 'auto_review'].map((reviewer) => `${p.reviewer}==${reviewer}`),
	`${p.sandbox}.type`,
	...['readOnly', 'workspaceWrite', 'dangerFullAccess'].map((type) => `${p.sandbox}.type==${type}`),
];

const TEXT_INPUT = [
	...USER_INPUT('input[]').filter((path) => path.startsWith('input[].type') || path.includes('(type=text)')),
	'input[](type=skill).name',
	'input[](type=skill).path',
];

export const WIRE_CONTRACT: readonly WireContractEntry[] = [
	{
		kind: 'request',
		method: CODEX_METHOD.initialize,
		params: ['clientInfo.name', 'clientInfo.title', 'clientInfo.version', 'capabilities.experimentalApi'],
		result: ['userAgent', 'codexHome', 'platformOs'],
	},
	{ kind: 'clientNotification', method: CODEX_METHOD.initialized, params: [] },
	{
		kind: 'request',
		method: CODEX_METHOD.threadStart,
		params: ['cwd'],
		result: THREAD('thread'),
	},
	{
		kind: 'request',
		method: CODEX_METHOD.threadResume,
		params: [
			'threadId',
			'excludeTurns',
			'initialTurnsPage.limit',
			'initialTurnsPage.itemsView',
			'initialTurnsPage.itemsView==full',
		],
		result: [
			...THREAD('thread'),
			...TURNS_PAGE('initialTurnsPage'),
			...SETTINGS({ model: 'model', effort: 'reasoningEffort', approval: 'approvalPolicy', reviewer: 'approvalsReviewer', sandbox: 'sandbox' }),
		],
	},
	{
		kind: 'request',
		method: CODEX_METHOD.threadRead,
		params: ['threadId', 'includeTurns'],
		result: THREAD('thread'),
	},
	{
		kind: 'request',
		method: CODEX_METHOD.threadTurnsList,
		params: [
			'threadId',
			'cursor',
			'limit',
			'itemsView',
			'itemsView==full',
			'sortDirection',
			'sortDirection==asc',
			'sortDirection==desc',
		],
		result: TURNS_PAGE(''),
	},
	{
		kind: 'request',
		method: CODEX_METHOD.threadLoadedList,
		params: [],
		result: ['data[]', 'nextCursor'],
	},
	{
		kind: 'request',
		method: CODEX_METHOD.turnStart,
		params: ['threadId', 'clientUserMessageId', ...TEXT_INPUT],
		result: TURN('turn'),
	},
	{
		kind: 'request',
		method: CODEX_METHOD.turnSteer,
		params: ['threadId', 'expectedTurnId', 'clientUserMessageId', ...TEXT_INPUT],
		result: ['turnId'],
	},
	{
		kind: 'request',
		method: CODEX_METHOD.turnInterrupt,
		params: ['threadId', 'turnId'],
		result: [],
	},
	{
		kind: 'request',
		method: CODEX_METHOD.modelList,
		params: ['cursor'],
		result: [
			'data[].model',
			'data[].displayName',
			'data[].hidden',
			'data[].supportedReasoningEfforts[].reasoningEffort',
			'data[].isDefault',
			'data[].defaultReasoningEffort',
			'nextCursor',
		],
	},
	{
		kind: 'request',
		method: CODEX_METHOD.configRead,
		params: ['cwd'],
		result: [
			'config',
			'config.model',
			'config.model_reasoning_effort',
			'config.approval_policy',
			'config.approval_policy==on-request',
			'config.approval_policy==never',
			'config.approvals_reviewer',
			'config.sandbox_mode',
			'config.sandbox_mode==read-only',
			'config.sandbox_mode==workspace-write',
			'config.sandbox_mode==danger-full-access',
		],
	},
	{
		kind: 'request',
		method: CODEX_METHOD.threadSettingsUpdate,
		params: [
			'threadId',
			'model',
			'effort',
			'approvalPolicy',
			'approvalPolicy==on-request',
			'approvalPolicy==never',
			'approvalsReviewer',
			'approvalsReviewer==user',
			'approvalsReviewer==auto_review',
			'permissions',
		],
		result: [],
	},
	{
		kind: 'request',
		method: CODEX_METHOD.skillsList,
		params: ['cwds[]'],
		result: [
			'data[].skills[].name',
			'data[].skills[].description',
			'data[].skills[].shortDescription',
			'data[].skills[].interface.shortDescription',
			'data[].skills[].path',
			'data[].skills[].scope',
			...['repo', 'user', 'system', 'admin'].map((scope) => `data[].skills[].scope==${scope}`),
			'data[].skills[].enabled',
			'data[].skills[].pluginId',
		],
	},
	{ kind: 'request', method: CODEX_METHOD.threadCompactStart, params: ['threadId'], result: [] },
	// Answered `{}`, then `thread/name/updated` to every client; a connected TUI titles itself with it at once (finding agent-names).
	{ kind: 'request', method: CODEX_METHOD.threadNameSet, params: ['threadId', 'name'], result: [] },
	{ kind: 'notification', method: CODEX_METHOD.threadNameUpdated, params: ['threadId', 'threadName'] },
	{
		kind: 'request',
		method: CODEX_METHOD.reviewStart,
		params: ['threadId', 'target.type', 'target.type==uncommittedChanges', 'target.type==custom', 'target(type=custom).instructions'],
		result: TURN('turn'),
	},
	{
		kind: 'notification',
		method: CODEX_METHOD.threadSettingsUpdated,
		params: [
			'threadId',
			...SETTINGS({
				model: 'threadSettings.model',
				effort: 'threadSettings.effort',
				approval: 'threadSettings.approvalPolicy',
				reviewer: 'threadSettings.approvalsReviewer',
				sandbox: 'threadSettings.sandboxPolicy',
			}),
		],
	},
	{
		kind: 'notification',
		method: CODEX_METHOD.threadTokenUsageUpdated,
		params: [
			'threadId',
			'tokenUsage.last.totalTokens',
			'tokenUsage.last.inputTokens',
			'tokenUsage.last.cachedInputTokens',
			'tokenUsage.last.outputTokens',
			'tokenUsage.modelContextWindow',
		],
	},
	{
		kind: 'notification',
		method: CODEX_METHOD.error,
		params: ['threadId', 'turnId', 'willRetry', 'error.message'],
	},
	{ kind: 'notification', method: CODEX_METHOD.threadStarted, params: THREAD('thread') },
	{ kind: 'notification', method: CODEX_METHOD.threadStatusChanged, params: ['threadId', ...THREAD_STATUS('status')] },
	{ kind: 'notification', method: CODEX_METHOD.turnStarted, params: ['threadId', ...TURN('turn')] },
	{ kind: 'notification', method: CODEX_METHOD.turnCompleted, params: ['threadId', ...TURN('turn')] },
	{ kind: 'notification', method: CODEX_METHOD.itemStarted, params: ['threadId', 'turnId', ...ITEM('item')] },
	{ kind: 'notification', method: CODEX_METHOD.itemCompleted, params: ['threadId', 'turnId', ...ITEM('item')] },
	{
		kind: 'notification',
		method: CODEX_METHOD.agentMessageDelta,
		params: ['threadId', 'turnId', 'itemId', 'delta'],
	},
	{
		kind: 'notification',
		method: CODEX_METHOD.reasoningSummaryDelta,
		params: ['threadId', 'turnId', 'itemId', 'delta', 'summaryIndex'],
	},
	{
		kind: 'notification',
		method: CODEX_METHOD.commandOutputDelta,
		params: ['threadId', 'turnId', 'itemId', 'delta'],
	},
	{ kind: 'notification', method: CODEX_METHOD.serverRequestResolved, params: ['threadId', 'requestId'] },
	{
		kind: 'notification',
		method: CODEX_METHOD.turnPlanUpdated,
		params: [
			'threadId',
			'turnId',
			'explanation',
			'plan[].step',
			'plan[].status',
			...['pending', 'inProgress', 'completed'].map((status) => `plan[].status==${status}`),
		],
	},
	{ kind: 'notification', method: CODEX_METHOD.turnDiffUpdated, params: ['threadId', 'turnId', 'diff'] },
	{
		kind: 'serverRequest',
		method: CODEX_METHOD.commandApproval,
		params: [
			'threadId',
			'turnId',
			'itemId',
			'approvalId',
			'command',
			'cwd',
			'reason',
			'networkApprovalContext',
			'availableDecisions[]',
			'availableDecisions[]==accept',
			'availableDecisions[]==acceptForSession',
			'availableDecisions[]==decline',
			'availableDecisions[]==cancel',
		],
		result: ['decision', 'decision==accept', 'decision==acceptForSession', 'decision==decline'],
	},
	{
		kind: 'serverRequest',
		method: CODEX_METHOD.fileChangeApproval,
		params: ['threadId', 'turnId', 'itemId', 'reason', 'grantRoot'],
	},
];

/** One step of a contract path. */
export type PathStep = { kind: 'field'; name: string } | { kind: 'element' } | { kind: 'variant'; tag: string };

export interface ContractPath {
	steps: PathStep[];
	/** The enum value after `==`, if the path names one. */
	value: string | null;
}

/** Reads a contract path (the grammar at the top of this file). Throws on one it cannot read. */
export function parseContractPath(path: string): ContractPath {
	const valueAt = path.indexOf('==');
	const body = valueAt < 0 ? path : path.slice(0, valueAt);
	const value = valueAt < 0 ? null : path.slice(valueAt + 2);
	const steps: PathStep[] = [];
	let at = 0;
	let name = '';
	const flush = (): void => {
		if (name) steps.push({ kind: 'field', name });
		name = '';
	};
	while (at < body.length) {
		const char = body[at] ?? '';
		if (char === '.') {
			flush();
			at++;
		} else if (body.startsWith('[]', at)) {
			flush();
			steps.push({ kind: 'element' });
			at += 2;
		} else if (body.startsWith('(type=', at)) {
			flush();
			const close = body.indexOf(')', at);
			if (close < 0) throw new Error(`unclosed variant in ${path}`);
			steps.push({ kind: 'variant', tag: body.slice(at + 6, close) });
			at = close + 1;
		} else if (char === '[' || char === ']' || char === '(' || char === ')' || char === '=') {
			throw new Error(`cannot read ${path}`);
		} else {
			name += char;
			at++;
		}
	}
	flush();
	return { steps, value };
}

/** A path written back from its steps, without the value. */
export function formatContractPath(steps: readonly PathStep[]): string {
	let out = '';
	for (const step of steps) {
		if (step.kind === 'element') out += '[]';
		else if (step.kind === 'variant') out += `(type=${step.tag})`;
		else out += out ? `.${step.name}` : step.name;
	}
	return out;
}
