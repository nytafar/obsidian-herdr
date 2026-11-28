/**
 * Byte helpers on plain `Uint8Array`s, for code that must also run where
 * there is no `Buffer` (Obsidian mobile, ADR-0012). A `Buffer` is a
 * `Uint8Array`, so desktop callers pass theirs unchanged.
 */

/** UTF-8 without BOM stripping or throwing, as `Buffer#toString('utf8')` reads it. */
const utf8Decoder = new TextDecoder('utf-8', { ignoreBOM: true });
const utf8Encoder = new TextEncoder();

/** Bytes of `text` as UTF-8. */
export function utf8Bytes(text: string): Uint8Array {
	return utf8Encoder.encode(text);
}

/** `bytes` (or the range `start`..`end` of it) read as UTF-8. */
export function utf8Text(bytes: Uint8Array, start = 0, end = bytes.length): string {
	return utf8Decoder.decode(bytes.subarray(start, end));
}

/** One new array holding `parts` back to back. */
export function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
	let length = 0;
	for (const part of parts) length += part.length;
	const out = new Uint8Array(length);
	let at = 0;
	for (const part of parts) {
		out.set(part, at);
		at += part.length;
	}
	return out;
}
