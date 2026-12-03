/**
 * The backend registry (issue #193): every backend a profile may name, built
 * or not, so the settings can show what exists and why it cannot be used yet.
 *
 * - `openai`: `./openai.ts`, for cloud and local endpoints alike; with a
 *   profile's live mode on, wrapped in pause-split (`./pauseSplit.ts`) by
 *   the service.
 * - `elevenlabs`: `./elevenlabs.ts`, ElevenLabs' Scribe for finished
 *   recordings; pause-split wraps it the same way.
 * - `realtime`: `./realtime.ts`, words over a WebSocket while recording
 *   (issue #201).
 * - `claude-voice`: Claude Code's own `/voice` dictation
 *   (`findings/claude-voice-pipe.md`, issue #199). Declared only. It needs
 *   the relay's audio channel: the phone streams 16 kHz s16le mono PCM while
 *   recording ({@link BackendTake.pcm}), the host feeds a PipeWire pipe source
 *   the agent was started on, and presses the dictation key at start and
 *   stop; the text lands in the agent's own prompt (`delivers: 'agent'`), so
 *   the result here is `{ kind: 'delivered' }`, with live partials reported
 *   through {@link TakeReport.partial} on the way.
 */

import { elevenLabsBackend } from './elevenlabs';
import { openAiBackend, type OpenAiBackendOptions } from './openai';
import { CLAUDE_CODE_NOT_BUILT } from './providers';
import { realtimeBackend, type RealtimeBackendOptions } from './realtime';
import { VoiceError, type BackendTake, type VoiceBackend, type VoiceBackendId } from './types';

/** Why Claude voice cannot be picked yet; its `claude-code` provider says the same. */
export const CLAUDE_VOICE_UNAVAILABLE = CLAUDE_CODE_NOT_BUILT;

/** Claude Code's `/voice`, declared and unavailable (issue #199). */
export function claudeVoiceBackend(): VoiceBackend {
	return {
		id: 'claude-voice',
		label: 'Claude voice (dictation in Claude Code)',
		audio: 'pcm-stream',
		delivers: 'agent',
		unavailable: () => CLAUDE_VOICE_UNAVAILABLE,
		start(): BackendTake {
			return {
				finish: () => Promise.reject(new VoiceError(CLAUDE_VOICE_UNAVAILABLE, false)),
				cancel: () => undefined,
			};
		},
	};
}

export type VoiceBackends = Readonly<Record<VoiceBackendId, VoiceBackend>>;

/** Every backend, by id. The realtime backend takes the OpenAI backend's `http` unless told otherwise. */
export function voiceBackends(openai: OpenAiBackendOptions = {}, realtime: RealtimeBackendOptions = {}): VoiceBackends {
	return {
		openai: openAiBackend(openai),
		elevenlabs: elevenLabsBackend(openai),
		realtime: realtimeBackend({ ...(openai.http ? { http: openai.http } : {}), ...realtime }),
		'claude-voice': claudeVoiceBackend(),
	};
}

/** Route labels for the settings; the relay route is declared, not built (issue #198). */
export const VOICE_ROUTE_LABELS = {
	direct: 'Direct from this device',
	relay: 'Through the relay (not available yet)',
} as const;
