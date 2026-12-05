/**
 * One assembly of a multiplexer pane's controls (`src/native/agentControls.ts`),
 * over a fake wire: the views' prompt behind the pane gate, the settings
 * driver's not, the driver's gate owner the client the gate keys on, start
 * defaults only where a caller injects them, Stop only where a caller adds it.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { multiplexerControls, type PaneWire } from '../src/native/agentControls';
import { CHANGING_REASON, PANE_GATE, BUSY_REASON, type PaneClaim } from '../src/native/paneGate';
import type { KeySender, PromptClient, PromptSender } from '../src/native/promptSender';
import type { ScreenAccess } from '../src/native/screenAccess';
import type { ScreenSettingsDeps } from '../src/native/screenSettings';
import { CLAUDE_FORMAT } from '../src/agents/claude/format';
import { endpointOf } from '../src/connection';
import type { HerdrClient } from '../src/herdr/client';
import { createHerdrKind } from '../src/runtime/herdrKind';
import { defaultLocalRuntime, newRuntime } from '../src/runtimes';

const captured = vi.hoisted(() => ({ deps: [] as unknown[] }));

vi.mock('../src/native/screenSettings', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../src/native/screenSettings')>();
	return {
		...actual,
		screenSettingsSender: (deps: ScreenSettingsDeps) => {
			captured.deps.push(deps);
			return actual.screenSettingsSender(deps);
		},
	};
});

/** The driver's dependencies the last session settings sender was built with. */
function lastDeps(): ScreenSettingsDeps {
	return captured.deps[captured.deps.length - 1] as ScreenSettingsDeps;
}

/** A wire that logs every send and press, by which client it went over. */
function fakeWire() {
	const log: string[] = [];
	const name = (client: () => PromptClient | null): string => (client() === null ? 'none' : 'client');
	const wire: PaneWire = {
		prompt: (client): PromptSender => ({
			send: (paneId, text) => {
				log.push(`prompt ${paneId} ${text} over ${name(client)}`);
				return Promise.resolve();
			},
			imagesUnavailable: () => null,
		}),
		keys: (client): KeySender => ({
			sendKeys: (paneId, keys) => {
				log.push(`keys ${paneId} ${keys.join(' ')} over ${name(client)}`);
				return Promise.resolve();
			},
		}),
		screen: () => ({}) as ScreenAccess,
		status: () => (paneId) => {
			log.push(`status ${paneId}`);
			return Promise.resolve('working');
		},
	};
	return { wire, log };
}

const claims: PaneClaim[] = [];

afterEach(() => {
	for (const claim of claims.splice(0)) claim.release(false);
	captured.deps.length = 0;
});

describe('multiplexerControls', () => {
	it('puts the views’ prompt behind the pane gate', async () => {
		const { wire, log } = fakeWire();
		const client = { request: () => Promise.resolve() } as unknown as PromptClient;
		const controls = multiplexerControls(wire, () => client);
		expect(controls.prompt.blocked?.('p1')).toBeNull();
		claims.push(PANE_GATE.claim(client, 'p1'));
		expect(controls.prompt.blocked?.('p1')).toBe(CHANGING_REASON);
		await expect(controls.prompt.send('p1', 'hi')).rejects.toThrow(CHANGING_REASON);
		expect(log).toEqual([]);
		// Images are asked of the wire's own sender.
		expect(controls.prompt.imagesUnavailable?.('p1')).toBeNull();
	});

	it('gives the settings driver the wire’s ungated prompt, keyed on the same client', async () => {
		const { wire, log } = fakeWire();
		const client = { request: () => Promise.resolve() } as unknown as PromptClient;
		const controls = multiplexerControls(wire, () => client);
		const sender = controls.sessionSettings?.(CLAUDE_FORMAT);
		expect(sender).not.toBeNull();
		const deps = lastDeps();
		// The gate owner is the very client object the views' gate keys on.
		expect(deps.owner()).toBe(client);
		claims.push(PANE_GATE.claim(client, 'p1'));
		expect(sender?.unavailable?.('p1')).toBe(BUSY_REASON);
		// The driver holds the pane itself: its own prompt goes through the claim.
		await deps.prompt.send('p1', '/model');
		expect(log).toEqual(['prompt p1 /model over client']);
		// The driver reads status and screen from the same controls.
		expect(deps.screen).toBe(controls.screen);
		await expect(deps.status('p1')).resolves.toBe('working');
		expect(deps.models).toBe(CLAUDE_FORMAT.models);
		expect(deps.modeLabels).toBe(CLAUDE_FORMAT.modeLabels);
	});

	it('builds no settings sender for an agent whose format reads no pickers', () => {
		const { wire } = fakeWire();
		const controls = multiplexerControls(wire, () => null);
		expect(controls.sessionSettings?.(null)).toBeNull();
		expect(controls.sessionSettings?.({ ...CLAUDE_FORMAT, screenSettings: undefined })).toBeNull();
		expect(captured.deps).toEqual([]);
	});

	it('takes start defaults only from the caller, asked per format at build time', () => {
		const { wire } = fakeWire();
		expect(multiplexerControls(wire, () => null).sessionSettings?.(CLAUDE_FORMAT)).not.toBeNull();
		expect('startDefaults' in lastDeps()).toBe(false);

		const defaults = () => Promise.resolve(null);
		const asked: string[] = [];
		const controls = multiplexerControls(wire, () => null, {
			startDefaults: (format) => {
				asked.push(format.agent);
				return format.agent === 'claude' ? defaults : undefined;
			},
		});
		expect(asked).toEqual([]);
		controls.sessionSettings?.(CLAUDE_FORMAT);
		expect(asked).toEqual(['claude']);
		expect(lastDeps().startDefaults).toBe(defaults);
		controls.sessionSettings?.({ ...CLAUDE_FORMAT, agent: 'other' });
		expect('startDefaults' in lastDeps()).toBe(false);
	});

	it('has no interrupt, responder or context breakdown of its own', () => {
		const { wire } = fakeWire();
		const controls = multiplexerControls(wire, () => null);
		expect('interrupt' in controls.prompt).toBe(false);
		expect(controls.responder).toBeUndefined();
		expect('contextUsage' in controls).toBe(false);
	});

	it('lets a caller wrap the views’ prompt and add Stop, still behind the gate', async () => {
		const { wire, log } = fakeWire();
		const client = { request: () => Promise.resolve() } as unknown as PromptClient;
		const controls = multiplexerControls(wire, () => client, {
			prompt: ({ typer, keys, status }) => {
				const inner = typer(() => client);
				return {
					send: (paneId, text) => inner.send(paneId, `wrapped ${text}`),
					interrupt: async (paneId) => {
						await status(paneId);
						await keys.sendKeys(paneId, ['Escape']);
					},
				};
			},
		});
		await controls.prompt.send('p1', 'hi');
		await controls.prompt.interrupt?.('p1');
		expect(log).toEqual(['prompt p1 wrapped hi over client', 'status p1', 'keys p1 Escape over client']);
		claims.push(PANE_GATE.claim(client, 'p1'));
		await expect(controls.prompt.send('p1', 'later')).rejects.toThrow(CHANGING_REASON);
		// The settings driver still types with the wire's own sender, not the wrap.
		controls.sessionSettings?.(CLAUDE_FORMAT);
		await lastDeps().prompt.send('p1', '/effort');
		expect(log[log.length - 1]).toBe('prompt p1 /effort over client');
	});
});

describe('the herdr kind’s start defaults', () => {
	const herdr = createHerdrKind({
		extraPath: () => '',
		vaultPath: () => '/v',
		onUnsupportedMethod: () => undefined,
		isPublished: () => true,
	});
	const local = endpointOf(defaultLocalRuntime());
	const overSsh = endpointOf({ ...newRuntime('herdr', 'ssh', []), host: 'lasse@xl' });
	const client = { request: () => Promise.resolve() } as unknown as HerdrClient;

	it('reads Claude’s settings on this machine for a local herdr while it is connected', () => {
		herdr.controls(local, () => client).sessionSettings?.(CLAUDE_FORMAT);
		expect(typeof lastDeps().startDefaults).toBe('function');
	});

	it('reads none for a herdr over SSH, whose files are on another machine', () => {
		herdr.controls(overSsh, () => client).sessionSettings?.(CLAUDE_FORMAT);
		expect(lastDeps().startDefaults).toBeUndefined();
	});

	it('reads none while the local herdr has no connection, asked when the driver is built', () => {
		let current: HerdrClient | null = null;
		const controls = herdr.controls(local, () => current);
		controls.sessionSettings?.(CLAUDE_FORMAT);
		expect(lastDeps().startDefaults).toBeUndefined();
		current = client;
		controls.sessionSettings?.(CLAUDE_FORMAT);
		expect(typeof lastDeps().startDefaults).toBe('function');
	});
});
