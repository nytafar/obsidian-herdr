/**
 * "Open in terminal" waits for the control attach (spec 0.12.0, §10.1, step
 * 2): the tab's terminal lifecycle (`PaneTerminal`) over the real herdr-core
 * terminal session, on a fake core whose attach answers when the test says.
 * `openInTerminalSteps` (`tests/terminalView.test.ts`) takes the focus only
 * once `whenWritable` says a keystroke reaches the program, and goes back to
 * the card when it says why not; this asks what `whenWritable` says, and
 * whether a keystroke typed while the attach is under way arrives.
 */

import { describe, expect, it, vi } from 'vitest';
import { PaneTerminal, type PaneTerminalHost, type PaneTerminalScheduler } from '../src/views/paneTerminal';
import { HcTerminalSession } from '../src/hc/terminalSession';
import { FrameKind } from '../src/hc/frames';
import type { TerminalRenderer } from '../src/views/renderer/TerminalRenderer';
import { endpointOf } from '../src/connection';
import { defaultLocalRuntime } from '../src/runtimes';
import { fakeSpawner, HELLO_RESULT, manualTimers, settle, type FakeCore } from './fixtures/fakeHc';

const RECORD = { address: 't7', name: 'gjetr-codex-00000001-t', state: 'live', cols: 80, rows: 24, status: { state: 'idle' }, turn: 2, labels: {} };

/** What the renderer's keyboard hands the lifecycle: the user typing. */
let typeKey: (data: string) => void = () => {};

function renderer(): TerminalRenderer {
	const none = () => () => {};
	return {
		mount: () => Promise.resolve(),
		write: () => {},
		resize: () => {},
		fit: () => ({ cols: 80, rows: 24, cellWidthPx: 8, cellHeightPx: 16 }),
		onData: (callback: (data: string) => void) => {
			typeKey = callback;
			return () => {};
		},
		onResize: none,
		onReply: none,
		onKeyEvent: none,
		onWheelEvent: none,
		focus: () => {},
		canUpdateThemeInPlace: () => false,
		refreshTheme: () => {},
		applyCursor: () => {},
		snapshotLines: () => [],
		dispose: () => {},
	};
}

function rig() {
	// The core answers the plain `hello` at once and holds every framed call for the test.
	const { spawn, cores } = fakeSpawner((core) => {
		core.handlers.set('hello', (_params, c) => {
			c.manual = true;
			return HELLO_RESULT;
		});
	});
	const { timers } = manualTimers();
	const scheduled = new Map<number, () => void>();
	let next = 1;
	const scheduler: PaneTerminalScheduler = {
		requestAnimationFrame: () => 0,
		cancelAnimationFrame: () => {},
		setTimeout: (callback) => {
			const handle = next++;
			scheduled.set(handle, callback);
			return handle;
		},
		clearTimeout: (handle) => void scheduled.delete(handle),
	};
	const host: PaneTerminalHost = {
		rendererOptions: () => ({ engine: 'ghostty-web', theme: 'obsidian' }),
		cursorOptions: () => ({ cursorStyle: 'block', cursorBlink: false }),
		endpointFor: () => endpointOf(defaultLocalRuntime()),
		perfEnabled: () => false,
		onStatus: () => {},
		onStarted: () => {},
		onRendererError: () => {},
		onIdentityChanged: () => {},
	};
	const sessions: HcTerminalSession[] = [];
	const terminal = new PaneTerminal({
		identity: { paneId: 't7', mode: 'control', endpointId: 'local' },
		host,
		scheduler,
		createSession: (options) => {
			const session = new HcTerminalSession({ ...options, argv: ['hc', 'connect'], spawn, timers, now: () => 0 });
			sessions.push(session);
			return session;
		},
		createRenderer: () => renderer(),
		macOS: false,
	});
	const core = (): FakeCore => {
		const found = cores.at(-1);
		if (!found) throw new Error('no core');
		return found;
	};
	const typed = (): string[] =>
		core()
			.sent(1, FrameKind.Data)
			.map((frame) => frame.payload.toString());
	return { terminal, core, typed, scheduled, sessions };
}

async function attachHeld(): Promise<ReturnType<typeof rig> & { attachId: number }> {
	const r = rig();
	await r.terminal.attach({ empty: vi.fn() } as unknown as HTMLElement);
	for (let i = 0; i < 6; i++) await settle();
	return { ...r, attachId: r.core().lastId('terminal.attach') };
}

describe('"Open in terminal" waits for the control attach (spec 0.12.0, §10.1)', () => {
	it('is writable only once the attach answered, and a keystroke typed meanwhile reaches the program', async () => {
		const { terminal, core, typed, attachId } = await attachHeld();
		let answer: string | null | undefined;
		void terminal.whenWritable().then((reason) => (answer = reason));
		await settle();
		expect(answer).toBeUndefined();
		// The user's first keystroke, while the stream is not there yet.
		typeKey('y');
		const c = core();
		c.write(
			Buffer.concat([
				c.rpcFrame({ jsonrpc: '2.0', id: attachId, result: { channel: 1, automatic_input: true, resize_notifications: false, terminal: RECORD } }),
				c.frame(1, FrameKind.Data, 'paint'),
			]),
		);
		for (let i = 0; i < 4; i++) await settle();
		expect(answer).toBeNull();
		expect(typed()).toEqual(['y']);
		await terminal.detach();
	});

	it('says why when the attach is refused, so the card stays', async () => {
		const { terminal, core, typed, attachId } = await attachHeld();
		let answer: string | null | undefined;
		void terminal.whenWritable().then((reason) => (answer = reason));
		typeKey('y');
		const c = core();
		c.write(c.rpcFrame({ jsonrpc: '2.0', id: attachId, error: { code: -32000, message: 'no such terminal', data: { kind: 'not_found' } } }));
		for (let i = 0; i < 4; i++) await settle();
		expect(answer).toBe('terminal t7 not found');
		expect(typed()).toEqual([]);
		await terminal.detach();
	});

	it('gives up after its wait, and a detached terminal is never writable', async () => {
		const { terminal, scheduled } = await attachHeld();
		let answer: string | null | undefined;
		void terminal.whenWritable().then((reason) => (answer = reason));
		for (const callback of [...scheduled.values()]) callback();
		await settle();
		expect(answer).toBe('the terminal did not answer in time');
		await terminal.detach();
		expect(await terminal.whenWritable()).toBe('the terminal is not shown');
	});
});
