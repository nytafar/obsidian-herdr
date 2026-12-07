/**
 * The native view on herdr-core (ADR-0006): the session watcher over the
 * Claude hook's label with the foreground pid check, the transcript source
 * over `file.read` for an SSH runtime, the kind's native adapter and its
 * per-pane gate, and a session model driven end to end over a fake
 * `hc connect`.
 */
import { describe, expect, it, vi } from 'vitest';
import { ConnectionCoordinator, endpointOf, type Connection } from '../src/connection';
import type { HcClient, HcTimers } from '../src/hc/client';
import { HcError } from '../src/hc/connection';
import { hcKeySender, hcPromptSender } from '../src/hc/wire';
import { HcScope } from '../src/hc/scope';
import {
	hcSessionWatcher,
	NATIVE_NO_CLAUDE_REASON,
	NATIVE_NO_LABEL_REASON,
	nativeForeignLabelReason,
	SESSION_HOOK_COMMAND_NAME,
} from '../src/hc/sessionWatcher';
import { HC_TRANSCRIPT_UNREADABLE, HcTranscriptSource } from '../src/hc/transcriptSource';
import { HcCommandCatalog } from '../src/hc/commandCatalog';
import { BUILTIN_CATALOG_SOURCE } from '../src/agents/claude/commands';
import type { HcTerminal } from '../src/hc/model';
import type { HcEvent } from '../src/hc/streams';
import { createHerdrCoreKind } from '../src/runtime/herdrCoreKind';
import { HERDR_CORE_CAPABILITIES, nativeViewBlock, type RuntimeKindAdapter } from '../src/runtime/kind';
import { newRuntime, type RuntimeConfig } from '../src/runtimes';
import { SESSION_LABEL_KEY } from '../src/sessionHook/label';
import { LocalTranscriptSource } from '../src/native/transcriptSource';
import { SessionModelRegistry } from '../src/native/sessionModel';
import { paneViewAvailability } from '../src/native/paneSurface';
import { fakeSpawner, fileLines, RpcError, settle, type FakeCore } from './fixtures/fakeHc';

/** Timers fired by hand, by their delay. */
function manualTimers() {
	const pending = new Map<number, { callback: () => void; ms: number }>();
	let next = 1;
	const timers: HcTimers = {
		set: (callback, ms) => {
			const id = next++;
			pending.set(id, { callback, ms });
			return id;
		},
		clear: (handle) => {
			pending.delete(handle as number);
		},
	};
	const fire = (ms: number): number => {
		let fired = 0;
		for (const [id, entry] of [...pending]) {
			if (entry.ms !== ms) continue;
			pending.delete(id);
			entry.callback();
			fired++;
		}
		return fired;
	};
	const delays = (): number[] => [...pending.values()].map((entry) => entry.ms).sort((a, b) => a - b);
	return { timers, fire, delays };
}

const CWD = '/root/vault/notes';
const PATH_1 = '/root/.claude/projects/-root-vault-notes/s-1.jsonl';
const PATH_2 = '/root/.claude/projects/-root-vault-notes/s-2.jsonl';

function label(session: string, pid: number, transcript: string): Record<string, string> {
	return { [SESSION_LABEL_KEY]: JSON.stringify({ v: 1, session, pid, transcript }) };
}

/** A Terminal record as hc sends it: Claude in the foreground at pid 4242. */
function terminal(address: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		address,
		argv: ['bash'],
		cwd: CWD,
		state: 'live',
		labels: {},
		foreground: { name: 'claude', argv: ['claude'], cwd: CWD, pid: 4242 },
		status: { state: 'idle', app: 'claude-code' },
		reported: true,
		turn: 0,
		title: '',
		...extra,
	};
}

/** An `HcScope` in cwd mode over the remote vault, fed by hand. */
function scopeWith(...terminals: Record<string, unknown>[]): { scope: HcScope; send: (type: string, address: string, data: unknown) => void } {
	const scope = new HcScope({ space: '', vaultPath: '/home/lasse/hvelv', vaultName: 'hvelv', remoteVaultPath: '/root/vault' });
	scope.setSpaces([]);
	scope.reset(10, terminals);
	let seq = 10;
	return {
		scope,
		send: (type, address, data) => {
			const event: HcEvent = { seq: ++seq, type, terminal: address, data };
			scope.ingest(event);
		},
	};
}

describe('the herdr-core session watcher (ADR-0006)', () => {
	it('takes the label only while its pid is the terminal’s foreground pid', () => {
		const { scope, send } = scopeWith(terminal('t1', { foreground: { name: 'bash', argv: ['bash'], cwd: CWD, pid: 100 } }));
		const watcher = hcSessionWatcher(scope);
		const seen: [string, string, string | undefined, string | undefined][] = [];
		watcher.onSession((paneId, session, path) =>
			// What the model does: re-read the snapshot inside the handler.
			seen.push([paneId, session, path, watcher.snapshot(paneId)?.transcriptPath]),
		);

		// The hook ran before the foreground poll saw Claude: not yet.
		send('labels', 't1', { labels: label('s-1', 4242, PATH_1) });
		expect(watcher.snapshot('t1')?.agentSession).toBe('');
		expect(seen).toEqual([]);
		// It reported itself as Claude, and the label is there but names
		// another process: said so, not "install the hook".
		expect(watcher.unavailable?.('t1')).toBe(nativeForeignLabelReason(4242, 100));

		// Then it did, and the label holds.
		send('foreground', 't1', { name: 'claude', argv: ['claude'], cwd: CWD, pid: 4242 });
		expect(seen).toEqual([['t1', 's-1', PATH_1, PATH_1]]);
		expect(watcher.snapshot('t1')).toMatchObject({ agentSession: 's-1', transcriptPath: PATH_1, cwd: CWD });
		expect(watcher.unavailable?.('t1')).toBeNull();
	});

	it('clears the session when Claude goes, and takes it back when it returns', () => {
		const { scope, send } = scopeWith(terminal('t1', { labels: label('s-1', 4242, PATH_1) }));
		const watcher = hcSessionWatcher(scope);
		const seen: string[] = [];
		watcher.onSession((_paneId, session) => seen.push(session));
		expect(watcher.snapshot('t1')?.agentSession).toBe('s-1');

		// Ctrl-G hands the terminal to an editor: not Claude's foreground now.
		send('foreground', 't1', { name: 'vim', argv: ['vim'], cwd: CWD, pid: 5000 });
		expect(seen).toEqual(['']);
		send('foreground', 't1', { name: 'claude', argv: ['claude'], cwd: CWD, pid: 4242 });
		expect(seen).toEqual(['', 's-1']);

		// Claude exits: the label stays behind, its pid with nobody.
		send('status', 't1', { status: null, reported: true });
		send('foreground', 't1', { name: 'bash', argv: ['bash'], cwd: CWD, pid: 100 });
		expect(seen).toEqual(['', 's-1', '']);
		expect(watcher.unavailable?.('t1')).toBe(NATIVE_NO_CLAUDE_REASON);

		// A new Claude with the same stale label but another pid: still nothing.
		send('foreground', 't1', { name: 'claude', argv: ['claude'], cwd: CWD, pid: 6000 });
		expect(seen).toEqual(['', 's-1', '']);
		expect(watcher.unavailable?.('t1')).toBe(nativeForeignLabelReason(4242, 6000));
	});

	it('clears on a lost or finished terminal', () => {
		const { scope, send } = scopeWith(
			terminal('t1', { labels: label('s-1', 4242, PATH_1) }),
			terminal('t2', { labels: label('s-9', 4242, PATH_2) }),
		);
		const watcher = hcSessionWatcher(scope);
		const seen: string[] = [];
		watcher.onSession((paneId, session) => seen.push(`${paneId}=${session}`));
		send('lost', 't1', { reason: 'holder_lost', exit_code: null, signal: null, finished_ms: null });
		send('finished', 't2', { reason: 'exited', exit_code: 0, signal: null, finished_ms: 1 });
		expect(seen).toEqual(['t1=', 't2=']);
	});

	it('follows the label through /clear and resume, and says nothing for the same value', () => {
		const { scope, send } = scopeWith(terminal('t1', { labels: label('s-1', 4242, PATH_1) }));
		const watcher = hcSessionWatcher(scope);
		const seen: string[] = [];
		watcher.onSession((_paneId, session, path) => seen.push(`${session} ${path ?? ''}`));
		send('labels', 't1', { labels: label('s-2', 4242, PATH_2) });
		send('labels', 't1', { labels: label('s-2', 4242, PATH_2) });
		// Unrelated labels (herdr.seen) change nothing either.
		send('labels', 't1', { labels: { ...label('s-2', 4242, PATH_2), 'herdr.seen': '3' } });
		// A resume names the first session's file again.
		send('labels', 't1', { labels: label('s-1', 4242, PATH_1) });
		expect(seen).toEqual([`s-2 ${PATH_2}`, `s-1 ${PATH_1}`]);
	});

	it('maps hc’s status and blocked kinds, never reports trust, and reads error as a turn’s end', () => {
		const { scope, send } = scopeWith(terminal('t1', { labels: label('s-1', 4242, PATH_1) }));
		const watcher = hcSessionWatcher(scope);
		const seen: string[] = [];
		watcher.onStatus((_paneId, status, kind) => seen.push(kind ? `${status}:${kind}` : status));
		const status = (state: string, kind?: string): void =>
			send('status', 't1', { status: { state, app: 'claude-code', ...(kind ? { kind } : {}) }, records: {}, reported: true });

		status('working');
		status('blocked', 'permission');
		status('blocked', 'permission');
		status('blocked', 'question');
		status('blocked', 'auth');
		// Nothing hc sends is a trust prompt, and an unknown kind is no kind.
		status('blocked', 'trust');
		status('blocked', 'sudo');
		status('error');
		// Done, as a turn that ended is without `herdr.seen` (ADR-0005's mapping).
		expect(seen).toEqual(['working', 'blocked:permission', 'blocked:question', 'blocked:auth', 'blocked', 'done']);
		expect(watcher.snapshot('t1')?.blockKind).toBeUndefined();
		status('blocked', 'question');
		expect(watcher.snapshot('t1')).toMatchObject({ agentStatus: 'blocked', blockKind: 'question' });
	});

	it('passes Claude’s words for what it waits on while blocked, for the screen answer’s check (#166)', () => {
		const { scope, send } = scopeWith(terminal('t1', { labels: label('s-1', 4242, PATH_1) }));
		const watcher = hcSessionWatcher(scope);
		const status = (state: string, msg?: string): void =>
			send('status', 't1', { status: { state, app: 'claude-code', kind: 'permission', ...(msg ? { msg } : {}) }, records: {}, reported: true });
		status('blocked', 'approve Bash: touch one.txt');
		expect(watcher.snapshot('t1')?.blockMessage).toBe('approve Bash: touch one.txt');
		status('working', 'thinking');
		expect(watcher.snapshot('t1')?.blockMessage).toBeUndefined();
	});

	it('names the install command for a Claude without a label, and says when that changes', () => {
		const { scope, send } = scopeWith(terminal('t1'), terminal('t2', { foreground: { name: 'bash', argv: [], cwd: CWD, pid: 7 }, status: null }));
		const watcher = hcSessionWatcher(scope);
		expect(NATIVE_NO_LABEL_REASON).toContain(SESSION_HOOK_COMMAND_NAME);
		expect(SESSION_HOOK_COMMAND_NAME).toBe('Install or remove the Claude session hook');
		expect(watcher.unavailable?.('t1')).toBe(NATIVE_NO_LABEL_REASON);
		expect(watcher.unavailable?.('t2')).toBe(NATIVE_NO_CLAUDE_REASON);
		// A terminal nobody reported (not connected yet, or gone) is not refused.
		expect(watcher.unavailable?.('t99')).toBeNull();

		const moved: string[] = [];
		watcher.onAvailability?.((paneId) => moved.push(paneId));
		send('labels', 't1', { labels: label('s-1', 4242, PATH_1) });
		send('title', 't1', { title: 'busy' });
		expect(moved).toEqual(['t1']);
		expect(watcher.unavailable?.('t1')).toBeNull();
		// A fresh snapshot (a redial, or `missed`) re-reads every terminal.
		scope.reset(50, [terminal('t1')]);
		expect(moved.slice(1).sort()).toEqual(['t1', 't2']);
	});

	it('names another agent than Claude, and leaves a terminal with no agent as it was (#155)', () => {
		const CODEX = 'this pane runs Codex, and the native view reads only Claude';
		const codexForeground = { name: 'codex', argv: ['codex'], cwd: CWD, pid: 900 };
		const { scope, send } = scopeWith(
			// The Codex TUI as hc sees it: a native process named codex, no status app.
			terminal('t1', { foreground: codexForeground, status: null }),
			// Started by the plugin as Codex through a wrapper: only the label says so.
			terminal('t2', { foreground: { name: 'wrap', argv: ['wrap'], cwd: CWD, pid: 901 }, status: null, labels: { 'obsidian-herdr.agent': 'codex' } }),
			terminal('t3', { foreground: { name: 'bash', argv: ['bash'], cwd: CWD, pid: 7 }, status: null }),
		);
		const watcher = hcSessionWatcher(scope);
		expect(watcher.unavailable?.('t1')).toBe(CODEX);
		expect(watcher.unavailable?.('t2')).toBe(CODEX);
		expect(paneViewAvailability('native', { remote: false, kindReason: watcher.unavailable?.('t1') ?? null })).toEqual({
			available: false,
			reason: CODEX,
		});
		// No agent yet: the same answer as before #155.
		expect(watcher.unavailable?.('t3')).toBe(NATIVE_NO_CLAUDE_REASON);

		// Codex reporting itself by status app, and then Claude taking over.
		const moved: string[] = [];
		watcher.onAvailability?.((paneId) => moved.push(paneId));
		send('status', 't3', { status: { state: 'idle', app: 'codex' }, records: {}, reported: true });
		expect(watcher.unavailable?.('t3')).toBe(CODEX);
		send('status', 't1', { status: { state: 'idle', app: 'claude-code' }, records: {}, reported: true });
		send('foreground', 't1', { name: 'claude', argv: ['claude'], cwd: CWD, pid: 4242 });
		expect(watcher.unavailable?.('t1')).toBe(NATIVE_NO_LABEL_REASON);
		expect(moved).toEqual(['t3', 't1']);
	});

	it('marks a terminal read in a native view seen, under herdr-app’s rules', async () => {
		const { scope, send } = scopeWith(
			terminal('t1', { turn: 2, labels: { ...label('s-1', 4242, PATH_1), 'herdr.seen': '1' }, status: { state: 'done', app: 'claude-code' } }),
		);
		const writes: [string, number][] = [];
		const watcher = hcSessionWatcher(scope, {
			writeSeen: (address, turn) => {
				writes.push([address, turn]);
				return Promise.resolve();
			},
		});
		const view = {};
		// Nobody in front of it: nothing written.
		send('turn', 't1', { turn: 2 });
		expect(writes).toEqual([]);
		watcher.looking?.('t1', view, true);
		await settle();
		expect(writes).toEqual([['t1', 2]]);
		// Told again on every focus or resize: once per turn, not once per call.
		watcher.looking?.('t1', view, true);
		// Another client marks it unread while it stays on screen: not overruled.
		send('labels', 't1', { labels: { ...label('s-1', 4242, PATH_1), 'herdr.seen': '1' } });
		// The turn ends: status first, then turn. Decided on the turn.
		send('status', 't1', { status: { state: 'working', app: 'claude-code' }, reported: true });
		send('status', 't1', { status: { state: 'done', app: 'claude-code' }, reported: true });
		expect(writes).toHaveLength(1);
		send('turn', 't1', { turn: 3 });
		expect(writes).toEqual([['t1', 2], ['t1', 3]]);
		// Only to raise it: a label already at the turn is left alone.
		send('labels', 't1', { labels: { ...label('s-1', 4242, PATH_1), 'herdr.seen': '4' } });
		send('turn', 't1', { turn: 4 });
		expect(writes).toHaveLength(2);
		// A second view of the pane looking away does not end the first one's look.
		const other = {};
		watcher.looking?.('t1', other, true);
		watcher.looking?.('t1', other, false);
		send('turn', 't1', { turn: 5 });
		expect(writes.at(-1)).toEqual(['t1', 5]);
		// The last one looking away does.
		watcher.looking?.('t1', view, false);
		send('turn', 't1', { turn: 6 });
		expect(writes).toHaveLength(3);
	});

	it('says a rejected label belongs to another process, and never to install the hook', () => {
		// A wrapper that forks: the hook ran in Claude (pid 4300), the terminal's
		// foreground is the wrapper (pid 4242).
		const { scope, send } = scopeWith(
			terminal('t1', { labels: label('s-1', 4300, PATH_1), foreground: { name: 'claude-wrap', argv: ['claude-wrap'], cwd: CWD, pid: 4242 } }),
		);
		const watcher = hcSessionWatcher(scope);
		const reason = watcher.unavailable?.('t1') ?? '';
		expect(reason).toBe(nativeForeignLabelReason(4300, 4242));
		expect(reason).not.toBe(NATIVE_NO_LABEL_REASON);
		expect(reason).not.toContain(SESSION_HOOK_COMMAND_NAME);
		expect(reason).toContain('4300');
		expect(reason).toContain('4242');
		expect(reason).toContain('forks');
		// Foreground unknown (lost, or not polled yet): still not "install".
		send('lost', 't1', { reason: 'holder_lost', exit_code: null, signal: null, finished_ms: null });
		expect(watcher.unavailable?.('t1')).toBe(nativeForeignLabelReason(4300, null));
		// No label at all is the hook missing.
		send('labels', 't1', { labels: {} });
		expect(watcher.unavailable?.('t1')).toBe(NATIVE_NO_LABEL_REASON);
	});

	it('shares no seen without a writer', () => {
		const { scope } = scopeWith(terminal('t1'));
		expect('looking' in hcSessionWatcher(scope)).toBe(false);
	});

	it('has no snapshot for a terminal outside the vault’s scope', () => {
		const { scope } = scopeWith(terminal('t1', { cwd: '/srv', foreground: { name: 'claude', argv: [], cwd: '/srv', pid: 4242 }, labels: label('s-1', 4242, PATH_1) }));
		expect(hcSessionWatcher(scope).snapshot('t1')).toBeNull();
	});
});

/** A scope stand-in for the source: terminals and the ingest hook, by hand. */
function sourceScope(terminals: Partial<HcTerminal>[] = []) {
	const listeners = new Set<(address: string | null, type: string) => void>();
	const state = {
		terminals: terminals as HcTerminal[],
		emit: (address: string | null, type: string) => {
			for (const listener of [...listeners]) listener(address, type);
		},
		listeners,
	};
	return {
		state,
		scope: {
			terminals: () => state.terminals,
			onIngested: (listener: (address: string | null, type: string) => void) => {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
		},
	};
}

/** A reader over in-memory files with hc's semantics, counting calls. */
function filesReader(files: Map<string, string>, maxBytes?: number) {
	const calls: { offset: number; limit: number }[] = [];
	return {
		calls,
		reader: {
			request: <T,>(method: string, params: unknown): Promise<T> => {
				if (method !== 'file.read') return Promise.reject(new Error(method));
				const p = params as { offset: number; limit: number };
				calls.push({ offset: p.offset, limit: p.limit });
				try {
					return Promise.resolve(fileLines(files, params as Record<string, unknown>, maxBytes) as T);
				} catch (error) {
					// Shaped as the client would: an HcError with the core's kind.
					const rpc = error as RpcError;
					return Promise.reject(hcError(rpc.kind, rpc.message));
				}
			},
		},
	};
}

/** What `HcClient.request` rejects with, built the way the connection builds it. */
function hcError(kind: string, message: string): Error {
	return new HcError('file.read', { code: kind === 'invalid_params' ? -32602 : -32000, message, data: { kind } });
}

function line(n: number, pad = ''): string {
	return `{"type":"user","n":${n}${pad ? `,"pad":"${pad}"` : ''}}`;
}

describe('the herdr-core transcript source over file.read', () => {
	function openTail(
		files: Map<string, string>,
		options: { maxBytes?: number; pageLines?: number; terminals?: Partial<HcTerminal>[]; budgetBytes?: number; pollMs?: number } = {},
	) {
		const { timers, fire, delays } = manualTimers();
		const { reader, calls } = filesReader(files, options.maxBytes);
		const { scope, state } = sourceScope(options.terminals);
		const source = new HcTranscriptSource(reader, scope, { timers, pageLines: options.pageLines });
		const batches: { lines: string[]; restart: boolean }[] = [];
		const problems: (string | null)[] = [];
		const stream = source.open(PATH_1, (lines, restart) => batches.push({ lines, restart: restart === true }), {
			onProblem: (problem) => problems.push(problem),
			...(options.budgetBytes ? { budgetBytes: options.budgetBytes } : {}),
			...(options.pollMs ? { pollMs: options.pollMs } : {}),
		});
		const delivered = (): string[] => batches.flatMap((batch) => batch.lines);
		return { source, stream, batches, delivered, fire, delays, calls, state, problems };
	}

	it('delivers whole lines and holds a partial last line until its newline arrives', async () => {
		const files = new Map([[PATH_1, `${line(1)}\n${line(2)}\n{"type":"us`]]);
		const tail = openTail(files);
		await settle();
		expect(tail.delivered()).toEqual([line(1), line(2)]);
		files.set(PATH_1, `${line(1)}\n${line(2)}\n${line(3)}\n${line(4)}`);
		tail.fire(15_000);
		await settle();
		expect(tail.delivered()).toEqual([line(1), line(2), line(3)]);
		files.set(PATH_1, `${line(1)}\n${line(2)}\n${line(3)}\n${line(4)}\n`);
		tail.fire(15_000);
		await settle();
		expect(tail.delivered()).toEqual([line(1), line(2), line(3), line(4)]);
		expect(tail.batches.every((batch) => !batch.restart)).toBe(true);
		tail.stream.close();
	});

	it('pages a file larger than one answer, by offset and limit, each line once', async () => {
		const lines = Array.from({ length: 50 }, (_, i) => line(i + 1, 'x'.repeat(40)));
		const files = new Map([[PATH_1, `${lines.join('\n')}\n`]]);
		// A cap of about six lines per answer stands in for hc's 8 MB.
		const tail = openTail(files, { maxBytes: 400, pageLines: 1000 });
		await vi.waitFor(() => expect(tail.delivered()).toHaveLength(50));
		expect(tail.delivered()).toEqual(lines);
		expect(tail.calls.length).toBeGreaterThan(8);
		// And by the line limit alone.
		const byLimit = openTail(new Map([[PATH_1, `${lines.join('\n')}\n`]]), { pageLines: 7 });
		await vi.waitFor(() => expect(byLimit.delivered()).toHaveLength(50));
		expect(byLimit.delivered()).toEqual(lines);
		// Pages of 7; the only other reads are the one-line head checks.
		expect(byLimit.calls.every((call) => call.limit === 7 || call.limit === 1)).toBe(true);
		expect(byLimit.calls.filter((call) => call.limit === 7).length).toBeGreaterThanOrEqual(8);
		tail.stream.close();
		byLimit.stream.close();
	});

	it('waits for a file that is not there yet', async () => {
		const files = new Map<string, string>();
		const tail = openTail(files);
		await settle();
		expect(tail.batches).toEqual([]);
		files.set(PATH_1, `${line(1)}\n`);
		tail.fire(15_000);
		await settle();
		expect(tail.delivered()).toEqual([line(1)]);
		tail.stream.close();
	});

	it('reads a file followed on the side within its budget, at its own pace (#147)', async () => {
		const lines = Array.from({ length: 20 }, (_, i) => line(i + 1, 'x'.repeat(40)));
		const files = new Map([[PATH_1, `${lines.join('\n')}\n`]]);
		// Pages of three lines, and a budget of about five lines a look.
		const tail = openTail(files, { pageLines: 3, budgetBytes: 300, pollMs: 1000 });
		await settle();
		// Two pages, then the budget is spent: the rest waits for the next look.
		expect(tail.delivered()).toEqual(lines.slice(0, 6));
		// Its own poll, whatever any terminal says.
		expect(tail.delays()).toEqual([1000]);
		tail.fire(1000);
		await settle();
		// The anchor, read again to check the file, comes out of the page.
		expect(tail.delivered()).toEqual(lines.slice(0, 11));
		for (let look = 0; look < 3; look++) {
			tail.fire(1000);
			await settle();
		}
		expect(tail.delivered()).toEqual(lines);
		tail.stream.close();
	});

	it('restarts on a truncated file, including one truncated to nothing', async () => {
		const files = new Map([[PATH_1, `${line(1)}\n${line(2)}\n${line(3)}\n`]]);
		const tail = openTail(files);
		await settle();
		files.set(PATH_1, `${line(1)}\n`);
		tail.fire(15_000);
		await settle();
		expect(tail.batches.at(-1)).toEqual({ lines: [line(1)], restart: true });
		files.set(PATH_1, '');
		tail.fire(15_000);
		await settle();
		expect(tail.batches.at(-1)).toEqual({ lines: [], restart: true });
		files.set(PATH_1, `${line(7)}\n`);
		tail.fire(15_000);
		await settle();
		expect(tail.batches.at(-1)).toEqual({ lines: [line(7)], restart: false });
		tail.stream.close();
	});

	it('restarts on a file replaced by a longer one with another head', async () => {
		const files = new Map([[PATH_1, `${line(1)}\n${line(2)}\n`]]);
		const tail = openTail(files);
		await settle();
		// Same line 2, so only the head tells the files apart: a read from a
		// short anchor sends line 1 beside it once in 16 looks.
		files.set(PATH_1, `${line(9)}\n${line(2)}\n${line(3)}\n`);
		for (let look = 0; look < 16 && !tail.batches.some((batch) => batch.restart); look++) {
			tail.fire(15_000);
			await settle();
		}
		expect(tail.batches.at(-1)).toEqual({ lines: [line(9), line(2), line(3)], restart: true });
		tail.stream.close();
	});

	it('restarts on a file rewritten in place under the same head', async () => {
		const files = new Map([[PATH_1, `${line(1)}\n${line(2)}\n`]]);
		const tail = openTail(files);
		await settle();
		files.set(PATH_1, `${line(1)}\n${line(5)}\n${line(6)}\n`);
		tail.fire(15_000);
		await settle();
		expect(tail.batches.at(-1)).toEqual({ lines: [line(1), line(5), line(6)], restart: true });
		tail.stream.close();
	});

	it('skips a line hc cannot send and reads on past it', async () => {
		const big = line(2, 'y'.repeat(500));
		const files = new Map([[PATH_1, `${line(1)}\n${big}\n${line(3)}\n`]]);
		const tail = openTail(files, { maxBytes: 200 });
		await vi.waitFor(() => expect(tail.delivered()).toEqual([line(1), line(3)]));
		// Then nothing new: idle reads end without an error loop or a restart.
		files.set(PATH_1, `${line(1)}\n${big}\n${line(3)}\n${line(4)}\n`);
		tail.fire(15_000);
		await vi.waitFor(() => expect(tail.delivered()).toEqual([line(1), line(3), line(4)]));
		expect(tail.batches.some((batch) => batch.restart)).toBe(false);
		tail.stream.close();
	});

	it('counts a line it cannot send, and a blank one, as skipped, so lines delivered and skipped are the file’s', async () => {
		const big = line(2, 'y'.repeat(500));
		const files = new Map([[PATH_1, `${line(1)}\n${big}\n\n${line(4)}\n`]]);
		const { reader } = filesReader(files, 200);
		const { scope } = sourceScope();
		const source = new HcTranscriptSource(reader, scope, { timers: manualTimers().timers });
		let counted = 0;
		const delivered: string[] = [];
		const stream = source.open(PATH_1, (lines, _restart, _tail, skipped) => {
			counted += lines.length + (skipped ?? 0);
			delivered.push(...lines);
		});
		await vi.waitFor(() => expect(delivered).toEqual([line(1), line(4)]));
		expect(counted).toBe(4);
		stream.close();
	});

	it('says why when hc refuses even line 1, and clears it once the file reads', async () => {
		// Line 1 over the cap (8 MB in hc): the probe that tells refusals apart
		// is refused too, so nothing can be read, and the view must not stay
		// silently empty.
		const big = line(1, 'y'.repeat(500));
		const files = new Map([[PATH_1, `${big}\n${line(2)}\n`]]);
		const tail = openTail(files, { maxBytes: 200 });
		await vi.waitFor(() => expect(tail.problems).toEqual([HC_TRANSCRIPT_UNREADABLE]));
		expect(tail.delivered()).toEqual([]);
		expect(HC_TRANSCRIPT_UNREADABLE).toContain('64 MB');
		expect(HC_TRANSCRIPT_UNREADABLE).toContain('8 MB');
		// Said once, not on every poll.
		tail.fire(15_000);
		await settle();
		expect(tail.problems).toEqual([HC_TRANSCRIPT_UNREADABLE]);
		// The file is readable again: the reason goes, the lines come.
		files.set(PATH_1, `${line(1)}\n${line(2)}\n`);
		tail.fire(15_000);
		await vi.waitFor(() => expect(tail.delivered()).toEqual([line(1), line(2)]));
		expect(tail.problems).toEqual([HC_TRANSCRIPT_UNREADABLE, null]);
		tail.stream.close();
	});

	it('is kicked by its own terminal’s status and turn and by a snapshot, and polls faster while working', async () => {
		const files = new Map([[PATH_1, `${line(1)}\n`]]);
		const mine = { address: 't1', labels: label('s-1', 4242, PATH_1), status: { state: 'idle', app: 'claude-code' }, reported: true };
		const other = { address: 't2', labels: label('s-2', 4243, PATH_2), status: { state: 'idle', app: 'claude-code' }, reported: true };
		const tail = openTail(files, { terminals: [mine, other] });
		await settle();
		expect(tail.delays()).toEqual([15_000]);
		const reads = (): number => tail.calls.length;
		const before = reads();

		files.set(PATH_1, `${line(1)}\n${line(2)}\n`);
		tail.state.emit('t2', 'status');
		tail.state.emit('t1', 'labels');
		expect(tail.delays()).toEqual([15_000]);
		tail.state.emit('t1', 'status');
		tail.state.emit('t1', 'turn');
		// One debounced read now, one more a moment later.
		expect(tail.delays()).toEqual([50, 1000, 15_000]);
		tail.fire(50);
		await settle();
		expect(tail.delivered()).toEqual([line(1), line(2)]);
		tail.fire(1000);
		await settle();
		expect(reads()).toBeGreaterThan(before + 1);

		files.set(PATH_1, `${line(1)}\n${line(2)}\n${line(3)}\n`);
		tail.state.emit(null, 'snapshot');
		tail.fire(50);
		await settle();
		expect(tail.delivered()).toEqual([line(1), line(2), line(3)]);

		// Working: the next poll is the fast one.
		(mine as { status: { state: string } }).status.state = 'working';
		tail.fire(15_000);
		await settle();
		expect(tail.delays()).toContain(500);
		tail.stream.close();
		expect(tail.delays()).toEqual([]);
		expect(tail.state.listeners.size).toBe(0);
	});

	it('reads a report whole, page by page, and null for a file that is not there', async () => {
		const lines = Array.from({ length: 20 }, (_, i) => line(i + 1));
		const files = new Map([[PATH_2, `${lines.join('\n')}\n`]]);
		const { reader, calls } = filesReader(files);
		const source = new HcTranscriptSource(reader, sourceScope().scope, { pageLines: 6 });
		expect(await source.read(PATH_2)).toBe(`${lines.join('\n')}\n`);
		expect(calls.map((call) => call.offset)).toEqual([1, 7, 13, 19]);
		expect(await source.read('/nope')).toBeNull();
		files.set('/empty', '');
		expect(await source.read('/empty')).toBe('');
	});
});

describe('the herdr-core transcript source: newest lines first, and paused', () => {
	function openNearEnd(
		files: Map<string, string>,
		options: { maxBytes?: number; tailBytes?: number; tailPageLines?: number; reader?: ReturnType<typeof filesReader>['reader'] } = {},
	) {
		const { timers, fire, delays } = manualTimers();
		const counted = filesReader(files, options.maxBytes);
		const reader = options.reader ?? counted.reader;
		const { scope, state } = sourceScope();
		const source = new HcTranscriptSource(reader, scope, {
			timers,
			tailBytes: options.tailBytes ?? 2000,
			tailPageLines: options.tailPageLines ?? 8,
		});
		const batches: { lines: string[]; restart: boolean; skipped: number }[] = [];
		const stream = source.open(
			PATH_1,
			(lines, restart, _tail, skipped) => batches.push({ lines, restart: restart === true, skipped: skipped ?? 0 }),
			{ startNearEnd: true },
		);
		const delivered = (): string[] => batches.flatMap((batch) => batch.lines);
		return { stream, batches, delivered, fire, delays, calls: counted.calls, state };
	}

	const padded = (n: number): string => line(n, 'x'.repeat(80));
	const file = (count: number, at = 1): string =>
		`${Array.from({ length: count }, (_, i) => padded(at + i)).join('\n')}\n`;

	it('reads line 1, then pages back from the end until it holds enough, and says what it skipped', async () => {
		const files = new Map([[PATH_1, file(1000)]]);
		const tail = openNearEnd(files);
		await vi.waitFor(() => expect(tail.batches).toHaveLength(1));
		// A first page of 8, then one sized from its 110 characters a line
		// to pass 2000 with a margin: 13 lines, 21 in all, and the look ends
		// there, at the line count the newest answer gave.
		expect(tail.calls).toEqual([
			{ offset: 1, limit: 1 },
			{ offset: 993, limit: 8 },
			{ offset: 980, limit: 13 },
		]);
		expect(tail.batches[0]?.skipped).toBe(979);
		expect(tail.batches[0]?.restart).toBe(false);
		expect(tail.delivered()).toEqual(Array.from({ length: 21 }, (_, i) => padded(980 + i)));

		// From there it follows the file as any tail does.
		files.set(PATH_1, file(1001));
		tail.fire(15_000);
		await settle();
		expect(tail.batches.at(-1)).toEqual({ lines: [padded(1001)], restart: false, skipped: 0 });
		tail.stream.close();
	});

	it('reads a short file from its start, and one it pages back through to line 2 whole', async () => {
		const short = openNearEnd(new Map([[PATH_1, file(5)]]));
		await vi.waitFor(() => expect(short.delivered()).toHaveLength(5));
		expect(short.batches.every((batch) => batch.skipped === 0)).toBe(true);
		short.stream.close();

		const whole = openNearEnd(new Map([[PATH_1, file(20)]]), { tailBytes: 1_000_000 });
		await vi.waitFor(() => expect(whole.delivered()).toHaveLength(20));
		expect(whole.delivered()).toEqual(Array.from({ length: 20 }, (_, i) => padded(i + 1)));
		expect(whole.batches[0]?.skipped).toBe(0);
		whole.stream.close();
	});

	it('starts over from line 1 when the file is replaced under what it read', async () => {
		const files = new Map([[PATH_1, file(100)]]);
		const tail = openNearEnd(files);
		await vi.waitFor(() => expect(tail.batches).toHaveLength(1));
		files.set(PATH_1, file(3, 500));
		tail.fire(15_000);
		await vi.waitFor(() => expect(tail.batches.at(-1)?.restart).toBe(true));
		expect(tail.batches.at(-1)?.lines).toEqual([padded(500), padded(501), padded(502)]);
		expect(tail.batches.at(-1)?.skipped).toBe(0);
		tail.stream.close();
	});

	it('keeps a page hc cut short at its cap, and reads on from it', async () => {
		const files = new Map([[PATH_1, file(100)]]);
		// About four lines an answer: the first page back is cut.
		const tail = openNearEnd(files, { maxBytes: 450 });
		await vi.waitFor(() => expect(tail.delivered().at(-1)).toBe(padded(100)));
		expect(tail.batches[0]?.skipped).toBe(92);
		expect(tail.delivered()).toEqual(Array.from({ length: 8 }, (_, i) => padded(93 + i)));
		tail.stream.close();
	});

	it('tries the end again on the next look when the connection gave no answer', async () => {
		const files = new Map([[PATH_1, file(100)]]);
		const counted = filesReader(files);
		let down = true;
		const reader = {
			request: <T,>(method: string, params: unknown): Promise<T> =>
				down ? Promise.reject(new Error('not connected')) : counted.reader.request<T>(method, params),
		};
		const tail = openNearEnd(files, { reader });
		await settle();
		expect(tail.batches).toEqual([]);
		down = false;
		tail.fire(15_000);
		await vi.waitFor(() => expect(tail.batches).toHaveLength(1));
		expect(tail.batches[0]?.skipped).toBeGreaterThan(0);
		tail.stream.close();
	});

	it('polls nothing while paused, and reads at once on resume', async () => {
		const files = new Map([[PATH_1, file(3)]]);
		const tail = openNearEnd(files);
		await vi.waitFor(() => expect(tail.delivered()).toHaveLength(3));
		tail.stream.pause?.();
		expect(tail.delays()).toEqual([]);
		files.set(PATH_1, file(4));
		// A kick while paused reads nothing either.
		tail.state.emit(null, 'snapshot');
		expect(tail.delays()).toEqual([]);
		const calls = tail.calls.length;
		await settle();
		expect(tail.calls.length).toBe(calls);

		tail.stream.resume?.();
		await vi.waitFor(() => expect(tail.delivered()).toHaveLength(4));
		expect(tail.delays()).toEqual([15_000]);
		tail.stream.close();
	});
});

const ASHER: RuntimeConfig = {
	...newRuntime('herdr-core', 'ssh', [], () => 0.5),
	host: 'asher',
	remoteVaultPath: '/root/vault',
};
const LOCAL_HC: RuntimeConfig = { ...newRuntime('herdr-core', 'local', [], () => 0.25), binary: '/opt/hc' };

function transcript(prompt: string, answer: string, uuid: string): string {
	return [
		`{"type":"user","message":{"role":"user","content":${JSON.stringify(prompt)}},"uuid":"${uuid}"}`,
		`{"type":"assistant","message":{"id":"m-${uuid}","role":"assistant","content":[{"type":"text","text":${JSON.stringify(answer)}}]},"uuid":"a-${uuid}"}`,
		'',
	].join('\n');
}

/** A herdr-core kind connected over a fake `ssh … hc connect`, with files on the "remote". */
async function connected(runtime: RuntimeConfig, terminals: unknown[], files: Map<string, string>) {
	const { timers, fire } = manualTimers();
	const { spawn, cores } = fakeSpawner((core) => {
		core.handlers.set('events.subscribe', () => ({ seq: 10, channel: 1, terminals }));
		core.handlers.set('doc.get', () => ({ value: { spaces: [] }, version: 1 }));
		core.handlers.set('file.read', (params) => fileLines(files, params));
		core.handlers.set('terminal.send', () => ({ turn: 1, status: 'working', started: true }));
		core.handlers.set('terminal.keys', () => ({ turn: 1, status: 'blocked' }));
	});
	const kind = createHerdrCoreKind({
		extraPath: () => '',
		spawnEnv: () => ({}),
		vaultPath: () => '/home/lasse/hvelv',
		vaultName: () => 'hvelv',
		onMismatch: () => undefined,
		currentScope: () => null,
		spawn,
		timers,
	});
	const driver = kind.connection;
	if (!driver) throw new Error('driver');
	const coordinator = new ConnectionCoordinator({
		endpoint: () => endpointOf(runtime),
		driver: () => driver,
		notice: () => undefined,
		errorChanged: () => undefined,
		onReplaced: () => undefined,
		onPrimed: () => undefined,
	});
	await coordinator.connect();
	await settle();
	await settle();
	const connection = coordinator.current as unknown as Connection<HcClient, HcScope>;
	const core = cores[0] as FakeCore;
	let seq = 10;
	const event = (type: string, address: string, data: unknown): void => {
		core.write(core.eventFrames(1, [{ method: 'event', params: { seq: ++seq, type, terminal: address, data } }]));
	};
	return { kind: kind as unknown as RuntimeKindAdapter, connection, core, event, fire, coordinator };
}

describe('herdr-core’s native adapter and gate', () => {
	it('has the capability and reads transcripts locally or over the connection', async () => {
		expect(HERDR_CORE_CAPABILITIES.nativeView).toBe(true);
		const { kind, connection, coordinator } = await connected(ASHER, [], new Map());
		const native = kind.native;
		if (!native) throw new Error('native');
		const remote = endpointOf(ASHER);
		const local = endpointOf(LOCAL_HC);
		expect(native.transcriptAccess(local)).toBe('local');
		expect(native.transcriptAccess(remote)).toBe('rpc');
		expect(native.transcripts(local, null)).toBeInstanceOf(LocalTranscriptSource);
		// Nothing to read an SSH runtime's files through without its connection.
		expect(native.transcripts(remote, null)).toBeNull();
		const source = native.transcripts(remote, connection);
		expect(source).toBeInstanceOf(HcTranscriptSource);
		// One per connection, so a model never reopens for a source that did not change.
		expect(native.transcripts(remote, connection)).toBe(source);
		expect(native.watcher(connection)).toBe(native.watcher(connection));
		// The `/` list follows the same rule (#98): this machine's files for a
		// local runtime, the remote's over its connection, the built-ins only
		// without one, and never this machine's for a remote.
		expect(native.commandCatalog?.(local, null, 'claude')).toBeNull();
		expect(native.commandCatalog?.(remote, null, 'claude')).toBe(BUILTIN_CATALOG_SOURCE);
		const catalog = native.commandCatalog?.(remote, connection, 'claude');
		expect(catalog).toBeInstanceOf(HcCommandCatalog);
		expect(native.commandCatalog?.(remote, connection, 'claude')).toBe(catalog);
		// The reader over the connection is Claude's (ADR-0010): never Codex's.
		// A Codex pane's list is its managed agent's, from its own App Server,
		// local or not; a pane that is no managed agent's has none.
		const other = native.commandCatalog?.(remote, connection, 'codex');
		expect(other).not.toBeInstanceOf(HcCommandCatalog);
		expect(other?.catalog('/srv', 't1')).toEqual([]);
		expect(native.commandCatalog?.(local, connection, 'codex')?.catalog('/srv', 't1')).toEqual([]);
		expect(native.commandCatalog?.(local, null, 'codex')?.catalog('/srv', 't1')).toEqual([]);
		expect(paneViewAvailability('native', nativeViewBlock(kind, remote)).available).toBe(true);
		expect(paneViewAvailability('native', nativeViewBlock(kind, local)).available).toBe(true);
		coordinator.dispose();
	});

	it('writes a native view’s herdr.seen over the runtime’s own connection', async () => {
		const { kind, connection, core, coordinator } = await connected(
			ASHER,
			[terminal('t1', { turn: 3, labels: label('s-1', 4242, PATH_1), status: { state: 'done', app: 'claude-code' } })],
			new Map(),
		);
		core.handlers.set('terminal.label', () => ({}));
		const watcher = kind.native?.watcher(connection);
		watcher?.looking?.('t1', {}, true);
		await settle();
		expect(core.calls.filter((call) => call.method === 'terminal.label').map((call) => call.params)).toEqual([
			{ terminal: 't1', labels: { 'herdr.seen': '3' } },
		]);
		coordinator.dispose();
	});

	it('shows a label-less terminal as a terminal, with the install command as the reason', async () => {
		const { kind, connection, event, coordinator } = await connected(ASHER, [terminal('t1')], new Map());
		const watcher = kind.native?.watcher(connection);
		const reason = watcher?.unavailable?.('t1') ?? null;
		expect(paneViewAvailability('native', { remote: false, kindReason: reason })).toEqual({
			available: false,
			reason: NATIVE_NO_LABEL_REASON,
		});
		event('labels', 't1', { labels: label('s-1', 4242, PATH_1) });
		expect(watcher?.unavailable?.('t1')).toBeNull();
		coordinator.dispose();
	});
});

describe('a native session model on an SSH herdr-core runtime, over a fake hc connect', () => {
	it('picks up the session, renders the remote transcript, follows /clear and sends prompts and keys', async () => {
		const files = new Map([[PATH_1, transcript('First question', 'First answer.', 'u1')]]);
		const rig = await connected(ASHER, [terminal('t1', { labels: label('s-1', 4242, PATH_1) })], files);
		const native = rig.kind.native;
		if (!native) throw new Error('native');
		const endpoint = endpointOf(ASHER);
		const registry = new SessionModelRegistry({
			watcher: (id) => (id === endpoint.id ? native.watcher(rig.connection) : null),
			source: (id) => (id === endpoint.id ? native.transcripts(endpoint, rig.connection) : null),
		});
		const handle = registry.acquire(endpoint.id, 't1');
		const model = handle.model;
		expect(model.agentSession).toBe('s-1');
		expect(model.path).toBe(PATH_1);
		await vi.waitFor(() => expect(model.loaded).toBe(true));
		expect(model.state.turns).toHaveLength(1);
		expect(rig.core.calls.filter((call) => call.method === 'file.read')[0]?.params).toMatchObject({ path: PATH_1, offset: 1 });

		// Claude answers a second prompt; its status and turn kick the read.
		files.set(PATH_1, `${files.get(PATH_1) ?? ''}${transcript('Second', 'Second answer.', 'u2')}`);
		rig.event('status', 't1', { status: { state: 'done', app: 'claude-code' }, records: {}, reported: true });
		rig.event('turn', 't1', { turn: 1, state: 'done' });
		rig.fire(50);
		await vi.waitFor(() => expect(model.state.turns).toHaveLength(2));

		// /clear: the hook writes the next session, and the model moves to it.
		files.set(PATH_2, transcript('After the clear', 'A clean slate.', 'u3'));
		const resets: boolean[] = [];
		model.on((change) => resets.push(change.reset));
		rig.event('labels', 't1', { labels: label('s-2', 4242, PATH_2) });
		expect(model.agentSession).toBe('s-2');
		expect(resets[0]).toBe(true);
		await vi.waitFor(() => expect(model.state.turns).toHaveLength(1));
		expect(JSON.stringify(model.state.turns[0])).toContain('After the clear');

		// A permission block carries hc's kind; never trust.
		rig.event('status', 't1', { status: { state: 'blocked', kind: 'permission', app: 'claude-code' }, records: {}, reported: true });
		expect(model.agentStatus).toBe('blocked');
		expect(model.blockKind).toBe('permission');

		// Prompts and keys go through hc's senders on this runtime's client.
		const client = () => rig.connection.client;
		await hcPromptSender(client).send('t1', '/compact');
		await hcKeySender(client).sendKeys('t1', ['Down', 'Enter']);
		expect(rig.core.calls.find((call) => call.method === 'terminal.send')?.params).toEqual({ terminal: 't1', text: '/compact' });
		expect(rig.core.calls.find((call) => call.method === 'terminal.keys')?.params).toEqual({ terminal: 't1', keys: ['down', 'enter'] });

		// Claude exits: the session clears and the view empties.
		rig.event('foreground', 't1', { name: 'bash', argv: ['bash'], cwd: CWD, pid: 100 });
		expect(model.agentSession).toBe('');
		expect(model.path).toBeNull();
		handle.release();
		rig.coordinator.dispose();
	});

	it('reads a background subagent’s report through the same connection', async () => {
		const output = '/tmp/claude-0/-root-vault-notes/s-1/tasks/a1f2.output';
		const notification = [
			'<task-notification>',
			'<task-id>a1f2</task-id>',
			'<tool-use-id>toolu_a1</tool-use-id>',
			`<output-file>${output}</output-file>`,
			'<status>completed</status>',
			'</task-notification>',
		].join('\n');
		const launched = [
			'{"type":"user","message":{"role":"user","content":"Start the long job"},"uuid":"u1"}',
			'{"type":"assistant","message":{"id":"m1","role":"assistant","content":[{"type":"tool_use","id":"toolu_a1","name":"Agent","input":{"description":"Check the styles"}}]},"uuid":"a1"}',
			`{"type":"queue-operation","operation":"enqueue","content":${JSON.stringify(notification)}}`,
			`{"type":"user","message":{"role":"user","content":${JSON.stringify(notification)}},"uuid":"u2"}`,
			'',
		].join('\n');
		const subagent = [
			'{"type":"user","message":{"role":"user","content":"Check the styles"}}',
			'{"type":"assistant","message":{"id":"s2","role":"assistant","content":[{"type":"text","text":"The styles are **fine**."}]}}',
			'',
		].join('\n');
		const files = new Map([
			[PATH_1, launched],
			[output, subagent],
		]);
		const rig = await connected(ASHER, [terminal('t1', { labels: label('s-1', 4242, PATH_1) })], files);
		const native = rig.kind.native;
		if (!native) throw new Error('native');
		const endpoint = endpointOf(ASHER);
		const registry = new SessionModelRegistry({
			watcher: () => native.watcher(rig.connection),
			source: () => native.transcripts(endpoint, rig.connection),
		});
		const handle = registry.acquire(endpoint.id, 't1');
		const report = (): string | null => {
			for (const turn of handle.model.state.turns) {
				for (const entry of turn.entries) {
					const tool = entry as { kind: string; report?: string | null };
					if (tool.kind === 'tool') return tool.report ?? null;
				}
			}
			return null;
		};
		await vi.waitFor(() => expect(report()).toBe('The styles are **fine**.'));
		expect(rig.core.calls.some((call) => call.method === 'file.read' && call.params.path === output)).toBe(true);
		handle.release();
		rig.coordinator.dispose();
	});

	it('keeps what it showed and closes the remote tail when another runtime becomes the connected one', async () => {
		const files = new Map([[PATH_1, transcript('First question', 'First answer.', 'u1')]]);
		const rig = await connected(ASHER, [terminal('t1', { labels: label('s-1', 4242, PATH_1) })], files);
		const native = rig.kind.native;
		if (!native) throw new Error('native');
		const endpoint = endpointOf(ASHER);
		let current = true;
		const registry = new SessionModelRegistry({
			watcher: () => (current ? native.watcher(rig.connection) : null),
			source: () => native.transcripts(endpoint, current ? rig.connection : null),
		});
		const handle = registry.acquire(endpoint.id, 't1');
		await vi.waitFor(() => expect(handle.model.state.turns).toHaveLength(1));
		current = false;
		registry.rebind();
		expect(handle.model.connected).toBe(false);
		expect(handle.model.agentStatus).toBe('unknown');
		expect(handle.model.state.turns).toHaveLength(1);
		const reads = rig.core.calls.filter((call) => call.method === 'file.read').length;
		files.set(PATH_1, `${files.get(PATH_1) ?? ''}${transcript('Second', 'Second answer.', 'u2')}`);
		rig.event('status', 't1', { status: { state: 'done', app: 'claude-code' }, records: {}, reported: true });
		rig.fire(50);
		rig.fire(15_000);
		await settle();
		expect(rig.core.calls.filter((call) => call.method === 'file.read').length).toBe(reads);
		// Back on its runtime: a fresh source reads the file again.
		current = true;
		registry.rebind();
		await vi.waitFor(() => expect(handle.model.state.turns).toHaveLength(2));
		handle.release();
		rig.coordinator.dispose();
	});
});

describe('the herdr-core session watcher: a glance (#167 review)', () => {
	it('says what runs now: Claude in the foreground before its session, nothing once a shell is back', () => {
		// Claude at its trust prompt: no status yet, no label.
		const { scope, send } = scopeWith(terminal('t1', { status: null, reported: false }));
		const watcher = hcSessionWatcher(scope);
		expect(watcher.glance?.('t1')).toEqual({
			paneId: 't1',
			cwd: CWD,
			agent: 'claude',
			agentSession: '',
			agentStatus: 'unknown',
		});
		// Claude exits to the shell; the status hc kept still names it.
		send('status', 't1', { status: { state: 'idle', app: 'claude-code' }, reported: true });
		send('foreground', 't1', { name: 'bash', argv: ['bash'], cwd: CWD, pid: 100 });
		expect(watcher.glance?.('t1')).toMatchObject({ agent: null, agentSession: '' });
		expect(watcher.glance?.('t9')).toBeNull();
	});
});
