/**
 * The desktop's herdr-core actions over a mobile connection
 * (`mobileActionHost` in `src/mobile/agentMenus.ts`): start in a folder on
 * the host and open it in the session tab, pin with the shared label, and
 * terminate with the tab closed after it.
 */
import { describe, expect, it, vi } from 'vitest';
import { HcActions } from '../src/hc/actions';
import { HcScope } from '../src/hc/scope';
import type { MobileConnection } from '../src/mobile/connection';
import { mobileActionHost, mobileSettings } from '../src/mobile/agentMenus';
import type { RuntimeConfig } from '../src/runtimes';

const VAULT = '/home/lasse/hvelv';

function rig(remoteVaultPath = VAULT) {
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
	scope.reset(1, []);
	const calls: { method: string; params: Record<string, unknown> }[] = [];
	const client = {
		request: <T,>(method: string, params: unknown): Promise<T> => {
			calls.push({ method, params: params as Record<string, unknown> });
			if (method === 'terminal.run') return Promise.resolve({ address: 't9', state: 'live', labels: {} } as T);
			return Promise.resolve(null as T);
		},
	};
	const connection = { runtime, scope, client, state: 'connected' } as unknown as MobileConnection;
	const openAgent = vi.fn(() => Promise.resolve());
	const closeTabs = vi.fn();
	const notices: string[] = [];
	const host = mobileActionHost(connection, {
		settings: () => mobileSettings({ agentNamePattern: '{folder}', openTerminalAfterStart: false }),
		vaultName: () => 'hvelv',
		notice: (message) => notices.push(message),
		openAgent,
		closeTabs,
	});
	const actions = new HcActions(host, () => scope);
	return { actions, calls, openAgent, closeTabs, notices };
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
});
