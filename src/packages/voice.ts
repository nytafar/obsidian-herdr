/**
 * Package entry: dictation that runs where hc runs. No Obsidian, no Node. See
 * `./README.md` for what a package is here.
 *
 * Claude Code in voice mode as a speech-to-text backend
 * (`voice/claudeVoice.ts`): a hidden Claude in an hc terminal, fed through a
 * `DictationHost` (hc's `request`). A server that already holds an hc
 * connection runs it for a device that only records, and passes the device's
 * audio in as 16 kHz PCM. The backend's own contract (`VoiceBackend`,
 * `BackendTake`, `VoiceError`) and the PCM helpers come with it.
 */
export {
	claudeVoiceBackend,
	claudeVoiceLacks,
	dictatedText,
	DICTATION_TERMINAL,
	NO_CLAUDE_AUDIO,
	NO_CLAUDE_TEXT,
	NO_DICTATION_HOST,
	type ClaudeVoiceOptions,
	type DictationHost,
	type DictationMode,
} from '../voice/claudeVoice';
export { VoiceError } from '../voice/types';
export type { BackendTake, FinishMode, TakeContext, TakeReport, VoiceAudio, VoiceBackend, VoiceResult } from '../voice/types';
export { PCM_RATE, Resampler, floatToInt16, int16Base64, joinInt16 } from '../voice/pcm';
export { LABEL_DICTATION } from '../hc/dictationLabel';
