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
import type { HcTimers } from '../src/hc/client';
import { HcError } from '../src/hc/connection';
import { HcScope } from '../src/hc/scope';
import type { HcEvent } from '../src/hc/streams';
import { NATIVE_NO_CLAUDE_REASON, NATIVE_NO_LABEL_REASON } from '../src/hc/sessionWatcher';
import { SESSION_LABEL_KEY } from '../src/sessionHook/label';
import {
	connectionNative,
	connectionSenders,
	MobileNativeSurface,
	unavailableText,
	type ConnectionNative,
	type ConnectionSenders,
} from '../src/mobile/nativeSurface';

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
function rig(terminals: Record<string, unknown>[], files: Map<string, string>) {
	const scope = new HcScope({ space: '', vaultPath: '/home/lasse/hvelv', vaultName: 'hvelv', remoteVaultPath: '/home/lasse/hvelv' });
	scope.setSpaces([]);
	scope.reset(10, terminals);
	let seq = 10;
	const calls: { method: string; params: Record<string, unknown> }[] = [];
	const client = {
		state: 'connected' as const,
		request: <T,>(method: string, params: unknown): Promise<T> => {
			const record = params as Record<string, unknown>;
			calls.push({ method, params: record });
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
	return { scope, native, senders, event, fire, calls };
}

const NO_SENDERS: ConnectionSenders = {
	sender: { send: () => Promise.reject(new Error('no sends here')) },
	keySender: { sendKeys: () => Promise.reject(new Error('no keys here')) },
};

function mount(native: ConnectionNative, paneId = 't1', senders: ConnectionSenders = NO_SENDERS) {
	const { el, host } = hostEl();
	const showTerminal = vi.fn();
	const app = { workspace: { openLinkText: vi.fn() }, vault: { getConfig: () => false, on: () => ({}), offref: () => {} } } as unknown as App;
	const surface = new MobileNativeSurface({
		app,
		paneId,
		endpointId: 'device-relay',
		native,
		remoteVaultPath: () => '/home/lasse/hvelv',
		cwd: () => CWD,
		sender: senders.sender,
		keySender: senders.keySender,
		showTerminal,
		leaf: () => null,
		notify: () => {},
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

	it('sends a prompt from the box with terminal.send, and steers a running turn the same way', async () => {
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

		// While Claude works, the box still sends: with no queue on mobile the
		// prompt goes at once, and Claude takes it in as a steer.
		event('status', 't1', { status: { state: 'working', app: 'claude-code' }, records: {}, reported: true });
		el.find('herdr-native-prompt-input').value = 'Also the tests';
		el.find('herdr-native-prompt-send').dispatch('click');
		await vi.waitFor(() => expect(calls.filter((call) => call.method === 'terminal.send')).toHaveLength(2));
		surface.unmount();
	});
});
