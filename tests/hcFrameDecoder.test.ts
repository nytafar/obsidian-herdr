/**
 * `FrameDecoder` with large frames: a `file.read` reply can be one frame of
 * up to 8 MB, and the pipe hands it over in 64 KB chunks. The decoder joins
 * the chunks once the frame is complete, not on every chunk.
 */
import { describe, expect, it, vi } from 'vitest';

const joins = vi.hoisted(() => ({ count: 0, bytes: 0 }));

vi.mock('../src/bytes', async (importOriginal) => {
	const original = await importOriginal<typeof import('../src/bytes')>();
	return {
		...original,
		concatBytes: (parts: readonly Uint8Array[]) => {
			const out = original.concatBytes(parts);
			joins.count++;
			joins.bytes += out.length;
			return out;
		},
	};
});

import { encodeFrame, FrameDecoder, FrameKind, type Frame } from '../src/hc/frames';

function chunks(bytes: Uint8Array, size: number): Uint8Array[] {
	const out: Uint8Array[] = [];
	for (let at = 0; at < bytes.length; at += size) out.push(bytes.slice(at, at + size));
	return out;
}

describe('FrameDecoder, large frames', () => {
	it('copies an 8 MB frame arriving in 64 KB chunks about once, not once per chunk', () => {
		const payload = new Uint8Array(8 * 1024 * 1024);
		for (let i = 0; i < payload.length; i++) payload[i] = i & 0xff;
		const head = encodeFrame(0, FrameKind.Data, payload);
		const tail = encodeFrame(3, FrameKind.Data, 'after');
		const stream = new Uint8Array(head.length + tail.length);
		stream.set(head);
		stream.set(tail, head.length);
		const frames: Frame[] = [];
		const decoder = new FrameDecoder({ line: () => undefined, frame: (frame) => frames.push(frame), error: (error) => { throw error; } });
		decoder.startFrames();
		joins.count = 0;
		joins.bytes = 0;
		const pieces = chunks(stream, 64 * 1024);
		for (const piece of pieces) decoder.push(piece);
		expect(frames.map((frame) => [frame.channel, frame.payload.length])).toEqual([
			[0, payload.length],
			[3, 5],
		]);
		const got = frames[0]?.payload ?? new Uint8Array(0);
		let same = got.length === payload.length;
		for (let i = 0; same && i < got.length; i++) same = got[i] === payload[i];
		expect(same).toBe(true);
		expect(new TextDecoder().decode(frames[1]?.payload)).toBe('after');
		// Quadratic joining copied about 129 * 4 MB = 516 MB here.
		expect(joins.bytes).toBeLessThan(3 * stream.length);
		expect(joins.count).toBeLessThan(10);
	});

	it('still reads a header split across chunks and frames cut anywhere', () => {
		const stream = new Uint8Array([
			...encodeFrame(1, FrameKind.Data, new Uint8Array(70_000).fill(0x61)),
			...encodeFrame(2, FrameKind.Close),
			...encodeFrame(1, FrameKind.Data, 'x'),
		]);
		for (const size of [1, 5, 9, 4096, 65_536, 70_009]) {
			const frames: Frame[] = [];
			const decoder = new FrameDecoder({ line: () => undefined, frame: (frame) => frames.push(frame), error: (error) => { throw error; } });
			decoder.startFrames();
			for (const piece of chunks(stream, size)) decoder.push(piece);
			expect(frames.map((frame) => [frame.channel, frame.kind, frame.payload.length])).toEqual([
				[1, FrameKind.Data, 70_000],
				[2, FrameKind.Close, 0],
				[1, FrameKind.Data, 1],
			]);
		}
	});
});
