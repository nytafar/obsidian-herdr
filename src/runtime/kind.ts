/**
 * The runtime kind seam (ADR-0004, ADR-0005).
 *
 * A runtime is a kind on a target (`runtimes.ts`). Everything that differs by
 * kind goes through one {@link RuntimeKindAdapter}: how a connection is
 * opened (transport, client, scope), how a terminal tab reaches a pane, what
 * the folder and row actions send, how the native view's prompt box delivers
 * text, and which of those exist at all. The plugin holds one adapter per kind
 * and asks the one of the runtime in question; nothing outside an adapter
 * decides by kind or by target.
 *
 * The native view's inputs come through the same seam: a kind with a native
 * view supplies a {@link NativeSessionAdapter} — a session watcher per live
 * connection and a transcript source per target — and the session models
 * never learn which kind they read (ADR-0006).
 *
 * The herdr kind is `herdrKind.ts`, today's code behind this interface. The
 * herdr-core kind is `herdrCoreKind.ts`: its agent list, actions, senders and
 * terminal tabs run over `hc connect`. The `claude` kind is `claudeKind.ts`:
 * Claude Code processes the plugin starts itself, over pipes, with no
 * multiplexer at all (ADR-0007). {@link unavailableKind} remains for a
 * kind a build lists but cannot run at all.
 *
 * Features one kind lacks are capabilities, not errors (ADR-0004): the UI
 * reads {@link RuntimeCapabilities} and leaves out what a kind cannot do.
 */

import type { ActionHost } from '../actions';
import type { TerminalStartOptions } from '../bridge/terminalSession';
import type {
	Connection,
	ConnectionClient,
	ConnectionDriver,
	ConnectionScope,
	ConnectionTunnel,
	Endpoint,
} from '../connection';
import type { AgentControls } from '../native/agentControls';
import type { ConversationSource } from '../native/conversationSource';
import type { SessionWatcher } from '../native/sessionWatcher';
import type { TranscriptSource } from '../native/transcriptSource';
import type { CommandCatalogSource } from '../native/commandCatalog';
import type { PaneSession } from '../views/paneTerminal';
import { isRemoteTarget, issueSentence, type ClaudePermissionMode, type RuntimeConfig, type RuntimeKind } from '../runtimes';
import type { DiscoveryResult } from '../herdr/binary';
import type { TabLabels } from '../tabLabels';
import type { AgentProbe } from '../agents/catalog';
import type { HookMachine } from '../sessionHook/installer';
import type { DictationHost } from '../voice/claudeVoice';
import type { StatusLine } from '../settings';

/**
 * What a runtime of a kind can do, as the UI asks it. herdr has all of it;
 * herdr-core has no tabs, splits, rename or pane focus (ADR-0005), and its
 * native view needs the Claude session hook per terminal (ADR-0006).
 */
export interface RuntimeCapabilities {
	/** "New tab here", and tab labels for grouping. */
	tabs: boolean;
	/** "Split here". */
	splits: boolean;
	/** "Start agent here", from the folder menus and the list toolbar. */
	startAgent: boolean;
	/** "Rename agent" in the row menu. */
	rename: boolean;
	/** Focusing the pane in the runtime's own UI from a row. */
	focus: boolean;
	/** "Terminate agent" in the row menu. */
	close: boolean;
	/**
	 * Pins live on the runtime, shared with its other clients (herdr-core's
	 * `herdr.pinned` label, ADR-0005), rather than in this plugin's settings.
	 */
	sharedPins: boolean;
	/**
	 * Agents are the plugin's own processes, and a row outlives its process
	 * as a stopped, resumable session (the `claude` kind, ADR-0007): the row
	 * menu offers "Stop agent" for a running row, "Forget agent" for a
	 * stopped one, and graduation to a multiplexer runtime.
	 */
	resumable: boolean;
	/**
	 * "Open shell here": a plain shell in a terminal tab, not an agent (the
	 * `claude` kind's pty, ADR-0007's D2 and ADR-0008).
	 */
	shells: boolean;
	/**
	 * A resumable row can continue here (graduation, ADR-0007): the kind runs
	 * `claude --resume <session>` in a pane of its own, on this machine.
	 */
	continueTarget: boolean;
	/**
	 * The native view, which follows the agent session the kind reports. A
	 * kind that has it supplies {@link RuntimeKindAdapter.native}, which also
	 * says on which targets its transcripts can be read (ADR-0002, ADR-0006).
	 */
	nativeView: boolean;
	/**
	 * A terminal tab's header has the observe/control eye and Reconnect. Not on
	 * herdr-core, where a tab attaches again by itself and only whoever used the
	 * terminal last sets its size: both are in the tab menu there, and in the
	 * status strip when they are needed (Lasse, 2026-12-03).
	 */
	attachButtons: boolean;
}

export const HERDR_CAPABILITIES: Readonly<RuntimeCapabilities> = Object.freeze({
	tabs: true,
	splits: true,
	startAgent: true,
	rename: true,
	focus: true,
	close: true,
	sharedPins: false,
	resumable: false,
	shells: false,
	continueTarget: true,
	nativeView: true,
	attachButtons: true,
});

/**
 * ADR-0005's mapping: start and close exist, the rest has no hc method. The
 * native view follows the session label the Claude hook writes (ADR-0006).
 */
export const HERDR_CORE_CAPABILITIES: Readonly<RuntimeCapabilities> = Object.freeze({
	tabs: false,
	splits: false,
	startAgent: true,
	rename: false,
	focus: false,
	close: true,
	sharedPins: true,
	resumable: false,
	shells: false,
	continueTarget: true,
	nativeView: true,
	attachButtons: false,
});

/**
 * ADR-0007's `claude` kind: agents are started and stopped, nothing else. No
 * tabs, splits or focus exist without a multiplexer, and a rename would only
 * rename a stored row, so it is left out with the rest.
 */
export const CLAUDE_CAPABILITIES: Readonly<RuntimeCapabilities> = Object.freeze({
	tabs: false,
	splits: false,
	startAgent: true,
	rename: false,
	focus: false,
	close: true,
	sharedPins: false,
	resumable: true,
	shells: true,
	continueTarget: false,
	nativeView: true,
	attachButtons: true,
});

/**
 * How far a runtime's report of an agent's session can be trusted (#137,
 * ADR-0010):
 *
 * - `trusted` — the session the runtime puts on a pane is that pane's agent's.
 * - `hint` — the runtime reports one, but it may belong to another pane: herdr
 *   hears Codex's session from a hook that runs in Codex's shared daemon and
 *   reports to the pane that started the daemon (finding `agent-codex`), and
 *   nothing tells such a report from a right one.
 * - `absent` — the runtime reports no session for that agent at all.
 *
 * The native view is offered only on a trusted binding: a hint would show
 * another pane's conversation as this one's.
 */
export type SessionBinding = 'trusted' | 'hint' | 'absent';

/**
 * Each kind's session bindings, by the agent catalog's ids; an agent not
 * listed is `absent`, since nothing measured says its sessions can be taken.
 *
 * - **herdr** reports Claude's session from Claude's own `SessionStart` hook,
 *   per pane; Codex's only correctly under `--no-daemon`, which herdr cannot
 *   tell apart (measured 2026-11-06, `docs/architecture.md`, "A second agent:
 *   Codex").
 * - **herdr-core** has the plugin's Claude session hook label (ADR-0006) and
 *   nothing for any other agent.
 * - **claude** runs Claude and holds its session itself (ADR-0007).
 */
export const AGENT_SESSIONS: Readonly<Record<RuntimeKind, Readonly<Record<string, SessionBinding>>>> = Object.freeze({
	herdr: Object.freeze({ claude: 'trusted', codex: 'hint' }),
	'herdr-core': Object.freeze({ claude: 'trusted' }),
	claude: Object.freeze({ claude: 'trusted' }),
});

/** How far a runtime of `kind` can be trusted on `agent`'s session. */
export function sessionBinding(kind: RuntimeKind, agent: string): SessionBinding {
	return AGENT_SESSIONS[kind]?.[agent] ?? 'absent';
}

/** Why the native view is not offered for a kind without agent sessions. */
export const NATIVE_NO_SESSION_REASON = 'no agent session for this runtime kind';

/**
 * Why the native view is not offered for a runtime whose kind has one but
 * cannot reach its transcripts from here, on a target that is not remote.
 * The remote case has its own reason (`NATIVE_REMOTE_REASON`).
 */
export const NATIVE_NO_TRANSCRIPT_REASON = 'transcripts not readable here';

/**
 * How a runtime's transcripts are reached: `local`, files on this machine; or
 * `rpc`, over the runtime's own connection (herdr-core's `file.read`,
 * ADR-0006).
 */
export type TranscriptAccess = 'local' | 'rpc';

/**
 * What the native view reads of a runtime kind (ADR-0003, ADR-0006). The
 * session models ask for it per runtime, and never for another runtime's on
 * its behalf.
 */
export interface NativeSessionAdapter<
	C extends ConnectionClient = ConnectionClient,
	S extends ConnectionScope = ConnectionScope,
	T extends ConnectionTunnel = ConnectionTunnel,
> {
	/**
	 * How this endpoint's transcripts are reached, or null when they cannot be
	 * from this machine, which rules the native view out on that endpoint
	 * whatever the capability says (herdr over SSH).
	 */
	transcriptAccess(endpoint: Endpoint): TranscriptAccess | null;
	/**
	 * The session watcher over one live connection of this kind, or null when
	 * this connection cannot back one. Called again for every new connection;
	 * the plugin keeps one per connection.
	 */
	watcher(connection: Connection<C, S, T>): SessionWatcher | null;
	/**
	 * Where this endpoint's transcripts are read, or null while they cannot be.
	 * `connection` is the published connection when it is this endpoint's,
	 * else null: a `local` source needs none and stays readable while another
	 * runtime is active, an `rpc` one has nothing to read through without it.
	 * Return the same object for as long as it stays usable, since a session
	 * model reopens its tail whenever the source it is given changes.
	 */
	transcripts(endpoint: Endpoint, connection: Connection<C, S, T> | null): TranscriptSource | null;
	/**
	 * Where the prompt box's `/` list of `agent` (the agent catalog's id) is
	 * read for this endpoint (#98): the machine the agent runs on. A reader
	 * is one agent's (ADR-0010): what herdr and herdr-core read today is
	 * Claude's directory layout, so another agent gets its own format's
	 * list, never Claude's. Not given, or null, is this machine's catalogue
	 * of the agent's format, read synchronously; an `rpc` endpoint gives a
	 * source over `connection` (the same rule as {@link transcripts}), or the
	 * agent's built-ins without one, never this machine's commands.
	 */
	commandCatalog?(
		endpoint: Endpoint,
		connection: Connection<C, S, T> | null,
		agent: string,
	): CommandCatalogSource | null;
	/**
	 * Where managed agents' threads are read over one live connection (spec
	 * 0.12.0, §6.1): herdr-core's managed Codex. Absent, or null, where the
	 * kind has none: every pane reads its transcript.
	 */
	threads?(connection: Connection<C, S, T>): ConversationSource | null;
}

/**
 * One value per connection object (its client or scope), made on first use
 * and dropped with that object: how a kind keeps the adapter's promise to
 * hand back the same watcher, source or catalogue for as long as it is usable.
 */
export function perConnection<K extends object, V>(): (key: K, make: () => V) => V {
	const values = new WeakMap<K, V>();
	return (key, make) => {
		let value = values.get(key);
		if (value === undefined) {
			value = make();
			values.set(key, value);
		}
		return value;
	};
}

/** What `discover` reports for a kind with no socket: only the binary, or why there is none. */
export function binaryDiscovery(binary: DiscoveryResult['binary'], error: string | null): DiscoveryResult {
	return { binary, status: null, identity: null, socketPath: '', error };
}

/** What every use of a herdr-core runtime said before its kind landed. */
export const HERDR_CORE_UNAVAILABLE =
	'herdr-core runtimes are not available in this version of the plugin yet';

/** What the plugin knows of a connection that its kind's status lines may need. */
export interface StatusContext {
	/** The runtime, by its live name. */
	runtime: Readonly<RuntimeConfig>;
	/** The newest attempt's discovery, or null before the first. */
	discovery: DiscoveryResult | null;
	/** The last connect or prime failure, or null. */
	error: string | null;
}

/** A kind's own status lines, then the last failure as a sentence. */
export function withStatusError(lines: StatusLine[], error: string | null): StatusLine[] {
	return error ? [...lines, { text: issueSentence(error), warning: true }] : lines;
}

/**
 * The status lines of a runtime that is not connected, for a kind with no
 * more to say: the program found on this machine, the state, the last failure.
 */
export function unconnectedStatusLines({ discovery, error }: Pick<StatusContext, 'discovery' | 'error'>): StatusLine[] {
	const binary = discovery?.binary;
	return withStatusError(
		[
			...(binary ? [{ text: `Binary: ${binary.path} (${binary.source})` }] : []),
			error ? { text: 'Not connected.', warning: true } : { text: 'Not connected yet.' },
		],
		error,
	);
}

/** What every kind's `startAgentHere` answers at least: the pane the agent runs in. */
export interface StartedPane {
	paneId: string;
}

/**
 * The folder and row actions, as the plugin calls them. herdr's are
 * `HerdrActions` (`actions.ts`); results are the kind's own, and callers read
 * only the two booleans and the started pane.
 */
export interface RuntimeActions {
	newTabHere(folderAbsPath: string): Promise<unknown>;
	splitHere(folderAbsPath: string): Promise<unknown>;
	/**
	 * Starts an agent in the folder. `options` is how graduation (ADR-0007)
	 * starts `claude --resume <id>` there: the kind to start instead of the
	 * default one, and arguments after its program. Without it, the default
	 * agent kind with no arguments, as from the menus.
	 */
	startAgentHere(folderAbsPath: string, options?: StartAgentOptions): Promise<StartedPane | null>;
	/** True when the pane is gone, so the caller drops its row and tabs. */
	closePane(paneId: string, endpointId: string): Promise<boolean>;
	renameAgent(paneId: string, name: string): Promise<unknown>;
	/** True when the runtime focused the pane. */
	focusPane(paneId: string): Promise<boolean>;
	/**
	 * Pins or unpins on the runtime; only for a kind with
	 * {@link RuntimeCapabilities.sharedPins}. True when the runtime took it.
	 */
	setPinned?(paneId: string, pinned: boolean): Promise<boolean>;
	/**
	 * Gets a row's agent ready to be opened, for a kind whose rows can be
	 * stopped (`claude`: spawns a stopped one with `--resume`). Absent where a
	 * row is always a live pane.
	 */
	resumeAgent?(paneId: string): Promise<void>;
	/** Removes a stopped row for good; only a kind whose rows can be stopped. */
	forgetAgent?(paneId: string, endpointId: string): Promise<boolean>;
	/** "Restart" a managed agent whose App Server stopped (spec 0.12.0, §8.3); only a kind that has them. */
	restartAgent?(paneId: string): Promise<void>;
	/**
	 * What graduating a row needs (ADR-0007): its cwd and session, after its
	 * process has stopped, and the permission mode it ran in. Null when the
	 * row has no conversation to continue.
	 */
	releaseForGraduation?(paneId: string): Promise<GraduationRelease | null>;
	/**
	 * A plain shell in the folder, in a terminal tab (the `claude` kind's
	 * pty, ADR-0008); `command` runs first, in plain view. Resolves to the
	 * shell's pane id, or null when it could not be opened. Only a kind with
	 * {@link RuntimeCapabilities.shells}.
	 */
	openShellHere?(folderAbsPath: string, command?: string): Promise<string | null>;
	/**
	 * Switches a controlled agent (ADR-0021) between its stream-json wrapper
	 * and its TUI: kill, remove, run the other face on the same session under
	 * the same name and labels. Resolves to the new terminal's address, or
	 * null with a notice when it did not switch. Only herdr-core.
	 */
	switchControlledView?(paneId: string, endpointId: string, to: 'stream' | 'tui'): Promise<string | null>;
}

/** A row handed to another runtime (ADR-0007). */
export interface GraduationRelease {
	cwd: string;
	sessionId: string;
	/** The `--permission-mode` the row ran with, so the new pane keeps it; absent for none. */
	permissionMode?: string;
	/**
	 * What the target's `startAgentHere` starts in `cwd` to resume the
	 * conversation: the releasing kind's own agent and arguments, so
	 * graduation builds no command line itself.
	 */
	start: StartAgentOptions;
	/** The session runs on the target now: the held row goes for good. */
	forget(): Promise<void>;
	/** The session did not move: the held row comes back, stopped, to resume here. */
	reclaim(): void;
}

/**
 * The agent `startAgentHere` starts, when it is not the runtime's default
 * (`agents/catalog.ts`'s `launchOf` builds one per catalog entry).
 */
export interface StartAgentOptions {
	/** herdr's agent kind (`claude`), instead of the runtime's default. */
	kind?: string;
	/**
	 * The program to run instead of the kind's own (a user's wrapper). Only
	 * herdr-core can: herdr's `agent.start` runs the kind's own program.
	 */
	command?: string;
	/** Arguments after the agent's program, e.g. `['--resume', '<id>']`. */
	args?: readonly string[];
	/** An hc template to run instead of a program (herdr-core only). */
	template?: string;
	/**
	 * Start Claude controlled (herdr-core only, ADR-0021): in stream-json
	 * mode behind the wrapper, answered by protocol, its terminal labelled
	 * with the session. `command` is the `claude` program, `args` are not used.
	 */
	controlled?: boolean;
	/**
	 * Start Codex managed (herdr-core only, spec 0.12.0, §8): a private App
	 * Server in a hidden terminal, the native view as its first client, the
	 * TUI once the first message has started a turn. `command` is the `codex`
	 * program; `args` are not used.
	 */
	managed?: boolean;
	/** What the notice calls the agent; the kind when absent. */
	label?: string;
	/**
	 * The agent's name, or a pattern of it (`{folder}`, `{vault}`), instead
	 * of the `agentNamePattern` setting; made unique the same way. The
	 * `claude` kind only, like the four below (ADR-0008's get-started flow).
	 */
	name?: string;
	/** The first prompt, sent as soon as the agent is started. */
	prompt?: string;
	/** The permission mode the row is pinned to, instead of the runtime's. */
	permissionMode?: ClaudePermissionMode;
	/** The row's cards offer only Allow once and Deny. */
	allowOnceOnly?: boolean;
	/**
	 * Open the agent's tab in this view whatever the settings say, and say
	 * nothing about the start: the caller does.
	 */
	view?: 'native';
}

/**
 * One runtime kind. `C`, `S` and `T` are the client, scope and transport its
 * connection driver builds; the plugin's coordinator is typed on them.
 */
export interface RuntimeKindAdapter<
	C extends ConnectionClient = ConnectionClient,
	S extends ConnectionScope = ConnectionScope,
	T extends ConnectionTunnel = ConnectionTunnel,
> {
	readonly kind: RuntimeKind;
	/**
	 * Null when runtimes of this kind can be used; otherwise the clause every
	 * use reports (settings, the agent list, a connect attempt, a terminal).
	 */
	readonly unavailable: string | null;
	/**
	 * Why a terminal tab on this kind cannot start, whatever the connection
	 * does, or null when it can. The tab shows it at once instead of waiting
	 * for a connection (a kind this build cannot run).
	 */
	readonly terminalUnavailable: string | null;
	readonly capabilities: Readonly<RuntimeCapabilities>;
	/**
	 * Why the kind itself rules the native view out, whatever the target, or
	 * null when only the target decides.
	 */
	readonly nativeUnavailable: string | null;
	/**
	 * The native view's watcher and transcript source; null for a kind with no
	 * native view (`capabilities.nativeView` false).
	 */
	readonly native: NativeSessionAdapter<C, S, T> | null;
	/** Transport, client and scope for one connection attempt; null while unavailable. */
	readonly connection: ConnectionDriver<C, S, T> | null;
	/**
	 * The bridge for one terminal tab on this endpoint. The kind builds its
	 * argv, or finds it once started (a local binary not discovered yet, which
	 * the session searches for itself). Throws a readable error when the tab
	 * cannot start whatever a connection does (an SSH runtime with no host, a
	 * kind this build cannot run, no pty here); the tab shows that message.
	 */
	createTerminalSession(options: TerminalStartOptions, endpoint: Endpoint): PaneSession;
	/**
	 * Why a pane of this kind has no native view though the kind has one, or
	 * null: a `claude` shell tab, which is no agent.
	 */
	paneNativeReason?(paneId: string): string | null;
	/**
	 * Why a pane of this kind has no terminal view though the kind has one,
	 * or null: a `claude` agent pinned to Allow once (ADR-0008's installer),
	 * whose terminal dialog could save a lasting rule. Its tabs show the
	 * native view instead.
	 */
	paneTerminalReason?(endpoint: Endpoint, paneId: string): string | null;
	/** A tab title for a pane no scope lists (a `claude` shell tab), or null. */
	paneTitle?(paneId: string): string | null;
	/**
	 * The last terminal tab showing this pane closed. The `claude` kind ends a
	 * shell then; an agent's TUI keeps running for the next tab.
	 */
	terminalReleased?(endpoint: Endpoint, paneId: string): void;
	/**
	 * A tab switched its pane to a view (ADR-0007's D2): the `claude` kind
	 * moves an agent switched to the native view back to a headless process
	 * once its turn is over. A switch to the terminal needs no call: the
	 * terminal that attaches asks for the TUI itself.
	 */
	paneViewChosen?(endpoint: Endpoint, paneId: string, view: 'native' | 'terminal'): void;
	/**
	 * "Open in terminal" on a pane whose agent has an input owner (spec
	 * 0.12.0, §10.1): the input moved to the terminal, and the terminal to
	 * attach, started when it was missing; why there is none; or null for a
	 * pane that opens as any other.
	 */
	openInTerminal?(endpoint: Endpoint, paneId: string): Promise<{ address: string } | { problem: string } | null>;
	/**
	 * What the terminal view shows in place of the pane's terminal, or null to
	 * attach to it: herdr-core's managed Codex row that is its App Server
	 * alone (spec 0.12.0, §7 rule 2). Read whenever the surface is chosen.
	 */
	terminalPlaceholder?(endpoint: Endpoint, paneId: string): string | null;
	/**
	 * Why a terminal tab's keystrokes do not reach the pane now, for its
	 * strip, or null when they do: herdr-core's managed Codex TUI while a
	 * native view has its input (spec 0.12.0, E9). Read whenever the strip is
	 * drawn; the strip offers "Open in terminal" to take the input.
	 */
	terminalInputClosed?(endpoint: Endpoint, paneId: string): string | null;
	/**
	 * A terminal tab closed whose runtime is no longer in the registry, so no
	 * endpoint names it: the `claude` kind ends a shell that is still its own
	 * process. Called for every kind that has it.
	 */
	paneOrphaned?(paneId: string): void;
	/**
	 * Opens a plain shell in the folder, outside any row (ADR-0008), and
	 * returns its pane id: only a kind that has shell tabs at all, whether or
	 * not this machine can run them ({@link RuntimeCapabilities.shells}).
	 */
	openShell?(folderAbsPath: string, command?: string): string;
	/**
	 * The plugin unloads: a kind whose agents are the plugin's own processes
	 * stops them, each in its own order (ADR-0007).
	 */
	dispose?(): Promise<void>;
	/**
	 * The window came back (focus, visible again) or the network did
	 * (`src/runtime/wake.ts`, throttled): a kind whose line can die without
	 * saying so asks it now, and cuts a redial's backoff short. `connection`
	 * is the published one, of whatever kind.
	 */
	wake?(connection: Connection<C, S, T> | null): void;
	/**
	 * The runtime registry changed: a kind whose agents are the plugin's own
	 * stops those of a runtime that is gone.
	 */
	registryChanged?(runtimes: readonly Readonly<RuntimeConfig>[]): void;
	/**
	 * A plugin setting the kind reads per call changed outside the settings
	 * tab (the hidden `codexManagedRemotePreview`, written in `data.json`):
	 * what the kind decided from it is decided again now.
	 */
	settingsChanged?(): void;
	/** Folder and row actions over the plugin's action host. */
	createActions(host: ActionHost): RuntimeActions;
	/**
	 * Which of these programs exist on the machine this connection's agents
	 * run on, for the agent catalog (issue #125): asked once per connection
	 * (`agents/catalogs.ts`). Absent for a kind whose catalog needs no probe
	 * (the `claude` kind starts Claude only). Never expected to reject.
	 */
	probeAgents?(connection: Connection<C, S, T>, programs: readonly string[]): Promise<AgentProbe>;
	/**
	 * Why this client cannot start Codex managed on `runtime` (spec 0.12.0,
	 * §8.1: the platform rule, one table), or null when it can. The + menu
	 * and the settings offer "Codex (managed)" only on null. Absent for a kind
	 * that has no managed agents.
	 */
	managedCodexIssue?(runtime: Readonly<RuntimeConfig>): string | null;
	/**
	 * Why "Codex (managed)" is not offered on `runtime` now (§11.1): the
	 * platform rule, then the preflight of its connection, which must have
	 * passed (§8.1). The + menu and the settings read this one.
	 */
	managedCodexStartIssue?(runtime: Readonly<RuntimeConfig>): string | null;
	/**
	 * The native view's controls of a pane's agent on `endpoint`, over that
	 * endpoint's connection's client, read per call and null while it is not
	 * the published one (`../native/agentControls.ts`): the prompt
	 * box's sender, the waiting card's keys and answers, the screen a dialog
	 * is answered on (#164, ADR-0009), the session bar's pickers (#161) and
	 * the context readout's breakdown (#171). Each is there only for a kind
	 * that has it: a multiplexer builds them with `multiplexerControls`, the
	 * `claude` kind over its own process (ADR-0007).
	 */
	controls(endpoint: Endpoint, client: () => C | null): AgentControls;
	/**
	 * The tab labels views on this connection read, built once per connection.
	 * `alive()` is true while that connection is the published one.
	 */
	createTabLabels(connection: Connection<C, S, T>, alive: () => boolean): TabLabels;
	/**
	 * The settings tab's status lines for this kind, below the runtime line,
	 * the last error included. Without a connection it says so itself.
	 */
	statusLines(connection: Connection<C, S, T> | null, context: StatusContext): StatusLine[];
	/**
	 * The machine the Claude session hook goes on for this connection
	 * (ADR-0006). Absent for a kind whose native view needs no hook.
	 */
	sessionHookMachine?(connection: Connection<C, S, T>): HookMachine;
	/**
	 * Where Claude Code's voice dictates over this connection (#199): the
	 * runtime machine's own, in the vault's folder there (`localVaultPath` is
	 * this machine's). Absent for a kind that cannot.
	 */
	dictationHost?(connection: Connection<C, S, T>, localVaultPath: string): DictationHost;
	/**
	 * A protocol mismatch on this connection, which the root status line
	 * warns about (herdr's, ADR-0004: warn, never refuse).
	 */
	mismatched?(connection: Connection<C, S, T> | null): boolean;
}

/**
 * A kind this build lists but cannot run yet. Its runtimes can be added and
 * selected; connecting fails at once with {@link unavailable}, a terminal tab
 * shows it, and an action that slips past the capabilities says it instead
 * of sending anything.
 */
export function unavailableKind(
	kind: RuntimeKind,
	reason: string,
	capabilities: Readonly<RuntimeCapabilities>,
	nativeUnavailable: string | null,
): RuntimeKindAdapter<never, never, never> {
	const refuse = (): Error => new Error(reason);
	return {
		kind,
		unavailable: reason,
		terminalUnavailable: reason,
		capabilities,
		nativeUnavailable,
		native: null,
		connection: null,
		createTerminalSession: () => {
			throw refuse();
		},
		createActions: (host) => {
			const say = (): void => host.notice(`Gjetr: ${reason}.`);
			return {
				newTabHere: () => Promise.resolve(say()),
				splitHere: () => Promise.resolve(say()),
				startAgentHere: () => {
					say();
					return Promise.resolve(null);
				},
				closePane: () => {
					say();
					return Promise.resolve(false);
				},
				renameAgent: () => Promise.resolve(say()),
				focusPane: () => {
					say();
					return Promise.resolve(false);
				},
			};
		},
		controls: () => ({
			prompt: { send: () => Promise.reject(refuse()) },
			keys: { sendKeys: () => Promise.reject(refuse()) },
		}),
		createTabLabels: () => {
			throw refuse();
		},
		statusLines: (_connection, context) => unconnectedStatusLines(context),
	};
}

/**
 * The native adapter that can back a native view of a pane on this endpoint,
 * or null when none can: the kind has no native view, or its transcripts are
 * out of reach on this target.
 */
export function nativeAdapterFor(
	adapter: Pick<RuntimeKindAdapter, 'capabilities' | 'native'>,
	endpoint: Endpoint,
): NativeSessionAdapter | null {
	const native = adapter.native;
	if (!adapter.capabilities.nativeView || !native) return null;
	return native.transcriptAccess(endpoint) === null ? null : native;
}

/**
 * Why a pane on this runtime cannot be shown in the native view, or null when
 * it can: the kind's own reason first, then the target's (ADR-0002).
 *
 * Gated on the capability and on transcript access, not on the target as
 * such: a remote runtime whose kind reads its transcripts over the
 * connection (`rpc`) is offered the view. `remote` is true only for a pane on
 * another machine whose transcripts cannot be reached, which is what herdr
 * over SSH still is.
 */
export function nativeViewBlock(
	adapter: Pick<RuntimeKindAdapter, 'capabilities' | 'nativeUnavailable' | 'native'>,
	endpoint: Endpoint,
): { remote: boolean; kindReason: string | null } {
	if (!adapter.capabilities.nativeView || !adapter.native) {
		return { remote: false, kindReason: adapter.nativeUnavailable ?? NATIVE_NO_SESSION_REASON };
	}
	if (nativeAdapterFor(adapter, endpoint)) return { remote: false, kindReason: null };
	if (isRemoteTarget(endpoint.runtime.target)) return { remote: true, kindReason: null };
	return { remote: false, kindReason: NATIVE_NO_TRANSCRIPT_REASON };
}
