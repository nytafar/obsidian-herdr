/**
 * Read aloud across Obsidian (#206, ADR-0017): one reading at a time, a
 * second play anywhere stops the first; a source's audio kept in memory so
 * playing it again costs nothing; the reading moved on, followed on screen
 * and shown on its buttons by a tick while it lasts.
 *
 * The layers it puts together: the source (`./source.ts`), the script
 * (`./script.ts`), the synthesis chain (`./synthesis.ts`), the reading
 * (`./reading.ts`) on the player (`./player.ts`), and the follower
 * (`./timeline.ts`, `./highlight.ts`).
 *
 * Shared by both halves.
 */

import { Notice } from 'obsidian';
import type { App } from 'obsidian';
import { clearTimer, setTimer, type HostTimer } from '../hostTimers';
import { speechProfileName } from '../voice/providers';
import type { VoiceService } from '../voice/service';
import { AudioCache } from './cache';
import { Highlighter } from './highlight';
import { createWebAudioOutput } from './player';
import { Reading, type AudioOutput, type Spoken } from './reading';
import { skipPhrasesFor, speechScript, type SpeechScript } from './script';
import type { ReadAloudSource } from './source';
import { chainSignature, PinnedChain, speakerChain, speechVoices } from './synthesis';
import { progressAt } from './timeline';

/** What a source's button shows. */
export type ReadAloudStatus = 'idle' | 'loading' | 'playing' | 'paused';

/** The player as the controller holds it: an output that can rest between readings and close. */
export interface ReadAloudOutput extends AudioOutput {
	rest(): void;
	close(): void;
}

export interface ReadAloudOptions {
	/** Makes the player; called in the first play click. Web Audio when left out. */
	output?: () => ReadAloudOutput | null;
	/** Tells the reader something; a notice when left out. */
	notify?: (message: string) => void;
	/** How often a reading is moved on, in ms. */
	tickMs?: number;
}

interface Active {
	key: string;
	reading: Reading;
	script: SpeechScript;
	highlighter: Highlighter;
}

const TICK_MS = 80;

export class ReadAloud {
	private readonly cache = new AudioCache();
	private output: ReadAloudOutput | null = null;
	private active: Active | null = null;
	private timer: HostTimer | null = null;
	private readonly listeners = new Set<() => void>();
	private readonly mounts = new Map<string, number>();
	private readonly unwatch: () => void;
	/** Whether a profile can be used, worked out again when the profiles change. */
	private offered: boolean | null = null;

	constructor(
		private readonly voice: VoiceService,
		private readonly options: ReadAloudOptions = {},
	) {
		// A profile chosen or changed shows or hides the buttons.
		this.unwatch = voice.onChange(() => {
			this.offered = null;
			this.changed();
		});
	}

	/** Whether a play button is offered: some profile of the active chain can be used. */
	available(): boolean {
		// Asked by every button on every tick, so not worked out each time.
		this.offered ??= speakerChain(this.voice).length > 0;
		return this.offered;
	}

	status(key: string): ReadAloudStatus {
		const active = this.active;
		if (!active || active.key !== key || active.reading.done) return 'idle';
		const state = active.reading.state;
		return state === 'ended' || state === 'stopped' ? 'idle' : state;
	}

	/** How far through the source the reading is (0 to 1); 0 when it is not being read. */
	progress(key: string): number {
		const active = this.active;
		if (!active || active.key !== key) return 0;
		return progressAt(active.script.pieces, active.reading.position());
	}

	/**
	 * The play button's click: pause or resume the source being read, or
	 * stop whatever is being read and read this one. Call it from the click
	 * itself, which is what lets audio start on iOS.
	 */
	toggle(source: ReadAloudSource): void {
		const active = this.active;
		if (active && active.key === source.key && !active.reading.done) {
			if (active.reading.state === 'paused') active.reading.resume();
			else active.reading.pause();
			return;
		}
		this.stop();
		this.start(source);
	}

	/** Pauses what is being read, keeping the place. */
	pause(): void {
		this.active?.reading.pause();
	}

	/** Stops what is being read; nothing more is asked for. */
	stop(): void {
		this.active?.reading.stop();
		this.finish();
	}

	/** Whether anything is being read, paused or not. */
	get reading(): boolean {
		return this.active !== null;
	}

	/** Hears when a status, the progress or what is offered changes. */
	onChange(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	/**
	 * A button for `key` is on screen; the returned function says it went.
	 * When the last one for the source being read goes and none comes back
	 * by the next turn of the event loop (a redraw puts one back), the
	 * reading stops: its view was closed or its turn removed.
	 */
	mount(key: string): () => void {
		this.mounts.set(key, (this.mounts.get(key) ?? 0) + 1);
		let mounted = true;
		return () => {
			if (!mounted) return;
			mounted = false;
			const left = (this.mounts.get(key) ?? 1) - 1;
			if (left > 0) {
				this.mounts.set(key, left);
				return;
			}
			this.mounts.delete(key);
			if (this.active?.key !== key) return;
			setTimer(() => {
				if (!this.mounts.has(key) && this.active?.key === key) this.stop();
			}, 0);
		};
	}

	dispose(): void {
		this.stop();
		this.unwatch();
		this.output?.close();
		this.output = null;
		this.cache.clear();
		this.listeners.clear();
	}

	private start(source: ReadAloudSource): void {
		const chain = speakerChain(this.voice);
		this.offered = chain.length > 0;
		const head = chain[0];
		if (!head) {
			this.notify('No read-aloud profile can be used on this device.');
			return;
		}
		const script = speechScript(source.markdown(), { phrases: skipPhrasesFor(head.voice) });
		if (script.pieces.length === 0) {
			this.notify('There is nothing to read aloud here.');
			return;
		}
		this.output ??= (this.options.output ?? createWebAudioOutput)();
		const output = this.output;
		if (!output) {
			this.notify('This device cannot play audio here.');
			return;
		}
		const entry = this.cache.entry(`${source.key}\n${chainSignature(chain)}`);
		const synth = new PinnedChain(speechVoices(this.voice, chain), entry.pinned);
		const speak = async (text: string): Promise<Spoken> => {
			const spoken = await synth.speak(text);
			entry.pinned = synth.pinned?.id ?? entry.pinned;
			return spoken;
		};
		const reading = new Reading(
			script.pieces.map((piece) => piece.text),
			speak,
			output,
			entry.pieces,
			{
				changed: () => this.changed(),
				failed: (error) => {
					const name = synth.pinned?.name ?? speechProfileName(head);
					this.notify(`${name}: ${error instanceof Error ? error.message : String(error)}`);
				},
			},
		);
		this.active = { key: source.key, reading, script, highlighter: new Highlighter(() => source.elements(), script) };
		reading.start();
		this.tick();
	}

	/** Moves the reading on and shows where it is, until it is over. */
	private tick(): void {
		clearTimer(this.timer);
		this.timer = null;
		const active = this.active;
		if (!active) return;
		active.reading.tick();
		if (active.reading.done) {
			this.finish();
			return;
		}
		active.highlighter.show(active.reading.position());
		this.changed();
		this.timer = setTimer(() => this.tick(), this.options.tickMs ?? TICK_MS);
	}

	/** The reading is over: its marks off, the player resting, the buttons idle. */
	private finish(): void {
		clearTimer(this.timer);
		this.timer = null;
		const active = this.active;
		if (!active) return;
		this.active = null;
		active.highlighter.clear();
		this.output?.rest();
		this.changed();
	}

	private changed(): void {
		for (const listener of [...this.listeners]) listener();
	}

	private notify(message: string): void {
		if (this.options.notify) this.options.notify(message);
		else new Notice(message);
	}
}

const READERS = new WeakMap<App, ReadAloud>();

/** Makes `reader` the one `readAloudOf(app)` finds; null takes it away again. */
export function provideReadAloud(app: App, reader: ReadAloud | null): void {
	if (reader) READERS.set(app, reader);
	else READERS.delete(app);
}

/** The plugin's read aloud for this app, or null before it is installed or after unload. */
export function readAloudOf(app: App): ReadAloud | null {
	return READERS.get(app) ?? null;
}
