/**
 * The contract every conversation source keeps (spec 0.12.0, §6.1 and §15),
 * written once and run against each adapter: the transcript reader
 * (`src/native/transcriptConversation.ts`) and the Codex thread reader
 * (`src/codex/threadConversation.ts`).
 *
 * - `replaced` comes before the first `turns` of a new state;
 * - after `close()` nothing is said;
 * - turn ids are stable through a resync;
 * - nothing goes backwards through a resync: what was finished stays finished;
 * - `key` decides "the same session".
 *
 * An adapter plugs in through a {@link ContractHarness}: how to open a
 * session, make it grow, start and finish work in it, and break and resync
 * the reading of it, in whatever terms that adapter's source has.
 */

import { describe, expect, it } from 'vitest';
import type { Conversation, ConversationChange, ConversationTarget } from '../src/native/conversationSource';
import { transcriptKey } from '../src/native/conversationSource';
import { transcriptConversations } from '../src/native/transcriptConversation';
import { SessionModel, type PaneSnapshot, type SessionWatcher } from '../src/native/sessionModel';
import { CLAUDE_FORMAT } from '../src/agents/claude/format';
import type { ConversationState } from '../src/native/conversation';
import type { TailOptions, TranscriptLines, TranscriptSource, TranscriptStream } from '../src/native/transcriptSource';
import { CODEX_VOCABULARY } from '../src/agents/codex/vocabulary';
import { threadConversations, threadKey, type ThreadConversation } from '../src/codex/threadConversation';
import type { CodexEvent, WireItem } from '../src/codex/wire';
import { FakeThreadServer, type FakeThreadLink } from './fixtures/fakeCodexThread';

/** What the contract needs of one adapter. */
interface ContractHarness {
	/** The target of session `name`; the same name is the same session. */
	target(name: string): ConversationTarget;
	/** Opens session `name`, which holds a finished turn, and says what it said. */
	open(name: string, changed: (change: ConversationChange) => void): Conversation;
	/** Lets the source deliver what the session holds now, as it would on its own. */
	settle(): void;
	/** The session gains a finished turn. */
	grow(): void;
	/** The session gains a turn whose call is still running. */
	startWork(): void;
	/** That call finishes. */
	finishWork(): void;
	/** The reading breaks and comes back: the source reads the session again whole. */
	resync(): void;
}

/** The ids of a state's turns, in order. */
const turnIds = (state: ConversationState): string[] => state.turns.map((turn) => turn.id);

/** Every tool call's status, by call id. */
function callStatuses(state: ConversationState): Map<string, string> {
	const out = new Map<string, string>();
	for (const turn of state.turns) {
		for (const entry of turn.entries) if (entry.kind === 'tool') out.set(entry.id, entry.status);
	}
	return out;
}

/** The contract, against one adapter. */
function conversationContract(name: string, harness: () => ContractHarness): void {
	describe(`ConversationSource contract: ${name}`, () => {
		it('says replaced before the first turns', () => {
			const h = harness();
			const changes: ConversationChange[] = [];
			h.open('one', (change) => changes.push(change));
			h.settle();
			h.grow();
			const first = changes.findIndex((change) => change.type === 'turns');
			const replaced = changes.findIndex((change) => change.type === 'replaced');
			expect(replaced).toBeGreaterThanOrEqual(0);
			expect(first).toBeGreaterThan(replaced);
		});

		it('says replaced before the turns of the state a resync brings', () => {
			const h = harness();
			const changes: ConversationChange[] = [];
			h.open('one', (change) => changes.push(change));
			h.settle();
			changes.length = 0;
			h.resync();
			h.grow();
			const first = changes.findIndex((change) => change.type === 'turns');
			const replaced = changes.findIndex((change) => change.type === 'replaced');
			expect(replaced).toBeGreaterThanOrEqual(0);
			expect(first === -1 || first > replaced).toBe(true);
		});

		it('says nothing after close', async () => {
			const h = harness();
			const changes: ConversationChange[] = [];
			const conversation = h.open('one', (change) => changes.push(change));
			h.settle();
			h.startWork();
			// Closing may still say what it drops while it closes; after it, nothing.
			conversation.close();
			const after = changes.length;
			h.finishWork();
			h.grow();
			h.resync();
			conversation.setLive(false);
			conversation.setLive(true);
			conversation.loadEarlier();
			conversation.retry();
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(changes.length).toBe(after);
		});

		it('keeps turn ids through a resync', () => {
			const h = harness();
			const conversation = h.open('one', () => {});
			h.settle();
			h.grow();
			h.startWork();
			const before = turnIds(conversation.state);
			expect(before.length).toBeGreaterThan(0);
			h.resync();
			expect(turnIds(conversation.state)).toEqual(before);
		});

		it('goes backwards on nothing through a resync', () => {
			const h = harness();
			const conversation = h.open('one', () => {});
			h.settle();
			h.startWork();
			h.finishWork();
			const before = callStatuses(conversation.state);
			const turns = conversation.state.turns.length;
			expect([...before.values()].some((status) => status !== 'running')).toBe(true);
			h.resync();
			expect(conversation.state.turns.length).toBeGreaterThanOrEqual(turns);
			const after = callStatuses(conversation.state);
			for (const [id, status] of before) {
				if (status === 'running') continue;
				expect(after.get(id), `call ${id}`).toBe(status);
			}
		});

		it('names the same session by the same key, and another by another', () => {
			const h = harness();
			expect(h.target('one').key).toBe(h.target('one').key);
			expect(h.target('one').key).not.toBe(h.target('two').key);
		});

		it('reads, then says what it read', () => {
			const h = harness();
			const conversation = h.open('one', () => {});
			h.settle();
			expect(conversation.facts().loaded).toBe(true);
			expect(conversation.facts().problem).toBeNull();
			expect(conversation.state.turns.length).toBeGreaterThan(0);
		});
	});
}

// ---------------------------------------------------------------- transcript ---

const HOME = '/home/lasse/.claude/projects/-home-lasse-hvelv';

/** A tail that delivers only when told. */
class Tail implements TranscriptStream {
	closed = false;
	constructor(
		readonly path: string,
		private readonly onLines: TranscriptLines,
		readonly options: TailOptions,
	) {}
	deliver(lines: string[], restart = false): void {
		if (!this.closed) this.onLines(lines, restart);
	}
	close(): void {
		this.closed = true;
	}
}

/** Files by path, each followed by the tails open on it. */
class Files implements TranscriptSource {
	readonly lines = new Map<string, string[]>();
	readonly tails: Tail[] = [];
	async read(path: string): Promise<string | null> {
		const lines = this.lines.get(path);
		return lines ? `${lines.join('\n')}\n` : null;
	}
	open(path: string, onLines: TranscriptLines, options: TailOptions = {}): TranscriptStream {
		const tail = new Tail(path, onLines, options);
		this.tails.push(tail);
		return tail;
	}
	/** Every open tail on `path` that has heard nothing yet hears the file as it stands. */
	settle(path: string, fresh: Set<Tail>): void {
		for (const tail of this.tails) {
			if (tail.path !== path || tail.closed || !fresh.has(tail)) continue;
			fresh.delete(tail);
			tail.deliver([...(this.lines.get(path) ?? [])]);
		}
	}
	append(path: string, lines: string[]): void {
		this.lines.set(path, [...(this.lines.get(path) ?? []), ...lines]);
		for (const tail of this.tails) if (tail.path === path && !tail.closed) tail.deliver(lines);
	}
	/** The file written over in place: every tail reads it again from its start. */
	replace(path: string): void {
		for (const tail of this.tails) {
			if (tail.path === path && !tail.closed) tail.deliver([...(this.lines.get(path) ?? [])], true);
		}
	}
}

/** Claude records: a prompt and its answer, and a call with its result. */
let serial = 0;
function prompt(n: number): string[] {
	return [
		`{"type":"user","message":{"role":"user","content":"Question ${n}"},"uuid":"u${n}","parentUuid":null,"sessionId":"s1"}`,
		`{"type":"assistant","message":{"id":"m${n}","role":"assistant","content":[{"type":"text","text":"Answer ${n}."}]},"uuid":"a${n}","parentUuid":"u${n}","sessionId":"s1"}`,
	];
}
function call(n: number): string[] {
	return [
		`{"type":"user","message":{"role":"user","content":"Run ${n}"},"uuid":"u${n}","parentUuid":null,"sessionId":"s1"}`,
		`{"type":"assistant","message":{"id":"m${n}","role":"assistant","content":[{"type":"tool_use","id":"toolu_${n}","name":"Bash","input":{"command":"ls"}}]},"uuid":"a${n}","parentUuid":"u${n}","sessionId":"s1"}`,
	];
}
function result(n: number): string[] {
	return [
		`{"type":"user","message":{"role":"user","content":[{"tool_use_id":"toolu_${n}","type":"tool_result","content":"ok"}]},"uuid":"r${n}","parentUuid":"a${n}","toolUseResult":{"stdout":"ok"},"sessionId":"s1"}`,
	];
}

function transcriptHarness(): ContractHarness {
	const files = new Files();
	const source = transcriptConversations({ source: files });
	const fresh = new Set<Tail>();
	let path = '';
	let working = 0;
	const target = (name: string): ConversationTarget => {
		const at = `${HOME}/${name}.jsonl`;
		return { via: 'transcript', key: transcriptKey(at), format: CLAUDE_FORMAT, path: at };
	};
	return {
		target,
		open(name, changed) {
			const t = target(name);
			if (t.via !== 'transcript') throw new Error('not a transcript');
			path = t.path;
			files.lines.set(path, prompt(++serial));
			const before = files.tails.length;
			const conversation = source.open(t, changed);
			for (const tail of files.tails.slice(before)) fresh.add(tail);
			return conversation;
		},
		settle: () => files.settle(path, fresh),
		grow: () => files.append(path, prompt(++serial)),
		startWork() {
			working = ++serial;
			files.append(path, call(working));
		},
		finishWork: () => files.append(path, result(working)),
		resync: () => files.replace(path),
	};
}

conversationContract('transcript', transcriptHarness);

// -------------------------------------------------------------------- thread ---

function threadHarness(): ContractHarness {
	const servers = new Map<string, FakeThreadServer>();
	let server = new FakeThreadServer();
	let conversation: ThreadConversation<FakeThreadLink> | null = null;
	let n = 0;
	let working = '';
	const T = (): string => server.threadId;
	const say = (event: CodexEvent): void => server.event(event);
	const item = (turnId: string, value: WireItem): void => {
		say({ type: 'itemStarted', threadId: T(), turnId, item: value });
		say({ type: 'itemCompleted', threadId: T(), turnId, item: value });
	};
	const finishedTurn = (): string => {
		const turnId = `turn-${++n}`;
		say({ type: 'turnStarted', threadId: T(), turn: { id: turnId, status: 'inProgress', itemsView: 'full', items: [], error: null } });
		item(turnId, { type: 'userMessage', id: `u-${n}`, clientId: null, content: [{ type: 'text', text: `Question ${n}` }] });
		item(turnId, { type: 'agentMessage', id: `a-${n}`, text: `Answer ${n}.`, phase: 'final_answer' });
		say({ type: 'turnCompleted', threadId: T(), turn: { id: turnId, status: 'completed', itemsView: 'summary', items: [], error: null } });
		return turnId;
	};
	const command = (status: 'inProgress' | 'completed'): WireItem => ({
		type: 'commandExecution',
		id: `c-${working}`,
		command: 'ls',
		cwd: '/w',
		status,
		aggregatedOutput: status === 'completed' ? 'ok' : null,
		exitCode: status === 'completed' ? 0 : null,
	});
	const source = threadConversations({ connect: (c, sink) => server.connect(c, sink), reconnectDelay: () => 60_000 });
	const target = (name: string): ConversationTarget => ({
		via: 'thread',
		key: threadKey(`binding-${name}`, `thread-${name}`),
		vocabulary: CODEX_VOCABULARY,
		session: { agent: 'codex', endpointId: 'local', scope: 'vault', bindingId: `binding-${name}`, sessionId: `thread-${name}`, generation: 1 },
	});
	return {
		target,
		open(name, changed) {
			server = servers.get(name) ?? new FakeThreadServer(`thread-${name}`);
			servers.set(name, server);
			server.hold = true;
			// The session holds a finished turn before it is opened.
			finishedTurn();
			conversation = source.open(target(name), changed);
			return conversation;
		},
		settle: () => server.snapshot(),
		grow: () => void finishedTurn(),
		startWork() {
			working = `turn-${++n}`;
			say({ type: 'turnStarted', threadId: T(), turn: { id: working, status: 'inProgress', itemsView: 'full', items: [], error: null } });
			item(working, { type: 'userMessage', id: `u-${n}`, clientId: null, content: [{ type: 'text', text: `Run ${n}` }] });
			say({ type: 'itemStarted', threadId: T(), turnId: working, item: command('inProgress') });
		},
		finishWork() {
			say({ type: 'itemCompleted', threadId: T(), turnId: working, item: command('completed') });
			say({ type: 'turnCompleted', threadId: T(), turn: { id: working, status: 'completed', itemsView: 'summary', items: [], error: null } });
		},
		resync() {
			server.end();
			conversation?.retry();
			server.snapshot();
		},
	};
}

conversationContract('Codex thread', threadHarness);

describe('SessionModel and the transcript key', () => {
	it('does not open a session again while its key is the same', () => {
		const files = new Files();
		const path = `${HOME}/one.jsonl`;
		let pane: PaneSnapshot = { paneId: 'p', cwd: '/home/lasse/hvelv', agentSession: 'one', agentStatus: 'idle', transcriptPath: path };
		const sessions: ((paneId: string, session: string, path?: string) => void)[] = [];
		const watcher: SessionWatcher = {
			snapshot: (paneId) => (paneId === 'p' ? pane : null),
			onSession: (listener) => {
				sessions.push(listener);
				return () => {};
			},
			onStatus: () => () => {},
			onMembership: () => () => {},
		};
		const model = new SessionModel({ endpointId: 'local', paneId: 'p', watcher: () => watcher, source: () => files });
		model.start();
		expect(files.tails).toHaveLength(1);
		// The runtime says the session again, with nothing new: same key.
		for (const listener of sessions) listener('p', 'one', path);
		expect(files.tails).toHaveLength(1);
		// Another session id on the same file is still the same key.
		pane = { ...pane, agentSession: 'one-again' };
		for (const listener of sessions) listener('p', 'one-again', path);
		expect(files.tails).toHaveLength(1);
		// Another file is another key: opened anew.
		const other = `${HOME}/two.jsonl`;
		pane = { ...pane, agentSession: 'two', transcriptPath: other };
		for (const listener of sessions) listener('p', 'two', other);
		expect(files.tails).toHaveLength(2);
		expect(files.tails[0]?.closed).toBe(true);
		model.dispose();
	});
});
