/**
 * Typing into the terminal from a phone: the key bar above the soft keyboard
 * and the Ctrl latch (ADR-0013's terminal, read for behaviour from Ovis's
 * key bar in [[ovis-native-view-android]]).
 *
 * A soft keyboard has no Esc, no Tab worth the name, no Ctrl or Alt, no
 * arrows or page keys, and hides `|`, `~` and friends a layer or two down.
 * The bar gives those, and Enter. Ctrl and Alt are latches: one tap arms one
 * for the next key, from the bar or from the keyboard; a second tap locks it
 * until a third. A tap on a key never takes the focus from the terminal's
 * text field, so the keyboard stays up while the bar is used.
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

/**
 * The keys on the bar. One row is always there, with what a terminal needs
 * most: Esc, Tab, Ctrl, the four arrows and `keyboard`, which shows or hides
 * the soft keyboard. The second row is folded away until the bar's "More"
 * opens it: Alt, the characters a phone keyboard hides, the page keys and
 * Enter (Lasse: the bar should be small). Rows rather than one scrolling
 * row, because a key acts on the press, and a press that starts a sideways
 * scroll would type.
 */
export const KEY_BAR_ROWS = [
	['esc', 'tab', 'ctrl', 'left', 'up', 'down', 'right', 'keyboard'],
	['alt', 'slash', 'minus', 'pipe', 'tilde', 'pgup', 'pgdn', 'enter'],
] as const;
export type KeyBarKey = (typeof KEY_BAR_ROWS)[number][number];
/** Every key on the bar, row by row. */
export const KEY_BAR_KEYS: readonly KeyBarKey[] = KEY_BAR_ROWS.flat();
/** The latched modifiers. */
export type ModifierKey = 'ctrl' | 'alt';
/** The keys that are bytes for the program. */
export type SentKey = Exclude<KeyBarKey, ModifierKey | 'keyboard'>;

/** What each key shows and is called. Arrows are glyphs, with names for a screen reader. */
const KEY_FACES: Record<KeyBarKey, { text: string; label: string }> = {
	esc: { text: 'Esc', label: 'Escape' },
	tab: { text: 'Tab', label: 'Tab' },
	ctrl: { text: 'Ctrl', label: 'Control, for the next key' },
	alt: { text: 'Alt', label: 'Alt, for the next key' },
	left: { text: '←', label: 'Left' },
	up: { text: '↑', label: 'Up' },
	down: { text: '↓', label: 'Down' },
	right: { text: '→', label: 'Right' },
	pgup: { text: 'PgUp', label: 'Page up' },
	pgdn: { text: 'PgDn', label: 'Page down' },
	slash: { text: '/', label: 'Slash' },
	minus: { text: '-', label: 'Minus' },
	pipe: { text: '|', label: 'Vertical bar' },
	tilde: { text: '~', label: 'Tilde' },
	enter: { text: '⏎', label: 'Enter' },
	keyboard: { text: '⌨', label: 'Show or hide the keyboard' },
};

/** Arrows and the page keys repeat while held, as a hardware key does. */
const REPEATING: ReadonlySet<KeyBarKey> = new Set(['left', 'up', 'down', 'right', 'pgup', 'pgdn']);
export const REPEAT_DELAY_MS = 400;
export const REPEAT_INTERVAL_MS = 60;

const ARROW_FINAL: Record<'left' | 'up' | 'down' | 'right', string> = {
	up: 'A',
	down: 'B',
	right: 'C',
	left: 'D',
};

const PAGE_CODE: Record<'pgup' | 'pgdn', string> = { pgup: '5', pgdn: '6' };

const CHARACTER: Record<'slash' | 'minus' | 'pipe' | 'tilde', string> = {
	slash: '/',
	minus: '-',
	pipe: '|',
	tilde: '~',
};

/** The modifiers latched for a key. */
export interface Modifiers {
	ctrl: boolean;
	alt: boolean;
}

/** xterm's modifier parameter: 1, plus 2 for Alt, plus 4 for Ctrl. */
function modifierParameter(modifiers: Modifiers): number {
	return 1 + (modifiers.alt ? 2 : 0) + (modifiers.ctrl ? 4 : 0);
}

/**
 * The bytes a key sends, as xterm encodes it. Arrows follow DECCKM (`ESC O A`
 * while the program asked for application cursor keys) and take modifiers as
 * `CSI 1 ; m A`; the page keys are `CSI 5 ~` and `CSI 6 ~`, `CSI 5 ; m ~`
 * with modifiers. Esc, Tab and Enter ignore Ctrl. A character takes Ctrl as
 * {@link controlCharacter} does. Alt on anything but an arrow or a page key
 * is an Esc in front (xterm's `metaSendsEscape`), so Alt+Enter is `ESC CR`.
 */
export function keySequence(key: SentKey, modifiers: Modifiers, applicationCursorKeys: boolean): string {
	const meta = modifiers.alt ? '\x1b' : '';
	switch (key) {
		case 'esc':
			return meta + '\x1b';
		case 'tab':
			return meta + '\t';
		case 'enter':
			return meta + '\r';
		case 'pgup':
		case 'pgdn': {
			const parameter = modifierParameter(modifiers);
			return parameter === 1 ? `\x1b[${PAGE_CODE[key]}~` : `\x1b[${PAGE_CODE[key]};${parameter}~`;
		}
		case 'slash':
		case 'minus':
		case 'pipe':
		case 'tilde': {
			const char = CHARACTER[key];
			const typed = modifiers.ctrl ? (controlCharacter(char) ?? char) : char;
			return meta + typed;
		}
		default: {
			const final = ARROW_FINAL[key];
			const parameter = modifierParameter(modifiers);
			if (parameter !== 1) return `\x1b[1;${parameter}${final}`;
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

/** What the keyboard typed with the latched modifiers: Ctrl on the first character, then Alt as an Esc in front. */
export function withModifiers(data: string, modifiers: Modifiers): string {
	if (data.length === 0) return data;
	const controlled = modifiers.ctrl ? withControl(data) : data;
	return modifiers.alt ? '\x1b' + controlled : controlled;
}

export type LatchState = 'off' | 'once' | 'locked';

/** A modifier key, Ctrl or Alt: off, armed for one key, or locked until tapped again. */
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
		private readonly alt: ModifierLatch = new ModifierLatch(),
	) {}

	/** The latched modifiers, read for one key. */
	private get modifiers(): Modifiers {
		return { ctrl: this.latch.active, alt: this.alt.active };
	}

	/** A key went out with the latches: spend the one-key ones. */
	private spend(): void {
		this.latch.spend();
		this.alt.spend();
	}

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
		const sent = this.type(keySequence(key, this.modifiers, this.applicationCursorKeys));
		if (sent) this.spend();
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
			const modifiers = this.modifiers;
			if (!modifiers.ctrl && !modifiers.alt) {
				cb(data);
				return;
			}
			cb(withModifiers(data, modifiers));
			this.spend();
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

	startSelection(clientX: number, clientY: number): boolean {
		return this.inner.startSelection?.(clientX, clientY) ?? false;
	}

	extendSelection(clientX: number, clientY: number): void {
		this.inner.extendSelection?.(clientX, clientY);
	}

	selectionText(): string {
		return this.inner.selectionText?.() ?? '';
	}

	clearSelection(): void {
		this.inner.clearSelection?.();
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
	/** Ctrl. */
	latch: ModifierLatch;
	/** Alt; without one the Alt key latches nothing. */
	alt?: ModifierLatch;
	/**
	 * Fills the slot at the start of the bar, beside the keys: for a control
	 * that is not a terminal key (the session's native/terminal switch). The
	 * slot is hidden while empty.
	 */
	fillSlot?(slot: HTMLElement): void;
	/** Whether the second row starts open; folded when left out. */
	expanded?: boolean;
	/** Told when "More" opens or folds the second row, so the choice can be kept. */
	onExpand?(expanded: boolean): void;
	setTimeout(callback: () => void, ms: number): number;
	clearTimeout(handle: number): void;
	/** Adds what the tab puts in the bar's slot (the switch to the native view); returns its teardown. */
	extra?: (bar: HTMLElement) => () => void;
}

/**
 * Builds the bar into `container`. Returns its teardown.
 *
 * The markup: `.herdr-mobile-keybar` holds `.herdr-mobile-keybar-slot`
 * (see {@link KeyBarHandlers.fillSlot}) and `.herdr-mobile-keybar-rows`, one
 * `.herdr-mobile-keybar-row` per row of {@link KEY_BAR_ROWS}, each key a
 * `button.herdr-mobile-key` with its name in `data-key`.
 *
 * A key acts on the press, not the click: the press is cancelled so the focus
 * (and with it the keyboard) stays on the terminal, and an arrow or page key
 * held down repeats until it is let go.
 */
export function buildKeyBar(container: HTMLElement, handlers: KeyBarHandlers): () => void {
	const bar = container.createDiv({ cls: 'herdr-mobile-keybar', attr: { role: 'toolbar', 'aria-label': 'Terminal keys' } });
	const slot = bar.createDiv({ cls: 'herdr-mobile-keybar-slot' });
	const rows = bar.createDiv({ cls: 'herdr-mobile-keybar-rows' });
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
	const latches: Partial<Record<ModifierKey, ModifierLatch>> = { ctrl: handlers.latch, alt: handlers.alt };
	const modifierButtons: Partial<Record<ModifierKey, HTMLElement>> = {};
	let firstRow: HTMLElement | null = null;
	for (const row of KEY_BAR_ROWS) {
		const rowEl = rows.createDiv({ cls: 'herdr-mobile-keybar-row' });
		firstRow ??= rowEl;
		for (const key of row) {
			const face = KEY_FACES[key];
			const button = rowEl.createEl('button', {
				cls: 'herdr-mobile-key',
				text: face.text,
				attr: { type: 'button', 'aria-label': face.label, 'data-key': key, tabindex: '-1' },
			});
			if (key === 'ctrl' || key === 'alt') modifierButtons[key] = button;
			// Cancelling the press keeps the focus, and the keyboard, where it is.
			on(button, 'mousedown', (event) => event.preventDefault());
			on(button, 'pointerdown', (event) => {
				event.preventDefault();
				stopRepeat();
				if (key === 'ctrl' || key === 'alt') latches[key]?.tap();
				else if (key === 'keyboard') handlers.toggleKeyboard();
				else {
					handlers.send(key);
					if (REPEATING.has(key)) repeatFrom(key, REPEAT_DELAY_MS);
				}
			});
			for (const end of ['pointerup', 'pointercancel', 'pointerleave']) on(button, end, stopRepeat);
			on(button, 'contextmenu', (event) => event.preventDefault());
		}
	}
	// "More": opens or folds the second row, at the first row's end.
	let expanded = handlers.expanded === true;
	const more = (firstRow ?? rows).createEl('button', {
		cls: ['herdr-mobile-key', 'herdr-mobile-key-more'],
		attr: { type: 'button', tabindex: '-1' },
	});
	const showExpanded = (): void => {
		rows.toggleClass('is-expanded', expanded);
		more.setText(expanded ? '▾' : '▴');
		more.setAttribute('aria-label', expanded ? 'Fewer keys' : 'More keys');
		more.setAttribute('aria-expanded', String(expanded));
	};
	showExpanded();
	on(more, 'mousedown', (event) => event.preventDefault());
	on(more, 'pointerdown', (event) => {
		event.preventDefault();
		expanded = !expanded;
		showExpanded();
		handlers.onExpand?.(expanded);
	});
	on(more, 'contextmenu', (event) => event.preventDefault());
	for (const key of ['ctrl', 'alt'] as const) {
		const latch = latches[key];
		const button = modifierButtons[key];
		if (!latch || !button) continue;
		const show = (state: LatchState): void => {
			button.toggleClass('is-armed', state === 'once');
			button.toggleClass('is-locked', state === 'locked');
			button.setAttribute('aria-pressed', state === 'off' ? 'false' : 'true');
		};
		show(latch.state);
		releases.push(latch.onChange(show));
	}
	handlers.fillSlot?.(slot);
	// The tab's own control (the switch to the native view) goes in the same slot.
	if (handlers.extra) releases.push(handlers.extra(slot));
	return () => {
		stopRepeat();
		for (const release of releases.splice(0)) release();
		bar.remove();
	};
}
