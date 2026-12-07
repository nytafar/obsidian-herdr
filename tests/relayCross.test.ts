/**
 * Go and JS against each other (spec-relay-daemon, section 7): the real
 * `gjetr-relay` binary, built from `relay/`, serving on an ephemeral loopback
 * port with an echoing fake hc (`relay/internal/fakehc/echo`, built too, so
 * it runs on Windows as well) and a temporary `GJETR_RELAY_HOME`; the
 * plugin's own client pairing with it (IKpsk2) from the link `pair --json
 * --wait` prints, a session through the real mobile transport (IK) with the
 * bytes echoed intact, and a revoke from the CLI arriving as 4002.
 *
 * Protocol 2 (spec-relay-v2, section 9): the phone's session
 * (`RelaySession`) against the same relay. Against a relay that speaks only
 * protocol 1 it must fall back and work as before, which is tested whatever
 * relay was built. The tests of protocol 2 itself (pipes on one socket, no
 * tails or file reads offered, replacement with 4030, Codex pipes to a
 * stand-in App Server socket that the fake hc's terminal list names) run
 * when the relay's `/status` lists protocol 2 and are skipped when it does
 * not; `GJETR_RELAY_CROSS_V2=1` makes them mandatory. Codex pipes are not
 * offered on a Windows host, so those tests do not run there.
 *
 * Needs `go`. Skipped without it, unless `GJETR_RELAY_CROSS=1`, which makes
 * it mandatory (CI). On a machine without Go, `GJETR_RELAY_CROSS_BIN` and
 * `GJETR_RELAY_CROSS_HC` name a prebuilt relay and fake hc (cross-compiled
 * for a Windows test machine, say) and nothing is built. Never touches the live relay: its own port, home and
 * control socket, all removed after.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { HcProcess } from '../src/hc/connection';
import { webSocketHcProcess, type HcWebSocketConstructor, type RelayClose } from '../src/hc/webSocketProcess';
import type { ByteDuplex, DuplexEnd } from '../src/codex/duplex';
import { relayCodexStreams } from '../src/relay/codexStreams';
import { RelayCodexError, type RelayMux } from '../src/relay/mux';
import { pairWithRelay, type PairResult } from '../src/relay/pairing';
import { parsePairLinkText, type PairLink } from '../src/relay/protocol';
import { RelaySession } from '../src/relay/session';

const REQUIRED = process.env.GJETR_RELAY_CROSS === '1';
/** The relay under test must speak protocol 2: its tests fail instead of being skipped. */
const REQUIRED_V2 = process.env.GJETR_RELAY_CROSS_V2 === '1';
const PREBUILT = process.env.GJETR_RELAY_CROSS_BIN && process.env.GJETR_RELAY_CROSS_HC
	? { bin: process.env.GJETR_RELAY_CROSS_BIN, hc: process.env.GJETR_RELAY_CROSS_HC }
	: null;
const HAVE_GO = PREBUILT !== null || spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;
if (REQUIRED && !HAVE_GO) throw new Error('GJETR_RELAY_CROSS=1, but go is not on the PATH');

const RELAY_DIR = resolve(fileURLToPath(new URL('../relay', import.meta.url)));
const EXE = process.platform === 'win32' ? '.exe' : '';
const NodeWebSocket = (globalThis as { WebSocket?: unknown }).WebSocket as HcWebSocketConstructor | undefined;

function freePort(): Promise<number> {
	return new Promise((done, fail) => {
		const server = createServer();
		server.once('error', fail);
		server.listen(0, '127.0.0.1', () => {
			const address = server.address();
			const port = typeof address === 'object' && address ? address.port : 0;
			server.close(() => done(port));
		});
	});
}

/** The protocols `GET /status` lists; none when it cannot be read. */
function statusProtocols(port: number): Promise<number[]> {
	return new Promise((done) => {
		const request = get({ host: '127.0.0.1', port, path: '/status' }, (response) => {
			let body = '';
			response.setEncoding('utf8');
			response.on('data', (chunk: string) => (body += chunk));
			response.on('end', () => {
				try {
					const protocols = (JSON.parse(body) as { protocols?: unknown }).protocols;
					done(Array.isArray(protocols) ? protocols.filter((p): p is number => typeof p === 'number') : []);
				} catch {
					done([]);
				}
			});
		});
		request.on('error', () => done([]));
	});
}

/** Whether `GET /status` answers 200 on the loopback port. */
function statusOk(port: number): Promise<boolean> {
	return new Promise((done) => {
		const request = get({ host: '127.0.0.1', port, path: '/status' }, (response) => {
			response.resume();
			done(response.statusCode === 200);
		});
		request.on('error', () => done(false));
	});
}

async function waitFor(check: () => Promise<boolean>, ms: number, what: string): Promise<void> {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		if (await check().catch(() => false)) return;
		await new Promise((r) => setTimeout(r, 50));
	}
	throw new Error(`timed out waiting for ${what}`);
}

const utf8 = (value: string): Uint8Array => new TextEncoder().encode(value);

/** A managed Codex binding, as the plugin makes them (a UUID). */
const BINDING = '7c1d2e3f-4a5b-4c6d-8e9f-a0b1c2d3e4f5';
/** Codex pipes: offered on a Unix host only. */
const CODEX = process.platform !== 'win32';

describe.skipIf(!HAVE_GO && !REQUIRED)('gjetr-relay (Go) against the plugin (JS)', () => {
	let tmp = '';
	let bin = '';
	let env: NodeJS.ProcessEnv = {};
	let daemon: ChildProcess | null = null;
	let logs = '';
	let url = '';
	let sockDir = '';
	/** Whether the relay that was built speaks protocol 2. */
	let speaks2 = false;
	/** The terminal list the fake hc gives the relay's own core connection. */
	let terminalsFile = '';
	/** The managed Codex socket folder, as the relay derives it from its XDG_RUNTIME_DIR. */
	let codexDir = '';
	/** The stand-in App Server: a Unix socket that echoes. */
	let appServer: Server | null = null;
	const appConns: Socket[] = [];
	let appEnded = 0;

	const cli = (args: string[]) => spawnSync(bin, args, { env, encoding: 'utf8', timeout: 20_000 });

	/** Waits until the relay holds no session, so the next test's counts are its own. */
	const idle = (): Promise<void> =>
		waitFor(
			() => {
				const status = cli(['status', '--json']);
				return Promise.resolve(status.status === 0 && (JSON.parse(status.stdout) as { sessions?: number }).sessions === 0);
			},
			10_000,
			'the relay to let the sessions go',
		);

	beforeAll(async () => {
		if (!NodeWebSocket) throw new Error('this Node has no global WebSocket');
		tmp = mkdtempSync(join(tmpdir(), 'gjetr-cross-'));
		bin = PREBUILT?.bin ?? join(tmp, `gjetr-relay${EXE}`);
		const hc = PREBUILT?.hc ?? join(tmp, `hc${EXE}`);
		for (const [out, pkg] of PREBUILT
			? []
			: ([
					[bin, './cmd/gjetr-relay'],
					[hc, './internal/fakehc/echo'],
				] as const)) {
			const build = spawnSync('go', ['build', '-ldflags', '-X main.version=9.9.9-cross', '-o', out, pkg], {
				cwd: RELAY_DIR,
				env: { ...process.env, CGO_ENABLED: '0' },
				encoding: 'utf8',
				timeout: 240_000,
			});
			if (build.status !== 0) throw new Error(`go build ${pkg} failed:\n${build.stderr}`);
		}

		const home = join(tmp, 'home');
		mkdirSync(home, { recursive: true, mode: 0o700 });
		const port = await freePort();
		// A TOML literal string, so a Windows path's backslashes stay as they are.
		writeFileSync(join(home, 'config.toml'), `port = ${port}\nhc_path = '${hc}'\n`, { mode: 0o600 });
		// A short socket path: macOS caps them at 104 bytes. On Windows the
		// control socket is a named pipe named after this path.
		sockDir = mkdtempSync(process.platform === 'win32' ? join(tmpdir(), 'gjx') : '/tmp/gjx');
		// The relay's managed Codex folder is $XDG_RUNTIME_DIR/gjetr/codex: here, under the short folder.
		codexDir = join(sockDir, 'gjetr', 'codex');
		mkdirSync(codexDir, { recursive: true, mode: 0o700 });
		terminalsFile = join(tmp, 'terminals.json');
		writeFileSync(terminalsFile, '[]');
		env = {
			...process.env,
			GJETR_RELAY_HOME: home,
			GJETR_RELAY_SOCKET: join(sockDir, 'c.sock'),
			XDG_RUNTIME_DIR: sockDir,
			GJETR_FAKEHC_TERMINALS: terminalsFile,
		};
		url = `ws://127.0.0.1:${port}/`;

		daemon = spawn(bin, ['serve'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
		daemon.stderr?.on('data', (chunk: Buffer) => {
			logs += chunk.toString();
		});
		await waitFor(() => statusOk(port), 15_000, 'the relay to listen');
		speaks2 = (await statusProtocols(port)).includes(2);
		if (REQUIRED_V2 && !speaks2) throw new Error('GJETR_RELAY_CROSS_V2=1, but the relay built from relay/ does not list protocol 2');
	}, 300_000);

	afterAll(async () => {
		// Wait for it to go: on Windows a running program's file, and its
		// fake hc's, cannot be removed.
		for (const conn of appConns) conn.destroy();
		await new Promise((done) => (appServer ? appServer.close(done) : done(undefined)));
		if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
			const gone = new Promise((done) => daemon?.once('exit', done));
			daemon.kill('SIGTERM');
			await gone;
		}
		const again = { recursive: true, force: true, maxRetries: 20, retryDelay: 100 };
		if (tmp) rmSync(tmp, again);
		if (sockDir) rmSync(sockDir, again);
	});

	let link: PairLink | null = null;
	let paired: PairResult | null = null;

	it('pairs over IKpsk2 from the link pair --json --wait prints', async () => {
		const pair = spawn(bin, ['pair', '--name', 'Pixel', '--url', url, '--runtime', 'rt-1', '--host-label', 'oma', '--wait', '--json'], {
			env,
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		const lines = createInterface({ input: pair.stdout })[Symbol.asyncIterator]();
		const invite = JSON.parse(String((await lines.next()).value)) as { event: string; link: string; url: string };
		expect(invite.event).toBe('invite');
		expect(invite.url).toBe(url);
		link = parsePairLinkText(invite.link);
		expect(link).toMatchObject({ url, deviceName: 'Pixel', runtimeId: 'rt-1', hostLabel: 'oma' });

		paired = await pairWithRelay(link!, { client: 'gjetr cross-test', WebSocketImpl: NodeWebSocket });
		expect(paired.deviceId).toMatch(/^d_[0-9a-f]{12}$/);
		if (!PREBUILT) expect(paired.relayVersion).toBe('9.9.9-cross');

		const second = JSON.parse(String((await lines.next()).value)) as { event: string; device: { id: string; name: string } };
		expect(second.event).toBe('paired');
		expect(second.device).toMatchObject({ id: paired.deviceId, name: 'Pixel' });
		await new Promise((r) => pair.once('close', r));
	}, 30_000);

	it('a spent invite is refused with 4003', async () => {
		await expect(pairWithRelay(link!, { client: 'gjetr cross-test', WebSocketImpl: NodeWebSocket })).rejects.toMatchObject({
			kind: 'invite-invalid',
			code: 4003,
		});
	}, 30_000);

	/** The platform's WebSocket, counting how many were opened. */
	function counting(): { WebSocketImpl: HcWebSocketConstructor; opened: () => number } {
		const Base = NodeWebSocket!;
		let opened = 0;
		const Counting = function (target: string, protocols?: string | string[]) {
			opened++;
			return new Base(target, protocols);
		};
		return { WebSocketImpl: Counting as unknown as HcWebSocketConstructor, opened: () => opened };
	}

	function phoneSession(WebSocketImpl: HcWebSocketConstructor = NodeWebSocket!): { session: RelaySession; muxes: RelayMux[] } {
		const session = new RelaySession({
			url,
			WebSocketImpl,
			keys: { relayKey: link!.relayKey, device: paired!.device, deviceName: 'Pixel', client: 'gjetr cross-test' },
		});
		const muxes: RelayMux[] = [];
		session.onMux((mux) => muxes.push(mux));
		return { session, muxes };
	}

	/** Writes `request` to `hc` and waits for the fake hc to echo all of it. */
	async function echoed(hc: HcProcess, request: Uint8Array): Promise<Uint8Array> {
		const received: Uint8Array[] = [];
		let total = 0;
		hc.onStdout((chunk) => {
			received.push(new Uint8Array(chunk));
			total += chunk.length;
		});
		hc.write(request);
		await waitFor(() => Promise.resolve(total >= request.length), 15_000, 'the echo');
		const out = new Uint8Array(total);
		let at = 0;
		for (const chunk of received) {
			out.set(chunk, at);
			at += chunk.length;
		}
		return out;
	}

	it('the phone’s session works against this relay, whichever protocol it speaks: two processes, bytes echoed intact', async () => {
		const sockets = counting();
		const { session: phone } = phoneSession(sockets.WebSocketImpl);
		const events = phone.spawn(true);
		const exits: unknown[] = [];
		events.onExit((exit) => exits.push(exit));
		// 200 KiB, written before the handshake is done.
		const first = Uint8Array.from({ length: 200 * 1024 }, (_, i) => (i * 31 + 7) & 0xff);
		expect(await echoed(events, first)).toEqual(first);
		expect(phone.protocol).toBe(speaks2 ? 2 : 1);

		const terminals = phone.spawn(false);
		const second = Uint8Array.from({ length: 70 * 1024 }, (_, i) => (i * 17 + 3) & 0xff);
		expect(await echoed(terminals, second)).toEqual(second);
		// One socket for both under protocol 2; one each under protocol 1, as before.
		expect(sockets.opened()).toBe(speaks2 ? 1 : 2);
		expect(exits).toEqual([]);

		phone.dispose();
		await idle();
	}, 40_000);

	it('protocol 2: a pipe’s hc ending leaves the socket up, and the next process is a pipe on it', async (ctx) => {
		if (!speaks2) return ctx.skip();
		const sockets = counting();
		const { session: phone, muxes } = phoneSession(sockets.WebSocketImpl);
		const events = phone.spawn(true);
		expect(await echoed(events, utf8('one'))).toEqual(utf8('one'));
		expect(muxes[0]?.hello.caps).toEqual(expect.arrayContaining(['pipes', 'call']));
		const tab = phone.spawn(false);
		const tabExit = new Promise<{ code: number | null }>((done) => tab.onExit(done));
		expect(await echoed(tab, utf8('two'))).toEqual(utf8('two'));
		tab.end();
		expect((await tabExit).code).toBe(0);
		const again = phone.spawn(false);
		expect(await echoed(again, utf8('three'))).toEqual(utf8('three'));
		// The first process never noticed.
		expect(await echoed(events, utf8('four'))).toEqual(utf8('four'));
		expect(sockets.opened()).toBe(1);
		phone.dispose();
		await idle();
	}, 40_000);

	it('protocol 2: the relay offers no tails and reads no files for the phone', async (ctx) => {
		if (!speaks2) return ctx.skip();
		const { session: phone, muxes } = phoneSession();
		phone.spawn(true);
		await waitFor(() => Promise.resolve(muxes.length > 0), 15_000, 'the handshake');
		const mux = muxes[0]!;
		expect(mux.has('tail')).toBe(false);
		const outside = join(tmp, 'home', 'config.toml');
		await expect(mux.request('file.read', { path: outside, offset: 0, len: 10 })).rejects.toMatchObject({ kind: 'unsupported' });
		await expect(mux.request('file.list', { dir: tmp })).rejects.toMatchObject({ kind: 'unsupported' });
		phone.dispose();
		await idle();
	}, 30_000);

	/** The terminal list the relay's core gives: one live App Server of BINDING at `gen`, labelled with `sock`. */
	function listServer(gen: number, sock: string, extra: object[] = []): void {
		const server = {
			address: 't1',
			state: 'live',
			argv: ['sh'],
			labels: {
				'gjetr.codex': BINDING,
				'gjetr.codex.role': 'server',
				'gjetr.codex.gen': String(gen),
				'gjetr.codex.sock': sock,
				'gjetr.codex.scope': 'space:x',
			},
		};
		writeFileSync(terminalsFile, JSON.stringify([server, ...extra]));
	}

	/** Starts the stand-in App Server at generation 1's socket, once. */
	async function startAppServer(): Promise<string> {
		const path = join(codexDir, `${BINDING}.1.sock`);
		if (appServer) return path;
		appServer = createServer((conn) => {
			appConns.push(conn);
			conn.on('data', (chunk) => conn.write(chunk));
			conn.on('end', () => {
				appEnded++;
				conn.end();
			});
			conn.on('error', () => undefined);
		});
		await new Promise<void>((done) => appServer!.listen(path, done));
		return path;
	}

	/** Writes `bytes` to `duplex` and waits for all of them to come back. */
	async function echoedDuplex(duplex: ByteDuplex, received: Uint8Array[], bytes: Uint8Array): Promise<Uint8Array> {
		const total = (): number => received.reduce((sum, chunk) => sum + chunk.length, 0);
		const before = total();
		duplex.write(bytes);
		await waitFor(() => Promise.resolve(total() >= before + bytes.length), 15_000, 'the App Server echo');
		const all = new Uint8Array(total());
		let at = 0;
		for (const chunk of received) {
			all.set(chunk, at);
			at += chunk.length;
		}
		return all.slice(before);
	}

	it('protocol 2: a Codex pipe reaches the App Server the relay verified, both ways, and ends with it', async (ctx) => {
		if (!speaks2 || !CODEX) return ctx.skip();
		const path = await startAppServer();
		listServer(1, path, [{ address: 't3', state: 'live', argv: ['sh'], labels: {} }]);
		const { session: phone } = phoneSession();
		const streams = relayCodexStreams(phone);
		const changes: (string | null)[] = [];
		streams.onChange?.(() => changes.push(streams.unavailable()));
		const events = phone.spawn(true);
		expect(await echoed(events, utf8('hello'))).toEqual(utf8('hello'));
		expect(streams.unavailable()).toBeNull();
		expect(changes).toEqual([null]);

		const duplex = await streams.open({ bindingId: BINDING, generation: 1 });
		const received: Uint8Array[] = [];
		const ends: DuplexEnd[] = [];
		duplex.onData((chunk) => received.push(new Uint8Array(chunk)));
		duplex.onEnd((end) => ends.push(end));
		const upgrade = utf8('GET / HTTP/1.1\r\nUpgrade: websocket\r\n\r\n');
		expect(await echoedDuplex(duplex, received, upgrade)).toEqual(upgrade);
		const big = Uint8Array.from({ length: 300 * 1024 }, (_, i) => (i * 13 + 5) & 0xff);
		expect(await echoedDuplex(duplex, received, big)).toEqual(big);
		// The pipe beside it never noticed.
		expect(await echoed(events, utf8('beside'))).toEqual(utf8('beside'));

		// The App Server hangs up: the stream ends, the socket stays.
		for (const conn of appConns.splice(0)) conn.destroy();
		await waitFor(() => Promise.resolve(ends.length > 0), 15_000, 'the stream to end');
		expect(ends).toEqual([{ reason: 'the App Server closed the connection' }]);
		expect(await echoed(events, utf8('still'))).toEqual(utf8('still'));

		// Closing a stream from the phone ends the App Server's side.
		const second = await streams.open({ bindingId: BINDING, generation: 1 });
		const secondEnds: DuplexEnd[] = [];
		second.onEnd((end) => secondEnds.push(end));
		await waitFor(() => Promise.resolve(appConns.length === 1), 15_000, 'the second connection');
		const endedBefore = appEnded;
		second.close();
		expect(secondEnds).toEqual([{ reason: 'closed' }]);
		await waitFor(() => Promise.resolve(appEnded > endedBefore), 15_000, 'the App Server to see the end');

		streams.dispose();
		phone.dispose();
		await idle();
	}, 60_000);

	it('protocol 2: a Codex pipe to anything the relay cannot verify is refused', async (ctx) => {
		if (!speaks2 || !CODEX) return ctx.skip();
		const path = await startAppServer();
		const { session: phone } = phoneSession();
		const streams = relayCodexStreams(phone);
		const events = phone.spawn(true);
		expect(await echoed(events, utf8('hello'))).toEqual(utf8('hello'));
		const accepted = appConns.length;
		const refused = async (bindingId: string, generation: number): Promise<string> => {
			const error = await streams.open({ bindingId, generation }).then(
				() => null,
				(e: unknown) => e,
			);
			expect(error).toBeInstanceOf(RelayCodexError);
			return (error as RelayCodexError).kind;
		};
		listServer(1, path);
		expect(await refused('0aaaaaaa-0000-4000-8000-000000000000', 1)).toBe('not_found');
		expect(await refused(BINDING, 2)).toBe('stale');
		listServer(1, join(sockDir, `${BINDING}.1.sock`));
		expect(await refused(BINDING, 1)).toBe('not_managed');
		writeFileSync(terminalsFile, JSON.stringify([{ address: 't1', state: 'live', argv: ['codex'], labels: { 'herdr.agent': 'codex' } }]));
		expect(await refused(BINDING, 1)).toBe('not_found');
		expect(await refused('../../etc/passwd', 1)).toBe('bad_target');
		expect(appConns.length).toBe(accepted);
		// The socket is still good for everything else.
		expect(await echoed(events, utf8('after'))).toEqual(utf8('after'));
		streams.dispose();
		phone.dispose();
		await idle();
	}, 60_000);

	it('protocol 2: a new socket from the same device takes the old one’s place, which closes with 4030', async (ctx) => {
		if (!speaks2) return ctx.skip();
		const { session: first } = phoneSession();
		const closes: RelayClose[] = [];
		const old = first.spawn(true, (close) => closes.push(close));
		expect(await echoed(old, utf8('first'))).toEqual(utf8('first'));
		let replaced = 0;
		first.onReplaced(() => replaced++);

		const { session: second } = phoneSession();
		const next = second.spawn(true);
		expect(await echoed(next, utf8('second'))).toEqual(utf8('second'));
		await waitFor(() => Promise.resolve(closes.length > 0), 15_000, 'the old socket to close');
		expect(closes[0]).toMatchObject({ code: 4030, kind: 'replaced', byUs: false });
		expect(replaced).toBe(1);
		first.dispose();
		second.dispose();
		await idle();
	}, 40_000);

	it('runs an IK session through the mobile transport, bytes echoed intact, then a revoke arrives as 4002', async () => {
		const device = paired!;
		const closes: RelayClose[] = [];
		const hellos: string[] = [];
		const process = webSocketHcProcess(url, {
			WebSocketImpl: NodeWebSocket,
			keys: { relayKey: link!.relayKey, device: device.device, deviceName: 'Pixel', client: 'gjetr cross-test' },
			onClose: (close) => closes.push(close),
			onHello: (hello) => hellos.push(hello.deviceId),
		});
		const received: Uint8Array[] = [];
		let total = 0;
		process.onStdout((chunk) => {
			received.push(new Uint8Array(chunk));
			total += chunk.length;
		});
		const exited = new Promise<{ code: number | null }>((done) => process.onExit(done));

		// 200 KiB, more than three transport messages, sent before the handshake is done.
		const request = Uint8Array.from({ length: 200 * 1024 }, (_, i) => (i * 31 + 7) & 0xff);
		process.write(request);
		await waitFor(() => Promise.resolve(total >= request.length), 15_000, 'the echo');
		const echoed = new Uint8Array(total);
		let at = 0;
		for (const chunk of received) {
			echoed.set(chunk, at);
			at += chunk.length;
		}
		expect(echoed).toEqual(request);
		expect(hellos).toEqual([device.deviceId]);

		// A protocol 2 socket of the same device, with a Codex pipe on it, ends too.
		let codexEnds: DuplexEnd[] = [];
		let phone: RelaySession | null = null;
		if (speaks2 && CODEX) {
			listServer(1, await startAppServer());
			phone = phoneSession().session;
			const streams = relayCodexStreams(phone);
			// The event connection dials the socket; the stream waits for it.
			phone.spawn(true);
			const duplex = await streams.open({ bindingId: BINDING, generation: 1 });
			codexEnds = [];
			duplex.onEnd((end) => codexEnds.push(end));
		}
		const endedBefore = appEnded;

		const revoke = cli(['revoke', device.deviceId, '--json']);
		expect(revoke.status, revoke.stdout + revoke.stderr).toBe(0);
		expect(JSON.parse(revoke.stdout)).toMatchObject({ device: { id: device.deviceId }, sessions_ended: phone ? 2 : 1 });
		if (phone) {
			await waitFor(() => Promise.resolve(codexEnds.length > 0 && appEnded > endedBefore), 15_000, 'the Codex pipe to end');
			phone.dispose();
		}
		const exit = await exited;
		expect(exit.code).toBe(4002);
		expect(closes).toEqual([expect.objectContaining({ code: 4002, kind: 'revoked', handshaken: true, byUs: false })]);
	}, 30_000);

	it('a revoked key is refused at the next handshake with 4002', async () => {
		const closes: RelayClose[] = [];
		const process = webSocketHcProcess(url, {
			WebSocketImpl: NodeWebSocket,
			keys: { relayKey: link!.relayKey, device: paired!.device, deviceName: 'Pixel', client: 'gjetr cross-test' },
			onClose: (close) => closes.push(close),
		});
		process.write(new TextEncoder().encode('hello\n'));
		await new Promise((done) => process.onExit(done));
		expect(closes[0]).toMatchObject({ code: 4002, kind: 'revoked' });
	}, 30_000);

	it('logs never carry what passed through', () => {
		expect(logs).not.toContain('hello\n');
	});
});
