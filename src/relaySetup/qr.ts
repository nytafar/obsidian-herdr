/**
 * The pairing link as a QR code (spec-relay-daemon, section 5, step 6):
 * encoded by `qrcode-generator` (MIT, bundled), drawn as one SVG path with
 * Obsidian's `createSvg`, never through markup strings (no `innerHTML`).
 * The phone's own camera reads it and opens the `obsidian://gjetr-pair` link.
 */
import qrcode from 'qrcode-generator';

/** The modules of a QR code for `text`, dark ones true, row by row. */
export function qrModules(text: string): boolean[][] {
	// Type 0 picks the smallest version that fits; M recovers 15 %, enough on a screen.
	const code = qrcode(0, 'M');
	code.addData(text, 'Byte');
	code.make();
	const size = code.getModuleCount();
	const rows: boolean[][] = [];
	for (let row = 0; row < size; row++) {
		const cells: boolean[] = [];
		for (let col = 0; col < size; col++) cells.push(code.isDark(row, col));
		rows.push(cells);
	}
	return rows;
}

/** An SVG path (`d`) with one unit square per dark module, offset by the quiet zone. */
export function qrPath(modules: readonly (readonly boolean[])[], margin: number): string {
	const parts: string[] = [];
	modules.forEach((cells, row) => {
		cells.forEach((dark, col) => {
			if (dark) parts.push(`M${col + margin} ${row + margin}h1v1h-1z`);
		});
	});
	return parts.join('');
}

/** The quiet zone the standard asks for, in modules. */
const QUIET_ZONE = 4;

/** Draws the code into `parent`, scaled by CSS (`.herdr-relay-qr`). */
export function drawQr(parent: HTMLElement, text: string): SVGSVGElement {
	const modules = qrModules(text);
	const size = modules.length + QUIET_ZONE * 2;
	return parent.createSvg('svg', { cls: 'herdr-relay-qr', attr: { viewBox: `0 0 ${size} ${size}`, role: 'img', 'aria-label': 'Pairing code' } }, (svg) => {
		svg.createSvg('rect', { cls: 'herdr-relay-qr-light', attr: { width: size, height: size } });
		svg.createSvg('path', { cls: 'herdr-relay-qr-dark', attr: { d: qrPath(modules, QUIET_ZONE) } });
	});
}
