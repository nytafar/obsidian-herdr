/**
 * When the empty rounded prompt box is folded to one row.
 *
 * It used to follow the focus: empty and nothing in it focused was folded. But
 * the focus says where a key goes, not whether somebody is using the box: a tap
 * on a picker, a menu, iOS or a redrawn button all take it, and the box folded
 * under the finger. Worse, a press on a button opened a folded box, so what sat
 * above it (the queue's rows) moved between the press and its click, and the
 * click landed elsewhere.
 *
 * So the box is **in use** or it is not, and only these change that:
 *
 * - It is taken into use when the text area gets the focus, or a key moves the
 *   focus to one of its controls. A press on a control never does it: the
 *   control does its work with nothing moving under the finger.
 * - It is let go when the user goes elsewhere: a press outside the box and what
 *   belongs to it, a key that moves the focus out, or the keyboard put away. A
 *   scroll is not such a press, and neither is another window or app.
 *
 * It is let go a moment after the press is over, never during one, so what was
 * pressed is still in place for its click; and not at all if the focus is back
 * by then. In doubt the box stays open: a press outside always folds it.
 *
 * In use or not, a box with something in it is open, as one is while its
 * context breakdown is ({@link BoxFold.keep}). One the waiting card stands in
 * for is not folded, and starts anew when it is back. And with the setting off
 * the box never folds.
 *
 * Pure: `./promptBox.ts` says what happened and draws {@link BoxFold.folded}.
 */

import { clearTimer, setTimer, type HostTimer } from '../hostTimers';

/** From a press's end until the box is let go: the click has landed, and a focus on its way back is there. */
export const LET_GO_MS = 150;
/** How long after a press the focus still moves by it: a tap moves it once the finger is up, and iOS some time later. */
export const PRESS_MOVES_FOCUS_MS = 500;

export interface BoxFoldOptions {
	/** The setting: whether an empty box folds at all. */
	enabled: () => boolean;
	/** Whether something in the box has the focus now. */
	focused: () => boolean;
	/** Draws the box, folded or not; called when that changes. */
	draw: (folded: boolean) => void;
	now?: () => number;
}

export class BoxFold {
	private inUse = false;
	private empty = true;
	private kept = false;
	private covered = false;
	/** The press that is down, or the last one. */
	private press: { inside: boolean; down: boolean; at: number } | null = null;
	/** The user has gone elsewhere: let go once no press is down. */
	private leaving = false;
	private timer: HostTimer | null = null;
	private drawn = false;

	constructor(private readonly options: BoxFoldOptions) {}

	get folded(): boolean {
		return this.empty && !this.inUse && !this.kept && !this.covered && this.options.enabled();
	}

	/** Draws the box again if it should look otherwise: also for a setting that changed. */
	sync(): void {
		const folded = this.folded;
		if (folded === this.drawn) return;
		this.drawn = folded;
		this.options.draw(folded);
	}

	/** Whether nothing is typed, attached or dictated. */
	setEmpty(empty: boolean): void {
		this.empty = empty;
		this.sync();
	}

	/** Holds the box open for something in it that would fold away with it. */
	keep(kept: boolean): void {
		this.kept = kept;
		this.sync();
	}

	/** The waiting card stands in for the box, or no longer. */
	cover(covered: boolean): void {
		if (this.covered === covered) return;
		this.covered = covered;
		if (!covered) this.inUse = this.options.focused();
		this.sync();
	}

	/** The focus came into the box: `typing` to the text area, else to a control. */
	entered(typing: boolean): void {
		if (!typing && this.byPress()) return;
		this.stay();
		this.inUse = true;
		this.sync();
	}

	/** The focus left the box. `away`: the whole window lost it, so nothing was done here. */
	left(away: boolean): void {
		if (away) return;
		if (this.press?.inside && this.byPress()) return;
		this.leaving = true;
		if (!this.press?.down) this.letGoSoon();
	}

	/** A press began. `inside`: in the box, or in what belongs to it. */
	pressed(inside: boolean): void {
		this.press = { inside, down: true, at: this.now() };
		if (inside) this.stay();
		else this.stop();
	}

	/** It ended. `scrolled`: it became a scroll, and pressed nothing. */
	released(scrolled: boolean): void {
		if (!this.press?.down) return;
		this.press = { ...this.press, down: false, at: this.now() };
		if (!this.press.inside && !scrolled) this.leaving = true;
		if (this.leaving) this.letGoSoon();
	}

	destroy(): void {
		this.stop();
	}

	/** Whether the focus moves now because of a press. */
	private byPress(): boolean {
		return this.press !== null && (this.press.down || this.now() - this.press.at < PRESS_MOVES_FOCUS_MS);
	}

	private stay(): void {
		this.leaving = false;
		this.stop();
	}

	private stop(): void {
		clearTimer(this.timer);
		this.timer = null;
	}

	private letGoSoon(): void {
		this.stop();
		this.timer = setTimer(() => {
			this.timer = null;
			this.leaving = false;
			if (this.options.focused()) return;
			this.inUse = false;
			this.sync();
		}, LET_GO_MS);
	}

	private now(): number {
		return (this.options.now ?? Date.now)();
	}
}
