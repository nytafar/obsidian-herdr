// Minimal WebSocket client (RFC 6455, text frames, masked) over any byte
// duplex: a Unix socket, or a child process's stdin/stdout (the SSH proxy).
// Measurement rig only; the product's own client lives in src/codex/.
import { connect } from 'node:net';
import { spawn } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';

export function unixDuplex(path) {
	const sock = connect(path);
	return {
		write: (b) => sock.write(b),
		onData: (f) => sock.on('data', f),
		onClose: (f) => {
			sock.on('close', () => f());
			sock.on('error', () => f());
		},
		ready: new Promise((resolve, reject) => {
			sock.once('connect', resolve);
			sock.once('error', reject);
		}),
		close: () => sock.destroy(),
	};
}

export function processDuplex(argv, env) {
	const proc = spawn(argv[0], argv.slice(1), { env, stdio: ['pipe', 'pipe', 'pipe'] });
	let stderr = '';
	proc.stderr.on('data', (d) => (stderr += d));
	return {
		proc,
		stderr: () => stderr,
		write: (b) => proc.stdin.write(b),
		onData: (f) => proc.stdout.on('data', f),
		onClose: (f) => proc.on('exit', () => f()),
		ready: Promise.resolve(),
		close: () => proc.kill('SIGTERM'),
	};
}

/** Opens a WebSocket over the duplex; resolves with { send(text), onMessage, onClose, close }. */
export async function openWebSocket(duplex, { host = 'localhost', path = '/' } = {}) {
	await duplex.ready;
	const key = randomBytes(16).toString('base64');
	const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
	let buf = Buffer.alloc(0);
	let upgraded = false;
	let fragments = [];
	const messageListeners = [];
	const closeListeners = [];
	let closed = false;
	const fireClose = (why) => {
		if (closed) return;
		closed = true;
		for (const f of closeListeners) f(why);
	};
	let resolveUpgrade, rejectUpgrade;
	const upgrade = new Promise((res, rej) => {
		resolveUpgrade = res;
		rejectUpgrade = rej;
	});
	duplex.onClose(() => {
		if (!upgraded) rejectUpgrade(new Error('closed before upgrade'));
		fireClose('transport closed');
	});
	duplex.onData((chunk) => {
		buf = Buffer.concat([buf, chunk]);
		if (!upgraded) {
			const end = buf.indexOf('\r\n\r\n');
			if (end < 0) return;
			const head = buf.subarray(0, end).toString('latin1');
			buf = buf.subarray(end + 4);
			if (!/^HTTP\/1\.1 101/.test(head) || !head.includes(accept)) {
				rejectUpgrade(new Error(`upgrade refused: ${head.split('\r\n')[0]}`));
				return;
			}
			upgraded = true;
			resolveUpgrade();
		}
		for (;;) {
			if (buf.length < 2) return;
			const b0 = buf[0];
			const b1 = buf[1];
			let len = b1 & 0x7f;
			let off = 2;
			if (len === 126) {
				if (buf.length < 4) return;
				len = buf.readUInt16BE(2);
				off = 4;
			} else if (len === 127) {
				if (buf.length < 10) return;
				len = Number(buf.readBigUInt64BE(2));
				off = 10;
			}
			const masked = (b1 & 0x80) !== 0;
			const maskOff = off;
			if (masked) off += 4;
			if (buf.length < off + len) return;
			let payload = buf.subarray(off, off + len);
			if (masked) {
				const m = buf.subarray(maskOff, maskOff + 4);
				payload = Buffer.from(payload.map((x, i) => x ^ m[i % 4]));
			}
			buf = buf.subarray(off + len);
			const fin = (b0 & 0x80) !== 0;
			const op = b0 & 0x0f;
			if (op === 0x8) {
				fireClose('close frame');
				duplex.close();
				return;
			}
			if (op === 0x9) {
				frame(0xa, payload);
				continue;
			}
			if (op === 0xa) continue;
			if (op === 0x1 || op === 0x2 || op === 0x0) {
				fragments.push(payload);
				if (fin) {
					const text = Buffer.concat(fragments).toString('utf8');
					fragments = [];
					for (const f of messageListeners) f(text);
				}
			}
		}
	});
	function frame(op, payload) {
		const mask = randomBytes(4);
		const len = payload.length;
		let header;
		if (len < 126) header = Buffer.from([0x80 | op, 0x80 | len]);
		else if (len < 65536) {
			header = Buffer.alloc(4);
			header[0] = 0x80 | op;
			header[1] = 0x80 | 126;
			header.writeUInt16BE(len, 2);
		} else {
			header = Buffer.alloc(10);
			header[0] = 0x80 | op;
			header[1] = 0x80 | 127;
			header.writeBigUInt64BE(BigInt(len), 2);
		}
		const body = Buffer.from(payload.map((x, i) => x ^ mask[i % 4]));
		duplex.write(Buffer.concat([header, mask, body]));
	}
	duplex.write(
		`GET ${path} HTTP/1.1\r\nHost: ${host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
	);
	await upgrade;
	return {
		send: (text) => frame(0x1, Buffer.from(text, 'utf8')),
		onMessage: (f) => messageListeners.push(f),
		onClose: (f) => closeListeners.push(f),
		close: () => {
			try {
				frame(0x8, Buffer.alloc(0));
			} catch {
				/* already gone */
			}
			duplex.close();
		},
		get closed() {
			return closed;
		},
	};
}
