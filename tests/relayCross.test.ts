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
 * relay was built. The tests of protocol 2 itself (pipes on one socket,
 * tails, a file range, replacement with 4030) run when the relay's
 * `/status` lists protocol 2 and are skipped when it does not;
 * `GJETR_RELAY_CROSS_V2=1` makes them mandatory, for CI once the relay
 * that speaks it is in `relay/`.
 *
 * Needs `go`. Skipped without it, unless `GJETR_RELAY_CROSS=1`, which makes
 * it mandatory (CI). On a machine without Go, `GJETR_RELAY_CROSS_BIN` and
 * `GJETR_RELAY_CROSS_HC` name a prebuilt relay and fake hc (cross-compiled
 * for a Windows test machine, say) and nothing is built. Never touches the live relay: its own port, home and
 * control socket, all removed after.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { HcProcess } from '../src/hc/connection';
import { webSocketHcProcess, type HcWebSocketConstructor, type RelayClose } from '../src/hc/webSocketProcess';
import type { RelayMux, RelayTailData } from '../src/relay/mux';
import { pairWithRelay, type PairResult } from '../src/relay/pairing';
import { base64urlEncode, parsePairLinkText, type PairLink } from '../src/relay/protocol';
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
const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

/** A transcript of 400 lines, about 60 KiB: longer than the window the tests ask for. */
const TRANSCRIPT_LINES = Array.from({ length: 400 }, (_, i) =>
	JSON.stringify({ type: i % 2 ? 'assistant' : 'user', uuid: `u-${i}`, text: `line ${i} ${'x'.repeat(100 + (i % 7) * 10)}` }),
);
const TRANSCRIPT = TRANSCRIPT_LINES.map((line) => `${line}\n`).join('');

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
	/** A folder the relay may read transcripts under, and a transcript in it. */
	let roots = '';
	let transcript = '';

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
		// The folder protocol 2's tails may read; a relay from before it ignores the key.
		roots = join(realpathSync(tmp), 'roots');
		mkdirSync(join(roots, 'project'), { recursive: true });
		transcript = join(roots, 'project', 'session.jsonl');
		writeFileSync(transcript, TRANSCRIPT);
		writeFileSync(join(home, 'config.toml'), `port = ${port}\nhc_path = '${hc}'\ntranscript_roots = ['${roots}']\n`, { mode: 0o600 });
		// A short socket path: macOS caps them at 104 bytes. On Windows the
		// control socket is a named pipe named after this path.
		sockDir = mkdtempSync(process.platform === 'win32' ? join(tmpdir(), 'gjx') : '/tmp/gjx');
		env = { ...process.env, GJETR_RELAY_HOME: home, GJETR_RELAY_SOCKET: join(sockDir, 'c.sock') };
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
		expect(muxes[0]?.hello.caps).toEqual(expect.arrayContaining(['pipes', 'tail']));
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

	it('protocol 2: follows a transcript from a cursor, pages back, reads a range, and refuses a file outside the roots', async (ctx) => {
		if (!speaks2) return ctx.skip();
		const { session: phone, muxes } = phoneSession();
		phone.spawn(true);
		await waitFor(() => Promise.resolve(muxes.length > 0), 15_000, 'the handshake');
		const mux = muxes[0]!;
		const epoch = base64urlEncode(createHash('sha256').update(`${TRANSCRIPT_LINES[0]}\n`).digest()).slice(0, 22);
		const appended = '{"type":"user","text":"appended"}\n';

		// No cursor: the newest window, as a restart, with the count of lines before it.
		const got: { data: RelayTailData; text: string }[] = [];
		const errors: string[] = [];
		const tail = mux.openTail(
			{ path: transcript, window: 4096 },
			{ onData: (data, bytes) => got.push({ data, text: text(bytes) }), onError: (kind) => errors.push(kind) },
		);
		await waitFor(() => Promise.resolve(got.some((item) => item.data.eof)), 15_000, 'the tail');
		expect(got[0]?.data).toMatchObject({ epoch, restart: true });
		const start = got[0]!.data.start;
		expect(start).toBeGreaterThan(0);
		expect(got.map((item) => item.text).join('')).toBe(TRANSCRIPT.slice(start));
		expect(got[0]!.data.line).toBe(TRANSCRIPT.slice(0, start).split('\n').length - 1);
		expect(got.at(-1)?.data.end).toBe(TRANSCRIPT.length);

		// What is appended is pushed.
		appendFileSync(transcript, appended);
		await waitFor(() => Promise.resolve(got.at(-1)?.text === appended), 15_000, 'the appended line');
		expect(got.at(-1)?.data).toMatchObject({ epoch, start: TRANSCRIPT.length, restart: false });

		// A cursor that fits continues: nothing the phone has is sent again.
		const from: { data: RelayTailData; text: string }[] = [];
		const cursor = mux.openTail(
			{ path: transcript, epoch, offset: TRANSCRIPT.length, window: 4096 },
			{ onData: (data, bytes) => from.push({ data, text: text(bytes) }), onError: (kind) => errors.push(kind) },
		);
		await waitFor(() => Promise.resolve(from.some((item) => item.data.eof)), 15_000, 'the tail from a cursor');
		expect(from.map((item) => item.text).join('')).toBe(appended);
		expect(from[0]?.data).toMatchObject({ start: TRANSCRIPT.length, restart: false });

		// Earlier history: whole lines ending where the window began.
		const page = await tail.before(start, 1024);
		expect(page.header).toMatchObject({ end: start, eof: true });
		expect(text(page.body)).toBe(TRANSCRIPT.slice(page.header.start as number, start));
		expect(page.body.length).toBeGreaterThanOrEqual(Math.min(1024, start));
		expect(TRANSCRIPT[(page.header.start as number) - 1] ?? '\n').toBe('\n');

		// One line by its byte range, as an image's line is fetched.
		const second = `${TRANSCRIPT_LINES[1]}\n`;
		expect(text(await mux.fileRead(transcript, `${TRANSCRIPT_LINES[0]}\n`.length, second.length))).toBe(second);
		const listing = JSON.parse(text((await mux.fileList(join(roots, 'project'))).body)) as { name: string }[];
		expect(listing.map((entry) => entry.name)).toContain('session.jsonl');

		// Outside the roots: refused, for the read and for the tail.
		const outside = join(tmp, 'home', 'config.toml');
		await expect(mux.fileRead(outside, 0, 10)).rejects.toMatchObject({ kind: 'forbidden' });
		mux.openTail({ path: outside, window: 4096 }, { onData: () => undefined, onError: (kind) => errors.push(kind) });
		await waitFor(() => Promise.resolve(errors.length > 0), 15_000, 'the refusal');
		expect(errors).toEqual(['forbidden']);

		cursor.close();
		tail.close();
		phone.dispose();
		await idle();
	}, 60_000);

	it('protocol 2: a tail asked for in message 1 is answered behind message 2, and followed from there', async (ctx) => {
		if (!speaks2) return ctx.skip();
		const session = new RelaySession({
			url,
			WebSocketImpl: NodeWebSocket!,
			keys: { relayKey: link!.relayKey, device: paired!.device, deviceName: 'Pixel', client: 'gjetr cross-test' },
			early: () => ({ tails: [{ id: 1, path: transcript, window: 4096 }] }),
		});
		const got: { data: RelayTailData; text: string }[] = [];
		const errors: string[] = [];
		let early = '';
		session.onMux((mux) => {
			early = mux.hello.early;
			mux.adoptTail(1, { onData: (data, bytes) => got.push({ data, text: text(bytes) }), onError: (kind) => errors.push(kind) });
		});
		const events = session.spawn(true);
		const before = readFileSync(transcript, 'utf8');
		await waitFor(() => Promise.resolve(got.some((item) => item.data.eof)), 15_000, 'the early tail');
		expect(early).toBe('ok');
		expect(got[0]?.data.restart).toBe(true);
		expect(got.map((item) => item.text).join('')).toBe(before.slice(got[0]!.data.start));
		// The same tail goes on: a line written now is pushed, and the pipe beside it works.
		appendFileSync(transcript, '{"type":"user","text":"later"}\n');
		await waitFor(() => Promise.resolve(got.at(-1)?.text.includes('later') === true), 15_000, 'the line after');
		expect(await echoed(events, utf8('beside'))).toEqual(utf8('beside'));
		expect(errors).toEqual([]);
		session.dispose();
		await idle();
	}, 40_000);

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

		const revoke = cli(['revoke', device.deviceId, '--json']);
		expect(revoke.status, revoke.stdout + revoke.stderr).toBe(0);
		expect(JSON.parse(revoke.stdout)).toMatchObject({ device: { id: device.deviceId }, sessions_ended: 1 });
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
