/**
 * A controlled Claude agent's process on herdr-core (ADR-0021,
 * `src/claude/hcStreamChild.ts`): one attach on the runtime's terminal link,
 * the paint skipped, lines cleaned, writes newline-led, the stop order, and
 * what happens when the link drops or the program is lost, against a fake
 * `hc connect` and hand-fired timers.
 */

import { describe, expect, it } from 'vitest';
import { ClaudeProcess } from '../src/claude/process';
import { encodeLine, userMessage, type StreamEvent } from '../src/claude/protocol';
import {
	HcStreamChild,
	hcStreamSpawn,
	NOT_THE_AGENT,
	TAIL_LINES,
	WRAPPER_REPORT_MS,
	type StreamResync,
} from '../src/claude/hcStreamChild';
import { decodeCredit, FrameKind } from '../src/hc/frames';
import { HcTerminalLink } from '../src/hc/terminalLink';
import { FakeCore, fakeSpawner, manualTimers, RpcError, settle } from './fixtures/fakeHc';

const ESC = '\x1b';
const ST = `${ESC}\\`;
const STATUS = `${ESC}]7501;state=idle:app=claude-code${ST}`;

/**
 * A paint as hc 0.1.23 writes it (`viewers.rs`, `paint_state`): CAN, modes,
 * the screen's rows, the cursor, the end marker, then the status records.
 */
function paint(rows: string[], cursor: { row: number; col: number }, status = STATUS): string {
	return (
		`\x18${ESC}[!p${ESC}[?2004l${ESC}[H${ESC}[2J${ESC}[9G${ESC}H${ESC}[H` +
		rows.join('\r\n') +
		`${ESC}[${cursor.row};${cursor.col}H${ESC}[0m${ESC}[?9001l${status}`
	);
}

const EMPTY_PAINT = paint([], { row: 1, col: 1 });

interface Rig {
	/** Paints for the next attaches, each as the frames it comes in; an empty one by default. */
	paints: string[][];
	/** Errors for the next attaches instead of a channel. */
	attachErrors: RpcError[];
	/** The attach channel of the latest attach, per core. */
	channels: Map<FakeCore, number>;
	readText: string;
	record: Record<string, unknown>;
	/** Whether the attach takes AUTOMATIC_INPUT (hc 0.1.18 and newer do). */
	automaticInput: boolean;
}

function setup(options: { run?: boolean } = {}) {
	const rig: Rig = {
		paints: [],
		attachErrors: [],
		channels: new Map(),
		readText: '',
		automaticInput: false,
		record: { address: 't5', name: 'oh-test-sj', state: 'live', cols: 200, rows: 120, labels: {} },
	};
	const { spawn, cores } = fakeSpawner((core) => {
		let channel = 0;
		core.handlers.set('terminal.run', () => ({ ...rig.record }));
		core.handlers.set('terminal.attach', (_params, c, id) => {
			const error = rig.attachErrors.shift();
			if (error) throw error;
			channel++;
			rig.channels.set(core, channel);
			const reply = c.rpcFrame({
				jsonrpc: '2.0',
				id,
				result: { channel, automatic_input: rig.automaticInput, resize_notifications: false, terminal: { ...rig.record } },
			});
			const frames = (rig.paints.shift() ?? [EMPTY_PAINT]).map((bytes) => c.frame(channel, FrameKind.Data, bytes));
			return Buffer.concat([reply, ...frames]);
		});
		core.handlers.set('terminal.kill', (_params, c, id) =>
			Buffer.concat([
				c.rpcFrame({ jsonrpc: '2.0', id, result: { ...rig.record, state: 'finished' } }),
				c.frame(rig.channels.get(core) ?? 0, FrameKind.Close, JSON.stringify({ reason: 'killed', signal: 1 })),
			]),
		);
		core.handlers.set('terminal.read', () => ({ text: rig.readText, complete: true, how: 'history' }));
		core.handlers.set('terminal.get', () => ({ ...rig.record }));
	});
	const { timers, fire, pending } = manualTimers();
	const link = new HcTerminalLink({ argv: ['hc', 'connect'], spawn, timers });
	const resyncs: StreamResync[] = [];
	const child = new HcStreamChild({
		link,
		terminal: options.run ? 'oh-test-sj' : 't5',
		run: options.run ? { argv: ['sh', '-c', 'wrapper'], cwd: '/vault', labels: { 'gjetr.stream': '1' }, keep: true } : undefined,
		timers,
		onResync: (reason) => resyncs.push(reason),
	});
	const out: string[] = [];
	const err: string[] = [];
	const exits: [number | null, string | null][] = [];
	const errors: string[] = [];
	child.stdout.on('data', (chunk) => out.push(Buffer.from(chunk).toString('utf8')));
	child.stderr.on('data', (chunk) => err.push(Buffer.from(chunk).toString('utf8')));
	child.on('exit', (code, signal) => exits.push([code, signal]));
	child.on('error', (error) => errors.push(error.message));
	const core = (n = 0): FakeCore => cores[n] as FakeCore;
	const channel = (n = 0): number => rig.channels.get(core(n)) ?? 0;
	/** Live bytes from the program on the latest attach of core `n`. */
	const live = (text: string, n = 0): void => core(n).write(core(n).frame(channel(n), FrameKind.Data, text));
	/** What the child wrote to the program on core `n`. */
	const written = (n = 0): string[] =>
		core(n)
			.sent(channel(n), FrameKind.Data)
			.map((frame) => frame.payload.toString('utf8'));
	return { rig, link, child, cores, core, channel, live, written, out, err, exits, errors, resyncs, fire, pending };
}

async function settled(): Promise<void> {
	for (let i = 0; i < 4; i++) await settle();
}

describe('the hc stream child', () => {
	it('starts the wrapper with terminal.run and attaches to its address, unpainted and not as an observer', async () => {
		const t = setup({ run: true });
		await settled();
		const calls = t.core().calls.map((call) => call.method);
		expect(calls).toEqual(['hello', 'terminal.run', 'terminal.attach']);
		expect(t.core().calls[1]?.params).toEqual({
			argv: ['sh', '-c', 'wrapper'],
			cwd: '/vault',
			labels: { 'gjetr.stream': '1' },
			keep: true,
			name: 'oh-test-sj',
		});
		const attach = t.core().calls[2]?.params ?? {};
		expect(attach).toMatchObject({ terminal: 't5', cols: 200, rows: 120, history: 0, resumed: true });
		expect(attach.observe).toBeUndefined();
		expect(t.child.address).toBe('t5');
		expect(t.out).toEqual([]);
	});

	it('skips the paint, whole JSON rows on it included, and reads the live lines after it', async () => {
		const t = setup();
		const old = '{"type":"result","subtype":"success"}';
		t.rig.paints.push([paint([old, '{"type":"system","subtype":"init"}'], { row: 3, col: 1 }) + '{"type":"a"}\r\n']);
		await settled();
		t.live(`${ESC}]7501;state=working:app=claude-code${ST}{"type":"stream_event","n":1}\r\n{"type":"str`);
		t.live('eam_event","n":2}\r\n');
		expect(t.out).toEqual(['{"type":"a"}\n', '{"type":"stream_event","n":1}\n', '{"type":"stream_event","n":2}\n']);
	});

	it('finds the end of a paint that comes in several frames, the marker cut in two', async () => {
		const t = setup();
		const whole = paint(['{"type":"result","subtype":"success"}', '{"type":"x"}'], { row: 3, col: 1 });
		const cut = whole.indexOf('?9001') + 2;
		t.rig.paints.push([whole.slice(0, 10), whole.slice(10, cut), whole.slice(cut) + '{"type":"live"}\r\n']);
		await settled();
		expect(t.out).toEqual(['{"type":"live"}\n']);
	});

	it('drops the rest of a line the paint cut in the middle', async () => {
		const t = setup();
		t.rig.paints.push([paint(['{"type":"x"}', '{"type":"stream_event","ev'], { row: 2, col: 26 })]);
		await settled();
		t.live('ent":{}}\r\n{"type":"next"}\r\n');
		expect(t.out).toEqual(['{"type":"next"}\n']);
	});

	it("sends lines that are not JSON to stderr, where an exit's reason is read", async () => {
		const t = setup();
		await settled();
		t.live(`${ESC}[31mError: not logged in${ESC}[0m\r\n\r\n{"type":"result"}\r\n`);
		expect(t.err).toEqual(['Error: not logged in\n']);
		expect(t.out).toEqual(['{"type":"result"}\n']);
	});

	it('credits every byte it read, the paint and frames read before the attach reply too', async () => {
		const t = setup();
		t.rig.paints.push([EMPTY_PAINT.slice(0, 20), EMPTY_PAINT.slice(20)]);
		await settled();
		t.live('{"type":"a"}\r\n');
		const credited = t
			.core()
			.sent(t.channel(), FrameKind.Credit)
			.reduce((sum, frame) => sum + (decodeCredit(frame.payload) ?? 0), 0);
		expect(credited).toBe(Buffer.byteLength(EMPTY_PAINT) + Buffer.byteLength('{"type":"a"}\r\n'));
	});

	it('writes each encoded line as one frame with a newline in front, queued until attached', async () => {
		const t = setup();
		const first = encodeLine(userMessage('one'));
		t.child.stdin.write(first);
		await settled();
		const second = encodeLine(userMessage('two'));
		t.child.stdin.write(second);
		expect(t.written()).toEqual([`\n${first}`, `\n${second}`]);
	});

	it('writes as automatic input where the core takes it, which hc does not count as typing', async () => {
		const t = setup();
		t.rig.automaticInput = true;
		await settled();
		const line = encodeLine(userMessage('one'));
		t.child.stdin.write(line);
		expect(t.written()).toEqual([]);
		const sent = t
			.core()
			.sent(t.channel(), FrameKind.AutomaticInput)
			.map((frame) => frame.payload.toString('utf8'));
		expect(sent).toEqual([`\n${line}`]);
	});

	it("holds writes until the attach shows the wrapper's status report", async () => {
		const t = setup();
		// Just restarted: hc cleared the record, the reporter has not written yet.
		t.rig.paints.push([paint([], { row: 1, col: 1 }, '')]);
		await settled();
		const line = encodeLine(userMessage('one'));
		t.child.stdin.write(line);
		expect(t.written()).toEqual([]);
		t.live(`${ESC}]7501;state=idle:app=claude`);
		expect(t.written()).toEqual([]);
		t.live(`-code${ST}`);
		expect(t.written()).toEqual([`\n${line}`]);
		expect(t.fire(WRAPPER_REPORT_MS)).toBe(0);
	});

	it("exits without writing a thing when a shell took the agent's place", async () => {
		const t = setup();
		t.rig.paints.push([paint(['lasse@oma ~ $ '], { row: 1, col: 15 }, '')]);
		await settled();
		t.child.stdin.write(encodeLine(userMessage('$(touch pwned)')));
		t.live(`${ESC}]7501;state=idle:app=other${ST}${ESC}]0;title\x07`);
		expect(t.fire(WRAPPER_REPORT_MS)).toBe(1);
		expect(t.written()).toEqual([]);
		expect(t.exits).toEqual([[null, null]]);
		expect(t.err).toEqual([`${NOT_THE_AGENT}\n`]);
		expect(t.core().calls.map((call) => call.method)).not.toContain('terminal.kill');
	});

	it('refuses anything that is not one encoded line', async () => {
		const t = setup();
		await settled();
		for (const chunk of ['hello\n', '{"a":1}', '{"a":1}\n{"b":2}\n', '\n{"a":1}\n', '[1]\n']) {
			expect(() => t.child.stdin.write(chunk)).toThrow(/one encoded line/);
		}
		expect(t.written()).toEqual([]);
	});

	it('reads the tail through terminal.read, whole JSON lines only', async () => {
		const t = setup();
		await settled();
		t.rig.readText = [
			'":"cut off at the front"}',
			'{"type":"system","subtype":"init"}',
			'',
			'Error: something',
			'{"type":"control_request","request_id":"r1","request":{"subtype":"can_use_tool"}}   ',
			'{"type":"stream_ev',
		].join('\n');
		const tail = await t.child.readTail();
		expect(tail).toEqual({
			lines: [
				'{"type":"system","subtype":"init"}',
				'{"type":"control_request","request_id":"r1","request":{"subtype":"can_use_tool"}}',
			],
			complete: true,
		});
		expect(t.core().calls.at(-1)).toEqual({ method: 'terminal.read', params: { terminal: 't5', lines: TAIL_LINES } });
	});

	it('comes back after the link drops, resumed, with queued writes, and says lines may be missed', async () => {
		const t = setup();
		await settled();
		t.core(0).exit(255);
		expect(t.exits).toEqual([]);
		const line = encodeLine(userMessage('while away'));
		t.child.stdin.write(line);
		expect(t.fire(0)).toBe(1);
		await settled();
		expect(t.cores).toHaveLength(2);
		expect(t.core(1).calls.find((call) => call.method === 'terminal.attach')?.params).toMatchObject({
			terminal: 't5',
			resumed: true,
		});
		expect(t.resyncs).toEqual(['reattached']);
		expect(t.written(1)).toEqual([`\n${line}`]);
		t.live('{"type":"again"}\r\n', 1);
		expect(t.out).toEqual(['{"type":"again"}\n']);
	});

	it('waits out a lost program that hc restarts, and attaches again once it runs', async () => {
		const t = setup();
		await settled();
		t.rig.attachErrors.push(new RpcError('unavailable', 't5 is being restored'));
		t.core().write(t.core().frame(t.channel(), FrameKind.Close, JSON.stringify({ reason: 'signaled', signal: 15 })));
		expect(t.exits).toEqual([]);
		expect(t.fire(1000)).toBe(1);
		await settled();
		expect(t.resyncs).toEqual([]);
		expect(t.fire(2000)).toBe(1);
		await settled();
		expect(t.resyncs).toEqual(['reattached']);
		expect(t.core().calls.filter((call) => call.method === 'terminal.attach')).toHaveLength(3);
		expect(t.exits).toEqual([]);
	});

	it('repaints are skipped too, and said', async () => {
		const t = setup();
		await settled();
		t.live('{"type":"a"}\r\n');
		t.live(paint(['{"type":"a"}'], { row: 2, col: 1 }) + '{"type":"b"}\r\n');
		expect(t.out).toEqual(['{"type":"a"}\n', '{"type":"b"}\n']);
		expect(t.resyncs).toEqual(['repaint']);
	});

	it('exits when the program does, with its code', async () => {
		const t = setup();
		await settled();
		t.core().write(t.core().frame(t.channel(), FrameKind.Close, JSON.stringify({ reason: 'exited', exit_code: 1 })));
		expect(t.exits).toEqual([[1, null]]);
		expect(t.link.holders).toBe(0);
	});

	it('exits with the record of a terminal that finished while nobody was attached', async () => {
		const t = setup();
		t.rig.attachErrors.push(new RpcError('finished', 't5 has finished'));
		t.rig.record = { ...t.rig.record, state: 'finished', exit_code: 0, signal: null };
		await settled();
		expect(t.exits).toEqual([[0, null]]);
	});

	it('fails to start when the terminal is not there', async () => {
		const t = setup();
		t.rig.attachErrors.push(new RpcError('not_found', 'no terminal t5'));
		await settled();
		expect(t.errors).toEqual(['no terminal t5']);
		expect(t.exits).toEqual([]);
	});

	it('kills the terminal for end and kill, and reports the exit from its close', async () => {
		const t = setup();
		await settled();
		t.child.stdin.end();
		await settled();
		expect(t.core().calls.filter((call) => call.method === 'terminal.kill')).toEqual([
			{ method: 'terminal.kill', params: { terminal: 't5' } },
		]);
		expect(t.exits).toEqual([[null, 'signal 1']]);
		expect(t.child.kill()).toBe(false);
	});

	it('lets go without stopping anything', async () => {
		const t = setup();
		await settled();
		expect(t.link.holders).toBe(1);
		t.child.detach();
		expect(t.core().sent(t.channel(), FrameKind.Close)).toHaveLength(1);
		expect(t.link.holders).toBe(0);
		expect(t.core().calls.map((call) => call.method)).not.toContain('terminal.kill');
		expect(t.exits).toEqual([]);
	});
});

describe('ClaudeProcess over the hc stream child', () => {
	function run() {
		const { spawn, cores } = fakeSpawner((core) => {
			let channel = 0;
			core.handlers.set('terminal.run', () => ({ address: 't9', name: 'oh-test-cp' }));
			core.handlers.set('terminal.attach', (_params, c, id) => {
				channel++;
				return Buffer.concat([
					c.rpcFrame({ jsonrpc: '2.0', id, result: { channel, terminal: { address: 't9' } } }),
					c.frame(channel, FrameKind.Data, EMPTY_PAINT),
				]);
			});
			core.handlers.set('terminal.kill', (_params, c, id) =>
				Buffer.concat([
					c.rpcFrame({ jsonrpc: '2.0', id, result: {} }),
					c.frame(channel, FrameKind.Close, JSON.stringify({ reason: 'killed' })),
				]),
			);
		});
		const { timers, fire } = manualTimers();
		const link = new HcTerminalLink({ argv: ['hc', 'connect'], spawn, timers });
		const events: StreamEvent[] = [];
		const exits: { stopping: boolean; error: string }[] = [];
		const process = new ClaudeProcess({
			argv: ['sh', '-c', 'eval "$1"', 'gjetr-claude'],
			cwd: '/vault',
			env: {},
			spawn: hcStreamSpawn({ link, name: 'oh-test-cp', timers, run: { keep: true } }),
			timers,
			onEvent: (event) => events.push(event),
			onExit: (info) => exits.push(info),
		});
		process.start();
		const core = (): FakeCore => cores[0] as FakeCore;
		const live = (text: string): void => core().write(core().frame(1, FrameKind.Data, text));
		const written = (): unknown[] =>
			core()
				.sent(1, FrameKind.Data)
				.map((frame) => JSON.parse(frame.payload.toString('utf8')) as unknown);
		return { process, events, exits, core, live, written, fire };
	}

	it('runs the argv it is given, reads events and writes messages', async () => {
		const t = run();
		await settled();
		expect(t.core().calls[1]).toEqual({
			method: 'terminal.run',
			params: { keep: true, argv: ['sh', '-c', 'eval "$1"', 'gjetr-claude'], cwd: '/vault', name: 'oh-test-cp' },
		});
		t.live('{"type":"system","subtype":"init","session_id":"s1","cwd":"/vault"}\r\n');
		expect(t.events[0]).toMatchObject({ type: 'init', sessionId: 's1' });
		t.process.send(userMessage('hi'));
		expect(t.written()).toEqual([{ type: 'user', message: { role: 'user', content: 'hi' } }]);
	});

	it('stops with the interrupt request, then terminal.kill, and hears the exit as its own', async () => {
		const t = run();
		await settled();
		const stopped = t.process.stop({ busy: true, pending: [] });
		await settled();
		expect(t.written()).toEqual([{ type: 'control_request', request_id: 'oh-interrupt-1', request: { subtype: 'interrupt' } }]);
		expect(t.core().calls.map((call) => call.method)).not.toContain('terminal.kill');
		t.live('{"type":"result","subtype":"error_during_execution","is_error":true}\r\n');
		await settled();
		expect(t.core().calls.map((call) => call.method)).toContain('terminal.kill');
		await settled();
		await stopped;
		expect(t.exits).toEqual([{ code: null, signal: null, stopping: true, error: 'exited with code unknown' }]);
	});
});
