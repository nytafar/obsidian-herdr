/**
 * What a session runs with before its transcript says (Lasse, 2026-11-29):
 * the session bar's model, effort and mode and the header's version, filled
 * from the start instead of `—` until the first turn. A runtime kind's
 * settings sender reads them (`SessionSettingsSender.readStart`): Claude's
 * banner and footer on herdr and herdr-core, its user settings on the
 * runtime's machine, and on the `claude` kind the mode the plugin starts it
 * with (`../agents/claude/startInfo.ts`).
 *
 * **The transcript wins, field by field.** {@link withStartInfo} lays the
 * session's own info (the transcript's, with the runtime's over it) over the
 * start values: a start value shows only where the session states nothing
 * for that field, so the first prompt's mode and the first reply's model and
 * effort replace them as they come, and nothing read at start is ever shown
 * as the transcript's (the bar says which values are start values).
 *
 * **Read while something is missing.** {@link SessionStartReads} reads when a
 * view binds a session and whenever the agent's status moves, while the
 * session's info lacks any of the three, a few times a second apart per
 * status (the banner draws a moment after Claude reports in, and not at all
 * while the trust prompt is up). A new session (a `/clear`) or another pane
 * starts over. Timers come from `../hostTimers.ts`, as both halves load this.
 */

import type { AgentStatus } from '../herdr/types.gen';
import { clearTimer, setTimer, type HostTimer } from '../hostTimers';
import { mergeSessionInfo, type SessionInfo } from './conversation';
import { claudeModelName } from './sessionSettings';

/** The fields the start values fill. */
export type StartField = 'model' | 'effort' | 'permissionMode' | 'agentVersion';

const START_FIELDS: readonly StartField[] = ['model', 'effort', 'permissionMode', 'agentVersion'];

/**
 * A model as the effort default is kept for it, by its name and without a
 * window suffix or a date: a `/model` line gives the name alone, the banner
 * and a reply the id.
 */
function modelKey(model: SessionInfo['model']): string {
	const said = (model?.id || model?.label || '').replace(/\[[^\]]*\]$/, '').replace(/-\d{8}$/, '');
	return claudeModelName(said).toLowerCase();
}

/**
 * `info` with the start values under it: each field `info` states is its
 * own, the others come from `start`. A start effort is for the start model,
 * so it goes once `info` names another model. Returns `info` itself when
 * there is nothing to add.
 */
export function withStartInfo(info: SessionInfo, start: SessionInfo | null | undefined): SessionInfo {
	if (!start) return info;
	const under: SessionInfo = {};
	for (const field of START_FIELDS) {
		if (info[field] === undefined && start[field] !== undefined) (under as Record<string, unknown>)[field] = start[field];
	}
	if (under.effort !== undefined && info.model && start.model && modelKey(info.model) !== modelKey(start.model)) {
		delete under.effort;
	}
	return Object.keys(under).length > 0 ? mergeSessionInfo(under, info) : info;
}

/** Whether `field` shows a start value rather than the session's own. */
export function fromStart(info: SessionInfo, start: SessionInfo | null | undefined, field: StartField): boolean {
	return info[field] === undefined && withStartInfo(info, start)[field] !== undefined;
}

/** Whether the session bar has all it shows: model, effort and mode. */
function complete(info: SessionInfo): boolean {
	return info.model !== undefined && info.effort !== undefined && info.permissionMode !== undefined;
}

export interface SessionStartReadsOptions {
	/** The reader of the tab's runtime now, or null for none. */
	reader: () => ((paneId: string) => Promise<SessionInfo | null>) | null;
	/** Something read changed what the view shows. */
	onChange: () => void;
	/** Between reads that left something missing; tests shorten it. */
	retryMs?: number;
	/** The most reads per status, per session. */
	reads?: number;
}

/** What a view needs of the session to decide on a read. */
export interface StartSubject {
	paneId: string;
	/** The session the pane runs, '' for none yet; a new one starts over. */
	session: string;
	status: AgentStatus;
	/** The session's own info, the transcript's with the runtime's over it. */
	info: SessionInfo;
}

const RETRY_MS = 1500;
const READS_PER_STATUS = 4;

/** One view's start reads: what was read for its session, and when to read again. */
export class SessionStartReads {
	private key = '';
	private status: AgentStatus | null = null;
	private start: SessionInfo | null = null;
	private reads = 0;
	/** The read in flight, by its number; null when none is. */
	private reading: number | null = null;
	private readCount = 0;
	private timer: HostTimer | null = null;
	private subject: StartSubject | null = null;

	constructor(private readonly options: SessionStartReadsOptions) {}

	/** The start values read for this pane and session, or null for none. */
	current(paneId: string, session: string): SessionInfo | null {
		return this.key === keyOf(paneId, session) ? this.start : null;
	}

	/** The session moved: reads when something is missing and the budget allows. */
	update(subject: StartSubject): void {
		this.subject = subject;
		const key = keyOf(subject.paneId, subject.session);
		if (key !== this.key) {
			this.key = key;
			this.start = null;
			this.status = null;
			this.reads = 0;
			clearTimer(this.timer);
			this.timer = null;
		}
		if (subject.status !== this.status) {
			this.status = subject.status;
			this.reads = 0;
		}
		this.maybeRead();
	}

	/** Stops reading: the view detached. */
	stop(): void {
		this.reading = null;
		clearTimer(this.timer);
		this.timer = null;
		this.subject = null;
		this.key = '';
		this.start = null;
	}

	private maybeRead(): void {
		const subject = this.subject;
		if (!subject?.paneId || this.reading !== null || this.timer) return;
		if (complete(withStartInfo(subject.info, this.start))) return;
		if (this.reads >= (this.options.reads ?? READS_PER_STATUS)) return;
		const read = this.options.reader();
		if (!read) return;
		this.reads++;
		const token = ++this.readCount;
		this.reading = token;
		const key = this.key;
		void read(subject.paneId)
			.catch(() => null)
			.then((info) => {
				// Only this read's own end frees the way; a stopped one's does not.
				if (this.reading === token) this.reading = null;
				// The session moved while it read: its answer is dropped, and the
				// session now shown gets the read it waited for.
				if (key !== this.key) {
					this.maybeRead();
					return;
				}
				const read = info !== null && Object.keys(info).length > 0;
				// A later read is newer: its fields replace what an earlier one said,
				// and another model's effort is not this one's.
				if (read) {
					const before: SessionInfo = { ...(this.start ?? {}) };
					if (info.model && before.model && modelKey(info.model) !== modelKey(before.model)) delete before.effort;
					this.start = { ...before, ...info };
				}
				const now = this.subject;
				// The next read is timed before the view hears, so its redraw starts none.
				if (now && !complete(withStartInfo(now.info, this.start))) {
					this.timer = setTimer(() => {
						this.timer = null;
						this.maybeRead();
					}, this.options.retryMs ?? RETRY_MS);
				}
				if (read) this.options.onChange();
			});
	}
}

function keyOf(paneId: string, session: string): string {
	return paneId ? `${paneId}\n${session}` : '';
}
