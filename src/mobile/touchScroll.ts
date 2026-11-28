/**
 * Scrolling the terminal with a finger, with a fling.
 *
 * xterm.js 5.5 scrolls on touch only while the program asked for no mouse
 * reports, with no momentum, and a phone's agent TUI often asks for them. So
 * the drag is turned into wheel events instead, dispatched on the element the
 * finger is on, and the terminal's own wheel path does the rest: the
 * lifecycle sends wheel reports to a program that asked for them, and
 * otherwise xterm.js scrolls its scrollback, pixel for pixel.
 *
 * A drag decides its axis once it has moved past a slop. A vertical one is
 * the terminal's: its moves are kept from xterm.js's own touch scrolling and
 * from Obsidian's gestures. A sideways one is left alone, so a swipe can
 * still open a drawer. A touch that never moved is a tap, which brings up
 * the keyboard. When the finger lifts at speed, the scroll carries on and
 * slows down, as a list on a phone does.
 *
 * A touch held still for {@link HOLD_MS} selects instead, as Termux does
 * (read for behaviour in Ovis `8f6a8c331`, [[ovis-native-view-android]]):
 * the selection starts at the cell under the finger, follows the finger
 * until it lifts, and the surface then offers Copy. A swipe that moves
 * before the hold, and a tap, keep their usual meaning, so selecting never
 * costs scrolling or the fling.
 */

/** Movement before a touch counts as a drag, in CSS pixels. */
export const TOUCH_SLOP_PX = 8;
/** A touch shorter than this that never moved is a tap. */
export const TAP_MAX_MS = 300;
/** Speed at the lift above which the scroll flings on, in px/ms. */
export const FLING_MIN_SPEED = 0.3;
/** Speed below which a fling stops, in px/ms. */
const FLING_STOP_SPEED = 0.02;
/** How much speed a fling keeps per 16 ms frame. */
const FLING_DECAY_PER_FRAME = 0.95;
/** Samples older than this at the lift do not count towards its speed. */
const VELOCITY_WINDOW_MS = 100;
/** A touch held this long within the slop starts a selection; Ovis's 450 ms. */
export const HOLD_MS = 450;

/** What a selecting touch drives; the surface answers for the current renderer. */
export interface TouchSelection {
	/** The hold: start a selection at the point. False when there is nothing to select there. */
	start(clientX: number, clientY: number): boolean;
	/** The finger moved while selecting. */
	extend(clientX: number, clientY: number): void;
	/** The finger lifted, or the system took the touch: the selection is made. */
	end(): void;
}

export interface TouchScrollDeps {
	/** Scroll by `deltaY` pixels (positive is towards newer output), at the finger. */
	scroll(deltaY: number, clientX: number, clientY: number): void;
	/** A tap: no drag, short. */
	tap(): void;
	requestFrame(callback: (time: number) => void): number;
	cancelFrame(handle: number): void;
	now(): number;
	/** Selecting on a hold; without it a held touch does nothing. Needs the two timers. */
	selection?: TouchSelection;
	setTimeout?(callback: () => void, ms: number): number;
	clearTimeout?(handle: number): void;
}

type Axis = 'undecided' | 'vertical' | 'sideways' | 'selecting';

/** The gesture, without the DOM: fed points, answers whether a move is the terminal's. */
export class TouchScroller {
	private axis: Axis = 'undecided';
	private startX = 0;
	private startY = 0;
	private startTime = 0;
	private lastY = 0;
	private lastX = 0;
	private samples: { y: number; time: number }[] = [];
	private touching = false;
	/** This touch stopped a fling: catching the list is not a tap. */
	private caught = false;
	private fling = 0;
	/** The hold timer of a touch that may become a selection; null when none runs. */
	private hold: number | null = null;
	/** The finger's latest point while it rests within the slop. */
	private restX = 0;
	private restY = 0;

	constructor(private readonly deps: TouchScrollDeps) {}

	/** Whether a fling is running. */
	get flinging(): boolean {
		return this.fling !== 0;
	}

	/** Whether this touch is selecting. */
	get selecting(): boolean {
		return this.axis === 'selecting';
	}

	start(x: number, y: number): void {
		this.caught = this.flinging;
		this.stopFling();
		this.stopHold();
		this.touching = true;
		this.axis = 'undecided';
		this.startX = this.lastX = this.restX = x;
		this.startY = this.lastY = this.restY = y;
		this.startTime = this.deps.now();
		this.samples = [{ y, time: this.startTime }];
		// Catching a fling is stopping the list, not pointing at text.
		if (!this.caught) this.armHold();
	}

	/** A move. True when it is the terminal's (a scroll or a selection), to be kept from everyone else. */
	move(x: number, y: number): boolean {
		if (!this.touching) return false;
		if (this.axis === 'selecting') {
			this.lastX = x;
			this.lastY = y;
			this.deps.selection?.extend(x, y);
			return true;
		}
		if (this.axis === 'undecided') {
			const dx = Math.abs(x - this.startX);
			const dy = Math.abs(y - this.startY);
			if (Math.max(dx, dy) < TOUCH_SLOP_PX) {
				// Where the finger rests when the hold fires; the drag still counts from the start.
				this.restX = x;
				this.restY = y;
				return false;
			}
			this.stopHold();
			this.axis = dy >= dx ? 'vertical' : 'sideways';
		}
		if (this.axis !== 'vertical') return false;
		const time = this.deps.now();
		const delta = this.lastY - y;
		this.lastX = x;
		this.lastY = y;
		this.samples.push({ y, time });
		while (this.samples.length > 2 && time - (this.samples[0]?.time ?? time) > VELOCITY_WINDOW_MS) {
			this.samples.shift();
		}
		if (delta !== 0) this.deps.scroll(delta, x, y);
		return true;
	}

	/** The finger lifted: a tap, a fling, or nothing. */
	end(): void {
		if (!this.touching) return;
		this.touching = false;
		this.stopHold();
		const now = this.deps.now();
		if (this.axis === 'selecting') {
			this.axis = 'undecided';
			this.deps.selection?.end();
			return;
		}
		if (this.axis === 'undecided') {
			if (!this.caught && now - this.startTime <= TAP_MAX_MS) this.deps.tap();
			return;
		}
		if (this.axis !== 'vertical') return;
		const first = this.samples[0];
		const last = this.samples.at(-1);
		if (!first || !last || now - last.time > VELOCITY_WINDOW_MS) return;
		const span = last.time - first.time;
		if (span <= 0) return;
		// Positive when the finger moved up: towards newer output, as the drag.
		const speed = (first.y - last.y) / span;
		if (Math.abs(speed) >= FLING_MIN_SPEED) this.startFling(speed);
	}

	/** The touch was taken away (the system took the gesture): no tap, no fling. */
	cancel(): void {
		this.stopHold();
		const selecting = this.axis === 'selecting';
		this.touching = false;
		this.axis = 'undecided';
		// What was selected so far stays selected, and is offered.
		if (selecting) this.deps.selection?.end();
	}

	stopFling(): void {
		if (this.fling !== 0) this.deps.cancelFrame(this.fling);
		this.fling = 0;
	}

	/** Everything the scroller holds: a fling, a pending hold. The teardown. */
	dispose(): void {
		this.stopFling();
		this.stopHold();
	}

	private armHold(): void {
		const deps = this.deps;
		const selection = deps.selection;
		if (!selection || !deps.setTimeout) return;
		this.hold = deps.setTimeout(() => {
			this.hold = null;
			if (!this.touching || this.axis !== 'undecided') return;
			if (selection.start(this.restX, this.restY)) this.axis = 'selecting';
		}, HOLD_MS);
	}

	private stopHold(): void {
		if (this.hold === null) return;
		this.deps.clearTimeout?.(this.hold);
		this.hold = null;
	}

	private startFling(initial: number): void {
		let speed = initial;
		let last = this.deps.now();
		const x = this.lastX;
		const y = this.lastY;
		const step = (): void => {
			const now = this.deps.now();
			const elapsed = Math.max(1, now - last);
			last = now;
			const delta = speed * elapsed;
			speed *= Math.pow(FLING_DECAY_PER_FRAME, elapsed / 16);
			if (Math.abs(speed) < FLING_STOP_SPEED) {
				this.fling = 0;
				return;
			}
			this.deps.scroll(delta, x, y);
			this.fling = this.deps.requestFrame(step);
		};
		this.fling = this.deps.requestFrame(step);
	}
}

/**
 * Wires a {@link TouchScroller} to `host`, the terminal's own element, and
 * returns the teardown. Scrolls are wheel events dispatched on the element the
 * touch began on, inside `host`, where the renderer's capture-phase wheel
 * listener sees them first.
 */
export function attachTouchScroll(host: HTMLElement, gestures: TouchGestures): () => void {
	const win = host.win;
	let target: Element = host;
	const scroller = new TouchScroller({
		scroll: (deltaY, clientX, clientY) => {
			// A row redrawn since the touch began is out of the document, where the
			// renderer's wheel listener would never see the event.
			(target.isConnected ? target : host).dispatchEvent(
				new WheelEvent('wheel', {
					deltaY,
					deltaMode: 0,
					clientX,
					clientY,
					bubbles: true,
					cancelable: true,
				}),
			);
		},
		tap: () => gestures.tap(),
		requestFrame: (callback) => win.requestAnimationFrame(callback),
		cancelFrame: (handle) => win.cancelAnimationFrame(handle),
		now: () => win.performance.now(),
		...(gestures.selection
			? {
					selection: gestures.selection,
					setTimeout: (callback: () => void, ms: number) => win.setTimeout(callback, ms),
					clearTimeout: (handle: number) => win.clearTimeout(handle),
				}
			: {}),
	});
	/**
	 * A touch's later events go to the element it began on, even after that
	 * element left the document, and then they no longer pass through `host`.
	 * xterm.js's DOM renderer replaces its rows' spans whenever it redraws
	 * (a selection, output, a scroll), so the rest of the gesture is also
	 * listened for on that element itself, each event handled once.
	 */
	const handled = new WeakSet<Event>();
	let followed: EventTarget | null = null;
	const once =
		<E extends Event>(handler: (event: E) => void) =>
		(event: E): void => {
			if (handled.has(event)) return;
			handled.add(event);
			handler(event);
		};
	const follow = (at: EventTarget | null): void => {
		if (followed) {
			followed.removeEventListener('touchmove', onMove as EventListener);
			followed.removeEventListener('touchend', onEnd as EventListener);
			followed.removeEventListener('touchcancel', onCancel);
		}
		followed = at;
		if (!at) return;
		at.addEventListener('touchmove', onMove as EventListener, { passive: false });
		at.addEventListener('touchend', onEnd as EventListener, { passive: false });
		at.addEventListener('touchcancel', onCancel);
	};
	const onStart = (event: TouchEvent): void => {
		const touch = event.touches[0];
		if (event.touches.length !== 1 || !touch) {
			follow(null);
			scroller.cancel();
			return;
		}
		const at = event.target as Element | null;
		target = at && host.contains(at) ? at : host;
		follow(target === host ? null : target);
		scroller.start(touch.clientX, touch.clientY);
	};
	const onMove = once((event: TouchEvent): void => {
		const touch = event.touches[0];
		if (event.touches.length !== 1 || !touch) return;
		if (!scroller.move(touch.clientX, touch.clientY)) return;
		// The terminal's scroll: not xterm.js's own, not the page's, not a drawer's.
		event.preventDefault();
		event.stopPropagation();
	});
	const onEnd = once((event: TouchEvent): void => {
		// The mouse events a browser makes up after a touch would reach xterm.js,
		// whose mousedown drops the selection just made.
		if (scroller.selecting) event.preventDefault();
		follow(null);
		scroller.end();
	});
	const onCancel = once((): void => {
		follow(null);
		scroller.cancel();
	});
	// A long press is the selection's, not the WebView's menu.
	const onContextMenu = (event: Event): void => {
		if (gestures.selection) event.preventDefault();
	};
	host.addEventListener('touchstart', onStart, { capture: true, passive: true });
	host.addEventListener('touchmove', onMove, { capture: true, passive: false });
	host.addEventListener('touchend', onEnd, { capture: true, passive: false });
	host.addEventListener('touchcancel', onCancel, { capture: true });
	host.addEventListener('contextmenu', onContextMenu, { capture: true });
	return () => {
		scroller.dispose();
		follow(null);
		host.removeEventListener('touchstart', onStart, { capture: true });
		host.removeEventListener('touchmove', onMove, { capture: true });
		host.removeEventListener('touchend', onEnd, { capture: true });
		host.removeEventListener('touchcancel', onCancel, { capture: true });
		host.removeEventListener('contextmenu', onContextMenu, { capture: true });
	};
}

/** What a touch on the terminal can mean beside scrolling. */
export interface TouchGestures {
	/** A short touch that did not move. */
	tap(): void;
	/** A held touch selects; without this it does nothing. */
	selection?: TouchSelection;
}
