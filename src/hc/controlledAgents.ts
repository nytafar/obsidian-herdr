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
import { LABEL_STREAM_VIEW, streamSessionOf, type HcTerminal } from './model';

/** How long an agent nothing holds stays attached: a view closed and opened again finds it as it was. */
export const CONTROLLED_LINGER_MS = 30_000;

/** The wrapper's status record names this app (`../claude/streamWrapper.ts`). */
const WRAPPER_APP = 'claude-code';

/** Whether a terminal runs a controlled Claude agent: the stream label, not finished, not its TUI face. */
export function isControlledTerminal(terminal: HcTerminal | undefined): boolean {
	if (!terminal || terminal.state === 'finished') return false;
	if (!streamSessionOf(terminal.labels)) return false;
	return (terminal.labels[LABEL_STREAM_VIEW] ?? 'stream') !== 'tui';
}

/** Whether the wrapper reports in the terminal now, which is when a new attach may be made. */
export function wrapperReports(terminal: HcTerminal | undefined): boolean {
	return isControlledTerminal(terminal) && terminal?.status?.app.trim().toLowerCase() === WRAPPER_APP;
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
	timers: ClaudeTimers;
	/** Where Claude writes a project rule for an agent in `cwd`; absent or null when not known (a remote core). */
	settings?: (cwd: string) => LocalSettingsTarget | null;
	/** This client's control request prefix; {@link controlPrefix} when left out. */
	requestPrefix?: string;
	lingerMs?: number;
	/** How a terminal is attached to; an {@link HcStreamChild} on the link when left out. */
	attach?: (address: string, onResync: () => void) => ControlledChild;
}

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

export class HcControlledAgents {
	private readonly entries = new Map<string, Entry>();
	private readonly listeners = new Set<Listener>();
	private readonly prefix: string;
	private terminalOf: ((address: string) => HcTerminal | undefined) | null;
	private disposed = false;

	constructor(private readonly options: HcControlledAgentsOptions) {
		this.prefix = options.requestPrefix ?? controlPrefix();
		this.terminalOf = options.terminal ?? null;
	}

	/** The scope's terminals, once the connection has one. */
	setTerminals(terminal: (address: string) => HcTerminal | undefined): void {
		this.terminalOf = terminal;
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

	private changed(address: string, entry: Entry, change: ControlledChange): void {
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
			const hold = agents.hold(target);
			if (!hold) return Promise.reject(new Error(NOT_ATTACHED));
			const { agent } = hold;
			const run = async (): Promise<unknown> => {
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
					// The mode it was started with is not known here; the stream's `init` says it.
					case 'agent.start_info':
						return {};
					default:
						throw new Error(`${method} is not supported by a controlled agent`);
				}
			};
			return run().then(
				(value) => {
					hold.release();
					return value as T;
				},
				(error: unknown) => {
					hold.release();
					throw error instanceof Error ? error : new Error(String(error));
				},
			);
		},
	};
}
