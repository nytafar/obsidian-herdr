import { describe, expect, it } from 'vitest';
import { PREFLIGHT_NOT_RUN } from '../src/hc/managedAgents';
import { managedCodexStatusLine, managedStartIssue } from '../src/runtime/herdrCoreKind';

describe('Codex (managed) on offer (spec 0.12.0, §11.1)', () => {
	it('is offered once the connection passed its preflight', () => {
		expect(managedStartIssue(null, { startIssue: () => null })).toBeNull();
	});
	it('says why while the platform rule refuses', () => {
		expect(managedStartIssue('not here', { startIssue: () => null })).toBe('not here');
	});
	it('says the preflight has not run without a connection', () => {
		expect(managedStartIssue(null, undefined)).toBe(PREFLIGHT_NOT_RUN);
	});
	it('gives the preflight reason when it failed', () => {
		expect(managedStartIssue(null, { startIssue: () => 'codex too old' })).toBe('codex too old');
	});
});

describe('the status line for managed Codex (§8.1, §11.1)', () => {
	it('says it is offered, with the Codex a start runs', () => {
		expect(managedCodexStatusLine({ state: 'offered', codex: '/usr/bin/codex', version: '0.174.0', note: null })).toEqual({
			text: 'Codex (managed): offered, Codex 0.174.0 at /usr/bin/codex.',
		});
	});
	it('warns of a Codex version it was not tested with', () => {
		expect(
			managedCodexStatusLine({ state: 'offered', codex: '/usr/bin/codex', version: '0.180.0', note: 'not tested with this Codex version' }),
		).toEqual({ text: 'Codex (managed): offered, Codex 0.180.0 at /usr/bin/codex, not tested with this Codex version.', warning: true });
	});
	it('gives the platform rule as it is', () => {
		expect(managedCodexStatusLine({ state: 'refused', reason: 'managed Codex is not available from this device yet' })).toEqual({
			text: 'Codex (managed): not offered, managed Codex is not available from this device yet.',
		});
	});
	it('says the preflight has not run, or is running', () => {
		expect(managedCodexStatusLine({ state: 'unchecked' }).text).toBe(`Codex (managed): not offered yet, ${PREFLIGHT_NOT_RUN}.`);
		expect(managedCodexStatusLine({ state: 'checking' }).text).toBe('Codex (managed): checking Codex on the agent host…');
	});
	it("warns with the preflight's reason when it failed", () => {
		expect(managedCodexStatusLine({ state: 'failed', reason: 'codex was not found on the agent host' })).toEqual({
			text: 'Codex (managed): not offered, codex was not found on the agent host.',
			warning: true,
		});
	});
});
