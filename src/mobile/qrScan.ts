/**
 * "Scan with camera" on a phone that is not paired: the phone's own camera
 * app, not one drawn in Obsidian. A file input that asks for a camera photo
 * opens it. If the camera follows the pairing code's link itself, Obsidian
 * gets the link as when the camera is opened by hand. If a photo comes back
 * instead, the code is read from the photo here with jsQR.
 *
 * jsQR is plain JavaScript: no Node, no DOM of its own. The DOM work (the
 * input, the image, the canvas) is in {@link scanWithCamera}; the reading is
 * {@link readQr}, over pixels, so a test can feed it any image.
 */
import jsQR from 'jsqr';

/** Pixels as a canvas gives them: RGBA, four bytes a pixel. */
export interface Pixels {
	data: Uint8ClampedArray;
	width: number;
	height: number;
}

/** The text of the QR code in the pixels, or null when none is found. */
export function readQr(pixels: Pixels): string | null {
	const found = jsQR(pixels.data, pixels.width, pixels.height, { inversionAttempts: 'attemptBoth' });
	return found ? found.data : null;
}

/**
 * The sizes a photo is read at, longest side in pixels: small first, which is
 * fast and enough when the code fills the frame, then larger for a code
 * photographed from further away.
 */
export const SCAN_SIZES = [1200, 2400] as const;

/** A photo's pixels at a longest side of at most `size`, through a canvas. */
function pixelsAt(image: HTMLImageElement, size: number): Pixels | null {
	const scale = Math.min(1, size / Math.max(image.naturalWidth, image.naturalHeight));
	const width = Math.max(1, Math.round(image.naturalWidth * scale));
	const height = Math.max(1, Math.round(image.naturalHeight * scale));
	const canvas = createEl('canvas');
	canvas.width = width;
	canvas.height = height;
	const context = canvas.getContext('2d', { willReadFrequently: true });
	if (!context) return null;
	context.drawImage(image, 0, 0, width, height);
	const { data } = context.getImageData(0, 0, width, height);
	return { data, width, height };
}

/** The QR code's text in a photo file, or null when none is found. */
export async function readQrFromPhoto(doc: Document, file: Blob): Promise<string | null> {
	const url = URL.createObjectURL(file);
	try {
		const image = createEl('img');
		image.src = url;
		await image.decode();
		for (const size of SCAN_SIZES) {
			const pixels = pixelsAt(image, size);
			const text = pixels ? readQr(pixels) : null;
			if (text) return text;
			// The photo is no larger than this: a larger size reads the same pixels.
			if (Math.max(image.naturalWidth, image.naturalHeight) <= size) break;
		}
		return null;
	} finally {
		URL.revokeObjectURL(url);
	}
}

/**
 * Opens the phone's camera app for a photo, then reads the code in it. Must
 * run inside a tap's handler: a browser opens a file input only for one.
 * `onText` gets the code's text, or null when the photo had none; nothing is
 * called when the camera was closed without a photo. The returned cancel
 * removes the input and drops a photo still being read (the plugin unloads).
 */
export function scanWithCamera(doc: Document, onText: (text: string | null) => void): () => void {
	// One at a time: a camera closed without a photo leaves its input behind
	// on some phones, with no event to say so; the next scan clears it.
	doc.querySelectorAll('.herdr-qr-input').forEach((old) => old.remove());
	const input = doc.body.createEl('input', { type: 'file', attr: { accept: 'image/*' } });
	// The back camera, straight away, rather than a choice of gallery or camera.
	input.setAttribute('capture', 'environment');
	input.addClass('herdr-qr-input');
	let cancelled = false;
	const answer = (text: string | null): void => {
		if (!cancelled) onText(text);
	};
	input.addEventListener(
		'change',
		() => {
			const file = input.files?.[0];
			input.remove();
			if (!file || cancelled) return;
			void readQrFromPhoto(doc, file).then(answer, () => answer(null));
		},
		{ once: true },
	);
	input.click();
	return () => {
		cancelled = true;
		input.remove();
	};
}
