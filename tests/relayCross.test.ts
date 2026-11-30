/**
 * Go and JS against each other (spec-relay-daemon, section 7): the real
 * `gjetr-relay` binary, built from `relay/`, serving on an ephemeral loopback
 * port with an echoing fake hc (`relay/internal/fakehc/echo`, built too, so
 * it runs on Windows as well) and a temporary `GJETR_RELAY_HOME`; the
 * plugin's own client pairing with it (IKpsk2) from the link `pair --json
 * --wait` prints, a session through the real mobile transport (IK) with the
 * bytes echoed intact, and a revoke from the CLI arriving as 4002.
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
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { webSocketHcProcess, type HcWebSocketConstructor, type RelayClose } from '../src/hc/webSocketProcess';
import { pairWithRelay, type PairResult } from '../src/relay/pairing';
import { parsePairLinkText, type PairLink } from '../src/relay/protocol';

const REQUIRED = process.env.GJETR_RELAY_CROSS === '1';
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

describe.skipIf(!HAVE_GO && !REQUIRED)('gjetr-relay (Go) against the plugin (JS)', () => {
	let tmp = '';
	let bin = '';
	let env: NodeJS.ProcessEnv = {};
	let daemon: ChildProcess | null = null;
	let logs = '';
	let url = '';
	let sockDir = '';

	const cli = (args: string[]) => spawnSync(bin, args, { env, encoding: 'utf8', timeout: 20_000 });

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
		env = { ...process.env, GJETR_RELAY_HOME: home, GJETR_RELAY_SOCKET: join(sockDir, 'c.sock') };
		url = `ws://127.0.0.1:${port}/`;

		daemon = spawn(bin, ['serve'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
		daemon.stderr?.on('data', (chunk: Buffer) => {
			logs += chunk.toString();
		});
		await waitFor(() => statusOk(port), 15_000, 'the relay to listen');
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
