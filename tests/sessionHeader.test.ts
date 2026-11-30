import { describe, expect, it } from 'vitest';
import { headerLines, homeShortened } from '../src/native/sessionHeader';
import { CLAUDE_FORMAT } from '../src/agents/claude/format';

describe('the session header', () => {
	it('says nothing before the session names a version or a folder', () => {
		expect(headerLines({ model: { id: 'claude-opus-5-5', label: 'Opus 5.5' } }, 'claude', 'Claude')).toBeNull();
	});

	it('reads as Claude Code opens a session: version, model and effort, folder and branch', () => {
		expect(
			headerLines(
				{
					agentVersion: '2.1.332',
					model: { id: 'claude-opus-5-5', label: 'Opus 5.5' },
					effort: 'high',
					cwd: '/home/lasse/code/x',
					gitBranch: 'main',
				},
				'claude',
				'Claude',
			),
		).toEqual({
			title: 'Claude Code',
			version: 'v2.1.332',
			model: 'Opus 5.5 · high',
			folder: '~/code/x',
			branch: 'main',
			mascot: true,
		});
	});

	it("names another agent by its format's name, with no mascot", () => {
		const lines = headerLines({ cwd: '/srv/app' }, 'codex', 'Codex');
		expect(lines).toMatchObject({ title: 'Codex', version: '', model: '', folder: '/srv/app', mascot: false });
	});

	it('shortens the home folder on Linux, macOS and for root, and nothing else', () => {
		expect(homeShortened('/home/lasse')).toBe('~');
		expect(homeShortened('/Users/lasse/hvelv')).toBe('~/hvelv');
		expect(homeShortened('/root/x')).toBe('~/x');
		expect(homeShortened('/homework/x')).toBe('/homework/x');
	});
});

describe("the Claude reader's origin fields", () => {
	it('takes version, cwd and branch from main-chain lines, the newest winning', () => {
		const line = (version: string, cwd: string, branch: string, sidechain = false): string =>
			JSON.stringify({
				type: 'user',
				uuid: `${version}-${cwd}`,
				timestamp: '2026-11-29T10:00:00Z',
				isSidechain: sidechain,
				version,
				cwd,
				gitBranch: branch,
				message: { role: 'user', content: 'hei' },
			});
		const parser = CLAUDE_FORMAT.parser;
		const { state } = parser.reduce(parser.empty(), [
			line('2.1.330', '/home/a/one', 'main'),
			line('2.1.332', '/home/a/two', 'HEAD'),
			line('9.9.9', '/sub', 'x', true),
		]);
		const info = CLAUDE_FORMAT.sessionInfo(state);
		expect(info.agentVersion).toBe('2.1.332');
		expect(info.cwd).toBe('/home/a/two');
		// A detached head says no branch, so the last one named stands.
		expect(info.gitBranch).toBe('main');
	});
});
