/**
 * The desktop's herdr-core actions over a mobile connection
 * (`mobileActionHost` in `src/mobile/agentMenus.ts`): start in a folder on
 * the host and open it in the session tab, pin with the shared label, and
 * terminate with the tab closed after it.
 */
import { describe, expect, it, vi } from 'vitest';
import { agentLaunchLine, HcActions, windowsAgentArgv } from '../src/hc/actions';
import { HcScope } from '../src/hc/scope';
import type { MobileConnection } from '../src/mobile/connection';
import { mobileActionHost, mobileSettings } from '../src/mobile/agentMenus';
import { controlledAccessFor } from '../src/mobile/nativeSurface';
import { HcError } from '../src/hc/connection';
import type { RuntimeConfig } from '../src/runtimes';

const VAULT = '/home/lasse/hvelv';

/** What the core answers the phone's ask of its OS with (`echo %OS%`, as desktop asks over SSH). */
const OS_ASK = 'echo %OS%';

function rig(remoteVaultPath = VAULT, records: Record<string, unknown>[] = [], options: { windows?: boolean; transcripts?: string[] } = {}) {
	const runtime: RuntimeConfig = {
		id: 'oma',
		name: 'oma',
		kind: 'herdr-core',
		target: 'ssh',
		host: 'oma',
		binary: '',
		socketPath: '',
		remoteVaultPath,
		workspace: '',
	};
	const scope = new HcScope({ space: '', vaultPath: VAULT, vaultName: 'hvelv', remoteVaultPath: VAULT });
	scope.setSpaces([]);
	scope.reset(1, records);
	const calls: { method: string; params: Record<string, unknown> }[] = [];
	const client = {
		request: <T,>(method: string, params: unknown): Promise<T> => {
			calls.push({ method, params: params as Record<string, unknown> });
			if (method === 'terminal.run') return Promise.resolve({ address: 't9', state: 'live', labels: {} } as T);
			if (method === 'machine.exec' && (params as { line?: string }).line === OS_ASK) {
				return Promise.resolve({ code: 0, stdout: btoa(options.windows ? 'Windows_NT\r\n' : '%OS%\n') } as T);
			}
			// Where the host files Claude's sessions, and whether one is there.
			if (method === 'machine.exec') return Promise.resolve({ code: 0, stdout: btoa(`${(params as { argv: string[] }).argv[4]}\n/home/lasse/.claude\n`) } as T);
			if (method === 'file.read') {
				const path = (params as { path: string }).path;
				if (options.transcripts?.includes(path)) return Promise.resolve({ text: '{}' } as T);
				return Promise.reject(new HcError('file.read', { code: -32000, message: 'not found', data: { kind: 'not_found' } }));
			}
			return Promise.resolve(null as T);
		},
	};
	const connection = { runtime, scope, client, state: 'connected' } as unknown as MobileConnection;
	const openAgent = vi.fn(() => Promise.resolve());
	const closeTabs = vi.fn();
	const retargetTabs = vi.fn(() => Promise.resolve());
	const notices: string[] = [];
	const host = mobileActionHost(connection, {
		settings: () => mobileSettings({ agentNamePattern: '{folder}', openTerminalAfterStart: false }),
		vaultName: () => 'hvelv',
		notice: (message) => notices.push(message),
		openAgent,
		closeTabs,
		retargetTabs,
	});
	// No native tab has attached the agents: the row menu's own access, as the phone has it then.
	const actions = new HcActions(host, () => scope, () => controlledAccessFor(connection));
	/** The calls that change something, past the reads of the host (its OS, where a transcript is). */
	const acts = () => calls.filter((call) => call.method !== 'machine.exec' && call.method !== 'file.read');
	return { actions, calls, acts, openAgent, closeTabs, retargetTabs, notices };
}

describe('herdr-core actions from a phone', () => {
	it('starts Claude in the folder on the host, and opens it in the session tab whatever desktop’s setting says', async () => {
		const { actions, calls, openAgent } = rig();
		const started = await actions.startAgentHere(`${VAULT}/notes`);
		expect(started).toMatchObject({ paneId: 't9', name: 'notes', kind: 'claude' });
		const run = calls.find((call) => call.method === 'terminal.run')?.params;
		expect(run).toMatchObject({ cwd: `${VAULT}/notes`, name: 'notes', labels: { 'herdr.seen': '0', 'obsidian-herdr.agent': 'claude' } });
		expect(openAgent).toHaveBeenCalledWith('t9', undefined);
	});

	it('refuses to start without a vault path on the host, and says why', async () => {
		const { actions, calls, notices } = rig('');
		expect(await actions.startAgentHere('/somewhere')).toBeNull();
		expect(calls).toEqual([]);
		expect(notices.join('\n')).toContain('no remote vault path');
	});

	it('pins with the shared label', async () => {
		const { actions, calls } = rig();
		await actions.setPinned('t1', true);
		expect(calls).toEqual([{ method: 'terminal.label', params: { terminal: 't1', labels: { 'herdr.pinned': '1' } } }]);
	});

	it('terminates with kill then rm, and closes the agent’s tabs', async () => {
		const { actions, calls, closeTabs } = rig();
		expect(await actions.closePane('t1', 'oma')).toBe(true);
		expect(calls.map((call) => call.method)).toEqual(['terminal.kill', 'terminal.rm']);
		expect(closeTabs).toHaveBeenCalledWith('t1');
	});

	it("runs a controlled agent as its TUI and back, moving this phone's tabs to the new address (ADR-0021)", async () => {
		const session = '11111111-2222-4333-8444-555555555555';
		const controlled = (view: string): Record<string, unknown> => ({
			address: 't1',
			name: 'notes',
			cwd: `${VAULT}/notes`,
			state: 'live',
			labels: { 'gjetr.stream': session, 'gjetr.stream.view': view },
			foreground: { pid: 5, name: 'sh', argv: ['sh'] },
			status: { app: 'claude-code', state: 'idle' },
		});
		const toTui = rig(VAULT, [controlled('stream')]);
		expect(await toTui.actions.switchControlledView('t1', 'oma', 'tui')).toBe('t9');
		expect(toTui.acts().map((call) => call.method)).toEqual(['terminal.kill', 'terminal.rm', 'terminal.run']);
		expect(toTui.acts()[2]?.params.labels).toMatchObject({ 'gjetr.stream': session, 'gjetr.stream.view': 'tui' });
		expect(toTui.retargetTabs).toHaveBeenCalledWith('t1', 't9', 'terminal');
		expect(toTui.openAgent).toHaveBeenCalledWith('t9', 'terminal');

		const back = rig(VAULT, [controlled('tui')]);
		expect(await back.actions.switchControlledView('t1', 'oma', 'stream')).toBe('t9');
		expect(back.acts()[2]?.params.labels).toMatchObject({ 'gjetr.stream': session, 'gjetr.stream.view': 'stream' });
		expect(back.retargetTabs).toHaveBeenCalledWith('t1', 't9', 'native');
		expect(back.openAgent).not.toHaveBeenCalled();
	});

	it('opens a controlled agent with no transcript yet as a TUI on its session, not a resume, before any native tab', async () => {
		const session = '11111111-2222-4333-8444-555555555555';
		const record = {
			address: 't1',
			name: 'notes',
			cwd: `${VAULT}/notes`,
			state: 'live',
			labels: { 'gjetr.stream': session, 'gjetr.stream.view': 'stream' },
			foreground: { pid: 5, name: 'sh', argv: ['sh'] },
			status: { app: 'claude-code', state: 'idle' },
		};
		const fresh = rig(VAULT, [record]);
		expect(await fresh.actions.switchControlledView('t1', 'oma', 'tui')).toBe('t9');
		expect(fresh.calls.find((call) => call.method === 'terminal.run')?.params.line).toBe(
			agentLaunchLine('claude', ['--permission-mode', 'manual', '--session-id', session]),
		);
		const written = rig(VAULT, [record], { transcripts: [`/home/lasse/.claude/projects/-home-lasse-hvelv-notes/${session}.jsonl`] });
		await written.actions.switchControlledView('t1', 'oma', 'tui');
		expect(written.calls.find((call) => call.method === 'terminal.run')?.params.line).toBe(
			agentLaunchLine('claude', ['--permission-mode', 'manual', '--resume', session]),
		);
	});

	it('asks the host whether it runs Windows, and starts there as desktop does', async () => {
		const windows = rig(VAULT, [], { windows: true });
		await windows.actions.startAgentHere(`${VAULT}/notes`);
		const run = windows.calls.find((call) => call.method === 'terminal.run')?.params;
		expect(run?.argv).toEqual(windowsAgentArgv('claude'));
		expect(run?.line).toBeUndefined();
	});
});
