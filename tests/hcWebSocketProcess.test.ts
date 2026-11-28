import { describe, expect, it } from 'vitest';
import { HcConnection } from '../src/hc/connection';
import { encodeFrame, FrameKind } from '../src/hc/frames';
import { HELLO_RESULT } from './fixtures/fakeHc';
import { webSocketHcProcess, webSocketHcSpawn, type HcWebSocketLike } from '../src/hc/webSocketProcess';

type Listener = (event: { data?: unknown; code?: number; reason?: string }) => void;

class FakeWebSocket implements HcWebSocketLike {
	static readonly instances: FakeWebSocket[] = [];
	readyState = 0;
	binaryType = 'blob';
	readonly sent: Uint8Array[] = [];
	closeCalls = 0;
	private readonly listeners = new Map<string, Listener[]>();

	constructor(readonly url: string) {
		FakeWebSocket.instances.push(this);
	}

	addEventListener(type: string, listener: Listener): void {
		this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
	}

	send(data: Uint8Array): void {
		if (this.readyState !== 1) throw new Error('not open');
		this.sent.push(new Uint8Array(data));
	}

	close(): void {
		this.closeCalls++;
		if (this.readyState >= 2) return;
		this.readyState = 2;
	}

	emit(type: string, event: { data?: unknown; code?: number; reason?: string } = {}): void {
		if (type === 'open') this.readyState = 1;
		if (type === 'close') this.readyState = 3;
		for (const listener of this.listeners.get(type) ?? []) listener(event);
	}
}

function open(url = 'wss://relay.example/hc') {
	FakeWebSocket.instances.length = 0;
	const process = webSocketHcProcess(url, FakeWebSocket);
	const socket = FakeWebSocket.instances[0];
	if (!socket) throw new Error('no socket');
	const stdout: Uint8Array[] = [];
	const exits: { code: number | null; signal: string | null; error?: Error }[] = [];
	process.onStdout((chunk) => stdout.push(chunk));
	process.onExit((exit) => exits.push(exit));
	return { process, socket, stdout, exits };
}

describe('the WebSocket hc process', () => {
	it('opens a binary socket to the url', () => {
		const { socket } = open('wss://relay.example/x');
		expect(socket.url).toBe('wss://relay.example/x');
		expect(socket.binaryType).toBe('arraybuffer');
	});

	it('queues writes until the socket opens, then sends them in order', () => {
		const { process, socket } = open();
		process.write(Uint8Array.of(1, 2));
		process.write(Uint8Array.of(3));
		expect(socket.sent).toEqual([]);
		socket.emit('open');
		process.write(Uint8Array.of(4));
		expect(socket.sent).toEqual([Uint8Array.of(1, 2), Uint8Array.of(3), Uint8Array.of(4)]);
	});

	it('hands binary messages to stdout as Uint8Array and ignores text', () => {
		const { socket, stdout } = open();
		socket.emit('open');
		socket.emit('message', { data: Uint8Array.of(9, 8, 7).buffer });
		socket.emit('message', { data: 'text frame' });
		expect(stdout).toEqual([Uint8Array.of(9, 8, 7)]);
	});

	it('reports the close as an exit, once', () => {
		const { socket, exits } = open();
		socket.emit('open');
		socket.emit('close', { code: 1000, reason: '' });
		socket.emit('close', { code: 1000, reason: '' });
		expect(exits).toEqual([{ code: 0, signal: null }]);
	});

	it('works as the spawn of an HcConnection-style caller, ignoring argv and env', () => {
		FakeWebSocket.instances.length = 0;
		const spawn = webSocketHcSpawn('wss://relay.example/hc', FakeWebSocket);
		spawn(['ssh', '-T', 'host', 'hc', 'connect'], {});
		expect(FakeWebSocket.instances.map((socket) => socket.url)).toEqual(['wss://relay.example/hc']);
	});

	it('reports an abnormal close with its code', () => {
		const { socket, exits } = open();
		socket.emit('open');
		socket.emit('close', { code: 1006, reason: '' });
		expect(exits).toEqual([{ code: 1006, signal: null }]);
	});

	it('reports a failed connect as an exit with an error', () => {
		const { socket, exits } = open('wss://relay.example/hc');
		socket.emit('error');
		socket.emit('close', { code: 1006, reason: '' });
		expect(exits).toHaveLength(1);
		expect(exits[0]?.error?.message).toContain('wss://relay.example/hc');
	});

	it('closes the socket on end and on kill, and drops writes after', () => {
		const ended = open();
		ended.socket.emit('open');
		ended.process.end();
		ended.process.write(Uint8Array.of(1));
		expect(ended.socket.closeCalls).toBe(1);
		expect(ended.socket.sent).toEqual([]);

		const killed = open();
		killed.process.write(Uint8Array.of(1));
		killed.process.kill();
		killed.socket.emit('close', { code: 1005, reason: '' });
		expect(killed.socket.closeCalls).toBe(1);
		expect(killed.socket.sent).toEqual([]);
		expect(killed.exits).toEqual([{ code: 0, signal: null }]);
	});

	it('reports a constructor that throws as an exit with an error, after the caller listens', async () => {
		const exits: { error?: Error }[] = [];
		const process = webSocketHcProcess('not a url', class {
			constructor() {
				throw new SyntaxError('bad url');
			}
		} as unknown as typeof FakeWebSocket);
		process.onExit((exit) => exits.push(exit));
		expect(exits).toHaveLength(0);
		await Promise.resolve();
		expect(exits).toHaveLength(1);
		expect(exits[0]?.error?.message).toContain('bad url');
	});

	it('carries an HcConnection: hello once open, then frames both ways', async () => {
		FakeWebSocket.instances.length = 0;
		const connection = new HcConnection({ argv: [], spawn: webSocketHcSpawn('wss://relay.example/hc', FakeWebSocket) });
		const opening = connection.open();
		const socket = FakeWebSocket.instances[0];
		if (!socket) throw new Error('no socket');
		expect(socket.sent).toEqual([]);
		socket.emit('open');
		const hello = JSON.parse(new TextDecoder().decode(socket.sent[0])) as { id: number; method: string };
		expect(hello.method).toBe('hello');
		const reply = `${JSON.stringify({ jsonrpc: '2.0', id: hello.id, result: HELLO_RESULT })}\n`;
		socket.emit('message', { data: new TextEncoder().encode(reply).buffer });
		await expect(opening).resolves.toMatchObject({ version: '0.1.18', framed: true });

		const call = connection.request<{ ok: boolean }>('ping', {});
		const sent = socket.sent[1];
		if (!sent) throw new Error('no call sent');
		const body = JSON.parse(new TextDecoder().decode(sent.subarray(9))) as { id: number };
		socket.emit('message', { data: encodeFrame(0, FrameKind.Data, JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { ok: true } })).buffer });
		await expect(call).resolves.toEqual({ ok: true });

		const ended: (Error | null)[] = [];
		const closed = new HcConnection({ argv: [], spawn: webSocketHcSpawn('wss://relay.example/hc', FakeWebSocket), onExit: (e) => ended.push(e) });
		void closed.open().catch(() => undefined);
		FakeWebSocket.instances[1]?.emit('error');
		expect(ended).toHaveLength(1);
		expect(ended[0]?.message).toContain('relay.example');
		connection.close();
	});
});
