/**
 * Marking an agent seen from a phone: the native view on mobile raises the
 * core's `herdr.seen` label to the agent's turn while its tab is in front,
 * as a desktop native view or terminal does (`src/hc/seen.ts`), so a done
 * agent looked at on the phone turns idle everywhere.
 */
import { describe, expect, it, vi } from 'vitest';
import type { App } from 'obsidian';
import { hostEl } from './fixtures/dom';
import { HcScope } from '../src/hc/scope';
import type { HcEvent } from '../src/hc/streams';
import { SESSION_LABEL_KEY } from '../src/sessionHook/label';
import { connectionNative, MobileNativeSurface, type ConnectionNative, type Presence } from '../src/mobile/nativeSurface';

const CWD = '/home/lasse/hvelv/notes';
const PATH = '/home/lasse/.claude/projects/-home-lasse-hvelv-notes/s-1.jsonl';

function doneTerminal(): Record<string, unknown> {
	return {
		address: 't1',
		argv: ['bash'],
		cwd: CWD,
		state: 'live',
		labels: {
			[SESSION_LABEL_KEY]: JSON.stringify({ v: 1, session: 's-1', pid: 4242, transcript: PATH }),
			'herdr.seen': '1',
		},
		foreground: { name: 'claude', argv: ['claude'], cwd: CWD, pid: 4242 },
		status: { state: 'done', app: 'claude-code' },
		reported: true,
		turn: 2,
		title: '',
	};
}

function rig() {
	const scope = new HcScope({ space: '', vaultPath: '/home/lasse/hvelv', vaultName: 'hvelv', remoteVaultPath: '/home/lasse/hvelv' });
	scope.setSpaces([]);
	scope.reset(10, [doneTerminal()]);
	let seq = 10;
	const calls: { method: string; params: Record<string, unknown> }[] = [];
	const client = {
		request: <T,>(method: string, params: unknown): Promise<T> => {
			calls.push({ method, params: params as Record<string, unknown> });
			if (method === 'file.read') return Promise.resolve({ data: '', offset: 0, size: 0, eof: true } as T);
			return Promise.resolve(null as T);
		},
	};
	const timers = { set: () => 0, clear: () => {} };
	const native = connectionNative({ client, scope }, timers);
	const event = (type: string, data: unknown): void => {
		const ingested: HcEvent = { seq: ++seq, type, terminal: 't1', data };
		scope.ingest(ingested);
	};
	const seenWrites = () => calls.filter((call) => call.method === 'terminal.label').map((call) => call.params);
	return { native, event, seenWrites };
}

/** A presence moved by hand: the tab in front or not. */
function presence(initial: boolean) {
	let looking = initial;
	let changed: (() => void) | null = null;
	const value: Presence = {
		looking: () => looking,
		watch: (_container, callback) => {
			changed = callback;
			return () => {
				changed = null;
			};
		},
	};
	return {
		value,
		set(next: boolean): void {
			looking = next;
			changed?.();
		},
		watching: () => changed !== null,
	};
}

function mount(native: ConnectionNative, look: ReturnType<typeof presence>): MobileNativeSurface {
	const { host } = hostEl();
	const app = { loadLocalStorage: () => null, saveLocalStorage: () => undefined, workspace: { openLinkText: vi.fn() }, vault: { getConfig: () => false, on: () => ({}), offref: () => {} } } as unknown as App;
	const surface = new MobileNativeSurface({
		app,
		paneId: 't1',
		endpointId: 'device-relay',
		native,
		remoteVaultPath: () => '/home/lasse/hvelv',
		cwd: () => CWD,
		sender: { send: () => Promise.reject(new Error('no sends here')) },
		keySender: { sendKeys: () => Promise.reject(new Error('no keys here')) },
		showTerminal: vi.fn(),
		leaf: () => null,
		notify: () => {},
		presence: look.value,
	});
	surface.mount(host);
	return surface;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('seen from a phone', () => {
	it('marks a done agent seen when its tab is in front', async () => {
		const { native, seenWrites } = rig();
		const look = presence(true);
		const surface = mount(native, look);
		await vi.waitFor(() => expect(seenWrites()).toEqual([{ terminal: 't1', labels: { 'herdr.seen': '2' } }]));
		surface.unmount();
		expect(look.watching()).toBe(false);
	});

	it('waits while the app is in the background or the tab is behind another', async () => {
		const { native, seenWrites } = rig();
		const look = presence(false);
		const surface = mount(native, look);
		await settle();
		expect(seenWrites()).toEqual([]);
		look.set(true);
		await vi.waitFor(() => expect(seenWrites()).toHaveLength(1));
		surface.unmount();
	});

	it('marks the next turn too while the tab stays in front, and nothing once it is closed', async () => {
		const { native, event, seenWrites } = rig();
		const surface = mount(native, presence(true));
		await vi.waitFor(() => expect(seenWrites()).toHaveLength(1));
		event('turn', { turn: 3, state: 'done' });
		await vi.waitFor(() => expect(seenWrites().at(-1)).toEqual({ terminal: 't1', labels: { 'herdr.seen': '3' } }));
		surface.unmount();
		event('turn', { turn: 4, state: 'done' });
		await settle();
		expect(seenWrites()).toHaveLength(2);
	});

	it('shares nothing without a presence, as before', async () => {
		const { native, seenWrites } = rig();
		const { host } = hostEl();
		const app = { loadLocalStorage: () => null, saveLocalStorage: () => undefined, workspace: {}, vault: { getConfig: () => false, on: () => ({}), offref: () => {} } } as unknown as App;
		const surface = new MobileNativeSurface({
			app,
			paneId: 't1',
			endpointId: 'device-relay',
			native,
			remoteVaultPath: () => '',
			cwd: () => CWD,
			sender: { send: () => Promise.resolve() },
			keySender: { sendKeys: () => Promise.resolve() },
			showTerminal: vi.fn(),
			leaf: () => null,
		});
		surface.mount(host);
		await settle();
		expect(seenWrites()).toEqual([]);
		surface.unmount();
	});
});
