/**
 * Controlled Claude on herdr-core (ADR-0021, #216, slices 3 and 5): how a
 * controlled agent's terminal is started, when its view may switch, and how
 * a tab finds the terminal that replaced the one it showed.
 *
 * - **Start.** The terminal runs the stream wrapper: the POSIX sh one
 *   (`../claude/streamWrapper.ts`), or on a Windows core the PowerShell one
 *   (`../claude/windowsWrapper.ts`). `keep` and the OSC 7577 resume report go
 *   together, only on a core that takes the report
 *   ({@link coreTakesResumeReport}): an older core would bring a lost wrapper
 *   back as a bare shell.
 * - **View switch.** Kill, remove, run the other face under the same name and
 *   labels, `gjetr.stream.view` flipped: the TUI with `--resume <id>`, or the
 *   wrapper again with `--resume`. Only between turns: a switch kills the
 *   process, and a turn or an open request would go with it.
 * - **Following.** The switch gives the session a new terminal address, so
 *   {@link ControlledFollower} pairs the row that went with the row that came
 *   under the same session, whoever switched it (another Obsidian, another
 *   window), and tabs are pointed at the new address.
 *
 * Pure: no Node, no Obsidian; loads on both halves (ADR-0012).
 */

import type { ControlledSession, PaneState } from '../herdr/scope';
import { claudeWrapperArgv, coreTakesResumeReport } from '../claude/streamWrapper';
import { windowsClaudeWrapperArgv } from '../claude/windowsWrapper';
import { DEFAULT_CLAUDE_PERMISSION_MODE, type ClaudePermissionMode } from '../runtimes';
import type { HcTerminal } from './model';

/** The program a controlled agent runs, as the catalog names Claude Code. */
export const CONTROLLED_CLAUDE_BINARY = 'claude';

/** What `terminal.run` gets for a controlled agent's wrapper, besides cwd, name and labels. */
export interface ControlledRun {
	argv: string[];
	/** Run with `keep`: set only where the wrapper publishes a resume report hc will take. */
	keep: boolean;
}

export interface ControlledRunOptions {
	/** The core runs on Windows: the PowerShell wrapper. */
	windows: boolean;
	/** The core's version from its `hello`; null or unknown starts without `keep`. */
	coreVersion: string | null | undefined;
	sessionId: string;
	/** Continue the session (the switch back from the TUI) rather than start it. */
	resume: boolean;
	/** The terminal's folder, which a Windows report names. */
	cwd: string;
	/** The `claude` program on the core's host; {@link CONTROLLED_CLAUDE_BINARY} when absent. */
	binary?: string;
	permissionMode?: ClaudePermissionMode;
}

/** The wrapper's argv and whether it runs kept. Throws where a wrapper cannot hold the arguments. */
export function controlledStreamRun(options: ControlledRunOptions): ControlledRun {
	const report = coreTakesResumeReport(options.coreVersion);
	const common = {
		binary: options.binary?.trim() || CONTROLLED_CLAUDE_BINARY,
		sessionId: options.sessionId,
		resume: options.resume,
		permissionMode: options.permissionMode ?? DEFAULT_CLAUDE_PERMISSION_MODE,
	};
	if (options.windows) {
		const argv = windowsClaudeWrapperArgv({ ...common, resume7577: report, cwd: options.cwd });
		// The Windows builder drops the report when it would not fit hc's frame
		// for this folder; then nothing would resume, so nothing is kept.
		const reports = argv.at(-1)?.endsWith(',$true)') === true;
		return { argv, keep: report && reports };
	}
	return { argv: claudeWrapperArgv({ ...common, resumeReport: report }), keep: report };
}

/** The TUI's arguments after `claude`: the same session, in the mode the wrapper ran in. */
export function controlledTuiArgs(sessionId: string, permissionMode: ClaudePermissionMode = DEFAULT_CLAUDE_PERMISSION_MODE): string[] {
	return ['--permission-mode', permissionMode, '--resume', sessionId];
}

/** A fresh Claude session id. */
export function newSessionId(): string {
	return crypto.randomUUID();
}

/**
 * Why a controlled terminal cannot switch to `to` now, or null when it can.
 * Its status is the wrapper's 7501 report (or the TUI's own): a working or
 * blocked agent would lose its turn or its open request to the kill.
 */
export function controlledSwitchIssue(terminal: Pick<HcTerminal, 'status' | 'labels'>, controlled: ControlledSession | null, to: ControlledSession['view']): string | null {
	if (!controlled) return 'this agent is not a controlled one';
	if (controlled.view === to) return to === 'tui' ? 'the agent runs its TUI already' : 'the agent runs controlled already';
	const state = terminal.status?.state;
	if (state === 'working') return 'the agent is working; switch once its turn has ended';
	if (state === 'blocked') return 'the agent is waiting for an answer; answer it first';
	return null;
}

/**
 * The view a tab shows once it follows a controlled session to its new
 * terminal: the native view on the stream face, whose screen is JSON; the
 * terminal on the TUI, which is what the switch was for.
 */
export function controlledTabView(view: ControlledSession['view']): 'native' | 'terminal' {
	return view === 'stream' ? 'native' : 'terminal';
}

/** How long a controlled row that went is waited for under another address. */
export const FOLLOW_WINDOW_MS = 60_000;

/**
 * Pairs a controlled row that left the scope with the one that came under
 * the same session: the view switch's kill, remove and run. Fed with the
 * scope's `removed` and `added` rows in order; {@link added} answers the
 * address the session had before, which tabs still show.
 */
export class ControlledFollower {
	private readonly gone = new Map<string, { address: string; at: number }>();

	constructor(private readonly windowMs = FOLLOW_WINDOW_MS) {}

	removed(row: Pick<PaneState, 'paneId' | 'controlled'>, now: number): void {
		const session = row.controlled?.sessionId;
		if (!session) return;
		this.prune(now);
		this.gone.set(session, { address: row.paneId, at: now });
	}

	/** The address the row's session had before it moved, or null. */
	added(row: Pick<PaneState, 'paneId' | 'controlled'>, now: number): string | null {
		const session = row.controlled?.sessionId;
		if (!session) return null;
		const before = this.gone.get(session);
		this.gone.delete(session);
		if (!before || now - before.at > this.windowMs || before.address === row.paneId) return null;
		return before.address;
	}

	private prune(now: number): void {
		for (const [session, entry] of this.gone) {
			if (now - entry.at > this.windowMs) this.gone.delete(session);
		}
	}
}
