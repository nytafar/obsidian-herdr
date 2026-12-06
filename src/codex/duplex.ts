/**
 * The byte transport under a Codex App Server connection (spec 0.12.0,
 * §6.3): bytes in, bytes out, and an end. Two adapters, both over things the
 * repo's hard rule allows, a socket or child_process pipes:
 *
 * - {@link unixSocketDuplex}: the server's own Unix socket, on this machine;
 * - {@link processDuplex}: a child process's stdin and stdout, for
 *   `ssh -T <host> <codex> app-server proxy --sock <path>`, which passes the
 *   socket's raw bytes through. No shell and no PTY.
 *
 * The only file in `src/codex/` that reaches Node, and only through
 * `src/nodeOnDemand.ts` when an adapter is first called (import rule 4, §6.0).
 * Everything above it takes a {@link ByteDuplex}, so a test, or later a relay,
 * can stand in for these.
 */

import { nodeChildProcess, nodeNet } from '../nodeOnDemand';

/** How a duplex ended. */
export interface DuplexEnd {
	/** Why, for a status line. */
	reason: string;
	/** The error that ended it, if one did. */
	error?: Error;
	/** The last of a child process's stderr: what ssh says when it cannot connect. */
	stderr?: string;
}

/** Bytes both ways and one end. */
export interface ByteDuplex {
	/** Sends bytes. After the end, does nothing. */
	write(bytes: Uint8Array): void;
	/** Every chunk received, in order. Register before the first chunk can come: right after opening. */
	onData(handler: (bytes: Uint8Array) => void): void;
	/** Called once when the duplex ends, either side; at once if it has ended already. */
	onEnd(handler: (end: DuplexEnd) => void): void;
	/** Ends it from this side. The end handlers are called, once. */
	close(): void;
}

/** The end-handler bookkeeping both adapters share: once, and late listeners hear it too. */
class EndOnce {
	private ended: DuplexEnd | null = null;
	private readonly handlers: ((end: DuplexEnd) => void)[] = [];

	get done(): boolean {
		return this.ended !== null;
	}

	add(handler: (end: DuplexEnd) => void): void {
		if (this.ended) handler(this.ended);
		else this.handlers.push(handler);
	}

	fire(end: DuplexEnd): void {
		if (this.ended) return;
		this.ended = end;
		for (const handler of this.handlers.splice(0)) handler(end);
	}
}

/** The Unix socket at `socketPath`, connected now. Writes before the connection completes wait for it. */
export function unixSocketDuplex(socketPath: string): ByteDuplex {
	const socket = nodeNet().createConnection({ path: socketPath });
	const end = new EndOnce();
	socket.on('error', (error) => end.fire({ reason: error.message, error }));
	socket.on('close', () => end.fire({ reason: 'socket closed' }));
	return {
		write: (bytes) => {
			if (!end.done && !socket.destroyed) socket.write(bytes);
		},
		onData: (handler) => socket.on('data', (chunk: Uint8Array) => handler(chunk)),
		onEnd: (handler) => end.add(handler),
		close: () => {
			end.fire({ reason: 'closed' });
			socket.destroy();
		},
	};
}

/** How much of a child's stderr a {@link DuplexEnd} keeps. */
export const STDERR_TAIL_BYTES = 4096;

/**
 * `argv` as a child process over plain pipes, with no shell and no PTY: its
 * stdout is the bytes in, its stdin the bytes out, and its exit the end.
 */
export function processDuplex(argv: readonly string[], env?: NodeJS.ProcessEnv): ByteDuplex {
	const [file, ...args] = argv;
	if (!file) throw new Error('no command to run');
	const child = nodeChildProcess().spawn(file, args, {
		stdio: ['pipe', 'pipe', 'pipe'],
		env: env ?? process.env,
		shell: false,
		windowsHide: true,
	});
	const end = new EndOnce();
	let stderr = '';
	child.stderr.setEncoding('utf8');
	child.stderr.on('data', (text: string) => {
		stderr = (stderr + text).slice(-STDERR_TAIL_BYTES);
	});
	// A write after the child is gone raises EPIPE on the stream; the exit is what reports it.
	child.stdin.on('error', () => undefined);
	child.on('error', (error) => end.fire({ reason: error.message, error, stderr: stderr || undefined }));
	child.on('close', (code, signal) =>
		end.fire({
			reason: signal ? `${file} ended by ${signal}` : `${file} exited with code ${code ?? 'unknown'}`,
			stderr: stderr || undefined,
		}),
	);
	return {
		write: (bytes) => {
			if (!end.done && !child.stdin.destroyed && child.stdin.writable) child.stdin.write(bytes);
		},
		onData: (handler) => child.stdout.on('data', (chunk: Uint8Array) => handler(chunk)),
		onEnd: (handler) => end.add(handler),
		close: () => {
			end.fire({ reason: 'closed', stderr: stderr || undefined });
			if (!child.stdin.destroyed) child.stdin.end();
			if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
		},
	};
}
