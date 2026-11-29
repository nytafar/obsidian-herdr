/**
 * "Scan with camera" reads the pairing code from a photo (`src/mobile/qrScan.ts`):
 * here, a code drawn by the desktop's own encoder, as pixels, at a phone
 * photo's kind of size, turned and on a grey background.
 */
import { describe, expect, it } from 'vitest';
import qrcode from 'qrcode-generator';
import { readQr, type Pixels } from '../src/mobile/qrScan';

const LINK =
	'obsidian://gjetr-pair?v=1&u=wss%3A%2F%2Foma.tailf63b9a.ts.net%3A18767%2F&k=Fey0Okif8wqUdOtX808htTPdFc_smiHLx11AaFfQd3c&s=2eQiQaFq2sYQEZ4LJO5ueP7ttZb0RP40HJMMMUzcJ9o&n=Pixel&h=oma&p=%2Fhome%2Flasse%2Fhvelv';

/** The link as a QR code, `scale` pixels a module, inside a grey photo, turned a quarter when asked. */
function photoOf(text: string, scale: number, turned: boolean): Pixels {
	const qr = qrcode(0, 'M');
	qr.addData(text);
	qr.make();
	const modules = qr.getModuleCount();
	const quiet = 4;
	const side = (modules + quiet * 2) * scale;
	const margin = 300;
	const width = side + margin * 2;
	const height = side + margin * 2;
	const data = new Uint8ClampedArray(width * height * 4).fill(140);
	for (let y = 0; y < side; y++) {
		for (let x = 0; x < side; x++) {
			const mx = Math.floor(x / scale) - quiet;
			const my = Math.floor(y / scale) - quiet;
			const dark = mx >= 0 && my >= 0 && mx < modules && my < modules && qr.isDark(my, mx);
			const [px, py] = turned ? [side - 1 - y, x] : [x, y];
			const at = ((py + margin) * width + (px + margin)) * 4;
			const value = dark ? 20 : 235;
			data[at] = value;
			data[at + 1] = value;
			data[at + 2] = value;
			data[at + 3] = 255;
		}
	}
	return { data, width, height };
}

describe('reading the pairing code from a photo', () => {
	it('reads the link back, upright and turned', () => {
		expect(readQr(photoOf(LINK, 6, false))).toBe(LINK);
		expect(readQr(photoOf(LINK, 6, true))).toBe(LINK);
	});

	it('says null for a photo with no code', () => {
		const width = 400;
		const height = 300;
		expect(readQr({ data: new Uint8ClampedArray(width * height * 4).fill(128), width, height })).toBeNull();
	});
});
