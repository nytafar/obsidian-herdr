/**
 * The phase S recordings read as a link would deliver them
 * (`tests/fixtures/codex-app-server/<version>/messages.jsonl`): per
 * connection, the snapshot its `thread/resume` (or `thread/start`) answer
 * carried, then every event and server request about that thread, in the
 * order it came. Everything that came before the answer comes after the
 * snapshot, as `CodexLink` holds it.
 *
 * Also a small server model, for snapshots the recordings do not have: the
 * thread as the server would show it after any prefix of the events, with an
 * agent message left out while it streams (finding `codex-app-server`: the
 * snapshot does not hold unfinished agent text).
 */

import {
	eventThreadId,
	parseNotification,
	parseServerRequest,
	parseThreadResult,
	parseThreadResumeResult,
	type CodexEvent,
	type CodexServerRequest,
	type WireItem,
	type WireThread,
	type WireTurn,
} from '../../src/codex/wire';
import { isNotification, isRequest, isResponse, type RecordedConnection } from './codexRecording';

export type RecordedDelivery = { type: 'event'; event: CodexEvent } | { type: 'request'; request: CodexServerRequest };

export interface RecordedEpoch {
	connection: RecordedConnection;
	threadId: string;
	thread: WireThread;
	/** The snapshot's turns, oldest first. */
	turns: WireTurn[];
	nextCursor: string | null;
	/** Everything after the snapshot, as the link delivers it. */
	deliveries: RecordedDelivery[];
	/** The answer to a `thread/read` with turns, where the rig made one: what a fresh read shows, and where in `deliveries` it came. */
	read: { turns: WireTurn[]; at: number } | null;
}

/** One recorded connection as deliveries; null for one that opened no thread. */
export function recordedEpoch(connection: RecordedConnection): RecordedEpoch | null {
	const asked = new Map<string | number, string>();
	let threadId: string | null = null;
	let thread: WireThread | null = null;
	let turns: WireTurn[] = [];
	let nextCursor: string | null = null;
	const before: RecordedDelivery[] = [];
	const deliveries: RecordedDelivery[] = [];
	let read: RecordedEpoch['read'] = null;
	let opened = false;
	let readAsked: string | number | null = null;
	for (const line of connection.lines) {
		const msg = line.msg;
		if (line.dir === 'out' && isRequest(msg)) {
			asked.set(msg.id ?? '', msg.method ?? '');
			const params = (msg.params ?? {}) as Record<string, unknown>;
			if (msg.method === 'thread/read' && params.includeTurns === true) readAsked = msg.id ?? null;
			continue;
		}
		if (line.dir !== 'in') continue;
		if (isResponse(msg)) {
			const method = asked.get(msg.id ?? '');
			if (msg.result === undefined) continue;
			if (!opened && method === 'thread/resume') {
				const result = parseThreadResumeResult(msg.result);
				thread = result.thread;
				threadId = thread.id;
				turns = result.page ? [...result.page.turns].reverse() : thread.turns;
				nextCursor = result.page?.nextCursor ?? null;
				opened = true;
				deliveries.push(...before);
			} else if (!opened && method === 'thread/start') {
				thread = parseThreadResult(msg.result, 'thread/start');
				threadId = thread.id;
				turns = [];
				opened = true;
				deliveries.push(...before);
			} else if (opened && msg.id === readAsked) {
				read = { turns: parseThreadResult(msg.result, 'thread/read').turns, at: deliveries.length };
			}
			continue;
		}
		let delivery: RecordedDelivery | null = null;
		if (isNotification(msg)) {
			const event = parseNotification(msg.method ?? '', msg.params);
			if (event) delivery = { type: 'event', event };
		} else if (isRequest(msg)) {
			delivery = { type: 'request', request: parseServerRequest(msg.id ?? '', msg.method ?? '', msg.params) };
		}
		if (!delivery) continue;
		(opened ? deliveries : before).push(delivery);
	}
	if (!threadId || !thread) return null;
	const own = deliveries.filter((d) =>
		d.type === 'event'
			? d.event.type === 'threadStarted' || eventThreadId(d.event) === threadId
			: d.request.threadId === null || d.request.threadId === threadId,
	);
	return { connection, threadId, thread, turns, nextCursor, deliveries: own, read };
}

/** Only the events of a recorded epoch. */
export function eventsOf(epoch: RecordedEpoch): CodexEvent[] {
	return epoch.deliveries.flatMap((d) => (d.type === 'event' ? [d.event] : []));
}

const clone = <T>(value: T): T => structuredClone(value);

/**
 * The thread as the server would show it after `events`, starting from
 * `turns`: turns started and completed, items started and completed; an
 * agent message not shown until it completes.
 */
export function serverView(turns: readonly WireTurn[], events: readonly CodexEvent[]): WireTurn[] {
	const out = clone([...turns]);
	const find = (id: string): WireTurn | undefined => out.find((turn) => turn.id === id);
	const ensure = (id: string): WireTurn => {
		let turn = find(id);
		if (!turn) {
			turn = { id, status: 'inProgress', itemsView: 'full', items: [], error: null };
			out.push(turn);
		}
		return turn;
	};
	const put = (turn: WireTurn, item: WireItem): void => {
		const at = turn.items.findIndex((held) => held.id === item.id);
		if (at >= 0) turn.items[at] = clone(item);
		else turn.items.push(clone(item));
	};
	// The times a turn carries, which the server keeps and shows again.
	const times = (turn: WireTurn, from: WireTurn): void => {
		if (from.startedAt !== undefined) turn.startedAt = from.startedAt;
		if (from.completedAt !== undefined) turn.completedAt = from.completedAt;
		if (from.durationMs !== undefined) turn.durationMs = from.durationMs;
	};
	for (const event of events) {
		if (event.type === 'turnStarted') times(ensure(event.turn.id), event.turn);
		else if (event.type === 'turnCompleted') {
			const turn = ensure(event.turn.id);
			turn.status = event.turn.status;
			turn.error = event.turn.error;
			times(turn, event.turn);
		} else if (event.type === 'itemStarted') {
			if (event.item.type !== 'agentMessage' && event.item.type !== 'reasoning') put(ensure(event.turnId), event.item);
		} else if (event.type === 'itemCompleted') put(ensure(event.turnId), event.item);
	}
	return out;
}
