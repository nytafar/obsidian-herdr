/** Synthetic audio for the live transcription tests (issue #201). */

/** A tone, as speech stands in for it: loud enough, at `rate`. */
export function tone(ms: number, rate = 16_000, amplitude = 0.2, hz = 220): Float32Array {
	const samples = new Float32Array(Math.round((rate * ms) / 1000));
	for (let index = 0; index < samples.length; index++) samples[index] = amplitude * Math.sin((2 * Math.PI * hz * index) / rate);
	return samples;
}

/** Speech, as a tone in syllables: 220 ms on, 80 ms off, never a pause. */
export function speech(ms: number, rate = 16_000): Float32Array {
	const samples = tone(ms, rate);
	const period = (rate * 300) / 1000;
	const on = (rate * 220) / 1000;
	for (let index = 0; index < samples.length; index++) if (index % period >= on) samples[index] = (samples[index] ?? 0) * 0.01;
	return samples;
}

/** Near silence: a faint hiss. */
export function hush(ms: number, rate = 16_000): Float32Array {
	const samples = new Float32Array(Math.round((rate * ms) / 1000));
	let seed = 7;
	for (let index = 0; index < samples.length; index++) {
		seed = (seed * 1103515245 + 12345) % 2147483648;
		samples[index] = ((seed / 2147483648) * 2 - 1) * 0.0005;
	}
	return samples;
}
