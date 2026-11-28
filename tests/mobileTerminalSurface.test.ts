/**
 * The terminal on mobile (ADR-0012): the desktop lifecycle over an attach
 * session per tab, dialling the relay, with the phone's ways of coming back.
 *
 * The session and the renderer are fakes; the lifecycle (`PaneTerminal`) is
 * the real one, so what is pinned here is the wiring: which session is
 * started, against which relay URL, and when the surface attaches again.
 */
import { describe, expect, it } from 'vitest';
import type { TerminalSessionEventMap, TerminalStartOptions } from '../src/bridge/terminalSession';
import type { MobileConnection } from '../src/mobile/connection';
import type { SessionSurfaceContext } from '../src/mobile/sessionView';
import {
	HIDDEN_GRACE_MS,
	MobileTerminalSurface,
	RESUME_REATTACH_MS,
	mobileStatus,
	type SurfaceWindow,
	type TerminalSurfaceDeps,
} from '../src/mobile/terminalSurface';
import type { PaneSession } from '../src/views/paneTerminal';
import type { FitResult, RendererOptions, TerminalRenderer } from '../src/views/renderer/TerminalRenderer';
import { Component } from './fixtures/obsidian';
import { hostEl, type FakeElement } from './fixtures/dom';

type Listener = (...args: unknown[]) => void;

class FakeSession implements PaneSession {
	readonly listeners = new Map<string, Listener[]>();
	readonly inputs: string[] = [];
	started = false;
	disposed = false;
	size: { cols: number; rows: number };

	constructor(
		readonly options: TerminalStartOptions,
		readonly url: string,
	) {
		this.size = { cols: options.cols, rows: options.rows };
	}

	get mode(): 'control' | 'observe' {
		return this.options.mode;
	}

	on<K extends keyof TerminalSessionEventMap>(event: K, listener: (...args: TerminalSessionEventMap[K]) => void): this {
		const list = this.listeners.get(event) ?? [];
		list.push(listener as Listener);
		this.listeners.set(event, list);
		return this;
	}

	emit<K extends keyof TerminalSessionEventMap>(event: K, ...args: TerminalSessionEventMap[K]): void {
		for (const listener of this.listeners.get(event) ?? []) listener(...args);
	}

	start(): this {
		this.started = true;
		return this;
	}

	input(data: string | Uint8Array): boolean {
		this.inputs.push(typeof data === 'string' ? data : new TextDecoder().decode(data));
		return true;
	}

	resize(cols: number, rows: number): boolean {
		this.size = { cols, rows };
		return true;
	}

	scroll(): boolean {
		return false;
	}

	dispose(): Promise<void> {
		this.disposed = true;
		return Promise.resolve();
	}
}

class FakeRenderer implements TerminalRenderer {
	readonly written: Uint8Array[] = [];
	disposed = false;
	constructor(readonly options: RendererOptions) {}
	mount(): Promise<void> {
		return Promise.resolve();
	}
	write(bytes: Uint8Array): void {
		this.written.push(bytes);
	}
	resize(): void {}
	fit(): FitResult {
		return { cols: 40, rows: 20, cellWidthPx: 8, cellHeightPx: 16 };
	}
	onData(): () => void {
		return () => undefined;
	}
	onResize(): () => void {
		return () => undefined;
	}
	focus(): void {}
	dispose(): void {
		this.disposed = true;
	}
}

function fakeWindow(): SurfaceWindow & {
	visibility: string;
	fire(type: string): void;
	runTimers(): void;
	runFrames(): void;
	timerCount(): number;
} {
	const docListeners = new Map<string, (() => void)[]>();
	let timers = new Map<number, () => void>();
	let frames = new Map<number, () => void>();
	let next = 1;
	const win = {
		visibility: 'visible',
		document: {
			get visibilityState(): string {
				return win.visibility;
			},
			addEventListener(type: string, listener: () => void): void {
				docListeners.set(type, [...(docListeners.get(type) ?? []), listener]);
			},
			removeEventListener(type: string, listener: () => void): void {
				docListeners.set(
					type,
					(docListeners.get(type) ?? []).filter((entry) => entry !== listener),
				);
			},
		},
		setTimeout(callback: () => void): number {
			timers.set(next, callback);
			return next++;
		},
		clearTimeout(handle: number): void {
			timers.delete(handle);
		},
		requestAnimationFrame(callback: () => void): number {
			frames.set(next, callback);
			return next++;
		},
		cancelAnimationFrame(handle: number): void {
			frames.delete(handle);
		},
		fire(type: string): void {
			for (const listener of docListeners.get(type) ?? []) listener();
		},
		runTimers(): void {
			const due = timers;
			timers = new Map();
			for (const callback of due.values()) callback();
		},
		runFrames(): void {
			const due = frames;
			frames = new Map();
			for (const callback of due.values()) callback();
		},
		timerCount(): number {
			return timers.size;
		},
	};
	return win;
}

const settle = async (): Promise<void> => {
	for (let i = 0; i < 10; i++) await Promise.resolve();
};

function setup() {
	const win = fakeWindow();
	const sessions: FakeSession[] = [];
	const renderers: FakeRenderer[] = [];
	let boxChanged: () => void = () => undefined;
	let observed = 0;
	let clock = 1_000;
	const deps: TerminalSurfaceDeps = {
		window: win,
		createSession: (options, url) => {
			const session = new FakeSession(options, url);
			sessions.push(session);
			return session;
		},
		createRenderer: (options) => {
			const renderer = new FakeRenderer(options);
			renderers.push(renderer);
			return renderer;
		},
		observeBox: (_element, changed) => {
			observed++;
			boxChanged = changed;
			return () => {
				observed--;
			};
		},
		now: () => clock,
	};
	const connection = {
		url: 'wss://relay.example/secret',
		runtime: {
			id: 'rt-1',
			name: 'core',
			kind: 'herdr-core',
			target: 'ssh',
			host: 'oma',
			binary: '',
			socketPath: '',
			remoteVaultPath: '/home/lasse/hvelv',
			workspace: '',
		},
	} as unknown as MobileConnection;
	const context = { app: {}, paneId: 't9t', connection, owner: new Component() } as unknown as SessionSurfaceContext;
	const surface = new MobileTerminalSurface(context, deps);
	const { el, host } = hostEl();
	/** The terminal's own element, once mounted, with a box of `width` px. */
	const setBox = (width: number): void => {
		const terminalHost = el.findAll('herdr-mobile-terminal-host')[0] as FakeElement & { clientWidth: number; clientHeight: number };
		terminalHost.clientWidth = width;
		terminalHost.clientHeight = width;
		boxChanged();
	};
	return {
		win,
		sessions,
		renderers,
		surface,
		el,
		host,
		setBox,
		observed: () => observed,
		advance: (ms: number) => {
			clock += ms;
		},
	};
}

describe('the mobile terminal surface', () => {
	it('attaches to the agent in control mode over the relay, with xterm.js', async () => {
		const t = setup();
		t.surface.mount(t.host);
		await settle();
		expect(t.sessions).toHaveLength(1);
		const [session] = t.sessions;
		expect(session?.url).toBe('wss://relay.example/secret');
		expect(session?.options.target).toBe('t9t');
		expect(session?.options.mode).toBe('control');
		expect(session?.options.cols).toBe(40);
		expect(session?.started).toBe(true);
		expect(t.renderers[0]?.options.engine).toBe('xterm.js');
	});

	it('paints what the session streams', async () => {
		const t = setup();
		t.surface.mount(t.host);
		await settle();
		t.sessions[0]?.emit('frame', new TextEncoder().encode('hello'), {
			seq: 1,
			encoding: 'ansi',
			width: 40,
			height: 20,
			full: true,
		});
		t.win.runFrames();
		expect(new TextDecoder().decode(t.renderers[0]?.written.at(-1))).toBe('hello');
	});

	it('shows the strip only when something is wrong, and attaches again from it', async () => {
		const t = setup();
		t.surface.mount(t.host);
		await settle();
		const strip = t.el.findAll('herdr-mobile-terminal-status')[0];
		expect(strip?.textContent).toBe('');
		t.sessions[0]?.emit('closed', 'herdr-core connection lost: closed; trying again');
		expect(strip?.textContent).toContain('Session closed: herdr-core connection lost');
		strip?.findAll('herdr-mobile-terminal-reconnect')[0]?.dispatch('click');
		await settle();
		expect(t.sessions).toHaveLength(2);
		expect(t.sessions[0]?.disposed).toBe(true);
		expect(strip?.textContent).toBe('');
	});

	it('attaches again when the app comes back after a while, not after a glance away', async () => {
		const t = setup();
		t.surface.mount(t.host);
		await settle();
		t.win.visibility = 'hidden';
		t.win.fire('visibilitychange');
		t.advance(RESUME_REATTACH_MS - 1);
		t.win.visibility = 'visible';
		t.win.fire('visibilitychange');
		await settle();
		expect(t.sessions).toHaveLength(1);

		t.win.visibility = 'hidden';
		t.win.fire('visibilitychange');
		t.advance(RESUME_REATTACH_MS);
		t.win.visibility = 'visible';
		t.win.fire('visibilitychange');
		await settle();
		expect(t.sessions).toHaveLength(2);
		expect(t.sessions[0]?.disposed).toBe(true);
	});

	it('attaches again at once when coming back to a closed session', async () => {
		const t = setup();
		t.surface.mount(t.host);
		await settle();
		t.sessions[0]?.emit('closed', 'herdr-core closed the stream; trying again');
		t.win.visibility = 'hidden';
		t.win.fire('visibilitychange');
		t.win.visibility = 'visible';
		t.win.fire('visibilitychange');
		await settle();
		expect(t.sessions).toHaveLength(2);
	});

	it('gives the socket back when the tab has had no box for the grace period, and takes it again when shown', async () => {
		const t = setup();
		t.surface.mount(t.host);
		await settle();
		t.setBox(300);
		t.setBox(0);
		expect(HIDDEN_GRACE_MS).toBeGreaterThan(0);
		t.win.runTimers();
		await settle();
		expect(t.sessions[0]?.disposed).toBe(true);
		expect(t.renderers[0]?.disposed).toBe(true);
		t.setBox(300);
		await settle();
		expect(t.sessions).toHaveLength(2);
		expect(t.sessions[1]?.options.revealed).toBe(true);
	});

	it('a box that comes back inside the grace period keeps the session', async () => {
		const t = setup();
		t.surface.mount(t.host);
		await settle();
		t.setBox(0);
		t.setBox(300);
		// What is left is the resize debounce, which fits and keeps the session.
		t.win.runTimers();
		await settle();
		expect(t.sessions[0]?.disposed).toBe(false);
		expect(t.sessions).toHaveLength(1);
	});

	it('lets everything go on unmount', async () => {
		const t = setup();
		t.surface.mount(t.host);
		await settle();
		expect(t.observed()).toBe(1);
		t.surface.unmount();
		await settle();
		expect(t.sessions[0]?.disposed).toBe(true);
		expect(t.renderers[0]?.disposed).toBe(true);
		expect(t.observed()).toBe(0);
		// A visibility change after the unmount reaches nothing.
		t.win.visibility = 'hidden';
		t.win.fire('visibilitychange');
		t.advance(RESUME_REATTACH_MS);
		t.win.visibility = 'visible';
		t.win.fire('visibilitychange');
		await settle();
		expect(t.sessions).toHaveLength(1);
	});
});

describe('mobileStatus', () => {
	it('is nothing while the terminal is live', () => {
		expect(mobileStatus({ text: 'Controlling this pane on ssh oma.', warning: false, detail: null })).toBeNull();
	});

	it('drops the desktop hint about a header action', () => {
		expect(
			mobileStatus({
				text: 'Session closed: herdr-core closed the stream; trying again. Reconnect to attach again.',
				warning: true,
				detail: 'x',
			}),
		).toEqual({ text: 'Session closed: herdr-core closed the stream; trying again.', detail: 'x' });
	});
});
