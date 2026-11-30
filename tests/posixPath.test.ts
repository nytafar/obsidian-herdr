/**
 * The POSIX path rules both halves share (ADR-0012), held to `node:path`'s
 * own: on desktop they replace `posix.dirname` and `posix.join`, so any
 * difference would be a change of behaviour there.
 */
import { posix } from 'node:path';
import { describe, expect, it } from 'vitest';
import { dirname, join, normalize } from '../src/posixPath';

const PATHS = [
	'',
	'.',
	'..',
	'/',
	'//',
	'///',
	'a',
	'a/',
	'/a',
	'/a/',
	'a/b',
	'/a/b',
	'/a/b/',
	'/a//b///',
	'//a',
	'//a/b',
	'./a',
	'../a',
	'a/..',
	'a/../..',
	'/..',
	'/../a',
	'a/./b/../c',
	'/home/u/.claude/projects/-home-u-vault/0b7f.jsonl',
	'/home/u/.claude//projects/x/../y/s.jsonl',
	'relative/.claude/projects/p/s.jsonl',
	'../../x/./y/',
];

describe('posixPath against node:path posix', () => {
	it.each(PATHS)('dirname(%j)', (path) => {
		expect(dirname(path)).toBe(posix.dirname(path));
	});

	it.each(PATHS)('normalize(%j)', (path) => {
		expect(normalize(path)).toBe(posix.normalize(path));
	});

	it.each(PATHS)('join(%j, "plans", "x.md") and join(%j)', (path) => {
		expect(join(path, 'plans', 'x.md')).toBe(posix.join(path, 'plans', 'x.md'));
		expect(join(path)).toBe(posix.join(path));
		expect(join('', path, '')).toBe(posix.join('', path, ''));
	});

	it('joins nothing to "."', () => {
		expect(join()).toBe(posix.join());
	});
});
