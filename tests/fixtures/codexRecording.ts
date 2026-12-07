/**
 * The phase S recordings of the Codex App Server
 * (`tests/fixtures/codex-app-server/<version>/messages.jsonl`, README there):
 * every message in and out of each of the rig's connections, read back per
 * connection. A connection is one `epoch` of the recording.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const RECORDED_VERSIONS = ['0.172.0', '0.174.0'] as const;

/** The parity scenario's recordings (settings, models and usage), per version. */
export const PARITY_RECORDINGS = ['parity-0.172.0', 'parity-0.174.0'] as const;

/** The slash scenario's recordings (skills, compact and review), per version. */
export const SLASH_RECORDINGS = ['slash-0.172.0', 'slash-0.174.0'] as const;

/** The pickers recordings (`pickers-<version>/`): settings before the first message. */
export const PICKERS_RECORDINGS = ['pickers-0.172.0', 'pickers-0.174.0'] as const;

export type RecordedMessage = Record<string, unknown> & { id?: string | number; method?: string; params?: unknown };

export interface RecordedLine {
	t: number;
	client: string;
	epoch: number;
	dir: 'in' | 'out' | 'close';
	msg: RecordedMessage;
}

export interface RecordedConnection {
	epoch: number;
	client: string;
	lines: RecordedLine[];
}

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'codex-app-server');

export function recordedLines(version: string): RecordedLine[] {
	return readFileSync(path.join(DIR, version, 'messages.jsonl'), 'utf8')
		.split('\n')
		.filter(Boolean)
		.map((line) => JSON.parse(line) as RecordedLine);
}

export function recordedConnections(version: string): RecordedConnection[] {
	const byEpoch = new Map<number, RecordedConnection>();
	for (const line of recordedLines(version)) {
		let connection = byEpoch.get(line.epoch);
		if (!connection) {
			connection = { epoch: line.epoch, client: line.client, lines: [] };
			byEpoch.set(line.epoch, connection);
		}
		connection.lines.push(line);
	}
	return [...byEpoch.values()].sort((a, b) => a.epoch - b.epoch);
}

export const isRequest = (msg: RecordedMessage): boolean => typeof msg.method === 'string' && msg.id !== undefined;
export const isNotification = (msg: RecordedMessage): boolean => typeof msg.method === 'string' && msg.id === undefined;
export const isResponse = (msg: RecordedMessage): boolean => msg.method === undefined && msg.id !== undefined;
