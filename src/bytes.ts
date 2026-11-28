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

/**
 * The bytes of base64 `text`, as `Buffer.from(text, 'base64')` gives them for
 * the standard alphabet with or without padding: `atob` is in every WebView
 * and in Node, `Buffer` only in Node. As with `Buffer`, the text ends at the
 * first `=`, characters outside the alphabet are dropped, and the URL-safe
 * `-` and `_` are read as `+` and `/`.
 */
export function base64Bytes(text: string): Uint8Array {
	const pad = text.indexOf('=');
	const body = pad === -1 ? text : text.slice(0, pad);
	let clean = body.replace(/-/g, '+').replace(/_/g, '/').replace(/[^A-Za-z0-9+/]/g, '');
	if (clean.length % 4 === 1) clean = clean.slice(0, -1);
	while (clean.length % 4 !== 0) clean += '=';
	const binary = atob(clean);
	const out = new Uint8Array(binary.length);
	for (let at = 0; at < binary.length; at++) out[at] = binary.charCodeAt(at);
	return out;
}
