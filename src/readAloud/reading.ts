/**
 * One reading (#206, ADR-0017): a script's pieces fetched one at a time, the
 * next only once the one before it is playing, and scheduled back to back
 * on an audio clock. Stopping stops the requests: nothing is asked for after
 * a stop, and a piece already asked for is kept for next time.
 *
 * It knows no provider and no Web Audio: the pieces come from `speak`, the
 * sound goes to an {@link AudioOutput}, and what came back is kept in
 * `store`, so the same pieces read again are not requested. The owner calls
 * {@link Reading.tick} while it plays, which is when the next piece is asked
 * for and the end is noticed.
 *
 * Pause suspends the output's clock, so the position is kept exactly and
 * everything scheduled stays scheduled.
 *
 * Shared by both halves.
 */

import { positionAt, type Scheduled, type ScriptPosition } from './timeline';

/** One piece as it came back: its audio and, where the provider says, when each character of its text starts. */
export interface Spoken {
	data: ArrayBuffer;
	times?: readonly number[];
}

/** A sound set to play, which can be stopped. */
export interface Sound {
	stop(): void;
}

/**
 * Where a reading's sound goes: a clock in seconds that stands still while
 * suspended, and pieces decoded and set to play at a time on it.
 */
export interface AudioOutput<B = unknown> {
	now(): number;
	decode(data: ArrayBuffer): Promise<B>;
	duration(buffer: B): number;
	play(buffer: B, when: number): Sound;
	suspend(): void;
	resume(): void;
}

export type ReadingState = 'loading' | 'playing' | 'paused' | 'ended' | 'stopped';

export interface ReadingHooks {
	/** The state, the schedule or what has come back changed. */
	changed(): void;
	/** A piece could not be spoken or decoded; what was before it still plays. */
	failed(error: unknown): void;
}

export class Reading<B = unknown> {
	private current: ReadingState = 'loading';
	private readonly scheduled: Scheduled[] = [];
	private readonly sounds: Sound[] = [];
	/** What came back, in order: pieces are asked for one at a time, in order. */
	private readonly audio: Spoken[] = [];
	private fetching = false;
	private decoding = false;
	private paused = false;
	/** How many pieces will play: all of them, or those before one that failed. */
	private limit: number;

	constructor(
		private readonly texts: readonly string[],
		private readonly speak: (text: string) => Promise<Spoken>,
		private readonly output: AudioOutput<B>,
		private readonly store: Map<string, Spoken>,
		private readonly hooks: ReadingHooks,
	) {
		this.limit = texts.length;
	}

	get state(): ReadingState {
		return this.current;
	}

	/** Over: played to the end, or stopped. */
	get done(): boolean {
		return this.current === 'ended' || this.current === 'stopped';
	}

	/** When each piece set to play starts, and how long it is. */
	get schedule(): readonly Scheduled[] {
		return this.scheduled;
	}

	/** The place being heard now, or null before anything is scheduled. */
	position(): ScriptPosition | null {
		return positionAt(this.scheduled, this.output.now());
	}

	/** Starts it; call from the click, which is what lets audio start on iOS. */
	start(): void {
		this.output.resume();
		this.pump();
	}

	pause(): void {
		if (this.done || this.paused) return;
		this.paused = true;
		this.output.suspend();
		this.current = 'paused';
		this.hooks.changed();
	}

	resume(): void {
		if (this.done || !this.paused) return;
		this.paused = false;
		this.output.resume();
		this.current = this.scheduled.length > 0 ? 'playing' : 'loading';
		this.pump();
		this.hooks.changed();
	}

	/** Silences it and asks for nothing more. */
	stop(): void {
		if (this.done) return;
		this.current = 'stopped';
		for (const sound of this.sounds) sound.stop();
		this.hooks.changed();
	}

	/** Moves it on: the next piece asked for, the end noticed. */
	tick(): void {
		this.pump();
	}

	private pump(): void {
		if (this.done) return;
		const now = this.output.now();
		let heard = -1;
		for (let index = 0; index < this.scheduled.length; index += 1) {
			if ((this.scheduled[index] as Scheduled).when <= now) heard = index;
		}
		if (!this.decoding && this.scheduled.length < this.audio.length && this.scheduled.length < this.limit) {
			this.decode(this.scheduled.length);
		}
		const next = this.audio.length;
		if (!this.fetching && next < this.limit && next <= heard + 1) this.acquire(next);
		if (this.done) return;
		const last = this.scheduled[this.scheduled.length - 1];
		const finished = this.scheduled.length >= this.limit && !this.decoding;
		if (finished && (!last || now >= last.when + last.duration)) {
			this.current = 'ended';
			this.hooks.changed();
		}
	}

	/** Piece `index`, from the store or asked for. */
	private acquire(index: number): void {
		const text = this.texts[index] ?? '';
		const kept = this.store.get(text);
		if (kept) {
			this.audio.push(kept);
			this.pump();
			return;
		}
		this.fetching = true;
		this.speak(text).then(
			(spoken) => {
				this.fetching = false;
				// Paid for either way: kept for the next time this is read.
				this.store.set(text, spoken);
				if (this.done) return;
				this.audio.push(spoken);
				this.pump();
				this.hooks.changed();
			},
			(error: unknown) => {
				this.fetching = false;
				if (this.done) return;
				this.fail(index, error);
			},
		);
	}

	private decode(index: number): void {
		this.decoding = true;
		const { data, times } = this.audio[index] as Spoken;
		this.output.decode(data).then(
			(buffer) => {
				this.decoding = false;
				if (this.done) return;
				const now = this.output.now();
				const last = this.scheduled[this.scheduled.length - 1];
				const when = Math.max(now, last ? last.when + last.duration : now);
				this.scheduled.push({ when, duration: this.output.duration(buffer), ...(times ? { times } : {}) });
				this.sounds.push(this.output.play(buffer, when));
				if (!this.paused) this.current = 'playing';
				this.pump();
				this.hooks.changed();
			},
			(error: unknown) => {
				this.decoding = false;
				if (this.done) return;
				this.fail(index, error);
			},
		);
	}

	/** Nothing from `index` on plays; what is before it plays out. */
	private fail(index: number, error: unknown): void {
		this.limit = Math.min(this.limit, index);
		this.hooks.failed(error);
		this.pump();
		this.hooks.changed();
	}
}
