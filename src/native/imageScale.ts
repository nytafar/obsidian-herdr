/**
 * Phone photos made fit to send (the finding `ovis-native-view-android`,
 * item 9): a photo off a phone's camera is 4000 px a side and several
 * megabytes, over the 5 MB a prompt's image may be
 * (`./promptImages.ts`, `MAX_PROMPT_IMAGE_BYTES`), and it carries the
 * place, the device and the time it was taken.
 *
 * So an image is drawn on a canvas at most {@link MAX_IMAGE_SIDE} px a
 * side and encoded again before the box's own checks, which drops whatever
 * metadata the file had:
 *
 * - **A photo** (JPEG, WebP, HEIC or any other type the WebView decodes) is
 *   always encoded again, as JPEG, whatever its size: that is what drops
 *   its location.
 * - **A PNG** within the size and the cap is kept as it is (a screenshot,
 *   sharp and lossless); a larger one is scaled and stays PNG, or becomes
 *   JPEG if that is still over the cap.
 * - **A GIF** is kept as it is, since a canvas keeps one frame of it.
 *
 * A file the WebView cannot decode is kept as it was, for the box to accept
 * or refuse as before. No `Buffer` and no Node: both halves load this.
 */

import { MAX_PROMPT_IMAGE_BYTES } from './promptImages';

/** The longest side an image is sent at, as Claude scales one anyway. */
export const MAX_IMAGE_SIDE = 2048;

/** JPEG quality first, and once more lower when that is still over the cap. */
export const JPEG_QUALITY = 0.85;
export const JPEG_QUALITY_SMALLER = 0.7;

/** A file as the prompt box reads it: a browser `File`, narrowed. */
export interface ScalableFile {
	name: string;
	type: string;
	size: number;
	arrayBuffer(): Promise<ArrayBuffer>;
}

/** The size to draw at: within `max` a side, the aspect kept, never enlarged. */
export function scaledSize(width: number, height: number, max = MAX_IMAGE_SIDE): { width: number; height: number } {
	const longest = Math.max(width, height);
	if (longest <= max || longest <= 0) return { width, height };
	const scale = max / longest;
	return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** What to do with one image: keep it as it is, or draw it at a size and encode it as a type. */
export type ScalePlan =
	| { keep: true }
	| { keep: false; width: number; height: number; type: 'image/jpeg' | 'image/png'; quality?: number };

/** See the module comment. */
export function scalePlan(file: { type: string; size: number }, width: number, height: number): ScalePlan {
	if (file.type === 'image/gif') return { keep: true };
	const size = scaledSize(width, height);
	if (file.type === 'image/png') {
		const fits = size.width === width && size.height === height && file.size <= MAX_PROMPT_IMAGE_BYTES;
		return fits ? { keep: true } : { keep: false, ...size, type: 'image/png' };
	}
	return { keep: false, ...size, type: 'image/jpeg', quality: JPEG_QUALITY };
}

/** A decoded image, ready to be drawn. */
export interface DecodedImage {
	width: number;
	height: number;
	close?(): void;
}

/** How images are decoded and drawn: the WebView's canvas, or a test's fake. */
export interface ImageCodec<D extends DecodedImage = DecodedImage> {
	decode(file: ScalableFile): Promise<D>;
	encode(image: D, width: number, height: number, type: string, quality?: number): Promise<ScalableFile>;
}

/** The new name for an image encoded as `type`: the old one with the right extension. */
export function renamed(name: string, type: string): string {
	const extension = type === 'image/png' ? 'png' : 'jpg';
	const base = (name || 'Photo').replace(/\.[A-Za-z0-9]+$/, '');
	return `${base}.${extension}`;
}

/**
 * `file` made fit to send, or `file` itself when it is fine as it is or
 * cannot be decoded here. The result may still be over the cap (a huge
 * image that JPEG at the lower quality cannot bring under 5 MB), which the
 * box then refuses with its usual words.
 */
export async function fitImage<D extends DecodedImage>(file: ScalableFile, codec: ImageCodec<D>): Promise<ScalableFile> {
	let image: D;
	try {
		image = await codec.decode(file);
	} catch {
		return file;
	}
	try {
		const plan = scalePlan(file, image.width, image.height);
		if (plan.keep) return file;
		const name = renamed(file.name, plan.type);
		let out = await codec.encode(image, plan.width, plan.height, plan.type, plan.quality);
		if (out.size > MAX_PROMPT_IMAGE_BYTES) {
			out = await codec.encode(image, plan.width, plan.height, 'image/jpeg', plan.type === 'image/png' ? JPEG_QUALITY : JPEG_QUALITY_SMALLER);
			return { name: renamed(file.name, 'image/jpeg'), type: 'image/jpeg', size: out.size, arrayBuffer: () => out.arrayBuffer() };
		}
		return { name, type: plan.type, size: out.size, arrayBuffer: () => out.arrayBuffer() };
	} catch {
		return file;
	} finally {
		image.close?.();
	}
}

/** A decoded image the canvas codec draws: a bitmap, or an `<img>` where there is none. */
interface CanvasImage extends DecodedImage {
	source: CanvasImageSource;
}

/**
 * The WebView's own codec: `createImageBitmap` with the file's orientation
 * applied, or an `<img>` on an object URL where that is missing, drawn on a
 * canvas and encoded with `toBlob`. `doc` is the box's document.
 */
export function canvasCodec(doc: Document): ImageCodec<CanvasImage> {
	const win = doc.defaultView;
	return {
		async decode(file) {
			const blob = file as unknown as Blob;
			if (win && typeof win.createImageBitmap === 'function') {
				const bitmap = await win.createImageBitmap(blob, { imageOrientation: 'from-image' });
				return { width: bitmap.width, height: bitmap.height, source: bitmap, close: () => bitmap.close() };
			}
			const url = URL.createObjectURL(blob);
			try {
				const img = createEl('img');
				await new Promise<void>((resolve, reject) => {
					img.onload = () => resolve();
					img.onerror = () => reject(new Error('not an image this device can read'));
					img.src = url;
				});
				return { width: img.naturalWidth, height: img.naturalHeight, source: img };
			} finally {
				URL.revokeObjectURL(url);
			}
		},
		async encode(image, width, height, type, quality) {
			const canvas = createEl('canvas');
			canvas.width = width;
			canvas.height = height;
			const context = canvas.getContext('2d');
			if (!context) throw new Error('no canvas');
			// A JPEG has no transparency: white under it rather than black.
			if (type === 'image/jpeg') {
				context.fillStyle = '#fff';
				context.fillRect(0, 0, width, height);
			}
			context.drawImage(image.source, 0, 0, width, height);
			const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, quality));
			if (!blob) throw new Error('the image could not be encoded');
			return { name: '', type: blob.type || type, size: blob.size, arrayBuffer: () => blob.arrayBuffer() };
		},
	};
}
