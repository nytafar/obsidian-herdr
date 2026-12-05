/**
 * Microbenchmark of `FrameDecoder` (`src/hc/frames.ts`): one large frame (a
 * `file.read` reply can be a single frame of up to 8 MB) arriving in the
 * 64 KB chunks a pipe delivers, plus a stream of small terminal frames.
 *
 *   npx esbuild scripts/bench/frame-decoder.ts --bundle --platform=node --outfile=/tmp/fd.cjs && node /tmp/fd.cjs
 */
import { encodeFrame, FrameDecoder } from '../../src/hc/frames';
import { performance } from 'node:perf_hooks';

function chunks(bytes: Uint8Array, size: number): Uint8Array[] {
	const out: Uint8Array[] = [];
	for (let at = 0; at < bytes.length; at += size) out.push(bytes.slice(at, at + size));
	return out;
}

function decode(input: Uint8Array[], runs: number): { ms: number; frames: number } {
	const times: number[] = [];
	let frames = 0;
	for (let run = 0; run < runs; run++) {
		frames = 0;
		const decoder = new FrameDecoder({ line: () => undefined, frame: () => frames++, error: (e) => { throw e; } });
		decoder.startFrames();
		const started = performance.now();
		for (const chunk of input) decoder.push(chunk);
		times.push(performance.now() - started);
	}
	times.sort((a, b) => a - b);
	return { ms: times[Math.floor(times.length / 2)] ?? NaN, frames };
}

const rows: string[] = [];
for (const mb of [1, 4, 8]) {
	const payload = new Uint8Array(mb * 1024 * 1024).fill(0x61);
	const input = chunks(encodeFrame(0, 0, payload), 64 * 1024);
	const { ms, frames } = decode(input, 7);
	rows.push(`one ${mb} MB frame in ${input.length} chunks of 64 KB: ${ms.toFixed(1)} ms (${frames} frame)`);
}
{
	// 4 MB of terminal output as 16 KB frames, in 64 KB chunks that cut them anywhere.
	const frame = encodeFrame(1, 0, new Uint8Array(16 * 1024).fill(0x62));
	const stream = new Uint8Array(frame.length * 256);
	for (let i = 0; i < 256; i++) stream.set(frame, i * frame.length);
	const input = chunks(stream, 64 * 1024 + 7);
	const { ms, frames } = decode(input, 7);
	rows.push(`256 frames of 16 KB (4 MB) in ${input.length} chunks: ${ms.toFixed(1)} ms (${frames} frames)`);
}
for (const row of rows) process.stdout.write(`${row}\n`);
