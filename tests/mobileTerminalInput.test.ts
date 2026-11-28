/**
 * The phone's terminal input, without the DOM: what the key bar's keys send,
 * what Ctrl makes of a typed character, the latch, and the finger-scroll
 * gesture (`src/mobile/terminalInput.ts`, `src/mobile/touchScroll.ts`).
 */
import { describe, expect, it } from 'vitest';
import {
	controlCharacter,
	KEY_BAR_KEYS,
	KEY_BAR_ROWS,
	keySequence,
	ModifierLatch,
	withControl,
	withModifiers,
} from '../src/mobile/terminalInput';
import { FLING_MIN_SPEED, HOLD_MS, TAP_MAX_MS, TOUCH_SLOP_PX, TouchScroller } from '../src/mobile/touchScroll';
import { selectionSpan } from '../src/views/renderer/TerminalRenderer';

const NONE = { ctrl: false, alt: false };
const CTRL = { ctrl: true, alt: false };
const ALT = { ctrl: false, alt: true };
const BOTH = { ctrl: true, alt: true };

describe('keySequence', () => {
	it('sends Esc, Tab and Enter as their bytes, with or without Ctrl', () => {
		for (const modifiers of [NONE, CTRL]) {
			expect(keySequence('esc', modifiers, false)).toBe('\x1b');
			expect(keySequence('tab', modifiers, false)).toBe('\t');
			expect(keySequence('enter', modifiers, false)).toBe('\r');
		}
	});

	it('sends the arrows as CSI, or SS3 under application cursor keys', () => {
		expect(['up', 'down', 'right', 'left'].map((key) => keySequence(key as 'up', NONE, false))).toEqual([
			'\x1b[A',
			'\x1b[B',
			'\x1b[C',
			'\x1b[D',
		]);
		expect(keySequence('up', NONE, true)).toBe('\x1bOA');
	});

	it('sends modified arrows as xterm does, whatever the cursor mode', () => {
		expect(keySequence('left', CTRL, false)).toBe('\x1b[1;5D');
		expect(keySequence('left', CTRL, true)).toBe('\x1b[1;5D');
		expect(keySequence('right', ALT, true)).toBe('\x1b[1;3C');
		expect(keySequence('up', BOTH, false)).toBe('\x1b[1;7A');
	});

	it('sends the page keys as CSI 5 ~ and CSI 6 ~, with the modifier parameter when latched', () => {
		expect(keySequence('pgup', NONE, false)).toBe('\x1b[5~');
		expect(keySequence('pgdn', NONE, true)).toBe('\x1b[6~');
		expect(keySequence('pgup', CTRL, false)).toBe('\x1b[5;5~');
		expect(keySequence('pgdn', ALT, false)).toBe('\x1b[6;3~');
	});

	it('types the characters, with Ctrl where a terminal maps it', () => {
		expect(['slash', 'minus', 'pipe', 'tilde'].map((key) => keySequence(key as 'pipe', NONE, false))).toEqual([
			'/',
			'-',
			'|',
			'~',
		]);
		expect(keySequence('slash', CTRL, false)).toBe('\x1f');
		expect(keySequence('minus', CTRL, false)).toBe('\x1f');
		// Ctrl means nothing for these: typed as they are.
		expect(keySequence('pipe', CTRL, false)).toBe('|');
		expect(keySequence('tilde', CTRL, false)).toBe('~');
	});

	it('puts an Esc in front for Alt on everything but the arrows and page keys', () => {
		expect(keySequence('enter', ALT, false)).toBe('\x1b\r');
		expect(keySequence('esc', ALT, false)).toBe('\x1b\x1b');
		expect(keySequence('tab', BOTH, false)).toBe('\x1b\t');
		expect(keySequence('slash', BOTH, false)).toBe('\x1b\x1f');
	});
});

describe('the key bar layout', () => {
	it('has two rows of eight, with the arrows an inverted T', () => {
		expect(KEY_BAR_ROWS.map((row) => row.length)).toEqual([8, 8]);
		const [top, bottom] = KEY_BAR_ROWS;
		const up = (top as readonly string[]).indexOf('up');
		expect((bottom as readonly string[]).indexOf('down')).toBe(up);
		expect((bottom as readonly string[]).indexOf('left')).toBe(up - 1);
		expect((bottom as readonly string[]).indexOf('right')).toBe(up + 1);
		expect(new Set(KEY_BAR_KEYS).size).toBe(KEY_BAR_KEYS.length);
	});
});

describe('withModifiers', () => {
	it('puts Ctrl on the first character, then Alt as an Esc in front', () => {
		expect(withModifiers('cd', NONE)).toBe('cd');
		expect(withModifiers('cd', CTRL)).toBe('\x03d');
		expect(withModifiers('b', ALT)).toBe('\x1bb');
		expect(withModifiers('x', BOTH)).toBe('\x1b\x18');
		expect(withModifiers('', ALT)).toBe('');
	});
});

describe('controlCharacter', () => {
	it('makes letters of either case into C0 controls', () => {
		expect(controlCharacter('c')).toBe('\x03');
		expect(controlCharacter('C')).toBe('\x03');
		expect(controlCharacter('a')).toBe('\x01');
		expect(controlCharacter('z')).toBe('\x1a');
	});

	it('knows the punctuation a terminal maps', () => {
		expect(controlCharacter(' ')).toBe('\x00');
		expect(controlCharacter('[')).toBe('\x1b');
		expect(controlCharacter('\\')).toBe('\x1c');
		expect(controlCharacter(']')).toBe('\x1d');
		expect(controlCharacter('?')).toBe('\x7f');
	});

	it('is null for what Ctrl means nothing for', () => {
		expect(controlCharacter('æ')).toBeNull();
		expect(controlCharacter('ab')).toBeNull();
		expect(controlCharacter('')).toBeNull();
	});

	it('applies to the first character a keyboard typed and leaves the rest', () => {
		expect(withControl('cd')).toBe('\x03d');
		expect(withControl('æ')).toBe('æ');
	});
});

describe('ModifierLatch', () => {
	it('goes off, once, locked, off on taps, and a key spends only the once', () => {
		const latch = new ModifierLatch();
		const seen: string[] = [];
		latch.onChange((state) => seen.push(state));
		latch.tap();
		expect(latch.active).toBe(true);
		latch.spend();
		expect(latch.state).toBe('off');
		latch.tap();
		latch.tap();
		latch.spend();
		expect(latch.state).toBe('locked');
		latch.tap();
		expect(seen).toEqual(['once', 'off', 'once', 'locked', 'off']);
	});
});

function scroller({ selectable = false, selectsText = true } = {}) {
	let clock = 0;
	const scrolls: number[] = [];
	let taps = 0;
	let frames: ((time: number) => void)[] = [];
	/** What the selection saw: start, extend and end, with their points. */
	const selection: string[] = [];
	let timers = new Map<number, { at: number; callback: () => void }>();
	let nextTimer = 1;
	const gesture = new TouchScroller({
		scroll: (delta) => scrolls.push(delta),
		tap: () => taps++,
		requestFrame: (callback) => {
			frames.push(callback);
			return frames.length;
		},
		cancelFrame: () => {
			frames = [];
		},
		now: () => clock,
		...(selectable
			? {
					selection: {
						start: (x: number, y: number) => {
							selection.push(`start ${x},${y}`);
							return selectsText;
						},
						extend: (x: number, y: number) => {
							selection.push(`extend ${x},${y}`);
						},
						end: () => {
							selection.push('end');
						},
					},
					setTimeout: (callback: () => void, ms: number) => {
						timers.set(nextTimer, { at: clock + ms, callback });
						return nextTimer++;
					},
					clearTimeout: (handle: number) => {
						timers.delete(handle);
					},
				}
			: {}),
	});
	return {
		gesture,
		scrolls,
		selection,
		taps: () => taps,
		pendingTimers: () => timers.size,
		advance: (ms: number) => {
			clock += ms;
			const due = [...timers].filter(([, timer]) => timer.at <= clock);
			timers = new Map([...timers].filter(([, timer]) => timer.at > clock));
			for (const [, timer] of due) timer.callback();
		},
		/** Runs fling frames 16 ms apart until it stops; returns how many ran. */
		runFling: (limit = 1000) => {
			let ran = 0;
			while (frames.length > 0 && ran < limit) {
				const due = frames;
				frames = [];
				clock += 16;
				for (const frame of due) frame(clock);
				ran++;
			}
			return ran;
		},
	};
}

describe('TouchScroller: selecting on a hold', () => {
	it('starts a selection where the finger rests once held still, follows it, and ends on the lift', () => {
		const t = scroller({ selectable: true });
		t.gesture.start(100, 100);
		t.gesture.move(103, 102);
		t.advance(HOLD_MS);
		expect(t.gesture.selecting).toBe(true);
		expect(t.gesture.move(180, 140)).toBe(true);
		t.gesture.end();
		expect(t.selection).toEqual(['start 103,102', 'extend 180,140', 'end']);
		expect(t.scrolls).toEqual([]);
		expect(t.taps()).toBe(0);
		expect(t.gesture.selecting).toBe(false);
	});

	it('never selects on a swipe that moved before the hold: it scrolls and flings as before', () => {
		const t = scroller({ selectable: true });
		t.gesture.start(100, 400);
		for (let i = 1; i <= 5; i++) {
			t.advance(10);
			t.gesture.move(100, 400 - i * 20);
		}
		t.advance(HOLD_MS);
		t.gesture.end();
		expect(t.selection).toEqual([]);
		expect(t.scrolls.length).toBeGreaterThan(0);
		// A lift long after the last move: no fling, and nothing selected.
		expect(t.gesture.selecting).toBe(false);
	});

	it('keeps a short tap a tap, and leaves no hold behind it', () => {
		const t = scroller({ selectable: true });
		t.gesture.start(100, 100);
		t.advance(TAP_MAX_MS - 1);
		t.gesture.end();
		expect(t.taps()).toBe(1);
		expect(t.pendingTimers()).toBe(0);
		t.advance(HOLD_MS);
		expect(t.selection).toEqual([]);
	});

	it('does not select when catching a fling', () => {
		const t = scroller({ selectable: true });
		t.gesture.start(100, 400);
		for (let i = 1; i <= 5; i++) {
			t.advance(10);
			t.gesture.move(100, 400 - i * 20);
		}
		t.gesture.end();
		expect(t.gesture.flinging).toBe(true);
		t.gesture.start(100, 200);
		t.advance(HOLD_MS);
		expect(t.selection).toEqual([]);
	});

	it('stays a held touch when there is nothing to select there', () => {
		const t = scroller({ selectable: true, selectsText: false });
		t.gesture.start(100, 100);
		t.advance(HOLD_MS);
		expect(t.gesture.selecting).toBe(false);
		t.gesture.end();
		expect(t.selection).toEqual(['start 100,100']);
		expect(t.taps()).toBe(0);
	});

	it('ends the selection made so far when the system takes the touch', () => {
		const t = scroller({ selectable: true });
		t.gesture.start(100, 100);
		t.advance(HOLD_MS);
		t.gesture.cancel();
		expect(t.selection).toEqual(['start 100,100', 'end']);
	});

	it('holds no timer without a selection to drive', () => {
		const t = scroller();
		t.gesture.start(100, 100);
		expect(t.pendingTimers()).toBe(0);
	});
});

describe('selectionSpan', () => {
	it('counts the cells from the earlier end to the later, both included, across rows', () => {
		expect(selectionSpan({ column: 2, row: 5 }, { column: 6, row: 5 }, 80, 1)).toEqual({ column: 2, row: 5, length: 5 });
		expect(selectionSpan({ column: 6, row: 5 }, { column: 2, row: 5 }, 80, 1)).toEqual({ column: 2, row: 5, length: 5 });
		expect(selectionSpan({ column: 78, row: 5 }, { column: 1, row: 6 }, 80, 1)).toEqual({ column: 78, row: 5, length: 4 });
		expect(selectionSpan({ column: 3, row: 9 }, { column: 3, row: 9 }, 80, 1).length).toBe(1);
	});

	it('takes a wide glyph at the end whole', () => {
		expect(selectionSpan({ column: 0, row: 0 }, { column: 4, row: 0 }, 80, 2).length).toBe(6);
	});
});

describe('TouchScroller', () => {
	it('is a tap when the finger did not move and lifted soon', () => {
		const t = scroller();
		t.gesture.start(100, 100);
		t.gesture.move(102, 103);
		t.advance(TAP_MAX_MS - 1);
		t.gesture.end();
		expect(t.taps()).toBe(1);
		expect(t.scrolls).toEqual([]);
	});

	it('is no tap when held long', () => {
		const t = scroller();
		t.gesture.start(100, 100);
		t.advance(TAP_MAX_MS + 1);
		t.gesture.end();
		expect(t.taps()).toBe(0);
	});

	it('scrolls a vertical drag by the finger\'s pixels, towards newer output when the finger goes up', () => {
		const t = scroller();
		t.gesture.start(100, 300);
		expect(t.gesture.move(100, 300 - TOUCH_SLOP_PX - 2)).toBe(true);
		t.advance(50);
		expect(t.gesture.move(100, 270)).toBe(true);
		expect(t.scrolls).toEqual([TOUCH_SLOP_PX + 2, 300 - TOUCH_SLOP_PX - 2 - 270]);
		t.advance(500);
		t.gesture.end();
		// Lifted long after the last move: no fling, no tap.
		expect(t.runFling()).toBe(0);
		expect(t.taps()).toBe(0);
	});

	it('leaves a sideways drag alone', () => {
		const t = scroller();
		t.gesture.start(100, 300);
		expect(t.gesture.move(100 + TOUCH_SLOP_PX + 5, 302)).toBe(false);
		expect(t.gesture.move(200, 280)).toBe(false);
		t.gesture.end();
		expect(t.scrolls).toEqual([]);
		expect(t.taps()).toBe(0);
	});

	it('flings on after a fast lift, slowing down until it stops, the same way as the drag', () => {
		const t = scroller();
		t.gesture.start(100, 400);
		for (let i = 1; i <= 5; i++) {
			t.advance(10);
			t.gesture.move(100, 400 - i * 20);
		}
		t.gesture.end();
		expect(t.gesture.flinging).toBe(true);
		const dragged = t.scrolls.length;
		const ran = t.runFling();
		expect(ran).toBeGreaterThan(5);
		const flung = t.scrolls.slice(dragged);
		expect(flung.every((delta) => delta > 0)).toBe(true);
		expect(flung.at(-1) ?? 0).toBeLessThan(flung[0] ?? 0);
		expect(t.gesture.flinging).toBe(false);
	});

	it('does not fling below the speed threshold', () => {
		const t = scroller();
		t.gesture.start(100, 400);
		for (let i = 1; i <= 5; i++) {
			t.advance(50);
			t.gesture.move(100, 400 - i * 10 * FLING_MIN_SPEED * 2);
		}
		t.gesture.end();
		expect(t.gesture.flinging).toBe(false);
	});

	it('stops a fling on the next touch, and catching it is not a tap', () => {
		const t = scroller();
		t.gesture.start(100, 400);
		for (let i = 1; i <= 5; i++) {
			t.advance(10);
			t.gesture.move(100, 400 - i * 20);
		}
		t.gesture.end();
		expect(t.gesture.flinging).toBe(true);
		t.gesture.start(100, 200);
		expect(t.gesture.flinging).toBe(false);
		t.advance(50);
		t.gesture.end();
		expect(t.taps()).toBe(0);
	});
});
