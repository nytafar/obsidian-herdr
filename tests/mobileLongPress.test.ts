/**
 * The agent sheet's long press (`src/mobile/longPress.ts`): a resting finger
 * or a `contextmenu` opens the row menu once, a drifting finger is a scroll,
 * and the click the lifted finger sends does not open the row as well.
 */
import { describe, expect, it, vi } from 'vitest';
import { bindLongPress, LONG_PRESS_MS, LONG_PRESS_SLOP } from '../src/mobile/longPress';

type Listener = (event: Event) => void;

function rig() {
	const listeners = new Map<string, Set<Listener>>();
	const el = {
		addEventListener: (type: string, listener: Listener) => {
			let set = listeners.get(type);
			if (!set) listeners.set(type, (set = new Set()));
			set.add(listener);
		},
		removeEventListener: (type: string, listener: Listener) => listeners.get(type)?.delete(listener),
	} as unknown as EventTarget;
	let now = 1000;
	const pending = new Map<number, () => void>();
	let next = 1;
	const timers = {
		set: (callback: () => void) => {
			const id = next++;
			pending.set(id, callback);
			return id;
		},
		clear: (id: number) => pending.delete(id),
		now: () => now,
	};
	const row = { id: 'row-1' };
	const target = { closest: (selector: string) => (selector === '.row' ? row : null) };
	const outside = { closest: () => null };
	const onLongPress = vi.fn();
	const release = bindLongPress(el, { selector: '.row', timers, onLongPress });
	const dispatch = (type: string, extra: Record<string, unknown> = {}) => {
		const event = { target, preventDefault: vi.fn(), stopPropagation: vi.fn(), ...extra };
		for (const listener of [...(listeners.get(type) ?? [])]) listener(event as unknown as Event);
		return event;
	};
	const elapse = (ms: number) => {
		now += ms;
		if (ms >= LONG_PRESS_MS) for (const [id, callback] of [...pending]) {
			pending.delete(id);
			callback();
		}
	};
	const touch = (x: number, y: number) => ({ touches: [{ clientX: x, clientY: y }] });
	return { dispatch, elapse, touch, onLongPress, row, outside, release, listeners, pending };
}

describe('bindLongPress', () => {
	it('opens the menu once for a finger that rests, and swallows the click and the twin contextmenu', () => {
		const { dispatch, elapse, touch, onLongPress, row } = rig();
		dispatch('touchstart', touch(40, 80));
		elapse(LONG_PRESS_MS);
		expect(onLongPress).toHaveBeenCalledWith(row, { x: 40, y: 80 });
		// Android fires its own contextmenu a moment later.
		const twin = dispatch('contextmenu', { clientX: 40, clientY: 80 });
		expect(twin.preventDefault).toHaveBeenCalled();
		expect(onLongPress).toHaveBeenCalledOnce();
		const lifted = dispatch('touchend');
		expect(lifted.preventDefault).toHaveBeenCalled();
		const click = dispatch('click');
		expect(click.stopPropagation).toHaveBeenCalled();
	});

	it('is a tap, not a press, when the finger lifts early, and the click goes through', () => {
		const { dispatch, elapse, touch, onLongPress, pending } = rig();
		dispatch('touchstart', touch(40, 80));
		elapse(100);
		dispatch('touchend');
		expect(pending.size).toBe(0);
		expect(onLongPress).not.toHaveBeenCalled();
		expect(dispatch('click').stopPropagation).not.toHaveBeenCalled();
	});

	it('is a scroll when the finger drifts', () => {
		const { dispatch, elapse, touch, onLongPress } = rig();
		dispatch('touchstart', touch(40, 80));
		dispatch('touchmove', touch(40, 80 + LONG_PRESS_SLOP + 1));
		elapse(LONG_PRESS_MS);
		expect(onLongPress).not.toHaveBeenCalled();
	});

	it('opens on a contextmenu alone (a right click, or a WebView that is first), and ignores one off the rows', () => {
		const { dispatch, onLongPress, row, outside } = rig();
		dispatch('contextmenu', { clientX: 5, clientY: 6 });
		expect(onLongPress).toHaveBeenCalledWith(row, { x: 5, y: 6 });
		const off = dispatch('contextmenu', { target: outside, clientX: 1, clientY: 1 });
		expect(off.preventDefault).not.toHaveBeenCalled();
		expect(onLongPress).toHaveBeenCalledOnce();
	});

	it('lets go of every listener', () => {
		const { release, listeners } = rig();
		release();
		for (const set of listeners.values()) expect(set.size).toBe(0);
	});
});
