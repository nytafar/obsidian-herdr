/**
 * The Codex thread conversation (spec 0.12.0, §6.1, §9.2–§9.5, §21.3, phase
 * C1): epochs over a link factory, resync, requests delivered, carried and
 * gone with tombstones, earlier pages, and evidence for the intents above.
 * The contract every source keeps runs in `tests/conversationContract.test.ts`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { requestKeyId, type RequestKey } from '../src/agentSession/ref';
import { CODEX_VOCABULARY } from '../src/agents/codex/vocabulary';
import { CodexLink } from '../src/codex/link';
import {
	NOT_CONNECTED,
	pendingRequestOf,
	threadConversations,
	threadKey,
	type ThreadConversation,
	type ThreadEvidence,
} from '../src/codex/threadConversation';
import { parseServerRequest, type CodexEvent, type CommandApprovalRequest, type WireItem, type WireTurn } from '../src/codex/wire';
import type { ConversationChange } from '../src/native/conversationSource';
import { recordedConnections } from './fixtures/codexRecording';
import { memoryChannelPair } from './fixtures/codexServer';
import { FakeThreadServer, type FakeThreadLink } from './fixtures/fakeCodexThread';

const B = 'binding-1';
const T = 'thread-1';

const turn = (id: string, status: WireTurn['status'], items: WireItem[] = []): WireTurn => ({
	id,
	status,
	itemsView: 'full',
	items,
	error: null,
});
const user = (id: string, text: string, clientId: string | null = null): WireItem => ({
	type: 'userMessage',
	id,
	clientId,
	content: [{ type: 'text', text }],
});
const running = (id: string): Extract<WireItem, { type: 'commandExecution' }> => ({
	type: 'commandExecution',
	id,
	command: 'rm -rf build',
	cwd: '/w',
	status: 'inProgress',
	aggregatedOutput: null,
	exitCode: null,
});

function approval(id: number | string, turnId = 't1', itemId = 'c1', decisions: string[] | null = ['accept', 'acceptWithExecpolicyAmendment', 'cancel']): CommandApprovalRequest {
	return {
		type: 'commandApproval',
		id,
		threadId: T,
		turnId,
		itemId,
		approvalId: null,
		command: 'rm -rf build',
		cwd: '/w',
		reason: 'outside the sandbox',
		network: false,
		availableDecisions: decisions,
	};
}

const key = (requestId: number | string, generation = 1): RequestKey => ({ bindingId: B, generation, requestId });
const status = (flags: { approval?: boolean; input?: boolean } = {}): CodexEvent => ({
	type: 'threadStatusChanged',
	threadId: T,
	status: { type: 'active', waitingOnApproval: !!flags.approval, waitingOnUserInput: !!flags.input },
});

interface Opened {
	server: FakeThreadServer;
	conversation: ThreadConversation<FakeThreadLink>;
	changes: ConversationChange[];
	evidence: ThreadEvidence[];
}

/** A conversation on a thread whose newest turn `t1` runs command `c1`. */
function open(setup: (server: FakeThreadServer) => void = () => {}, options: { checkingMs?: number } = {}): Opened {
	const server = new FakeThreadServer(T);
	server.turns = [turn('t0', 'completed', [user('u0', 'before')]), turn('t1', 'inProgress', [user('u1', 'run it'), running('c1')])];
	setup(server);
	const changes: ConversationChange[] = [];
	const evidence: ThreadEvidence[] = [];
	const source = threadConversations({ connect: server.connect, ...options });
	server.hold = true;
	const conversation = source.open(
		{
			via: 'thread',
			key: threadKey(B, T),
			vocabulary: CODEX_VOCABULARY,
			session: { agent: 'codex', endpointId: 'local', scope: 'vault', bindingId: B, sessionId: T, generation: 1 },
		},
		(change) => changes.push(change),
	);
	conversation.onEvidence((e) => evidence.push(e));
	server.snapshot();
	return { server, conversation, changes, evidence };
}

/** Breaks the link and opens the next epoch at once, its snapshot held until `server.snapshot()`. */
function resync(o: Opened): void {
	o.server.end();
	o.conversation.retry();
}

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
});

describe('epochs', () => {
	it('opens the first epoch on the binding\'s thread and generation, and says replaced once it has the snapshot', () => {
		const o = open();
		expect(o.server.connects).toEqual([{ epoch: 1, generation: 1, threadId: T }]);
		expect(o.changes[0]).toEqual({ type: 'replaced' });
		expect(o.conversation.state.turns.map((t) => t.id)).toEqual(['t0', 't1']);
		expect(o.conversation.facts()).toMatchObject({ loaded: true, problem: null, sessionInfo: { agentVersion: '0.174.0' }, earlier: 'none' });
		expect(o.conversation.link()).toBe(o.server.link);
		expect(o.conversation.openEpoch()).toBe(1);
	});

	it('says which turns an event changed', () => {
		const o = open();
		o.changes.length = 0;
		o.server.event({ type: 'itemCompleted', threadId: T, turnId: 't1', item: { ...running('c1'), status: 'completed', aggregatedOutput: 'ok' } });
		expect(o.changes).toEqual([{ type: 'turns', changed: ['t1'], removed: [] }]);
	});

	it('a break says why, waits 1, 2, 5, then 15 s, and the next snapshot is a resync with the same turn ids', () => {
		const o = open();
		const ids = o.conversation.state.turns.map((t) => t.id);
		o.server.refuse = true;
		o.server.end();
		expect(o.conversation.facts().problem).toBe(NOT_CONNECTED);
		expect(o.conversation.link()).toBeNull();
		const waits: number[] = [];
		for (let i = 0; i < 4; i++) {
			const before = o.server.connects.length;
			let waited = 0;
			while (o.server.connects.length === before) {
				vi.advanceTimersByTime(500);
				waited += 500;
			}
			waits.push(waited);
		}
		expect(waits).toEqual([1000, 2000, 5000, 15000]);
		o.server.refuse = false;
		o.server.hold = false;
		o.conversation.retry();
		expect(o.changes.at(-2)).toEqual({ type: 'replaced', resync: true });
		expect(o.conversation.state.turns.map((t) => t.id)).toEqual(ids);
		expect(o.conversation.facts().problem).toBeNull();
		expect(o.server.connects.at(-1)?.epoch).toBe(6);
	});

	it('hears nothing from an old epoch', () => {
		const o = open();
		const old = o.server.link!;
		resync(o);
		o.server.snapshot();
		old.isLive = true;
		old.ended = false;
		old.deliver({ type: 'event', epoch: 1, event: { type: 'turnStarted', threadId: T, turn: turn('t9', 'inProgress') } });
		expect(o.conversation.state.turns.map((t) => t.id)).not.toContain('t9');
	});

	it('loads earlier turns with the page\'s nextCursor', async () => {
		const o = open((server) => {
			server.pageSize = 2;
			server.turns = ['a', 'b', 'c', 'd', 'e'].map((id) => turn(id, 'completed', [user(`u-${id}`, id)]));
		});
		expect(o.conversation.state.turns.map((t) => t.id)).toEqual(['d', 'e']);
		expect(o.conversation.facts().earlier).toBe('more');
		o.conversation.loadEarlier();
		expect(o.conversation.facts().earlier).toBe('loading');
		expect(o.server.link?.lists).toEqual([{ cursor: '3', limit: 20 }]);
		await vi.runAllTimersAsync();
		expect(o.conversation.state.turns.map((t) => t.id)).toEqual(['a', 'b', 'c', 'd', 'e']);
		expect(o.conversation.facts().earlier).toBe('none');
		expect(o.changes).toContainEqual({ type: 'replaced', earlier: true });
		// A resync keeps what was loaded, and the cursor it reached.
		resync(o);
		o.server.snapshot();
		expect(o.conversation.state.turns.map((t) => t.id)).toEqual(['a', 'b', 'c', 'd', 'e']);
		expect(o.conversation.facts().earlier).toBe('none');
	});

	it('loads nothing while not connected', () => {
		const o = open((server) => {
			server.pageSize = 1;
		});
		o.server.end();
		o.conversation.loadEarlier();
		expect(o.conversation.facts().earlier).toBe('more');
	});

	it('says nothing and opens nothing after close', () => {
		const o = open();
		const link = o.server.link!;
		o.conversation.close();
		const said = o.changes.length;
		o.server.event({ type: 'turnStarted', threadId: T, turn: turn('t2', 'inProgress') });
		o.conversation.retry();
		vi.advanceTimersByTime(60_000);
		expect(link.closed).toBe(true);
		expect(o.changes.length).toBe(said);
		expect(o.server.connects).toHaveLength(1);
	});
});

describe('requests (§9.3, §21.3)', () => {
	it('a delivered request is open, answerable on this epoch, and on the card', () => {
		const o = open();
		o.server.request(approval(0));
		const held = o.conversation.delivered(key(0));
		expect(held).toMatchObject({ epoch: 1, state: 'open', replayed: false });
		const [card] = o.conversation.facts().requests;
		expect(card).toMatchObject({
			id: requestKeyId(key(0)),
			kind: 'permission',
			toolName: 'commandExecution',
			toolUseId: 'c1',
			input: { command: 'rm -rf build', cwd: '/w' },
			reason: 'outside the sandbox',
			session: null,
		});
		expect(o.conversation.request(requestKeyId(key(0)))).toBe(held);
		expect(o.evidence).toContainEqual({ type: 'requestDelivered', key: key(0), epoch: 1, replayed: false });
	});

	it('keeps the id type: 0 and "0" are two requests', () => {
		const o = open();
		o.server.request(approval(0));
		expect(o.conversation.delivered(key('0'))).toBeNull();
		o.server.request(approval('0', 't1', 'c2'));
		expect(o.conversation.facts().requests.map((r) => r.id)).toEqual([requestKeyId(key(0)), requestKeyId(key('0'))]);
	});

	it('offers "allow for this session" only when Codex does', () => {
		expect(pendingRequestOf(key(0), approval(0, 't1', 'c1', ['accept', 'acceptForSession'])).session).toEqual({ lines: ['allow rm -rf build'] });
		expect(pendingRequestOf(key(0), approval(0, 't1', 'c1', null)).session).toBeNull();
	});

	it('a break makes it carried: no longer answerable, still on the card, checking', () => {
		const o = open();
		o.server.request(approval(0));
		o.server.end();
		expect(o.conversation.delivered(key(0))).toBeNull();
		expect(o.conversation.request(key(0))).toMatchObject({ epoch: null, state: 'checking' });
		expect(o.conversation.facts().requests).toHaveLength(1);
	});

	it('replayed in the next epoch, it is open again, on the new epoch', () => {
		const o = open();
		o.server.request(approval(0));
		resync(o);
		o.server.snapshot();
		o.server.request(approval(0));
		expect(o.conversation.delivered(key(0))).toMatchObject({ epoch: 2, state: 'open', replayed: true });
		expect(o.evidence).toContainEqual({ type: 'requestDelivered', key: key(0), epoch: 2, replayed: true });
	});

	it('not replayed: "Checking…" for 5 s, then it follows the thread status, hidden but not dropped', () => {
		const o = open();
		o.server.request(approval(0));
		resync(o);
		o.server.status = { type: 'active', waitingOnApproval: true, waitingOnUserInput: false };
		o.server.snapshot();
		expect(o.conversation.request(key(0))?.state).toBe('checking');
		vi.advanceTimersByTime(4_999);
		expect(o.conversation.request(key(0))?.state).toBe('checking');
		vi.advanceTimersByTime(1);
		expect(o.conversation.request(key(0))?.state).toBe('waiting');
		expect(o.conversation.facts().requests).toHaveLength(1);
		o.server.event(status());
		expect(o.conversation.request(key(0))?.state).toBe('hidden');
		expect(o.conversation.facts().requests).toEqual([]);
		// The status says nothing of the request: it is hidden, not gone, and a late replay opens it.
		o.server.request(approval(0));
		expect(o.conversation.request(key(0))?.state).toBe('open');
		expect(o.conversation.facts().requests).toHaveLength(1);
	});

	it('resolved: gone, and its key a tombstone a later delivery does not open', () => {
		const o = open();
		o.server.request(approval(0));
		o.server.event({ type: 'serverRequestResolved', threadId: T, requestId: 0 });
		expect(o.conversation.request(key(0))).toBeNull();
		expect(o.conversation.tombstoned(key(0))).toBe(true);
		expect(o.evidence).toContainEqual({ type: 'requestGone', key: key(0), reason: 'resolved' });
		o.server.request(approval(0));
		expect(o.conversation.request(key(0))).toBeNull();
		expect(o.conversation.facts().requests).toEqual([]);
	});

	it('resolved before the replay (§21.3): the replay opens no card', () => {
		const o = open();
		o.server.request(approval(4));
		resync(o);
		o.server.snapshot();
		// The TUI answered while the link was down; the resolution comes before the replay.
		o.server.event({ type: 'serverRequestResolved', threadId: T, requestId: 4 });
		o.server.request(approval(4));
		expect(o.conversation.request(key(4))).toBeNull();
		expect(o.conversation.facts().requests).toEqual([]);
	});

	it('resolved before it was ever delivered: the first delivery opens nothing', () => {
		const o = open();
		o.server.event({ type: 'serverRequestResolved', threadId: T, requestId: 7 });
		expect(o.evidence).toContainEqual({ type: 'requestGone', key: key(7), reason: 'resolved' });
		o.server.request(approval(7));
		expect(o.conversation.request(key(7))).toBeNull();
	});

	it('an old status notification after the snapshot is not evidence: the request stays open (§21.3)', () => {
		const o = open();
		o.server.request(approval(0));
		o.server.late(status());
		o.server.late({ type: 'threadStatusChanged', threadId: T, status: { type: 'idle', waitingOnApproval: false, waitingOnUserInput: false } });
		expect(o.conversation.delivered(key(0))).not.toBeNull();
		expect(o.conversation.facts().requests).toHaveLength(1);
	});

	it('gone when its item ends, or its turn has an outcome', () => {
		const o = open();
		o.server.request(approval(0));
		o.server.event({ type: 'itemCompleted', threadId: T, turnId: 't1', item: { ...running('c1'), status: 'declined' } });
		expect(o.conversation.request(key(0))).toBeNull();
		expect(o.evidence).toContainEqual({ type: 'requestGone', key: key(0), reason: 'item' });

		o.server.request(approval(1, 't1', 'c9'));
		o.server.event({ type: 'turnCompleted', threadId: T, turn: { ...turn('t1', 'interrupted'), itemsView: 'summary' } });
		expect(o.conversation.request(key(1))).toBeNull();
		expect(o.evidence).toContainEqual({ type: 'requestGone', key: key(1), reason: 'turn' });
	});

	it('a request this view cannot answer goes with its turn too: its resolved lost in a break, the snapshot\'s finished turn removes it', () => {
		const o = open();
		o.server.request(parseServerRequest(4, 'item/tool/requestUserInput', { threadId: T, turnId: 't1', itemId: 'q1', questions: [] }));
		expect(o.conversation.facts().requests.map((r) => r.toolName)).toEqual(['item/tool/requestUserInput']);
		resync(o);
		o.server.turns = [turn('t0', 'completed', [user('u0', 'before')]), turn('t1', 'completed', [user('u1', 'run it')])];
		o.server.snapshot();
		expect(o.conversation.facts().requests).toEqual([]);
		expect(o.evidence).toContainEqual({ type: 'requestGone', key: key(4), reason: 'turn' });
		// While the thread waits on something else, the old card is not what shows.
		o.server.event(status({ input: true }));
		expect(o.conversation.facts()).toMatchObject({ requests: [], waiting: 'input' });
	});

	it('a request for an item already ended, or a turn already over, opens no card', () => {
		const o = open((server) => {
			server.turns = [turn('t0', 'interrupted', [user('u0', 'x')]), turn('t1', 'inProgress', [user('u1', 'y'), { ...running('c1'), status: 'completed' }])];
		});
		o.server.request(approval(0, 't0', 'c0'));
		o.server.request(approval(1, 't1', 'c1'));
		expect(o.conversation.facts().requests).toEqual([]);
	});

	it('the thread waits with no request known: waiting is set; with one open, the card says it', () => {
		const o = open();
		o.server.event(status({ approval: true }));
		expect(o.conversation.facts().waiting).toBe('approval');
		o.server.request(approval(0));
		expect(o.conversation.facts().waiting).toBeNull();
		o.server.event(status({ input: true }));
		o.server.event({ type: 'serverRequestResolved', threadId: T, requestId: 0 });
		expect(o.conversation.facts().waiting).toBe('input');
	});

	it('requests Gjetr cannot answer are on the card all the same, by their kind', () => {
		const o = open();
		o.server.request(parseServerRequest(3, 'item/fileChange/requestApproval', { threadId: T, turnId: 't1', itemId: 'f1', reason: null, grantRoot: '/w' }));
		o.server.request(parseServerRequest(4, 'item/tool/requestUserInput', { threadId: T, turnId: 't1', itemId: 'q1', questions: [] }));
		expect(o.conversation.facts().requests.map((r) => r.toolName)).toEqual(['fileChange', 'item/tool/requestUserInput']);
	});

	it('a new generation drops every request and tombstone of the old, and opens the next epoch on the new server', () => {
		const o = open();
		o.server.request(approval(0));
		o.server.event({ type: 'serverRequestResolved', threadId: T, requestId: 1 });
		const old = o.server.link!;
		o.conversation.setGeneration(2);
		expect(old.closed).toBe(true);
		expect(o.evidence).toContainEqual({ type: 'requestGone', key: key(0), reason: 'generation' });
		expect(o.conversation.facts().requests).toEqual([]);
		expect(o.server.connects.at(-1)).toEqual({ epoch: 2, generation: 2, threadId: T });
		o.server.snapshot();
		// Id 1 again on the new server is a new request (§21.5).
		o.server.request(approval(1));
		expect(o.conversation.delivered(key(1, 2))).not.toBeNull();
		expect(o.conversation.tombstoned(key(1, 1))).toBe(false);
	});
});

describe('evidence', () => {
	it('user messages with their client ids, from the snapshot and live', () => {
		const o = open((server) => {
			server.turns = [turn('t0', 'completed', [user('u0', 'mine', 'gjetr:c:i1')])];
		});
		expect(o.evidence).toContainEqual({ type: 'userMessage', turnId: 't0', itemId: 'u0', clientId: 'gjetr:c:i1', live: false, epoch: 1, generation: 1 });
		o.server.event({ type: 'itemStarted', threadId: T, turnId: 't2', item: user('u2', 'typed', 'tui-uuid') });
		expect(o.evidence).toContainEqual({ type: 'userMessage', turnId: 't2', itemId: 'u2', clientId: 'tui-uuid', live: true, epoch: 1, generation: 1 });
	});

	it('a break, and a thread started that is not ephemeral', () => {
		const o = open();
		const thread = { id: 'other', ephemeral: true, name: null, status: { type: 'idle' as const, waitingOnApproval: false, waitingOnUserInput: false }, turns: [], parentThreadId: null, agentRole: null };
		o.server.event({ type: 'threadStarted', thread });
		expect(o.evidence.some((e) => e.type === 'threadStarted')).toBe(false);
		o.server.event({ type: 'threadStarted', thread: { ...thread, ephemeral: false } });
		expect(o.evidence).toContainEqual({ type: 'threadStarted', thread: { ...thread, ephemeral: false }, epoch: 1 });
		o.server.end('gone');
		expect(o.evidence).toContainEqual({ type: 'linkEnded', epoch: 1, generation: 1, reason: 'gone' });
	});
});

describe('over a real CodexLink, the recorded G3 reconnect', () => {
	it.each(['0.172.0', '0.174.0'])('%s: the replayed approval is delivered, then resolved by the TUI, and the turn completes', async (version) => {
		vi.useRealTimers();
		const connection = recordedConnections(version).find((c) => c.client === 'native-g3')!;
		const ins = connection.lines.filter((l) => l.dir === 'in');
		const resultOf = (id: number): unknown => ins.find((l) => l.msg.id === id && l.msg.method === undefined)?.msg.result;
		const resumeAt = ins.findIndex((l) => l.msg.id === 2 && l.msg.method === undefined);
		const firstReadOut = connection.lines.findIndex((l) => l.dir === 'out' && l.msg.method === 'thread/read');
		const after = connection.lines.slice(0, firstReadOut).filter((l) => l.dir === 'in' && l.msg.method !== undefined && ins.indexOf(l) > resumeAt);
		const threadId = (connection.lines.find((l) => l.msg.method === 'thread/resume')?.msg.params as { threadId: string }).threadId;

		const changes: ConversationChange[] = [];
		const evidence: ThreadEvidence[] = [];
		const source = threadConversations<CodexLink>({
			connect: ({ epoch }, sink) => {
				const { channel, server } = memoryChannelPair();
				server.onClientMessage = (text) => {
					const msg = JSON.parse(text) as { id?: number; method?: string };
					if (msg.method === 'initialize') server.send(JSON.stringify({ id: msg.id, result: resultOf(1) }));
					if (msg.method === 'thread/resume') {
						server.send(JSON.stringify({ id: msg.id, result: resultOf(2) }));
						for (const line of after) server.send(JSON.stringify(line.msg));
					}
				};
				return new CodexLink({ channel, epoch, target: { resume: threadId }, clientVersion: '0.12.0' }, sink);
			},
		});
		const conversation = source.open(
			{
				via: 'thread',
				key: threadKey(B, threadId),
				vocabulary: CODEX_VOCABULARY,
				session: { agent: 'codex', endpointId: 'local', scope: 'vault', bindingId: B, sessionId: threadId, generation: 1 },
			},
			(change) => changes.push(change),
		);
		conversation.onEvidence((e) => evidence.push(e));
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(changes[0]).toEqual({ type: 'replaced' });
		const kinds = evidence.map((e) => (e.type === 'requestGone' ? `gone:${e.reason}` : e.type));
		expect(kinds.indexOf('requestDelivered')).toBeGreaterThan(kinds.indexOf('snapshot'));
		expect(kinds.indexOf('gone:resolved')).toBeGreaterThan(kinds.indexOf('requestDelivered'));
		expect(conversation.facts().requests).toEqual([]);
		const last = conversation.state.turns.at(-1)!;
		expect(last.outcome).toBe('completed');
		expect(last.entries.map((e) => (e.kind === 'tool' ? `${e.name}:${e.status}` : e.kind))).toEqual(['commandExecution:done', 'text']);
		expect(conversation.link()).toBeInstanceOf(CodexLink);
		conversation.close();
	});
});
