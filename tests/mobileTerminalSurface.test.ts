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
	COPIED_MESSAGE,
	COPY_REFUSED_MESSAGE,
	HIDDEN_GRACE_MS,
	MobileTerminalSurface,
	MOBILE_CONTROLLED_STATUS,
	RESUME_REATTACH_MS,
	mobileStatus,
	type SurfaceWindow,
	type TerminalSurfaceDeps,
} from '../src/mobile/terminalSurface';
import { buildKeyBar, ModifierLatch } from '../src/mobile/terminalInput';
import type { TouchGestures } from '../src/mobile/touchScroll';
import type { PaneSession } from '../src/views/paneTerminal';
import type { FitResult, RendererOptions, TerminalRenderer } from '../src/views/renderer/TerminalRenderer';
import { Component } from './fixtures/obsidian';
import { HcScope } from '../src/hc/scope';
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
	readonly typers: ((data: string) => void)[] = [];
	focused = 0;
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
	onData(cb: (data: string) => void): () => void {
		this.typers.push(cb);
		return () => undefined;
	}
	/** What the soft keyboard types into the terminal's text field. */
	typeFromKeyboard(data: string): void {
		for (const typer of this.typers) typer(data);
	}
	onResize(): () => void {
		return () => undefined;
	}
	focus(): void {
		this.focused++;
	}
	dispose(): void {
		this.disposed = true;
	}
	/** The touch selection, as points; `text` is what reading it gives. */
	selectionPoints: [number, number][] = [];
	text = '';
	startSelection(x: number, y: number): boolean {
		this.selectionPoints = [[x, y]];
		return true;
	}
	extendSelection(x: number, y: number): void {
		this.selectionPoints.push([x, y]);
	}
	selectionText(): string {
		return this.selectionPoints.length > 0 ? this.text : '';
	}
	clearSelection(): void {
		this.selectionPoints = [];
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

function setup(records?: Record<string, unknown>[], switchControlled?: (to: 'stream' | 'tui') => void) {
	const win = fakeWindow();
	const scope = new HcScope({ space: '', vaultPath: '/home/lasse/hvelv', vaultName: 'hvelv', remoteVaultPath: '/home/lasse/hvelv' });
	scope.setSpaces([]);
	// Listed with nothing in it unless the test lists terminals, or leaves them unlisted (an empty list).
	if (records === undefined) scope.reset(1, []);
	else if (records.length > 0) scope.reset(1, records);
	const sessions: FakeSession[] = [];
	const renderers: FakeRenderer[] = [];
	let boxChanged: () => void = () => undefined;
	let gestures: TouchGestures = { tap: () => undefined };
	const copied: string[] = [];
	const notices: string[] = [];
	let refuseCopy = false;
	let touchAttached = 0;
	let observed = 0;
	let clock = 1_000;
	const deps: TerminalSurfaceDeps = {
		window: win,
		createSession: (options, transport) => {
			const session = new FakeSession(options, transport.url);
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
		attachTouch: (_host, touch) => {
			touchAttached++;
			gestures = touch;
			return () => {
				touchAttached--;
			};
		},
		now: () => clock,
		copy: (text) => {
			if (refuseCopy) return Promise.reject(new Error('refused'));
			copied.push(text);
			return Promise.resolve();
		},
		notify: (message) => {
			notices.push(message);
		},
	};
	const connection = {
		scope,
		url: 'wss://relay.example/secret',
		transport: () => ({
			url: 'wss://relay.example/secret',
			spawn: () => {
				throw new Error('not in this test');
			},
		}),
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
	const context = { app: { loadLocalStorage: () => null, saveLocalStorage: () => undefined }, paneId: 't9t', connection, owner: new Component(), ...(switchControlled ? { switchControlled } : {}) } as unknown as SessionSurfaceContext;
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
		scope,
		sessions,
		renderers,
		surface,
		el,
		host,
		setBox,
		observed: () => observed,
		touchAttached: () => touchAttached,
		tap: () => gestures.tap(),
		/** What a held touch drives. */
		selection: () => gestures.selection,
		copied,
		notices,
		refuseCopy: () => {
			refuseCopy = true;
		},
		/** A press on the key bar's key. */
		press: (key: string): Record<string, unknown> | undefined =>
			el
				.findAll('herdr-mobile-key')
				.find((button) => button.getAttribute('data-key') === key)
				?.dispatch('pointerdown'),
		advance: (ms: number) => {
			clock += ms;
		},
	};
}

describe('the mobile terminal surface', () => {
	const controlled = (view: string): Record<string, unknown> => ({
		address: 't9t',
		cwd: '/home/lasse/hvelv',
		state: 'live',
		labels: { 'gjetr.stream': '11111111-2222-4333-8444-555555555555', 'gjetr.stream.view': view },
		foreground: { pid: 5, name: 'sh', argv: ['sh'] },
		status: { app: 'claude-code', state: 'idle' },
	});

	it("attaches nothing to a controlled agent's stream face, and says to use the native view (#216 review)", async () => {
		const t = setup([controlled('stream')]);
		t.surface.mount(t.host);
		await settle();
		expect(t.sessions).toHaveLength(0);
		expect(t.el.findAll('herdr-mobile-terminal-status')[0]?.textContent).toContain('Use the native view');
	});

	it("offers Open as TUI on a controlled agent's stream face, not Reconnect, and runs the switch", async () => {
		const asked: string[] = [];
		const t = setup([controlled('stream')], (to) => asked.push(to));
		t.surface.mount(t.host);
		await settle();
		const strip = t.el.findAll('herdr-mobile-terminal-status')[0];
		const buttons = strip?.findAll('herdr-mobile-terminal-reconnect') ?? [];
		expect(buttons.map((button) => button.textContent)).toEqual(['Open as TUI']);
		buttons[0]?.dispatch('click');
		expect(asked).toEqual(['tui']);
		expect(t.sessions).toHaveLength(0);
	});

	it('asks again once the relay lists the pane: a stream face found late is let go of', async () => {
		const t = setup([]);
		t.surface.mount(t.host);
		await settle();
		expect(t.sessions).toHaveLength(1);
		t.scope.reset(2, [controlled('stream')]);
		await settle();
		expect(t.sessions[0]?.disposed).toBe(true);
		expect(t.sessions).toHaveLength(1);
		// Switched to its TUI: a terminal like any other.
		t.scope.reset(3, [controlled('tui')]);
		await settle();
		expect(t.sessions).toHaveLength(2);
	});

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
		expect(t.touchAttached()).toBe(0);
		expect(t.el.findAll('herdr-mobile-keybar')).toHaveLength(0);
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

	it("keeps a controlled agent's switch as the strip's action", () => {
		expect(mobileStatus(MOBILE_CONTROLLED_STATUS)).toMatchObject({ action: 'tui' });
	});
});

describe('typing into the mobile terminal', () => {
	async function mounted() {
		const t = setup();
		t.surface.mount(t.host);
		await settle();
		const session = t.sessions[0] as FakeSession;
		const renderer = t.renderers[0] as FakeRenderer;
		return { ...t, session, renderer };
	}

	it('sends the bar\'s keys as typing, and keeps the focus on the terminal', async () => {
		const t = await mounted();
		const press = t.press('esc');
		expect(press?.defaultPrevented).toBe(true);
		t.press('tab');
		t.press('enter');
		t.press('up');
		expect(t.session.inputs).toEqual(['\x1b', '\t', '\r', '\x1b[A']);
	});

	it('sends the arrows in the mode the program asked for', async () => {
		const t = await mounted();
		t.session.emit('frame', new TextEncoder().encode('\x1b[?1h'), {
			seq: 1,
			encoding: 'ansi',
			width: 40,
			height: 20,
			full: false,
		});
		t.win.runFrames();
		t.press('left');
		expect(t.session.inputs).toEqual(['\x1bOD']);
	});

	it('puts Ctrl on the next key the keyboard types, once', async () => {
		const t = await mounted();
		t.press('ctrl');
		t.renderer.typeFromKeyboard('c');
		t.renderer.typeFromKeyboard('c');
		expect(t.session.inputs).toEqual(['\x03', 'c']);
	});

	it('puts Ctrl on the next key of the bar', async () => {
		const t = await mounted();
		t.press('ctrl');
		t.press('right');
		t.press('right');
		expect(t.session.inputs).toEqual(['\x1b[1;5C', '\x1b[C']);
	});

	it('keeps a locked Ctrl until it is tapped off', async () => {
		const t = await mounted();
		t.press('ctrl');
		t.press('ctrl');
		const ctrl = t.el.findAll('herdr-mobile-key').find((button) => button.getAttribute('data-key') === 'ctrl');
		expect(ctrl?.hasClass('is-locked')).toBe(true);
		t.renderer.typeFromKeyboard('a');
		t.renderer.typeFromKeyboard('e');
		t.press('ctrl');
		t.renderer.typeFromKeyboard('e');
		expect(t.session.inputs).toEqual(['\x01', '\x05', 'e']);
		expect(ctrl?.getAttribute('aria-pressed')).toBe('false');
	});

	it('puts Alt on the next key, from the bar or the keyboard, and with Ctrl too', async () => {
		const t = await mounted();
		t.press('alt');
		t.renderer.typeFromKeyboard('b');
		t.press('alt');
		t.press('enter');
		t.press('alt');
		t.press('ctrl');
		t.press('left');
		t.press('left');
		expect(t.session.inputs).toEqual(['\x1bb', '\x1b\r', '\x1b[1;7D', '\x1b[D']);
	});

	it('sends the page keys and the characters the soft keyboard hides', async () => {
		const t = await mounted();
		for (const key of ['pgup', 'pgdn', 'pipe', 'tilde', 'slash', 'minus']) t.press(key);
		expect(t.session.inputs).toEqual(['\x1b[5~', '\x1b[6~', '|', '~', '/', '-']);
	});

	it('lays the bar out in two rows beside a slot with only a hidden mic, the second folded behind More', async () => {
		const t = await mounted();
		const rows = t.el.findAll('herdr-mobile-keybar-row');
		// Eight keys and More, then eight.
		expect(rows.map((row) => row.findAll('herdr-mobile-key').length)).toEqual([9, 8]);
		const more = t.el.find('herdr-mobile-key-more');
		expect(more.getAttribute('aria-expanded')).toBe('false');
		expect(t.el.find('herdr-mobile-keybar-rows').hasClass('is-expanded')).toBe(false);
		more.dispatch('pointerdown', {});
		expect(t.el.find('herdr-mobile-keybar-rows').hasClass('is-expanded')).toBe(true);
		expect(more.getAttribute('aria-label')).toBe('Fewer keys');
		const slot = t.el.findAll('herdr-mobile-keybar-slot');
		expect(slot).toHaveLength(1);
		expect(slot[0]?.children.map((el) => el.hasClass('herdr-voice-mic') && el.hasClass('herdr-is-hidden'))).toEqual([true]);
	});

	it('hands the slot to whoever builds the bar, for a control that is not a key', () => {
		const { el, host } = hostEl();
		const release = buildKeyBar(host, {
			send: () => undefined,
			toggleKeyboard: () => undefined,
			latch: new ModifierLatch(),
			setTimeout: () => 0,
			clearTimeout: () => undefined,
			fillSlot: (slot) => {
				slot.createEl('button', { cls: 'switch' });
			},
		});
		expect(el.findAll('herdr-mobile-keybar-slot')[0]?.findAll('switch')).toHaveLength(1);
		release();
		expect(el.findAll('herdr-mobile-keybar')).toHaveLength(0);
	});

	it('raises the keyboard on a tap or the keyboard key, never by itself on attach', async () => {
		const t = await mounted();
		expect(t.renderer.focused).toBe(0);
		t.tap();
		expect(t.renderer.focused).toBe(1);
		t.press('keyboard');
		expect(t.renderer.focused).toBe(2);
		// A reconnect starts again, and the lifecycle asks for the focus: not granted.
		t.surface.reconnect();
		await settle();
		expect(t.renderer.focused).toBe(2);
	});
});

describe('selecting and copying in the mobile terminal', () => {
	async function mounted() {
		const t = setup();
		t.surface.mount(t.host);
		await settle();
		const renderer = t.renderers[0] as FakeRenderer;
		const selection = t.selection();
		if (!selection) throw new Error('the surface offered no touch selection');
		const bar = (): FakeElement => t.el.findAll('herdr-mobile-terminal-selection')[0] as FakeElement;
		const button = (cls: string): FakeElement | undefined => bar().findAll(cls)[0];
		return { ...t, renderer, selection, bar, button };
	}

	it('selects from the hold to where the finger lifts, then offers Copy', async () => {
		const t = await mounted();
		t.renderer.text = 'hello world';
		expect(t.bar().children).toHaveLength(0);
		expect(t.selection.start(10, 20)).toBe(true);
		t.selection.extend(80, 20);
		expect(t.renderer.selectionPoints).toEqual([
			[10, 20],
			[80, 20],
		]);
		expect(t.bar().children).toHaveLength(0);
		t.selection.end();
		expect(t.button('herdr-mobile-terminal-copy')?.textContent).toBe('Copy');
	});

	it('copies the selection, says so, and drops it', async () => {
		const t = await mounted();
		t.renderer.text = 'ls -la';
		t.selection.start(10, 20);
		t.selection.end();
		t.button('herdr-mobile-terminal-copy')?.dispatch('click');
		await settle();
		expect(t.copied).toEqual(['ls -la']);
		expect(t.notices).toEqual([COPIED_MESSAGE]);
		expect(t.renderer.selectionPoints).toEqual([]);
		expect(t.bar().children).toHaveLength(0);
	});

	it('says so when the clipboard refuses', async () => {
		const t = await mounted();
		t.refuseCopy();
		t.renderer.text = 'x';
		t.selection.start(10, 20);
		t.selection.end();
		t.button('herdr-mobile-terminal-copy')?.dispatch('click');
		await settle();
		expect(t.notices).toEqual([COPY_REFUSED_MESSAGE]);
	});

	it('drops a selection on a tap without raising the keyboard; the next tap raises it', async () => {
		const t = await mounted();
		t.renderer.text = 'x';
		t.selection.start(10, 20);
		t.selection.end();
		t.tap();
		expect(t.renderer.selectionPoints).toEqual([]);
		expect(t.bar().children).toHaveLength(0);
		expect(t.renderer.focused).toBe(0);
		t.tap();
		expect(t.renderer.focused).toBe(1);
	});

	it('drops a selection on Cancel', async () => {
		const t = await mounted();
		t.renderer.text = 'x';
		t.selection.start(10, 20);
		t.selection.end();
		t.button('herdr-mobile-terminal-copy-cancel')?.dispatch('click');
		expect(t.renderer.selectionPoints).toEqual([]);
		expect(t.copied).toEqual([]);
	});

	it('offers nothing for a selection of no text, and a tap after it is a tap again', async () => {
		const t = await mounted();
		t.renderer.text = '';
		t.selection.start(10, 20);
		t.selection.end();
		expect(t.bar().children).toHaveLength(0);
		t.tap();
		expect(t.renderer.focused).toBe(1);
	});
});
