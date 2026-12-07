/**
 * The two byte transports under a Codex App Server connection (spec 0.12.0,
 * §6.3): a Unix socket, and a child process over plain pipes (the
 * `ssh -T <host> <codex> app-server proxy` path). Real sockets and real
 * processes, nothing of Codex: a local echo server and `node -e`.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { processDuplex, unixSocketDuplex, type ByteDuplex, type DuplexEnd } from '../src/codex/duplex';
import { openWebSocket } from '../src/codex/wsClient';
import { acceptFor, FrameReader, serverFrame } from './fixtures/codexServer';

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

function tempSocketPath(): string {
	const dir = mkdtempSync(path.join(tmpdir(), 'oh-test-codex-'));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return path.join(dir, 's.sock');
}

async function listen(socketPath: string, onSocket: (socket: Socket) => void): Promise<Server> {
	const server = createServer(onSocket);
	await new Promise<void>((resolve) => server.listen(socketPath, resolve));
	cleanups.push(() => server.close());
	return server;
}

function collect(duplex: ByteDuplex): { data: () => string; ended: Promise<DuplexEnd> } {
	const chunks: Uint8Array[] = [];
	duplex.onData((bytes) => chunks.push(bytes));
	const ended = new Promise<DuplexEnd>((resolve) => duplex.onEnd(resolve));
	return { data: () => Buffer.concat(chunks).toString('utf8'), ended };
}

// A Unix socket on the agent's machine: managed Codex never runs on a Windows host.
describe.skipIf(process.platform === 'win32')('unixSocketDuplex', () => {
	it('carries bytes both ways, and the server closing ends it', async () => {
		const socketPath = tempSocketPath();
		await listen(socketPath, (socket) => {
			socket.on('data', (bytes) => {
				socket.write(Buffer.concat([Buffer.from('echo:'), bytes]));
				socket.end();
			});
		});
		const duplex = unixSocketDuplex(socketPath);
		const seen = collect(duplex);
		duplex.write(new TextEncoder().encode('hello'));
		const end = await seen.ended;
		expect(seen.data()).toBe('echo:hello');
		expect(end.reason).toBe('socket closed');
	});

	it('ends with the error when there is no socket', async () => {
		const duplex = unixSocketDuplex(path.join(tempSocketPath(), 'missing.sock'));
		const end = await collect(duplex).ended;
		expect(end.error).toBeInstanceOf(Error);
		expect(end.reason).toMatch(/ENOENT|ENOTDIR/);
		duplex.write(new Uint8Array([1]));
	});

	it('close() ends it once, and a late listener hears it too', async () => {
		const socketPath = tempSocketPath();
		let serverSawClose: () => void = () => undefined;
		const serverSaw = new Promise<void>((resolve) => (serverSawClose = resolve));
		await listen(socketPath, (socket) => socket.on('close', () => serverSawClose()));
		const duplex = unixSocketDuplex(socketPath);
		await new Promise((resolve) => setTimeout(resolve, 50));
		const ends: DuplexEnd[] = [];
		duplex.onEnd((end) => ends.push(end));
		duplex.close();
		duplex.close();
		expect(ends).toEqual([{ reason: 'closed' }]);
		const late: DuplexEnd[] = [];
		duplex.onEnd((end) => late.push(end));
		expect(late).toEqual([{ reason: 'closed' }]);
		await serverSaw;
	});

	it('carries a WebSocket end to end', async () => {
		const socketPath = tempSocketPath();
		await listen(socketPath, (socket) => {
			let head = '';
			let upgraded = false;
			const reader = new FrameReader();
			socket.on('data', (bytes) => {
				if (!upgraded) {
					head += bytes.toString('latin1');
					if (!head.includes('\r\n\r\n')) return;
					upgraded = true;
					const key = /Sec-WebSocket-Key: (\S+)/.exec(head)?.[1] ?? '';
					socket.write(
						`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptFor(key)}\r\n\r\n`,
					);
					return;
				}
				for (const frame of reader.push(bytes)) {
					if (frame.opcode === 0x1) socket.write(serverFrame(0x1, frame.text.toUpperCase()));
				}
			});
		});
		const channel = await openWebSocket(unixSocketDuplex(socketPath));
		const reply = new Promise<string>((resolve) => channel.onMessage(resolve));
		channel.send('{"id":1}');
		expect(await reply).toBe('{"ID":1}');
		channel.close();
	});
});

describe('processDuplex', () => {
	const node = process.execPath;

	it("runs argv with no shell: stdin is the bytes out, stdout the bytes in, exit the end", async () => {
		const duplex = processDuplex([node, '-e', 'process.stdin.pipe(process.stdout)']);
		const seen = collect(duplex);
		duplex.write(new TextEncoder().encode('ping $HOME `x`'));
		duplex.write(new TextEncoder().encode(' pong'));
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(seen.data()).toBe('ping $HOME `x` pong');
		duplex.close();
		expect((await seen.ended).reason).toBe('closed');
	});

	it('ends with the exit code and the tail of stderr', async () => {
		const duplex = processDuplex([node, '-e', 'process.stderr.write("x".repeat(10000) + "ssh: Could not resolve hostname nowhere"); process.exit(255)']);
		const end = await collect(duplex).ended;
		expect(end.reason).toMatch(/exited with code 255/);
		expect(end.stderr?.endsWith('Could not resolve hostname nowhere')).toBe(true);
		expect(end.stderr?.length).toBe(4096);
		duplex.write(new Uint8Array([1]));
	});

	it('ends with the error when the program does not exist', async () => {
		const duplex = processDuplex(['/nonexistent/oh-test-codex']);
		const end = await collect(duplex).ended;
		expect(end.error).toBeInstanceOf(Error);
		expect(end.reason).toMatch(/ENOENT/);
	});

	it('refuses an empty argv', () => {
		expect(() => processDuplex([])).toThrow(/no command/);
	});
});
