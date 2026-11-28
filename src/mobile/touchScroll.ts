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

export interface TouchScrollDeps {
	/** Scroll by `deltaY` pixels (positive is towards newer output), at the finger. */
	scroll(deltaY: number, clientX: number, clientY: number): void;
	/** A tap: no drag, short. */
	tap(): void;
	requestFrame(callback: (time: number) => void): number;
	cancelFrame(handle: number): void;
	now(): number;
}

type Axis = 'undecided' | 'vertical' | 'sideways';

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

	constructor(private readonly deps: TouchScrollDeps) {}

	/** Whether a fling is running. */
	get flinging(): boolean {
		return this.fling !== 0;
	}

	start(x: number, y: number): void {
		this.caught = this.flinging;
		this.stopFling();
		this.touching = true;
		this.axis = 'undecided';
		this.startX = this.lastX = x;
		this.startY = this.lastY = y;
		this.startTime = this.deps.now();
		this.samples = [{ y, time: this.startTime }];
	}

	/** A move. True when it is the terminal's scroll, to be kept from everyone else. */
	move(x: number, y: number): boolean {
		if (!this.touching) return false;
		if (this.axis === 'undecided') {
			const dx = Math.abs(x - this.startX);
			const dy = Math.abs(y - this.startY);
			if (Math.max(dx, dy) < TOUCH_SLOP_PX) return false;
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
		const now = this.deps.now();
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
		this.touching = false;
		this.axis = 'undecided';
	}

	stopFling(): void {
		if (this.fling !== 0) this.deps.cancelFrame(this.fling);
		this.fling = 0;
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
export function attachTouchScroll(host: HTMLElement, onTap: () => void): () => void {
	const win = host.win;
	let target: Element = host;
	const scroller = new TouchScroller({
		scroll: (deltaY, clientX, clientY) => {
			target.dispatchEvent(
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
		tap: onTap,
		requestFrame: (callback) => win.requestAnimationFrame(callback),
		cancelFrame: (handle) => win.cancelAnimationFrame(handle),
		now: () => win.performance.now(),
	});
	const onStart = (event: TouchEvent): void => {
		const touch = event.touches[0];
		if (event.touches.length !== 1 || !touch) {
			scroller.cancel();
			return;
		}
		const at = event.target as Element | null;
		target = at && host.contains(at) ? at : host;
		scroller.start(touch.clientX, touch.clientY);
	};
	const onMove = (event: TouchEvent): void => {
		const touch = event.touches[0];
		if (event.touches.length !== 1 || !touch) return;
		if (!scroller.move(touch.clientX, touch.clientY)) return;
		// The terminal's scroll: not xterm.js's own, not the page's, not a drawer's.
		event.preventDefault();
		event.stopPropagation();
	};
	const onEnd = (): void => scroller.end();
	const onCancel = (): void => scroller.cancel();
	host.addEventListener('touchstart', onStart, { capture: true, passive: true });
	host.addEventListener('touchmove', onMove, { capture: true, passive: false });
	host.addEventListener('touchend', onEnd, { capture: true });
	host.addEventListener('touchcancel', onCancel, { capture: true });
	return () => {
		scroller.stopFling();
		host.removeEventListener('touchstart', onStart, { capture: true });
		host.removeEventListener('touchmove', onMove, { capture: true });
		host.removeEventListener('touchend', onEnd, { capture: true });
		host.removeEventListener('touchcancel', onCancel, { capture: true });
	};
}
