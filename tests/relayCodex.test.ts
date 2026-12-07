/**
 * Codex pipes on the phone (spec-relay-v2, Codex pipes): `RelayMux.openCodex`
 * and the App Server streams over a relay session (`src/relay/codexStreams.ts`),
 * against the relay in miniature.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DuplexEnd } from '../src/codex/duplex';
import { CODEX_RELAY_TOO_OLD, CODEX_RELAY_UNKNOWN, relayCodexStreams } from '../src/relay/codexStreams';
import { RelayCodexError, type RelayMux } from '../src/relay/mux';
import { RelaySession } from '../src/relay/session';
import { FakeRelay, FakeSocket, pairedKeys, resetSockets, settle, sockets, text, utf8 } from './fixtures/fakeRelay';

const URL = 'wss://oma.example.ts.net:18767/';
const BINDING = '7c1d2e3f-4a5b-4c6d-8e9f-a0b1c2d3e4f5';
const CAPS = ['pipes', 'call', 'codex', 'z.deflate-raw'];

function start(legacy = false) {
	resetSockets({ legacy });
	const { relayKey, keys } = pairedKeys();
	const session = new RelaySession({ url: URL, keys, WebSocketImpl: FakeSocket });
	const muxes: RelayMux[] = [];
	session.onMux((mux) => muxes.push(mux));
	const relay = (index = 0): FakeRelay => {
		const socket = sockets[index];
		if (!socket) throw new Error(`no socket ${index}`);
		return new FakeRelay(socket, relayKey);
	};
	return { session, relay, muxes };
}

afterEach(() => {
	vi.useRealTimers();
});

describe('a Codex pipe', () => {
	it('names the binding and generation, holds nothing back once open, and carries bytes both ways', async () => {
		const { session, relay } = start();
		const streams = relayCodexStreams(session);
		expect(streams.unavailable()).toBe(CODEX_RELAY_UNKNOWN);
		const changes: (string | null)[] = [];
		streams.onChange?.(() => changes.push(streams.unavailable()));
		session.spawn(true);
		const host = relay().answer({ caps: CAPS });
		expect(streams.unavailable()).toBeNull();
		expect(changes).toEqual([null]);
		// Without an early block the phone lists neither tails nor early answers (0.12.0: pipes only).
		const caps = host.hello?.caps as string[];
		expect(caps.slice(0, 3)).toEqual(['pipes', 'call', 'codex']);
		expect(caps).not.toContain('tail');
		expect(caps).not.toContain('early');
		host.read();

		const opening = streams.open({ bindingId: BINDING, generation: 3 });
		await settle();
		expect(host.said()).toEqual([`codex.open {"binding":"${BINDING}","gen":3,"pipe":2}`]);
		host.control({ t: 'pipe.opened', pipe: 2 });
		const duplex = await opening;
		// What the App Server sends before anyone listens is kept for the first listener.
		host.pipe(2, 'HTTP/1.1 101');
		const got: string[] = [];
		duplex.onData((bytes) => got.push(text(bytes)));
		expect(got).toEqual(['HTTP/1.1 101']);
		duplex.write(utf8('GET / HTTP/1.1\r\n\r\n'));
		expect(host.said()).toEqual(['pipe 2: GET / HTTP/1.1\r\n\r\n']);
		host.pipe(2, 'frame');
		expect(got).toEqual(['HTTP/1.1 101', 'frame']);

		// The App Server closes: the stream ends with the relay's words, once.
		const ends: DuplexEnd[] = [];
		duplex.onEnd((end) => ends.push(end));
		host.control({ t: 'pipe.closed', pipe: 2, code: 4012, reason: 'the App Server closed the connection' });
		await settle();
		expect(ends).toEqual([{ reason: 'the App Server closed the connection' }]);
		const late: DuplexEnd[] = [];
		duplex.onEnd((end) => late.push(end));
		expect(late).toEqual(ends);
		streams.dispose();
	});

	it('a refusal rejects with the relay’s kind, and the pipe number is free again', async () => {
		const { session, relay, muxes } = start();
		session.spawn(true);
		const host = relay().answer({ caps: CAPS });
		host.read();
		const mux = muxes[0]!;
		const opening = mux.openCodex({ bindingId: BINDING, generation: 1 });
		host.control({ t: 'pipe.closed', pipe: 2, code: 4013, kind: 'stale', reason: 'this agent’s App Server is of generation 2' });
		await expect(opening).rejects.toMatchObject({ name: 'RelayCodexError', kind: 'stale', message: 'this agent’s App Server is of generation 2' });
		void mux.openCodex({ bindingId: BINDING, generation: 2 });
		await settle();
		expect(host.said()).toEqual([`codex.open {"binding":"${BINDING}","gen":1,"pipe":2}`, `codex.open {"binding":"${BINDING}","gen":2,"pipe":2}`]);
	});

	it('closing it from the phone says the end at once and closes the pipe', async () => {
		const { session, relay, muxes } = start();
		session.spawn(true);
		const host = relay().answer({ caps: CAPS });
		host.read();
		const opening = muxes[0]!.openCodex({ bindingId: BINDING, generation: 1 });
		host.control({ t: 'pipe.opened', pipe: 2 });
		const duplex = await opening;
		host.read();
		const ends: DuplexEnd[] = [];
		duplex.onEnd((end) => ends.push(end));
		duplex.close();
		expect(ends).toEqual([{ reason: 'closed' }]);
		duplex.write(utf8('after'));
		await settle();
		expect(host.said()).toEqual(['pipe.close {"pipe":2}']);
		expect(ends).toHaveLength(1);
	});

	it('the socket going ends an open stream and fails one being opened', async () => {
		const { session, relay, muxes } = start();
		session.spawn(true);
		const host = relay().answer({ caps: CAPS });
		const mux = muxes[0]!;
		const first = mux.openCodex({ bindingId: BINDING, generation: 1 });
		host.read();
		host.control({ t: 'pipe.opened', pipe: 2 });
		const duplex = await first;
		const ends: DuplexEnd[] = [];
		duplex.onEnd((end) => ends.push(end));
		const second = mux.openCodex({ bindingId: BINDING, generation: 1 });
		host.close(4002, 'device revoked');
		await expect(second).rejects.toBeInstanceOf(RelayCodexError);
		await settle();
		expect(ends).toHaveLength(1);
	});

	it('is not asked of a relay without the capability, nor with a malformed target', async () => {
		const { session, relay, muxes } = start();
		const streams = relayCodexStreams(session);
		session.spawn(true);
		const host = relay().answer({ caps: ['pipes', 'call'] });
		host.read();
		expect(streams.unavailable()).toBe(CODEX_RELAY_TOO_OLD);
		await expect(streams.open({ bindingId: BINDING, generation: 1 })).rejects.toMatchObject({ kind: 'unsupported' });
		await expect(muxes[0]!.openCodex({ bindingId: BINDING, generation: 1 })).rejects.toMatchObject({ kind: 'unsupported' });
		expect(host.said()).toEqual([]);
	});

	it('a relay that speaks protocol 1 offers no managed Codex', async () => {
		const { session, relay } = start(true);
		const streams = relayCodexStreams(session);
		const changes: (string | null)[] = [];
		streams.onChange?.(() => changes.push(streams.unavailable()));
		session.spawn(true);
		relay().answer();
		expect(session.protocol).toBe(1);
		expect(streams.unavailable()).toBe(CODEX_RELAY_TOO_OLD);
		expect(changes).toEqual([CODEX_RELAY_TOO_OLD]);
		await expect(streams.open({ bindingId: BINDING, generation: 1 })).rejects.toMatchObject({ kind: 'unsupported' });
	});

	it('a stream asked for while the socket is down waits for the next one, and gives up after a while', async () => {
		vi.useFakeTimers();
		const { session, relay } = start();
		const streams = relayCodexStreams(session, 1000);
		session.spawn(true);
		const host = relay().answer({ caps: CAPS });
		host.read();
		host.close(1006);
		await vi.advanceTimersByTimeAsync(0);
		// The last handshake said yes, so the offer stands while the phone dials again.
		expect(streams.unavailable()).toBeNull();
		const waiting = streams.open({ bindingId: BINDING, generation: 1 });
		session.spawn(true);
		const next = relay(1).answer({ caps: CAPS });
		await vi.advanceTimersByTimeAsync(0);
		expect(next.said()).toContainEqual(`codex.open {"binding":"${BINDING}","gen":1,"pipe":2}`);
		next.control({ t: 'pipe.opened', pipe: 2 });
		await expect(waiting).resolves.toBeDefined();

		next.close(1006);
		await vi.advanceTimersByTimeAsync(0);
		const nobody = streams.open({ bindingId: BINDING, generation: 1 });
		const check = expect(nobody).rejects.toMatchObject({ kind: 'closed' });
		await vi.advanceTimersByTimeAsync(1000);
		await check;
		streams.dispose();
	});
});
