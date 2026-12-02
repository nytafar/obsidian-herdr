/**
 * Pause-split live transcription (issue #201) for the OpenAI-compatible
 * backend: the take is cut at pauses while recording runs and each piece
 * is sent at once, so the text grows in the box as the user speaks.
 *
 * - **Pieces from PCM:** the capture tap's samples are resampled to 16 kHz
 *   and cut by the level check (`./segmenter.ts`); each piece is a WAV file
 *   of exactly its samples, so pieces neither overlap nor leave gaps, and no
 *   second `MediaRecorder` is rotated on the stream.
 * - **Silence is not sent:** a piece with too little speech is skipped,
 *   since Whisper invents text from silence.
 * - **In order:** each piece has its place; the text so far is the pieces
 *   that have landed with none missing before them, so the box never shows
 *   a later sentence ahead of an earlier one.
 * - **Context:** each piece is sent with the end of the text so far, for
 *   endpoints that take a `prompt` (`promptWithContext` in `./openai.ts`).
 * - **Through the chain:** each piece goes to the inner backend's `piece`,
 *   which for a profile with fallbacks is the chain's rule per piece.
 * - **The file is the safety net:** the whole take is recorded to a file
 *   too. When a piece failed, when no live audio arrived (a WebView without
 *   a working tap), or when nothing was cut, the stop sends the file
 *   instead, through the same backend and chain as a take without live mode;
 *   and Retry does the same.
 *
 * Shared by both halves (ADR-0012): nothing here needs Node.
 */

import { PCM_RATE, Resampler, wavBytes } from './pcm';
import { PauseSegmenter, worthSending, type Segment, type SegmenterOptions } from './segmenter';
import {
	VoiceError,
	type BackendTake,
	type FinishMode,
	type TakeContext,
	type VoiceAudio,
	type VoiceBackend,
	type VoiceResult,
} from './types';

/** A piece of PCM as the file an endpoint takes. */
export function wavAudio(samples: Int16Array, rate = PCM_RATE): VoiceAudio {
	const blob = new Blob([wavBytes(samples, rate)], { type: 'audio/wav' });
	return {
		blob,
		mimeType: 'audio/wav',
		extension: 'wav',
		durationMs: Math.round((samples.length / rate) * 1000),
		size: blob.size,
	};
}

/** Texts of pieces, one after another with a space between. */
export function joinPieces(texts: readonly string[]): string {
	return texts
		.map((text) => text.trim())
		.filter((text) => text !== '')
		.join(' ');
}

/** What a live take tells whoever watches its timing (the latency script). */
export interface PieceEvents {
	/** A piece was cut and sent. */
	sent?(index: number, segment: Segment): void;
	/** A piece's text arrived. */
	landed?(index: number, text: string): void;
}

export interface PauseSplitOptions {
	segmenter?: SegmenterOptions;
	events?: PieceEvents;
}

/** The inner backend, with each take cut at pauses and sent in pieces. */
export function pauseSplitBackend(inner: VoiceBackend, options: PauseSplitOptions = {}): VoiceBackend {
	return {
		id: inner.id,
		label: inner.label,
		audio: inner.audio,
		delivers: inner.delivers,
		livePcm: true,
		unavailable: (profile) => inner.unavailable(profile),
		start: (context) => startPauseSplit(inner.start(context), context, options),
	};
}

interface Piece {
	text: string | null;
	failed: boolean;
	done: Promise<void>;
}

function startPauseSplit(take: BackendTake, context: TakeContext, options: PauseSplitOptions): BackendTake {
	const pieces: Piece[] = [];
	let resampler: Resampler | null = null;
	let heard = false;
	let flushed = false;
	let cancelled = false;
	/** After a live take failed once, every finish sends the file. */
	let useFile = false;

	/** The pieces landed with none missing before them. */
	const settled = (): string => {
		const texts: string[] = [];
		for (const piece of pieces) {
			if (piece.text === null) break;
			texts.push(piece.text);
		}
		return joinPieces(texts);
	};

	const send = (segment: Segment): void => {
		if (cancelled || !worthSending(segment) || !take.piece) return;
		const index = pieces.length;
		const piece: Piece = { text: null, failed: false, done: Promise.resolve() };
		pieces.push(piece);
		options.events?.sent?.(index, segment);
		piece.done = take.piece(wavAudio(segment.samples), settled()).then(
			(text) => {
				piece.text = text;
				options.events?.landed?.(index, text);
				if (!cancelled) context.report.partial(settled());
			},
			() => {
				piece.failed = true;
			},
		);
	};

	const segmenter = new PauseSegmenter(send, options.segmenter);

	const fromFile = async (audio: VoiceAudio | null, mode: FinishMode | undefined): Promise<VoiceResult> => {
		useFile = true;
		return take.finish(audio, mode);
	};

	return {
		pcm(samples: Float32Array, sampleRate: number): void {
			if (cancelled || flushed) return;
			if (!resampler || resampler.fromRate !== sampleRate) resampler = new Resampler(sampleRate, PCM_RATE);
			heard = true;
			segmenter.push(resampler.process(samples));
		},
		async finish(audio: VoiceAudio | null, mode?: FinishMode): Promise<VoiceResult> {
			if (useFile) return fromFile(audio, mode);
			if (!flushed) {
				flushed = true;
				segmenter.flush();
			}
			await Promise.all(pieces.map((piece) => piece.done));
			if (cancelled) throw new VoiceError('Cancelled.', false);
			// Nothing live to go on, or a piece lost: the whole recording instead.
			if (!heard || pieces.length === 0 || pieces.some((piece) => piece.failed)) return fromFile(audio, mode);
			// Done with the endpoint: its warmup stops.
			take.cancel();
			return { kind: 'text', text: settled() };
		},
		suspend: () => take.suspend?.(),
		refresh: () => take.refresh?.(),
		cancel(): void {
			cancelled = true;
			take.cancel();
		},
	};
}
