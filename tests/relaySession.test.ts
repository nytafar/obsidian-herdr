/**
 * The phone's session with a relay (spec-relay-v2, sections 3 to 4.7)
 * against a relay in miniature: one socket carrying the event connection and
 * the terminal link as pipes, the early answers behind the handshake, tails,
 * requests, compression, the writer's order, a socket replaced, refreshed or
 * gone dead, and the relay from before protocol 2, which must see exactly
 * what it always saw.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HcProcess } from '../src/hc/connection';
import { MobileConnection } from '../src/mobile/connection';
import { relayIssueLine, relayRetryDelay, terminalRetry, TOO_MANY_RETRY_MS } from '../src/mobile/relayState';
import { MUX_HIGH_WATER, MUX_PIPE_CHUNK, MUX_PONG_MS, MUX_PROBE_AFTER_MS, MUX_REQUESTS_MAX, RelayRequestError, type RelayMux, type RelayTailData } from '../src/relay/mux';
import { RELAY_SUBPROTOCOL, RELAY_SUBPROTOCOL_2, type RelayEarly } from '../src/relay/protocol';
import { RelaySession, type RelaySessionOptions } from '../src/relay/session';
import type { RelayClose } from '../src/relay/socket';
import { newRuntime } from '../src/runtimes';
import { FakeRelay, FakeSocket, pairedKeys, resetSockets, settle, sockets, text, utf8 } from './fixtures/fakeRelay';

const URL = 'wss://oma.example.ts.net:18767/';

interface Watched {
	process: HcProcess;
	out: string[];
	exits: { code: number | null; signal: string | null; error?: Error }[];
	closes: RelayClose[];
}

function start(options: Partial<RelaySessionOptions> & { legacy?: boolean } = {}) {
	const { legacy, ...rest } = options;
	resetSockets({ legacy });
	const { relayKey, keys } = pairedKeys();
	const hellos: string[] = [];
	const session = new RelaySession({ url: URL, keys, WebSocketImpl: FakeSocket, onHello: (hello) => hellos.push(hello.relay), ...rest });
	const muxes: RelayMux[] = [];
	session.onMux((mux) => muxes.push(mux));
	const spawn = (primary: boolean): Watched => {
		const watched: Watched = { process: null as unknown as HcProcess, out: [], exits: [], closes: [] };
		watched.process = session.spawn(primary, (close) => watched.closes.push(close));
		watched.process.onStdout((chunk) => watched.out.push(text(chunk)));
		watched.process.onExit((exit) => watched.exits.push(exit));
		return watched;
	};
	const relay = (index = 0): FakeRelay => {
		const socket = sockets[index];
		if (!socket) throw new Error(`no socket ${index}`);
		return new FakeRelay(socket, relayKey);
	};
	return { session, spawn, relay, muxes, hellos };
}

afterEach(() => {
	vi.useRealTimers();
});

describe('one socket for the phone (protocol 2)', () => {
	it('offers protocol 2 before protocol 1, and the event connection and the terminal link share the socket as pipes', async () => {
		const { session, spawn, relay, hellos } = start();
		const events = spawn(true);
		events.process.write(utf8('{"method":"hello"}\n'));
		expect(sockets).toHaveLength(1);
		expect(sockets[0]?.offered).toEqual([RELAY_SUBPROTOCOL_2, RELAY_SUBPROTOCOL]);

		const host = relay().answer();
		expect(hellos).toEqual(['1.1.0']);
		expect(session.protocol).toBe(2);
		// The first flight: the pipe, and what was written before the handshake, in order.
		expect(host.said()).toEqual(['pipe.open {"pipe":1}', 'pipe 1: {"method":"hello"}\n']);

		const terminals = spawn(false);
		terminals.process.write(utf8('attach'));
		expect(sockets).toHaveLength(1);
		expect(host.said()).toEqual(['pipe.open {"pipe":2}', 'pipe 2: attach']);

		host.control({ t: 'pipe.opened', pipe: 1 });
		host.pipe(1, 'events');
		host.pipe(2, 'screen');
		host.pipe(1, ' more');
		expect(events.out).toEqual(['events', ' more']);
		expect(terminals.out).toEqual(['screen']);
		await settle();
		expect(events.exits).toEqual([]);
	});

	it('a tab asked for before the handshake waits for the socket when the relay is expected to speak protocol 2', () => {
		const { spawn, relay } = start({ expect: 2 });
		const terminals = spawn(false);
		terminals.process.write(utf8('attach'));
		const events = spawn(true);
		events.process.write(utf8('hello'));
		expect(sockets).toHaveLength(1);
		const host = relay().answer();
		expect(host.said()).toEqual(['pipe.open {"pipe":1}', 'pipe 1: attach', 'pipe.open {"pipe":2}', 'pipe 2: hello']);
	});

	it('hc exiting ends its pipe and leaves the socket up; the next process opens a pipe with no dial', async () => {
		const { spawn, relay } = start();
		const events = spawn(true);
		const host = relay().answer();
		const terminals = spawn(false);
		host.read();
		host.control({ t: 'pipe.closed', pipe: 1, code: 4010, reason: 'hc exited' });
		expect(events.exits).toEqual([{ code: 4010, signal: null }]);
		expect(events.closes).toEqual([{ code: 4010, kind: 'hc-exited', reason: 'hc exited', byUs: false, opened: true, handshaken: true }]);
		expect(terminals.exits).toEqual([]);

		const again = spawn(true);
		again.process.write(utf8('hello'));
		expect(sockets).toHaveLength(1);
		expect(host.said()).toEqual(['pipe.open {"pipe":1}', 'pipe 1: hello']);
		await settle();
		expect(again.exits).toEqual([]);
	});

	it('a process ended by its holder closes its pipe, and its number waits for the relay before it is used again', async () => {
		const { spawn, relay } = start();
		const events = spawn(true);
		const host = relay().answer();
		const first = spawn(false);
		first.process.write(utf8('bye'));
		first.process.end();
		await settle();
		expect(first.exits).toEqual([{ code: 0, signal: null }]);
		expect(first.closes[0]).toMatchObject({ kind: 'normal', byUs: true });
		expect(host.said()).toEqual(['pipe.open {"pipe":1}', 'pipe.open {"pipe":2}', 'pipe 2: bye', 'pipe.close {"pipe":2}']);

		// Late bytes of the closed pipe reach nobody, least of all its successor.
		const second = spawn(false);
		expect(host.said()).toEqual(['pipe.open {"pipe":3}']);
		host.pipe(2, 'late');
		expect(second.out).toEqual([]);
		host.control({ t: 'pipe.closed', pipe: 2, code: 1000 });
		const third = spawn(false);
		expect(host.said()).toEqual(['pipe.open {"pipe":2}']);
		expect(third.exits).toEqual([]);
		expect(events.exits).toEqual([]);
	});

	it('a fifth process on a socket of four pipes is refused as one too many, without a dial', async () => {
		const { spawn, relay } = start();
		spawn(true);
		const host = relay().answer();
		spawn(false);
		spawn(false);
		spawn(false);
		const fifth = spawn(false);
		await settle();
		expect(fifth.exits).toEqual([{ code: 4029, signal: null }]);
		expect(fifth.closes[0]).toMatchObject({ kind: 'too-many', byUs: false });
		expect(sockets).toHaveLength(1);
		expect(host.said().filter((line) => line.startsWith('pipe.open'))).toHaveLength(4);
	});

	it('a close of the socket ends every pipe with it, and the next process dials again', async () => {
		const { spawn, relay } = start();
		const events = spawn(true);
		const host = relay().answer();
		const terminals = spawn(false);
		host.close(4020, 'relay shutting down');
		for (const watched of [events, terminals]) {
			expect(watched.exits).toEqual([{ code: 4020, signal: null }]);
			expect(watched.closes[0]).toMatchObject({ code: 4020, kind: 'shutting-down', byUs: false });
		}
		spawn(true);
		expect(sockets).toHaveLength(2);
	});

	it('ends the session with 4400 on a message that is not protocol 2', () => {
		const { spawn, relay } = start();
		const events = spawn(true);
		const host = relay().answer();
		host.say(Uint8Array.of(0x7f, 1, 2));
		expect(sockets[0]?.closes.at(-1)?.code).toBe(4400);
		expect(events.exits[0]?.code).toBe(4400);
		expect(events.closes[0]).toMatchObject({ kind: 'protocol-error' });
	});

	it('sends a first message even when nothing waits for a pipe, so the relay takes the socket for the phone’s', () => {
		const { session, spawn, relay } = start();
		spawn(true);
		const host = relay().answer();
		host.read();
		session.refresh();
		const next = relay(1).answer();
		expect(next.said()).toEqual(['ping {"n":1}']);
	});
});

describe('what comes with the handshake', () => {
	const early: RelayEarly = {
		calls: [
			{ id: 'l', method: 'terminal.list', params: { all: true } },
			{ id: 'd', method: 'doc.get', params: { name: 'herdr-app' } },
		],
		tails: [{ id: 1, path: '/home/me/.claude/projects/x/abc.jsonl', epoch: 'p3Kq', offset: 100, window: 262144 }],
	};

	it('message 1 carries the clock, the capabilities and the early block; the answers arrive behind message 2', async () => {
		let now = 1_796_341_200_000;
		const { spawn, relay, muxes } = start({ early: () => early, now: () => now++ });
		spawn(true);
		const host = relay();
		host.socket.emit('open');
		host.answer();
		expect(host.hello).toMatchObject({ device: 'Pixel', mode: 'session', caps: ['pipes', 'call', 'codex', 'early', 'tail', 'z.deflate-raw'], early });
		expect(host.hello?.ts).toBeGreaterThanOrEqual(1_796_341_200_000);

		const mux = muxes[0]!;
		expect(mux.hello.early).toBe('ok');
		// Before anyone has asked for them: the answers wait.
		host.control({ t: 'call.result', id: 'l' }, utf8('{"terminals":[{"address":"t1"}]}'), { deflate: true });
		host.control({ t: 'tail.data', id: 1, epoch: 'p3Kq', start: 100, end: 108, line: 4, eof: true }, utf8('{"a":1}\n'));
		host.control({ t: 'call.error', id: 'd', kind: 'core', message: 'no such document' });
		await settle();
		await expect(mux.earlyCall('l')).resolves.toEqual({ terminals: [{ address: 't1' }] });
		await expect(mux.earlyCall('d')).rejects.toMatchObject({ kind: 'core', message: 'no such document' });
		expect(mux.earlyCall('nope')).toBeUndefined();

		const got: [RelayTailData, string][] = [];
		const tail = mux.adoptTail(1, { onData: (data, bytes) => got.push([data, text(bytes)]), onError: () => undefined });
		expect(tail?.id).toBe(1);
		expect(got).toHaveLength(1);
		expect(got[0]?.[0]).toMatchObject({ epoch: 'p3Kq', start: 100, end: 108, line: 4, restart: false, cont: false, eof: true, partial: false });
		expect(got[0]?.[1]).toBe('{"a":1}\n');
		// Live from here: what is appended is pushed.
		host.control({ t: 'tail.data', id: 1, epoch: 'p3Kq', start: 108, end: 116, line: 5, eof: true }, utf8('{"b":2}\n'));
		expect(got).toHaveLength(2);
		// Adopted once.
		expect(mux.adoptTail(1, { onData: () => undefined, onError: () => undefined })).toBeNull();
	});

	it('a stale ts runs nothing: the calls and tails are asked again in the first flight, and the clock moves past the relay’s', async () => {
		const stored = { value: 0 };
		const { spawn, relay, muxes } = start({
			early: () => early,
			now: () => 1000,
			ts: { get: () => stored.value, set: (value) => (stored.value = value) },
		});
		spawn(true);
		const host = relay();
		host.socket.emit('open');
		const sent = stored.value;
		expect(sent).toBeGreaterThanOrEqual(1000);
		host.answer({ early: 'stale', ts: 9_000_000_000_000 });
		expect(host.hello?.ts).toBe(sent);
		expect(stored.value).toBe(9_000_000_000_000);
		expect(host.said()).toEqual([
			'pipe.open {"pipe":1}',
			'call {"id":"l","method":"terminal.list","params":{"all":true}}',
			'call {"id":"d","method":"doc.get","params":{"name":"herdr-app"}}',
			'tail.open {"id":1,"path":"/home/me/.claude/projects/x/abc.jsonl","epoch":"p3Kq","offset":100,"window":262144}',
		]);
		host.control({ t: 'call.result', id: 'l' }, utf8('{"terminals":[]}'));
		await expect(muxes[0]!.earlyCall('l')).resolves.toEqual({ terminals: [] });

		// The next dial's ts is past where the relay said its counter is.
		host.close(1006);
		spawn(true);
		relay(1).socket.emit('open');
		expect(stored.value).toBeGreaterThan(9_000_000_000_000);
	});

	it('a relay without `call` that did not run the block fails the early calls, so the list comes through the pipe as before', async () => {
		const { spawn, relay, muxes } = start({ early: () => ({ calls: early.calls }) });
		spawn(true);
		relay().answer({ early: 'off', caps: ['pipes'] });
		await expect(muxes[0]!.earlyCall('l')).rejects.toMatchObject({ kind: 'off' });
	});

	it('an early tail nobody adopts is closed after a while', () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		const { spawn, relay } = start({ early: () => ({ tails: early.tails }) });
		spawn(true);
		const host = relay().answer();
		host.read();
		vi.advanceTimersByTime(15_000);
		expect(host.said()).toContain('tail.close {"id":1}');
	});
});

describe('tails, calls and requests on the control channel', () => {
	function up() {
		const started = start();
		started.spawn(true);
		const host = started.relay().answer();
		host.read();
		return { ...started, host, mux: started.muxes[0]! };
	}

	it('follows a file: open, data as it comes, a partial line, pause, resume, close', () => {
		const { host, mux } = up();
		const got: string[] = [];
		const errors: string[] = [];
		const tail = mux.openTail(
			{ path: '/p/a.jsonl', window: 4096, partial: true },
			{
				onData: (data, bytes) => got.push(`${data.restart ? 'restart ' : ''}${data.partial ? 'partial ' : ''}${data.start}-${data.end} @${data.line} ${text(bytes)}`),
				onError: (kind) => errors.push(kind),
			},
		);
		expect(host.said()).toEqual([`tail.open {"path":"/p/a.jsonl","window":4096,"partial":true,"id":${tail.id}}`]);
		host.control({ t: 'tail.data', id: tail.id, epoch: 'e', start: 50, end: 54, line: 7, restart: true, eof: true }, utf8('one\n'));
		host.control({ t: 'tail.data', id: tail.id, epoch: 'e', start: 54, end: 56, line: 8, eof: true, partial: true }, utf8('tw'));
		expect(got).toEqual(['restart 50-54 @7 one\n', 'partial 54-56 @8 tw']);
		tail.pause();
		tail.resume();
		tail.close();
		expect(host.said()).toEqual([`tail.pause {"id":${tail.id}}`, `tail.resume {"id":${tail.id}}`, `tail.close {"id":${tail.id}}`]);
		// Nothing more is delivered for a closed tail.
		host.control({ t: 'tail.data', id: tail.id, epoch: 'e', start: 56, end: 60, line: 9, eof: true }, utf8('late'));
		expect(got).toHaveLength(2);
		expect(errors).toEqual([]);
	});

	it('says once why a tail ended: refused, or the socket went', () => {
		const { host, mux } = up();
		const errors: string[] = [];
		const refused = mux.openTail({ path: '/etc/passwd', window: 4096 }, { onData: () => undefined, onError: (kind) => errors.push(kind) });
		const open = mux.openTail({ path: '/p/a.jsonl', window: 4096 }, { onData: () => undefined, onError: (kind) => errors.push(`open:${kind}`) });
		host.control({ t: 'tail.error', id: refused.id, kind: 'forbidden' });
		host.control({ t: 'tail.error', id: refused.id, kind: 'forbidden' });
		expect(errors).toEqual(['forbidden']);
		host.close(1006);
		expect(errors).toEqual(['forbidden', 'open:closed']);
		expect(open.id).not.toBe(refused.id);
	});

	it('pages back through a file, the page cut into messages that are put together', async () => {
		const { host, mux } = up();
		const tail = mux.openTail({ path: '/p/a.jsonl', window: 4096 }, { onData: () => undefined, onError: () => undefined });
		host.read();
		const page = tail.before(1000, 512);
		const [asked] = host.read();
		expect(asked).toMatchObject({ header: { t: 'tail.before', id: tail.id, before: 1000, bytes: 512 } });
		const rid = asked?.kind === 'control' ? (asked.header.rid as number) : -1;
		host.control({ t: 'tail.before.data', rid, start: 400, end: 700, line: 3, eof: false }, utf8('a'.repeat(300)), { deflate: true });
		host.control({ t: 'tail.before.data', rid, start: 700, end: 1000, line: 9, eof: true }, utf8('b'.repeat(300)));
		const reply = await page;
		expect(reply.header).toMatchObject({ start: 400, end: 1000, line: 3, eof: true });
		expect(text(reply.body)).toBe('a'.repeat(300) + 'b'.repeat(300));
	});

	it('reads a range of a file and lists a folder, and a refusal rejects with the relay’s kind', async () => {
		const { host, mux } = up();
		const range = mux.fileRead('/p/a.jsonl', 10, 5);
		const list = mux.fileList('/p');
		const outside = mux.fileRead('/etc/passwd', 0, 10);
		const asked = host.read().map((message) => (message.kind === 'control' ? message.header : null));
		expect(asked).toMatchObject([
			{ t: 'file.read', path: '/p/a.jsonl', offset: 10, len: 5 },
			{ t: 'file.list', dir: '/p' },
			{ t: 'file.read', path: '/etc/passwd' },
		]);
		host.control({ t: 'file.data', rid: asked[0]!.rid, start: 10, end: 15, eof: true }, utf8('hello'));
		// A long listing comes as one body in parts.
		host.control({ t: 'file.list.data', rid: asked[1]!.rid }, utf8(JSON.stringify([{ name: 'a.jsonl', dir: false, size: 20 }])), { chunk: 10 });
		host.control({ t: 'file.error', rid: asked[2]!.rid, kind: 'forbidden' });
		expect(text(await range)).toBe('hello');
		expect(JSON.parse(text((await list).body))).toEqual([{ name: 'a.jsonl', dir: false, size: 20 }]);
		await expect(outside).rejects.toMatchObject({ name: 'RelayRequestError', kind: 'forbidden' });
	});

	it('makes a read-only core call through the relay', async () => {
		const { host, mux } = up();
		const status = mux.call('server.status');
		const refused = mux.call('terminal.run', { command: 'x' });
		expect(host.said()).toEqual(['call {"id":"c1","method":"server.status","params":{}}', 'call {"id":"c2","method":"terminal.run","params":{"command":"x"}}']);
		host.control({ t: 'call.result', id: 'c1' }, utf8('{"generation":1}'));
		host.control({ t: 'call.error', id: 'c2', kind: 'not_early' });
		await expect(status).resolves.toEqual({ generation: 1 });
		await expect(refused).rejects.toMatchObject({ kind: 'not_early' });
	});

	it('fails what a relay says it does not know, by its id', async () => {
		const { host, mux } = up();
		const range = mux.fileRead('/p/a.jsonl', 0, 1);
		const call = mux.call('server.status');
		const errors: string[] = [];
		const tail = mux.openTail({ path: '/p/a.jsonl', window: 1 }, { onData: () => undefined, onError: (kind) => errors.push(kind) });
		const asked = host.read();
		const rid = asked[0]?.kind === 'control' ? asked[0].header.rid : null;
		host.control({ t: 'unsupported', of: 'file.read', rid });
		host.control({ t: 'unsupported', of: 'call', id: 'c1' });
		host.control({ t: 'unsupported', of: 'tail.open', id: tail.id });
		await expect(range).rejects.toMatchObject({ kind: 'unsupported' });
		await expect(call).rejects.toMatchObject({ kind: 'unsupported' });
		expect(errors).toEqual(['unsupported']);
		// And answers a message of the relay's that this build does not know the same way.
		host.control({ t: 'later.thing', id: 7 });
		expect(host.said()).toEqual(['unsupported {"of":"later.thing","id":7}']);
	});

	it('keeps at most twelve requests out at a time, and every one fails as closed when the socket goes', async () => {
		const { host, mux } = up();
		const all = Array.from({ length: MUX_REQUESTS_MAX + 3 }, (_, i) => mux.fileRead('/p/a.jsonl', i, 1));
		const first = host.read();
		expect(first).toHaveLength(MUX_REQUESTS_MAX);
		const rid = first[0]?.kind === 'control' ? first[0].header.rid : null;
		host.control({ t: 'file.data', rid, start: 0, end: 1, eof: true }, utf8('x'));
		await expect(all[0]).resolves.toEqual(utf8('x'));
		expect(host.read()).toHaveLength(1);
		host.close(1006);
		const rest = await Promise.allSettled(all.slice(1));
		expect(rest.every((result) => result.status === 'rejected' && (result.reason as RelayRequestError).kind === 'closed')).toBe(true);
		await expect(mux.fileRead('/p/a.jsonl', 0, 1)).rejects.toMatchObject({ kind: 'closed' });
	});

	it('answers a ping of the relay’s', () => {
		const { host } = up();
		host.control({ t: 'ping', n: 'abc' });
		expect(host.said()).toEqual(['pong {"n":"abc"}']);
	});
});

describe('compression and order', () => {
	it('offers deflate-raw, inflates bodies, and keeps control messages in the order they came', async () => {
		const { spawn, relay, muxes } = start();
		const events = spawn(true);
		const host = relay().answer();
		expect(host.hello?.caps).toContain('z.deflate-raw');
		const got: string[] = [];
		const tail = muxes[0]!.openTail({ path: '/p/a.jsonl', window: 1 }, { onData: (_data, bytes) => got.push(text(bytes)), onError: () => undefined });
		const big = 'first '.repeat(2000);
		host.control({ t: 'tail.data', id: tail.id, start: 0, end: big.length, line: 0, eof: false }, utf8(big), { deflate: true });
		host.control({ t: 'tail.data', id: tail.id, start: big.length, end: big.length + 6, line: 1, eof: true }, utf8('second'));
		// A pipe never waits behind an inflate.
		host.pipe(1, 'echo');
		expect(events.out).toEqual(['echo']);
		expect(got).toEqual([]);
		// The inflate runs on the platform's stream, which can take longer than
		// a few turns of the loop on a loaded machine.
		await vi.waitFor(() => expect(got).toEqual([big, 'second']), { timeout: 2000, interval: 5 });
	});

	it('with compression off the same bodies arrive plain, a long one in parts', async () => {
		const { spawn, relay, muxes } = start({ early: () => ({ calls: [{ id: 'l', method: 'terminal.list', params: { all: true } }] }) });
		spawn(true);
		const host = relay().answer({ caps: ['pipes', 'early', 'call', 'tail'] });
		const list = JSON.stringify({ terminals: Array.from({ length: 800 }, (_, i) => ({ address: `t${i}`, cwd: '/home/me/project' })) });
		host.control({ t: 'call.result', id: 'l' }, utf8(list), { chunk: 32768 });
		expect(list.length).toBeGreaterThan(32768);
		await expect(muxes[0]!.earlyCall('l')).resolves.toEqual(JSON.parse(list));
	});

	it('a body that does not inflate ends the session with 4400', async () => {
		const { spawn, relay, muxes } = start();
		const events = spawn(true);
		const host = relay().answer();
		const tail = muxes[0]!.openTail({ path: '/p/a.jsonl', window: 1 }, { onData: () => undefined, onError: () => undefined });
		host.say(Uint8Array.of(0x00, 0x01, ...encodeHeader({ t: 'tail.data', id: tail.id, start: 0, end: 9, eof: true }), 0xff, 0xff, 0xff, 0xff, 0xff));
		// The inflate fails on the platform's stream, as late as it succeeds above.
		await vi.waitFor(() => expect(sockets[0]?.closes.at(-1)?.code).toBe(4400), { timeout: 2000, interval: 5 });
		expect(events.closes[0]).toMatchObject({ kind: 'protocol-error' });
	});

	it('keys go out ahead of a bulk request, and nothing more is handed to a socket that is full', () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		const { spawn, relay, muxes } = start();
		const events = spawn(true);
		const host = relay().answer();
		const terminals = spawn(false);
		host.read();
		const socket = sockets[0]!;
		const mux = muxes[0]!;

		// A slow link: the socket still holds what it was given.
		socket.bufferedAmount = MUX_HIGH_WATER + 1;
		void mux.fileRead('/p/big.jsonl', 0, 8 << 20).catch(() => undefined);
		mux.openTail({ path: '/p/a.jsonl', window: 1 }, { onData: () => undefined, onError: () => undefined });
		events.process.write(utf8('E'.repeat(MUX_PIPE_CHUNK * 2 + 10)));
		terminals.process.write(utf8('key'));
		vi.advanceTimersByTime(50);
		expect(host.read()).toEqual([]);

		// Room again: pipes first and in turns of 16 KiB, then the tail, the bulk request last.
		socket.bufferedAmount = 0;
		vi.advanceTimersByTime(50);
		const order = host.read().map((message) => (message.kind === 'pipe' ? `pipe ${message.pipe} ${message.data.length}` : message.header.t));
		expect(order).toEqual([`pipe 1 ${MUX_PIPE_CHUNK}`, 'pipe 2 3', `pipe 1 ${MUX_PIPE_CHUNK}`, 'pipe 1 10', 'tail.open', 'file.read']);
	});

	it('a long transfer from the relay does not hold a pipe’s bytes back', async () => {
		const { spawn, relay, muxes } = start();
		spawn(true);
		const host = relay().answer();
		const terminals = spawn(false);
		host.read();
		const page = muxes[0]!.fileRead('/p/big.jsonl', 0, 200_000);
		const asked = host.read()[0];
		const rid = asked?.kind === 'control' ? asked.header.rid : null;
		const piece = 'x'.repeat(32768);
		for (let i = 0; i < 5; i++) {
			host.control({ t: 'file.data', rid, start: i * 32768, end: (i + 1) * 32768, eof: false }, utf8(piece), { deflate: true });
			host.pipe(2, `echo ${i}`);
			// Each keystroke's echo is there the moment its message is, whatever is still inflating.
			expect(terminals.out).toHaveLength(i + 1);
		}
		host.control({ t: 'file.data', rid, start: 5 * 32768, end: 5 * 32768 + 3, eof: true }, utf8('end'));
		const body = await page;
		expect(body.length).toBe(5 * 32768 + 3);
		expect(text(body.subarray(body.length - 3))).toBe('end');
	});
});

function encodeHeader(header: Record<string, unknown>): number[] {
	const bytes = utf8(JSON.stringify(header));
	return [bytes.length & 0xff, bytes.length >> 8, ...bytes];
}

describe('a socket that is replaced, refreshed or dead', () => {
	it('4030 that this phone did not cause: the pipes end as replaced, and nothing but the event connection dials again', async () => {
		const { session, spawn, relay } = start();
		let replaced = 0;
		session.onReplaced(() => replaced++);
		const events = spawn(true);
		const host = relay().answer();
		const terminals = spawn(false);
		host.close(4030, 'replaced');
		expect(replaced).toBe(1);
		expect(events.closes[0]).toMatchObject({ code: 4030, kind: 'replaced', byUs: false });
		expect(terminals.closes[0]).toMatchObject({ kind: 'replaced' });

		// The policy above: the event connection waits for the person, a tab looks again later.
		expect(relayRetryDelay('replaced', 1000, null)).toBeNull();
		expect(relayIssueLine('replaced', 'oma', true)).toEqual({ text: 'Another connection from this phone took over on oma.', pairAgain: false, reconnect: true });
		expect(terminalRetry('replaced', 'oma')?.delayMs).toBe(TOO_MANY_RETRY_MS);

		const tab = spawn(false);
		await settle();
		expect(sockets).toHaveLength(1);
		expect(tab.closes[0]).toMatchObject({ kind: 'replaced' });
		// "Reconnect": the event connection dials, and tabs follow.
		spawn(true);
		expect(sockets).toHaveLength(2);
	});

	it('refresh dials a new socket beside the old; when it has shaken hands the pipes move to it at once', async () => {
		const { session, spawn, relay, muxes } = start();
		const events = spawn(true);
		const host = relay().answer();
		const terminals = spawn(false);
		host.read();

		session.refresh();
		session.refresh();
		expect(sockets).toHaveLength(2);
		// Until the new one is up, the old one serves.
		host.pipe(1, 'still here');
		expect(events.out).toEqual(['still here']);
		expect(events.exits).toEqual([]);

		const next = relay(1).answer();
		expect(muxes).toHaveLength(2);
		for (const watched of [events, terminals]) {
			expect(watched.closes).toEqual([{ code: null, kind: 'moved', opened: true, handshaken: true, reason: 'moved to a new socket', byUs: false }]);
			expect(watched.exits).toHaveLength(1);
		}
		expect(sockets[0]?.closes).toEqual([{ code: 1000, reason: undefined }]);
		expect(relayRetryDelay('moved', 4000, null)).toBe(0);
		expect(terminalRetry('moved', 'oma')).toEqual({ delayMs: 0, message: 'Reconnecting.' });

		// What rode the old socket asks again and lands on the new one, with no dial.
		next.read();
		const again = spawn(true);
		again.process.write(utf8('hello'));
		expect(sockets).toHaveLength(2);
		expect(next.said()).toEqual(['pipe.open {"pipe":1}', 'pipe 1: hello']);
		// The relay's own 4030 for the old socket, arriving late, changes nothing.
		host.close(4030);
		await settle();
		expect(again.exits).toEqual([]);
	});

	it('a refresh whose dial fails takes the old socket down with it: neither was any good', () => {
		const { session, spawn, relay } = start();
		const events = spawn(true);
		relay().answer();
		session.refresh();
		sockets[1]!.emit('error');
		expect(events.closes[0]).toMatchObject({ kind: 'network', byUs: false });
		expect(events.exits).toHaveLength(1);
		spawn(true);
		expect(sockets).toHaveLength(3);
	});

	it('finds a socket that died without saying so: a ping after two quiet seconds, and no answer in 1.5 s ends it', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		let now = 1_000_000;
		const { session, spawn, relay } = start({ now: () => now });
		const events = spawn(true);
		const host = relay().answer();
		host.read();

		// A live socket: a ping, a pong, and nothing ends.
		now += MUX_PROBE_AFTER_MS;
		vi.advanceTimersByTime(MUX_PROBE_AFTER_MS);
		expect(host.said()).toEqual(['ping {"n":1}']);
		host.control({ t: 'pong', n: 1 });
		await vi.advanceTimersByTimeAsync(MUX_PONG_MS);
		expect(events.exits).toEqual([]);

		// The phone was frozen and the socket is gone, though it does not say so.
		events.process.write(utf8('{"method":"server.status"}'));
		now += MUX_PROBE_AFTER_MS;
		vi.advanceTimersByTime(MUX_PROBE_AFTER_MS);
		expect(host.said()).toEqual(['pipe 1: {"method":"server.status"}', 'ping {"n":2}']);
		now += MUX_PONG_MS;
		await vi.advanceTimersByTimeAsync(MUX_PONG_MS);
		expect(events.closes[0]).toMatchObject({ kind: 'network', reason: 'the relay stopped answering', byUs: false });
		expect(events.exits[0]?.error?.message).toBe('the relay stopped answering');
		expect(session.mux).toBeNull();
		spawn(true);
		expect(sockets).toHaveLength(2);
	});

	it('asks a socket for a sign of life on demand', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		const { session, spawn, relay } = start();
		expect(await session.probe()).toBe(false);
		spawn(true);
		const host = relay().answer();
		const alive = session.probe(500);
		host.pipe(1, 'anything from the relay counts');
		expect(await alive).toBe(true);
		const dead = session.probe(500);
		await vi.advanceTimersByTimeAsync(500);
		expect(await dead).toBe(false);
	});

	it('dispose closes the socket and ends what rode on it as ours', async () => {
		const { session, spawn, relay } = start();
		const events = spawn(true);
		relay().answer();
		session.dispose();
		expect(sockets[0]?.closes).toEqual([{ code: 1000, reason: undefined }]);
		expect(events.closes[0]).toMatchObject({ kind: 'normal', byUs: true });
		expect(events.exits).toEqual([{ code: 0, signal: null }]);
		const after = spawn(true);
		await settle();
		expect(after.exits).toEqual([{ code: 0, signal: null }]);
		expect(sockets).toHaveLength(1);
	});

	it('a process killed while its dial is on its way takes the dial with it', async () => {
		const { spawn } = start();
		const events = spawn(true);
		events.process.write(utf8('hello'));
		events.process.kill();
		expect(sockets[0]?.closes).toEqual([{ code: 1000, reason: undefined }]);
		expect(events.exits).toEqual([{ code: 0, signal: null }]);
		expect(events.closes[0]).toMatchObject({ byUs: true });
		spawn(true);
		expect(sockets).toHaveLength(2);
		await settle();
	});
});

describe('a relay from before protocol 2', () => {
	it('selects protocol 1 on the same dial, and sees exactly what it always saw', async () => {
		const { session, spawn, relay, hellos } = start({ legacy: true, early: () => ({ calls: [{ id: 'l', method: 'terminal.list' }] }) });
		let legacy = 0;
		session.onLegacy(() => legacy++);
		const events = spawn(true);
		events.process.write(utf8('{"method":"hello"}\n'));
		expect(sockets[0]?.offered).toEqual([RELAY_SUBPROTOCOL_2, RELAY_SUBPROTOCOL]);
		const host = relay().answer();
		expect(sockets[0]?.protocol).toBe(RELAY_SUBPROTOCOL);
		// Message 1 is protocol 1's, byte for byte: no clock, no capabilities, nothing early.
		expect(host.hello).toEqual({ device: 'Pixel', client: 'gjetr test', mode: 'session' });
		expect(session.protocol).toBe(1);
		expect(session.mux).toBeNull();
		expect(legacy).toBe(1);
		expect(hellos).toEqual(['1.0.0']);

		// The socket is the process: raw bytes of hc's stream, no type byte, either way.
		events.process.write(utf8('second'));
		expect(host.plain().map(text)).toEqual(['{"method":"hello"}\n', 'second']);
		host.say(utf8('frame one'));
		expect(events.out).toEqual(['frame one']);

		// A tab dials a socket of its own and offers only protocol 1, as before.
		const terminals = spawn(false);
		terminals.process.write(utf8('attach'));
		expect(sockets).toHaveLength(2);
		expect(sockets[1]?.offered).toEqual([RELAY_SUBPROTOCOL]);
		const second = relay(1).answer();
		expect(second.plain().map(text)).toEqual(['attach']);
		expect(hellos).toEqual(['1.0.0', '1.0.0']);

		// Each socket's close is its own process's exit.
		relay(1).close(4029);
		expect(terminals.exits).toEqual([{ code: 4029, signal: null }]);
		expect(terminals.closes[0]).toMatchObject({ code: 4029, kind: 'too-many' });
		expect(events.exits).toEqual([]);
		host.close(4010);
		expect(events.exits).toEqual([{ code: 4010, signal: null }]);
		expect(events.closes[0]).toMatchObject({ code: 4010, kind: 'hc-exited', handshaken: true, byUs: false });

		// The next dial of the event connection offers protocol 2 again: a relay that was updated is found.
		spawn(true);
		expect(sockets[2]?.offered).toEqual([RELAY_SUBPROTOCOL_2, RELAY_SUBPROTOCOL]);
		await settle();
	});

	it('a tab that waited for a socket expected to speak protocol 2 gets one of its own when it does not', () => {
		const { spawn, relay } = start({ legacy: true, expect: 2 });
		const terminals = spawn(false);
		terminals.process.write(utf8('attach'));
		const events = spawn(true);
		events.process.write(utf8('hello'));
		expect(sockets).toHaveLength(1);
		const host = relay().answer();
		// The event connection takes the socket that was dialled; the tab dials.
		expect(host.plain().map(text)).toEqual(['hello']);
		expect(sockets).toHaveLength(2);
		expect(relay(1).answer().plain().map(text)).toEqual(['attach']);
	});

	it('ends and kills as a socket of its own does', () => {
		const { spawn, relay } = start({ legacy: true });
		const events = spawn(true);
		relay().answer();
		events.process.end();
		expect(sockets[0]?.closes).toEqual([{ code: 1000, reason: undefined }]);
		sockets[0]!.emit('close', { code: 1000 });
		expect(events.exits).toEqual([{ code: 0, signal: null }]);
		expect(events.closes[0]).toMatchObject({ kind: 'normal', byUs: true });
	});

	it('dispose closes every socket it handed out, the tab’s own too', () => {
		const { session, spawn, relay } = start({ legacy: true });
		spawn(true);
		relay().answer();
		spawn(false);
		relay(1).answer();
		session.dispose();
		expect(sockets.map((socket) => socket.closes.length)).toEqual([1, 1]);
	});
});

describe('the mobile connection on a relay with protocol 2', () => {
	it('carries the hc client and the terminal link on one socket', async () => {
		resetSockets();
		const { relayKey, keys } = pairedKeys();
		const connection = new MobileConnection({
			runtime: { ...newRuntime('herdr-core', 'ssh', []), id: 'rt-1' },
			url: URL,
			vaultName: 'hvelv',
			onChange: () => undefined,
			relay: { keys, hostLabel: 'oma' },
			relayProtocol: 2,
			WebSocketImpl: FakeSocket,
			timers: { set: (callback, ms) => setTimeout(callback, ms), clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) },
		});
		connection.start();
		// The terminal link's dial, before the handshake: it waits for the phone's socket.
		const link = connection.transport().spawn([], {});
		link.write(utf8('{"method":"hello","params":{"framed":true}}\n'));
		expect(sockets).toHaveLength(1);
		const host = new FakeRelay(sockets[0]!, relayKey).answer();
		const said = host.said();
		expect(said.filter((line) => line.startsWith('pipe.open'))).toEqual(['pipe.open {"pipe":1}', 'pipe.open {"pipe":2}']);
		// The client's hello, with its first requests behind it, in the same flight as the pipe.
		expect(said.find((line) => line.startsWith('pipe 1: '))).toContain('"method":"hello"');
		expect(said).toContain('pipe 2: {"method":"hello","params":{"framed":true}}\n');
		expect(connection.relaySession.mux).not.toBeNull();
		expect(connection.relayHello).toEqual({ relay: '1.1.0', deviceId: 'd_0123456789ab' });
		connection.dispose();
		expect(sockets[0]?.closes.at(-1)).toEqual({ code: 1000, reason: undefined });
		await settle();
	});
});
