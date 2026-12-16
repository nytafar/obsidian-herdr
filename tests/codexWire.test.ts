/**
 * The Codex wire parsers (spec 0.12.0, §6.3, §9–§10, phase B-3) and the
 * contract the schema check reads (`src/codex/wireContract.ts`).
 *
 * - Every message of the phase S recordings (Codex 0.172.0 and 0.174.0)
 *   parses: every notification Gjetr reads, every server request with its id
 *   type kept, every response to a call Gjetr makes.
 * - Unknown fields, unknown methods and unknown item types are tolerated.
 * - The parsers read, and the builders send, exactly what the contract
 *   lists: every field read is tracked through a proxy over the recordings
 *   and a synthetic message per shape, every field sent is walked, and the
 *   two are checked against the contract both ways.
 */

import { describe, expect, it } from 'vitest';
import {
	commandApprovalResult,
	initializeParams,
	parseInitializeResult,
	parseItem,
	parseLoadedThreadsResult,
	parseModelListResult,
	parseNotification,
	parseReviewStartResult,
	parseSkillsListResult,
	parseServerRequest,
	parseThreadResult,
	parseThreadResumeResult,
	parseThreadStatus,
	parseTurnsPageResult,
	parseTurnStartResult,
	parseTurnSteerResult,
	threadLoadedListParams,
	threadReadParams,
	threadResumeParams,
	threadStartParams,
	threadTurnsListParams,
	modelListParams,
	configReadParams,
	parseConfigReadResult,
	reviewStartParams,
	skillsListParams,
	threadCompactStartParams,
	threadNameSetParams,
	threadSettingsUpdateParams,
	turnInterruptParams,
	turnStartParams,
	turnSteerParams,
	WireError,
} from '../src/codex/wire';
import {
	CODEX_METHOD,
	formatContractPath,
	parseContractPath,
	WIRE_CONTRACT,
	type PathStep,
	type WireContractEntry,
} from '../src/codex/wireContract';
import { codexMode } from '../src/agents/codex/vocabulary';
import { emptyThread, reduceEvent, reduceSnapshot } from '../src/codex/threadReducer';
import {
	isNotification,
	isRequest,
	isResponse,
	PARITY_RECORDINGS,
	PICKERS_RECORDINGS,
	RECORDED_VERSIONS,
	SLASH_RECORDINGS,
	recordedConnections,
} from './fixtures/codexRecording';

// ---------------------------------------------------------------------------
// Tracking what the parsers read

/** Wraps `value` so every field read on it, and below it, is added to `seen` as a contract path. */
function tracked(value: unknown, seen: Set<string>, prefix = ''): unknown {
	if (typeof value !== 'object' || value === null) return value;
	return new Proxy(value, {
		get(target, key, receiver) {
			const field: unknown = Reflect.get(target, key, receiver);
			if (typeof key !== 'string') return field;
			if (Array.isArray(target)) {
				if (!/^\d+$/.test(key)) return field;
				const path = `${prefix}[]`;
				seen.add(path);
				return tracked(field, seen, path);
			}
			const tag = (target as { type?: unknown }).type;
			const base = typeof tag === 'string' ? `${prefix}(type=${tag})` : prefix;
			const path = base ? `${base}.${key}` : key;
			seen.add(path);
			return tracked(field, seen, path);
		},
	});
}

/** Every path an object sends, as a contract path. */
function walked(value: unknown, seen: Set<string>, prefix = ''): void {
	if (Array.isArray(value)) {
		for (const element of value) {
			seen.add(`${prefix}[]`);
			walked(element, seen, `${prefix}[]`);
		}
		return;
	}
	if (typeof value !== 'object' || value === null) return;
	const tag = (value as { type?: unknown }).type;
	const base = typeof tag === 'string' ? `${prefix}(type=${tag})` : prefix;
	for (const [key, field] of Object.entries(value)) {
		const path = base ? `${base}.${key}` : key;
		seen.add(path);
		walked(field, seen, path);
	}
}

const sameStep = (a: PathStep | undefined, b: PathStep | undefined): boolean =>
	!!a && !!b && formatContractPath([a]) === formatContractPath([b]);

/**
 * Whether contract path `c` names what a seen path `r` reads: equal, where a
 * variant in `r` the contract does not name is skipped (the contract's
 * `item.id` covers `item(type=hookPrompt).id`). With `prefix`, `r` may stop
 * short of `c` (reading `thread` on the way to `thread.id`).
 */
function covers(c: string, r: string, prefix: boolean): boolean {
	const cs = parseContractPath(c).steps;
	const rs = parseContractPath(r).steps;
	let i = 0;
	let j = 0;
	while (i < cs.length && j < rs.length) {
		if (sameStep(cs[i], rs[j])) {
			i++;
			j++;
		} else if (rs[j]?.kind === 'variant') {
			j++;
		} else {
			return false;
		}
	}
	while (j < rs.length && rs[j]?.kind === 'variant') j++;
	return j === rs.length && (prefix || i === cs.length);
}

// ---------------------------------------------------------------------------
// Synthetic messages: one of every shape the recordings lack

const RICH_ITEMS = [
	{
		type: 'userMessage',
		id: 'u1',
		clientId: 'intent-1',
		content: [
			{ type: 'text', text: 'hello', text_elements: [] },
			{ type: 'localImage', path: '/tmp/a.png' },
			{ type: 'image', url: 'https://example.invalid/a.png' },
			{ type: 'mention', name: 'x', path: '/x' },
		],
	},
	{ type: 'agentMessage', id: 'a1', text: 'done', phase: 'final_answer' },
	{ type: 'reasoning', id: 'r1', summary: ['thinking'], content: [] },
	{
		type: 'commandExecution',
		id: 'c1',
		command: 'ls',
		cwd: '/w',
		status: 'completed',
		aggregatedOutput: 'a\n',
		exitCode: 0,
		commandActions: [],
	},
	{
		type: 'fileChange',
		id: 'f1',
		status: 'completed',
		changes: [
			{ path: 'a', kind: { type: 'add' }, diff: '+a' },
			{ path: 'b', kind: { type: 'delete' }, diff: '-b' },
			{ path: 'c', kind: { type: 'update', move_path: 'd' }, diff: '@@' },
		],
	},
	{ type: 'mcpToolCall', id: 'm1', server: 's', tool: 't', status: 'failed', arguments: {} },
	{ type: 'webSearch', id: 'w1', query: 'q' },
	{ type: 'contextCompaction', id: 'k1' },
	{ type: 'enteredReviewMode', id: 'e1', review: 'current changes' },
	{ type: 'exitedReviewMode', id: 'x1', review: 'No problems.' },
	{ type: 'hookPrompt', id: 'h1', fragments: [] },
];

const RICH_TURN = {
	id: 'turn-1',
	status: 'failed',
	itemsView: 'full',
	items: RICH_ITEMS,
	error: { message: 'boom' },
	startedAt: 1,
};

const STATUSES = [
	{ type: 'active', activeFlags: ['waitingOnApproval', 'waitingOnUserInput'] },
	{ type: 'idle' },
	{ type: 'systemError' },
	{ type: 'notLoaded' },
];

const richThread = (status: unknown) => ({
	id: 'thread-1',
	ephemeral: false,
	name: 'n',
	status,
	turns: [RICH_TURN],
	preview: '',
});

const PAGE = { data: [RICH_TURN], nextCursor: 'older', backwardsCursor: 'newer' };

/** Synthetic results, by request method. */
const SYNTHETIC_RESULTS: Record<string, unknown[]> = {
	[CODEX_METHOD.initialize]: [{ userAgent: 'gjetr/0.174.0 (Linux)', codexHome: '/h', platformOs: 'linux', platformFamily: 'unix' }],
	[CODEX_METHOD.threadStart]: STATUSES.map((s) => ({ thread: richThread(s) })),
	[CODEX_METHOD.threadResume]: STATUSES.map((s) => ({ thread: richThread(s), initialTurnsPage: PAGE })),
	[CODEX_METHOD.threadRead]: STATUSES.map((s) => ({ thread: richThread(s) })),
	[CODEX_METHOD.threadTurnsList]: [PAGE],
	[CODEX_METHOD.threadLoadedList]: [{ data: ['a', 'b'], nextCursor: null }],
	[CODEX_METHOD.turnStart]: [{ turn: RICH_TURN }],
	[CODEX_METHOD.turnSteer]: [{ turnId: 'turn-1' }],
	[CODEX_METHOD.turnInterrupt]: [{}],
	[CODEX_METHOD.modelList]: [
		{
			data: [
				{
					id: 'm',
					model: 'gpt-x',
					displayName: 'GPT-X',
					hidden: false,
					isDefault: true,
					defaultReasoningEffort: 'low',
					supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'Fast' }],
				},
			],
			nextCursor: 'more',
		},
	],
	[CODEX_METHOD.threadSettingsUpdate]: [{}],
	[CODEX_METHOD.skillsList]: [
		{
			data: [
				{
					cwd: '/w',
					errors: [],
					skills: [
						{ name: 's', description: 'd', shortDescription: 'sd', path: '/w/.agents/skills/s/SKILL.md', scope: 'admin', enabled: false, pluginId: 'p', interface: { shortDescription: 'i' } },
					],
				},
			],
		},
	],
	[CODEX_METHOD.threadCompactStart]: [{}],
	[CODEX_METHOD.threadNameSet]: [{}],
	[CODEX_METHOD.reviewStart]: [{ turn: RICH_TURN, reviewThreadId: 'thread-1' }],
};

const T = { threadId: 'thread-1', turnId: 'turn-1' };

/** Synthetic notifications, by method. */
const SYNTHETIC_NOTES: Record<string, unknown[]> = {
	[CODEX_METHOD.error]: [{ ...T, willRetry: true, error: { message: 'stream error', codexErrorInfo: null } }],
	[CODEX_METHOD.threadStarted]: STATUSES.map((s) => ({ thread: richThread(s) })),
	[CODEX_METHOD.threadStatusChanged]: STATUSES.map((status) => ({ threadId: 'thread-1', status })),
	[CODEX_METHOD.turnStarted]: [{ threadId: 'thread-1', turn: RICH_TURN }],
	[CODEX_METHOD.turnCompleted]: [{ threadId: 'thread-1', turn: RICH_TURN }],
	[CODEX_METHOD.itemStarted]: RICH_ITEMS.map((item) => ({ ...T, item, startedAtMs: 1 })),
	[CODEX_METHOD.itemCompleted]: RICH_ITEMS.map((item) => ({ ...T, item, completedAtMs: 1 })),
	[CODEX_METHOD.agentMessageDelta]: [{ ...T, itemId: 'a1', delta: 'do' }],
	[CODEX_METHOD.reasoningSummaryDelta]: [{ ...T, itemId: 'r1', delta: '**Plan', summaryIndex: 0 }],
	[CODEX_METHOD.commandOutputDelta]: [{ ...T, itemId: 'c1', delta: 'a\n' }],
	[CODEX_METHOD.serverRequestResolved]: [{ threadId: 'thread-1', requestId: 0 }],
	// Measured on 0.174.0 (finding agent-names, run n5).
	[CODEX_METHOD.threadNameUpdated]: [{ threadId: 'thread-1', threadName: 'navn-fra-server' }],
	[CODEX_METHOD.turnPlanUpdated]: [
		{
			...T,
			explanation: 'why',
			plan: [
				{ step: 'one', status: 'completed' },
				{ step: 'two', status: 'inProgress' },
				{ step: 'three', status: 'pending' },
			],
		},
	],
	[CODEX_METHOD.turnDiffUpdated]: [{ ...T, diff: 'diff --git a/x b/x' }],
	[CODEX_METHOD.threadSettingsUpdated]: [
		{
			threadId: 'thread-1',
			threadSettings: {
				model: 'gpt-x',
				effort: 'high',
				approvalPolicy: 'on-request',
				approvalsReviewer: 'auto_review',
				sandboxPolicy: { type: 'workspaceWrite', writableRoots: [] },
			},
		},
	],
	[CODEX_METHOD.threadTokenUsageUpdated]: [
		{
			...T,
			tokenUsage: {
				total: { totalTokens: 9, inputTokens: 8, cachedInputTokens: 0, outputTokens: 1, reasoningOutputTokens: 0 },
				last: { totalTokens: 5, inputTokens: 4, cachedInputTokens: 2, outputTokens: 1, reasoningOutputTokens: 0 },
				modelContextWindow: 1000,
			},
		},
	],
};

const SYNTHETIC_REQUESTS: Record<string, unknown[]> = {
	[CODEX_METHOD.commandApproval]: [
		{
			...T,
			itemId: 'c1',
			approvalId: null,
			command: 'ls',
			cwd: '/w',
			reason: 'why',
			networkApprovalContext: { host: 'h' },
			availableDecisions: ['accept', 'acceptForSession', { acceptWithExecpolicyAmendment: {} }, 'decline', 'cancel'],
		},
	],
	[CODEX_METHOD.fileChangeApproval]: [{ ...T, itemId: 'f1', reason: null, grantRoot: null, startedAtMs: 1 }],
};

/** The parser of each request's result. */
const RESULT_PARSERS: Record<string, (result: unknown) => unknown> = {
	[CODEX_METHOD.initialize]: parseInitializeResult,
	[CODEX_METHOD.threadStart]: (r) => parseThreadResult(r, CODEX_METHOD.threadStart),
	[CODEX_METHOD.threadResume]: parseThreadResumeResult,
	[CODEX_METHOD.threadRead]: (r) => parseThreadResult(r, CODEX_METHOD.threadRead),
	[CODEX_METHOD.threadTurnsList]: parseTurnsPageResult,
	[CODEX_METHOD.threadLoadedList]: parseLoadedThreadsResult,
	[CODEX_METHOD.turnStart]: parseTurnStartResult,
	[CODEX_METHOD.turnSteer]: parseTurnSteerResult,
	[CODEX_METHOD.turnInterrupt]: () => undefined,
	[CODEX_METHOD.modelList]: parseModelListResult,
	[CODEX_METHOD.configRead]: parseConfigReadResult,
	[CODEX_METHOD.threadSettingsUpdate]: () => undefined,
	[CODEX_METHOD.skillsList]: parseSkillsListResult,
	[CODEX_METHOD.threadCompactStart]: () => undefined,
	[CODEX_METHOD.threadNameSet]: () => undefined,
	[CODEX_METHOD.reviewStart]: parseReviewStartResult,
};

/** What each builder sends, by method; one call per shape. */
const SENT: Record<string, unknown[]> = {
	[CODEX_METHOD.initialize]: [initializeParams({ name: 'gjetr', title: 'Gjetr', version: '0.12.0' }, true)],
	[CODEX_METHOD.initialized]: [],
	[CODEX_METHOD.threadStart]: [threadStartParams('/w')],
	[CODEX_METHOD.threadResume]: [threadResumeParams('t', { limit: 5 }), threadResumeParams('t', null)],
	[CODEX_METHOD.threadRead]: [threadReadParams('t', true)],
	[CODEX_METHOD.threadTurnsList]: [
		threadTurnsListParams('t', { cursor: 'c', limit: 5 }),
		threadTurnsListParams('t', { cursor: null, limit: 5, sortDirection: 'asc' }),
	],
	[CODEX_METHOD.threadLoadedList]: [threadLoadedListParams()],
	[CODEX_METHOD.turnStart]: [turnStartParams('t', 'hi', 'intent-1'), turnStartParams('t', '$s hi', 'intent-3', [{ name: 's', path: '/w/s/SKILL.md' }])],
	[CODEX_METHOD.turnSteer]: [turnSteerParams('t', 'turn-1', 'more', 'intent-2'), turnSteerParams('t', 'turn-1', '$s more', 'intent-4', [{ name: 's', path: '/w/s/SKILL.md' }])],
	[CODEX_METHOD.turnInterrupt]: [turnInterruptParams('t', 'turn-1')],
	[CODEX_METHOD.modelList]: [modelListParams(null), modelListParams('next')],
	[CODEX_METHOD.configRead]: [configReadParams('/w'), configReadParams(null)],
	[CODEX_METHOD.threadSettingsUpdate]: [
		threadSettingsUpdateParams('t', { model: 'gpt-x', effort: 'high' }),
		threadSettingsUpdateParams('t', { approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', permissions: ':workspace' }),
		threadSettingsUpdateParams('t', { approvalPolicy: 'never', approvalsReviewer: 'user', permissions: ':danger-full-access' }),
	],
	[CODEX_METHOD.skillsList]: [skillsListParams('/w'), skillsListParams(null)],
	[CODEX_METHOD.threadCompactStart]: [threadCompactStartParams('t')],
	[CODEX_METHOD.threadNameSet]: [threadNameSetParams('t', 'navn')],
	[CODEX_METHOD.reviewStart]: [reviewStartParams('t', { type: 'uncommittedChanges' }), reviewStartParams('t', { type: 'custom', instructions: 'look' })],
	[CODEX_METHOD.commandApproval]: [commandApprovalResult('accept')],
	[CODEX_METHOD.fileChangeApproval]: [],
};

// ---------------------------------------------------------------------------
// Running every parser over everything, tracked

interface Reads {
	/** Paths read, by method. */
	read: Map<string, Set<string>>;
	/** Methods of server messages the parsers returned nothing for. */
	ignored: Set<string>;
}

function readAll(): Reads {
	const read = new Map<string, Set<string>>();
	const ignored = new Set<string>();
	const seenFor = (method: string): Set<string> => {
		let set = read.get(method);
		if (!set) read.set(method, (set = new Set()));
		return set;
	};
	const known = new Set(WIRE_CONTRACT.map((e) => e.method as string));

	for (const version of [...RECORDED_VERSIONS, ...PARITY_RECORDINGS, ...SLASH_RECORDINGS, ...PICKERS_RECORDINGS]) {
		for (const connection of recordedConnections(version)) {
			const asked = new Map<string | number, string>();
			for (const line of connection.lines) {
				const msg = line.msg;
				if (line.dir === 'out' && isRequest(msg)) asked.set(msg.id ?? '', msg.method ?? '');
				if (line.dir !== 'in') continue;
				if (isNotification(msg)) {
					const method = msg.method ?? '';
					const event = parseNotification(method, known.has(method) ? tracked(msg.params, seenFor(method)) : msg.params);
					if (!event) ignored.add(method);
				} else if (isRequest(msg)) {
					const method = msg.method ?? '';
					parseServerRequest(msg.id ?? '', method, tracked(msg.params, seenFor(method)));
				} else if (isResponse(msg) && msg.result !== undefined) {
					const method = asked.get(msg.id ?? '') ?? '';
					RESULT_PARSERS[method]?.(tracked(msg.result, seenFor(method)));
				}
			}
		}
	}
	for (const [method, results] of Object.entries(SYNTHETIC_RESULTS)) {
		for (const result of results) RESULT_PARSERS[method]?.(tracked(result, seenFor(method)));
	}
	for (const [method, notes] of Object.entries(SYNTHETIC_NOTES)) {
		for (const params of notes) expect(parseNotification(method, tracked(params, seenFor(method)))).not.toBeNull();
	}
	for (const [method, requests] of Object.entries(SYNTHETIC_REQUESTS)) {
		for (const params of requests) parseServerRequest(1, method, tracked(params, seenFor(method)));
	}
	return { read, ignored };
}

function readSide(entry: WireContractEntry): readonly string[] {
	return entry.kind === 'request' ? (entry.result ?? []) : entry.kind === 'clientNotification' ? [] : entry.params;
}

function sendSide(entry: WireContractEntry): readonly string[] {
	return entry.kind === 'request' || entry.kind === 'clientNotification' ? entry.params : (entry.result ?? []);
}

const withoutValue = (path: string): string => formatContractPath(parseContractPath(path).steps);

describe('the wire contract', () => {
	const { read, ignored } = readAll();

	it('every contract path is readable', () => {
		for (const entry of WIRE_CONTRACT) {
			for (const path of [...entry.params, ...(entry.result ?? [])]) {
				expect(() => parseContractPath(path), path).not.toThrow();
				expect(withoutValue(path) + (parseContractPath(path).value === null ? '' : `==${parseContractPath(path).value}`)).toBe(path);
			}
		}
	});

	it('lists each method once, and every method wire.ts names', () => {
		const methods = WIRE_CONTRACT.map((e) => e.method);
		expect(new Set(methods).size).toBe(methods.length);
		expect(new Set(methods)).toEqual(new Set(Object.values(CODEX_METHOD)));
	});

	it.each(WIRE_CONTRACT.map((e) => [e.method, e] as const))('%s: every field read is in the contract, and every listed field is read', (method, entry) => {
		const contract = readSide(entry);
		const seen = [...(read.get(method) ?? [])];
		const unlisted = seen.filter((r) => !contract.some((c) => covers(withoutValue(c), r, true)));
		expect(unlisted).toEqual([]);
		const unread = [...new Set(contract.map(withoutValue))].filter((c) => !seen.some((r) => covers(c, r, false)));
		expect(unread).toEqual([]);
	});

	it.each(WIRE_CONTRACT.map((e) => [e.method, e] as const))('%s: every field sent is in the contract, and every listed field is sent', (method, entry) => {
		const contract = sendSide(entry);
		const seen = new Set<string>();
		for (const params of SENT[method] ?? []) walked(params, seen);
		const unlisted = [...seen].filter((r) => !contract.some((c) => covers(withoutValue(c), r, true)));
		expect(unlisted).toEqual([]);
		const unsent = [...new Set(contract.map(withoutValue))].filter((c) => ![...seen].some((r) => covers(c, r, false)));
		expect(unsent).toEqual([]);
	});

	it('ignores only notifications outside the contract in the recordings', () => {
		const known = new Set(WIRE_CONTRACT.map((e) => e.method as string));
		expect([...ignored].filter((method) => known.has(method))).toEqual([]);
		expect(ignored.has('account/rateLimits/updated')).toBe(true);
	});
});

describe.each(RECORDED_VERSIONS)('the Codex %s recording parses', (version) => {
	const lines = recordedConnections(version).flatMap((c) => c.lines);

	it('every server request keeps its id and its type', () => {
		const requests = lines.filter((l) => l.dir === 'in' && isRequest(l.msg));
		expect(requests.length).toBeGreaterThan(0);
		for (const { msg } of requests) {
			const parsed = parseServerRequest(msg.id ?? '', msg.method ?? '', msg.params);
			expect(parsed.id).toBe(msg.id);
			expect(typeof parsed.id).toBe('number');
			if (msg.method === CODEX_METHOD.commandApproval) {
				expect(parsed.type).toBe('commandApproval');
				if (parsed.type === 'commandApproval') {
					expect(parsed.availableDecisions).toEqual(['accept', 'acceptWithExecpolicyAmendment', 'cancel']);
					expect(parsed.network).toBe(false);
				}
			} else {
				expect(parsed.type).toBe('fileChangeApproval');
			}
		}
	});

	it('the resume answers carry the snapshot and its cursors', () => {
		const resumes = lines.filter((l) => l.dir === 'in' && isResponse(l.msg) && (l.msg.result as { initialTurnsPage?: unknown })?.initialTurnsPage);
		expect(resumes.length).toBeGreaterThan(0);
		for (const { msg } of resumes) {
			const result = parseThreadResumeResult(msg.result);
			expect(result.page?.turns.length).toBeGreaterThan(0);
			expect(result.page?.nextCursor).toBeTruthy();
			expect(result.page?.backwardsCursor).toBeTruthy();
			expect(result.thread.turns).toEqual([]);
		}
	});

	it('the ephemeral thread of the title call is marked', () => {
		const started = lines
			.filter((l) => l.dir === 'in' && l.msg.method === CODEX_METHOD.threadStarted)
			.map((l) => parseNotification(CODEX_METHOD.threadStarted, l.msg.params));
		expect(started.some((e) => e?.type === 'threadStarted' && e.thread.ephemeral)).toBe(true);
		expect(started.some((e) => e?.type === 'threadStarted' && !e.thread.ephemeral)).toBe(true);
	});

	it('a TUI prompt brings its own clientId, a Gjetr prompt the intent id', () => {
		const clientIds = lines
			.filter((l) => l.dir === 'in' && l.msg.method === CODEX_METHOD.itemCompleted)
			.map((l) => parseNotification(CODEX_METHOD.itemCompleted, l.msg.params))
			.flatMap((e) => (e?.type === 'itemCompleted' && e.item.type === 'userMessage' ? [e.item.clientId] : []));
		expect(clientIds.some((id) => id?.startsWith('intent-'))).toBe(true);
		expect(clientIds.some((id) => id !== null && /^[0-9a-f-]{36}$/.test(id))).toBe(true);
	});

	it('every turn/completed has an outcome, and the interrupted one says so', () => {
		const outcomes = lines
			.filter((l) => l.dir === 'in' && l.msg.method === CODEX_METHOD.turnCompleted)
			.map((l) => parseNotification(CODEX_METHOD.turnCompleted, l.msg.params))
			.map((e) => (e?.type === 'turnCompleted' ? e.turn.status : null));
		expect(outcomes).not.toContain(null);
		expect(outcomes).toContain('interrupted');
		expect(outcomes).toContain('completed');
	});
});

describe('the parsers tolerate', () => {
	it('unknown fields and unknown item types, kept raw', () => {
		const raw = { type: 'imageGeneration', id: 'g1', status: 'completed', future: true };
		expect(parseItem(raw)).toEqual({ type: 'other', id: 'g1', itemType: 'imageGeneration', raw });
		expect(parseItem({ type: 'agentMessage', id: 'a', text: 'x', phase: 'partial_answer', extra: 1 })).toEqual({
			type: 'agentMessage',
			id: 'a',
			text: 'x',
			phase: null,
		});
	});

	it('a known item missing what Gjetr needs as the generic shape, and one without id not at all', () => {
		expect(parseItem({ type: 'commandExecution', id: 'c' })).toMatchObject({ type: 'other', itemType: 'commandExecution' });
		expect(parseItem({ type: 'agentMessage' })).toBeNull();
		expect(parseItem('x')).toBeNull();
	});

	it('unknown statuses', () => {
		expect(parseItem({ type: 'commandExecution', id: 'c', command: 'ls', status: 'queued' })).toMatchObject({ status: 'other' });
		expect(parseThreadStatus({ type: 'hibernating' })).toEqual({ type: 'other', waitingOnApproval: false, waitingOnUserInput: false });
		expect(parseThreadStatus(null).type).toBe('other');
		expect(parseThreadStatus({ type: 'active' })).toEqual({ type: 'active', waitingOnApproval: false, waitingOnUserInput: false });
	});

	it('unknown notifications and malformed known ones, as null', () => {
		expect(parseNotification('thread/goal/cleared', { threadId: 't' })).toBeNull();
		expect(parseNotification(CODEX_METHOD.turnStarted, { threadId: 't' })).toBeNull();
		expect(parseNotification(CODEX_METHOD.itemStarted, undefined)).toBeNull();
		expect(parseNotification(CODEX_METHOD.serverRequestResolved, { threadId: 't', requestId: { x: 1 } })).toBeNull();
	});

	it('a reasoning summary delta keeps its section index, and one without it still parses', () => {
		const note = { threadId: 't', turnId: 'u', itemId: 'r1', delta: 'x' };
		expect(parseNotification(CODEX_METHOD.reasoningSummaryDelta, { ...note, summaryIndex: 2 })).toEqual({
			type: 'reasoningSummaryDelta',
			...note,
			summaryIndex: 2,
		});
		expect(parseNotification(CODEX_METHOD.reasoningSummaryDelta, note)).toMatchObject({ delta: 'x', summaryIndex: null });
		expect(parseNotification(CODEX_METHOD.reasoningSummaryDelta, { ...note, summaryIndex: '1' })).toMatchObject({ summaryIndex: null });
	});

	it('serverRequest/resolved keeps the id type', () => {
		expect(parseNotification(CODEX_METHOD.serverRequestResolved, { threadId: 't', requestId: 0 })).toEqual({
			type: 'serverRequestResolved',
			threadId: 't',
			requestId: 0,
		});
		expect(parseNotification(CODEX_METHOD.serverRequestResolved, { threadId: 't', requestId: '0' })).toMatchObject({ requestId: '0' });
	});

	it('unknown server requests, and known ones missing a field, as the generic shape', () => {
		expect(parseServerRequest(3, 'item/tool/requestUserInput', { threadId: 't', turnId: 'u', itemId: 'i' })).toEqual({
			type: 'other',
			id: 3,
			method: 'item/tool/requestUserInput',
			threadId: 't',
			// Kept, never to answer by: their end is evidence the card is gone (§9.3).
			turnId: 'u',
			itemId: 'i',
		});
		expect(parseServerRequest('4', CODEX_METHOD.commandApproval, { threadId: 't' })).toEqual({
			type: 'other',
			id: '4',
			method: CODEX_METHOD.commandApproval,
			threadId: 't',
			turnId: null,
			itemId: null,
		});
		expect(parseServerRequest(5, 'account/chatgptAuthTokens/refresh', undefined)).toMatchObject({
			type: 'other',
			threadId: null,
			turnId: null,
			itemId: null,
		});
	});

	it('a response missing what Gjetr needs throws a WireError', () => {
		expect(() => parseThreadResumeResult({})).toThrow(WireError);
		expect(() => parseTurnSteerResult({ turn: {} })).toThrow(WireError);
		expect(() => parseInitializeResult({ codexHome: '/h' })).toThrow(WireError);
	});

	it('reads the server version from the user agent', () => {
		expect(parseInitializeResult({ userAgent: 'gjetr/0.172.0 (Linux Unknown; x86_64) ghostty/1.3.2-dev (gjetr; 0.12.0-s)' }).serverVersion).toBe('0.172.0');
		expect(parseInitializeResult({ userAgent: 'something else' }).serverVersion).toBeNull();
	});

	it('the resume params ask for no turns on the thread, and a full first page', () => {
		expect(threadResumeParams('t', { limit: 5 })).toEqual({ threadId: 't', excludeTurns: true, initialTurnsPage: { limit: 5, itemsView: 'full' } });
		expect(threadResumeParams('t', null)).toEqual({ threadId: 't', excludeTurns: true });
	});
});

/** The responses in a recording to requests of `method`, in order. */
function answersTo(version: string, method: string): unknown[] {
	const found: unknown[] = [];
	for (const connection of recordedConnections(version)) {
		const asked = new Map<string | number, string>();
		for (const line of connection.lines) {
			const msg = line.msg;
			if (line.dir === 'out' && isRequest(msg)) asked.set(msg.id ?? '', msg.method ?? '');
			if (line.dir === 'in' && isResponse(msg) && msg.result !== undefined && asked.get(msg.id ?? '') === method) found.push(msg.result);
		}
	}
	return found;
}

describe.each(PARITY_RECORDINGS)('the session bar’s facts in the %s recording (§17)', (version) => {
	const notes = recordedConnections(version)
		.flatMap((c) => c.lines)
		.filter((line) => line.dir === 'in' && isNotification(line.msg) && line.client === 'native')
		.map((line) => parseNotification(line.msg.method ?? '', line.msg.params));

	it('model/list gives every model with its own efforts', () => {
		const [first] = answersTo(version, CODEX_METHOD.modelList).map(parseModelListResult);
		expect(first?.models).toHaveLength(11);
		expect(first?.models[0]).toEqual({
			model: 'gpt-6.2-sol',
			displayName: 'GPT-6.2-Sol',
			hidden: false,
			efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
			isDefault: true,
			defaultEffort: 'low',
		});
		expect(first?.models.find((model) => model.model === 'gpt-5.5')?.efforts).toEqual(['low', 'medium', 'high', 'xhigh']);
		expect(first?.nextCursor).toBeNull();
	});

	it('each /permissions preset picked in the TUI is the one the bar names, and an override stays on resume', () => {
		const modes = notes.flatMap((event) => (event?.type === 'settingsUpdated' ? [codexMode(event.settings)] : []));
		expect(modes).toEqual([
			// A turn's override (never, read-only sandbox): no preset.
			'Never ask, read only',
			// Picked in the TUI: Ask for approval (said again with the next turn), Approve for me, Read Only, Full Access.
			'ask',
			'ask',
			'auto-review',
			'read-only',
			'full-access',
			// This client's own thread/settings/update calls: by profile, then by sandbox policy, then a model alone.
			'read-only',
			'auto-review',
			'full-access',
			'ask',
			'ask',
		]);
		const resumed = answersTo(version, CODEX_METHOD.threadResume).map(parseThreadResumeResult);
		expect(resumed.some((answer) => answer.settings.model === 'gpt-6.2-astra' && answer.settings.effort === 'ultra' && answer.settings.sandbox === 'readOnly')).toBe(true);
	});

	it('the usage after a call is the last call’s, against the window', () => {
		const usage = notes.flatMap((event) => (event?.type === 'tokenUsage' ? [event.usage] : []));
		expect(usage.length).toBeGreaterThan(0);
		for (const one of usage) {
			expect(one.contextWindow).toBe(258400);
			expect(one.total).toBe(one.input + one.output);
		}
	});
});

describe.each(SLASH_RECORDINGS)('the `/` list’s facts in the %s recording', (version) => {
	const lines = recordedConnections(version)
		.filter((connection) => connection.client === 'native')
		.flatMap((connection) => connection.lines);

	it('skills/list gives each skill with its scope and its SKILL.md', () => {
		const [answer] = answersTo(version, CODEX_METHOD.skillsList)
			.map(parseSkillsListResult)
			.filter((skills) => skills.some((skill) => skill.name === 'rig-skill'));
		const byName = new Map((answer ?? []).map((skill) => [skill.name, skill]));
		expect(byName.get('rig-skill')).toMatchObject({ scope: 'repo', enabled: true, description: 'Answers with the rig marker when asked to.' });
		expect(byName.get('rig-skill')?.path).toMatch(/\/\.agents\/skills\/rig-skill\/SKILL\.md$/);
		expect(byName.get('rig-user-skill')?.scope).toBe('user');
		expect(byName.get('imagegen')).toMatchObject({ scope: 'system', description: 'Generate or edit images for websites, games, and more' });
	});

	it('folds into turns that all end: a review’s inner turn is its outer one’s, and the compaction and the review show', () => {
		const state = emptyThread();
		reduceSnapshot(state, 1, []);
		const started = lines.find((line) => line.dir === 'in' && line.msg.method === 'turn/started')?.msg.params as { threadId?: string } | undefined;
		for (const line of lines) {
			if (line.dir !== 'in' || !isNotification(line.msg)) continue;
			const event = parseNotification(line.msg.method ?? '', line.msg.params);
			if (event && 'threadId' in event && event.threadId === started?.threadId) reduceEvent(state, 1, event);
		}
		expect(state.turns.filter((turn) => !turn.outcome).map((turn) => turn.id)).toEqual([]);
		expect(state.turns.map((turn) => turn.prompt)).toContain('$rig-skill hello slash3');
		const entries = state.turns.flatMap((turn) => turn.entries);
		expect(entries.some((entry) => entry.kind === 'compaction')).toBe(true);
		// The review model's own message, started and never completed, gives way to the review Codex sends after it.
		const texts = entries.flatMap((entry) => (entry.kind === 'text' ? [entry.text] : []));
		expect(texts.filter((text) => text.startsWith('ok Review the current'))).toHaveLength(1);
		const notices = entries.flatMap((entry) => (entry.kind === 'notice' ? [entry.text] : []));
		expect(notices).toEqual([
			'Code review started: current changes',
			'Code review finished',
			'Code review started: Review the rig for problems.',
			'Code review finished',
		]);
	});
});

describe.each(PICKERS_RECORDINGS)('what a new thread runs with in the %s recording (pickers)', (version) => {
	/** Per connection: its config/read answer, model/list's default, and what its thread/start answered without overrides. */
	const cases = recordedConnections(version).flatMap((connection) => {
		const asked = new Map<string | number, { method: string; params: unknown }>();
		const answers = new Map<string, { params: unknown; result: Record<string, unknown> }>();
		for (const line of connection.lines) {
			const msg = line.msg;
			if (line.dir === 'out' && isRequest(msg)) asked.set(msg.id ?? '', { method: msg.method ?? '', params: msg.params });
			const request = asked.get(msg.id ?? '');
			if (line.dir === 'in' && isResponse(msg) && msg.result !== undefined && request && !answers.has(request.method)) {
				answers.set(request.method, { params: request.params, result: msg.result as Record<string, unknown> });
			}
		}
		const config = answers.get(CODEX_METHOD.configRead);
		const start = answers.get(CODEX_METHOD.threadStart);
		const models = answers.get(CODEX_METHOD.modelList);
		if (!config || !start || !models || Object.keys(start.params as object).length > 1) return [];
		return [{ config: parseConfigReadResult(config.result), start: start.result, fallback: parseModelListResult(models.result).models.find((m) => m.isDefault) }];
	});

	it('config/read says it, with model/list’s default for a config that names no model', () => {
		expect(cases).toHaveLength(4);
		for (const { config, start, fallback } of cases) {
			expect(start.model).toBe(config.model ?? fallback?.model);
			// A null effort runs the model's own default (the stub saw it); thread/start says null too.
			expect(start.reasoningEffort ?? null).toBe(config.effort);
			expect(start.approvalPolicy).toBe(config.approvalPolicy ?? 'on-request');
			expect(start.approvalsReviewer).toBe(config.approvalsReviewer ?? 'user');
		}
		expect(cases.map(({ config }) => config.model)).toEqual(['mock-model', 'gpt-6.1-terra', null, null]);
		expect(cases[0]?.fallback).toMatchObject({ model: 'gpt-6.2-sol', defaultEffort: 'low' });
	});
});
