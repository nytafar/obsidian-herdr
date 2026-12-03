/**
 * A session tab after an app kill (0.11.0, spec-relay-v2 section 7): the
 * turns kept in IndexedDB and the session the tab last saw paint the
 * conversation before the relay answers, dimmed; the first live look
 * confirms them, or replaces them when the file no longer says them.
 */
import { describe, expect, it, vi } from 'vitest';
import type { App } from 'obsidian';
import { hostEl } from './fixtures/dom';
import { fileLines, RpcError } from './fixtures/fakeHc';
import { FakeIndexedDb } from './fixtures/fakeIndexedDb';
import { fakeLocalStorage } from './fixtures/localStorage';
import { MarkdownRenderer } from './fixtures/obsidian';
import type { HcClientState, HcTimers } from '../src/hc/client';
import { HcError } from '../src/hc/connection';
import { HcScope } from '../src/hc/scope';
import { HcTranscriptCache } from '../src/hc/transcriptCache';
import { SESSION_LABEL_KEY } from '../src/sessionHook/label';
import { connectionNative, MobileNativeSurface, type ConnectionNative } from '../src/mobile/nativeSurface';
import { DevicePhoneMemory, seededWatcher } from '../src/mobile/phoneMemory';
import { TabMemory, TAB_SESSIONS_KEY } from '../src/mobile/tabMemory';
import { indexedDbTails, TailStore } from '../src/mobile/tailStore';
import type { SessionWatcher } from '../src/native/sessionWatcher';

const CWD = '/home/lasse/hvelv/notes';
const PATH = '/home/lasse/.claude/projects/-home-lasse-hvelv-notes/s-1.jsonl';
const HOST = 'device-relay#KA';

function transcript(prompt: string, answer: string, uuid: string): string {
	return [
		`{"type":"user","message":{"role":"user","content":${JSON.stringify(prompt)}},"uuid":"${uuid}"}`,
		`{"type":"assistant","message":{"id":"m-${uuid}","role":"assistant","content":[{"type":"text","text":${JSON.stringify(answer)}}]},"uuid":"a-${uuid}"}`,
		'',
	].join('\n');
}

function terminal(address: string): Record<string, unknown> {
	return {
		address,
		argv: ['bash'],
		cwd: CWD,
		state: 'live',
		labels: { [SESSION_LABEL_KEY]: JSON.stringify({ v: 1, session: 's-1', pid: 4242, transcript: PATH }) },
		foreground: { name: 'claude', argv: ['claude'], cwd: CWD, pid: 4242 },
		status: { state: 'idle', app: 'claude-code' },
		reported: true,
		turn: 0,
		title: '',
	};
}

function manualTimers(): { timers: HcTimers; fire: (ms: number) => void } {
	const pending = new Map<number, { callback: () => void; ms: number }>();
	let next = 1;
	return {
		timers: {
			set: (callback, ms) => {
				const id = next++;
				pending.set(id, { callback, ms });
				return id;
			},
			clear: (handle) => {
				pending.delete(handle as number);
			},
		},
		fire: (ms) => {
			for (const [id, entry] of [...pending]) {
				if (entry.ms !== ms) continue;
				pending.delete(id);
				entry.callback();
			}
		},
	};
}

/** Lines of `text` as a tail keeps them. */
const asLines = (text: string): string[] => text.match(/[^\n]*\n/g) ?? [];

/**
 * The first start: a live connection reads the session, the tail store
 * writes it to IndexedDB, and the tab's session is remembered.
 */
async function firstRun(idb: FakeIndexedDb, local: ReturnType<typeof fakeLocalStorage>, text: string): Promise<void> {
	const cache = new HcTranscriptCache();
	const tails = new TailStore({ cache, backend: () => indexedDbTails(idb.asFactory()), enabled: () => true, timers: manualTimers().timers });
	await tails.load();
	cache.record(`device-relay\n${PATH}`, 1, asLines(text), asLines(text)[0] ?? '', asLines(text).length);
	await tails.flush();
	new TabMemory(local).rememberSession(HOST, 't1', { session: 's-1', path: PATH, cwd: CWD });
}

/** The next start, after the app was ended: nothing in memory, the relay not answering yet. */
async function coldStart(idb: FakeIndexedDb, local: ReturnType<typeof fakeLocalStorage>, files: Map<string, string>) {
	const cache = new HcTranscriptCache();
	const tails = new TailStore({ cache, backend: () => indexedDbTails(idb.asFactory()), enabled: () => true, timers: manualTimers().timers });
	const memory = new DevicePhoneMemory(cache, new TabMemory(local), tails);
	const scope = new HcScope({ space: '', vaultPath: '/home/lasse/hvelv', vaultName: 'hvelv', remoteVaultPath: '/home/lasse/hvelv' });
	const client = {
		state: 'connecting' as HcClientState,
		request: <T,>(method: string, params: unknown): Promise<T> => {
			if (client.state !== 'connected') return Promise.reject(new Error('not connected to herdr-core'));
			const record = params as Record<string, unknown>;
			if (method !== 'file.read') return Promise.resolve(null as T);
			try {
				return Promise.resolve(fileLines(files, record) as T);
			} catch (error) {
				const rpc = error as RpcError;
				return Promise.reject(new HcError('file.read', { code: -32000, message: rpc.message, data: { kind: rpc.kind } }));
			}
		},
	};
	const { timers, fire } = manualTimers();
	const native: ConnectionNative = connectionNative({ client, scope }, timers, 'device-relay', {
		cache,
		seeds: memory.seeds(HOST),
	});
	const { el, host } = hostEl();
	const app = { loadLocalStorage: () => null, saveLocalStorage: () => undefined, workspace: { openLinkText: vi.fn() }, vault: { getConfig: () => false, on: () => ({}), offref: () => {} } } as unknown as App;
	const remembered = vi.fn();
	const surface = new MobileNativeSurface({
		app,
		paneId: 't1',
		endpointId: 'device-relay',
		native,
		remoteVaultPath: () => '/home/lasse/hvelv',
		cwd: () => CWD,
		sender: { send: () => Promise.reject(new Error('no')) },
		keySender: { sendKeys: () => Promise.reject(new Error('no')) },
		showTerminal: () => undefined,
		leaf: () => null,
		notify: () => {},
		rememberSession: remembered,
	});
	surface.mount(host);
	// The kept turns are read beside the settings.
	await tails.load();
	/** The relay is up: the core's snapshot, then the spaces. */
	const connect = async (): Promise<void> => {
		client.state = 'connected';
		scope.reset(10, [terminal('t1')]);
		scope.setSpaces([]);
		fire(50);
		await new Promise((resolve) => setTimeout(resolve, 0));
	};
	return { surface, el, host, native, connect, remembered, fire };
}

const stale = (host: HTMLElement): boolean => (host as unknown as { hasClass(cls: string): boolean }).hasClass('herdr-mobile-native-stale');

describe('the open tab after an app kill', () => {
	it('paints the kept turns before the relay answers, dimmed, and the live read confirms them', async () => {
		MarkdownRenderer.reset();
		const idb = new FakeIndexedDb();
		const local = fakeLocalStorage();
		const text = transcript('Kept question', 'Kept answer.', 'u1');
		await firstRun(idb, local, text);
		expect(local.store.get(TAB_SESSIONS_KEY)).toBeDefined();

		const files = new Map([[PATH, text]]);
		const run = await coldStart(idb, local, files);
		await vi.waitFor(() => expect(run.el.textContent).toContain('Kept question'));
		expect(run.surface.showing).toBe(true);
		expect(stale(run.host)).toBe(true);
		// Nothing is remembered from a session that is itself remembered.
		expect(run.remembered).not.toHaveBeenCalled();

		await run.connect();
		await vi.waitFor(() => expect(stale(run.host)).toBe(false));
		expect(run.el.textContent).toContain('Kept question');
		expect(run.remembered).toHaveBeenCalledWith({ session: 's-1', path: PATH, cwd: CWD });
		run.surface.unmount();
	});

	it('replaces kept turns the file no longer says', async () => {
		MarkdownRenderer.reset();
		const idb = new FakeIndexedDb();
		const local = fakeLocalStorage();
		await firstRun(idb, local, transcript('Old question', 'Old answer.', 'u1'));
		// The file was replaced since: another session under the same path.
		const files = new Map([[PATH, transcript('New question', 'New answer.', 'u9')]]);
		const run = await coldStart(idb, local, files);
		await vi.waitFor(() => expect(run.el.textContent).toContain('Old question'));
		await run.connect();
		await vi.waitFor(() => expect(run.el.textContent).toContain('New question'));
		expect(run.el.textContent).not.toContain('Old question');
		expect(stale(run.host)).toBe(false);
		run.surface.unmount();
	});
});

describe('the seeded watcher', () => {
	it('answers from memory until the scope is live, then from the scope alone', () => {
		const scope = new HcScope({ space: '', vaultPath: '/v', vaultName: 'v', remoteVaultPath: '/v' });
		const live = { snapshot: () => null, onMembership: () => () => undefined } as unknown as SessionWatcher;
		let ready = false;
		const seeds = {
			snapshot: (paneId: string) => (ready && paneId === 't1' ? { paneId, cwd: '/v', agentSession: 's', transcriptPath: '/p', agentStatus: 'unknown' as const } : null),
			panes: () => ['t1'],
			onReady: () => () => undefined,
		};
		const heard: string[] = [];
		const watcher = seededWatcher(live, scope, seeds);
		watcher.onMembership((paneId) => heard.push(paneId));
		expect(watcher.snapshot('t1')).toBeNull();
		ready = true;
		expect(watcher.snapshot('t1')?.transcriptPath).toBe('/p');
		expect(watcher.seeded('t1')).toBe(true);
		// Resolved with no snapshot yet: still remembered, so the view does not empty.
		scope.setSpaces([]);
		expect(watcher.seeded('t1')).toBe(true);
		expect(heard).toEqual([]);
		scope.reset(1, []);
		expect(watcher.seeded('t1')).toBe(false);
		expect(watcher.snapshot('t1')).toBeNull();
		expect(heard).toEqual(['t1']);
	});
});
