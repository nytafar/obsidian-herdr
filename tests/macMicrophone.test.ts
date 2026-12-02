/**
 * macOS asks before Obsidian may use the microphone, and an Electron page's
 * `getUserMedia` never brings the question up: Gjetr asks first.
 */

import { describe, expect, it } from 'vitest';
import { ensureMacMicrophone, MAC_MICROPHONE_DENIED } from '../src/voice/macMicrophone';
import { microphoneErrorMessage } from '../src/voice/recorder';
import type { MediaAccessStatus, MicrophoneAccess } from '../src/nodeOnDemand';

function access(status: MediaAccessStatus, answer = true): MicrophoneAccess & { asked: number } {
	const result = {
		asked: 0,
		getMediaAccessStatus: () => status,
		askForMediaAccess: async () => {
			result.asked++;
			return answer;
		},
	};
	return result;
}

describe('the microphone on macOS', () => {
	it('goes ahead when macOS already allows it, without asking', async () => {
		const mac = access('granted');
		await expect(ensureMacMicrophone(mac)).resolves.toBeUndefined();
		expect(mac.asked).toBe(0);
	});

	it('asks macOS the first time and goes ahead on yes', async () => {
		const mac = access('not-determined', true);
		await expect(ensureMacMicrophone(mac)).resolves.toBeUndefined();
		expect(mac.asked).toBe(1);
	});

	it('refuses with where to allow it on no, denied or restricted', async () => {
		for (const mac of [access('not-determined', false), access('denied'), access('restricted'), access('unknown')]) {
			const error = await ensureMacMicrophone(mac).catch((caught: unknown) => caught);
			expect((error as Error).name).toBe('NotAllowedError');
			expect(microphoneErrorMessage(error)).toBe(MAC_MICROPHONE_DENIED);
		}
	});

	it('does nothing off macOS', async () => {
		await expect(ensureMacMicrophone(null)).resolves.toBeUndefined();
	});

	it('says what the browser said when it refuses for another reason', () => {
		const error = Object.assign(new Error('Permission denied by system'), { name: 'NotAllowedError' });
		expect(microphoneErrorMessage(error)).toBe(
			'Gjetr may not use the microphone. Allow it for Obsidian in the system settings (Permission denied by system).',
		);
	});
});
