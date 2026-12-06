/**
 * The schema check behind `npm run codex:schema-check` (spec 0.12.0, §8.4):
 * a contract path is followed through `$ref`, `allOf`, `oneOf`/`anyOf`
 * (nullable fields), arrays and tagged unions, and what is gone is reported.
 * A small schema in the shape `codex app-server generate-json-schema` writes.
 */

import { describe, expect, it } from 'vitest';
import { checkContract, checkPath, formatReport } from '../scripts/codex/schemaCheck';
import type { WireContractEntry } from '../src/codex/wireContract';

const SCHEMA = {
	definitions: {
		ClientRequest: {
			oneOf: [
				{
					properties: {
						id: { $ref: '#/definitions/v2/RequestId' },
						method: { enum: ['thread/read'], type: 'string' },
						params: { $ref: '#/definitions/v2/ThreadReadParams' },
					},
				},
			],
		},
		ServerNotification: {
			oneOf: [
				{
					properties: {
						method: { enum: ['item/started'], type: 'string' },
						params: { $ref: '#/definitions/v2/ItemStartedNotification' },
					},
				},
			],
		},
		ServerRequest: {
			oneOf: [
				{
					properties: {
						method: { enum: ['item/commandExecution/requestApproval'], type: 'string' },
						params: { $ref: '#/definitions/CommandExecutionRequestApprovalParams' },
					},
				},
			],
		},
		CommandExecutionRequestApprovalParams: {
			properties: { itemId: { type: 'string' } },
		},
		CommandExecutionRequestApprovalResponse: {
			properties: { decision: { $ref: '#/definitions/Decision' } },
		},
		Decision: {
			oneOf: [
				{ enum: ['accept'], type: 'string' },
				{ properties: { acceptWithExecpolicyAmendment: { type: 'object' } }, type: 'object' },
				{ enum: ['decline'], type: 'string' },
			],
		},
		v2: {
			RequestId: { anyOf: [{ type: 'string' }, { type: 'integer' }] },
			ThreadReadParams: {
				properties: { threadId: { type: 'string' }, includeTurns: { type: 'boolean' } },
			},
			ThreadReadResponse: {
				properties: { thread: { $ref: '#/definitions/v2/Thread' } },
			},
			Thread: {
				properties: {
					id: { type: 'string' },
					name: { type: ['string', 'null'] },
					status: { $ref: '#/definitions/v2/ThreadStatus' },
					turns: { items: { $ref: '#/definitions/v2/Turn' }, type: 'array' },
				},
			},
			ThreadStatus: {
				oneOf: [
					{ properties: { type: { enum: ['idle'], type: 'string' } } },
					{
						properties: {
							type: { enum: ['active'], type: 'string' },
							activeFlags: { items: { $ref: '#/definitions/v2/Flag' }, type: 'array' },
						},
					},
				],
			},
			Flag: { enum: ['waitingOnApproval'], type: 'string' },
			Turn: {
				properties: {
					id: { type: 'string' },
					error: { anyOf: [{ $ref: '#/definitions/v2/TurnError' }, { type: 'null' }] },
					items: { items: { $ref: '#/definitions/v2/ThreadItem' }, type: 'array' },
				},
			},
			TurnError: { allOf: [{ properties: { message: { type: 'string' } } }] },
			ThreadItem: {
				properties: { startedAtMs: { type: ['integer', 'null'] } },
				oneOf: [
					{ properties: { id: { type: 'string' }, type: { enum: ['userMessage'] }, clientId: { type: ['string', 'null'] } } },
					{ properties: { id: { type: 'string' }, type: { enum: ['agentMessage'] }, text: { type: 'string' } } },
				],
			},
			ItemStartedNotification: {
				properties: { item: { $ref: '#/definitions/v2/ThreadItem' }, threadId: { type: 'string' } },
			},
		},
	},
};

const THREAD = SCHEMA.definitions.v2.Thread;

describe('checkPath', () => {
	it.each([
		'id',
		'name',
		'status.type',
		'status(type=idle).type',
		'status(type=active).activeFlags[]',
		'status(type=active).activeFlags[]==waitingOnApproval',
		'turns[].id',
		'turns[].error.message',
		'turns[].items[].id',
		'turns[].items[].startedAtMs',
		'turns[].items[](type=userMessage).clientId',
		'turns[].items[](type=agentMessage).text',
	])('%s holds', (path) => {
		expect(checkPath(SCHEMA, THREAD, path)).toBeNull();
	});

	it.each([
		['gone', 'no field gone'],
		['turns[].gone.deeper', 'no field turns[].gone'],
		['id[]', 'id[]: not an array'],
		['status(type=systemError).type', 'no variant status(type=systemError)'],
		['status(type=active).activeFlags[]==waitingOnUserInput', 'no value waitingOnUserInput'],
		['turns[].items[](type=userMessage).text', 'no field turns[].items[](type=userMessage).text'],
		['status(type=idle).activeFlags', 'no field status(type=idle).activeFlags'],
	])('%s is missing: %s', (path, why) => {
		expect(checkPath(SCHEMA, THREAD, path)).toBe(why);
	});
});

describe('checkContract', () => {
	const contract: WireContractEntry[] = [
		{ kind: 'request', method: 'thread/read', params: ['threadId', 'includeTurns'], result: ['thread.id', 'thread.status(type=active).activeFlags[]'] },
		{ kind: 'notification', method: 'item/started', params: ['threadId', 'item(type=userMessage).clientId'] },
		{
			kind: 'serverRequest',
			method: 'item/commandExecution/requestApproval',
			params: ['itemId'],
			result: ['decision==accept', 'decision==decline'],
		},
	];

	it('holds where everything is there', () => {
		const lines = checkContract(SCHEMA, contract);
		expect(lines.filter((line) => !line.ok)).toEqual([]);
		expect(formatReport(lines)).toMatch(/all 12 checks hold \(3 methods\)$/);
	});

	it('reports a missing method, field, variant and value, and exits on them', () => {
		const lines = checkContract(SCHEMA, [
			{ kind: 'request', method: 'turn/steer', params: ['threadId'] },
			{ kind: 'notification', method: 'item/started', params: ['item(type=reasoning).summary[]', 'item.gone', 'item.gone2'] },
			{ kind: 'request', method: 'thread/read', params: [], result: ['thread.status(type=active).activeFlags[]==waitingOnUserInput'] },
			{ kind: 'serverRequest', method: 'item/commandExecution/requestApproval', params: [], result: ['decision==acceptForSession'] },
		]);
		const report = formatReport(lines);
		expect(report).toContain('- request turn/steer method: no ClientRequest turn/steer');
		expect(report).toContain('- notification item/started params item(type=reasoning).summary[]: no variant item(type=reasoning)');
		expect(report).toContain('- notification item/started params item.gone: no field item.gone');
		expect(report).toContain(
			'- request thread/read result thread.status(type=active).activeFlags[]==waitingOnUserInput: no value waitingOnUserInput',
		);
		expect(report).toContain(
			'- serverRequest item/commandExecution/requestApproval result decision==acceptForSession: no value acceptForSession',
		);
		expect(report).toMatch(/6 missing of 9 checks \(4 methods\)$/);
	});

	it('folds what one missing field takes with it into one line', () => {
		const lines = checkContract(SCHEMA, [
			{ kind: 'request', method: 'thread/read', params: [], result: ['page.a', 'page.b', 'page.c'] },
		]);
		expect(formatReport(lines)).toContain('- request thread/read result page.a: no field page (and 2 more)');
		expect(formatReport(lines, true).split('\n').filter((line) => line.startsWith('- '))).toHaveLength(3);
	});

	it('reports a request whose answer has no schema', () => {
		const schema = structuredClone(SCHEMA);
		const v2: Record<string, unknown> = schema.definitions.v2;
		delete v2.ThreadReadResponse;
		const lines = checkContract(schema, [{ kind: 'request', method: 'thread/read', params: [], result: ['thread.id'] }]);
		expect(formatReport(lines)).toContain('- request thread/read result: no response schema');
	});
});
