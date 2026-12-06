/**
 * Intents and the ledger (spec 0.12.0, §6.2, §10.3, §21.2, §21.4): an intent
 * is sent once, a lost receipt is `unconfirmed` until evidence, and the
 * ledger never sends.
 */

import { describe, expect, it } from 'vitest';
import {
	gjetrMessageId,
	IntentLedger,
	messageOrigin,
	parseGjetrMessageId,
	type AgentIntent,
	type LedgerEntry,
} from '../src/agentSession/intent';
import type { RequestKey } from '../src/agentSession/ref';

const prompt = (intentId: string): AgentIntent => ({ type: 'prompt', intentId, text: 'hi' });
const answer = (intentId: string, request: RequestKey): AgentIntent => ({
	type: 'answer',
	intentId,
	request,
	answer: { type: 'allow' },
});
const KEY: RequestKey = { bindingId: 'b', generation: 1, requestId: 0 };

describe('client message ids (§21.4)', () => {
	it('writes gjetr:<client>:<intent> and reads it back', () => {
		const id = gjetrMessageId('client-1', 'intent-1');
		expect(id).toBe('gjetr:client-1:intent-1');
		expect(parseGjetrMessageId(id)).toEqual({ clientId: 'client-1', intentId: 'intent-1' });
	});

	it('keeps a client id with a colon apart from the intent id', () => {
		const id = gjetrMessageId('a:b', 'x:y');
		expect(parseGjetrMessageId(id)).toEqual({ clientId: 'a:b', intentId: 'x:y' });
	});

	it('reads nothing from an id Gjetr did not write', () => {
		expect(parseGjetrMessageId('3f0c8a51-uuid')).toBeNull();
		expect(parseGjetrMessageId(null)).toBeNull();
		expect(parseGjetrMessageId('gjetr:')).toBeNull();
		expect(parseGjetrMessageId('gjetr:client:')).toBeNull();
	});

	it('tells a Gjetr message, one from elsewhere, and one of unknown origin apart', () => {
		expect(messageOrigin(gjetrMessageId('c', 'i'))).toBe('gjetr');
		expect(messageOrigin('2b9f8b8e-tui-uuid')).toBe('elsewhere');
		expect(messageOrigin(null)).toBe('unknown');
	});
});

describe('IntentLedger', () => {
	it('records an intent as sent, with its generation and epoch, once', () => {
		const ledger = new IntentLedger();
		const entry = ledger.record(prompt('i1'), 2, 5);
		expect(entry).toMatchObject({ state: 'sent', generation: 2, epoch: 5, receipt: null });
		expect(ledger.record(prompt('i1'), 3, 6)).toBe(entry);
		expect(ledger.all()).toHaveLength(1);
	});

	it('takes a call receipt only while sent', () => {
		const ledger = new IntentLedger();
		ledger.record(prompt('i1'), 1, 1);
		expect(ledger.receipt('i1', { status: 'accepted', turnId: 't1' })).toBe(true);
		expect(ledger.get('i1')).toMatchObject({ state: 'accepted', turnId: 't1' });
		expect(ledger.receipt('i1', { status: 'rejected', code: 'agent-refused', message: 'no' })).toBe(false);
		expect(ledger.get('i1')?.state).toBe('accepted');
	});

	it('on a break, every sent intent of that epoch is unconfirmed, and no call receipt resolves it', () => {
		const ledger = new IntentLedger();
		ledger.record(prompt('i1'), 1, 1);
		ledger.record(prompt('i2'), 1, 2);
		ledger.record(prompt('i3'), 1, 1);
		ledger.receipt('i3', { status: 'accepted', turnId: 't' });
		const changed = ledger.broken(1, 'Not connected to Codex.');
		expect(changed.map((e) => e.intent.intentId)).toEqual(['i1']);
		expect(ledger.get('i1')?.state).toBe('unconfirmed');
		expect(ledger.get('i2')?.state).toBe('sent');
		expect(ledger.get('i3')?.state).toBe('accepted');
		// A late receipt is not evidence.
		expect(ledger.receipt('i1', { status: 'accepted', turnId: 't' })).toBe(false);
		expect(ledger.get('i1')?.state).toBe('unconfirmed');
	});

	it('accepts an unconfirmed prompt on a user message carrying its id', () => {
		const ledger = new IntentLedger();
		ledger.record(prompt('i1'), 1, 1);
		ledger.broken(1, 'broke');
		expect(ledger.delivered('i1', 'turn-9')).not.toBeNull();
		expect(ledger.get('i1')).toMatchObject({ state: 'accepted', turnId: 'turn-9' });
		expect(ledger.delivered('i1', 'turn-9')).toBeNull();
	});

	it('settles every open answer to a resolved request, and nothing else', () => {
		const ledger = new IntentLedger();
		ledger.record(answer('a1', KEY), 1, 1);
		ledger.broken(1, 'broke');
		ledger.record(answer('a2', KEY), 1, 2);
		ledger.record(answer('a3', { ...KEY, requestId: '0' }), 1, 2);
		ledger.record(prompt('p1'), 1, 2);
		expect(ledger.openAnswers(KEY).map((e) => e.intent.intentId)).toEqual(['a1', 'a2']);
		const settled = ledger.resolved(KEY);
		expect(settled.map((e) => e.intent.intentId)).toEqual(['a1', 'a2']);
		expect(ledger.get('a3')?.state).toBe('sent');
		expect(ledger.get('p1')?.state).toBe('sent');
		expect(ledger.openAnswers(KEY)).toEqual([]);
	});

	it('a user message is no evidence for an answer, and a resolved request none for a prompt', () => {
		const ledger = new IntentLedger();
		ledger.record(answer('a1', KEY), 1, 1);
		expect(ledger.delivered('a1', 't')).toBeNull();
		expect(ledger.get('a1')?.state).toBe('sent');
	});

	it('forgets a generation, and says what was still open', () => {
		const ledger = new IntentLedger();
		ledger.record(prompt('i1'), 1, 1);
		ledger.record(prompt('i2'), 1, 1);
		ledger.receipt('i2', { status: 'accepted' });
		ledger.record(prompt('i3'), 2, 3);
		expect(ledger.endGeneration(1).map((e) => e.intent.intentId)).toEqual(['i1']);
		expect(ledger.all().map((e) => e.intent.intentId)).toEqual(['i3']);
	});

	it('tells its listeners every change', () => {
		const ledger = new IntentLedger();
		const heard: string[] = [];
		const off = ledger.on((entry: LedgerEntry) => heard.push(`${entry.intent.intentId}:${entry.state}`));
		ledger.record(prompt('i1'), 1, 1);
		ledger.broken(1, 'x');
		ledger.delivered('i1', 't');
		off();
		ledger.record(prompt('i2'), 1, 1);
		expect(heard).toEqual(['i1:sent', 'i1:unconfirmed', 'i1:accepted']);
	});
});
