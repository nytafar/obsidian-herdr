/**
 * What a Claude session runs with before its transcript says (Lasse,
 * 2026-11-29): the banner and footer of a fresh TUI, Claude's user
 * settings, and how both sit under whatever the session states itself.
 * The screens are real: `hc-fresh-session.txt` and `hc-renderer-choice.txt`
 * read off hc 0.1.21 with Claude 2.1.332 on Linux (2026-11-29), the 2.1.318
 * footers from #170, whose banner names no effort, as Lasse's Windows one
 * did not.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claudeScreenStart } from '../src/agents/claude/screenDialog';
import { claudeModelId, claudeUserDefaults, parseClaudeBanner } from '../src/agents/claude/startInfo';
import type { SessionInfo } from '../src/native/conversation';
import { fromStart, SessionStartReads, withStartInfo, type StartSubject } from '../src/native/sessionStart';
import { CLAUDE_FORMAT } from '../src/agents/claude/format';
import { screenSettingsSender } from '../src/native/screenSettings';

const SCREENS = join(__dirname, 'fixtures', 'screens');

function screen(version: string, name: string): string {
	return readFileSync(join(SCREENS, `claude-${version}`, name), 'utf8');
}

describe('the banner of a fresh session', () => {
	it('reads the version, the model and the effort Linux shows', () => {
		expect(parseClaudeBanner(screen('2.1.332', 'hc-fresh-session.txt'))).toEqual({
			version: '2.1.332',
			model: { id: 'claude-opus-5-5', label: 'Opus 5.5' },
			effort: 'high',
		});
	});

	it('reads a banner that names no effort, as on Windows', () => {
		expect(parseClaudeBanner(screen('2.1.318', 'hc-60-footer-manual.txt'))).toEqual({
			version: '2.1.318',
			model: { id: 'claude-haiku-5-5', label: 'Haiku 5.5' },
			effort: null,
		});
		const windows = [
			' ▐▛███▛█   Claude Code v2.1.332',
			'▝▜██████▀  Opus 5.5 · CVP: Defense Access · Claude Team',
			' ▝▝   ▝▝   ~\\Documents\\GjetrTest\\Projects\\Alpha',
		].join('\n');
		expect(parseClaudeBanner(windows)?.model).toEqual({ id: 'claude-opus-5-5', label: 'Opus 5.5' });
		expect(parseClaudeBanner(windows)?.effort).toBeNull();
	});

	it('keeps a model with a window in its name, and names no model it cannot map', () => {
		const wide = 'Claude Code v2.1.332\nOpus 5.5 (1M context) with max effort · Claude Max\n/tmp';
		expect(parseClaudeBanner(wide)).toEqual({
			version: '2.1.332',
			model: { id: 'claude-opus-5-5', label: 'Opus 5.5 (1M context)' },
			effort: 'max',
		});
		expect(parseClaudeBanner('Claude Code v2.1.332\nSome custom model · API Usage Billing\n')?.model).toBeNull();
		expect(parseClaudeBanner('❯ Try "fix typecheck errors"\n')).toBeNull();
	});

	it('maps a name to the id Claude gives it', () => {
		expect(claudeModelId('Opus 5.5')).toBe('claude-opus-5-5');
		expect(claudeModelId('Haiku 4')).toBe('claude-haiku-4');
		expect(claudeModelId('opus')).toBeNull();
	});
});

describe('what a fresh screen says the session starts with', () => {
	it('takes the banner and the footer’s mode', () => {
		expect(claudeScreenStart(screen('2.1.332', 'hc-fresh-session.txt'))).toEqual({
			agentVersion: '2.1.332',
			model: { id: 'claude-opus-5-5', label: 'Opus 5.5' },
			effort: 'high',
			permissionMode: 'auto',
		});
		expect(claudeScreenStart(screen('2.1.318', 'hc-60-footer-plan.txt'))?.permissionMode).toBe('plan');
	});

	it('reads a prompt with no mode word under it as the default mode', () => {
		const plain = [
			'Claude Code v2.1.332',
			'Opus 5.5 · Claude Team',
			'/tmp/x',
			'─'.repeat(40),
			'❯ Try "fix typecheck errors"',
			'─'.repeat(40),
			'  ? for shortcuts',
		].join('\n');
		expect(claudeScreenStart(plain)?.permissionMode).toBe('default');
	});

	it('takes the effort named above the prompt where the banner leaves out the model’s own default (2.1.348)', () => {
		// After `/model` to Sonnet in a session started with Opus; the note goes after some seconds.
		const done = screen('2.1.348', 'hc-model-done.txt');
		expect(claudeScreenStart(done)).toEqual({ agentVersion: '2.1.348', model: { id: 'claude-sonnet-5-6', label: 'Sonnet 5.6' }, permissionMode: 'auto' });
		const noted = done.replace(/\n(─{10,})/, `\n${' '.repeat(60)}◐ medium · /effort\n$1`);
		expect(claudeScreenStart(noted)?.effort).toBe('medium');
	});

	it('says no mode while a dialog stands over the prompt', () => {
		const start = claudeScreenStart(screen('2.1.332', 'hc-renderer-choice.txt'));
		expect(start?.model?.label).toBe('Opus 5.5');
		expect(start?.permissionMode).toBeUndefined();
		expect(claudeScreenStart('nothing here\n')).toBeNull();
	});
});

describe("Claude's user settings", () => {
	const SETTINGS = JSON.stringify({
		model: 'opus',
		modelSettings: {
			'claude-opus-5': { effortLevel: 'medium' },
			'claude-opus-5-5': { effortLevel: 'high' },
			'claude-sonnet-5-5': { effortLevel: 'medium' },
		},
		effortLevel: null,
	});

	it('gives the effort set for the model the screen names', () => {
		expect(claudeUserDefaults(SETTINGS, { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5' })).toEqual({ effort: 'medium' });
		expect(claudeUserDefaults(SETTINGS, { id: 'claude-opus-5-5[1m]', label: 'Opus 5.5 (1M context)' })).toEqual({
			effort: 'high',
		});
	});

	it('says nothing for a missing file, no JSON, or no object', () => {
		expect(claudeUserDefaults(null, null)).toEqual({});
		expect(claudeUserDefaults('', null)).toEqual({});
		expect(claudeUserDefaults('{ not json', null)).toEqual({});
		expect(claudeUserDefaults('[1, 2]', null)).toEqual({});
	});

	it('says nothing for keys it does not have', () => {
		expect(claudeUserDefaults('{}', { id: 'claude-opus-5-5', label: 'Opus 5.5' })).toEqual({});
		expect(claudeUserDefaults(JSON.stringify({ modelSettings: { 'claude-opus-5-5': {} } }), null)).toEqual({});
		expect(
			claudeUserDefaults(JSON.stringify({ modelSettings: { 'claude-opus-5-5': { effortLevel: 7 } } }), {
				id: 'claude-opus-5-5',
				label: 'Opus 5.5',
			}),
		).toEqual({});
	});

	it('falls back on the top-level effort for a model it has no entry for, and else says none', () => {
		const unknown = { id: 'claude-fable-9', label: 'Fable 9' };
		expect(claudeUserDefaults(SETTINGS, unknown)).toEqual({});
		expect(claudeUserDefaults(JSON.stringify({ effortLevel: 'low' }), unknown)).toEqual({ effort: 'low' });
	});

	it('names the model it sets when the screen named none: an alias as the alias, an id by its name', () => {
		expect(claudeUserDefaults(SETTINGS, null)).toEqual({ model: { id: 'opus', label: 'Opus' }, effort: 'high' });
		expect(claudeUserDefaults(JSON.stringify({ model: 'claude-sonnet-5-5' }), null)).toEqual({
			model: { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
		});
		expect(claudeUserDefaults(JSON.stringify({ model: 'opus[1m]' }), null)).toEqual({ model: { id: 'opus', label: 'Opus' } });
	});
});

describe('start values under the session’s own (precedence)', () => {
	const START: SessionInfo = {
		model: { id: 'claude-opus-5-5', label: 'Opus 5.5' },
		effort: 'high',
		permissionMode: 'auto',
		agentVersion: '2.1.332',
	};

	it('fills every field the session states nothing for, before the first turn', () => {
		expect(withStartInfo({}, START)).toEqual(START);
		expect(fromStart({}, START, 'effort')).toBe(true);
	});

	it('gives way field by field as the transcript states its own', () => {
		// The first prompt: its mode and the model attachment; no reply, so no effort yet.
		const prompt: SessionInfo = { permissionMode: 'default', model: { id: 'claude-opus-5-5', label: 'Opus 5.5' } };
		expect(withStartInfo(prompt, START)).toEqual({ ...START, permissionMode: 'default' });
		expect(fromStart(prompt, START, 'permissionMode')).toBe(false);
		expect(fromStart(prompt, START, 'effort')).toBe(true);
		// The first reply: everything is the transcript's.
		const reply: SessionInfo = { ...prompt, effort: 'medium', agentVersion: '2.1.333', contextUsed: 9000 };
		expect(withStartInfo(reply, START)).toBe(reply);
		expect(fromStart(reply, START, 'effort')).toBe(false);
	});

	it('drops the start effort once the session names another model, since it was that model’s', () => {
		const other: SessionInfo = { model: { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5' } };
		expect(withStartInfo(other, START).effort).toBeUndefined();
	});

	it('keeps the transcript’s name for a model the runtime names by id', () => {
		const byId: SessionInfo = { model: { id: 'claude-opus-5-5', label: 'claude-opus-5-5' } };
		expect(withStartInfo(byId, START).model).toEqual({ id: 'claude-opus-5-5', label: 'claude-opus-5-5' });
	});

	it('adds nothing without start values', () => {
		const info: SessionInfo = { effort: 'low' };
		expect(withStartInfo(info, null)).toBe(info);
	});
});

describe('when the start values are read', () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	function reads(answers: (SessionInfo | null)[]) {
		const asked: string[] = [];
		let changes = 0;
		const reader = vi.fn(async (paneId: string) => {
			asked.push(paneId);
			return answers.length > 1 ? (answers.shift() ?? null) : (answers[0] ?? null);
		});
		const watch = new SessionStartReads({
			reader: () => reader,
			onChange: () => changes++,
			retryMs: 100,
			reads: 3,
		});
		return { watch, reader, asked, changes: () => changes };
	}

	const subject = (over: Partial<StartSubject> = {}): StartSubject => ({
		paneId: 'p1',
		session: 's1',
		status: 'idle',
		info: {},
		...over,
	});

	it('reads at once, and again while something is missing, up to its budget per status', async () => {
		const r = reads([{ agentVersion: '2.1.332' }]);
		r.watch.update(subject());
		await vi.advanceTimersByTimeAsync(1000);
		expect(r.reader).toHaveBeenCalledTimes(3);
		expect(r.watch.current('p1', 's1')).toEqual({ agentVersion: '2.1.332' });
		// A status change gives it reads again: the trust prompt went, the banner drew.
		r.watch.update(subject({ status: 'working' }));
		await vi.advanceTimersByTimeAsync(1000);
		expect(r.reader).toHaveBeenCalledTimes(6);
	});

	it('stops reading once the session has a model, an effort and a mode', async () => {
		const r = reads([{ model: { id: 'claude-opus-5-5', label: 'Opus 5.5' }, effort: 'high', permissionMode: 'auto' }]);
		r.watch.update(subject());
		await vi.advanceTimersByTimeAsync(1000);
		expect(r.reader).toHaveBeenCalledTimes(1);
		expect(r.changes()).toBe(1);
	});

	it('reads nothing for a session whose transcript says all three already', async () => {
		const r = reads([{}]);
		r.watch.update(
			subject({ info: { model: { id: 'm', label: 'M' }, effort: 'low', permissionMode: 'default' } }),
		);
		await vi.advanceTimersByTimeAsync(1000);
		expect(r.reader).not.toHaveBeenCalled();
	});

	it('starts over for a new session, and drops what a read for the old one brings', async () => {
		let release: (info: SessionInfo) => void = () => {};
		const reader = vi.fn(
			() =>
				new Promise<SessionInfo | null>((resolve) => {
					release = resolve;
				}),
		);
		const watch = new SessionStartReads({ reader: () => reader, onChange: () => {}, retryMs: 100 });
		watch.update(subject());
		watch.update(subject({ session: 's2' }));
		release({ effort: 'high' });
		await vi.advanceTimersByTimeAsync(0);
		expect(watch.current('p1', 's1')).toBeNull();
		expect(watch.current('p1', 's2')).toBeNull();
	});

	it('reads nothing once stopped, and nothing without a reader', async () => {
		const r = reads([{}]);
		r.watch.update(subject());
		r.watch.stop();
		await vi.advanceTimersByTimeAsync(1000);
		expect(r.reader).toHaveBeenCalledTimes(1);
		const none = new SessionStartReads({ reader: () => null, onChange: () => {} });
		none.update(subject());
		expect(none.current('p1', 's1')).toBeNull();
	});
});

describe('the herdr and herdr-core sender’s start read', () => {
	function senderOn(text: string | Error, defaults?: (model: SessionInfo['model'] | null) => Promise<SessionInfo | null>) {
		const keys: string[] = [];
		const sender = screenSettingsSender({
			screen: {
				read: () => (text instanceof Error ? Promise.reject(text) : Promise.resolve(text)),
				press: async (_paneId, key) => void keys.push(key),
				type: async (_paneId, typed) => void keys.push(`text:${typed}`),
			},
			prompt: { send: async () => {} },
			reader: CLAUDE_FORMAT.screenSettings as NonNullable<typeof CLAUDE_FORMAT.screenSettings>,
			status: async () => 'idle',
			owner: () => ({}),
			...(defaults ? { startDefaults: defaults } : {}),
		});
		return { sender, keys };
	}

	it('reads the screen and lays it over the settings’ effort for the model it names, pressing nothing', async () => {
		const asked: unknown[] = [];
		// Without the note above the prompt: what the screen says of the effort would win.
		const quiet = screen('2.1.318', 'hc-60-footer-manual.txt').replace('◐ medium · /effort', '');
		const { sender, keys } = senderOn(quiet, async (model) => {
			asked.push(model);
			return { effort: 'low', model: { id: 'opus', label: 'Opus' } };
		});
		expect(await sender.readStart?.('p1')).toEqual({
			agentVersion: '2.1.318',
			model: { id: 'claude-haiku-5-5', label: 'Haiku 5.5' },
			effort: 'low',
			permissionMode: 'default',
		});
		expect(asked).toEqual([{ id: 'claude-haiku-5-5', label: 'Haiku 5.5' }]);
		expect(keys).toEqual([]);
	});

	it('takes the banner’s effort over the settings’, and nothing from the settings without a model on screen', async () => {
		const defaults = vi.fn(async () => ({ effort: 'low' }));
		expect((await senderOn(screen('2.1.332', 'hc-fresh-session.txt'), defaults).sender.readStart?.('p1'))?.effort).toBe(
			'high',
		);
		defaults.mockClear();
		expect(await senderOn('nothing on screen\n', defaults).sender.readStart?.('p1')).toBeNull();
		expect(defaults).not.toHaveBeenCalled();
	});

	it('says nothing when the screen cannot be read', async () => {
		expect(await senderOn(new Error('gone')).sender.readStart?.('p1')).toBeNull();
	});

	it('reads for the new session once a read for the old one ends, and drops the old answer (review F6)', async () => {
		const SONNET = { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5' };
		let release: (info: SessionInfo) => void = () => {};
		const reader = vi.fn((paneId: string) =>
			paneId === 'p1' && reader.mock.calls.length === 1
				? new Promise<SessionInfo | null>((resolve) => {
						release = resolve;
					})
				: Promise.resolve<SessionInfo | null>({ model: SONNET, effort: 'medium', permissionMode: 'default' }),
		);
		const watch = new SessionStartReads({ reader: () => reader, onChange: () => {}, retryMs: 100, reads: 3 });
		const on = (session: string): StartSubject => ({ paneId: 'p1', session, status: 'idle', info: {} });
		watch.update(on('s1'));
		watch.update(on('s2'));
		expect(reader).toHaveBeenCalledTimes(1);
		release({ agentVersion: 'old' });
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(reader).toHaveBeenCalledTimes(2);
		expect(watch.current('p1', 's2')).toEqual({ model: SONNET, effort: 'medium', permissionMode: 'default' });
	});
});

describe('another model than the one it started with', () => {
	const start = { model: { id: 'claude-opus-5-6', label: 'Opus 5.6' }, effort: 'high', permissionMode: 'auto' };

	it('knows a model by its name, as a /model line gives it, and by its id', () => {
		expect(withStartInfo({ model: { id: '', label: 'Opus 5.6' } }, start).effort).toBe('high');
		expect(withStartInfo({ model: { id: '', label: 'Sonnet 5.6' } }, start).effort).toBeUndefined();
	});

	it('does not carry the effort of the model read before', async () => {
		const reads: SessionInfo[] = [start, { model: { id: 'claude-sonnet-5-6', label: 'Sonnet 5.6' } }];
		const session = new SessionStartReads({ reader: () => async () => reads.shift() ?? null, onChange: () => {}, retryMs: 1 });
		const subject: StartSubject = { paneId: 'p', session: 's', status: 'idle', info: {} };
		session.update(subject);
		await expect.poll(() => session.current('p', 's')?.effort).toBe('high');
		session.update({ ...subject, info: { model: { id: '', label: 'Sonnet 5.6' } } });
		await expect.poll(() => session.current('p', 's')?.model?.label).toBe('Sonnet 5.6');
		expect(session.current('p', 's')?.effort).toBeUndefined();
		session.stop();
	});
});
