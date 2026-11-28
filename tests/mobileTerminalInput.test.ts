/**
 * The phone's terminal input, without the DOM: what the key bar's keys send,
 * what Ctrl makes of a typed character, the latch, and the finger-scroll
 * gesture (`src/mobile/terminalInput.ts`, `src/mobile/touchScroll.ts`).
 */
import { describe, expect, it } from 'vitest';
import { controlCharacter, keySequence, ModifierLatch, withControl } from '../src/mobile/terminalInput';
import { FLING_MIN_SPEED, TAP_MAX_MS, TOUCH_SLOP_PX, TouchScroller } from '../src/mobile/touchScroll';

describe('keySequence', () => {
	it('sends Esc, Tab and Enter as their bytes, with or without Ctrl', () => {
		for (const ctrl of [false, true]) {
			expect(keySequence('esc', ctrl, false)).toBe('\x1b');
			expect(keySequence('tab', ctrl, false)).toBe('\t');
			expect(keySequence('enter', ctrl, false)).toBe('\r');
		}
	});

	it('sends the arrows as CSI, or SS3 under application cursor keys', () => {
		expect(['up', 'down', 'right', 'left'].map((key) => keySequence(key as 'up', false, false))).toEqual([
			'\x1b[A',
			'\x1b[B',
			'\x1b[C',
			'\x1b[D',
		]);
		expect(keySequence('up', false, true)).toBe('\x1bOA');
	});

	it('sends Ctrl+arrow as xterm does, whatever the cursor mode', () => {
		expect(keySequence('left', true, false)).toBe('\x1b[1;5D');
		expect(keySequence('left', true, true)).toBe('\x1b[1;5D');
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

function scroller() {
	let clock = 0;
	const scrolls: number[] = [];
	let taps = 0;
	let frames: ((time: number) => void)[] = [];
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
	});
	return {
		gesture,
		scrolls,
		taps: () => taps,
		advance: (ms: number) => {
			clock += ms;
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
