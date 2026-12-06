/**
 * Golden files for the session model (spec 0.12.0, phase A0): every recorded
 * Claude transcript in `fixtures/transcripts/` run through a `SessionModel`
 * over a fake transcript source, in the chunkings a real tail delivers in:
 * the file whole, in small batches with a partial last line previewed, a file
 * replaced under the tail, a session opened near its end with earlier pages
 * loaded, earlier pages loaded from a page of two turns, an agent stopped
 * halfway, and a session left and resumed (#135).
 *
 * Each file holds every `SessionChange` a model emitted, in order, with what
 * the model said when it was emitted (the whole state as a digest), and the
 * state it ended on. The files
 * are the proof that a refactor of the model changed no behaviour: they must
 * stay byte-identical. Regenerate with `npx vitest run -u
 * tests/sessionModelGolden.test.ts` only for a change meant to alter them.
 */

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
	SessionModel,
	type PaneSnapshot,
	type SessionChange,
	type SessionWatcher,
} from '../src/native/sessionModel';
import { hasEarlierTurns, type TurnPage } from '../src/native/conversation';
import type { TailOptions, TranscriptLines, TranscriptSource, TranscriptStream } from '../src/native/transcriptSource';
import type { BlockKind } from '../src/native/sessionWatcher';
import type { AgentStatus } from '../src/herdr/types.gen';

const FIXTURES = join(__dirname, 'fixtures', 'transcripts');
const GOLDEN = join(__dirname, 'golden', 'sessionModel');
const PATH = '/home/lasse/.claude/projects/-home-lasse-hvelv/session-1.jsonl';
const OTHER = '/home/lasse/.claude/projects/-home-lasse-hvelv/session-2.jsonl';
const PANE_ID = 'w1:p1';

/** A tail the test delivers to by hand. */
class Tail implements TranscriptStream {
	closed = false;
	constructor(
		readonly path: string,
		private readonly onLines: TranscriptLines,
		readonly options: TailOptions,
	) {}
	deliver(lines: string[], restart?: boolean, tail?: string, skipped?: number): void {
		if (this.closed) return;
		if (skipped !== undefined) this.onLines(lines, restart, tail, skipped);
		else if (tail !== undefined) this.onLines(lines, restart, tail);
		else this.onLines(lines, restart);
	}
	close(): void {
		this.closed = true;
	}
}

/** A source whose tails deliver only when the test says; nothing else can be read. */
class Source implements TranscriptSource {
	readonly tails: Tail[] = [];
	async read(): Promise<string | null> {
		return null;
	}
	open(path: string, onLines: TranscriptLines, options: TailOptions = {}): TranscriptStream {
		const tail = new Tail(path, onLines, options);
		this.tails.push(tail);
		return tail;
	}
	/** The newest tail still open. */
	latest(): Tail {
		const open = this.tails.filter((tail) => !tail.closed);
		const tail = open[open.length - 1];
		if (!tail) throw new Error('no open tail');
		return tail;
	}
}

/** A watcher over one pane whose snapshot the test sets, firing what the test says. */
class Watcher implements SessionWatcher {
	pane: PaneSnapshot = {
		paneId: PANE_ID,
		cwd: '/home/lasse/hvelv',
		agent: 'claude',
		agentSession: 'session-1',
		agentStatus: 'working',
		transcriptPath: PATH,
	};
	private session: ((paneId: string, session: string, path?: string) => void)[] = [];
	private status: ((paneId: string, status: AgentStatus, kind?: BlockKind) => void)[] = [];
	snapshot(paneId: string): PaneSnapshot | null {
		return paneId === PANE_ID ? this.pane : null;
	}
	onSession(listener: (paneId: string, session: string, path?: string) => void): () => void {
		this.session.push(listener);
		return () => {};
	}
	onStatus(listener: (paneId: string, status: AgentStatus, kind?: BlockKind) => void): () => void {
		this.status.push(listener);
		return () => {};
	}
	onMembership(): () => void {
		return () => {};
	}
	setSession(session: string, path: string): void {
		this.pane = { ...this.pane, agentSession: session, transcriptPath: path };
		for (const listener of this.session) listener(PANE_ID, session, path);
	}
	setStatus(status: AgentStatus, stopped = false): void {
		this.pane = { ...this.pane, agentStatus: status, stopped };
		for (const listener of this.status) listener(PANE_ID, status);
	}
}

/**
 * A value as plain, ordered JSON: object keys sorted, a Map as its entries
 * sorted by key, a Set as its members, undefined left out.
 */
function canonical(value: unknown): unknown {
	if (value instanceof Map) {
		const entries = [...value.entries()].map(([k, v]) => [canonical(k), canonical(v)] as const);
		entries.sort((a, b) => (JSON.stringify(a[0]) < JSON.stringify(b[0]) ? -1 : 1));
		return { $map: entries };
	}
	if (value instanceof Set) return { $set: [...value].map(canonical) };
	if (Array.isArray(value)) return value.map((item) => (item === undefined ? null : canonical(item)));
	if (value === Infinity) return '$Infinity';
	if (value && typeof value === 'object') {
		const out: Record<string, unknown> = {};
		for (const key of Object.keys(value).sort()) {
			const item = (value as Record<string, unknown>)[key];
			if (item === undefined || typeof item === 'function') continue;
			out[key] = canonical(item);
		}
		return out;
	}
	return value;
}

/** A short digest of a value's canonical JSON: the whole state at every change, in a line. */
function digest(value: unknown): string {
	return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex').slice(0, 16);
}

/** One scenario's run: the model, its source and watcher, and what it emitted. */
class Run {
	readonly source = new Source();
	readonly watcher = new Watcher();
	readonly ended = new Map<string, number>();
	readonly model: SessionModel;
	readonly out: string[] = [];

	constructor(page?: TurnPage) {
		this.model = new SessionModel({
			endpointId: 'local',
			paneId: PANE_ID,
			watcher: () => this.watcher,
			source: () => this.source,
			home: '/home/lasse',
			ended: this.ended,
			subagentGraceMs: 0,
			...(page ? { page } : {}),
		});
		this.model.on((change) => this.record(change));
		this.model.start();
	}

	note(text: string): void {
		this.out.push(`# ${text}`);
	}

	private record(change: SessionChange): void {
		const model = this.model;
		this.out.push(
			JSON.stringify(
				canonical({
					change,
					loaded: model.loaded,
					loadingEarlier: model.loadingEarlier,
					path: model.path,
					state: digest(model.state),
					status: model.agentStatus,
					turns: model.state.turns.map((turn) => turn.id),
				}),
			),
		);
	}

	/** Delivers the whole file to the earlier-turns read, in batches, until no load runs. */
	loadAllEarlier(lines: string[], batch: number): void {
		for (let pass = 0; pass < 20 && hasEarlierTurns(this.model.state); pass++) {
			this.note(`load earlier, pass ${pass}`);
			this.model.loadEarlier();
			for (let round = 0; round < 5 && this.model.loadingEarlier; round++) {
				const tail = this.source.latest();
				for (let at = 0; at < lines.length && !tail.closed; at += batch) {
					tail.deliver(lines.slice(at, at + batch));
				}
			}
			if (this.model.loadingEarlier) throw new Error('an earlier load never finished');
		}
	}

	finish(): string {
		const model = this.model;
		this.out.push('# final');
		this.out.push(
			JSON.stringify(
				canonical({
					agentSession: model.agentSession,
					agentStatus: model.agentStatus,
					blockKind: model.blockKind,
					loaded: model.loaded,
					loadingEarlier: model.loadingEarlier,
					path: model.path,
					plan: model.plan,
					readProblem: model.readProblem,
					sessionInfo: model.sessionInfo,
					state: model.state,
				}),
				null,
				1,
			),
		);
		model.dispose();
		return this.out.join('\n');
	}
}

/** The scenarios, each a run of one transcript's lines. */
const SCENARIOS: Record<string, (lines: string[]) => string> = {
	whole(lines) {
		const run = new Run();
		run.source.latest().deliver(lines);
		return run.finish();
	},

	/**
	 * Three lines a batch, with the next line held as the unended tail: whole
	 * (previewed, #138) after odd batches and half of it after even ones.
	 */
	chunks(lines) {
		const run = new Run();
		const tail = run.source.latest();
		for (let at = 0, n = 0; at < lines.length; at += 3, n++) {
			const next = lines[at + 3];
			const partial = next === undefined ? '' : n % 2 === 0 ? next : next.slice(0, Math.floor(next.length / 2));
			tail.deliver(lines.slice(at, at + 3), false, partial);
		}
		return run.finish();
	},

	/** Half the file, then the file replaced under the tail, read again from its start in two batches. */
	restart(lines) {
		const run = new Run();
		const tail = run.source.latest();
		const half = Math.ceil(lines.length / 2);
		tail.deliver(lines.slice(0, half));
		run.note('replaced');
		const third = Math.ceil(lines.length / 3);
		tail.deliver(lines.slice(0, third), true);
		tail.deliver(lines.slice(third));
		run.note('replaced with nothing yet');
		tail.deliver([], true);
		tail.deliver(lines);
		return run.finish();
	},

	/** Opened near the end: the second half first, then every earlier page loaded, two turns a page. */
	nearEnd(lines) {
		const run = new Run({ turns: 2, bytes: Infinity });
		const skipped = Math.floor(lines.length / 2);
		run.source.latest().deliver(lines.slice(skipped), false, undefined, skipped);
		run.loadAllEarlier(lines, 4);
		return run.finish();
	},

	/** Read from the start into a page of two turns, then every earlier page loaded. */
	pages(lines) {
		const run = new Run({ turns: 2, bytes: Infinity });
		const tail = run.source.latest();
		for (let at = 0; at < lines.length; at += 5) tail.deliver(lines.slice(at, at + 5));
		run.loadAllEarlier(lines, 7);
		return run.finish();
	},

	/** The runtime says the agent stopped halfway (#135), then working again. */
	stopped(lines) {
		const run = new Run();
		const tail = run.source.latest();
		const half = Math.ceil(lines.length / 2);
		tail.deliver(lines.slice(0, half));
		run.note('stopped');
		run.watcher.setStatus('idle', true);
		for (const line of lines.slice(half)) tail.deliver([line]);
		run.note('working');
		run.watcher.setStatus('working', false);
		return run.finish();
	},

	/** Read whole, the pane moves to another session, then back: what ran is lost (#135). */
	resumed(lines) {
		const run = new Run();
		run.source.latest().deliver(lines);
		run.note('another session');
		run.watcher.setSession('session-2', OTHER);
		run.source.latest().deliver(lines.slice(0, 2));
		run.note('resumed');
		run.watcher.setSession('session-1', PATH);
		const tail = run.source.latest();
		tail.deliver(lines);
		tail.deliver(lines.slice(0, 3));
		return run.finish();
	},
};

const FILES = readdirSync(FIXTURES)
	.filter((name) => name.endsWith('.jsonl'))
	.sort();

describe('SessionModel golden files (spec 0.12.0, A0)', () => {
	it('has transcripts to run', () => {
		expect(FILES.length).toBeGreaterThan(0);
	});

	for (const name of FILES) {
		it(`runs ${name} the same way`, async () => {
			const lines = readFileSync(join(FIXTURES, name), 'utf8')
				.split('\n')
				.filter((line) => line !== '');
			const parts: string[] = [];
			for (const [scenario, run] of Object.entries(SCENARIOS)) {
				parts.push(`## ${scenario}`, run(lines));
			}
			await expect(`${parts.join('\n')}\n`).toMatchFileSnapshot(join(GOLDEN, name.replace(/\.jsonl$/, '.golden')));
		});
	}
});
