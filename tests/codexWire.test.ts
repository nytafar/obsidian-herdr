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
import {
	isNotification,
	isRequest,
	isResponse,
	PARITY_RECORDINGS,
	RECORDED_VERSIONS,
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
	[CODEX_METHOD.commandOutputDelta]: [{ ...T, itemId: 'c1', delta: 'a\n' }],
	[CODEX_METHOD.serverRequestResolved]: [{ threadId: 'thread-1', requestId: 0 }],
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
	[CODEX_METHOD.threadSettingsUpdate]: () => undefined,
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
	[CODEX_METHOD.turnStart]: [turnStartParams('t', 'hi', 'intent-1')],
	[CODEX_METHOD.turnSteer]: [turnSteerParams('t', 'turn-1', 'more', 'intent-2')],
	[CODEX_METHOD.turnInterrupt]: [turnInterruptParams('t', 'turn-1')],
	[CODEX_METHOD.modelList]: [modelListParams(null), modelListParams('next')],
	[CODEX_METHOD.threadSettingsUpdate]: [
		threadSettingsUpdateParams('t', { model: 'gpt-x', effort: 'high' }),
		threadSettingsUpdateParams('t', { approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', permissions: ':workspace' }),
		threadSettingsUpdateParams('t', { approvalPolicy: 'never', approvalsReviewer: 'user', permissions: ':danger-full-access' }),
	],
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

	for (const version of [...RECORDED_VERSIONS, ...PARITY_RECORDINGS]) {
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
