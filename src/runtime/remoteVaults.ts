/**
 * Where this vault is on each SSH runtime's host (issue #124): the vault's
 * id and marker, and the search, run once per runtime and kept for as long
 * as the plugin runs.
 *
 * - **Empty path field.** The connection waits for the search before it
 *   builds its scope ({@link RemoteVaults.prepare}), and the endpoint it
 *   publishes carries the path found, so scoping, folder actions, the agent
 *   probe and spawns all use it. Found once, a path is reused by every later
 *   connection of the runtime without asking the host again; "Search again"
 *   in its settings forgets it. A search that found nothing, or got no
 *   answer, is asked again at the next connection.
 * - **Typed path.** It wins, and connecting does not wait: the same command
 *   checks it in the background, once per path, and a path that does not
 *   exist, or holds another vault's marker, is reported with where this
 *   vault is instead.
 *
 * Both SSH kinds share it (herdr and herdr-core). A WSL runtime has no part
 * in it: its vault path is the vault's own, as WSL mounts it
 * (`runtimeVaultPath`), with nothing to search.
 */

import { endpointOf, type Endpoint } from '../connection';
import type { RunCommand } from '../herdr/ssh';
import {
	foundPathOf,
	isVaultId,
	isWindowsHostBinary,
	parseVaultSearch,
	readVaultMarker,
	settleVaultId,
	vaultMarkerText,
	vaultSearchArgs,
	vaultStateOf,
	type RemoteVaultState,
	type VaultSearchInput,
} from '../remoteVault';
import type { RuntimeConfig } from '../runtimes';

/** How long one search may take, ssh's own connect timeout included. */
export const VAULT_SEARCH_TIMEOUT_MS = 20_000;

/** What {@link VaultIdentity} reads and writes. */
export interface VaultIdentityDeps {
	/** The marker file's text, or null when there is none. */
	readMarker(): Promise<string | null>;
	writeMarker(text: string): Promise<void>;
	/** The id in the plugin's settings, if any. */
	settingsId(): string | null;
	/** Stores the id in the settings and saves them. */
	saveSettingsId(id: string): Promise<void>;
	random?: () => number;
}

/**
 * This vault's id, settled between the marker file and the settings
 * (`settleVaultId`) and written to whichever lacks it, once; a failure to
 * write is tried again next time.
 */
export class VaultIdentity {
	private settled: Promise<string> | null = null;

	constructor(private readonly deps: VaultIdentityDeps) {}

	id(): Promise<string> {
		this.settled ??= this.settle().catch((error: unknown) => {
			this.settled = null;
			throw error;
		});
		return this.settled;
	}

	/** The settings changed from outside (a sync): settle again on next use. */
	forget(): void {
		this.settled = null;
	}

	private async settle(): Promise<string> {
		let text: string | null = null;
		try {
			text = await this.deps.readMarker();
		} catch {
			text = null;
		}
		const stored = this.deps.settingsId();
		const { id, writeFile, writeSettings } = settleVaultId(
			text === null ? null : readVaultMarker(text),
			isVaultId(stored) ? stored : null,
			this.deps.random,
		);
		if (writeSettings) await this.deps.saveSettingsId(id);
		if (writeFile) await this.deps.writeMarker(vaultMarkerText(id));
		return id;
	}
}

export interface RemoteVaultsDeps {
	/** `ssh.ts`'s runner: no shell on this side, killed on timeout, empty on failure. */
	run: RunCommand;
	/** This vault's id (the marker is written on the way). */
	vaultId(): Promise<string>;
	/** This vault's folder name. */
	vaultName(): string;
	/** This vault's config folder name (`Vault#configDir`). */
	configDir(): string;
	/** A runtime's state moved: a search started, or its answer came. */
	changed(runtimeId: string, state: RemoteVaultState): void;
	timeoutMs?: number;
	sshBinary?: string;
}

/** One runtime's search: what it was asked, and what it found. */
interface Entry {
	/** The runtime's side of the question: {@link whereOf}. */
	where: string;
	/** All of it: the runtime's side, the vault's id and its name. */
	key: string;
	state: RemoteVaultState;
	pending: Promise<RemoteVaultState> | null;
}

/** The runtime's side of a search: the host, the path asked, and whether the host is Windows. */
function whereOf(runtime: Pick<RuntimeConfig, 'host' | 'binary' | 'remoteVaultPath'>): string {
	return JSON.stringify([runtime.host.trim(), runtime.remoteVaultPath.trim(), isWindowsHostBinary(runtime.binary)]);
}

/** A state worth keeping for the next connection; the rest are asked again. */
function settled(state: RemoteVaultState): boolean {
	return state.kind !== 'failed' && state.kind !== 'not-found' && state.kind !== 'searching';
}

export class RemoteVaults {
	private readonly entries = new Map<string, Entry>();

	constructor(private readonly deps: RemoteVaultsDeps) {}

	/** What is known of a runtime's vault, or null when nothing was asked yet (or the runtime changed). */
	state(runtime: Pick<RuntimeConfig, 'id' | 'target' | 'host' | 'binary' | 'remoteVaultPath'>): RemoteVaultState | null {
		if (runtime.target !== 'ssh') return null;
		const entry = this.entries.get(runtime.id);
		// An entry for another host or path is not this runtime's any more.
		return entry && entry.where === whereOf(runtime) ? entry.state : null;
	}

	/**
	 * The runtime as a connection should use it: with the path found filled
	 * in while its own field is empty. Synchronous, from what is known.
	 */
	apply<R extends RuntimeConfig>(runtime: R): R {
		if (runtime.target !== 'ssh' || runtime.remoteVaultPath.trim()) return runtime;
		const found = foundPathOf(this.state(runtime));
		return found ? { ...runtime, remoteVaultPath: found } : runtime;
	}

	/**
	 * A connection's endpoint, ready for its scope: an SSH runtime with an
	 * empty path waits for the search (or reuses what it found); one with a
	 * typed path is checked in the background and returned as it is. Never
	 * throws.
	 */
	async prepare(endpoint: Endpoint): Promise<Endpoint> {
		const runtime = endpoint.runtime;
		if (runtime.target !== 'ssh' || !runtime.host.trim()) return endpoint;
		if (runtime.remoteVaultPath.trim()) {
			void this.check(runtime);
			return endpoint;
		}
		const found = foundPathOf(await this.check(runtime));
		return found ? endpointOf({ ...runtime, remoteVaultPath: found }) : endpoint;
	}

	/**
	 * Asks the host, or answers from what it said before. `again` forgets a
	 * kept answer first (the settings' "Search again").
	 */
	async check(runtime: Readonly<RuntimeConfig>, again = false): Promise<RemoteVaultState> {
		const host = runtime.host.trim();
		if (runtime.target !== 'ssh' || !host) return { kind: 'not-found' };
		let id: string;
		try {
			id = await this.deps.vaultId();
		} catch (error) {
			return this.publish(runtime.id, { kind: 'failed', error: `the vault's id could not be written: ${(error as Error).message}` });
		}
		const name = this.deps.vaultName();
		const configDir = this.deps.configDir();
		const where = whereOf(runtime);
		const key = JSON.stringify([where, id, name, configDir]);
		const known = this.entries.get(runtime.id);
		if (known?.key === key && !again) {
			if (known.pending) return known.pending;
			if (settled(known.state)) return known.state;
		}
		const entry: Entry = { where, key, state: { kind: 'searching' }, pending: null };
		this.entries.set(runtime.id, entry);
		this.deps.changed(runtime.id, entry.state);
		const pending = this.search(host, runtime, { id, path: runtime.remoteVaultPath, name, configDir }).then((state) => {
			entry.pending = null;
			// A later search of the same runtime replaced this one: its answer stands.
			if (this.entries.get(runtime.id) !== entry) return state;
			entry.state = state;
			this.deps.changed(runtime.id, state);
			return state;
		});
		entry.pending = pending;
		return pending;
	}

	/** Forgets runtimes no longer in the registry. */
	retain(ids: Iterable<string>): void {
		const keep = new Set(ids);
		for (const id of [...this.entries.keys()]) if (!keep.has(id)) this.entries.delete(id);
	}

	/** A state that belongs to no search (the vault's id could not be settled): told, not kept. */
	private publish(runtimeId: string, state: RemoteVaultState): RemoteVaultState {
		this.deps.changed(runtimeId, state);
		return state;
	}

	private async search(
		host: string,
		runtime: Readonly<RuntimeConfig>,
		input: VaultSearchInput,
	): Promise<RemoteVaultState> {
		const controller = new AbortController();
		let stdout = '';
		try {
			stdout = await this.deps.run(
				this.deps.sshBinary ?? 'ssh',
				vaultSearchArgs(host, input, isWindowsHostBinary(runtime.binary)),
				{ signal: controller.signal, timeoutMs: this.deps.timeoutMs ?? VAULT_SEARCH_TIMEOUT_MS },
			);
		} catch {
			stdout = '';
		}
		return vaultStateOf(input.path, parseVaultSearch(stdout), host);
	}
}
