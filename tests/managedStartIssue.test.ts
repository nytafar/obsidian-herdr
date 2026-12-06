import { describe, expect, it } from 'vitest';
import { PREFLIGHT_NOT_RUN } from '../src/hc/managedAgents';
import { managedStartIssue } from '../src/runtime/herdrCoreKind';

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
