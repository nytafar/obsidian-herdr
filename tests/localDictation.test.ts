/** Claude voice on this machine, whatever runtime Obsidian is connected to. */

import { describe, expect, it } from 'vitest';
import { LocalDictation } from '../src/runtime/localDictation';

function setup(options: { platform?: string; hc?: string | null; lacks?: string } = {}) {
	const state = { changed: 0, disposed: 0, connected: 0 };
	const local = new LocalDictation({
		platform: options.platform ?? 'linux',
		findHc: async () => (options.hc === undefined ? '/usr/bin/hc' : options.hc),
		env: () => ({}),
		cwd: () => '/vault',
		changed: () => void state.changed++,
		connect: () => {
			state.connected++;
			return {
				ping: async () => ({}) as never,
				request: async <T>(): Promise<T> => ({ code: 0, stdout: btoa(options.lacks ?? '') }) as T,
				dispose: () => void state.disposed++,
			};
		},
	});
	return { local, state };
}

describe('dictation on this machine', () => {
	it('is offered once this machine says it can, in the vault’s folder', async () => {
		const { local, state } = setup();
		expect(local.host()).toBeNull();
		await local.start();
		expect(local.host()).toMatchObject({ id: 'this-machine', cwd: '/vault' });
		expect(state.changed).toBe(1);
		local.dispose();
		expect(local.host()).toBeNull();
		expect(state.disposed).toBe(1);
	});

	it('leaves it to the connected runtime where this machine cannot', async () => {
		const { local, state } = setup({ lacks: 'signin' });
		await local.start();
		expect(local.host()).toBeNull();
		expect(state.disposed).toBe(1);
	});

	it('records the microphone itself on Windows', async () => {
		const { local } = setup({ platform: 'win32' });
		await local.start();
		expect(local.host()).toMatchObject({ id: 'this-machine', windows: true });
		const linux = setup();
		await linux.local.start();
		expect(linux.local.host()?.windows).toBeUndefined();
	});

	it('starts nothing without hc, or off Linux and Windows', async () => {
		for (const options of [{ hc: null }, { platform: 'darwin' }]) {
			const { local, state } = setup(options);
			await local.start();
			expect(local.host()).toBeNull();
			expect(state.connected).toBe(0);
		}
	});
});
