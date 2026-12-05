/**
 * The agent list's host (plan-deepening step 6): following the scope across
 * replacements, the row effects' refusals off the list's endpoint (issue
 * #54), the endpoint captured at action time (PR #89), resume-then-open
 * (ADR-0007), and settings written from the list's menus.
 */

import { describe, expect, it } from 'vitest';
import { agentListHost } from '../src/views/agentListHost';
import { endpointOf } from '../src/connection';
import { defaultLocalRuntime } from '../src/runtimes';
import { OPEN_GONE_NOTICE, OPEN_TIMEOUT_NOTICE } from '../src/views/rowCache';
import { fakeListDeps, fakeSession, pane } from './fixtures/agentListHost';

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

function setup() {
	const deps = fakeListDeps();
	deps.runtime.live = fakeSession([pane('t1')]);
	const host = agentListHost(deps);
	const here = deps.runtime.endpoint.id;
	return { deps, host, here, ref: { endpointId: here, paneId: 't1' }, elsewhere: { endpointId: 'other', paneId: 't1' } };
}

describe('AgentListHost.subscribe', () => {
	it('draws at once on binding and on every replacement, and on the next frame for events', () => {
		const { deps, host } = setup();
		const seen: string[] = [];
		const off = host.subscribe({ rebound: () => seen.push('rebound'), changed: () => seen.push('changed') });
		expect(seen).toEqual(['rebound']);
		const first = deps.runtime.live;
		first?.emit('changed');
		first?.emit('removed');
		first?.emit('workspaceResolved');
		for (const listener of first?.labelListeners ?? []) listener();
		expect(seen).toEqual(['rebound', 'changed', 'changed', 'changed', 'changed']);

		// A reconnect: the old scope is let go, the new one bound, drawn at once.
		const second = fakeSession([pane('t2')]);
		deps.runtime.live = second;
		deps.runtime.replace();
		expect(seen.at(-1)).toBe('rebound');
		expect(first?.bound()).toBe(0);
		expect(second.bound()).toBe(5);

		off();
		expect(second.bound()).toBe(0);
		expect(deps.runtime.replacedListeners.size).toBe(0);
	});

	it('asks the label cache for a new pane’s tab and for the workspace', () => {
		const { deps, host } = setup();
		host.subscribe({ rebound: () => undefined, changed: () => undefined });
		deps.runtime.live?.emit('added', pane('t3', { tabId: 'tab-9' }));
		expect(deps.runtime.live?.ensured).toEqual([undefined, 'tab-9']);
	});

	it('binds nothing while nothing is published, and still draws', () => {
		const deps = fakeListDeps();
		const seen: string[] = [];
		agentListHost(deps).subscribe({ rebound: () => seen.push('rebound'), changed: () => seen.push('changed') });
		expect(seen).toEqual(['rebound']);
	});
});

describe('AgentListHost.state', () => {
	it('starts no request: it reads, and only the cache while connecting', () => {
		const { deps, host } = setup();
		let reads = 0;
		deps.rowCache = { read: () => (reads++, null) };
		expect(host.state(new Set()).kind).toBe('rows');
		expect(reads).toBe(0);
		deps.runtime.live = null;
		deps.runtime.state = 'connecting';
		expect(host.state(new Set())).toMatchObject({ kind: 'connecting', text: 'Connecting to Local…' });
		expect(reads).toBe(1);
		expect(deps.calls).toEqual([]);
	});
});

describe('AgentListHost.rows', () => {
	it('refuses every effect on a ref from another endpoint', async () => {
		const { deps, host, elsewhere } = setup();
		expect(host.rows.open(elsewhere)).toBe('refused');
		host.rows.focusPane(elsewhere);
		await host.rows.renameAgent(elsewhere, 'x');
		expect(await host.rows.closePane(elsewhere)).toBe(false);
		expect(await host.rows.forgetAgent?.(elsewhere)).toBe(false);
		await host.rows.continueIn?.(elsewhere, 'elsewhere');
		expect(deps.calls).toEqual([]);
	});

	it('resumes a row before opening its tab', async () => {
		const { deps, host, ref } = setup();
		expect(host.rows.open(ref)).toBe('opened');
		await settle();
		expect(deps.calls).toEqual(['resume t1', 'open t1']);
	});

	it('leaves a row painted from the cache to wait for the connection', () => {
		const { deps, host, ref } = setup();
		deps.runtime.live = fakeSession([], null);
		expect(host.rows.open(ref)).toBe('not live');
		expect(deps.calls).toEqual([]);
	});

	it('opens a cached row once live, if the runtime still has it', async () => {
		const { deps, host, ref, here } = setup();
		expect(await host.rows.openWhenLive(ref)).toBe(true);
		expect(deps.calls).toEqual([`ready ${here}`, 'resume t1', 'open t1']);
		expect(await host.rows.openWhenLive({ ...ref, paneId: 'gone' })).toBe(false);
		deps.runtime.ready = false;
		expect(await host.rows.openWhenLive(ref)).toBe(false);
		expect(deps.notices).toEqual([OPEN_GONE_NOTICE, OPEN_TIMEOUT_NOTICE]);
	});

	it('acts on the ref’s endpoint, captured before the switch, for close and forget', async () => {
		const { deps, host, ref, here } = setup();
		const closing = host.rows.closePane(ref);
		// The list switches while the close is in flight.
		deps.runtime.endpoint = endpointOf({ ...defaultLocalRuntime(), id: 'other' });
		expect(await closing).toBe(true);
		deps.runtime.endpoint = endpointOf(defaultLocalRuntime());
		await host.rows.forgetAgent?.(ref);
		await host.rows.continueIn?.(ref, 'elsewhere');
		expect(deps.calls).toEqual([`close t1 on ${here}`, `forget t1 on ${here}`, `continue t1 on ${here} in elsewhere`]);
	});

	it('names the published session as the target, and offers graduation only for resumable rows', () => {
		const { deps, host, here } = setup();
		expect(host.rows.target()).toEqual({ endpointId: here, connection: deps.runtime.live?.session });
		expect(host.rows.pane('t1')?.paneId).toBe('t1');
		expect(host.rows.capabilities?.()).not.toHaveProperty('graduation');
		deps.runtime.can.resumable = true;
		expect(host.rows.capabilities?.()).toHaveProperty('graduation');
	});

	it('pins on the ref’s endpoint', async () => {
		const { deps, host, ref, here } = setup();
		await host.rows.setPinned(ref, true);
		expect(deps.calls).toEqual([`pin t1 on ${here} true`]);
	});
});

describe('AgentListHost toolbar', () => {
	it('starts the default agent, or the one picked, at the vault root', () => {
		const { deps, host } = setup();
		host.startAgent();
		host.startAgent({ agent: 'codex' } as never);
		expect(deps.calls).toEqual(['start /vault', 'start /vault {"agent":"codex"}']);
	});

	it('writes a menu choice, saves it, and repaints every list; the folder button is told too', async () => {
		const { deps, host } = setup();
		await host.changeSettings((settings) => {
			settings.agentListSort = 'alphabetical';
		});
		expect(deps.settingsValue.agentListSort).toBe('alphabetical');
		await host.changeSettings(() => undefined, 'folder-button');
		expect(deps.calls).toEqual(['save', 'refresh lists', 'save', 'refresh folder button', 'refresh lists']);
	});

	it('opens phone access for the active runtime, and switches runtime', () => {
		const { deps, host } = setup();
		host.openPhoneAccess();
		host.switchRuntime('other');
		expect(deps.calls).toEqual([`relay ${deps.settingsValue.activeRuntime}`, 'switch other']);
	});
});
