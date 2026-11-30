/**
 * Queued prompts kept on this device (ADR-0012): the OS ends a backgrounded
 * Obsidian at will, and a prompt typed while the agent worked should not go
 * with it. Kept in Obsidian's per-vault local storage, one key per host
 * (the runtime and its relay's key, `MobileConnection.hostId`) and pane,
 * never in `data.json`, which the mobile half never writes. A runtime id
 * alone would hand a replaced relay's prompts to the next relay's pane of
 * the same name. Rows stored before the key named the host come back
 * failed, with {@link KEPT_FROM_BEFORE}: nothing says which host they were
 * for, so nothing sends them by itself.
 *
 * What comes back, and how (`../native/promptQueue.ts`, `QueueStore`):
 *
 * - A row that was waiting comes back waiting, and goes out in order once
 *   the agent is at rest, as before Obsidian ended.
 * - A row that was on its way may have reached Claude: it comes back
 *   failed, with {@link RESTORED_IN_FLIGHT}, for the user to check. Nothing
 *   sends it again by itself.
 * - Images are kept while all of a pane's rows hold at most
 *   {@link MAX_STORED_IMAGE_CHARS} of them; a row whose images do not fit
 *   is kept without them, failed with {@link IMAGES_NOT_KEPT}, so it is
 *   never sent without what it was typed with. Local storage is a few
 *   megabytes for the whole vault.
 */
import type { App } from 'obsidian';
import { promptImages, type PromptImage } from '../native/promptImages';
import { RESTORED_IN_FLIGHT, type QueuedPrompt, type QueueStore, type StoredPrompt } from '../native/promptQueue';

export { RESTORED_IN_FLIGHT };

const KEY = 'gjetr-prompt-queue:';

/** The most base64 characters of images one pane's stored rows hold. */
export const MAX_STORED_IMAGE_CHARS = 2_000_000;

/** What a restored row whose images were not kept says. */
export const IMAGES_NOT_KEPT =
	'Its images were too large to keep on this device while Obsidian was closed. Edit it to attach them again, or discard it';

/** What a row stored before rows were kept per host says. */
export const KEPT_FROM_BEFORE =
	'Kept from before Gjetr knew which host a waiting prompt was for. Check it belongs on this host, then send it, or discard it';

/** The storage a store writes to: the app's own. */
export type LocalStorage = Pick<App, 'loadLocalStorage' | 'saveLocalStorage'>;

/** A row as it is written: what the queue said of it, sending included. */
interface Written {
	text: string;
	images: PromptImage[];
	error: string | null;
	sending: boolean;
}

function keyOf(endpointId: string, paneId: string): string {
	return `${KEY}${endpointId}\n${paneId}`;
}

/** The rows as they will be written, images dropped from the newest rows that do not fit. */
export function rowsToStore(rows: readonly QueuedPrompt[], budget = MAX_STORED_IMAGE_CHARS): Written[] {
	let left = budget;
	return rows.map((row) => {
		const size = row.images.reduce((sum, image) => sum + image.data.length, 0);
		const fits = size <= left;
		if (fits) left -= size;
		return {
			text: row.text,
			images: fits ? [...row.images] : [],
			error: fits ? row.error : (row.error ?? IMAGES_NOT_KEPT),
			sending: row.sending && fits,
		};
	});
}

/** The rows a stored value holds, as the queue restores them; anything unreadable is left out. */
export function rowsFromStore(value: unknown): StoredPrompt[] {
	if (typeof value !== 'string' || !value) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(value);
	} catch {
		return [];
	}
	if (!Array.isArray(parsed)) return [];
	const rows: StoredPrompt[] = [];
	for (const item of parsed as unknown[]) {
		if (typeof item !== 'object' || item === null) continue;
		const { text, images, error, sending } = item as Record<string, unknown>;
		if (typeof text !== 'string') continue;
		const kept = promptImages(images);
		if (!text.trim() && !kept.length) continue;
		rows.push({
			text,
			images: kept,
			error: sending === true ? RESTORED_IN_FLIGHT : typeof error === 'string' ? error : null,
		});
	}
	return rows;
}

/**
 * This device's {@link QueueStore}, its rows under `host` and the pane
 * (the queue's endpoint id, the runtime's, is in `host` already).
 */
export function deviceQueueStore(storage: LocalStorage, host: string): QueueStore {
	return {
		load: (endpointId, paneId) => {
			const rows = rowsFromStore(storage.loadLocalStorage(keyOf(host, paneId)));
			if (rows.length) return rows;
			// Rows kept under the runtime's id only: moved here once, held back.
			const legacy = keyOf(endpointId, paneId);
			const old = rowsFromStore(storage.loadLocalStorage(legacy));
			if (!old.length) return rows;
			const moved = old.map((row) => ({ ...row, error: row.error ?? KEPT_FROM_BEFORE }));
			try {
				const written: Written[] = moved.map((row) => ({ ...row, images: [...row.images], sending: false }));
				storage.saveLocalStorage(keyOf(host, paneId), JSON.stringify(written));
				storage.saveLocalStorage(legacy, null);
			} catch (error) {
				console.warn('Gjetr: could not move the queued prompts kept on this device', error);
			}
			return moved;
		},
		save: (_endpointId, paneId, rows) => {
			const key = keyOf(host, paneId);
			if (!rows.length) {
				storage.saveLocalStorage(key, null);
				return;
			}
			try {
				storage.saveLocalStorage(key, JSON.stringify(rowsToStore(rows)));
			} catch {
				// Over the storage's quota: the text, at least, without any image.
				try {
					storage.saveLocalStorage(key, JSON.stringify(rowsToStore(rows, 0)));
				} catch (error) {
					console.warn('Gjetr: could not keep the queued prompts on this device', error);
				}
			}
		},
	};
}
