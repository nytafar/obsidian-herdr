/**
 * The shared path helpers. Their callers — `folderName`, `relativeCwd`,
 * `attachablePane`, `resolveWorkspace` — are covered by their own suites; what
 * is pinned here is the contract those callers rely on, in particular what the
 * root and an empty path answer.
 */

import { describe, expect, it } from 'vitest';
import {
	canonicalPath,
	isUnderPath,
	isWindowsPath,
	lastPathSegment,
	pathInside,
	samePath,
	trimTrailingSlashes,
} from '../src/paths';
import { normalizePosixPath, resolveFolderPath } from '../src/actions';
import { relativeCwd } from '../src/views/rowModel';
import { isUnder, resolveWorkspace } from '../src/herdr/scope';

describe('trimTrailingSlashes', () => {
	it('makes two spellings of a directory compare equal', () => {
		expect(trimTrailingSlashes('/Users/lasse/hvelv/')).toBe('/Users/lasse/hvelv');
		expect(trimTrailingSlashes('/Users/lasse/hvelv///')).toBe('/Users/lasse/hvelv');
		expect(trimTrailingSlashes('/Users/lasse/hvelv')).toBe('/Users/lasse/hvelv');
	});

	it('empties the root, which is what a `${root}/${rest}` join wants', () => {
		expect(trimTrailingSlashes('/')).toBe('');
		expect(trimTrailingSlashes('')).toBe('');
	});
});

describe('lastPathSegment', () => {
	it('answers the last segment, trailing slashes ignored', () => {
		expect(lastPathSegment('/Users/lasse/hvelv')).toBe('hvelv');
		expect(lastPathSegment('/Users/lasse/hvelv/')).toBe('hvelv');
		expect(lastPathSegment('hvelv')).toBe('hvelv');
	});

	it('has nothing to answer for the root or an empty path', () => {
		// `folderName` turns this one into '/'; a group label falls back to the cwd.
		expect(lastPathSegment('/')).toBe('');
		expect(lastPathSegment('')).toBe('');
	});
});

describe('Windows paths (issue #121)', () => {
	it('knows a Windows path by its drive letter or UNC prefix, and leaves POSIX ones alone', () => {
		expect(isWindowsPath('C:\\Users\\marti')).toBe(true);
		expect(isWindowsPath('c:/x')).toBe(true);
		expect(isWindowsPath('C:')).toBe(true);
		expect(isWindowsPath('\\\\server\\share')).toBe(true);
		expect(isWindowsPath('/home/u')).toBe(false);
		expect(isWindowsPath('a\\b')).toBe(false);
		expect(canonicalPath('/home/u/a\\b')).toBe('/home/u/a\\b');
	});

	it('canonicalises: forward slashes, an upper-case drive, the root as C:', () => {
		expect(canonicalPath('c:\\Users\\marti\\')).toBe('C:/Users/marti/');
		expect(trimTrailingSlashes('C:\\Users\\marti\\')).toBe('C:/Users/marti');
		expect(trimTrailingSlashes('C:\\')).toBe('C:');
		expect(lastPathSegment('C:\\Users\\marti\\Vault\\')).toBe('Vault');
	});

	it('compares Windows paths case-insensitively, as herdr (C:\\Users\\marti\\) and hc (C:\\Users\\marti) report them', () => {
		expect(samePath('C:\\Users\\marti\\', 'C:\\Users\\marti')).toBe(true);
		expect(samePath('c:/users/MARTI', 'C:\\Users\\marti')).toBe(true);
		expect(samePath('/home/U', '/home/u')).toBe(false);
	});

	it('tells inside from a shared prefix', () => {
		expect(pathInside('C:\\Users\\Alice\\Notes\\Research\\a.md', 'C:\\Users\\Alice\\Notes')).toBe('Research/a.md');
		expect(pathInside('c:\\users\\alice\\notes\\x', 'C:\\Users\\Alice\\Notes\\')).toBe('x');
		expect(pathInside('C:\\Users\\Alice\\Notes-old\\x', 'C:\\Users\\Alice\\Notes')).toBeNull();
		expect(pathInside('C:\\Users\\Alice\\Notes', 'C:\\Users\\Alice\\Notes')).toBeNull();
		expect(pathInside('D:\\x', 'C:\\')).toBeNull();
		expect(pathInside('C:\\x', 'C:\\')).toBe('x');
		expect(pathInside('/a/b/c', '/a/b')).toBe('c');
		expect(pathInside('/a/bc', '/a/b')).toBeNull();
		expect(pathInside('/a', '/')).toBe('a');
		expect(pathInside('/a', '')).toBeNull();
		expect(isUnderPath('C:\\Users\\Alice\\Notes', 'c:/users/alice/notes/')).toBe(true);
	});
});

describe('Windows paths through their callers (issue #121)', () => {
	it('resolves a folder of a Windows vault to a cwd herdr and hc accept', () => {
		expect(resolveFolderPath('Herbs/Mushrooms', { basePath: 'C:\\Users\\Alice\\Notes' })).toBe(
			'C:/Users/Alice/Notes/Herbs/Mushrooms',
		);
		expect(resolveFolderPath('', { basePath: 'C:\\Users\\Alice\\Notes\\' })).toBe('C:/Users/Alice/Notes');
		// The remote root still wins on an SSH runtime, as POSIX.
		expect(
			resolveFolderPath('Herbs/Mushrooms', { basePath: 'C:\\Users\\Alice\\Notes', remoteVaultPath: '/home/alice/Notes' }),
		).toBe('/home/alice/Notes/Herbs/Mushrooms');
		expect(normalizePosixPath('C:\\a\\..\\b\\.\\c\\')).toBe('C:/b/c');
		expect(normalizePosixPath('c:\\')).toBe('C:/');
		expect(normalizePosixPath('\\\\srv\\share\\a\\..')).toBe('//srv/share');
	});

	it('keeps a UNC vault on its share through folder resolution (review F1)', () => {
		const roots = { basePath: '\\\\server\\share\\Vault' };
		expect(resolveFolderPath('', roots)).toBe('//server/share/Vault');
		expect(resolveFolderPath('Folder', roots)).toBe('//server/share/Vault/Folder');
		expect(resolveFolderPath('Folder/../Other', roots)).toBe('//server/share/Vault/Other');
		// Mixed separators and a trailing one come out the same.
		expect(resolveFolderPath('Folder', { basePath: '\\\\server/share\\Vault\\' })).toBe(
			'//server/share/Vault/Folder',
		);
		// The canonical spelling is still Windows, and normalising it is a fixed point.
		expect(isWindowsPath('//server/share/Vault')).toBe(true);
		expect(normalizePosixPath('//server/share/Vault/Folder')).toBe('//server/share/Vault/Folder');
		expect(normalizePosixPath('//server/share/..')).toBe('//server/share');
		// Compared case-insensitively against the cwd herdr reports back.
		expect(samePath('//Server/Share/Vault/Folder', '\\\\server\\share\\vault\\folder\\')).toBe(true);
		expect(pathInside('\\\\SERVER\\share\\vault\\Folder\\a.md', '//server/share/Vault')).toBe('Folder/a.md');
		expect(isUnder('\\\\server\\share\\Vault\\Folder\\', '//server/share/vault')).toBe(true);
	});

	it('still reads a POSIX path with a single leading slash as POSIX', () => {
		expect(isWindowsPath('/server/share')).toBe(false);
		expect(isWindowsPath('//')).toBe(false);
		expect(isWindowsPath('//server')).toBe(false);
		expect(normalizePosixPath('/a//b/../c')).toBe('/a/c');
	});

	it('matches a pane cwd under a Windows vault, not a sibling', () => {
		expect(isUnder('c:\\users\\alice\\notes\\Research', 'C:\\Users\\Alice\\Notes')).toBe(true);
		expect(isUnder('C:\\Users\\Alice\\Notes-old', 'C:\\Users\\Alice\\Notes')).toBe(false);
		expect(relativeCwd('C:\\Users\\Alice\\Notes\\Research\\', 'C:\\Users\\Alice\\Notes')).toBe('Research');
		expect(relativeCwd('D:\\Elsewhere', 'C:\\Users\\Alice\\Notes')).toBe('D:/Elsewhere');
	});

	it('finds the workspace whose panes sit in a Windows vault', () => {
		const workspace = (id: string, label: string) => ({ workspace_id: id, label }) as never;
		const pane = (id: string, workspace: string, cwd: string) => ({ pane_id: id, workspace_id: workspace, cwd }) as never;
		const resolved = resolveWorkspace(
			[workspace('w1', 'other'), workspace('w2', 'work')],
			[pane('p1', 'w1', 'C:\\Users\\Alice\\Notes-old'), pane('p2', 'w2', 'C:\\Users\\Alice\\Notes\\Research\\')],
			{ vaultPath: 'c:\\users\\alice\\notes', vaultName: 'Vault' },
		);
		expect(resolved.workspaceId).toBe('w2');
	});
});
