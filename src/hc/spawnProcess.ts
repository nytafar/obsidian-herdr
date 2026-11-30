/**
 * The desktop transport under an {@link HcConnection}: `hc connect` (or
 * `ssh -T <host> … connect`) as a child process over plain pipes (ADR-0005).
 * The one hc module that needs Node; `./connection.ts` takes it injected, so
 * the protocol itself runs where there is no Node (ADR-0012).
 */

import { nodeChildProcess } from '../nodeOnDemand';
import type { HcSpawn } from './connection';

/** `child_process.spawn` with plain pipes, no PTY and no shell. */
export const spawnHcProcess: HcSpawn = (argv, env) => {
	const [file, ...args] = argv;
	if (!file) throw new Error('no herdr-core command to run');
	const child = nodeChildProcess().spawn(file, args, {
		stdio: ['pipe', 'pipe', 'pipe'],
		env: env ?? process.env,
		windowsHide: true,
	});
	let exited = false;
	const exitHandlers: ((exit: { code: number | null; signal: string | null; error?: Error }) => void)[] =
		[];
	const finish = (exit: { code: number | null; signal: string | null; error?: Error }): void => {
		if (exited) return;
		exited = true;
		for (const handler of exitHandlers) handler(exit);
	};
	child.on('error', (error) => finish({ code: null, signal: null, error }));
	child.on('close', (code, signal) => finish({ code, signal }));
	// A write after the child is gone raises EPIPE on the stream; the exit
	// handler is what reports it.
	child.stdin.on('error', () => undefined);
	return {
		write: (data) => {
			if (!child.stdin.destroyed && child.stdin.writable) child.stdin.write(data);
		},
		end: () => {
			if (!child.stdin.destroyed) child.stdin.end();
		},
		kill: () => {
			if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
		},
		onStdout: (handler) => child.stdout.on('data', handler),
		onStderr: (handler) => child.stderr.on('data', handler),
		onExit: (handler) => {
			exitHandlers.push(handler);
		},
	};
};
