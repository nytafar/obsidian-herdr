/**
 * What a phone paints before its relay answers (0.11.0, spec-relay-v2
 * section 7): a session tab's conversation from the turns it kept
 * (`./tailStore.ts`), found through the session the tab last saw live
 * (`./tabMemory.ts`), and where the reader was.
 *
 * The native view's session model learns its pane's session from the
 * connection's watcher, which knows nothing until the scope has resolved.
 * {@link seededWatcher} answers for the panes this phone remembers until it
 * has: the model opens the remembered transcript, its tail paints the kept
 * turns with no round trip, and its first look once the relay is up
 * confirms them or starts over. Once the scope resolves, the live watcher
 * answers alone; a session that is the same keeps its tail, another one
 * replaces it. Nothing here needs Node.
 */
import type { HcTranscriptCache } from '../hc/transcriptCache';
import type { PaneSnapshot, SessionWatcher, Unsubscribe } from '../native/sessionWatcher';
import type { ReadingPosition } from '../native/surface';
import type { TabMemory, TabSession } from './tabMemory';
import type { TailStore } from './tailStore';

/** The sessions remembered for one host, as the model would have them from the watcher. */
export interface SessionSeeds {
	/** The pane's remembered session; null until the kept turns are in memory, or for a pane not remembered. */
	snapshot(paneId: string): PaneSnapshot | null;
	/** The panes it answers for. */
	panes(): string[];
	/** Calls `listener` once the kept turns are in memory; at once when they are. */
	onReady(listener: () => void): Unsubscribe;
}

/** What a session tab reads and writes of the phone's memory. */
export interface PhoneMemory {
	/** The transcript cache the connections' sources share, which the kept turns seed. */
	readonly transcripts: HcTranscriptCache;
	seeds(hostId: string): SessionSeeds;
	rememberSession(hostId: string, paneId: string, session: TabSession): void;
	reading(hostId: string, paneId: string): ReadingPosition | null;
	rememberReading(hostId: string, paneId: string, position: ReadingPosition | null): void;
}

/** A pane's remembered session as a snapshot: Claude's, its status not known yet. */
export function seedSnapshot(paneId: string, session: TabSession): PaneSnapshot {
	return {
		paneId,
		cwd: session.cwd,
		agent: 'claude',
		agentSession: session.session,
		transcriptPath: session.path,
		agentStatus: 'unknown',
	};
}

export class DevicePhoneMemory implements PhoneMemory {
	constructor(
		readonly transcripts: HcTranscriptCache,
		private readonly tabs: TabMemory,
		private readonly tails: TailStore,
	) {}

	seeds(hostId: string): SessionSeeds {
		return {
			snapshot: (paneId) => {
				if (!this.tails.ready) return null;
				const session = this.tabs.session(hostId, paneId);
				return session ? seedSnapshot(paneId, session) : null;
			},
			panes: () => this.tabs.panes(hostId),
			onReady: (listener) => this.tails.onReady(listener),
		};
	}

	rememberSession(hostId: string, paneId: string, session: TabSession): void {
		this.tabs.rememberSession(hostId, paneId, session);
	}

	reading(hostId: string, paneId: string): ReadingPosition | null {
		return this.tabs.reading(hostId, paneId);
	}

	rememberReading(hostId: string, paneId: string, position: ReadingPosition | null): void {
		this.tabs.rememberReading(hostId, paneId, position);
	}

	/**
	 * Everything kept of a runtime's hosts: its relay was forgotten, or it
	 * revoked this phone. The kept turns, the copies in memory, the
	 * sessions and reading positions. False when the kept turns may still be
	 * on the phone ({@link TailStore.clear}).
	 */
	async forget(runtimeId: string): Promise<boolean> {
		const ofRuntime = (key: string): boolean => key.startsWith(`${runtimeId}\n`);
		this.tabs.forget(runtimeId);
		this.transcripts.clear(ofRuntime);
		const cleared = await this.tails.clear(ofRuntime);
		// A load that was still running may have put some back.
		this.transcripts.clear(ofRuntime);
		return cleared;
	}
}

/** The scope a seeded watcher reads: whether it has resolved, and its snapshots. */
export interface SeedScope {
	readonly workspaceId: string | null;
	terminals(): readonly unknown[];
	onIngested(listener: (address: string | null, type: string) => void): Unsubscribe;
	on(type: 'workspaceResolved', handler: () => void): Unsubscribe;
}

/** A watcher that also says which panes it answers for from memory. */
export interface SeededWatcher extends SessionWatcher {
	/** Whether the pane's snapshot is the remembered one, not yet the live one. */
	seeded(paneId: string): boolean;
}

/**
 * The connection's watcher, answering for remembered panes from `seeds`
 * until the scope is live: resolved, with the core's snapshot in. Either
 * can come first (the spaces are read beside the subscribe), and a pane
 * dropped in between would empty the view and fill it again. The model
 * hears of a seeded pane as a membership change when the seeds are ready,
 * and again when the scope goes live, so it moves to the live answer then,
 * keeping its tail when the session is the same, or drops the pane if the
 * host no longer has it.
 */
export function seededWatcher(live: SessionWatcher, scope: SeedScope, seeds: SessionSeeds): SeededWatcher {
	// A scope that has been live already (the tab opened later) answers alone.
	let snapshotIn = scope.workspaceId !== null || scope.terminals().length > 0;
	const isLive = (): boolean => snapshotIn && scope.workspaceId !== null;
	const handlers = new Set<(paneId: string) => void>();
	let wasLive = isLive();
	const check = (): void => {
		if (wasLive || !isLive()) return;
		wasLive = true;
		for (const handler of [...handlers]) for (const paneId of seeds.panes()) handler(paneId);
	};
	// For as long as the connection's scope lives, which is the watcher's life.
	scope.onIngested((address) => {
		if (address === null) snapshotIn = true;
		check();
	});
	scope.on('workspaceResolved', check);
	const seeded = (paneId: string): PaneSnapshot | null =>
		!isLive() && live.snapshot(paneId) === null ? seeds.snapshot(paneId) : null;
	return {
		...live,
		snapshot: (paneId) => (isLive() ? live.snapshot(paneId) : (seeded(paneId) ?? live.snapshot(paneId))),
		seeded: (paneId) => seeded(paneId) !== null,
		onMembership(handler) {
			const offLive = live.onMembership(handler);
			// Ready already: the model follows the pane as it subscribes anyway.
			let subscribed = false;
			const offReady = seeds.onReady(() => {
				if (subscribed && !isLive()) for (const paneId of seeds.panes()) handler(paneId);
			});
			subscribed = true;
			handlers.add(handler);
			return () => {
				offLive();
				offReady();
				handlers.delete(handler);
			};
		},
	};
}
