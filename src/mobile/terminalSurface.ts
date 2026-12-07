/**
 * The terminal of an agent on mobile (ADR-0012, ADR-0013): the herdr-core
 * terminal, attached live through the relay, in the session tab.
 *
 * Nothing here is a second terminal. It is the desktop tab's lifecycle
 * (`PaneTerminal`), over the desktop tab's attach session
 * (`HcTerminalSession`) and the xterm.js renderer, every tab attached on the
 * connection's one terminal socket to the relay, as desktop has one terminal
 * link per runtime (ADR-0020). What this file adds is what a phone needs
 * around them:
 *
 * - **The relay.** The tabs share one socket of their own beside the event
 *   connection's, with the same keys (`connection.transport()`); the relay
 *   runs one `hc connect` per socket.
 * - **The engine.** xterm.js always: ghostty-web decodes its wasm with Node's
 *   zlib, which a phone does not have.
 * - **Coming back.** Obsidian freezes in the background and the socket drops,
 *   or worse, looks open and carries nothing. The session redials by itself
 *   with a backoff, but a person who just unlocked the phone should not wait
 *   out a 30 s backoff, so coming back after a while, or to a closed session,
 *   attaches again at once; the core's first paint brings the screen back.
 * - **A hidden tab** (a note in front of it) gives the socket and the renderer
 *   back after a grace period, and takes them again when it is shown.
 * - **The status strip** shows only when something is wrong, with a button to
 *   attach again.
 *
 * Input from a phone is two modules on top: the key bar and the Ctrl and Alt latches
 * (`terminalInput.ts`, which wraps the renderer this file builds) and finger
 * scrolling (`touchScroll.ts`).
 */
import { terminalDictation } from '../voice/terminalDictation';
import { endpointOf } from '../connection';
import type { TerminalStartOptions } from '../bridge/terminalSession';
import { HcTerminalSession, type HcSessionTimers } from '../hc/terminalSession';
import type { HcTerminalLink } from '../hc/terminalLink';
import type { RelayTransport } from './connection';
import { terminalRetry } from './relayState';
import {
	PaneTerminal,
	type PaneSession,
	type PaneTerminalScheduler,
	type StatusLine,
} from '../views/paneTerminal';
import type { RendererOptions, TerminalRenderer } from '../views/renderer/TerminalRenderer';
import { XtermJsRenderer } from '../views/renderer/xtermJs';
import type { SessionSurface, SessionSurfaceContext, SessionSurfaceFactory } from './sessionView';
import { Notice } from 'obsidian';
import { buildKeyBar, MobileInputRenderer, ModifierLatch } from './terminalInput';
import { attachTouchScroll, type TouchGestures } from './touchScroll';

/** Where this device keeps whether the key bar's second row is open. */
const KEYBAR_EXPANDED_KEY = 'gjetr-keybar-expanded';

/** Back after this long in the background: attach again rather than trust the socket. */
export const RESUME_REATTACH_MS = 10_000;
/** How long a tab with no box keeps its socket and renderer. */
export const HIDDEN_GRACE_MS = 30_000;
/** A phone's terminal: small enough for an agent's TUI to fit, large enough to read. */
export const MOBILE_FONT_SIZE = 13;
/** About 3000 lines of scrollback in xterm.js (`scrollbackLines`), above the core's 2000-line first paint. */
const MOBILE_SCROLLBACK_BYTES = 5_000_000;

/** The window parts the surface listens to and times on; injected for the tests. */
export interface SurfaceWindow {
	readonly document: {
		readonly visibilityState: string;
		addEventListener(type: string, listener: () => void): void;
		removeEventListener(type: string, listener: () => void): void;
	};
	setTimeout(callback: () => void, ms: number): number;
	clearTimeout(handle: number): void;
	requestAnimationFrame(callback: () => void): number;
	cancelAnimationFrame(handle: number): void;
}

/** Watches an element's box; the DOM's `ResizeObserver` in the app. */
export type BoxObserver = (element: HTMLElement, changed: () => void) => () => void;

export interface TerminalSurfaceDeps {
	window: SurfaceWindow;
	/** The attach session for one start, dialling the relay through `transport`. */
	createSession(options: TerminalStartOptions, transport: RelayTransport, timers: HcSessionTimers): PaneSession;
	createRenderer(options: RendererOptions): TerminalRenderer;
	observeBox: BoxObserver;
	/** Finger scrolling on the terminal's element; a tap calls `onTap`. Returns the teardown. */
	attachTouch(host: HTMLElement, gestures: TouchGestures): () => void;
	now(): number;
	/** Puts text on the system clipboard. */
	copy(text: string): Promise<void>;
	/** Tells the user something in passing: an Obsidian notice. */
	notify(message: string): void;
}

/** Said when the clipboard took the selection, and when it refused. */
export const COPIED_MESSAGE = 'Copied';
export const COPY_REFUSED_MESSAGE = "Couldn't copy: the clipboard refused.";

/** What the strip under the terminal says, or null when all is well. */
export interface MobileStatus {
	text: string;
	detail: string | null;
	/** The strip's button: "Reconnect" unless the line names another. */
	action?: 'tui';
}

/** The desktop strip's words, shown only when the user has something to see. */
export function mobileStatus(line: StatusLine): MobileStatus | null {
	if (!line.warning) return null;
	// "Reconnect" is a header action on desktop; here it is the strip's button.
	const text = line.text.replace(/ Reconnect to attach again\.$/, '');
	return { text, detail: line.detail, ...(line.action === 'tui' ? { action: 'tui' as const } : {}) };
}

/**
 * What a phone's terminal tab says on a controlled agent's stream face
 * (ADR-0021), attaching nothing: its screen is Claude's protocol, and a key
 * typed there reaches the protocol, or a shell after a rapid loss.
 */
export const MOBILE_CONTROLLED_STATUS: StatusLine = {
	text: "This agent runs controlled: its terminal carries Claude's protocol, which is never typed into. Use the native view, or open it as a TUI.",
	warning: true,
	detail: null,
	action: 'tui',
};

/** The refusal for a pane by the face its record says, or null; undefined (not listed yet) is asked again later. */
export function mobileAttachRefusal(face: 'stream' | 'tui' | null | undefined): StatusLine | null {
	return face === 'stream' ? MOBILE_CONTROLLED_STATUS : null;
}

function defaultDeps(container: HTMLElement): TerminalSurfaceDeps {
	const win = container.win;
	return {
		window: win,
		createSession: (options, transport, timers) =>
			new HcTerminalSession({
				// Every tab on the connection's one terminal socket (ADR-0020).
				...(transport.link ? { link: transport.link } : {}),
				// The relay runs `hc connect` itself; this only names the transport.
				argv: ['relay', transport.url],
				target: options.target,
				mode: options.mode,
				cols: options.cols,
				rows: options.rows,
				provisionalSize: options.provisionalSize,
				spawn: transport.spawn,
				timers,
				retryAfter: () => terminalRetry(transport.lastClose(), transport.hostLabel),
			}),
		createRenderer: (options) => new XtermJsRenderer(options),
		observeBox: (element, changed) => {
			const observer = new ResizeObserver(() => changed());
			observer.observe(element);
			return () => observer.disconnect();
		},
		attachTouch: attachTouchScroll,
		now: () => Date.now(),
		copy: (text) => win.navigator.clipboard.writeText(text),
		notify: (message) => {
			new Notice(message);
		},
	};
}

export class MobileTerminalSurface implements SessionSurface {
	private terminal: PaneTerminal | null = null;
	private renderer: MobileInputRenderer | null = null;
	/** The key bar's Ctrl, shared by every renderer this tab mounts. */
	private readonly latch = new ModifierLatch();
	/** The key bar's Alt, likewise. */
	private readonly alt = new ModifierLatch();
	/** Whether the terminal's text field has the focus, i.e. the keyboard is up. */
	private focused = false;
	private hostEl: HTMLElement | null = null;
	private statusEl: HTMLElement | null = null;
	/** The Copy bar over the terminal; empty, and so not shown, while nothing is selected. */
	private selectionEl: HTMLElement | null = null;
	/** Whether a touch selection is on screen, made or being made. */
	private selected = false;
	private readonly releases: (() => void)[] = [];
	/** When the document was last hidden; null while it is visible. */
	private hiddenSince: number | null = null;
	/** The suspend timer of a tab with no box; null when none runs. */
	private graceTimer: number | null = null;
	private suspended = false;
	/** The latest status, for the strip and for "attach again when back". */
	private status: MobileStatus | null = null;
	private deps: TerminalSurfaceDeps | null = null;
	/** The connection's terminal link this tab attaches on, when it has one. */
	private link: HcTerminalLink | null = null;

	constructor(
		private readonly context: SessionSurfaceContext,
		private readonly injected?: TerminalSurfaceDeps,
	) {}

	mount(container: HTMLElement): void {
		const deps = this.injected ?? defaultDeps(container);
		this.deps = deps;
		const win = deps.window;
		const { connection, paneId } = this.context;
		container.addClass('herdr-mobile-terminal');
		// Empty, and so not shown (`:empty` in styles.css), while all is well.
		this.statusEl = container.createDiv({ cls: 'herdr-mobile-terminal-status' });
		const hostEl = container.createDiv({ cls: ['herdr-terminal-host', 'herdr-mobile-terminal-host'] });
		this.hostEl = hostEl;
		// Over the terminal, not beside it: showing it must not change the grid.
		this.selectionEl = container.createDiv({
			cls: 'herdr-mobile-terminal-selection',
			attr: { role: 'toolbar', 'aria-label': 'Selection' },
		});
		const transport = connection.transport();
		this.link = transport.link ?? null;
		const timers: HcSessionTimers = {
			setTimeout: (callback, ms) => win.setTimeout(callback, ms),
			clearTimeout: (handle) => win.clearTimeout(handle as number),
		};
		const scheduler: PaneTerminalScheduler = {
			requestAnimationFrame: (callback) => win.requestAnimationFrame(callback),
			cancelAnimationFrame: (handle) => win.cancelAnimationFrame(handle),
			setTimeout: (callback, ms) => win.setTimeout(callback, ms),
			clearTimeout: (handle) => win.clearTimeout(handle),
		};
		const endpoint = endpointOf(connection.runtime);
		const terminal = new PaneTerminal({
			identity: { paneId, mode: 'control', endpointId: endpoint.id },
			host: {
				rendererOptions: () => ({
					engine: 'xterm.js',
					// This phone's choice (ADR-0015), read at each build of the renderer.
					theme: this.context.phone?.().terminalTheme ?? 'obsidian',
					fontSize: this.context.phone?.().terminalFontSize ?? MOBILE_FONT_SIZE,
					// The desktop's font (ADR-0015); blank is Obsidian's monospace one.
					fontFamily: this.context.phone?.().terminalFontFamily ?? '',
					scrollback: MOBILE_SCROLLBACK_BYTES,
				}),
				cursorOptions: () => ({ cursorStyle: 'block', cursorBlink: false }),
				// The tab stays on the connection it was mounted with; a new one remounts it.
				endpointFor: () => endpoint,
				perfEnabled: () => false,
				onStatus: (line) => this.showStatus(mobileStatus(line)),
				onStarted: () => undefined,
				onRendererError: (error) => console.warn('Gjetr: the terminal renderer failed to start', error),
				onIdentityChanged: () => undefined,
				// Never a controlled agent's stream face (ADR-0021); the session drops its keys as well.
				attachRefusal: (pane) => mobileAttachRefusal(connection.scope.controlledFace(pane)),
			},
			scheduler,
			createSession: (options) => deps.createSession(options, transport, timers),
			createRenderer: (options) => {
				const renderer = new MobileInputRenderer(deps.createRenderer(options), this.latch, this.alt);
				this.renderer = renderer;
				return renderer;
			},
			macOS: false,
		});
		this.terminal = terminal;
		// Asked again whenever the pane's record moves, the first listing included.
		this.releases.push(
			connection.scope.onIngested((address) => {
				if (address === null || address === paneId) this.run('check', () => terminal.recheckRefusal());
			}),
		);

		this.listen(hostEl, 'compositionstart', () => terminal.setComposing(true));
		this.listen(hostEl, 'compositionend', () => terminal.setComposing(false));
		this.listen(hostEl, 'focusin', () => {
			this.focused = true;
			terminal.setFocused(true);
		});
		this.listen(hostEl, 'focusout', (event) => {
			this.focused = hostEl.contains((event as FocusEvent).relatedTarget as Node | null);
			terminal.setFocused(this.focused);
		});
		const dictation = terminalDictation({
			app: this.context.app,
			target: () => paneId,
			paste: (text) => terminal.paste(text),
			focusRoot: () => hostEl,
		});
		dictation.input.mountBar(container);
		this.releases.push(() => dictation.leave());
		this.releases.push(
			buildKeyBar(container, {
				fillSlot: (slot) => dictation.input.mountButton(slot),
				send: (key) => void this.renderer?.sendKey(key),
				toggleKeyboard: () => this.toggleKeyboard(),
				latch: this.latch,
				alt: this.alt,
				// Open or folded as it was last left on this device.
				expanded: this.context.app.loadLocalStorage(KEYBAR_EXPANDED_KEY) === true,
				onExpand: (expanded) => this.context.app.saveLocalStorage(KEYBAR_EXPANDED_KEY, expanded || null),
				setTimeout: (callback, ms) => win.setTimeout(callback, ms),
				clearTimeout: (handle) => win.clearTimeout(handle),
			}),
		);
		this.releases.push(
			deps.attachTouch(hostEl, {
				tap: () => this.onTap(),
				selection: {
					start: (x, y) => this.startSelection(x, y),
					extend: (x, y) => this.renderer?.extendSelection(x, y),
					end: () => this.offerSelection(),
				},
			}),
		);
		const onVisibility = (): void => this.onDocumentVisibility();
		win.document.addEventListener('visibilitychange', onVisibility);
		this.releases.push(() => win.document.removeEventListener('visibilitychange', onVisibility));
		this.releases.push(
			deps.observeBox(hostEl, () => {
				this.onBox();
				terminal.resize();
			}),
		);
		if (win.document.visibilityState !== 'visible') this.hiddenSince = deps.now();
		this.updateLooking();
		this.run('attach', () => terminal.attach(hostEl));
	}

	unmount(): void {
		for (const release of this.releases.splice(0)) release();
		this.clearGrace();
		const terminal = this.terminal;
		this.terminal = null;
		this.renderer = null;
		this.hostEl = null;
		this.statusEl = null;
		this.selectionEl = null;
		this.selected = false;
		if (terminal) this.run('detach', () => terminal.detach());
	}

	/** A tap drops a selection first; with none, it raises the keyboard. */
	private onTap(): void {
		if (this.selected) {
			this.dropSelection();
			return;
		}
		this.renderer?.requestKeyboard();
	}

	/** The hold: a selection starts under the finger, and an older one's bar goes. */
	private startSelection(x: number, y: number): boolean {
		const renderer = this.renderer;
		if (!renderer) return false;
		this.selectionEl?.empty();
		this.selected = renderer.startSelection(x, y);
		return this.selected;
	}

	/** The finger lifted on a selection: offer Copy, or drop a selection of nothing. */
	private offerSelection(): void {
		const el = this.selectionEl;
		const text = this.renderer?.selectionText() ?? '';
		if (!el || text.length === 0) {
			this.dropSelection();
			return;
		}
		el.empty();
		const copy = el.createEl('button', { cls: ['herdr-mobile-terminal-copy', 'mod-cta'], text: 'Copy' });
		const cancel = el.createEl('button', {
			cls: 'herdr-mobile-terminal-copy-cancel',
			text: 'Cancel',
		});
		// A press on the bar keeps the focus, and with it the keyboard, where it is.
		for (const button of [copy, cancel]) button.addEventListener('mousedown', (event) => event.preventDefault());
		copy.addEventListener('click', () => void this.copySelection());
		cancel.addEventListener('click', () => this.dropSelection());
	}

	/** Copy: the selection as the renderer reads it now, onto the clipboard. */
	private async copySelection(): Promise<void> {
		const deps = this.deps;
		const text = this.renderer?.selectionText() ?? '';
		this.dropSelection();
		if (!deps || text.length === 0) return;
		try {
			await deps.copy(text);
			deps.notify(COPIED_MESSAGE);
		} catch {
			deps.notify(COPY_REFUSED_MESSAGE);
		}
	}

	private dropSelection(): void {
		this.selected = false;
		this.renderer?.clearSelection();
		this.selectionEl?.empty();
	}

	/** Attaches again now: the strip's button, and coming back to the app. */
	reconnect(): void {
		const terminal = this.terminal;
		if (!terminal) return;
		this.run('reconnect', () => terminal.reconnect());
	}

	/** The bar's keyboard key: down when it is up, up when it is down. */
	private toggleKeyboard(): void {
		const host = this.hostEl;
		if (!host) return;
		if (!this.focused) {
			this.renderer?.requestKeyboard();
			return;
		}
		const active = host.ownerDocument.activeElement as HTMLElement | null;
		if (active && host.contains(active)) active.blur();
	}

	private listen(target: HTMLElement, type: string, handler: (event: Event) => void): void {
		target.addEventListener(type, handler);
		this.releases.push(() => target.removeEventListener(type, handler));
	}

	private showStatus(status: MobileStatus | null): void {
		this.status = status;
		const el = this.statusEl;
		if (!el) return;
		el.empty();
		if (!status) return;
		// A relay that refused this phone's key: only a new pairing helps.
		const { connection } = this.context;
		const issue = connection.relayIssue;
		if (issue?.pairAgain) {
			el.createDiv({ cls: 'herdr-mobile-terminal-status-text', text: issue.text });
			const pair = el.createEl('button', { cls: 'herdr-mobile-terminal-reconnect', text: 'Pair again' });
			pair.addEventListener('click', () => connection.pairAgain());
			return;
		}
		const text = el.createDiv({ cls: 'herdr-mobile-terminal-status-text', text: status.text });
		if (status.detail) text.createDiv({ cls: 'herdr-mobile-terminal-status-detail', text: status.detail });
		if (status.action === 'tui') {
			// A controlled agent's stream face: attaching again changes nothing, the switch does.
			const switchControlled = this.context.switchControlled;
			if (!switchControlled) return;
			const open = el.createEl('button', { cls: 'herdr-mobile-terminal-reconnect', text: 'Open as TUI' });
			open.addEventListener('click', () => switchControlled('tui'));
			return;
		}
		const button = el.createEl('button', { cls: 'herdr-mobile-terminal-reconnect', text: 'Reconnect' });
		button.addEventListener('click', () => this.reconnect());
	}

	/**
	 * Coming back to the app. A socket that lived through a long freeze is not
	 * to be trusted, and a closed session's retry may be far off: attach again.
	 */
	private onDocumentVisibility(): void {
		const deps = this.deps;
		if (!deps || !this.terminal) return;
		const visible = deps.window.document.visibilityState === 'visible';
		this.updateLooking();
		if (!visible) {
			this.hiddenSince ??= deps.now();
			return;
		}
		const since = this.hiddenSince;
		this.hiddenSince = null;
		if (this.suspended) return;
		const away = since === null ? 0 : deps.now() - since;
		// A socket that lived through a long freeze is not trusted: the tabs
		// come back on a fresh one, dialled once for all of them.
		if (away >= RESUME_REATTACH_MS) this.link?.drop('back after a while in the background');
		if (away >= RESUME_REATTACH_MS || this.status !== null) this.reconnect();
	}

	/** The box came or went: a tab behind a note has none. */
	private onBox(): void {
		this.updateLooking();
		const terminal = this.terminal;
		const deps = this.deps;
		if (!terminal || !deps) return;
		if (this.hasBox()) {
			this.clearGrace();
			if (this.suspended) {
				this.suspended = false;
				this.run('resume', () => terminal.setVisible(true));
			}
			return;
		}
		if (this.suspended || this.graceTimer !== null) return;
		this.graceTimer = deps.window.setTimeout(() => {
			this.graceTimer = null;
			if (this.hasBox() || this.terminal !== terminal) return;
			this.suspended = true;
			this.run('suspend', () => terminal.setVisible(false));
		}, HIDDEN_GRACE_MS);
	}

	private clearGrace(): void {
		if (this.graceTimer === null) return;
		this.deps?.window.clearTimeout(this.graceTimer);
		this.graceTimer = null;
	}

	private hasBox(): boolean {
		const el = this.hostEl;
		return el !== null && (el.clientWidth > 0 || el.clientHeight > 0);
	}

	/** herdr-core's `herdr.seen`: the app in front and the terminal on screen. */
	private updateLooking(): void {
		const visible = this.deps?.window.document.visibilityState === 'visible';
		this.terminal?.setLooking(visible && this.hasBox());
	}

	/** Runs a lifecycle step nothing awaits, and reports a failure instead of dropping it. */
	private run(what: string, step: () => Promise<void>): void {
		step().catch((error: unknown) => console.warn(`Gjetr: terminal ${what} failed`, error));
	}
}

export const createTerminalSurface: SessionSurfaceFactory = (context) => new MobileTerminalSurface(context);
