/**
 * Read aloud's player (#206, ADR-0017 layer 4): Web Audio. Each piece is
 * decoded and started at its time on the context's clock, so pieces play
 * back to back without gaps; suspending the context is pause, and keeps
 * the position exactly.
 *
 * One context for the plugin, made in the first play click and resumed in
 * every one after: iOS lets audio start only from a user gesture. Where the
 * Audio Session API is (Safari 16.4+), a reading asks for `playback`, which
 * the ring/silent switch does not mute, and gives back what was there.
 *
 * Shared by both halves: browser APIs only.
 */

import type { AudioOutput, Sound } from './reading';

type ContextClass = typeof AudioContext;

interface AudioSessionNavigator {
	audioSession?: { type: string };
}

function audioContextClass(): ContextClass | null {
	if (typeof window === 'undefined') return null;
	const host = window as unknown as { AudioContext?: ContextClass; webkitAudioContext?: ContextClass };
	return host.AudioContext ?? host.webkitAudioContext ?? null;
}

export class WebAudioOutput implements AudioOutput<AudioBuffer> {
	private sessionType: string | null = null;

	constructor(private readonly context: AudioContext) {}

	now(): number {
		return this.context.currentTime;
	}

	decode(data: ArrayBuffer): Promise<AudioBuffer> {
		// decodeAudioData detaches the buffer it is given; the cache keeps its own.
		return this.context.decodeAudioData(data.slice(0));
	}

	duration(buffer: AudioBuffer): number {
		return buffer.duration;
	}

	play(buffer: AudioBuffer, when: number): Sound {
		const source = this.context.createBufferSource();
		source.buffer = buffer;
		source.connect(this.context.destination);
		source.start(when);
		return {
			stop: () => {
				try {
					source.stop();
				} catch {
					// Already ended.
				}
				source.disconnect();
			},
		};
	}

	suspend(): void {
		void this.context.suspend().catch(() => undefined);
	}

	resume(): void {
		this.claimSession();
		void this.context.resume().catch(() => undefined);
	}

	/** The reading is over: the context rests and the audio session is given back. */
	rest(): void {
		this.suspend();
		const session = (navigator as AudioSessionNavigator).audioSession;
		if (session && this.sessionType !== null) {
			try {
				session.type = this.sessionType;
			} catch {
				// Left as it is.
			}
		}
		this.sessionType = null;
	}

	close(): void {
		void this.context.close().catch(() => undefined);
	}

	private claimSession(): void {
		const session = typeof navigator === 'undefined' ? undefined : (navigator as AudioSessionNavigator).audioSession;
		if (!session || this.sessionType !== null) return;
		try {
			this.sessionType = session.type;
			session.type = 'playback';
		} catch {
			this.sessionType = null;
		}
	}
}

/** The player, or null where this device has no Web Audio. Call from a click. */
export function createWebAudioOutput(): WebAudioOutput | null {
	const Context = audioContextClass();
	return Context ? new WebAudioOutput(new Context()) : null;
}
