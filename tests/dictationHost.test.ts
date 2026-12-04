/**
 * Where Claude Code's voice dictates over a connection (#199): the kind
 * answers. herdr-core dictates on the runtime's machine, in the vault's
 * folder there; on another machine never this one's path. herdr and claude
 * have no host of their own (this machine's `LocalDictation` comes first,
 * `localDictation.test.ts`).
 */

import { describe, expect, it } from 'vitest';
import { endpointOf, type Connection } from '../src/connection';
import { createHerdrCoreKind } from '../src/runtime/herdrCoreKind';
import { createHerdrKind } from '../src/runtime/herdrKind';
import { newRuntime } from '../src/runtimes';

const core = createHerdrCoreKind({
	extraPath: () => '',
	spawnEnv: () => ({}),
	vaultPath: () => '/vault',
	vaultName: () => 'vault',
	onMismatch: () => undefined,
	currentScope: () => null,
});

function connection(runtime: ReturnType<typeof newRuntime>, sent: string[]): Connection {
	const client = {
		request: (method: string) => {
			sent.push(method);
			return Promise.resolve({});
		},
	};
	return { endpoint: endpointOf(runtime), client } as unknown as Connection;
}

describe('the dictation host', () => {
	it('is the local herdr-core in this vault, over its client', async () => {
		const sent: string[] = [];
		const runtime = { ...newRuntime('herdr-core', 'local', []), id: 'core' };
		const host = core.dictationHost?.(connection(runtime, sent) as never, '/vault');
		expect(host?.id).toBe('core');
		expect(host?.cwd).toBe('/vault');
		await host?.request('voice.status');
		expect(sent).toEqual(['voice.status']);
	});

	it('is the remote vault folder over SSH, empty when none is set', () => {
		const remote = { ...newRuntime('herdr-core', 'ssh', []), id: 'asher', host: 'asher', remoteVaultPath: '/srv/vault' };
		expect(core.dictationHost?.(connection(remote, []) as never, '/vault').cwd).toBe('/srv/vault');
		const unset = { ...remote, remoteVaultPath: '' };
		expect(core.dictationHost?.(connection(unset, []) as never, '/vault').cwd).toBe('');
	});

	it('is absent for herdr', () => {
		const herdr = createHerdrKind({
			extraPath: () => '',
			vaultPath: () => '/vault',
			onUnsupportedMethod: () => undefined,
			isPublished: () => true,
		});
		expect('dictationHost' in herdr).toBe(false);
	});
});
