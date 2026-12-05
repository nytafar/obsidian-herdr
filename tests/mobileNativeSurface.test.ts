/**
 * The native view on mobile (ADR-0012, ADR-0006): the desktop's native
 * surface over a mobile connection's scope and `file.read`, with no runtime
 * kind in between. What is asserted is the mobile part: which watcher,
 * source and models it builds, and when it shows the view or says why not.
 */
import { describe, expect, it, vi } from 'vitest';
import type { App } from 'obsidian';
import { hostEl } from './fixtures/dom';
import { fileLines, RpcError } from './fixtures/fakeHc';
import { MarkdownRenderer } from './fixtures/obsidian';
import { readFileSync } from 'node:fs';
import type { HcTimers } from '../src/hc/client';
import { HcError } from '../src/hc/connection';
import { HcScope } from '../src/hc/scope';
import type { HcEvent } from '../src/hc/streams';
import { NATIVE_NO_CLAUDE_REASON, NATIVE_NO_LABEL_REASON } from '../src/hc/sessionWatcher';
import { SESSION_LABEL_KEY } from '../src/sessionHook/label';
import {
	connectionNative,
	connectionSenders,
	connectionQueues,
	MobileNativeSurface,
	mobilePromptSource,
	NATIVE_HIDDEN_GRACE_MS,
	notWorkingReason,
	unavailableText,
	type ConnectionNative,
	type ConnectionSenders,
	type MobileNativeOptions,
} from '../src/mobile/nativeSurface';
import type { HcClientState } from '../src/hc/client';
import { builtinCatalog } from '../src/agents/claude/commands';
import { agentFormat } from '../src/agents/format';
import { PromptSuggest } from '../src/native/promptSuggest';
import { deviceCommandUsage } from '../src/mobile/device';
import { fakeLocalStorage } from './fixtures/localStorage';
import { deviceQueueStore, RESTORED_IN_FLIGHT } from '../src/mobile/queueStore';

const CWD = '/home/lasse/hvelv/notes';
const PATH_1 = '/home/lasse/.claude/projects/-home-lasse-hvelv-notes/s-1.jsonl';
const PATH_2 = '/home/lasse/.claude/projects/-home-lasse-hvelv-notes/s-2.jsonl';

function label(session: string, pid: number, transcript: string): Record<string, string> {
	return { [SESSION_LABEL_KEY]: JSON.stringify({ v: 1, session, pid, transcript }) };
}

function terminal(address: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		address,
		argv: ['bash'],
		cwd: CWD,
		state: 'live',
		labels: {},
		foreground: { name: 'claude', argv: ['claude'], cwd: CWD, pid: 4242 },
		status: { state: 'idle', app: 'claude-code' },
		reported: true,
		turn: 0,
		title: '',
		...extra,
	};
}

function transcript(prompt: string, answer: string, uuid: string): string {
	return [
		`{"type":"user","message":{"role":"user","content":${JSON.stringify(prompt)}},"uuid":"${uuid}"}`,
		`{"type":"assistant","message":{"id":"m-${uuid}","role":"assistant","content":[{"type":"text","text":${JSON.stringify(answer)}}]},"uuid":"a-${uuid}"}`,
		'',
	].join('\n');
}

/** Timers fired by hand, by their delay. */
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

/** A mobile connection's scope, fed by hand, and a client that answers `file.read` from memory. */
function rig(
	terminals: Record<string, unknown>[],
	files: Map<string, string>,
	answers: Record<string, (params: Record<string, unknown>) => unknown> = {},
) {
	const scope = new HcScope({ space: '', vaultPath: '/home/lasse/hvelv', vaultName: 'hvelv', remoteVaultPath: '/home/lasse/hvelv' });
	scope.setSpaces([]);
	scope.reset(10, terminals);
	let seq = 10;
	const calls: { method: string; params: Record<string, unknown> }[] = [];
	const connectedHandlers = new Set<() => void>();
	const client = {
		state: 'connected' as HcClientState,
		on: (type: string, handler: () => void): (() => void) => {
			if (type !== 'connected') return () => {};
			connectedHandlers.add(handler);
			return () => connectedHandlers.delete(handler);
		},
		emit: (type: string): void => {
			if (type === 'connected') for (const handler of [...connectedHandlers]) handler();
		},
		request: <T,>(method: string, params: unknown): Promise<T> => {
			const record = params as Record<string, unknown>;
			calls.push({ method, params: record });
			const answer = answers[method];
			if (answer) return Promise.resolve(answer(record) as T);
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
	const native = connectionNative({ client, scope }, timers);
	const event = (type: string, address: string, data: unknown): void => {
		const ingested: HcEvent = { seq: ++seq, type, terminal: address, data };
		scope.ingest(ingested);
	};
	const senders = connectionSenders(() => client, native, 'device-relay');
	return { scope, native, senders, event, fire, calls, client };
}

const NO_SENDERS: ConnectionSenders = {
	sender: { send: () => Promise.reject(new Error('no sends here')) },
	keySender: { sendKeys: () => Promise.reject(new Error('no keys here')) },
	screen: () => null,
	catalog: () => ({ catalog: () => [] }),
	sessionSettings: () => null,
	responder: { respond: () => Promise.reject(new Error('no answers here')) },
	contextUsage: () => null,
};

function mount(
	native: ConnectionNative,
	paneId = 't1',
	senders: ConnectionSenders = NO_SENDERS,
	extra: Partial<MobileNativeOptions> = {},
) {
	const { el, host } = hostEl();
	const showTerminal = vi.fn();
	const app = { loadLocalStorage: () => null, saveLocalStorage: () => undefined, workspace: { openLinkText: vi.fn() }, vault: { getConfig: () => false, on: () => ({}), offref: () => {} } } as unknown as App;
	const surface = new MobileNativeSurface({
		app,
		paneId,
		endpointId: 'device-relay',
		native,
		remoteVaultPath: () => '/home/lasse/hvelv',
		cwd: () => CWD,
		sender: senders.sender,
		keySender: senders.keySender,
		screen: () => senders.screen(paneId),
		showTerminal,
		leaf: () => null,
		notify: () => {},
		...extra,
	});
	surface.mount(host);
	return { surface, el, showTerminal };
}

const rendered = (): string => MarkdownRenderer.calls.map((call) => call.markdown).join('\n');

describe('the native view on mobile', () => {
	it('renders the session from the label’s file and follows it as the agent works and rotates', async () => {
		MarkdownRenderer.reset();
		const files = new Map([[PATH_1, transcript('First question', 'First answer.', 'u1')]]);
		const { native, event, fire, calls } = rig([terminal('t1', { labels: label('s-1', 4242, PATH_1) })], files);
		const { surface, el } = mount(native);
		expect(surface.showing).toBe(true);
		await vi.waitFor(() => expect(rendered()).toContain('First answer.'));
		expect(el.textContent).toContain('First question');
		expect(calls.find((call) => call.method === 'file.read')?.params).toMatchObject({ path: PATH_1 });

		// The agent answers again: its status and turn kick a read.
		files.set(PATH_1, `${files.get(PATH_1) ?? ''}${transcript('Second', 'Second answer.', 'u2')}`);
		event('status', 't1', { status: { state: 'done', app: 'claude-code' }, records: {}, reported: true });
		event('turn', 't1', { turn: 1, state: 'done' });
		fire(50);
		await vi.waitFor(() => expect(rendered()).toContain('Second answer.'));

		// /clear: the hook writes the next session, and the view moves to it.
		files.set(PATH_2, transcript('After the clear', 'A clean slate.', 'u3'));
		event('labels', 't1', { labels: label('s-2', 4242, PATH_2) });
		await vi.waitFor(() => expect(el.textContent).toContain('After the clear'));
		expect(el.textContent).not.toContain('First question');
		surface.unmount();
		expect(el.textContent).toBe('');
	});

	it('says why when the terminal carries no session label, and shows the view once Claude labels it', () => {
		const files = new Map([[PATH_1, transcript('Hello', 'Hi.', 'u1')]]);
		const { native, event } = rig([terminal('t1')], files);
		const { surface, el, showTerminal } = mount(native);
		expect(surface.showing).toBe(false);
		expect(el.textContent).toContain(unavailableText(NATIVE_NO_LABEL_REASON));
		expect(unavailableText(NATIVE_NO_LABEL_REASON)).toContain('Claude session hook');
		el.find('herdr-mobile-native-terminal').dispatch('click');
		expect(showTerminal).toHaveBeenCalledOnce();

		event('labels', 't1', { labels: label('s-1', 4242, PATH_1) });
		expect(surface.showing).toBe(true);
		expect(el.textContent).not.toContain(unavailableText(NATIVE_NO_LABEL_REASON));
		surface.unmount();
	});

	it('says so for a terminal that runs no Claude, and goes back to that when Claude exits', () => {
		const { native, event } = rig([terminal('t1', { labels: label('s-1', 4242, PATH_1) })], new Map([[PATH_1, '']]));
		const { surface, el } = mount(native);
		expect(surface.showing).toBe(true);
		event('foreground', 't1', { name: 'bash', argv: ['bash'], cwd: CWD, pid: 100 });
		expect(surface.showing).toBe(false);
		expect(el.textContent).toContain('cannot show this agent');
		surface.unmount();

		const plain = rig([terminal('t2', { foreground: { name: 'bash', argv: ['bash'], cwd: CWD, pid: 7 }, status: null, reported: false })], new Map());
		const other = mount(plain.native, 't2');
		expect(other.el.textContent).toContain(unavailableText(NATIVE_NO_CLAUDE_REASON));
		other.surface.unmount();
	});

	it('sends a prompt from the box with terminal.send', async () => {
		const { native, senders, calls, event } = rig([terminal('t1', { labels: label('s-1', 4242, PATH_1) })], new Map([[PATH_1, '']]));
		const { surface, el } = mount(native, 't1', senders);
		el.find('herdr-native-prompt-input').value = 'Summarise the design';
		el.find('herdr-native-prompt-send').dispatch('click');
		await vi.waitFor(() =>
			expect(calls.filter((call) => call.method === 'terminal.send').map((call) => call.params)).toEqual([
				{ terminal: 't1', text: 'Summarise the design' },
			]),
		);
		await vi.waitFor(() => expect(el.find('herdr-native-prompt-input').value).toBe(''));
		// With no queue given, a prompt typed while Claude works goes at once, as a steer.
		event('status', 't1', { status: { state: 'working', app: 'claude-code' }, records: {}, reported: true });
		el.find('herdr-native-prompt-input').value = 'Also the tests';
		el.find('herdr-native-prompt-send').dispatch('click');
		await vi.waitFor(() => expect(calls.filter((call) => call.method === 'terminal.send')).toHaveLength(2));
		surface.unmount();
	});

	it('queues a prompt typed while Claude works, keeps it on the device, and sends it once the turn ends', async () => {
		const files = new Map([[PATH_1, transcript('Hello', 'Hi.', 'u1')]]);
		const { native, senders, calls, event, client } = rig(
			[terminal('t1', { labels: label('s-1', 4242, PATH_1), status: { state: 'working', app: 'claude-code' } })],
			files,
		);
		const storage = fakeLocalStorage();
		const queues = connectionQueues({ native, sender: senders.sender, client, store: deviceQueueStore(storage, 'device-relay#K'), notify: () => {} });
		const { surface, el } = mount(native, 't1', senders, { queues });
		await vi.waitFor(() => expect(el.find('herdr-native-prompt-send').textContent).toBe('Queue'));
		el.find('herdr-native-prompt-input').value = 'Then the tests';
		el.find('herdr-native-prompt-send').dispatch('click');
		await vi.waitFor(() => expect(el.textContent).toContain('Then the tests'));
		expect(calls.some((call) => call.method === 'terminal.send')).toBe(false);
		// On the device, under the runtime and the pane.
		expect([...storage.store.keys()]).toEqual(['gjetr-prompt-queue:device-relay#K\nt1']);

		event('status', 't1', { status: { state: 'done', app: 'claude-code' }, records: {}, reported: true });
		await vi.waitFor(() =>
			expect(calls.filter((call) => call.method === 'terminal.send').map((call) => call.params)).toEqual([
				{ terminal: 't1', text: 'Then the tests' },
			]),
		);
		await vi.waitFor(() => expect(storage.store.size).toBe(0));
		surface.unmount();
		queues.dispose();
	});

	it('holds a queued row back while the connection is down, and sends it when it is back', async () => {
		const files = new Map([[PATH_1, transcript('Hello', 'Hi.', 'u1')]]);
		const { native, senders, calls, event, client } = rig(
			[terminal('t1', { labels: label('s-1', 4242, PATH_1), status: { state: 'working', app: 'claude-code' } })],
			files,
		);
		const queues = connectionQueues({ native, sender: senders.sender, client, notify: () => {} });
		const queue = queues.queue('device-relay', 't1');
		queue.add('While away');
		client.state = 'reconnecting';
		event('status', 't1', { status: { state: 'done', app: 'claude-code' }, records: {}, reported: true });
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(calls.some((call) => call.method === 'terminal.send')).toBe(false);
		expect(queue.rows.map((row) => [row.text, row.error, row.sending])).toEqual([['While away', null, false]]);

		client.state = 'connected';
		client.emit('connected');
		await vi.waitFor(() => expect(calls.filter((call) => call.method === 'terminal.send')).toHaveLength(1));
		expect(queue.rows).toEqual([]);
		queues.dispose();
	});

	it('brings back a kept queue when the pane is first asked for, a row that was on its way failed', async () => {
		const files = new Map([[PATH_1, transcript('Hello', 'Hi.', 'u1')]]);
		const { native, senders, calls, client } = rig(
			[terminal('t1', { labels: label('s-1', 4242, PATH_1), status: { state: 'working', app: 'claude-code' } })],
			files,
		);
		const storage = fakeLocalStorage({
			'gjetr-prompt-queue:device-relay#K\nt1': JSON.stringify([
				{ text: 'Went out', images: [], error: null, sending: true },
				{ text: 'Waiting', images: [], error: null, sending: false },
			]),
		});
		const queues = connectionQueues({ native, sender: senders.sender, client, store: deviceQueueStore(storage, 'device-relay#K'), notify: () => {} });
		const queue = queues.queue('device-relay', 't1');
		expect(queue.rows.map((row) => [row.text, row.error])).toEqual([
			['Went out', RESTORED_IN_FLIGHT],
			['Waiting', null],
		]);
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(calls.some((call) => call.method === 'terminal.send')).toBe(false);
		queues.dispose();
	});
});

describe('a native tab nobody looks at', () => {
	function presence() {
		let looking = true;
		let changed: () => void = () => {};
		return {
			presence: {
				looking: () => looking,
				watch: (_el: HTMLElement, onChange: () => void) => {
					changed = onChange;
					return () => {
						changed = () => {};
					};
				},
			},
			set: (value: boolean) => {
				looking = value;
				changed();
			},
		};
	}

	it('stops polling its transcript 30 s after it lost its box, and reads at once when it is back', async () => {
		const files = new Map([[PATH_1, transcript('Hello', 'Hi.', 'u1')]]);
		const { native, calls, fire } = rig([terminal('t1', { labels: label('s-1', 4242, PATH_1) })], files);
		const away = manualTimers();
		const look = presence();
		const { surface } = mount(native, 't1', NO_SENDERS, { presence: look.presence, timers: away.timers });
		const reads = (): number => calls.filter((call) => call.method === 'file.read').length;
		await vi.waitFor(() => expect(reads()).toBeGreaterThan(0));

		look.set(false);
		// Within the grace it still follows.
		let before = reads();
		fire(15_000);
		await vi.waitFor(() => expect(reads()).toBeGreaterThan(before));
		away.fire(NATIVE_HIDDEN_GRACE_MS);
		await Promise.resolve();
		before = reads();
		fire(15_000);
		fire(2000);
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(reads()).toBe(before);

		files.set(PATH_1, `${files.get(PATH_1) ?? ''}${transcript('Again', 'Back.', 'u2')}`);
		look.set(true);
		await vi.waitFor(() => expect(reads()).toBeGreaterThan(before));
		// And it polls again.
		before = reads();
		fire(15_000);
		await vi.waitFor(() => expect(reads()).toBeGreaterThan(before));
		surface.unmount();
	});

	it('does not pause a tab looked at again within the grace', async () => {
		const files = new Map([[PATH_1, transcript('Hello', 'Hi.', 'u1')]]);
		const { native, calls, fire } = rig([terminal('t1', { labels: label('s-1', 4242, PATH_1) })], files);
		const away = manualTimers();
		const look = presence();
		const { surface } = mount(native, 't1', NO_SENDERS, { presence: look.presence, timers: away.timers });
		await vi.waitFor(() => expect(calls.some((call) => call.method === 'file.read')).toBe(true));
		look.set(false);
		look.set(true);
		away.fire(NATIVE_HIDDEN_GRACE_MS);
		const before = calls.length;
		fire(15_000);
		await vi.waitFor(() => expect(calls.length).toBeGreaterThan(before));
		surface.unmount();
	});

	it('reads once at once when it is looked at again within the grace, with no poll or event', async () => {
		const files = new Map([[PATH_1, transcript('Hello', 'Hi.', 'u1')]]);
		const { native, calls } = rig([terminal('t1', { labels: label('s-1', 4242, PATH_1) })], files);
		const away = manualTimers();
		const look = presence();
		const { surface } = mount(native, 't1', NO_SENDERS, { presence: look.presence, timers: away.timers });
		const reads = (): number => calls.filter((call) => call.method === 'file.read').length;
		await vi.waitFor(() => expect(reads()).toBeGreaterThan(0));
		await new Promise((resolve) => setTimeout(resolve, 10));
		// Still looked at (a resize, the keyboard): nothing is read.
		let before = reads();
		look.set(true);
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(reads()).toBe(before);
		// Away a few seconds (the app in the background), written meanwhile, and back.
		look.set(false);
		files.set(PATH_1, `${files.get(PATH_1) ?? ''}${transcript('Again', 'Back.', 'u2')}`);
		before = reads();
		look.set(true);
		await vi.waitFor(() => expect(reads()).toBe(before + 1));
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(reads()).toBe(before + 1);
		surface.unmount();
	});
});

describe('Stop and the screen answers on mobile', () => {
	const working = (state: string) => ({ 'terminal.get': () => terminal('t1', { status: { state, app: 'claude-code' } }) });

	it('Stop presses Esc only once the core says Claude is working', async () => {
		const { senders, calls } = rig([terminal('t1', { labels: label('s-1', 4242, PATH_1) })], new Map(), working('working'));
		await senders.sender.interrupt?.('t1');
		expect(calls.filter((call) => call.method === 'terminal.keys').map((call) => call.params)).toEqual([
			{ terminal: 't1', keys: ['esc'] },
		]);
	});

	it('Stop presses nothing on a dialog, where Esc would answer it', async () => {
		const { senders, calls } = rig([terminal('t1', { labels: label('s-1', 4242, PATH_1) })], new Map(), working('blocked'));
		await expect(senders.sender.interrupt?.('t1')).rejects.toThrow(notWorkingReason('blocked'));
		expect(calls.some((call) => call.method === 'terminal.keys')).toBe(false);
	});

	it('shows Stop in the box while Claude works', () => {
		const { native, senders, event } = rig([terminal('t1', { labels: label('s-1', 4242, PATH_1) })], new Map([[PATH_1, '']]));
		const { surface, el } = mount(native, 't1', senders);
		const stop = el.find('herdr-native-prompt-stop');
		expect(stop.hasClass('herdr-is-hidden')).toBe(true);
		event('status', 't1', { status: { state: 'working', app: 'claude-code' }, records: {}, reported: true });
		expect(stop.hasClass('herdr-is-hidden')).toBe(false);
		surface.unmount();
	});

	it('shares one answer driver per agent format, and reads the screen with terminal.read', async () => {
		const screenText = readFileSync(new URL('./fixtures/screens/claude-2.1.318/hc-60-bash-permission.txt', import.meta.url), 'utf8');
		const { senders, calls } = rig([terminal('t1', { labels: label('s-1', 4242, PATH_1) })], new Map(), {
			'terminal.read': () => ({ text: screenText }),
		});
		const first = senders.screen('t1');
		const again = senders.screen('t1');
		expect(first?.answerer).toBe(again?.answerer);
		expect(first?.cwd()).toBe(CWD);
		expect(await first?.screen.read('t1')).toBe(screenText);
		expect(first?.parse(screenText).kind).toBe('permission');
		expect(calls.find((call) => call.method === 'terminal.read')?.params).toEqual({ terminal: 't1', lines: 0 });
	});

	it('draws a blocked agent’s permission card from its screen', async () => {
		const screenText = readFileSync(new URL('./fixtures/screens/claude-2.1.318/hc-60-bash-permission.txt', import.meta.url), 'utf8');
		const blocked = terminal('t1', {
			labels: label('s-1', 4242, PATH_1),
			status: { state: 'blocked', kind: 'permission', app: 'claude-code' },
		});
		const { native, senders, calls } = rig([blocked], new Map([[PATH_1, transcript('Make two files', 'On it.', 'u1')]]), {
			'terminal.read': () => ({ text: screenText }),
		});
		const { surface, el } = mount(native, 't1', senders);
		await vi.waitFor(() => expect(calls.some((call) => call.method === 'terminal.read')).toBe(true));
		await vi.waitFor(() => expect(el.textContent).toContain('touch a-rather-long-file-name-for-wrapping-on-hc.txt'));
		expect(calls.some((call) => call.method === 'terminal.keys')).toBe(false);
		surface.unmount();
	});
});

/** A whole catalogue snapshot with one user command, as the script prints it, base64 as `machine.exec` answers. */
function catalogExec(name: string): { code: number; stdout: string } {
	const fields = [
		'H', '/home/lasse', '/home/lasse/.claude',
		'd', '/home/lasse/.claude/commands', '/home/lasse/.claude/commands',
		'c', '/home/lasse/.claude/commands', `${name}.md`, 'f',
		'B',
		'f', `/home/lasse/.claude/commands/${name}.md`, `/home/lasse/.claude/commands/${name}.md`,
		'R', `/home/lasse/.claude/commands/${name}.md`,
		'T', '1', '---\ndescription: on the host\n---\n',
		'E',
	];
	return { code: 0, stdout: Buffer.from(fields.map((field) => `${field}\0`).join('')).toString('base64') };
}

describe('the prompt box suggestions on mobile', () => {
	it('reads Claude’s `/` catalogue on the host with one machine.exec from the pane’s cwd', async () => {
		const { senders, calls } = rig([terminal('t1', { labels: label('s-1', 4242, PATH_1) })], new Map(), {
			'machine.exec': () => catalogExec('host-only'),
		});
		const entries = await senders.catalog('claude').catalog(CWD);
		expect(entries.find((entry) => entry.name === 'host-only')).toMatchObject({ description: 'on the host' });
		expect(entries.some((entry) => entry.scope === 'builtin')).toBe(true);
		const exec = calls.filter((call) => call.method === 'machine.exec');
		expect(exec).toHaveLength(1);
		expect((exec[0]?.params.argv as string[]).at(-1)).toBe(CWD);
	});

	it('offers the built-ins while the connection is down, and remembers nothing from then', async () => {
		const calls: string[] = [];
		const client = {
			state: 'reconnecting' as HcClientState,
			request: <T,>(method: string): Promise<T> => {
				calls.push(method);
				return Promise.resolve(catalogExec('host-only') as T);
			},
		};
		const scope = new HcScope({ space: '', vaultPath: '/v', vaultName: 'v', remoteVaultPath: '/v' });
		const native = connectionNative({ client, scope }, manualTimers().timers);
		const senders = connectionSenders(() => client, native, 'device-relay');
		expect(senders.catalog('claude').catalog(CWD)).toEqual(builtinCatalog());
		expect(calls).toEqual([]);
		client.state = 'connected';
		const entries = await senders.catalog('claude').catalog(CWD);
		expect(entries.some((entry) => entry.name === 'host-only')).toBe(true);
	});

	it('gives another agent its own built-ins, never a read on the host', () => {
		const { senders, calls } = rig([], new Map());
		expect(senders.catalog('agent').catalog(CWD)).toEqual(agentFormat('agent')?.commands.builtin() ?? []);
		expect(calls).toEqual([]);
	});

	it('mentions the host’s copy of a file and counts picks on this device', () => {
		const { native, senders } = rig([terminal('t1', { labels: label('s-1', 4242, PATH_1) })], new Map());
		const device = fakeLocalStorage();
		const app = device as unknown as App;
		const source = mobilePromptSource({
			app,
			paneId: 't1',
			native,
			senders,
			cwd: () => CWD,
			remoteVaultPath: () => '/home/lasse/hvelv',
		});
		expect(source.vaultPath()).toBe('/home/lasse/hvelv');
		expect(source.cwd()).toBe(CWD);
		expect(source.paneId?.()).toBe('t1');
		expect(source.format?.()?.agent).toBe('claude');
		expect(source.catalog?.('claude')).toBe(senders.catalog('claude'));
		expect(source.usage?.()).toEqual({});
		source.onCommandUsed?.('review');
		source.onCommandUsed?.('review');
		expect(source.usage?.()).toEqual({ review: 2 });
		expect(deviceCommandUsage(app)).toEqual({ review: 2 });
	});

	it('attaches the popover to the prompt box, and closes it with the box', () => {
		const { native, senders } = rig([terminal('t1', { labels: label('s-1', 4242, PATH_1) })], new Map([[PATH_1, '']]));
		const close = vi.spyOn(PromptSuggest.prototype, 'close');
		const { surface } = mount(native, 't1', senders, {
			prompt: { cwd: () => CWD, vaultPath: () => '/home/lasse/hvelv' },
		});
		expect(close).not.toHaveBeenCalled();
		surface.unmount();
		expect(close).toHaveBeenCalled();
		close.mockRestore();
	});
});

describe('the session bar’s pickers on mobile', () => {
	it('drive Claude’s own pickers on its screen: one sender per format, every setting, the mode read off the footer', async () => {
		const footer = readFileSync(new URL('./fixtures/screens/claude-2.1.318/hc-60-footer-plan.txt', import.meta.url), 'utf8');
		const { senders, calls } = rig([terminal('t1', { labels: label('s-1', 4242, PATH_1) })], new Map(), {
			'terminal.read': () => ({ text: footer }),
		});
		const settings = senders.sessionSettings('t1');
		expect(settings).not.toBeNull();
		expect(senders.sessionSettings('t1')).toBe(settings);
		expect(settings?.settings).toEqual(['model', 'effort', 'mode']);
		expect(settings?.scopes).toEqual(['session', 'default']);
		expect(await settings?.readMode?.('t1')).toBe('plan');
		expect(calls.some((call) => call.method === 'terminal.read')).toBe(true);
		expect(calls.some((call) => call.method === 'terminal.send' || call.method === 'terminal.keys')).toBe(false);
	});

	it('enable the bar’s picker buttons once the surface is given them', () => {
		const { native, senders } = rig([terminal('t1', { labels: label('s-1', 4242, PATH_1) })], new Map([[PATH_1, '']]));
		const without = mount(native, 't1', senders);
		const disabledWithout = without.el.find('herdr-native-session-model').disabled;
		without.surface.unmount();
		const withPickers = mount(native, 't1', senders, { sessionSettings: () => senders.sessionSettings('t1') });
		expect(disabledWithout).toBe(true);
		expect(withPickers.el.find('herdr-native-session-model').disabled).toBe(false);
		withPickers.surface.unmount();
	});
});

describe('the session tab’s conversation moves on mobile', () => {
	it('offers find, the turns and the prompt box only while the view is up', () => {
		const { native, event } = rig([terminal('t1')], new Map([[PATH_1, transcript('Hello', 'Hi.', 'u1')]]));
		const { surface } = mount(native);
		expect(surface.conversation()).toBeNull();
		event('labels', 't1', { labels: label('s-1', 4242, PATH_1) });
		const moves = surface.conversation();
		expect(moves).not.toBeNull();
		expect(moves?.canFocusPrompt()).toBe(true);
		expect(() => moves?.stepTurn(1)).not.toThrow();
		surface.unmount();
		expect(surface.conversation()).toBeNull();
	});
});

describe('the prompt box look on a phone', () => {
	it('is the rounded card until the device picks another of the four styles', async () => {
		const { mobilePromptStyle } = await import('../src/mobile/nativeSurface');
		const store = new Map<string, unknown>();
		const app = {
			loadLocalStorage: (key: string) => store.get(key) ?? null,
			saveLocalStorage: (key: string, value: unknown) => store.set(key, value),
		} as unknown as import('obsidian').App;
		expect(mobilePromptStyle(app)).toBe('rounded');
		for (const style of ['divided', 'joined', 'floating'] as const) {
			store.set('gjetr-prompt-style', style);
			expect(mobilePromptStyle(app)).toBe(style);
		}
		store.set('gjetr-prompt-style', 'something else');
		expect(mobilePromptStyle(app)).toBe('rounded');
	});

	it('reads the context by style, as on the desktop, unless the readout setting says one form', async () => {
		const { mobileComposerLook } = await import('../src/mobile/nativeSurface');
		expect(mobileComposerLook('rounded', 'auto')).toEqual({ boxStyle: 'rounded', readout: 'gauge' });
		expect(mobileComposerLook('floating', 'auto')).toEqual({ boxStyle: 'floating', readout: 'gauge' });
		expect(mobileComposerLook('divided', 'auto')).toEqual({ boxStyle: 'divided', readout: 'detail' });
		expect(mobileComposerLook('joined', 'auto')).toEqual({ boxStyle: 'joined', readout: 'detail' });
		expect(mobileComposerLook('rounded', 'detail')).toEqual({ boxStyle: 'rounded', readout: 'detail' });
		expect(mobileComposerLook('divided', 'gauge')).toEqual({ boxStyle: 'divided', readout: 'gauge' });
	});
});
