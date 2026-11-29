/**
 * The manifest a release ships. Mobile mode (ADR-0012) needs Obsidian to load
 * the plugin on phones; a merge from a desktop-only line once set it back.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(__dirname, '..');
const read = (file: string): Record<string, unknown> =>
	JSON.parse(readFileSync(join(root, file), 'utf8')) as Record<string, unknown>;

describe('manifest.json', () => {
	it('loads on phones too', () => {
		expect(read('manifest.json').isDesktopOnly).toBe(false);
	});

	it('names a version that package.json and versions.json name too', () => {
		const { version, minAppVersion } = read('manifest.json');
		expect(read('package.json').version).toBe(version);
		expect(read('versions.json')[version as string]).toBe(minAppVersion);
	});
});
