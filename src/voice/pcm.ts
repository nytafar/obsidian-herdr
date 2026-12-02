/**
 * Live PCM (issue #201): what the capture tap delivers and what the live
 * modes make of it. The tap (`./recorder.ts`) hands over mono float samples
 * at whatever rate the device's audio runs; each consumer resamples them to
 * the rate it needs: 16 kHz for pause-split segments (Whisper's own rate)
 * and for Claude voice later (`findings/claude-voice-pipe.md`, 16 kHz s16le
 * mono), and the rate a realtime session asks for (16 or 24 kHz).
 *
 * Shared by both halves (ADR-0012): plain arithmetic, `Blob` and `btoa`.
 */

/** The rate pause-split segments and Claude voice want. */
export const PCM_RATE = 16_000;

/**
 * A streaming resampler for speech: a moving average over the source
 * samples one output sample spans (a box filter, enough to keep aliasing
 * out of speech when going down), then linear interpolation. Chunks may
 * arrive in any size; the position carries over between them.
 */
export class Resampler {
	private readonly step: number;
	private readonly taps: number;
	/** The last source samples, for the filter and the interpolation across chunks. */
	private history: Float32Array = new Float32Array(0);
	/** Where the next output sample falls, in source samples from the start of `history`. */
	private position = 0;

	constructor(
		readonly fromRate: number,
		readonly toRate: number,
	) {
		this.step = fromRate / toRate;
		this.taps = this.step > 1 ? Math.max(1, Math.round(this.step)) : 1;
	}

	process(input: Float32Array): Float32Array {
		if (this.fromRate === this.toRate) return input;
		const keep = this.history;
		const source = new Float32Array(keep.length + input.length);
		source.set(keep, 0);
		source.set(input, keep.length);
		const filtered = this.taps > 1 ? boxFilter(source, this.taps) : source;
		const out: number[] = [];
		// The filter needs `taps - 1` samples before a point; the interpolation one after.
		const first = this.taps - 1;
		let position = Math.max(this.position, first);
		while (position + 1 < source.length) {
			const at = Math.floor(position);
			const fraction = position - at;
			const a = filtered[at] ?? 0;
			const b = filtered[at + 1] ?? a;
			out.push(a + (b - a) * fraction);
			position += this.step;
		}
		// Keep what the next chunk's filter and interpolation still need.
		const drop = Math.max(0, Math.floor(position) - first);
		this.history = source.slice(drop);
		this.position = position - drop;
		return Float32Array.from(out);
	}
}

/** Each sample the mean of itself and the `taps - 1` before it. */
function boxFilter(source: Float32Array, taps: number): Float32Array {
	const out = new Float32Array(source.length);
	let sum = 0;
	for (let index = 0; index < source.length; index++) {
		sum += source[index] ?? 0;
		if (index >= taps) sum -= source[index - taps] ?? 0;
		out[index] = sum / Math.min(taps, index + 1);
	}
	return out;
}

/** Float samples in -1..1 as signed 16-bit, clipped. */
export function floatToInt16(samples: Float32Array): Int16Array {
	const out = new Int16Array(samples.length);
	for (let index = 0; index < samples.length; index++) {
		const value = Math.max(-1, Math.min(1, samples[index] ?? 0));
		out[index] = value < 0 ? Math.round(value * 0x8000) : Math.round(value * 0x7fff);
	}
	return out;
}

/** Root mean square of float samples. */
export function rms(samples: Float32Array, from = 0, to = samples.length): number {
	if (to <= from) return 0;
	let sum = 0;
	for (let index = from; index < to; index++) {
		const value = samples[index] ?? 0;
		sum += value * value;
	}
	return Math.sqrt(sum / (to - from));
}

/** Chunks of 16-bit samples as one array. */
export function joinInt16(chunks: readonly Int16Array[]): Int16Array {
	let length = 0;
	for (const chunk of chunks) length += chunk.length;
	const out = new Int16Array(length);
	let at = 0;
	for (const chunk of chunks) {
		out.set(chunk, at);
		at += chunk.length;
	}
	return out;
}

/** 16-bit mono PCM as a WAV file's bytes: a 44-byte header, then the samples, little-endian. */
export function wavBytes(samples: Int16Array, rate: number): ArrayBuffer {
	const buffer = new ArrayBuffer(44 + samples.length * 2);
	const view = new DataView(buffer);
	const ascii = (at: number, text: string): void => {
		for (let index = 0; index < text.length; index++) view.setUint8(at + index, text.charCodeAt(index));
	};
	ascii(0, 'RIFF');
	view.setUint32(4, 36 + samples.length * 2, true);
	ascii(8, 'WAVE');
	ascii(12, 'fmt ');
	view.setUint32(16, 16, true);
	view.setUint16(20, 1, true); // PCM
	view.setUint16(22, 1, true); // mono
	view.setUint32(24, rate, true);
	view.setUint32(28, rate * 2, true);
	view.setUint16(32, 2, true);
	view.setUint16(34, 16, true);
	ascii(36, 'data');
	view.setUint32(40, samples.length * 2, true);
	for (let index = 0; index < samples.length; index++) view.setInt16(44 + index * 2, samples[index] ?? 0, true);
	return buffer;
}

/** 16-bit samples, little-endian, as base64: what realtime protocols take in their JSON frames. */
export function int16Base64(samples: Int16Array): string {
	const bytes = new Uint8Array(samples.length * 2);
	const view = new DataView(bytes.buffer);
	for (let index = 0; index < samples.length; index++) view.setInt16(index * 2, samples[index] ?? 0, true);
	let binary = '';
	// In slices, so a long chunk never overflows the argument list.
	for (let at = 0; at < bytes.length; at += 0x8000) {
		binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
	}
	return btoa(binary);
}
