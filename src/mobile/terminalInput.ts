/**
 * Typing into the terminal from a phone: the key bar above the soft keyboard
 * and the Ctrl latch (ADR-0013's terminal, read for behaviour from Ovis's
 * key bar in [[ovis-native-view-android]]).
 *
 * A soft keyboard has no Esc, no Tab worth the name, no Ctrl and no arrows.
 * The bar gives those, and Enter. Ctrl is a latch: one tap arms it for the
 * next key, from the bar or from the keyboard; a second tap locks it until a
 * third. A tap on a key never takes the focus from the terminal's text field,
 * so the keyboard stays up while the bar is used.
 *
 * Everything typed goes the way desktop typing goes: through the renderer's
 * `onData`, which the lifecycle (`PaneTerminal`) hands to the session in
 * control mode only. {@link MobileInputRenderer} is the renderer with that
 * door opened for the bar, and with the latch applied to what the keyboard
 * types. It also keeps the lifecycle's own `focus()` calls from raising the
 * keyboard on every attach: on a phone the keyboard comes up when a person
 * taps the terminal or the keyboard key, not when the socket reconnects.
 */
import { TerminalModeTracker } from '../views/input/modeTracker';
import type {
	CellCoordinates,
	CursorOptions,
	FitResult,
	TerminalRenderer,
	Unsubscribe,
} from '../views/renderer/TerminalRenderer';

/** The keys on the bar, in order. `keyboard` shows or hides the soft keyboard. */
export const KEY_BAR_KEYS = ['esc', 'tab', 'ctrl', 'left', 'up', 'down', 'right', 'enter', 'keyboard'] as const;
export type KeyBarKey = (typeof KEY_BAR_KEYS)[number];
/** The keys that are bytes for the program. */
export type SentKey = Exclude<KeyBarKey, 'ctrl' | 'keyboard'>;

/** What each key shows and is called. Arrows are glyphs, with names for a screen reader. */
const KEY_FACES: Record<KeyBarKey, { text: string; label: string }> = {
	esc: { text: 'Esc', label: 'Escape' },
	tab: { text: 'Tab', label: 'Tab' },
	ctrl: { text: 'Ctrl', label: 'Control, for the next key' },
	left: { text: '←', label: 'Left' },
	up: { text: '↑', label: 'Up' },
	down: { text: '↓', label: 'Down' },
	right: { text: '→', label: 'Right' },
	enter: { text: '⏎', label: 'Enter' },
	keyboard: { text: '⌨', label: 'Show or hide the keyboard' },
};

/** Arrows repeat while held, as a hardware key does. */
const REPEATING: ReadonlySet<KeyBarKey> = new Set(['left', 'up', 'down', 'right']);
export const REPEAT_DELAY_MS = 400;
export const REPEAT_INTERVAL_MS = 60;

const ARROW_FINAL: Record<'left' | 'up' | 'down' | 'right', string> = {
	up: 'A',
	down: 'B',
	right: 'C',
	left: 'D',
};

/**
 * The bytes a key sends. Arrows follow DECCKM (`ESC O A` while the program
 * asked for application cursor keys) and take Ctrl as xterm encodes it
 * (`CSI 1 ; 5 A`); Esc, Tab and Enter are the same with or without it.
 */
export function keySequence(key: SentKey, ctrl: boolean, applicationCursorKeys: boolean): string {
	switch (key) {
		case 'esc':
			return '\x1b';
		case 'tab':
			return '\t';
		case 'enter':
			return '\r';
		default: {
			const final = ARROW_FINAL[key];
			if (ctrl) return `\x1b[1;5${final}`;
			return applicationCursorKeys ? `\x1bO${final}` : `\x1b[${final}`;
		}
	}
}

/** The control character for `char`, as a terminal's Ctrl makes it; null when Ctrl means nothing for it. */
export function controlCharacter(char: string): string | null {
	if (char.length !== 1) return null;
	const code = char.charCodeAt(0);
	// Letters, either case: Ctrl+A is 0x01.
	if ((code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)) return String.fromCharCode(code & 0x1f);
	switch (char) {
		case '@':
		case ' ':
		case '2':
			return '\x00';
		case '[':
		case '3':
			return '\x1b';
		case '\\':
		case '4':
			return '\x1c';
		case ']':
		case '5':
			return '\x1d';
		case '^':
		case '6':
			return '\x1e';
		case '_':
		case '-':
		case '7':
		case '/':
			return '\x1f';
		case '?':
		case '8':
			return '\x7f';
		default:
			return null;
	}
}

/** Ctrl on the first character of what the keyboard typed; the rest goes as typed. */
export function withControl(data: string): string {
	const first = data.charAt(0);
	const control = controlCharacter(first);
	return control === null ? data : control + data.slice(1);
}

export type LatchState = 'off' | 'once' | 'locked';

/** The Ctrl key: off, armed for one key, or locked until tapped again. */
export class ModifierLatch {
	private current: LatchState = 'off';
	private readonly listeners = new Set<(state: LatchState) => void>();

	get state(): LatchState {
		return this.current;
	}

	get active(): boolean {
		return this.current !== 'off';
	}

	/** A tap on the key: off, then once, then locked, then off. */
	tap(): void {
		this.set(this.current === 'off' ? 'once' : this.current === 'once' ? 'locked' : 'off');
	}

	/** A key went out with Ctrl: a one-key latch is spent. */
	spend(): void {
		if (this.current === 'once') this.set('off');
	}

	onChange(listener: (state: LatchState) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private set(state: LatchState): void {
		if (state === this.current) return;
		this.current = state;
		for (const listener of [...this.listeners]) listener(state);
	}
}

/**
 * The renderer as the lifecycle sees it, with the phone's input on top: the
 * latch applied to typing, a {@link type} door for the key bar, the modes the
 * program set (for the arrows), and focus only when a person asks.
 */
export class MobileInputRenderer implements TerminalRenderer {
	private readonly typers = new Set<(data: string) => void>();
	private readonly modes = new TerminalModeTracker();
	/** Set by {@link requestKeyboard}; the lifecycle's own `focus()` calls are dropped. */
	private allowFocus = false;

	constructor(
		readonly inner: TerminalRenderer,
		private readonly latch: ModifierLatch,
	) {}

	/** Whether the program asked for application cursor keys (DECCKM). */
	get applicationCursorKeys(): boolean {
		return this.modes.state.applicationCursorKeys;
	}

	/** Sends `data` as typing, the way the keyboard's input goes. False when nothing listens yet. */
	type(data: string): boolean {
		if (this.typers.size === 0 || data.length === 0) return false;
		for (const typer of [...this.typers]) typer(data);
		return true;
	}

	/** A key from the bar, with the latch. */
	sendKey(key: SentKey): boolean {
		const sent = this.type(keySequence(key, this.latch.active, this.applicationCursorKeys));
		if (sent) this.latch.spend();
		return sent;
	}

	/** Focuses the terminal's text field, from a person's tap: the keyboard comes up. */
	requestKeyboard(): void {
		this.allowFocus = true;
		try {
			this.inner.focus();
		} finally {
			this.allowFocus = false;
		}
	}

	mount(el: HTMLElement): Promise<void> {
		return this.inner.mount(el);
	}

	write(bytes: Uint8Array): void {
		this.modes.feed(bytes);
		this.inner.write(bytes);
	}

	resize(cols: number, rows: number): void {
		this.inner.resize(cols, rows);
	}

	fit(): FitResult {
		return this.inner.fit();
	}

	onData(cb: (data: string) => void): Unsubscribe {
		this.typers.add(cb);
		const off = this.inner.onData((data) => {
			if (!this.latch.active) {
				cb(data);
				return;
			}
			cb(withControl(data));
			this.latch.spend();
		});
		return () => {
			this.typers.delete(cb);
			off();
		};
	}

	onResize(cb: (size: { cols: number; rows: number }) => void): Unsubscribe {
		return this.inner.onResize(cb);
	}

	onReply(cb: (data: string) => void): Unsubscribe {
		return this.inner.onReply?.(cb) ?? (() => undefined);
	}

	onKeyEvent(cb: (event: KeyboardEvent) => boolean): Unsubscribe {
		return this.inner.onKeyEvent?.(cb) ?? (() => undefined);
	}

	onWheelEvent(cb: (event: WheelEvent) => boolean): Unsubscribe {
		return this.inner.onWheelEvent?.(cb) ?? (() => undefined);
	}

	cellAt(clientX: number, clientY: number): CellCoordinates | undefined {
		return this.inner.cellAt?.(clientX, clientY);
	}

	focus(): void {
		if (this.allowFocus) this.inner.focus();
	}

	refreshTheme(theme?: string): void {
		this.inner.refreshTheme?.(theme);
	}

	canUpdateThemeInPlace(): boolean {
		return this.inner.canUpdateThemeInPlace?.() ?? true;
	}

	applyCursor(cursor: CursorOptions): void {
		this.inner.applyCursor?.(cursor);
	}

	snapshotLines(): string[] {
		return this.inner.snapshotLines?.() ?? [];
	}

	dispose(): void {
		this.typers.clear();
		this.inner.dispose();
	}
}

/** What the bar does with a key; the surface answers for the current renderer. */
export interface KeyBarHandlers {
	send(key: SentKey): void;
	toggleKeyboard(): void;
	latch: ModifierLatch;
	setTimeout(callback: () => void, ms: number): number;
	clearTimeout(handle: number): void;
	/** Adds what the tab puts at the bar's end (the switch to the native view); returns its teardown. */
	extra?: (bar: HTMLElement) => () => void;
}

/**
 * Builds the bar into `container`. Returns its teardown.
 *
 * A key acts on the press, not the click: the press is cancelled so the focus
 * (and with it the keyboard) stays on the terminal, and an arrow held down
 * repeats until it is let go.
 */
export function buildKeyBar(container: HTMLElement, handlers: KeyBarHandlers): () => void {
	const bar = container.createDiv({ cls: 'herdr-mobile-keybar', attr: { role: 'toolbar', 'aria-label': 'Terminal keys' } });
	const releases: (() => void)[] = [];
	let repeat: number | null = null;
	const stopRepeat = (): void => {
		if (repeat !== null) handlers.clearTimeout(repeat);
		repeat = null;
	};
	const repeatFrom = (key: SentKey, delay: number): void => {
		repeat = handlers.setTimeout(() => {
			handlers.send(key);
			repeatFrom(key, REPEAT_INTERVAL_MS);
		}, delay);
	};
	const on = (el: HTMLElement, type: string, handler: (event: Event) => void): void => {
		el.addEventListener(type, handler);
		releases.push(() => el.removeEventListener(type, handler));
	};
	let ctrlButton: HTMLElement | null = null;
	for (const key of KEY_BAR_KEYS) {
		const face = KEY_FACES[key];
		const button = bar.createEl('button', {
			cls: 'herdr-mobile-key',
			text: face.text,
			attr: { type: 'button', 'aria-label': face.label, 'data-key': key, tabindex: '-1' },
		});
		if (key === 'ctrl') ctrlButton = button;
		// Cancelling the press keeps the focus, and the keyboard, where it is.
		on(button, 'mousedown', (event) => event.preventDefault());
		on(button, 'pointerdown', (event) => {
			event.preventDefault();
			stopRepeat();
			if (key === 'ctrl') handlers.latch.tap();
			else if (key === 'keyboard') handlers.toggleKeyboard();
			else {
				handlers.send(key);
				if (REPEATING.has(key)) repeatFrom(key, REPEAT_DELAY_MS);
			}
		});
		for (const end of ['pointerup', 'pointercancel', 'pointerleave']) on(button, end, stopRepeat);
		on(button, 'contextmenu', (event) => event.preventDefault());
	}
	const showLatch = (state: LatchState): void => {
		if (!ctrlButton) return;
		ctrlButton.toggleClass('is-armed', state === 'once');
		ctrlButton.toggleClass('is-locked', state === 'locked');
		ctrlButton.setAttribute('aria-pressed', state === 'off' ? 'false' : 'true');
	};
	showLatch(handlers.latch.state);
	releases.push(handlers.latch.onChange(showLatch));
	if (handlers.extra) releases.push(handlers.extra(bar));
	return () => {
		stopRepeat();
		for (const release of releases.splice(0)) release();
		bar.remove();
	};
}
