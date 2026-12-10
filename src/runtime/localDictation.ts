/**
 * Claude voice on this machine, whatever runtime Obsidian is connected to: a
 * connection of its own to the local herdr-core, used for dictation only.
 * Offered once this machine has said it can dictate; until then, and where it
 * cannot, the connected runtime is asked instead (`main.ts`).
 *
 * Linux, where Claude hears the take through PipeWire, and Windows, where
 * Claude records this machine's microphone itself. Desktop only: it starts
 * `hc`.
 */

import { HcClient } from '../hc/client';
import type { HcEnv } from '../hc/connection';
import { spawnHcProcess } from '../hc/spawnProcess';
import { claudeVoiceLacks, type DictationHost } from '../voice/claudeVoice';

export interface LocalDictationOptions {
	platform: string;
	/** This machine's `hc`; null when there is none. */
	findHc(): Promise<string | null>;
	env(): HcEnv;
	/** The vault's folder here. */
	cwd(): string;
	/** It can be used now. */
	changed(): void;
	/** Opens the connection; injected in tests. */
	connect?: (path: string, env: HcEnv) => Pick<HcClient, 'ping' | 'request' | 'dispose'>;
}

const connectHc = (path: string, env: HcEnv): HcClient => new HcClient({ argv: [path, 'connect'], env, spawn: spawnHcProcess });

export class LocalDictation {
	private client: Pick<HcClient, 'ping' | 'request' | 'dispose'> | null = null;
	private ready = false;
	private disposed = false;

	constructor(private readonly options: LocalDictationOptions) {}

	/** Looks for `hc`, and asks this machine whether it can dictate. */
	async start(): Promise<void> {
		const { options } = this;
		if ((options.platform !== 'linux' && options.platform !== 'win32') || this.client) return;
		const path = await options.findHc();
		if (!path || this.disposed) return;
		const client = (options.connect ?? connectHc)(path, options.env());
		this.client = client;
		const lacks = await claudeVoiceLacks(this.hostOver(client)).catch(() => 'no answer');
		if (this.disposed) return;
		if (lacks !== null) {
			client.dispose();
			this.client = null;
			return;
		}
		this.ready = true;
		options.changed();
	}

	/** The local host; null where it cannot dictate. */
	host(): DictationHost | null {
		return this.ready && this.client ? this.hostOver(this.client) : null;
	}

	private hostOver(client: Pick<HcClient, 'ping' | 'request'>): DictationHost {
		return {
			id: 'this-machine',
			cwd: this.options.cwd(),
			...(this.options.platform === 'win32' ? { windows: true } : {}),
			request: async <T>(method: string, params?: unknown): Promise<T> => {
				// Opens it again where `hc` was restarted since.
				await client.ping();
				return client.request<T>(method, params);
			},
		};
	}

	dispose(): void {
		this.disposed = true;
		this.ready = false;
		this.client?.dispose();
		this.client = null;
	}
}
