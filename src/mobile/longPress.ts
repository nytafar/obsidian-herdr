/**
 * A long press on a touch screen, and a right click or the context-menu key
 * elsewhere, as one callback: what opens a row's menu in the agent sheet.
 *
 * Android's WebView fires `contextmenu` on a long press of its own, at about
 * the same moment as the timer here; iOS fires nothing. So both are listened
 * to, and whichever comes first wins: the other is dropped for a moment, and
 * so is the `click` the lifted finger sends, so the row under the menu does
 * not open as well.
 *
 * The listeners go on one element and find the row with `closest`, so the
 * sheet binds once and rebuilds its rows freely.
 */

/** How long a finger rests before it is a long press; Android's own default. */
export const LONG_PRESS_MS = 500;
/** How far a finger may drift and still be pressing, not scrolling, in CSS pixels. */
export const LONG_PRESS_SLOP = 10;
/** How long after a long press its twin `contextmenu` and the lifted finger's `click` are dropped. */
const SWALLOW_MS = 800;

export interface LongPressTimers {
	set(callback: () => void, ms: number): number;
	clear(handle: number): void;
	now(): number;
}

/** The slice of a DOM element this needs; `closest` is duck-typed so a popout's elements work. */
interface Closest {
	closest?(selector: string): unknown;
}

interface PointLike {
	clientX: number;
	clientY: number;
}

interface TouchEventLike {
	target: unknown;
	touches?: ArrayLike<PointLike>;
	preventDefault(): void;
}

interface MouseEventLike extends PointLike {
	target: unknown;
	preventDefault(): void;
	stopPropagation?(): void;
}

/** An element, or a test's stand-in for one. */
export type LongPressTarget = Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;

export interface LongPressOptions {
	/** Which elements count: the rows. */
	selector: string;
	timers: LongPressTimers;
	/** A long press on `row`, at the point the finger rests. */
	onLongPress(row: unknown, at: { x: number; y: number }): void;
}

function rowOf(target: unknown, selector: string): unknown {
	const node = target as Closest | null;
	return typeof node?.closest === 'function' ? (node.closest(selector) ?? null) : null;
}

/** Binds the listeners; returns what unbinds them. */
export function bindLongPress(el: LongPressTarget, options: LongPressOptions): () => void {
	const { timers, selector } = options;
	let timer: number | null = null;
	let start: { x: number; y: number; row: unknown } | null = null;
	let firedAt = -Infinity;

	const cancel = (): void => {
		if (timer !== null) timers.clear(timer);
		timer = null;
		start = null;
	};
	const fire = (row: unknown, at: { x: number; y: number }): void => {
		cancel();
		firedAt = timers.now();
		options.onLongPress(row, at);
	};
	const recent = (): boolean => timers.now() - firedAt < SWALLOW_MS;

	const onTouchStart = (event: TouchEventLike): void => {
		cancel();
		const touch = event.touches?.[0];
		if (!touch || (event.touches?.length ?? 0) > 1) return;
		const row = rowOf(event.target, selector);
		if (!row) return;
		const pressed = { x: touch.clientX, y: touch.clientY, row };
		start = pressed;
		timer = timers.set(() => {
			timer = null;
			fire(pressed.row, { x: pressed.x, y: pressed.y });
		}, LONG_PRESS_MS);
	};
	const onTouchMove = (event: TouchEventLike): void => {
		const touch = event.touches?.[0];
		if (!start || !touch) return;
		if (Math.abs(touch.clientX - start.x) > LONG_PRESS_SLOP || Math.abs(touch.clientY - start.y) > LONG_PRESS_SLOP) {
			cancel();
		}
	};
	const onTouchEnd = (event: TouchEventLike): void => {
		cancel();
		// Lifting the finger after the menu came up is no tap on the row.
		if (recent()) event.preventDefault();
	};
	const onContextMenu = (event: MouseEventLike): void => {
		const row = rowOf(event.target, selector);
		if (!row) return;
		event.preventDefault();
		event.stopPropagation?.();
		// Android's own long press, a moment after ours: the menu is already up.
		if (recent()) return;
		fire(row, { x: event.clientX, y: event.clientY });
	};
	const onClick = (event: MouseEventLike): void => {
		if (!recent() || !rowOf(event.target, selector)) return;
		event.preventDefault();
		event.stopPropagation?.();
	};

	const as =
		<E,>(handler: (event: E) => void) =>
		(event: Event): void =>
			handler(event as unknown as E);
	const bindings: [string, (event: Event) => void, { passive?: boolean; capture?: boolean }][] = [
		['touchstart', as(onTouchStart), { passive: true }],
		['touchmove', as(onTouchMove), { passive: true }],
		['touchend', as(onTouchEnd), {}],
		['touchcancel', () => cancel(), {}],
		['contextmenu', as(onContextMenu), {}],
		// Capture, so the row's own click listener never hears it.
		['click', as(onClick), { capture: true }],
	];
	for (const [type, listener, opts] of bindings) el.addEventListener(type, listener, opts);
	return () => {
		cancel();
		for (const [type, listener, opts] of bindings) el.removeEventListener(type, listener, { capture: opts.capture === true });
	};
}
