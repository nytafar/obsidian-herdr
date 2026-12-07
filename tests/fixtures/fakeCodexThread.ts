/**
 * A Codex App Server thread in memory, for the thread conversation
 * (`src/codex/threadConversation.ts`): it keeps the thread's turns as the
 * server would (`serverView`), hands out one link per epoch, and delivers
 * synchronously, so a test drives it step by step.
 *
 * - `hold`: a new link gets its snapshot only on `snapshot()`;
 * - `event` / `request`: delivered to the live link, in order;
 * - `end()`: the live link breaks (`ended`), as a dropped socket does;
 * - `refuse`: the factory says it cannot connect now (null).
 */

import type { LinkDelivery, LinkSnapshot } from '../../src/codex/link';
import type { ThreadConnect, ThreadLink, ThreadLinkFactory } from '../../src/codex/threadConversation';
import type {
	CodexEvent,
	CodexServerRequest,
	TurnsListRequest,
	WireThreadStatus,
	WireTurn,
	WireTurnsPage,
} from '../../src/codex/wire';
import { serverView } from './codexThread';

export class FakeThreadLink implements ThreadLink {
	isLive = false;
	closed = false;
	ended = false;
	readonly lists: TurnsListRequest[] = [];
	listResult: ((request: TurnsListRequest) => Promise<WireTurnsPage>) | null = null;

	constructor(
		readonly epoch: number,
		readonly connect: ThreadConnect,
		private readonly sink: (delivery: LinkDelivery) => void,
		private readonly server: FakeThreadServer,
	) {}

	deliver(delivery: LinkDelivery): void {
		if (this.closed || this.ended) return;
		this.sink(delivery);
	}

	snapshot(): void {
		if (this.closed || this.ended) return;
		this.isLive = true;
		this.deliver({ type: 'snapshot', snapshot: this.server.snapshotFor(this.epoch) });
	}

	end(reason = 'socket closed'): void {
		if (this.closed || this.ended) return;
		this.deliver({ type: 'ended', epoch: this.epoch, reason });
		this.ended = true;
		this.isLive = false;
	}

	listTurns(request: TurnsListRequest): Promise<WireTurnsPage> {
		this.lists.push(request);
		if (this.listResult) return this.listResult(request);
		return Promise.resolve(this.server.page(request.cursor, request.limit));
	}

	close(): void {
		this.closed = true;
		this.isLive = false;
	}
}

export class FakeThreadServer {
	/** The thread's turns, oldest first. */
	turns: WireTurn[] = [];
	status: WireThreadStatus = { type: 'idle', waitingOnApproval: false, waitingOnUserInput: false };
	version = '0.174.0';
	/** How many of the newest turns a snapshot holds. */
	pageSize = 20;
	hold = false;
	refuse = false;
	readonly links: FakeThreadLink[] = [];
	readonly connects: ThreadConnect[] = [];

	constructor(readonly threadId = 'thread-1') {}

	readonly connect: ThreadLinkFactory<FakeThreadLink> = (connect, sink) => {
		this.connects.push(connect);
		if (this.refuse) return null;
		const link = new FakeThreadLink(connect.epoch, connect, sink, this);
		this.links.push(link);
		if (!this.hold) link.snapshot();
		return link;
	};

	/** The link of the newest epoch, if it is open. */
	get link(): FakeThreadLink | null {
		const link = this.links[this.links.length - 1];
		return link && !link.closed && !link.ended ? link : null;
	}

	snapshot(): void {
		this.link?.snapshot();
	}

	/** One page, newest turn first; the cursor is the index to go on from. */
	page(cursor: string | null, limit: number): WireTurnsPage {
		const end = cursor === null ? this.turns.length : Number(cursor);
		const start = Math.max(0, end - limit);
		return {
			turns: this.turns.slice(start, end).reverse(),
			nextCursor: start > 0 ? String(start) : null,
			backwardsCursor: null,
		};
	}

	snapshotFor(epoch: number): LinkSnapshot {
		return {
			epoch,
			server: { userAgent: `gjetr/${this.version} (Linux)`, serverVersion: this.version, codexHome: null, platformOs: 'linux' },
			thread: { id: this.threadId, ephemeral: false, name: null, status: { ...this.status }, turns: [], parentThreadId: null, agentRole: null },
			page: this.page(null, this.pageSize),
		};
	}

	/** The server does something: its thread changes, and the live link hears it. */
	event(event: CodexEvent): void {
		this.turns = serverView(this.turns, [event]);
		if (event.type === 'threadStatusChanged') this.status = event.status;
		const link = this.link;
		if (link?.isLive) link.deliver({ type: 'event', epoch: link.epoch, event });
	}

	/** Delivers an event to the live link only, without changing the thread (an old one, late). */
	late(event: CodexEvent): void {
		const link = this.link;
		if (link?.isLive) link.deliver({ type: 'event', epoch: link.epoch, event });
	}

	request(request: CodexServerRequest): void {
		const link = this.link;
		if (link?.isLive) link.deliver({ type: 'request', epoch: link.epoch, request });
	}

	end(reason?: string): void {
		this.link?.end(reason);
	}
}
