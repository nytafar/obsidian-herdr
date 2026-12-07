/**
 * Controlled Claude on herdr-core (ADR-0021, #216 slices 3 and 5): the start
 * mode's `terminal.run`, the rows the scope makes of these terminals, the
 * view switch (kill, remove, run) and tabs following the session to its new
 * address. Every core is a fake that records what it was asked.
 */

import { describe, expect, it } from 'vitest';
import type { ActionHost } from '../src/actions';
import { claudeWrapperArgv } from '../src/claude/streamWrapper';
import { HcError } from '../src/hc/connection';
import { agentLaunchLine, HcActions, TUI_NEEDS_HOOK, windowsAgentArgv, type HcActionScope } from '../src/hc/actions';
import {
	ControlledFollower,
	controlledStreamRun,
	controlledSwitchIssue,
	controlledTabView,
	controlledTuiArgs,
	FOLLOW_WINDOW_MS,
	type ControlledAccess,
} from '../src/hc/controlled';
import { controlledOf, LABEL_SESSION_NAME, LABEL_STREAM, LABEL_STREAM_MODE, LABEL_STREAM_VIEW, parseTerminal, toHcPaneState, type HcTerminal } from '../src/hc/model';
import { HcScope } from '../src/hc/scope';
import type { PaneView } from '../src/native/renderMode';
import { newRuntime, type RuntimeConfig } from '../src/runtimes';
import { DEFAULT_SETTINGS } from '../src/settings';
import { rowMenuItems } from '../src/views/rowMenu';

const SESSION = '0f6b2c55-3c1e-4a8e-9d1b-2f7f8c9a1b2c';
const LOCAL_HC: RuntimeConfig = { ...newRuntime('herdr-core', 'local', [], () => 0.25), name: 'hc here' };

function terminal(fields: Record<string, unknown>): HcTerminal {
	const parsed = parseTerminal({
		address: 't20',
		name: 'notes',
		argv: ['sh', '-c', 'eval "$1"'],
		cwd: '/home/lasse/hvelv/notes',
		state: 'live',
		labels: { [LABEL_STREAM]: SESSION, [LABEL_STREAM_VIEW]: 'stream', 'herdr.seen': '0' },
		foreground: { pid: 10, name: 'sh', argv: ['sh', '-c', 'eval "$1"'], cwd: '/home/lasse/hvelv/notes' },
		status: { app: 'claude-code', state: 'idle' },
		turn: 0,
		...fields,
	});
	if (!parsed) throw new Error('bad terminal');
	return parsed;
}

describe('controlled start argv', () => {
	it('runs the sh wrapper, kept with its resume report only on cores from 0.1.23', () => {
		const old = controlledStreamRun({ windows: false, coreVersion: '0.1.22', sessionId: SESSION, resume: false, cwd: '/v' });
		expect(old.keep).toBe(false);
		expect(old.argv).toEqual(
			claudeWrapperArgv({ binary: 'claude', sessionId: SESSION, resume: false, permissionMode: 'manual', resumeReport: false }),
		);
		const current = controlledStreamRun({ windows: false, coreVersion: '0.1.23', sessionId: SESSION, resume: true, cwd: '/v' });
		expect(current.keep).toBe(true);
		expect(current.argv).toEqual(
			claudeWrapperArgv({ binary: 'claude', sessionId: SESSION, resume: true, permissionMode: 'manual', resumeReport: true }),
		);
		expect(controlledStreamRun({ windows: false, coreVersion: null, sessionId: SESSION, resume: false, cwd: '/v' }).keep).toBe(false);
	});

	it('runs the PowerShell wrapper on a Windows core, kept only while it reports', () => {
		const run = controlledStreamRun({ windows: true, coreVersion: '0.1.23', sessionId: SESSION, resume: false, cwd: 'C:/Users/me/Vault' });
		expect(run.argv[0]).toBe('powershell.exe');
		expect(run.argv.at(-1)).toMatch(/,\$true\)$/);
		expect(run.keep).toBe(true);
		const old = controlledStreamRun({ windows: true, coreVersion: '0.1.22', sessionId: SESSION, resume: false, cwd: 'C:/Users/me/Vault' });
		expect(old.argv.at(-1)).toMatch(/,\$false\)$/);
		expect(old.keep).toBe(false);
	});

	it('resumes the same session in the TUI, in the mode the wrapper ran in', () => {
		expect(controlledTuiArgs(SESSION)).toEqual(['--permission-mode', 'manual', '--resume', SESSION]);
	});
});

describe('controlled rows', () => {
	it('shows the wrapper as a Claude row with the status it reports, whatever runs in the foreground', () => {
		const row = toHcPaneState(terminal({ status: { app: 'claude-code', state: 'blocked', kind: 'permission' } }), 'sp1');
		expect(row).toMatchObject({ paneId: 't20', agent: 'claude', agentStatus: 'blocked', controlled: { sessionId: SESSION, view: 'stream' } });
		// Before the reporter's first record, the label alone makes it a Claude row.
		expect(toHcPaneState(terminal({ status: null }), 'sp1')).toMatchObject({ agent: 'claude', agentStatus: 'unknown' });
		// A view label missing reads as the wrapper.
		expect(controlledOf(terminal({ labels: { [LABEL_STREAM]: SESSION } }))).toEqual({ sessionId: SESSION, view: 'stream' });
	});

	it('reads the TUI like any Claude terminal, keeping the session on the row', () => {
		const tui = terminal({
			labels: { [LABEL_STREAM]: SESSION, [LABEL_STREAM_VIEW]: 'tui' },
			foreground: { pid: 11, name: 'claude', argv: ['claude'], cwd: '/v' },
			status: { app: 'claude-code', state: 'done' },
		});
		expect(toHcPaneState(tui, 'sp1')).toMatchObject({ agent: 'claude', controlled: { sessionId: SESSION, view: 'tui' } });
		// Its shell back at the prompt: the agent is gone, as for any agent.
		const shell = terminal({
			labels: { [LABEL_STREAM]: SESSION, [LABEL_STREAM_VIEW]: 'tui' },
			foreground: { pid: 12, name: 'bash', argv: ['bash', '-i'], cwd: '/v' },
			status: null,
		});
		expect(toHcPaneState(shell, 'sp1')).toBeNull();
	});

	it('leaves rows without the label alone', () => {
		const plain = terminal({ labels: {}, foreground: { pid: 13, name: 'claude', argv: ['claude'], cwd: '/v' } });
		expect(toHcPaneState(plain, 'sp1')?.controlled).toBeUndefined();
	});

	it('says a row changed when its face does', () => {
		const scope = new HcScope({ space: '', vaultPath: '/home/lasse/hvelv', vaultName: 'hvelv' });
		scope.setSpaces([]);
		const changed: string[] = [];
		scope.on('changed', (paneId) => changed.push(paneId));
		const raw = (view: string) => ({
			address: 't20',
			name: 'notes',
			cwd: '/home/lasse/hvelv/notes',
			state: 'live',
			labels: { [LABEL_STREAM]: SESSION, [LABEL_STREAM_VIEW]: view },
			status: { app: 'claude-code', state: 'idle' },
		});
		scope.reset(1, [raw('stream')]);
		expect(scope.get('t20')?.controlled?.view).toBe('stream');
		scope.reset(2, [raw('tui')]);
		expect(changed).toEqual(['t20']);
	});

	it('offers the switch in the row menu, the way the row runs now', () => {
		const base = { paneId: 't20', displayName: 'notes', pinned: false };
		const labels = (controlled?: 'stream' | 'tui') => rowMenuItems({ ...base, ...(controlled ? { controlled } : {}) }, { rename: false, close: true }).map((item) => item.label);
		expect(labels('stream')).toEqual(['Pin to top of group', 'Open as TUI', 'Terminate agent']);
		expect(labels('tui')).toEqual(['Pin to top of group', 'Run controlled again', 'Terminate agent']);
		expect(labels()).toEqual(['Pin to top of group', 'Terminate agent']);
	});
});

describe('switching refused mid-turn', () => {
	it('waits for the turn to end and for an open request to be answered', () => {
		const stream = controlledOf(terminal({}));
		expect(controlledSwitchIssue(terminal({}), stream, 'tui')).toBeNull();
		expect(controlledSwitchIssue(terminal({ status: { app: 'claude-code', state: 'working' } }), stream, 'tui')).toContain('working');
		expect(controlledSwitchIssue(terminal({ status: { app: 'claude-code', state: 'blocked' } }), stream, 'tui')).toContain('answer');
		expect(controlledSwitchIssue(terminal({}), stream, 'stream')).toContain('already');
		expect(controlledSwitchIssue(terminal({}), null, 'tui')).toContain('not a controlled');
	});
});

describe('ControlledFollower', () => {
	const row = (paneId: string, sessionId = SESSION) => ({ paneId, controlled: { sessionId, view: 'stream' as const } });

	it('pairs the row that went with the one that came under the same session', () => {
		const follower = new ControlledFollower();
		follower.removed(row('t20'), 1000);
		expect(follower.added(row('t21', 'other'), 1100)).toBeNull();
		expect(follower.added(row('t22'), 1200)).toBe('t20');
		// Once only.
		expect(follower.added(row('t23'), 1300)).toBeNull();
	});

	it('forgets a row that went too long ago, and ignores rows that are not controlled', () => {
		const follower = new ControlledFollower();
		follower.removed(row('t20'), 0);
		expect(follower.added(row('t21'), FOLLOW_WINDOW_MS + 1)).toBeNull();
		follower.removed({ paneId: 't30' }, 0);
		expect(follower.added({ paneId: 't31' }, 1)).toBeNull();
	});

	it('shows the native view on the wrapper and the terminal on the TUI', () => {
		expect(controlledTabView('stream')).toBe('native');
		expect(controlledTabView('tui')).toBe('terminal');
	});
});

interface Recorded {
	method: string;
	params: Record<string, unknown>;
}

function actionHost(answer: (method: string, params: Record<string, unknown>) => unknown) {
	const calls: Recorded[] = [];
	const notices: string[] = [];
	const opened: { paneId: string; view?: PaneView }[] = [];
	const retargeted: { from: string; to: string; endpointId: string; view?: PaneView }[] = [];
	const request = <T,>(method: string, params: unknown): Promise<T> => {
		calls.push({ method, params: params as Record<string, unknown> });
		try {
			return Promise.resolve(answer(method, params as Record<string, unknown>) as T);
		} catch (error) {
			return Promise.reject(error instanceof Error ? error : new Error(String(error)));
		}
	};
	let now = 0;
	const host: ActionHost = {
		settings: () => ({ ...DEFAULT_SETTINGS, openTerminalAfterStart: true }),
		runtime: () => LOCAL_HC,
		workspaceId: () => 'sp1',
		request,
		connection: () => request,
		takenAgentNames: () => new Set(),
		agentPanes: () => [],
		vaultName: () => 'hvelv',
		notice: (message) => notices.push(message),
		openTerminal: (paneId, _cwd, view) => {
			opened.push(view ? { paneId, view } : { paneId });
			return Promise.resolve();
		},
		detachTerminalLeaves: () => undefined,
		retargetTerminalLeaves: (from, to, endpointId, view) => {
			retargeted.push(view ? { from, to, endpointId, view } : { from, to, endpointId });
		},
		forgetPane: () => undefined,
		sleep: () => {
			now += 100;
			return Promise.resolve();
		},
		now: () => now,
	};
	return { host, calls, notices, opened, retargeted };
}

function scopeOf(fields: Partial<HcActionScope> = {}, terminals: HcTerminal[] = []): () => HcActionScope {
	return () => ({
		space: { id: 'sp1', name: 'hvelv' },
		coreVersion: '0.1.23',
		terminal: (address) => terminals.find((entry) => entry.address === address),
		...fields,
	});
}

describe('starting Claude controlled', () => {
	it('runs the wrapper kept, labelled with its session, and opens the native view', async () => {
		const { host, calls, notices, opened } = actionHost(() => ({ address: 't20', name: 'notes' }));
		const actions = new HcActions(host, scopeOf());
		const started = await actions.startAgentHere('/home/lasse/hvelv/notes', { kind: 'claude', controlled: true, label: 'Claude Code (controlled)' });
		const run = calls.find((call) => call.method === 'terminal.run')?.params ?? {};
		const labels = run.labels as Record<string, string>;
		const session = labels[LABEL_STREAM] ?? '';
		expect(session).toMatch(/^[0-9a-f-]{36}$/);
		expect(started).toEqual({ paneId: 't20', name: 'notes', kind: 'claude', sessionId: session });
		expect(run).toEqual({
			argv: claudeWrapperArgv({ binary: 'claude', sessionId: session, resume: false, permissionMode: 'manual', resumeReport: true }),
			keep: true,
			cwd: '/home/lasse/hvelv/notes',
			name: 'notes',
			labels: {
				'herdr.seen': '0',
				'obsidian-herdr.agent': 'claude',
				'herdr.space': 'sp1',
				[LABEL_STREAM]: session,
				[LABEL_STREAM_VIEW]: 'stream',
				[LABEL_STREAM_MODE]: 'manual',
			},
		});
		expect(notices[0]).toContain('started Claude Code (controlled) agent "notes"');
		expect(opened).toEqual([{ paneId: 't20', view: 'native' }]);
	});

	it('starts without keep on an older core, and through PowerShell on Windows', async () => {
		const old = actionHost(() => ({ address: 't20' }));
		await new HcActions(old.host, scopeOf({ coreVersion: '0.1.21' })).startAgentHere('/v', { kind: 'claude', controlled: true });
		const oldRun = old.calls.find((call) => call.method === 'terminal.run')?.params ?? {};
		expect(oldRun.keep).toBeUndefined();
		expect((oldRun.argv as string[])[0]).toBe('sh');

		const windows = actionHost(() => ({ address: 't20' }));
		await new HcActions({ ...windows.host, platform: () => 'win32' }, scopeOf()).startAgentHere('C:/Users/me/Vault', {
			kind: 'claude',
			controlled: true,
		});
		const run = windows.calls.find((call) => call.method === 'terminal.run')?.params ?? {};
		expect((run.argv as string[])[0]).toBe('powershell.exe');
		expect(run.keep).toBe(true);
	});
});

describe('the view switch', () => {
	function core(fail: Record<string, HcError> = {}) {
		return (method: string): unknown => {
			const error = fail[method];
			if (error) throw error;
			if (method === 'terminal.run') return { address: 't21', name: 'notes' };
			return null;
		};
	}

	it('kills, removes and runs the TUI on the same session, name and labels, and the tabs follow', async () => {
		const stream = terminal({
			labels: { [LABEL_STREAM]: SESSION, [LABEL_STREAM_VIEW]: 'stream', 'herdr.pinned': '1', 'herdr.space': 'sp1', 'obsidian-herdr.session': '{"pid":1}' },
		});
		const { host, calls, opened, retargeted } = actionHost(core());
		const actions = new HcActions(host, scopeOf({}, [stream]));
		expect(await actions.switchControlledView('t20', 'hc-local', 'tui')).toBe('t21');
		expect(calls.map((call) => call.method)).toEqual(['terminal.kill', 'terminal.rm', 'terminal.run']);
		expect(calls[2]?.params).toEqual({
			line: agentLaunchLine('claude', ['--permission-mode', 'manual', '--resume', SESSION]),
			cwd: '/home/lasse/hvelv/notes',
			name: 'notes',
			labels: { [LABEL_STREAM]: SESSION, [LABEL_STREAM_VIEW]: 'tui', [LABEL_STREAM_MODE]: 'manual', 'herdr.pinned': '1', 'herdr.space': 'sp1' },
		});
		expect(retargeted).toEqual([{ from: 't20', to: 't21', endpointId: 'hc-local', view: 'terminal' }]);
		expect(opened).toEqual([{ paneId: 't21', view: 'terminal' }]);
	});

	it('goes back to the wrapper with --resume, kept, and points the tabs at the native view', async () => {
		const tui = terminal({ labels: { [LABEL_STREAM]: SESSION, [LABEL_STREAM_VIEW]: 'tui' }, status: { app: 'claude-code', state: 'done' } });
		const { host, calls, opened, retargeted } = actionHost(core());
		const actions = new HcActions(host, scopeOf({}, [tui]));
		expect(await actions.switchControlledView('t20', 'hc-local', 'stream')).toBe('t21');
		expect(calls[2]?.params).toMatchObject({
			argv: claudeWrapperArgv({ binary: 'claude', sessionId: SESSION, resume: true, permissionMode: 'manual', resumeReport: true }),
			keep: true,
			labels: { [LABEL_STREAM]: SESSION, [LABEL_STREAM_VIEW]: 'stream' },
		});
		expect(retargeted).toEqual([{ from: 't20', to: 't21', endpointId: 'hc-local', view: 'native' }]);
		expect(opened).toEqual([]);
	});

	it('carries the name the TUI titled its session with to the stream face, and not Claude Code', async () => {
		const named = terminal({ title: '✳ Plan the release', labels: { [LABEL_STREAM]: SESSION, [LABEL_STREAM_VIEW]: 'tui' }, status: { app: 'claude-code', state: 'done' } });
		const one = actionHost(core());
		await new HcActions(one.host, scopeOf({}, [named])).switchControlledView('t20', 'hc-local', 'stream');
		expect(one.calls[2]?.params.labels).toMatchObject({ [LABEL_SESSION_NAME]: 'Plan the release' });

		const unnamed = terminal({
			title: 'Claude Code',
			labels: { [LABEL_STREAM]: SESSION, [LABEL_STREAM_VIEW]: 'tui', [LABEL_SESSION_NAME]: 'Kept before' },
			status: { app: 'claude-code', state: 'done' },
		});
		const two = actionHost(core());
		await new HcActions(two.host, scopeOf({}, [unnamed])).switchControlledView('t20', 'hc-local', 'stream');
		expect(two.calls[2]?.params.labels).toMatchObject({ [LABEL_SESSION_NAME]: 'Kept before' });
	});

	it('runs the TUI through PowerShell on a Windows core', async () => {
		const { host, calls } = actionHost(core());
		const written: ControlledAccess = { session: () => null, mode: () => null, stop: () => Promise.resolve(false), transcriptExists: () => Promise.resolve(true) };
		const actions = new HcActions({ ...host, platform: () => 'win32' }, scopeOf({}, [terminal({})]), () => written);
		await actions.switchControlledView('t20', 'hc-local', 'tui');
		expect(calls[2]?.params.argv).toEqual(windowsAgentArgv('claude', ['--permission-mode', 'manual', '--resume', SESSION]));
	});

	it('leaves the agent alone on a Windows core that cannot tell whether the session has a transcript, and says why', async () => {
		const { host, calls, notices } = actionHost(core());
		const unknown: ControlledAccess = { session: () => null, mode: () => null, stop: () => Promise.resolve(false), transcriptExists: () => Promise.resolve(null) };
		for (const controlled of [() => unknown, () => null]) {
			const actions = new HcActions({ ...host, platform: () => 'win32' }, scopeOf({}, [terminal({})]), controlled);
			expect(await actions.switchControlledView('t20', 'hc-local', 'tui')).toBeNull();
		}
		expect(calls).toEqual([]);
		expect(notices).toEqual([`Gjetr: ${TUI_NEEDS_HOOK}`, `Gjetr: ${TUI_NEEDS_HOOK}`]);
	});

	it('touches nothing mid-turn, and says why', async () => {
		const working = terminal({ status: { app: 'claude-code', state: 'working' } });
		const { host, calls, notices } = actionHost(core());
		expect(await new HcActions(host, scopeOf({}, [working])).switchControlledView('t20', 'hc-local', 'tui')).toBeNull();
		expect(calls).toEqual([]);
		expect(notices[0]).toContain('working');
	});

	it('keeps the session id in the notice when the new face did not start', async () => {
		const { host, notices, retargeted } = actionHost(core({ 'terminal.run': new HcError('terminal.run', { code: -32000, message: 'spawn_failed', data: { kind: 'spawn_failed' } }) }));
		expect(await new HcActions(host, scopeOf({}, [terminal({})])).switchControlledView('t20', 'hc-local', 'tui')).toBeNull();
		expect(notices[0]).toContain(SESSION);
		expect(retargeted).toEqual([]);
	});
});

describe('the view switch, on the session as it is now (#216 review)', () => {
	const CLEARED = '9a8b7c6d-1111-4222-8333-444455556666';
	const hookLabel = (session: string) => ({
		'obsidian-herdr.session': JSON.stringify({ v: 1, session, pid: 4242, transcript: `/home/lasse/.claude/projects/x/${session}.jsonl` }),
	});
	function core(answers: Record<string, (params: Record<string, unknown>) => unknown> = {}) {
		return (method: string, params: Record<string, unknown>): unknown => {
			const answer = answers[method];
			if (answer) return answer(params);
			if (method === 'terminal.run') return { address: 't21', name: 'notes' };
			return null;
		};
	}
	const access = (fields: Partial<ControlledAccess> = {}): ControlledAccess => ({
		session: () => null,
		mode: () => null,
		stop: () => Promise.resolve(false),
		...fields,
	});

	it('runs controlled again on the session a /clear in the TUI moved to, in the mode kept on the terminal', async () => {
		const tui = terminal({
			labels: { [LABEL_STREAM]: SESSION, [LABEL_STREAM_VIEW]: 'tui', [LABEL_STREAM_MODE]: 'acceptEdits', ...hookLabel(CLEARED) },
			status: { app: 'claude-code', state: 'done' },
		});
		const { host, calls } = actionHost(core());
		expect(await new HcActions(host, scopeOf({}, [tui])).switchControlledView('t20', 'hc-local', 'stream')).toBe('t21');
		// The old terminal is labelled with the session first, so another client's tabs pair the move.
		expect(calls.map((call) => call.method)).toEqual(['terminal.label', 'terminal.kill', 'terminal.rm', 'terminal.run']);
		expect(calls[0]?.params).toEqual({ terminal: 't20', labels: { [LABEL_STREAM]: CLEARED } });
		expect(calls[3]?.params).toMatchObject({
			argv: claudeWrapperArgv({ binary: 'claude', sessionId: CLEARED, resume: true, permissionMode: 'acceptEdits', resumeReport: true }),
			labels: { [LABEL_STREAM]: CLEARED, [LABEL_STREAM_VIEW]: 'stream', [LABEL_STREAM_MODE]: 'acceptEdits' },
		});
		expect((calls[3]?.params.labels as Record<string, string>)['obsidian-herdr.session']).toBeUndefined();
	});

	it("opens the TUI on the stream's current session and mode, as the attached controller says", async () => {
		const { host, calls } = actionHost(core());
		const actions = new HcActions(host, scopeOf({}, [terminal({})]), () => access({ session: () => CLEARED, mode: () => 'plan' }));
		await actions.switchControlledView('t20', 'hc-local', 'tui');
		const run = calls.find((call) => call.method === 'terminal.run')?.params ?? {};
		expect(run.line).toBe(agentLaunchLine('claude', ['--permission-mode', 'plan', '--resume', CLEARED]));
		expect(run.labels).toMatchObject({ [LABEL_STREAM]: CLEARED, [LABEL_STREAM_MODE]: 'plan' });
	});

	it("takes no session id that is not Claude's into a command line", async () => {
		const tui = terminal({ labels: { [LABEL_STREAM]: 'x; touch /tmp/owned', [LABEL_STREAM_VIEW]: 'tui' }, status: { app: 'claude-code', state: 'done' } });
		const { host, calls, notices } = actionHost(core());
		expect(await new HcActions(host, scopeOf({}, [tui])).switchControlledView('t20', 'hc-local', 'stream')).toBeNull();
		expect(calls).toEqual([]);
		expect(notices[0]).toContain('not one Claude gave');
	});

	it('runs nothing when the old terminal stays, and says why', async () => {
		const live = new HcError('terminal.rm', { code: -32000, message: 'live', data: { kind: 'live' } });
		const { host, calls, notices, opened } = actionHost(
			core({
				'terminal.rm': () => {
					throw live;
				},
			}),
		);
		expect(await new HcActions(host, scopeOf({}, [terminal({})])).switchControlledView('t20', 'hc-local', 'tui')).toBeNull();
		expect(calls.some((call) => call.method === 'terminal.run')).toBe(false);
		expect(notices[0]).toContain('did not remove');
		expect(notices[0]).toContain(SESSION);
		expect(opened).toEqual([]);
	});

	it('opens the TUI only once the tabs are on the new address', async () => {
		const order: string[] = [];
		const { host } = actionHost(core());
		const actions = new HcActions(
			{
				...host,
				retargetTerminalLeaves: async () => {
					await Promise.resolve();
					order.push('retargeted');
				},
				openTerminal: () => {
					order.push('opened');
					return Promise.resolve();
				},
			},
			scopeOf({}, [terminal({})]),
		);
		await actions.switchControlledView('t20', 'hc-local', 'tui');
		expect(order).toEqual(['retargeted', 'opened']);
	});
});

describe('stopping a controlled agent from its row', () => {
	it('interrupts through the controller before the kill', async () => {
		const order: string[] = [];
		const { host, calls } = actionHost((method) => {
			order.push(method);
			return null;
		});
		const actions = new HcActions(host, scopeOf({}, [terminal({})]), () => ({
			session: () => null,
			mode: () => null,
			stop: (address) => {
				order.push(`stop ${address}`);
				return Promise.resolve(true);
			},
		}));
		expect(await actions.closePane('t20', 'hc-local')).toBe(true);
		expect(order).toEqual(['stop t20', 'terminal.kill', 'terminal.rm']);
		expect(calls).toHaveLength(2);
	});

	it('kills a TUI face or any other terminal as before', async () => {
		const order: string[] = [];
		const { host } = actionHost((method) => {
			order.push(method);
			return null;
		});
		const tui = terminal({ labels: { [LABEL_STREAM]: SESSION, [LABEL_STREAM_VIEW]: 'tui' } });
		const actions = new HcActions(host, scopeOf({}, [tui]), () => ({
			session: () => null,
			mode: () => null,
			stop: () => {
				order.push('stop');
				return Promise.resolve(true);
			},
		}));
		await actions.closePane('t20', 'hc-local');
		expect(order).toEqual(['terminal.kill', 'terminal.rm']);
	});
});
