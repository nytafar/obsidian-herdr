/**
 * Request keys (spec 0.12.0, §6.2): a request id keeps its wire type, so the
 * number `0` and the string `"0"` name two different requests, and the
 * opaque id a view gets turns back into the key it came from.
 */

import { describe, expect, it } from 'vitest';
import {
	findRequestKey,
	parseRequestKeyId,
	parseWireIdKey,
	requestKeyId,
	sameRequestKey,
	wireIdKey,
	type RequestKey,
} from '../src/agentSession/ref';

const key = (requestId: string | number, bindingId = 'b1', generation = 1): RequestKey => ({
	bindingId,
	generation,
	requestId,
});

describe('request keys', () => {
	it('0 and "0" are two different request keys', () => {
		expect(wireIdKey(0)).toBe('n:0');
		expect(wireIdKey('0')).toBe('s:0');
		expect(requestKeyId(key(0))).not.toBe(requestKeyId(key('0')));
		expect(sameRequestKey(key(0), key('0'))).toBe(false);
		expect(sameRequestKey(key(0), key(0))).toBe(true);
	});

	it('round-trips with the type kept', () => {
		for (const requestId of [0, 8, -1, '0', '', 'a:b:c', 'intent-1', '12']) {
			const back = parseRequestKeyId(requestKeyId(key(requestId)));
			expect(back).toEqual(key(requestId));
			expect(typeof back?.requestId).toBe(typeof requestId);
		}
	});

	it('keeps any binding id, colons and percent signs included', () => {
		for (const bindingId of ['plain', 'a:b', '100%', 'ø/å', ':', '']) {
			expect(parseRequestKeyId(requestKeyId(key(3, bindingId, 7)))).toEqual(key(3, bindingId, 7));
		}
	});

	it('refuses strings it did not make', () => {
		for (const id of ['', '0', 'b1:1', 'b1:x:n:0', 'b1:1:x:0', 'b1:1:n:', 'b1:1:n:01', 'b1:1.5:n:0', '%E0:1:n:0']) {
			expect(parseRequestKeyId(id)).toBeNull();
		}
		expect(parseWireIdKey('n:1e3')).toBeNull();
		expect(parseWireIdKey('n:7')).toBe(7);
		expect(parseWireIdKey('s:7')).toBe('7');
	});

	it('looks a view id up among the keys held', () => {
		const held = [key(0), key('0'), key(0, 'b1', 2)];
		expect(findRequestKey(requestKeyId(key('0')), held)).toBe(held[1]);
		expect(findRequestKey(requestKeyId(key(0, 'b1', 2)), held)).toBe(held[2]);
		expect(findRequestKey(requestKeyId(key(1)), held)).toBeUndefined();
		expect(findRequestKey('nonsense', held)).toBeUndefined();
	});
});
