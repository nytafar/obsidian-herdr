/**
 * The installed `gjetr-relay` CLI, run by the desktop on the user's click
 * (spec-relay-daemon, section 5, "How the desktop reaches the host"):
 * directly for a local runtime, over `ssh -T -o BatchMode=yes … <host>` with
 * the hc client's options for an SSH one. Every call is `--json`, and the
 * answer is the one JSON object section 8 pins (NDJSON for `pair --wait`).
 *
 * Finding the binary: the runtime's `relayBinary` when set, else
 * `gjetr-relay` on the PATH, then `~/.local/bin/gjetr-relay`, as for hc (on
 * Windows `gjetr-relay.exe`, where `install.ps1` puts it in
 * `%USERPROFILE%\.local\bin`). Not found is the error code `not_installed`,
 * which the setup flow reads as its first step.
 *
 * Never the installer (ADR-0008): that runs only in a terminal the user
 * sees, or as a tool call the user allows.
 */
import type { HcProcess, HcSpawn } from '../hc/connection';
import { HC_SSH_OPTIONS, shellQuote } from '../hc/client';

/** What the CLI said went wrong (`{"error":{"code","message"}}`), or what running it did. */
export class RelayCliError extends Error {
	constructor(
		/** Section 8's codes, plus `not_installed`, `ssh_failed`, `timeout` and `failed` from here. */
		readonly code: string,
		message: string,
	) {
		super(message);
		this.name = 'RelayCliError';
	}
}

/** Where the CLI runs. */
export interface RelayCliTarget {
	target: 'local' | 'ssh';
	/** SSH destination; `ssh` only. */
	host: string;
	/** The runtime's `relayBinary`: a path, or empty to search. */
	binary: string;
	/**
	 * The CLI's host runs Windows: this machine, for a local runtime in
	 * Obsidian on Windows. Over SSH the host is taken for Linux or macOS,
	 * as everywhere else the plugin runs POSIX scripts on an SSH host.
	 */
	windows?: boolean;
}

/** The binary name, the only thing searched for on either side. */
export const RELAY_BINARY_NAME = 'gjetr-relay';

const NOT_INSTALLED_JSON = JSON.stringify({
	error: { code: 'not_installed', message: 'gjetr-relay is not installed on this host' },
});

/**
 * The remote half of `ssh -T host …`: the binary when one is named (a
 * leading `~/` is the remote home), else `gjetr-relay` on the PATH, then
 * `~/.local/bin`, since non-interactive SSH rarely has the login PATH.
 * Not found prints the `not_installed` error and exits 127. Wrapped in
 * `sh -c` so any login shell parses it the same way.
 */
export function remoteRelayCommand(binary: string, args: readonly string[]): string {
	const trimmed = binary.trim();
	const words = args.map(shellQuote).join(' ');
	let script: string;
	if (trimmed) {
		const path = trimmed.startsWith('~/') ? `"$HOME"/${shellQuote(trimmed.slice(2))}` : shellQuote(trimmed);
		script = `p=${path}; `;
	} else {
		script = `p=$(command -v ${RELAY_BINARY_NAME}) || p=$HOME/.local/bin/${RELAY_BINARY_NAME}; `;
	}
	script += `[ -x "$p" ] || { echo ${shellQuote(NOT_INSTALLED_JSON)}; exit 127; }; exec "$p" ${words}`;
	return `sh -c ${shellQuote(script)}`;
}

/** The argv for one call, or null locally when no binary was found. */
export function relayCliArgv(target: RelayCliTarget, args: readonly string[], localBinary: string | null): string[] | null {
	if (target.target === 'ssh') {
		const host = target.host.trim();
		if (!host) throw new RelayCliError('failed', 'the runtime has no SSH host');
		return ['ssh', '-T', ...HC_SSH_OPTIONS, host, remoteRelayCommand(target.binary, args)];
	}
	return localBinary ? [localBinary, ...args] : null;
}

/** One JSON object from a line, or null when the line is not one. */
function jsonObject(line: string): Record<string, unknown> | null {
	const trimmed = line.trim();
	if (!trimmed.startsWith('{')) return null;
	try {
		const value: unknown = JSON.parse(trimmed);
		return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

/** `{"error":{…}}` as an error, or null when the object is not one. */
export function cliError(value: Record<string, unknown>): RelayCliError | null {
	const error = value.error;
	if (typeof error !== 'object' || error === null) return null;
	const record = error as Record<string, unknown>;
	const code = typeof record.code === 'string' ? record.code : 'failed';
	const message = typeof record.message === 'string' ? record.message : code;
	return new RelayCliError(code, message);
}

function lastLine(text: string): string {
	return (
		text
			.split('\n')
			.map((line) => line.trim())
			.filter((line) => line.length > 0)
			.at(-1) ?? ''
	);
}

/**
 * What one call printed, read as section 8 says: the last JSON object on
 * stdout, an error object as a {@link RelayCliError}; nothing readable is an
 * error built from the exit and stderr.
 */
export function parseCliOutput(
	stdout: string,
	stderr: string,
	exit: { code: number | null; error?: Error },
	ssh: boolean,
): Record<string, unknown> {
	const lines = stdout.split('\n');
	for (let i = lines.length - 1; i >= 0; i--) {
		const value = jsonObject(lines[i] ?? '');
		if (!value) continue;
		const error = cliError(value);
		if (error) throw error;
		return value;
	}
	const err: (Error & { code?: string }) | undefined = exit.error;
	if (err?.code === 'ENOENT') {
		throw new RelayCliError(ssh ? 'ssh_failed' : 'not_installed', ssh ? 'ssh was not found' : 'gjetr-relay was not found');
	}
	if (err) throw new RelayCliError('failed', err.message);
	const said = lastLine(stderr);
	if (ssh && exit.code === 255) throw new RelayCliError('ssh_failed', said || 'ssh could not reach the host');
	if (exit.code === 127) throw new RelayCliError('not_installed', said || 'gjetr-relay is not installed there');
	throw new RelayCliError('failed', said || `gjetr-relay exited with code ${exit.code ?? 'unknown'}`);
}

/** How the runner waits; Node's timers on desktop. */
export interface CliTimers {
	set(callback: () => void, ms: number): unknown;
	clear(handle: unknown): void;
}

export interface RelayCliOptions {
	target: RelayCliTarget;
	spawn: HcSpawn;
	/** The local binary when the runtime names none: `gjetr-relay` on the PATH, then `~/.local/bin`. */
	findLocal: () => Promise<string | null>;
	timers: CliTimers;
	/** A call that has not answered after this long is ended; 60 s by default. */
	timeoutMs?: number;
}

/** A `pair --wait` under way. */
export interface RelayCliStream {
	/** Resolves when the command ended; rejects with what it said went wrong. */
	done: Promise<void>;
	cancel(): void;
}

const DEFAULT_TIMEOUT_MS = 60_000;

function utf8(chunk: Uint8Array, decoder: TextDecoder): string {
	return decoder.decode(chunk, { stream: true });
}

export class RelayCli {
	constructor(private readonly options: RelayCliOptions) {}

	get target(): RelayCliTarget {
		return this.options.target;
	}

	private async argv(args: readonly string[]): Promise<string[]> {
		const { target } = this.options;
		const local = target.target === 'local' ? target.binary.trim() || (await this.options.findLocal()) : null;
		const argv = relayCliArgv(target, [...args, '--json'], local);
		if (!argv) throw new RelayCliError('not_installed', 'gjetr-relay was not found on this machine');
		return argv;
	}

	/** One call; its JSON object, or a {@link RelayCliError}. */
	async run(args: readonly string[]): Promise<Record<string, unknown>> {
		const argv = await this.argv(args);
		const ssh = this.options.target.target === 'ssh';
		return new Promise((resolve, reject) => {
			let process: HcProcess;
			try {
				process = this.options.spawn(argv);
			} catch (error) {
				reject(new RelayCliError('failed', error instanceof Error ? error.message : String(error)));
				return;
			}
			const out = new TextDecoder();
			const err = new TextDecoder();
			let stdout = '';
			let stderr = '';
			let settled = false;
			const timer = this.options.timers.set(() => {
				if (settled) return;
				settled = true;
				process.kill();
				reject(new RelayCliError('timeout', `gjetr-relay ${args[0] ?? ''} did not answer`));
			}, this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
			process.onStdout((chunk) => {
				stdout += utf8(chunk, out);
			});
			process.onStderr((chunk) => {
				stderr = (stderr + utf8(chunk, err)).slice(-4000);
			});
			process.onExit((exit) => {
				if (settled) return;
				settled = true;
				this.options.timers.clear(timer);
				try {
					resolve(parseCliOutput(stdout, stderr, exit, ssh));
				} catch (error) {
					reject(error instanceof Error ? error : new Error(String(error)));
				}
			});
			process.end();
		});
	}

	/**
	 * A call that prints NDJSON (`pair --wait`): each object as it comes.
	 * With `holdStdin`, stdin stays open until cancel closes it, for
	 * `--watch-stdin`: over `ssh -T` the remote command has no terminal to
	 * hang up, so stdin's end is the only cancel that reaches it.
	 */
	async stream(
		args: readonly string[],
		onEvent: (event: Record<string, unknown>) => void,
		options: { holdStdin?: boolean } = {},
	): Promise<RelayCliStream> {
		const argv = await this.argv(args);
		const ssh = this.options.target.target === 'ssh';
		const process = this.options.spawn(argv);
		const out = new TextDecoder();
		const err = new TextDecoder();
		let pending = '';
		let stderr = '';
		let cancelled = false;
		let failure: RelayCliError | null = null;
		const line = (text: string): void => {
			const value = jsonObject(text);
			if (!value) return;
			const error = cliError(value);
			if (error) failure = error;
			else onEvent(value);
		};
		process.onStdout((chunk) => {
			pending += utf8(chunk, out);
			let newline = pending.indexOf('\n');
			while (newline >= 0) {
				line(pending.slice(0, newline));
				pending = pending.slice(newline + 1);
				newline = pending.indexOf('\n');
			}
		});
		process.onStderr((chunk) => {
			stderr = (stderr + utf8(chunk, err)).slice(-4000);
		});
		const done = new Promise<void>((resolve, reject) => {
			process.onExit((exit) => {
				if (pending.trim()) line(pending);
				pending = '';
				if (cancelled) resolve();
				else if (failure) reject(failure);
				else if (exit.code === 0) resolve();
				else {
					try {
						parseCliOutput('', stderr, exit, ssh);
						resolve();
					} catch (error) {
						reject(error instanceof Error ? error : new Error(String(error)));
					}
				}
			});
		});
		if (!options.holdStdin) process.end();
		return {
			done,
			cancel: () => {
				cancelled = true;
				// Either reaches the remote command as its stdin's end:
				// ssh passes the EOF on, and sshd closes the command's
				// stdin when the kill drops the connection.
				if (options.holdStdin) process.end();
				process.kill();
			},
		};
	}
}
