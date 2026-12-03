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
 * - `claude-voice`: Claude Code's own `/voice` dictation, through a Claude
 *   on the host that only dictates (`./claudeVoice.ts`, issue #199).
 */

import { claudeVoiceBackend, type ClaudeVoiceOptions } from './claudeVoice';
import { elevenLabsBackend } from './elevenlabs';
import { openAiBackend, type OpenAiBackendOptions } from './openai';
import { realtimeBackend, type RealtimeBackendOptions } from './realtime';
import type { VoiceBackend, VoiceBackendId } from './types';

export type VoiceBackends = Readonly<Record<VoiceBackendId, VoiceBackend>>;

/** Every backend, by id. The realtime backend takes the OpenAI backend's `http` unless told otherwise. */
export function voiceBackends(openai: OpenAiBackendOptions = {}, realtime: RealtimeBackendOptions = {}, claude: ClaudeVoiceOptions = {}): VoiceBackends {
	return {
		openai: openAiBackend(openai),
		elevenlabs: elevenLabsBackend(openai),
		realtime: realtimeBackend({ ...(openai.http ? { http: openai.http } : {}), ...realtime }),
		'claude-voice': claudeVoiceBackend(claude),
	};
}

/** Route labels for the settings; the relay route is declared, not built (issue #198). */
export const VOICE_ROUTE_LABELS = {
	direct: 'Direct from this device',
	relay: 'Through the relay (not available yet)',
} as const;
