/**
 * The byte helpers that stand in for `Buffer` where there is none (ADR-0012):
 * held to `Buffer`'s own answers, so desktop reads exactly what it read before.
 */
import { describe, expect, it } from 'vitest';
import { base64Bytes } from '../src/bytes';

describe('base64Bytes', () => {
	const samples = [
		'',
		'a',
		'ab',
		'abc',
		'blåbær ✓ 🐑',
		'H\0/home/lasse\0/home/lasse/.claude\0E\0',
		String.fromCharCode(...Array.from({ length: 256 }, (_, at) => at)),
	];

	it('decodes what Buffer encodes, padded or not', () => {
		for (const sample of samples) {
			const encoded = Buffer.from(sample, 'latin1').toString('base64');
			expect([...base64Bytes(encoded)]).toEqual([...Buffer.from(encoded, 'base64')]);
			const bare = encoded.replace(/=+$/, '');
			expect([...base64Bytes(bare)]).toEqual([...Buffer.from(bare, 'base64')]);
			const utf8 = Buffer.from(sample, 'utf8').toString('base64');
			expect([...base64Bytes(utf8)]).toEqual([...Buffer.from(sample, 'utf8')]);
		}
	});

	it('skips what is not base64, and reads the URL-safe alphabet, as Buffer does', () => {
		for (const odd of ['aGVs\nbG8=', ' aGVsbG8 ', 'aGVsbG8=junk', '-_-_', 'YQ', 'YWJjZA', 'Y']) {
			expect([...base64Bytes(odd)]).toEqual([...Buffer.from(odd, 'base64')]);
		}
	});
});
