/**
 * The native view's controller for a controlled Claude agent on herdr-core
 * (ADR-0021, `src/claude/controlledAgent.ts`), against a fake child: the
 * ledger rebuilt from the tail, the first answer winning, no auto-deny,
 * per-client request ids, detach without stop, and stop as interrupt then
 * kill.
 */

import { describe, expect, it } from 'vitest';
import { ControlledClaude, NOT_ATTACHED, REQUEST_GONE, StreamLedger, type ControlledChange } from '../src/claude/controlledAgent';
import { CONTROL_DETACHED, ClaudeProcess, type ClaudeChild } from '../src/claude/process';
import { parseStreamLine } from '../src/claude/protocol';
import { FakeControlledChild as FakeChild } from './fixtures/fakeControlledChild';
import { manualTimers, settle } from './fixtures/fakeHc';

const SESSION = '11111111-2222-4333-8444-555555555555';
const CLEARED = '66666666-7777-4888-8999-aaaaaaaaaaaa';

function init(session = SESSION, model = 'claude-haiku-5-5'): string {
	return JSON.stringify({ type: 'system', subtype: 'init', session_id: session, cwd: '/vault', permissionMode: 'default', model });
}

function canUse(id: string, tool: string, toolUseId: string, input: Record<string, unknown> = { file_path: '/vault/a.md' }): string {
	return JSON.stringify({
		type: 'control_request',
		request_id: id,
		request: { subtype: 'can_use_tool', tool_name: tool, input, tool_use_id: toolUseId, permission_suggestions: [] },
	});
}

function toolResult(toolUseId: string): string {
	return JSON.stringify({
		type: 'user',
		message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'ok' }] },
	});
}

function result(session = SESSION): string {
	return JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: session, result: 'pong' });
}

/** The wrapper's own lines (`src/claude/streamWrapper.ts`). */
function answered(id: string): string {
	return JSON.stringify({ type: 'gjetr_wrapper', event: 'answered', request_id: id });
}

function wrapperStart(session: string): string {
	return JSON.stringify({ type: 'gjetr_wrapper', event: 'start', session_id: session });
}

function partial(): string {
	return JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta' } });
}

function setup() {
	const { timers, fire } = manualTimers();
	let child: FakeChild | null = null;
	const changes: ControlledChange[] = [];
	const agent = new ControlledClaude({
		attach: (onResync) => {
			child = new FakeChild(onResync);
			return child;
		},
		timers,
		requestPrefix: 'oh-abc123',
		settings: null,
		onChange: (change) => changes.push(change),
	});
	agent.start();
	const fake = (): FakeChild => {
		if (!child) throw new Error('not attached');
		return child;
	};
	return { agent, fake, changes, fire };
}

describe('the stream ledger', () => {
	const fold = (lines: string[]): StreamLedger => {
		const ledger = new StreamLedger();
		for (const line of lines) {
			const event = parseStreamLine(line);
			if (event) ledger.apply(event);
		}
		return ledger;
	};

	it('keeps a request whose call has not ended, and drops one whose tool result came', () => {
		const ledger = fold([init(), canUse('r1', 'Write', 'tu1'), canUse('r2', 'Bash', 'tu2'), toolResult('tu1')]);
		expect([...ledger.pending.keys()]).toEqual(['r2']);
		expect(ledger.sessionId).toBe(SESSION);
		expect(ledger.info.model?.id).toBe('claude-haiku-5-5');
	});

	it('drops what a cancel withdrew, and everything when the turn ended or a new one began', () => {
		expect([...fold([canUse('r1', 'Write', 'tu1'), JSON.stringify({ type: 'control_cancel_request', request_id: 'r1' })]).pending.keys()]).toEqual([]);
		expect([...fold([canUse('r1', 'Write', 'tu1'), result()]).pending.keys()]).toEqual([]);
		expect([...fold([canUse('r1', 'Write', 'tu1'), init(CLEARED)]).pending.keys()]).toEqual([]);
		expect(fold([init(), result(CLEARED)]).sessionId).toBe(CLEARED);
	});

	it("drops a request the wrapper says was answered, while its tool still runs, and keeps its sibling", () => {
		const ledger = fold([init(), canUse('r1', 'Bash', 'tu1'), canUse('r2', 'Bash', 'tu2'), answered('r1')]);
		expect([...ledger.pending.keys()]).toEqual(['r2']);
	});

	it('keeps the newest session name the stream said', () => {
		const titled = (title: string): string => JSON.stringify({ type: 'system', subtype: 'session_title_changed', title, session_id: SESSION });
		expect(fold([init()]).title).toBe('');
		expect(fold([init(), titled('First'), titled('Second')]).title).toBe('Second');
		// `/clear`: the new session has no name until it is given one.
		expect(fold([init(), titled('First'), init(CLEARED)]).title).toBe('');
		expect(fold([init(), titled('First'), init(CLEARED), titled('Third')]).title).toBe('Third');
		expect(fold([init(), titled('First'), wrapperStart(SESSION)]).title).toBe('First');
	});

	it('drops what a process before left waiting when the wrapper starts again, on the session it names', () => {
		const ledger = fold([init(), canUse('r1', 'Write', 'tu1'), wrapperStart(CLEARED)]);
		expect([...ledger.pending.keys()]).toEqual([]);
		expect(ledger.sessionId).toBe(CLEARED);
		expect(fold([init(), wrapperStart('not-a-session')]).sessionId).toBe(SESSION);
	});
});

describe('a controlled Claude agent', () => {
	it('reads the tail on attach for the request that waited before it came', async () => {
		const t = setup();
		expect(t.fake().reads).toHaveLength(1);
		await t.fake().tail([init(), partial(), canUse('r1', 'Write', 'tu1')]);
		expect(t.agent.request).toMatchObject({ id: 'r1', kind: 'permission', toolName: 'Write' });
		expect(t.agent.sessionId).toBe(SESSION);
		expect(t.agent.info.model?.id).toBe('claude-haiku-5-5');
		expect(t.changes).toEqual(expect.arrayContaining(['request', 'session', 'info']));
		// The paint is never read: the child skips it, and nothing was written.
		expect(t.fake().written).toEqual([]);
	});

	it('answers a card with control_response and keeps it answered whatever a stale tail says', async () => {
		const t = setup();
		await t.fake().tail([canUse('r1', 'Write', 'tu1')]);
		const card = t.agent.request;
		t.agent.respond('r1', { type: 'allow' });
		expect(t.fake().sent()).toEqual([
			{
				type: 'control_response',
				response: { subtype: 'success', request_id: 'r1', response: { behavior: 'allow', updatedInput: { file_path: '/vault/a.md' } } },
			},
		]);
		expect(t.agent.request).toBeNull();
		expect(card?.id).toBe('r1');
		// A resync before Claude moved on: the tail still ends in the request.
		t.fake().resync();
		await t.fake().tail([canUse('r1', 'Write', 'tu1')]);
		expect(t.agent.request).toBeNull();
		expect(() => t.agent.respond('r1', { type: 'deny' })).toThrow(REQUEST_GONE);
	});

	it('clears the card when another client answered first: the call it asked for ended', async () => {
		const t = setup();
		await t.fake().tail([]);
		t.fake().line(canUse('r1', 'Write', 'tu1'));
		t.fake().line(canUse('r2', 'Bash', 'tu2'));
		expect(t.agent.request?.id).toBe('r1');
		// Another client allowed the Write; Claude ran it. The Bash still waits.
		t.fake().line(toolResult('tu1'));
		expect(t.agent.request?.id).toBe('r2');
		t.fake().line(result());
		expect(t.agent.request).toBeNull();
		expect(t.fake().written).toEqual([]);
	});

	it("clears the card as soon as the wrapper passes another client's answer on, and after a reload during the tool", async () => {
		const t = setup();
		await t.fake().tail([init()]);
		t.fake().line(canUse('r1', 'Bash', 'tu1'));
		expect(t.agent.request?.id).toBe('r1');
		t.fake().line(answered('r1'));
		expect(t.agent.request).toBeNull();
		// Another Obsidian reloads while the tool runs: the tail ends in the answer, not the request.
		const later = setup();
		await later.fake().tail([init(), canUse('r1', 'Bash', 'tu1'), answered('r1')]);
		expect(later.agent.request).toBeNull();
	});

	it('shows no card for a request the process before a resume left in the scrollback', async () => {
		const t = setup();
		await t.fake().tail([init(), canUse('r1', 'Bash', 'tu1'), wrapperStart(SESSION)]);
		expect(t.agent.request).toBeNull();
		expect(t.agent.sessionId).toBe(SESSION);
	});

	it('denies nothing by itself: an undeclared control request is left to another client, and detaching answers nothing', async () => {
		const t = setup();
		await t.fake().tail([canUse('r1', 'Write', 'tu1')]);
		t.fake().line(JSON.stringify({ type: 'control_request', request_id: 'h1', request: { subtype: 'hook_callback' } }));
		t.agent.detach();
		expect(t.fake().written).toEqual([]);
		expect(t.fake().detached).toBe(true);
		expect(t.fake().ended).toBe(false);
		expect(t.changes.at(-1)).toBe('ended');
		expect(t.agent.alive).toBe(false);
		expect(() => t.agent.prompt('hello')).toThrow(NOT_ATTACHED);
	});

	it("names its control requests with its own prefix, and settles only on its own answers", async () => {
		const t = setup();
		await t.fake().tail([]);
		const setting = t.agent.changeSetting({ setting: 'mode', mode: 'manual' });
		const request = t.fake().sent()[0] as { request_id: string; request: Record<string, unknown> };
		expect(request.request_id).toMatch(/^oh-abc123-mode-\d+$/);
		// `manual` is what starts it; `set_permission_mode` calls it `default`.
		expect(request.request).toEqual({ subtype: 'set_permission_mode', mode: 'default' });
		let settled = false;
		void setting.then(() => (settled = true));
		// Another client's request of the same shape, answered: not ours.
		t.fake().line(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: 'oh-zzz999-mode-1', response: { mode: 'plan' } } }));
		await settle();
		expect(settled).toBe(false);
		t.fake().line(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: request.request_id, response: { mode: 'default' } } }));
		await setting;
		expect(t.agent.info.permissionMode).toBe('default');
	});

	it('records an effort Claude answered bare, and refuses one it does not have', async () => {
		const t = setup();
		await t.fake().tail([]);
		await expect(t.agent.changeSetting({ setting: 'effort', effort: 'enormous' })).rejects.toThrow(/no effort level/);
		const setting = t.agent.changeSetting({ setting: 'effort', effort: 'high' });
		const id = (t.fake().sent()[0] as { request_id: string }).request_id;
		t.fake().line(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: id } }));
		await setting;
		expect(t.agent.info.effort).toBe('high');
	});

	it('prompts as a user message and interrupts with the control request', async () => {
		const t = setup();
		await t.fake().tail([]);
		t.agent.prompt('ping');
		t.agent.interrupt();
		const [prompt, interrupt] = t.fake().sent();
		expect(prompt).toEqual({ type: 'user', message: { role: 'user', content: 'ping' } });
		expect(interrupt).toMatchObject({ type: 'control_request', request: { subtype: 'interrupt' } });
		expect((interrupt as { request_id: string }).request_id).toMatch(/^oh-abc123-interrupt-/);
	});

	it('reads the tail again when hc says it left blocked, applying what came live meanwhile', async () => {
		const t = setup();
		await t.fake().tail([canUse('r1', 'Write', 'tu1')]);
		t.agent.statusLeftBlocked();
		expect(t.fake().reads).toHaveLength(1);
		// While the read is out a new request comes live; the read predates it.
		t.fake().line(toolResult('tu1'));
		t.fake().line(canUse('r2', 'Bash', 'tu2'));
		await t.fake().tail([canUse('r1', 'Write', 'tu1')]);
		expect(t.agent.request?.id).toBe('r2');
		// Nothing held: nothing to read.
		t.fake().line(result());
		t.agent.statusLeftBlocked();
		expect(t.fake().reads).toHaveLength(0);
	});

	it('keeps an unchanged request the same card across a tail read', async () => {
		const t = setup();
		await t.fake().tail([canUse('r1', 'Write', 'tu1')]);
		const card = t.agent.request;
		t.fake().resync();
		await t.fake().tail([partial(), canUse('r1', 'Write', 'tu1')]);
		expect(t.agent.request).toBe(card);
	});

	it('stops with the interrupt request, then ends the terminal, denying nothing', async () => {
		const t = setup();
		await t.fake().tail([canUse('r1', 'Write', 'tu1')]);
		const stopping = t.agent.stop();
		await settle();
		expect(t.fake().sent()).toEqual([expect.objectContaining({ type: 'control_request', request: { subtype: 'interrupt' } })]);
		t.fake().line(result());
		await settle();
		expect(t.fake().ended).toBe(true);
		t.fake().exit();
		await stopping;
		expect(t.changes.at(-1)).toBe('ended');
	});

	it('ends when its terminal does', async () => {
		const t = setup();
		await t.fake().tail([canUse('r1', 'Write', 'tu1')]);
		t.fake().exit();
		expect(t.agent.alive).toBe(false);
		expect(t.agent.request).toBeNull();
		expect(t.changes.at(-1)).toBe('ended');
	});
});

describe('detaching a Claude process', () => {
	it('lets go without an exit, and rejects what waited for an answer', async () => {
		const { timers } = manualTimers();
		let child: FakeChild | null = null;
		const exits: unknown[] = [];
		const process = new ClaudeProcess({
			argv: [],
			cwd: '',
			env: {},
			spawn: () => (child = new FakeChild(() => undefined)),
			timers,
			onEvent: () => undefined,
			onExit: (info) => exits.push(info),
		});
		process.start();
		const usage = process.contextUsage();
		expect(process.detach()).toBe(true);
		await expect(usage).rejects.toThrow(CONTROL_DETACHED);
		expect((child as FakeChild | null)?.detached).toBe(true);
		expect(exits).toEqual([]);
		expect(process.alive).toBe(false);
	});

	it('does nothing for a child it cannot let go of', () => {
		const { timers } = manualTimers();
		const plain: ClaudeChild = {
			stdin: { write: () => true, end: () => undefined, on: () => undefined },
			stdout: { on: () => undefined },
			stderr: { on: () => undefined },
			on: () => undefined,
			kill: () => true,
		};
		const process = new ClaudeProcess({ argv: ['claude'], cwd: '', env: {}, spawn: () => plain, timers, onEvent: () => undefined, onExit: () => undefined });
		process.start();
		expect(process.detach()).toBe(false);
		expect(process.alive).toBe(true);
	});
});
