/**
 * The controlled Claude agents (ADR-0021, #216) one herdr-core connection
 * has attached to: one {@link ControlledClaude} per terminal a native view
 * follows or something prompts, each on its own attach channel of the
 * runtime's terminal link (ADR-0020), never painted.
 *
 * - **Which terminals.** One labelled with the session it was started on
 *   (`gjetr.stream`, {@link streamSessionOf}) and not switched to Claude's
 *   TUI, which is an ordinary Claude pane again. A new attach is made only
 *   while the wrapper reports (its `app=claude-code` status record), so a
 *   terminal that came back as a shell is left alone.
 * - **Held, then let go.** A session model following the pane holds its
 *   agent (`SessionWatcher.follow`); a prompt or a setting holds it for the
 *   call. The last hold let go keeps it attached for {@link CONTROLLED_LINGER_MS},
 *   then detaches: closing the view never stops the agent, and neither does
 *   the connection being retired or the plugin unloading ({@link dispose}).
 * - **The `agent.*` client.** {@link controlledClient} answers the same
 *   methods the `claude` kind's client does (`../claude/scope.ts`), so the
 *   native view's senders for both are one set (`../claude/nativeSenders.ts`).
 *
 * No Obsidian: the link, the timers and the attach are injected.
 */

import { HcStreamChild } from '../claude/hcStreamChild';
import {
	ControlledClaude,
	NOT_ATTACHED,
	type ControlledChange,
	type ControlledChild,
} from '../claude/controlledAgent';
import type { ClaudeTimers } from '../claude/process';
import type { LocalSettingsTarget } from '../claude/projectRoot';
import type { ClaudeRespondParams } from '../claude/scope';
import { promptImages } from '../native/promptImages';
import type { PromptClient } from '../native/promptSender';
import type { Unsubscribe } from '../native/sessionWatcher';
import type { HcTerminalLink } from './terminalLink';
import { renameCommand } from '../agentName';
import { isStreamFace, LABEL_SESSION_NAME, LABEL_STREAM, LABEL_STREAM_MODE, streamWrapperRuns, type HcTerminal } from './model';
import { SESSION_ID_RE } from '../claude/protocol';
import { normalizePermissionMode } from '../runtimes';
import type { ControlledAccess } from './controlled';
import type { ControlledTranscripts } from './controlledTranscript';
import { sessionLabelOf } from '../sessionHook/label';

/**
 * How long a prompt, an answer or a setting waits for a controlled terminal
 * to be ready (#216 review): for the scope to list a terminal just started,
 * and for the wrapper's first status report, which comes as it starts.
 */
export const CONTROLLED_READY_MS = 10_000;

/** Said when a pane the scope has not listed is asked to take keys or a prompt. */
export const NOT_LISTED = 'herdr-core has not listed this terminal yet, so nothing was sent';

/** Said for anything that would type into a controlled agent's terminal (ADR-0021). */
export const CONTROLLED_NO_KEYS =
	"this agent runs controlled: its terminal reads Claude's protocol, so Gjetr never types into it. Use the native view, or open it as a TUI";

/** How long an agent nothing holds stays attached: a view closed and opened again finds it as it was. */
export const CONTROLLED_LINGER_MS = 30_000;

/** Whether a terminal runs a controlled Claude agent: the stream label, not finished, not its TUI face. */
export function isControlledTerminal(terminal: HcTerminal | undefined): boolean {
	return terminal !== undefined && terminal.state !== 'finished' && isStreamFace(terminal);
}

/**
 * Whether the wrapper reports in the terminal now, which is when a new attach
 * may be made: its own 7501 record ({@link streamWrapperRuns}), not Claude's
 * `app=claude-code`, which a Claude TUI started in a shell left after a rapid
 * loss reports too.
 */
export function wrapperReports(terminal: HcTerminal | undefined): boolean {
	return isControlledTerminal(terminal) && streamWrapperRuns(terminal);
}

/** A per-client prefix for control request ids: `oh-` and six base-36 digits. */
export function controlPrefix(random: () => number = Math.random): string {
	return `oh-${Math.floor(random() * 36 ** 6)
		.toString(36)
		.padStart(6, '0')}`;
}

export interface HcControlledAgentsOptions {
	/** The runtime's terminal link. */
	link: HcTerminalLink;
	/** The terminal record as the connection's scope has it now; absent before the scope is made. */
	terminal?: (address: string) => HcTerminal | undefined;
	/** Calls back after each record the scope took in (`HcScope.onIngested`); absent before the scope is made. */
	onTerminals?: TerminalFeed;
	/**
	 * Writes labels on a terminal: the session and mode the stream moved to
	 * (`gjetr.stream`, `gjetr.stream.mode`), so the view switch, rows and
	 * other clients read the session as it is now. Absent, nothing is written.
	 */
	writeLabels?: (address: string, labels: Record<string, string>) => Promise<unknown>;
	timers: ClaudeTimers;
	/** Where Claude writes a project rule for an agent in `cwd`; absent or null when not known (a remote core). */
	settings?: (cwd: string) => LocalSettingsTarget | null;
	/** This client's control request prefix; {@link controlPrefix} when left out. */
	requestPrefix?: string;
	lingerMs?: number;
	/** How a terminal is attached to; an {@link HcStreamChild} on the link when left out. */
	attach?: (address: string, onResync: () => void) => ControlledChild;
	/**
	 * Where the agents' transcripts are on the core's machine, which no hook
	 * label names (`./controlledTranscript.ts`); absent, only a label does.
	 */
	transcripts?: ControlledTranscripts;
}

/** A feed of changes to the scope's terminal records; returns the release. */
export type TerminalFeed = (listener: (address: string | null) => void) => Unsubscribe;

/** A hold on one agent; {@link release} once, again harmlessly. */
export interface ControlledHold {
	readonly agent: ControlledClaude;
	release(): void;
}

interface Entry {
	agent: ControlledClaude;
	holds: number;
	linger: unknown;
}

type Listener = (address: string, change: ControlledChange) => void;

/**
 * {@link ControlledAccess.transcriptExists} for the agent on `terminal`: the
 * hook's label names the transcript, else the core's machine says where it is.
 */
export async function controlledTranscriptExists(
	terminal: HcTerminal | undefined,
	session: string,
	transcripts: ControlledTranscripts | undefined,
): Promise<boolean | null> {
	if (!terminal || !transcripts) return null;
	const label = sessionLabelOf(terminal.labels);
	let path = label && label.sessionId === session ? label.transcriptPath : null;
	if (!path) {
		const place = await transcripts.place(terminal.cwd);
		path = place ? transcripts.path(terminal.cwd, session) : null;
	}
	return path ? transcripts.exists(path) : null;
}

export class HcControlledAgents {
	private readonly entries = new Map<string, Entry>();
	private readonly listeners = new Set<Listener>();
	private readonly prefix: string;
	private terminalOf: ((address: string) => HcTerminal | undefined) | null;
	private feed: TerminalFeed | null;
	/** Labels written per terminal, so one value is written once however often the stream repeats it. */
	private readonly written = new Map<string, Record<string, string>>();
	private disposed = false;

	constructor(private readonly options: HcControlledAgentsOptions) {
		this.prefix = options.requestPrefix ?? controlPrefix();
		this.terminalOf = options.terminal ?? null;
		this.feed = options.onTerminals ?? null;
	}

	/** Where the agents' transcripts are on the core's machine, when this connection can ask. */
	get transcripts(): ControlledTranscripts | null {
		return this.options.transcripts ?? null;
	}

	/**
	 * The transcript of a controlled terminal's `session`: the hook's label
	 * when it names that session, else the one found on the core's machine;
	 * null while neither is known.
	 */
	transcriptPath(address: string, session: string): string | null {
		const terminal = this.terminal(address);
		if (!terminal) return null;
		const label = sessionLabelOf(terminal.labels);
		if (label && label.sessionId === session) return label.transcriptPath;
		return this.options.transcripts?.path(terminal.cwd, session) ?? null;
	}

	/** The scope's terminals, once the connection has one. */
	setTerminals(terminal: (address: string) => HcTerminal | undefined, feed?: TerminalFeed): void {
		this.terminalOf = terminal;
		if (feed) this.feed = feed;
	}

	/**
	 * Waits, up to `ms`, until `ready` says yes of the terminal's record,
	 * checking after each record the scope takes in. Resolves to whether it
	 * did; at once when it does already, or when no feed would tell.
	 */
	private when(address: string, ready: (terminal: HcTerminal | undefined) => boolean, ms: number): Promise<boolean> {
		if (ready(this.terminal(address))) return Promise.resolve(true);
		const feed = this.feed;
		if (!feed || this.disposed) return Promise.resolve(false);
		return new Promise((resolve) => {
			let done = false;
			let timer: unknown = null;
			let off: Unsubscribe | null = null;
			const finish = (value: boolean): void => {
				if (done) return;
				done = true;
				off?.();
				if (timer !== null) this.options.timers.clearTimeout(timer);
				resolve(value);
			};
			off = feed((changed) => {
				if (this.disposed) finish(false);
				else if ((changed === null || changed === address) && ready(this.terminal(address))) finish(true);
			});
			timer = this.options.timers.setTimeout(() => finish(ready(this.terminal(address))), ms);
		});
	}

	/** Whether the scope has the terminal's record. */
	knows(address: string): boolean {
		return this.terminal(address) !== undefined;
	}

	/** Settles once the scope has the terminal's record, or after `ms`; true when it has. */
	whenKnown(address: string, ms = CONTROLLED_READY_MS): Promise<boolean> {
		return this.when(address, (terminal) => terminal !== undefined, ms);
	}

	/**
	 * {@link hold}, waiting first for a terminal the scope has not listed yet
	 * or whose wrapper has not reported yet (a prompt sent as the agent
	 * starts); null when it turns out to be no controlled agent's, or the
	 * wait runs out.
	 */
	async holdWhenReady(address: string, ms = CONTROLLED_READY_MS): Promise<ControlledHold | null> {
		const now = this.hold(address);
		if (now) return now;
		const terminal = this.terminal(address);
		// Listed, and not a controlled agent's stream face: nothing will come.
		if (terminal && !isControlledTerminal(terminal)) return null;
		const settled = (record: HcTerminal | undefined): boolean =>
			wrapperReports(record) || (record !== undefined && !isControlledTerminal(record));
		const ready = await this.when(address, settled, ms);
		return ready ? this.hold(address) : null;
	}

	/** What the view switch and Stop read of these agents ({@link ControlledAccess}). */
	access(): ControlledAccess {
		return {
			session: (address) => this.get(address)?.sessionId || null,
			mode: (address) => this.get(address)?.info.permissionMode ?? null,
			transcriptExists: (address, session) => controlledTranscriptExists(this.terminal(address), session, this.options.transcripts),
			rename: async (address, name) => {
				const hold = await this.holdWhenReady(address);
				if (!hold) return NOT_ATTACHED;
				try {
					hold.agent.prompt(renameCommand(name));
				} catch (error) {
					return error instanceof Error ? error.message : String(error);
				} finally {
					hold.release();
				}
				return null;
			},
			stop: async (address) => {
				const hold = this.hold(address);
				if (!hold) return false;
				try {
					await hold.agent.stop();
				} finally {
					hold.release();
				}
				return true;
			},
		};
	}

	/** The terminal as the scope has it, or undefined. */
	terminal(address: string): HcTerminal | undefined {
		return this.terminalOf?.(address);
	}

	/** Whether the pane is a controlled agent's terminal now. */
	controls(address: string): boolean {
		return isControlledTerminal(this.terminal(address));
	}

	/** The attached agent of a terminal, or null. */
	get(address: string): ControlledClaude | null {
		return this.entries.get(address)?.agent ?? null;
	}

	/** Terminals with an agent attached. */
	addresses(): string[] {
		return [...this.entries.keys()];
	}

	/**
	 * Holds the agent of a controlled terminal, attaching first when nothing
	 * did; null for a terminal that is no controlled agent's now, or whose
	 * wrapper does not report (yet, or any more).
	 */
	hold(address: string): ControlledHold | null {
		if (this.disposed) return null;
		let entry = this.entries.get(address);
		if (!entry) {
			const terminal = this.terminal(address);
			if (!wrapperReports(terminal)) return null;
			const created = this.create(address, terminal?.cwd ?? '');
			if (!created) return null;
			entry = created;
		}
		const held = entry;
		if (held.linger !== null) {
			this.options.timers.clearTimeout(held.linger);
			held.linger = null;
		}
		held.holds++;
		let live = true;
		return {
			agent: held.agent,
			release: () => {
				if (!live) return;
				live = false;
				held.holds--;
				if (held.holds > 0 || this.entries.get(address) !== held) return;
				held.linger = this.options.timers.setTimeout(() => {
					held.linger = null;
					if (held.holds === 0 && this.entries.get(address) === held) this.forget(address);
				}, this.options.lingerMs ?? CONTROLLED_LINGER_MS);
			},
		};
	}

	/** Lets go of a terminal's agent now (it left the scope, finished, or became the TUI). */
	forget(address: string): void {
		const entry = this.entries.get(address);
		this.written.delete(address);
		if (!entry) return;
		this.entries.delete(address);
		if (entry.linger !== null) this.options.timers.clearTimeout(entry.linger);
		entry.agent.detach();
	}

	on(listener: Listener): Unsubscribe {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/** The connection is retired or the plugin unloads: every agent is let go of, none stopped. */
	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		for (const address of [...this.entries.keys()]) this.forget(address);
		this.listeners.clear();
		this.written.clear();
	}

	private create(address: string, cwd: string): Entry | null {
		const attach =
			this.options.attach ??
			((terminal: string, onResync: () => void) =>
				new HcStreamChild({ link: this.options.link, terminal, timers: this.options.timers, onResync: () => onResync() }));
		const entry: Entry = {
			agent: new ControlledClaude({
				attach: (onResync) => attach(address, onResync),
				timers: this.options.timers,
				requestPrefix: this.prefix,
				settings: this.options.settings?.(cwd) ?? null,
				onChange: (change) => this.changed(address, entry, change),
			}),
			holds: 0,
			linger: null,
		};
		this.entries.set(address, entry);
		entry.agent.start();
		// An attach that failed outright has ended already.
		if (this.entries.get(address) !== entry) return null;
		return entry;
	}

	/**
	 * Keeps the terminal's labels on the session and mode the stream names
	 * (#216 review): a `/clear` moves the session, a picker the mode, and the
	 * view switch and every other client read both off the labels. Each value
	 * is written once; a failed write is tried again with the next change.
	 */
	private syncLabels(address: string, agent: ControlledClaude): void {
		const write = this.options.writeLabels;
		const terminal = this.terminal(address);
		if (!write || !terminal || !isControlledTerminal(terminal)) return;
		const wanted: Record<string, string> = {};
		const session = agent.sessionId;
		if (session && SESSION_ID_RE.test(session) && terminal.labels[LABEL_STREAM] !== session) wanted[LABEL_STREAM] = session;
		const said = agent.info.permissionMode;
		const mode = said ? normalizePermissionMode(said) : null;
		if (mode && terminal.labels[LABEL_STREAM_MODE] !== mode) wanted[LABEL_STREAM_MODE] = mode;
		// The session's name, which a stream face's title never carries (finding agent-names).
		const title = agent.sessionTitle.trim();
		if (title && terminal.labels[LABEL_SESSION_NAME] !== title) wanted[LABEL_SESSION_NAME] = title;
		// A new session (`/clear`) has no name yet: the old one's goes with the label's session.
		else if (!title && wanted[LABEL_STREAM] && terminal.labels[LABEL_SESSION_NAME]) wanted[LABEL_SESSION_NAME] = '';
		const before = this.written.get(address) ?? {};
		const fresh = Object.entries(wanted).filter(([key, value]) => before[key] !== value);
		if (fresh.length === 0) return;
		const labels = Object.fromEntries(fresh);
		this.written.set(address, { ...before, ...labels });
		write(address, labels).catch(() => {
			const now = this.written.get(address);
			if (!now) return;
			for (const key of Object.keys(labels)) {
				if (now[key] === labels[key]) delete now[key];
			}
		});
	}

	private changed(address: string, entry: Entry, change: ControlledChange): void {
		if ((change === 'session' || change === 'info') && this.entries.get(address) === entry) this.syncLabels(address, entry.agent);
		if (change === 'ended' && this.entries.get(address) === entry) {
			this.entries.delete(address);
			if (entry.linger !== null) this.options.timers.clearTimeout(entry.linger);
		}
		for (const listener of [...this.listeners]) {
			try {
				listener(address, change);
			} catch {
				// One bad subscriber must not stop the others.
			}
		}
	}
}

/** A request's string parameter; anything else is refused as empty. */
function stringParam(value: unknown): string {
	if (typeof value !== 'string' || !value) throw new Error('a setting needs a value');
	return value;
}

/**
 * The `agent.*` methods of the `claude` kind's client (`../claude/scope.ts`)
 * over the controlled agents: the same senders serve both. Each call holds
 * the agent for its duration, attaching when nothing did.
 */
export function controlledClient(agents: HcControlledAgents): PromptClient {
	return {
		request<T>(method: string, params: unknown): Promise<T> {
			const args = (params ?? {}) as Record<string, unknown>;
			const target = typeof args.target === 'string' ? args.target : '';
			const run = async (hold: ControlledHold): Promise<unknown> => {
				const { agent } = hold;
				switch (method) {
					case 'agent.prompt':
						agent.prompt(typeof args.text === 'string' ? args.text : '', promptImages(args.images));
						return null;
					case 'agent.interrupt':
						agent.interrupt();
						return null;
					case 'agent.respond': {
						const { request, answer } = args as unknown as ClaudeRespondParams;
						agent.respond(request, answer);
						return null;
					}
					case 'agent.set_model':
						await agent.changeSetting({ setting: 'model', model: stringParam(args.model) });
						return null;
					case 'agent.set_effort':
						await agent.changeSetting({ setting: 'effort', effort: stringParam(args.effort) });
						return null;
					case 'agent.set_permission_mode':
						await agent.changeSetting({ setting: 'mode', mode: stringParam(args.mode) });
						return null;
					case 'agent.context_usage':
						return agent.contextUsage();
					// The mode kept on the terminal (start, switch, last change); the stream's `init` says it too.
					case 'agent.start_info': {
						const mode = agents.terminal(target)?.labels[LABEL_STREAM_MODE];
						return mode ? { permissionMode: mode } : {};
					}
					default:
						throw new Error(`${method} is not supported by a controlled agent`);
				}
			};
			// A prompt sent as the agent starts waits for its wrapper to report (#216 review).
			return agents.holdWhenReady(target).then((hold) => {
				if (!hold) throw new Error(NOT_ATTACHED);
				return run(hold).then(
					(value) => {
						hold.release();
						return value as T;
					},
					(error: unknown) => {
						hold.release();
						throw error instanceof Error ? error : new Error(String(error));
					},
				);
			});
		},
	};
}
