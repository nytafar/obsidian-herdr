/**
 * A controlled agent's child (`src/claude/controlledAgent.ts`) fed by hand:
 * live lines in, writes recorded, tail reads answered when the test says.
 */

import type { ControlledChild } from '../../src/claude/controlledAgent';
import type { ClaudeChild } from '../../src/claude/process';
import { settle } from './fakeHc';

interface Deferred {
	resolve(lines: string[]): void;
	reject(error: Error): void;
}

export class FakeControlledChild implements ControlledChild {
	readonly pid = undefined;
	readonly written: string[] = [];
	readonly reads: Deferred[] = [];
	ended = false;
	detached = false;
	private readonly outs: ((chunk: Uint8Array) => void)[] = [];
	private readonly exits: ((code: number | null, signal: string | null) => void)[] = [];
	readonly stdin: NonNullable<ClaudeChild['stdin']> = {
		write: (chunk) => {
			this.written.push(chunk);
			return true;
		},
		end: () => {
			this.ended = true;
		},
		on: () => undefined,
	};
	readonly stdout: NonNullable<ClaudeChild['stdout']> = { on: (_event, handler) => this.outs.push(handler) };
	readonly stderr: NonNullable<ClaudeChild['stderr']> = { on: () => undefined };

	constructor(readonly resync: () => void) {}

	on(event: 'exit' | 'error', handler: never): this {
		if (event === 'exit') this.exits.push(handler);
		return this;
	}

	kill(): boolean {
		this.ended = true;
		return true;
	}

	detach(): void {
		this.detached = true;
	}

	readTail(): Promise<{ lines: string[] }> {
		return new Promise((resolve, reject) => this.reads.push({ resolve: (lines) => resolve({ lines }), reject }));
	}

	/** One line from Claude, live. */
	line(text: string): void {
		for (const handler of this.outs) handler(Buffer.from(`${text}\n`));
	}

	/** The terminal is gone (killed, finished). */
	exit(): void {
		for (const handler of this.exits) handler(null, 'killed');
	}

	/** The oldest tail read, answered. */
	async tail(lines: string[]): Promise<void> {
		this.reads.shift()?.resolve(lines);
		await settle();
	}

	/** What went in, as parsed objects. */
	sent(): Record<string, unknown>[] {
		return this.written.map((line) => JSON.parse(line) as Record<string, unknown>);
	}
}

