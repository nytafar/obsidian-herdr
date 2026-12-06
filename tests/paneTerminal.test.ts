/**
 * The pane terminal lifecycle (issue #83), driven through its own interface.
 *
 * Everything it owns is injected — the session factory, the renderer factory,
 * the scheduler and the host — so the races that used to be smoke-tested by
 * hand run here instead: a suspend landing inside a start, a reveal landing
 * inside a release, a mount finishing after its renderer was given up, and a
 * connection arriving after a start had already given up on one.
 *
 * The fakes are deliberately step-controlled. `FakeRenderer` can hold its
 * mount open and `FakeSession` can hold its `dispose()` open, which is what
 * makes an interleaving expressible at all: the lifecycle's `await` points are
 * exactly those two.
 */

import { describe, expect, it, vi } from 'vitest';
import {
	collapseEffects,
	effectOf,
	PaneTerminal,
	planSettingEffect,
	MAX_WHEEL_REPORTS,
	SettingEffectQueue,
	TERMINAL_SETTING_EFFECTS,
	TERMINAL_SETTING_KEYS,
	type PaneIdentity,
	type PaneSession,
	type PaneTerminalHost,
	type PaneTerminalScheduler,
	type StatusLine,
	type TerminalSetting,
} from '../src/views/paneTerminal';
import type {
	TerminalSessionEventMap,
	TerminalStartOptions,
} from '../src/bridge/terminalSession';
import type {
	CursorOptions,
	FitResult,
	RendererOptions,
	TerminalRenderer,
	Unsubscribe,
} from '../src/views/renderer/TerminalRenderer';
import { endpointOf, type Endpoint } from '../src/connection';
import { defaultLocalRuntime } from '../src/runtimes';

/** A promise plus the handle that settles it, for holding an await open. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

/**
 * Lets the lifecycle's own awaits run. A start is parked on `renderer.mount()`
 * after one of these, which is where every interesting race lands.
 */
function settle(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

const LOCAL: Endpoint = endpointOf(defaultLocalRuntime());

class FakeRenderer implements TerminalRenderer {
	readonly writes: string[] = [];
	mountedOn: unknown = null;
	disposed = 0;
	focused = 0;
	dataCallbacks = 0;
	keyCallbacks = 0;
	wheelCallbacks = 0;
	fitResult: FitResult = { cols: 100, rows: 40, cellWidthPx: 8, cellHeightPx: 16 };
	/** Lines this renderer claims to hold when it is snapshotted. */
	lines: string[] = [];
	/** Theme names `refreshTheme` was handed, in order (#84). */
	readonly themeRefreshes: (string | undefined)[] = [];
	/** Cursor options `applyCursor` was handed, in order (#52). */
	readonly cursors: CursorOptions[] = [];
	/**
	 * What `canUpdateThemeInPlace()` answers. False by default, like ghostty-web,
	 * whose theme option is inert after `open()` — the engine the harness mounts.
	 */
	inPlaceTheme = false;
	private readonly gate = deferred<void>();
	private readonly deferMount: boolean;

	constructor(readonly options: RendererOptions, deferMount = false) {
		this.deferMount = deferMount;
	}

	/** Lets a held-open mount finish. */
	finishMount(): void {
		this.gate.resolve();
	}

	failMount(error: unknown): void {
		this.gate.reject(error);
	}

	mount(el: HTMLElement): Promise<void> {
		this.mountedOn = el;
		return this.deferMount ? this.gate.promise : Promise.resolve();
	}

	write(bytes: Uint8Array): void {
		this.writes.push(new TextDecoder().decode(bytes));
	}

	/** Grids forced with `resize` (a herdr-core shared grid), in order. */
	readonly gridResizes: number[][] = [];
	dataListener: ((data: string) => void) | null = null;
	replyListener: ((data: string) => void) | null = null;

	resize(cols: number, rows: number): void {
		this.gridResizes.push([cols, rows]);
	}

	fit(): FitResult {
		return this.fitResult;
	}

	onData(cb: (data: string) => void): Unsubscribe {
		this.dataCallbacks++;
		this.dataListener = cb;
		return () => {};
	}

	onReply(cb: (data: string) => void): Unsubscribe {
		this.replyListener = cb;
		return () => {};
	}

	onResize(): Unsubscribe {
		return () => {};
	}

	onKeyEvent(): Unsubscribe {
		this.keyCallbacks++;
		return () => {};
	}

	/** The view's wheel interceptor; true from it consumes the notch. */
	wheelListener: ((event: WheelEvent) => boolean) | null = null;

	onWheelEvent(cb: (event: WheelEvent) => boolean): Unsubscribe {
		this.wheelCallbacks++;
		this.wheelListener = cb;
		return () => {};
	}

	focus(): void {
		this.focused++;
	}

	canUpdateThemeInPlace(): boolean {
		return this.inPlaceTheme;
	}

	refreshTheme(theme?: string): void {
		this.themeRefreshes.push(theme);
	}

	applyCursor(cursor: CursorOptions): void {
		this.cursors.push(cursor);
	}

	snapshotLines(): string[] {
		return this.lines;
	}

	dispose(): void {
		this.disposed++;
	}
}

class FakeSession implements PaneSession {
	started = 0;
	disposed = 0;
	readonly inputs: string[] = [];
	readonly resizes: number[][] = [];
	size: { cols: number; rows: number };
	private readonly listeners = new Map<string, ((...args: unknown[]) => void)[]>();
	private release: (() => void) | null = null;

	constructor(readonly options: TerminalStartOptions) {
		this.size = { cols: options.cols, rows: options.rows };
	}

	get mode(): 'control' | 'observe' {
		return this.options.mode;
	}

	on<K extends keyof TerminalSessionEventMap>(
		event: K,
		listener: (...args: TerminalSessionEventMap[K]) => void,
	): unknown {
		const list = this.listeners.get(event) ?? [];
		list.push(listener as (...args: unknown[]) => void);
		this.listeners.set(event, list);
		return this;
	}

	/** What the bridge would have said; only a live listener hears it. */
	emit(event: keyof TerminalSessionEventMap, ...args: unknown[]): void {
		for (const listener of this.listeners.get(event) ?? []) listener(...args);
	}

	start(): unknown {
		this.started++;
		return this;
	}

	input(data: string | Uint8Array): boolean {
		this.inputs.push(typeof data === 'string' ? data : new TextDecoder().decode(data));
		return true;
	}

	resize(cols: number, rows: number, cellWidthPx?: number, cellHeightPx?: number): boolean {
		this.size = { cols, rows };
		this.resizes.push([cols, rows, cellWidthPx ?? 0, cellHeightPx ?? 0]);
		return true;
	}

	scroll(): boolean {
		return true;
	}

	/** Makes `dispose()` reject, like a bridge that will not go down (#89). */
	disposeError: Error | null = null;

	/** Holds the next `dispose()` open until {@link finishDispose}. */
	holdDispose(): void {
		this.release = null;
		this.held = true;
	}

	finishDispose(): void {
		this.held = false;
		this.release?.();
		this.release = null;
	}

	private held = false;

	dispose(): Promise<void> {
		this.disposed++;
		if (this.disposeError) return Promise.reject(this.disposeError);
		if (!this.held) return Promise.resolve();
		return new Promise<void>((resolve) => {
			this.release = resolve;
		});
	}
}

/** A session with herdr-core's extras: replies, credit, repaint, looking. */
class HcLikeSession extends FakeSession {
	readonly replies: string[] = [];
	readonly consumedBytes: number[] = [];
	repaints = 0;
	readonly looking: boolean[] = [];

	/** herdr-core has no scroll method (`HcTerminalSession.scroll`). */
	override scroll(): boolean {
		return false;
	}

	reply(data: string | Uint8Array): boolean {
		this.replies.push(typeof data === 'string' ? data : new TextDecoder().decode(data));
		return true;
	}

	consumed(bytes: number): void {
		this.consumedBytes.push(bytes);
	}

	repaint(): void {
		this.repaints++;
	}

	setLooking(looking: boolean): void {
		this.looking.push(looking);
	}

	readonly focuses: boolean[] = [];

	focus(gained: boolean): boolean {
		this.focuses.push(gained);
		return true;
	}
}

class FakeScheduler implements PaneTerminalScheduler {
	private nextHandle = 1;
	readonly frames = new Map<number, () => void>();
	readonly timers = new Map<number, () => void>();

	requestAnimationFrame = (callback: () => void): number => {
		const handle = this.nextHandle++;
		this.frames.set(handle, callback);
		return handle;
	};

	cancelAnimationFrame = (handle: number): void => {
		this.frames.delete(handle);
	};

	setTimeout = (callback: () => void): number => {
		const handle = this.nextHandle++;
		this.timers.set(handle, callback);
		return handle;
	};

	clearTimeout = (handle: number): void => {
		this.timers.delete(handle);
	};

	/** Everything still scheduled: zero is what a clean teardown looks like. */
	get pending(): number {
		return this.frames.size + this.timers.size;
	}

	runFrames(): void {
		for (const [handle, callback] of [...this.frames]) {
			this.frames.delete(handle);
			callback();
		}
	}

	runTimers(): void {
		for (const [handle, callback] of [...this.timers]) {
			this.timers.delete(handle);
			callback();
		}
	}
}

interface HarnessOptions {
	identity?: Partial<PaneIdentity>;
	/** Renderers created from this point on hold their mount open. */
	deferMounts?: boolean;
	/** Sessions are {@link HcLikeSession}s. */
	hcLike?: boolean;
}

function harness(options: HarnessOptions = {}) {
	const scheduler = new FakeScheduler();
	const renderers: FakeRenderer[] = [];
	const sessions: FakeSession[] = [];
	const statuses: StatusLine[] = [];
	const started: number[] = [];
	const identityChanges: boolean[] = [];
	const rendererErrors: unknown[] = [];
	const state = {
		deferMounts: options.deferMounts ?? false,
		endpoint: LOCAL as Endpoint | null,
		/** What the kind throws instead of a session (no SSH host, an unavailable kind). */
		refusal: null as string | null,
		/** What the host says instead of an attach (a controlled agent's screen, ADR-0021). */
		attachRefusal: null as StatusLine | null,
		/** What the host says of keystrokes its input gate keeps from the pane (a managed agent's, spec 0.12.0 E9). */
		inputClosed: null as StatusLine | null,
		// What the settings say right now; read fresh on every mount and on every
		// effect, exactly as the view's host does (#84).
		rendererOptions: { engine: 'ghostty-web', theme: 'obsidian' } as RendererOptions,
		cursor: { cursorStyle: 'block', cursorBlink: false } as CursorOptions,
	};
	const hostEl = { empty: vi.fn() } as unknown as HTMLElement;

	const host: PaneTerminalHost = {
		rendererOptions: () => ({ ...state.rendererOptions }),
		cursorOptions: () => ({ ...state.cursor }),
		endpointFor: () => state.endpoint,
		perfEnabled: () => false,
		onStatus: (line) => statuses.push(line),
		onStarted: () => started.push(renderers.length),
		onRendererError: (error) => rendererErrors.push(error),
		onIdentityChanged: ({ switchedPane }) => identityChanges.push(switchedPane),
		attachRefusal: () => state.attachRefusal,
		inputClosed: () => state.inputClosed,
	};

	const terminal = new PaneTerminal({
		identity: {
			paneId: 'w4:p1',
			mode: 'control',
			endpointId: 'local',
			...options.identity,
		},
		host,
		scheduler,
		createSession: (sessionOptions) => {
			if (state.refusal) throw new Error(state.refusal);
			const session = options.hcLike ? new HcLikeSession(sessionOptions) : new FakeSession(sessionOptions);
			sessions.push(session);
			return session;
		},
		createRenderer: (rendererOptions) => {
			const renderer = new FakeRenderer(rendererOptions, state.deferMounts);
			renderers.push(renderer);
			return renderer;
		},
		macOS: false,
	});

	return {
		terminal,
		scheduler,
		renderers,
		sessions,
		statuses,
		started,
		identityChanges,
		rendererErrors,
		state,
		hostEl,
		/** The renderer at `index`, asserted to exist. */
		renderer: (index = 0): FakeRenderer => {
			const renderer = renderers[index];
			if (!renderer) throw new Error(`no renderer ${index}`);
			return renderer;
		},
		session: (index = 0): FakeSession => {
			const session = sessions[index];
			if (!session) throw new Error(`no session ${index}`);
			return session;
		},
		hcSession: (index = 0): HcLikeSession => {
			const session = sessions[index];
			if (!(session instanceof HcLikeSession)) throw new Error(`no hc session ${index}`);
			return session;
		},
		lastStatus: (): StatusLine => {
			const line = statuses.at(-1);
			if (!line) throw new Error('no status yet');
			return line;
		},
	};
}

function frame(text: string, seq = 1, full = false): [Uint8Array, { seq: number; encoding: string; width: number; height: number; full: boolean }] {
	return [new TextEncoder().encode(text), { seq, encoding: 'ansi', width: 100, height: 40, full }];
}

describe('PaneTerminal.attach', () => {
	it('mounts the renderer and spawns the bridge through the injected factories', async () => {
		const h = harness();
		await h.terminal.attach(h.hostEl);

		expect(h.renderers).toHaveLength(1);
		expect(h.renderer().mountedOn).toBe(h.hostEl);
		expect(h.renderer().dataCallbacks).toBe(1);
		expect(h.sessions).toHaveLength(1);
		expect(h.session().options).toMatchObject({
			target: 'w4:p1',
			mode: 'control',
			takeover: true,
			cols: 100,
			rows: 40,
		});
		expect(h.session().started).toBe(1);
		// Control mode adds the cell metrics the spawn argv could not carry.
		expect(h.session().resizes).toEqual([[100, 40, 8, 16]]);
		expect(h.renderer().focused).toBe(1);
		expect(h.started).toEqual([1]);
		expect(h.lastStatus().text).toBe('Controlling this pane on local.');
	});

	it('attaches nothing where the host refuses, and says why until a start that is not refused (#216)', async () => {
		const h = harness();
		const refusal: StatusLine = { text: 'controlled', warning: false, detail: null, action: 'tui' };
		h.state.attachRefusal = refusal;
		await h.terminal.attach(h.hostEl);
		expect(h.renderers).toHaveLength(0);
		expect(h.sessions).toHaveLength(0);
		expect(h.lastStatus()).toBe(refusal);
		expect(h.terminal.status()).toBe(refusal);
		h.state.attachRefusal = null;
		await h.terminal.reconnect();
		expect(h.sessions).toHaveLength(1);
		expect(h.lastStatus().text).toBe('Controlling this pane on local.');
	});

	it('asks again when the runtime learns the pane: a session now refused goes, and comes back when it is not (#216 review)', async () => {
		const h = harness();
		await h.terminal.attach(h.hostEl);
		expect(h.sessions).toHaveLength(1);
		// Nothing moved: nothing restarts.
		await h.terminal.recheckRefusal();
		expect(h.sessions).toHaveLength(1);
		// The scope listed the pane as a controlled agent's stream face.
		const refusal: StatusLine = { text: 'controlled', warning: false, detail: null, action: 'tui' };
		h.state.attachRefusal = refusal;
		await h.terminal.recheckRefusal();
		expect(h.sessions[0]?.disposed).toBe(1);
		expect(h.sessions).toHaveLength(1);
		expect(h.lastStatus()).toBe(refusal);
		h.state.attachRefusal = null;
		await h.terminal.recheckRefusal();
		expect(h.sessions).toHaveLength(2);
	});

	it('says in the strip why keystrokes do not reach the pane while its input gate is closed, and stops once it opens (E9)', async () => {
		const h = harness();
		await h.terminal.attach(h.hostEl);
		expect(h.lastStatus().text).toBe('Controlling this pane on local.');
		const closed: StatusLine = { text: 'The native view has input.', warning: false, detail: null, action: 'input' };
		h.state.inputClosed = closed;
		h.terminal.refreshStatus();
		expect(h.lastStatus()).toBe(closed);
		// Attached all along: the gate keeps the keys, the session stays.
		expect(h.sessions).toHaveLength(1);
		h.state.inputClosed = null;
		h.terminal.refreshStatus();
		expect(h.lastStatus().text).toBe('Controlling this pane on local.');
	});

	it('starts nothing without a pane id', async () => {
		const h = harness({ identity: { paneId: '' } });
		await h.terminal.attach(h.hostEl);
		expect(h.renderers).toHaveLength(0);
		expect(h.sessions).toHaveLength(0);
	});

	it('writes a frame into the renderer once per animation frame', async () => {
		const h = harness();
		await h.terminal.attach(h.hostEl);

		h.session().emit('frame', ...frame('one'));
		h.session().emit('frame', ...frame('two', 2));
		expect(h.renderer().writes).toEqual([]);
		h.scheduler.runFrames();
		expect(h.renderer().writes).toEqual(['onetwo']);
	});

	it('reports what the bridge says through the status hook', async () => {
		const h = harness();
		await h.terminal.attach(h.hostEl);

		h.session().emit('stderr', 'ssh: connect to host xl port 22: No route to host');
		expect(h.lastStatus().detail).toContain('No route to host');
		h.session().emit('closed', 'taken over');
		expect(h.lastStatus()).toMatchObject({
			text: 'Session closed: taken over. Reconnect to attach again.',
			warning: true,
		});
	});
});

describe('PaneTerminal generation races', () => {
	it('a suspend during a start gives the renderer back and spawns nothing', async () => {
		const h = harness({ deferMounts: true });
		const attaching = h.terminal.attach(h.hostEl);
		await settle();
		// The leaf was hidden before its first mount finished.
		await h.terminal.setVisible(false);
		h.renderer().finishMount();
		await attaching;

		expect(h.sessions).toHaveLength(0);
		expect(h.renderer().disposed).toBe(1);
		// The continuation of a mount nobody waited for installs nothing.
		expect(h.renderer().dataCallbacks).toBe(0);
		expect(h.renderer().keyCallbacks).toBe(0);
	});

	it('a reveal during the release restarts once and keeps the renderer', async () => {
		const h = harness();
		await h.terminal.attach(h.hostEl);
		h.session(0).holdDispose();

		const suspending = h.terminal.setVisible(false);
		// The user came back while the child was still going down.
		const resuming = h.terminal.setVisible(true);
		h.session(0).finishDispose();
		await Promise.all([suspending, resuming]);

		expect(h.session(0).disposed).toBe(1);
		expect(h.sessions).toHaveLength(2);
		expect(h.session(1).started).toBe(1);
		// The suspend that lost the race must not dispose the renderer the
		// reveal is now painting into.
		expect(h.renderers).toHaveLength(1);
		expect(h.renderer().disposed).toBe(0);
	});

	it('ignores frames from a session an earlier generation left behind', async () => {
		const h = harness();
		await h.terminal.attach(h.hostEl);
		const stale = h.session(0);
		await h.terminal.reconnect();

		stale.emit('frame', ...frame('ghost'));
		stale.emit('closed', 'detached');
		h.scheduler.runFrames();

		expect(h.renderer().writes).toEqual([]);
		expect(h.lastStatus().text).toBe('Controlling this pane on local.');

		h.session(1).emit('frame', ...frame('live'));
		h.scheduler.runFrames();
		expect(h.renderer().writes).toEqual(['live']);
	});

	it('shows what the kind refuses the start with, at once and whatever the connection (#183)', async () => {
		for (const reason of ['the runtime has no SSH host', 'herdr-core runtimes are not available in this version of the plugin yet']) {
			const h = harness();
			h.state.refusal = reason;
			await h.terminal.attach(h.hostEl);
			expect(h.sessions).toHaveLength(0);
			// Its own reason, never "waiting for herdr": no connection can cure it.
			expect(h.lastStatus().text).toBe(`Session closed: ${reason}. Reconnect to attach again.`);
			// Reconnect asks the kind again; once it can start, it does.
			h.state.refusal = null;
			await h.terminal.reconnect();
			expect(h.sessions).toHaveLength(1);
		}
	});

	it('reports the endpoint itself when the endpoint is gone', async () => {
		const h = harness();
		h.state.endpoint = null;
		await h.terminal.attach(h.hostEl);

		expect(h.sessions).toHaveLength(0);
		expect(h.lastStatus().text).toContain('the runtime local is no longer configured');
	});
});

describe('PaneTerminal mount and dispose races', () => {
	it('a detach during the mount installs no callbacks and leaves nothing scheduled', async () => {
		const h = harness({ deferMounts: true });
		const attaching = h.terminal.attach(h.hostEl);
		await settle();
		await h.terminal.detach();
		h.renderer().finishMount();
		await attaching;

		expect(h.renderer().dataCallbacks).toBe(0);
		expect(h.renderer().wheelCallbacks).toBe(0);
		expect(h.renderer().disposed).toBe(1);
		expect(h.sessions).toHaveLength(0);
		expect(h.scheduler.pending).toBe(0);
	});

	it('tells the session a reveal is a reveal, and a reconnect or a first open is not', async () => {
		const h = harness();
		await h.terminal.attach(h.hostEl);
		expect(h.session(0).options.revealed).toBeUndefined();
		await h.terminal.setVisible(false);
		await h.terminal.setVisible(true);
		// A `claude` agent stopped while the leaf was hidden stays stopped on this one.
		expect(h.session(1).options.revealed).toBe(true);
		await h.terminal.reconnect();
		expect(h.session(2).options.revealed).toBeUndefined();
	});

	it('a stale mount continuation replays no snapshot into the renderer it lost', async () => {
		const h = harness();
		await h.terminal.attach(h.hostEl);
		h.renderer(0).lines = ['first screen'];

		// Hidden long enough to be given up; the scrollback is carried as text.
		await h.terminal.setVisible(false);
		expect(h.renderer(0).disposed).toBe(1);

		// Revealed: the second renderer is still mounting when the leaf is
		// hidden again, and a third one takes over on the next reveal.
		h.state.deferMounts = true;
		const revealing = h.terminal.setVisible(true);
		await settle();
		h.renderer(1).lines = ['second screen'];
		await h.terminal.setVisible(false);
		h.state.deferMounts = false;
		await h.terminal.setVisible(true);

		h.renderer(1).finishMount();
		await revealing;

		expect(h.renderers).toHaveLength(3);
		expect(h.renderer(1).dataCallbacks).toBe(0);
		expect(h.renderer(1).writes).toEqual([]);
		// The live renderer replayed what the terminal held, line by line, once.
		expect(h.renderer(2).writes).toEqual(['second screen\r\n']);
		expect(h.renderer(2).dataCallbacks).toBe(1);
	});

	it('a mount rejection is reported and spawns no bridge', async () => {
		const h = harness({ deferMounts: true });
		const attaching = h.terminal.attach(h.hostEl);
		await settle();
		h.renderer().failMount(new Error('no WebGL'));
		await attaching;

		expect(h.rendererErrors).toHaveLength(1);
		expect(h.sessions).toHaveLength(0);
		expect(h.lastStatus()).toMatchObject({
			text: 'Session closed: the terminal renderer failed to start. Reconnect to attach again.',
			warning: true,
		});
	});

	it('does not wait for a session that lets go at once before starting the next', async () => {
		const h = harness();
		await h.terminal.attach(h.hostEl);
		const first = h.session(0);
		Object.assign(first, { releasesAtOnce: true });
		first.holdDispose();
		await h.terminal.setIdentity({ paneId: 'w4:p2', mode: 'control', endpointId: 'local' });
		// The old one is still going; the new one started anyway.
		expect(first.disposed).toBe(1);
		expect(h.sessions).toHaveLength(2);
		expect(h.session(1).options.target).toBe('w4:p2');
		expect(h.session(1).started).toBe(1);
		first.finishDispose();
	});

	it('waits for a session that does not say it lets go at once (herdr’s bridge)', async () => {
		const h = harness();
		await h.terminal.attach(h.hostEl);
		h.session(0).holdDispose();
		const switching = h.terminal.setIdentity({ paneId: 'w4:p2', mode: 'control', endpointId: 'local' });
		await settle();
		expect(h.sessions).toHaveLength(1);
		h.session(0).finishDispose();
		await switching;
		expect(h.sessions).toHaveLength(2);
	});

	it('rapid pane switching leaves one bridge, on the pane switched to last', async () => {
		const h = harness();
		await h.terminal.attach(h.hostEl);
		h.session(0).holdDispose();

		const toSecond = h.terminal.setIdentity({
			paneId: 'w4:p2',
			mode: 'control',
			endpointId: 'local',
		});
		const toThird = h.terminal.setIdentity({
			paneId: 'w4:p3',
			mode: 'control',
			endpointId: 'local',
		});
		h.session(0).finishDispose();
		await Promise.all([toSecond, toThird]);

		expect(h.sessions).toHaveLength(2);
		expect(h.session(1).options.target).toBe('w4:p3');
		expect(h.terminal.identity.paneId).toBe('w4:p3');
		expect(h.identityChanges).toEqual([true, true]);
	});

	it('leaves no timer, frame or live session behind after a detach', async () => {
		const h = harness();
		await h.terminal.attach(h.hostEl);

		h.session().emit('frame', ...frame('pending'));
		h.terminal.resize();
		expect(h.scheduler.pending).toBeGreaterThan(0);

		await h.terminal.detach();

		expect(h.scheduler.pending).toBe(0);
		expect(h.session().disposed).toBe(1);
		expect(h.renderer().disposed).toBe(1);

		// And nothing the old session still shouts reaches the renderer.
		h.session().emit('frame', ...frame('after close'));
		h.scheduler.runFrames();
		expect(h.renderer().writes).toEqual([]);
	});
});

describe('PaneTerminal.setIdentity', () => {
	it('clears the previous pane and restarts on a pane switch', async () => {
		const h = harness();
		await h.terminal.attach(h.hostEl);

		await h.terminal.setIdentity({ paneId: 'w4:p9', mode: 'control', endpointId: 'local' });

		// Erase display, then erase scrollback: the previous agent's output is
		// not this agent's.
		expect(h.renderer().writes).toEqual(['\x1b[H\x1b[2J\x1b[3J']);
		expect(h.sessions).toHaveLength(2);
		expect(h.session(1).options.target).toBe('w4:p9');
		expect(h.identityChanges).toEqual([true]);
	});

	it('restarts without clearing when only the mode changed', async () => {
		const h = harness();
		await h.terminal.attach(h.hostEl);

		await h.terminal.setIdentity({ paneId: 'w4:p1', mode: 'observe', endpointId: 'local' });

		expect(h.renderer().writes).toEqual([]);
		expect(h.session(1).options).toMatchObject({ mode: 'observe', takeover: false });
		// An observer never takes the focus and never resizes the pane.
		expect(h.session(1).resizes).toEqual([]);
		expect(h.lastStatus().text).toBe('Observing (read-only) on local.');
		expect(h.identityChanges).toEqual([false]);
	});

	it('does nothing when the identity is the one it already has', async () => {
		const h = harness();
		await h.terminal.attach(h.hostEl);

		await h.terminal.setIdentity({ paneId: 'w4:p1', mode: 'control', endpointId: 'local' });

		expect(h.sessions).toHaveLength(1);
		expect(h.identityChanges).toEqual([]);
	});

	it('takes an identity before the view opens and starts on attach', async () => {
		const h = harness({ identity: { paneId: '' } });
		await h.terminal.setIdentity({ paneId: 'w4:p7', mode: 'control', endpointId: 'local' });
		expect(h.sessions).toHaveLength(0);

		await h.terminal.attach(h.hostEl);
		expect(h.session().options.target).toBe('w4:p7');
	});
});

describe('PaneTerminal.resize', () => {
	it('collapses a burst of resizes into one terminal.resize', async () => {
		const h = harness();
		await h.terminal.attach(h.hostEl);

		h.renderer().fitResult = { cols: 80, rows: 24, cellWidthPx: 8, cellHeightPx: 16 };
		h.terminal.resize();
		h.terminal.resize();
		h.terminal.resize();
		expect(h.scheduler.timers.size).toBe(1);
		h.scheduler.runTimers();

		expect(h.session().resizes).toEqual([
			[100, 40, 8, 16],
			[80, 24, 8, 16],
		]);
	});

	it('tells herdr nothing when the grid did not change', async () => {
		const h = harness();
		await h.terminal.attach(h.hostEl);

		h.terminal.resize();
		h.scheduler.runTimers();

		expect(h.session().resizes).toHaveLength(1);
	});

	it('arms no timer once the terminal is detached', async () => {
		const h = harness();
		await h.terminal.attach(h.hostEl);
		await h.terminal.detach();

		// An `onResize` can still arrive between detach and the view's teardown;
		// it must not leave a debounce timer nothing will cancel.
		h.terminal.resize();

		expect(h.scheduler.pending).toBe(0);
	});
});

describe('the settings-effect matrix (issue #84)', () => {
	it('is one table: setting, effect, whether the session survives, whether a hidden leaf defers', () => {
		expect(TERMINAL_SETTING_EFFECTS).toEqual({
			terminalTheme: { effect: 'theme', keepsSession: true, defersWhenHidden: true },
			terminalCursorStyle: { effect: 'cursor', keepsSession: true, defersWhenHidden: true },
			terminalCursorBlink: { effect: 'cursor', keepsSession: true, defersWhenHidden: true },
			defaultView: { effect: 'view', keepsSession: true, defersWhenHidden: true },
			terminalEngine: { effect: 'engine', keepsSession: false, defersWhenHidden: true },
			terminalFontFamily: {
				effect: 'next-mount',
				keepsSession: true,
				defersWhenHidden: true,
			},
			terminalFontSize: { effect: 'next-mount', keepsSession: true, defersWhenHidden: true },
			terminalScrollbackMb: {
				effect: 'next-mount',
				keepsSession: true,
				defersWhenHidden: true,
			},
			terminalTitleSource: { effect: 'title', keepsSession: true, defersWhenHidden: false },
			cssVariables: { effect: 'theme', keepsSession: true, defersWhenHidden: true },
		});
	});

	it('has a row for every setting a terminal reads, and for the CSS variables', () => {
		expect(Object.keys(TERMINAL_SETTING_EFFECTS).sort()).toEqual(
			[...TERMINAL_SETTING_KEYS, 'cssVariables'].sort(),
		);
		for (const setting of TERMINAL_SETTING_KEYS) {
			expect(effectOf(setting)).toBe(TERMINAL_SETTING_EFFECTS[setting]);
		}
	});

	it('restarts the session for the engine and for nothing else', () => {
		// The contract in `docs/architecture.md`: only an engine change restarts
		// the bridge. The default view is not one — a tab pinned to the terminal
		// is not following it, and a tab that is swaps surface rather than
		// rebuilding the terminal it already shows.
		const restarts = Object.entries(TERMINAL_SETTING_EFFECTS)
			.filter(([, spec]) => !spec.keepsSession)
			.map(([setting]) => setting);
		expect(restarts).toEqual(['terminalEngine']);
	});

	it('defers everything the renderer shows while a leaf is hidden, but never the title', () => {
		const immediate = Object.entries(TERMINAL_SETTING_EFFECTS)
			.filter(([, spec]) => !spec.defersWhenHidden)
			.map(([setting]) => setting);
		expect(immediate).toEqual(['terminalTitleSource']);
	});

	it('runs now when the leaf is visible, whatever the setting', () => {
		for (const setting of Object.keys(TERMINAL_SETTING_EFFECTS) as TerminalSetting[]) {
			expect(planSettingEffect({ setting, hidden: false, suspended: false })).toBe('run');
		}
	});

	it('queues a hidden leaf’s effects and runs the title through anyway', () => {
		expect(
			planSettingEffect({ setting: 'terminalTheme', hidden: true, suspended: false }),
		).toBe('queue');
		expect(planSettingEffect({ setting: 'cssVariables', hidden: true, suspended: false })).toBe(
			'queue',
		);
		expect(
			planSettingEffect({ setting: 'terminalTitleSource', hidden: true, suspended: false }),
		).toBe('run');
	});

	it('drops what a suspended leaf would have queued: its next mount reads the setting', () => {
		expect(planSettingEffect({ setting: 'terminalTheme', hidden: true, suspended: true })).toBe(
			'drop',
		);
		expect(
			planSettingEffect({ setting: 'terminalEngine', hidden: true, suspended: true }),
		).toBe('drop');
	});
});

describe('collapseEffects (issue #84)', () => {
	it('lets an engine change swallow the effects queued beside it', () => {
		expect(collapseEffects(['theme', 'engine', 'cursor'])).toEqual(['engine']);
	});

	it('repaints before it recursors, so the remount cannot undo the cursor', () => {
		expect(collapseEffects(['cursor', 'theme'])).toEqual(['theme', 'cursor']);
	});

	it('collapses a burst of the same effect into one', () => {
		expect(collapseEffects(['theme', 'theme', 'theme'])).toEqual(['theme']);
	});

	it('runs a view swap before the engine rebuild queued beside it', () => {
		// Both halves of the old render mode moved while the leaf was hidden
		// (#104): the surface the tab shows, and the library its terminal draws
		// with. The swap mounts from the current settings, and the rebuild is
		// what a tab that stayed a terminal owes.
		expect(collapseEffects(['engine', 'view'])).toEqual(['view', 'engine']);
		expect(collapseEffects(['theme', 'view', 'cursor'])).toEqual(['view', 'theme', 'cursor']);
	});

	it('drops effects that are never queued, and has nothing to do for an empty set', () => {
		expect(collapseEffects(['title', 'next-mount'])).toEqual([]);
		expect(collapseEffects([])).toEqual([]);
	});
});

describe('SettingEffectQueue (issue #84)', () => {
	const visible = { hidden: false, suspended: false };
	const hidden = { hidden: true, suspended: false };
	const suspended = { hidden: true, suspended: true };

	it('runs a visible leaf’s effects at once and queues nothing', () => {
		const queue = new SettingEffectQueue();

		expect(queue.apply('terminalTheme', visible)).toBe('theme');
		expect(queue.apply('terminalEngine', visible)).toBe('engine');
		expect(queue.apply('terminalFontSize', visible)).toBe('next-mount');
		expect([...queue.queued]).toEqual([]);
		expect(queue.flush()).toEqual([]);
	});

	it('queues what a hidden leaf defers and flushes it collapsed when revealed', () => {
		const queue = new SettingEffectQueue();

		expect(queue.apply('terminalCursorStyle', hidden)).toBeNull();
		expect(queue.apply('terminalTheme', hidden)).toBeNull();
		expect(queue.apply('cssVariables', hidden)).toBeNull();

		// Collapsed order, not arrival order: a remount would undo a cursor
		// applied before it, and the two theme changes cost one repaint.
		expect(queue.flush()).toEqual(['theme', 'cursor']);
		// Flushing empties it: a second reveal owes nothing.
		expect(queue.flush()).toEqual([]);
	});

	it('lets an engine change queued while hidden swallow the rest', () => {
		const queue = new SettingEffectQueue();

		queue.apply('terminalTheme', hidden);
		queue.apply('terminalEngine', hidden);
		queue.apply('terminalCursorBlink', hidden);

		expect(queue.flush()).toEqual(['engine']);
	});

	it('runs the title through a hidden leaf: a background tab’s header is on screen', () => {
		const queue = new SettingEffectQueue();

		expect(queue.apply('terminalTitleSource', hidden)).toBe('title');
		expect([...queue.queued]).toEqual([]);
		expect(queue.flush()).toEqual([]);
	});

	it('drops what a suspended leaf would have queued: its next mount reads the setting', () => {
		const queue = new SettingEffectQueue();

		expect(queue.apply('terminalTheme', suspended)).toBeNull();
		expect(queue.apply('terminalEngine', suspended)).toBeNull();
		expect(queue.flush()).toEqual([]);
	});

	it('forgets the queue on a suspend or a close, whatever was waiting', () => {
		const queue = new SettingEffectQueue();

		queue.apply('terminalTheme', hidden);
		queue.apply('terminalCursorStyle', hidden);
		expect([...queue.queued].sort()).toEqual(['cursor', 'theme']);

		queue.clear();

		expect([...queue.queued]).toEqual([]);
		expect(queue.flush()).toEqual([]);
	});
});

describe('PaneTerminal.apply (issue #84)', () => {
	it('remounts the renderer for a theme and leaves the session running', async () => {
		const h = harness();
		await h.terminal.attach(h.hostEl);
		h.state.rendererOptions = { engine: 'ghostty-web', theme: 'dracula' };

		await h.terminal.apply('theme');
		await settle();

		// ghostty-web cannot repaint in place, so a fresh terminal carries the
		// palette — and the bridge is untouched, so no takeover is re-sent.
		expect(h.renderers).toHaveLength(2);
		expect(h.renderer(0).disposed).toBe(1);
		expect(h.renderer(0).themeRefreshes).toEqual(['dracula']);
		expect(h.renderer(1).options.theme).toBe('dracula');
		expect(h.sessions).toHaveLength(1);
		expect(h.session().disposed).toBe(0);
	});

	it('repaints in place on an engine that can, and mounts nothing', async () => {
		const h = harness();
		await h.terminal.attach(h.hostEl);
		h.renderer(0).inPlaceTheme = true;
		h.state.rendererOptions = { engine: 'xterm.js', theme: 'nord' };

		await h.terminal.apply('theme');
		await settle();

		expect(h.renderer(0).themeRefreshes).toEqual(['nord']);
		expect(h.renderers).toHaveLength(1);
		expect(h.renderer(0).disposed).toBe(0);
	});

	it('refreshes on a CSS variable change even though no setting differs', async () => {
		const h = harness();
		await h.terminal.attach(h.hostEl);

		// Twice, with the settings untouched: the vault's variables moved under
		// the renderer, which no comparison of our own values would notice.
		await h.terminal.apply('theme');
		await settle();
		await h.terminal.apply('theme');
		await settle();

		expect(h.renderers).toHaveLength(3);
		expect(h.sessions).toHaveLength(1);
	});

	it('applies the cursor in place, touching neither the renderer nor the bridge', async () => {
		const h = harness();
		await h.terminal.attach(h.hostEl);
		h.state.cursor = { cursorStyle: 'bar', cursorBlink: true };

		await h.terminal.apply('cursor');

		expect(h.renderer(0).cursors).toEqual([{ cursorStyle: 'bar', cursorBlink: true }]);
		expect(h.renderers).toHaveLength(1);
		expect(h.sessions).toHaveLength(1);
		expect(h.session().disposed).toBe(0);
	});

	it('mounts the other library for an engine change and restarts the bridge', async () => {
		const h = harness();
		await h.terminal.attach(h.hostEl);
		h.state.rendererOptions = { engine: 'xterm.js', theme: 'obsidian' };

		await h.terminal.apply('engine');

		expect(h.renderers).toHaveLength(2);
		expect(h.renderer(1).options.engine).toBe('xterm.js');
		expect(h.sessions).toHaveLength(2);
		expect(h.session(0).disposed).toBe(1);
		expect(h.session(1).started).toBe(1);
	});

	it('leaves one renderer and one live bridge after rapid engine changes', async () => {
		const h = harness();
		await h.terminal.attach(h.hostEl);

		// Both without awaiting: the second lands inside the first's `stopSession`.
		const first = h.terminal.apply('engine');
		const second = h.terminal.apply('engine');
		await Promise.all([first, second]);
		await settle();

		// The overtaken start re-checks the generation and never spawns, so the
		// tab is left with exactly one bridge and one terminal.
		expect(h.sessions).toHaveLength(2);
		expect(h.session(0).disposed).toBe(1);
		expect(h.session(1).disposed).toBe(0);
		expect(h.session(1).started).toBe(1);
		expect(h.renderers.filter((renderer) => renderer.disposed === 0)).toHaveLength(1);
	});

	it('writes frames that arrive during a remount into the terminal on screen', async () => {
		const h = harness();
		await h.terminal.attach(h.hostEl);
		// The replacement holds its mount open, which is where the frame lands.
		h.state.deferMounts = true;

		void h.terminal.apply('theme');
		await settle();
		h.session().emit('frame', ...frame('hello', 2));
		h.scheduler.runFrames();

		// Held while the replacement is still mounting (#89): a write that beat
		// the snapshot replay into it would print new output above old.
		expect(h.renderer(1).writes).toEqual([]);
		expect(h.renderer(0).writes).toEqual([]);

		h.renderer(1).finishMount();
		await settle();
		expect(h.renderer(1).writes).toEqual(['hello']);
		expect(h.sessions).toHaveLength(1);
	});

	it('never takes a pane over on behalf of an observer', async () => {
		const h = harness({ identity: { mode: 'observe' } });
		await h.terminal.attach(h.hostEl);

		await h.terminal.apply('theme');
		await settle();
		await h.terminal.apply('cursor');

		// The rebuild stopped at the renderer: the same observing bridge, still
		// spawned without `--takeover`.
		expect(h.sessions).toHaveLength(1);
		expect(h.session().disposed).toBe(0);
		expect(h.session().options.mode).toBe('observe');
		expect(h.session().options.takeover).toBe(false);

		// And the engine change, which does respawn, respawns as an observer.
		await h.terminal.apply('engine');
		expect(h.sessions).toHaveLength(2);
		expect(h.session(1).options.mode).toBe('observe');
		expect(h.session(1).options.takeover).toBe(false);
	});

	it('does nothing at all for a suspended terminal', async () => {
		const h = harness();
		await h.terminal.attach(h.hostEl);
		await h.terminal.setVisible(false);
		expect(h.terminal.suspended).toBe(true);

		await h.terminal.apply('theme');
		await h.terminal.apply('cursor');
		await h.terminal.apply('engine');
		await settle();

		// Nothing mounted, nothing spawned: the mount on reveal reads the settings.
		expect(h.renderers).toHaveLength(1);
		expect(h.sessions).toHaveLength(1);
	});

	it('leaves the title and the next-mount settings to the view and to the next mount', async () => {
		const h = harness();
		await h.terminal.attach(h.hostEl);

		await h.terminal.apply('title');
		await h.terminal.apply('next-mount');
		await settle();

		expect(h.renderers).toHaveLength(1);
		expect(h.sessions).toHaveLength(1);
		expect(h.renderer(0).themeRefreshes).toEqual([]);
		expect(h.renderer(0).cursors).toEqual([]);
	});
});

/**
 * The lifecycle races the review of PR #89 turned up: a settings effect landing
 * inside the first mount, bytes coalesced but not yet painted when the renderer
 * is replaced, a release that rejects, and the order a replacement terminal is
 * written in. Each is a full stop for the user — a blank tab, lost output, a
 * leaked renderer, scrollback printed under the output that came after it.
 */
describe('PaneTerminal lifecycle races (PR #89 review)', () => {
	it('spawns the bridge when a theme effect lands inside the first mount', async () => {
		const h = harness({ deferMounts: true });
		const attaching = h.terminal.attach(h.hostEl);
		await settle();

		// The vault's CSS changed while the first terminal was still mounting.
		// The remount must not pull the renderer out from under the start, or
		// nothing ever attaches and the leaf stays blank.
		h.state.deferMounts = false;
		void h.terminal.apply('theme');
		await settle();
		h.renderer(0).finishMount();
		await attaching;
		await settle();

		expect(h.sessions).toHaveLength(1);
		expect(h.session().started).toBe(1);
		// And the terminal on screen is the one the theme change built.
		expect(h.renderers).toHaveLength(2);
		expect(h.renderer(0).disposed).toBe(1);
		expect(h.renderer(1).disposed).toBe(0);
		expect(h.renderer(1).dataCallbacks).toBe(1);
	});

	it('flushes coalesced bytes into the terminal a theme remount snapshots', async () => {
		const h = harness();
		await h.terminal.attach(h.hostEl);

		// A frame that arrived just before the theme change and never got its
		// animation frame: it is in the buffer, not in the terminal.
		h.session().emit('frame', ...frame('last word', 2));
		await h.terminal.apply('theme');
		await settle();

		expect(h.renderer(0).writes).toEqual(['last word']);
		expect(h.renderer(1).writes).toEqual([]);
		expect(h.scheduler.pending).toBe(0);
	});

	it('flushes coalesced bytes before an engine rebuild snapshots the terminal', async () => {
		const h = harness();
		await h.terminal.attach(h.hostEl);

		h.session().emit('frame', ...frame('last word', 2));
		h.state.rendererOptions = { engine: 'xterm.js', theme: 'obsidian' };
		await h.terminal.apply('engine');
		await settle();

		expect(h.renderer(0).writes).toEqual(['last word']);
		expect(h.renderer(1).writes).toEqual([]);
	});

	it('disposes the renderer even when releasing the session fails', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const h = harness();
		await h.terminal.attach(h.hostEl);
		h.session().disposeError = new Error('the bridge would not go down');

		await expect(h.terminal.detach()).resolves.toBeUndefined();

		expect(h.session().disposed).toBe(1);
		expect(h.renderer().disposed).toBe(1);
		expect(h.scheduler.pending).toBe(0);
		expect(warn).toHaveBeenCalled();

		// And nothing the abandoned bridge still shouts reaches the renderer.
		h.session().emit('frame', ...frame('after close'));
		h.scheduler.runFrames();
		expect(h.renderer().writes).toEqual([]);
		warn.mockRestore();
	});

	it('replays the carried scrollback before the frames that arrived during the remount', async () => {
		const h = harness();
		await h.terminal.attach(h.hostEl);
		h.renderer(0).lines = ['old scrollback'];
		h.state.deferMounts = true;

		void h.terminal.apply('theme');
		await settle();
		// The pane kept talking while the replacement was mounting.
		h.session().emit('frame', ...frame('live output', 2));
		h.scheduler.runFrames();
		h.renderer(1).finishMount();
		await settle();

		expect(h.renderer(1).writes).toEqual(['old scrollback\r\n', 'live output']);
	});
});

describe('PaneTerminal on a raw-byte session (herdr-core)', () => {
	it('returns credit for bytes written, and for bytes a full repaint dropped', async () => {
		const h = harness({ hcLike: true });
		await h.terminal.attach(h.hostEl);
		const session = h.hcSession();
		session.emit('frame', ...frame('abc', 1));
		session.emit('frame', ...frame('\x18paint', 2, true));
		expect(session.consumedBytes).toEqual([3]);
		h.scheduler.runFrames();
		expect(h.renderer().writes.at(-1)).toBe('\x18paint');
		expect(session.consumedBytes).toEqual([3, 6]);
	});

	it('sends emulator replies through reply, typing through input, and neither from an observer', async () => {
		const h = harness({ hcLike: true });
		await h.terminal.attach(h.hostEl);
		h.renderer().dataListener?.('ls');
		h.renderer().replyListener?.('\x1b[?1;2c');
		expect(h.hcSession().inputs).toEqual(['ls']);
		expect(h.hcSession().replies).toEqual(['\x1b[?1;2c']);

		const o = harness({ hcLike: true, identity: { mode: 'observe' } });
		await o.terminal.attach(o.hostEl);
		o.renderer().dataListener?.('ls');
		o.renderer().replyListener?.('\x1b[0n');
		expect(o.hcSession().inputs).toEqual([]);
		expect(o.hcSession().replies).toEqual([]);
	});

	it('a session without reply gets replies as input, as herdr always did', async () => {
		const h = harness();
		await h.terminal.attach(h.hostEl);
		h.renderer().replyListener?.('\x1b[0n');
		expect(h.session().inputs).toEqual(['\x1b[0n']);
	});

	it('an observer draws at the shared grid and never resizes it', async () => {
		const h = harness({ hcLike: true, identity: { mode: 'observe' } });
		await h.terminal.attach(h.hostEl);
		h.hcSession().emit('grid', 120, 30);
		expect(h.renderer().gridResizes).toEqual([[120, 30]]);
		// A container resize fits, then goes back to the shared grid.
		h.terminal.resize();
		h.scheduler.runTimers();
		expect(h.renderer().gridResizes).toEqual([[120, 30], [120, 30]]);
		expect(h.hcSession().resizes).toEqual([]);
	});

	it('a controller follows another viewer\'s grid until it has the size back', async () => {
		const h = harness({ hcLike: true });
		await h.terminal.attach(h.hostEl);
		const session = h.hcSession();
		const sent = session.resizes.length;
		session.emit('grid', 200, 50);
		expect(h.renderer().gridResizes).toEqual([[200, 50]]);
		// Its own grid again (100x40, the fit): back to fitting, nothing sent.
		session.emit('grid', 100, 40);
		h.terminal.resize();
		h.scheduler.runTimers();
		expect(h.renderer().gridResizes).toEqual([[200, 50]]);
		expect(session.resizes.length).toBe(sent);
	});

	it('clears a close when the session attached again by itself', async () => {
		const h = harness({ hcLike: true });
		await h.terminal.attach(h.hostEl);
		h.hcSession().emit('closed', 'herdr-core connection lost: gone; trying again');
		expect(h.lastStatus().warning).toBe(true);
		h.hcSession().emit('reopened');
		expect(h.lastStatus()).toMatchObject({ text: 'Controlling this pane on local.', warning: false });
	});

	it('tells every session whether a person is looking, including the next one', async () => {
		const h = harness({ hcLike: true });
		await h.terminal.attach(h.hostEl);
		expect(h.hcSession().looking).toEqual([false]);
		h.terminal.setLooking(true);
		h.terminal.setLooking(true);
		expect(h.hcSession().looking).toEqual([false, true]);
		await h.terminal.reconnect();
		expect(h.hcSession(1).looking).toEqual([true]);
	});

	it('a host with no box does not size the shared terminal until it has a real fit', async () => {
		const h = harness({ hcLike: true, deferMounts: true });
		// The renderer measures nothing: a hidden host.
		const attaching = h.terminal.attach(h.hostEl);
		await settle();
		h.renderer().fitResult = { cols: 0, rows: 0, cellWidthPx: 0, cellHeightPx: 0 };
		h.renderer().finishMount();
		await attaching;
		const session = h.hcSession();
		expect(session.options).toMatchObject({ cols: 80, rows: 24, provisionalSize: true });
		expect(session.resizes).toEqual([]);
		// The shared grid is drawn even when it equals the placeholder.
		session.emit('grid', 80, 24);
		expect(h.renderer().gridResizes).toEqual([[80, 24]]);
		// The first measured fit is sent, though it equals the placeholder.
		h.renderer().fitResult = { cols: 80, rows: 24, cellWidthPx: 8, cellHeightPx: 16 };
		h.terminal.resize();
		h.scheduler.runTimers();
		expect(session.resizes).toEqual([[80, 24, 8, 16]]);
		// From then on, an unchanged fit is not news.
		h.terminal.resize();
		h.scheduler.runTimers();
		expect(session.resizes).toHaveLength(1);
	});

	it('a host with a box sizes the session at once, as before', async () => {
		const h = harness({ hcLike: true });
		await h.terminal.attach(h.hostEl);
		expect(h.hcSession().options).not.toHaveProperty('provisionalSize');
		expect(h.hcSession().resizes).toEqual([[100, 40, 8, 16]]);
	});

	it('tells a session with focus about the keyboard focus, and drops the engine’s own reports', async () => {
		const h = harness({ hcLike: true });
		await h.terminal.attach(h.hostEl);
		h.terminal.setFocused(true);
		h.terminal.setFocused(true);
		h.terminal.setFocused(false);
		expect(h.hcSession().focuses).toEqual([true, false]);
		// xterm.js's focus reports would reach the program a second time.
		h.renderer().replyListener?.('\x1b[I');
		h.renderer().replyListener?.('\x1b[O');
		h.renderer().replyListener?.('\x1b[?1;2c');
		expect(h.hcSession().replies).toEqual(['\x1b[?1;2c']);
		// An observer has no focus to give.
		const o = harness({ hcLike: true, identity: { mode: 'observe' } });
		await o.terminal.attach(o.hostEl);
		o.terminal.setFocused(true);
		expect(o.hcSession().focuses).toEqual([]);
	});

	it('a session without focus keeps the engine’s focus reports (herdr)', async () => {
		const h = harness();
		await h.terminal.attach(h.hostEl);
		h.terminal.setFocused(true);
		h.renderer().replyListener?.('\x1b[I');
		expect(h.session().inputs).toEqual(['\x1b[I']);
	});

	it('asks for a fresh paint when the renderer is rebuilt under the live session', async () => {
		const h = harness({ hcLike: true });
		await h.terminal.attach(h.hostEl);
		await h.terminal.apply('theme');
		await settle();
		expect(h.renderers).toHaveLength(2);
		expect(h.sessions).toHaveLength(1);
		expect(h.hcSession().repaints).toBe(1);
	});
});

describe('PaneTerminal wheel on a session with no server-side scroll', () => {
	/** A pixel notch of three 16 px lines, the harness renderer's cell height. */
	const notch = (deltaY: number): WheelEvent =>
		({ deltaY, deltaMode: 0, clientX: 0, clientY: 0, shiftKey: false, altKey: false, ctrlKey: false, metaKey: false }) as unknown as WheelEvent;

	it('sends SGR wheel reports when the program asked for mouse reports', async () => {
		const h = harness({ hcLike: true });
		await h.terminal.attach(h.hostEl);
		h.session().emit('frame', ...frame('\x1b[?1049h\x1b[?1000h\x1b[?1003h\x1b[?1006h'));
		h.scheduler.runFrames();

		const consumed = h.renderer().wheelListener?.(notch(-48));

		expect(consumed).toBe(true);
		expect(h.session().inputs.at(-1)).toBe('\x1b[<64;1;1M'.repeat(3));
	});

	it('caps the reports one emission sends', async () => {
		const h = harness({ hcLike: true });
		await h.terminal.attach(h.hostEl);
		h.session().emit('frame', ...frame('\x1b[?1000h\x1b[?1006h'));
		h.scheduler.runFrames();

		h.renderer().wheelListener?.(notch(16 * 40));

		expect(h.session().inputs.at(-1)).toBe('\x1b[<65;1;1M'.repeat(MAX_WHEEL_REPORTS));
	});

	it('leaves the wheel to the renderer for a program that asked for none', async () => {
		const h = harness({ hcLike: true });
		await h.terminal.attach(h.hostEl);
		const before = h.session().inputs.length;

		const consumed = h.renderer().wheelListener?.(notch(-48));

		expect(consumed).toBe(false);
		expect(h.session().inputs).toHaveLength(before);
	});

	it('never reports from an observer', async () => {
		const h = harness({ hcLike: true, identity: { mode: 'observe' } });
		await h.terminal.attach(h.hostEl);
		h.session().emit('frame', ...frame('\x1b[?1000h\x1b[?1006h'));
		h.scheduler.runFrames();
		const before = h.session().inputs.length;

		expect(h.renderer().wheelListener?.(notch(-48))).toBe(false);
		expect(h.session().inputs).toHaveLength(before);
	});
});
