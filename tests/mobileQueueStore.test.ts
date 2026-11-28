/**
 * Queued prompts kept on a phone (`src/mobile/queueStore.ts`): what is
 * written, what comes back, and what a queue does with it.
 */
import { describe, expect, it } from 'vitest';
import { fakeLocalStorage } from './fixtures/localStorage';
import {
	deviceQueueStore,
	IMAGES_NOT_KEPT,
	RESTORED_IN_FLIGHT,
	rowsFromStore,
	rowsToStore,
} from '../src/mobile/queueStore';
import { PaneQueue, type QueuedPrompt } from '../src/native/promptQueue';

const image = (chars: number) => ({ mediaType: 'image/jpeg', data: 'A'.repeat(chars), name: 'photo.jpg' });

function row(text: string, extra: Partial<QueuedPrompt> = {}): QueuedPrompt {
	return { id: text, text, images: [], sending: false, error: null, ...extra };
}

describe('queued prompts kept on the device', () => {
	it('keeps images within the budget, oldest rows first, and fails a row whose images do not fit', () => {
		const written = rowsToStore(
			[row('one', { images: [image(600)] }), row('two', { images: [image(600)] }), row('three')],
			1000,
		);
		expect(written.map((each) => [each.text, each.images.length, each.error])).toEqual([
			['one', 1, null],
			['two', 0, IMAGES_NOT_KEPT],
			['three', 0, null],
		]);
	});

	it('brings a row that was on its way back failed, and leaves out what it cannot read', () => {
		const rows = rowsFromStore(
			JSON.stringify([
				{ text: 'sent?', images: [], error: null, sending: true },
				{ text: 'waits', images: [image(4), { mediaType: 'text/plain', data: 'x' }], error: null },
				{ text: 'failed', images: [], error: 'the core said no' },
				{ text: '   ', images: [] },
				{ images: [] },
				'nonsense',
			]),
		);
		expect(rows).toEqual([
			{ text: 'sent?', images: [], error: RESTORED_IN_FLIGHT },
			{ text: 'waits', images: [image(4)], error: null },
			{ text: 'failed', images: [], error: 'the core said no' },
		]);
		expect(rowsFromStore('{not json')).toEqual([]);
		expect(rowsFromStore(null)).toEqual([]);
	});

	it('writes one key per runtime and pane, clears it when the queue empties, and saves the text alone over the quota', () => {
		const storage = fakeLocalStorage();
		const store = deviceQueueStore(storage);
		store.save('relay', 't1', [row('hello', { images: [image(10)] })]);
		store.save('relay', 't2', [row('other')]);
		expect(store.load('relay', 't1')).toEqual([{ text: 'hello', images: [image(10)], error: null }]);
		store.save('relay', 't2', []);
		expect([...storage.store.keys()]).toEqual(['gjetr-prompt-queue:relay\nt1']);

		let full = true;
		const quota = {
			loadLocalStorage: storage.loadLocalStorage,
			saveLocalStorage: (key: string, data: unknown) => {
				if (full && typeof data === 'string' && data.includes('AAAA')) throw new Error('QuotaExceededError');
				storage.saveLocalStorage(key, data);
			},
		};
		deviceQueueStore(quota).save('relay', 't3', [row('big', { images: [image(10)] })]);
		expect(store.load('relay', 't3')).toEqual([{ text: 'big', images: [], error: IMAGES_NOT_KEPT }]);
		full = false;
	});

	it('restores rows behind any held, and sends only the ones without an error', async () => {
		const sent: string[] = [];
		const queue = new PaneQueue({
			send: (text) => {
				sent.push(text);
				return Promise.resolve();
			},
			turnGraceMs: 0,
		});
		queue.restore([
			{ text: 'sent?', images: [], error: RESTORED_IN_FLIGHT },
			{ text: 'waits', images: [], error: null },
		]);
		expect(queue.rows.map((each) => each.text)).toEqual(['sent?', 'waits']);
		queue.setStatus('idle');
		await Promise.resolve();
		expect(sent).toEqual(['waits']);
		expect(queue.rows.map((each) => each.text)).toEqual(['sent?']);
		queue.dispose();
	});
});
