/**
 * macOS asks the user before an app may use the microphone, but an Electron
 * page's `getUserMedia` never brings that question up: while the answer is
 * "not determined" it is simply refused (`NotAllowedError`). Obsidian's own
 * audio recorder asks macOS first, through `systemPreferences`; so does
 * Gjetr, before it opens the microphone. Other platforms ask through
 * `getUserMedia` itself and skip this.
 */

import { Platform } from 'obsidian';
import { electronMicrophoneAccess, type MicrophoneAccess } from '../nodeOnDemand';

/** Said when macOS does not let Obsidian use the microphone. */
export const MAC_MICROPHONE_DENIED =
	'macOS does not let Obsidian use the microphone. Turn on Obsidian in System Settings → Privacy & Security → Microphone, then quit and reopen Obsidian.';

/** An error named like the browser's own refusal, so the recorder's caller treats it the same. */
function refused(message: string): Error {
	const error = new Error(message);
	error.name = 'NotAllowedError';
	return error;
}

/**
 * Resolves when macOS lets Obsidian use the microphone, asking the user the
 * first time; rejects with a `NotAllowedError` that says what to do when it
 * does not. Resolves at once off macOS or where the app does not expose the
 * system's answer.
 */
export async function ensureMacMicrophone(
	access: MicrophoneAccess | null = Platform.isMacOS && Platform.isDesktopApp ? electronMicrophoneAccess() : null,
): Promise<void> {
	if (!access) return;
	const status = access.getMediaAccessStatus('microphone');
	if (status === 'granted') return;
	if (status === 'not-determined') {
		if (await access.askForMediaAccess('microphone')) return;
		throw refused(MAC_MICROPHONE_DENIED);
	}
	throw refused(MAC_MICROPHONE_DENIED);
}
