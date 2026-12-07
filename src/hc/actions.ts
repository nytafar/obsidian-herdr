/**
 * Folder and row actions on a herdr-core runtime (ADR-0005's action
 * mapping); the prompt, keys and screen of one terminal are `./wire.ts`'s:
 *
 * - Start agent: `terminal.run {line, cwd, name, labels}`, labelled
 *   `herdr.seen=0` and, when the scope resolved a space, `herdr.space`, so the
 *   agent shows in herdr-app too ([[herdr-core-api]] §5; herdr-app
 *   `docs/labels.md`); and, except for a template, the plugin's own
 *   `obsidian-herdr.agent=<kind>`, the list's fallback kind (`LABEL_AGENT`).
 *   herdr-app adopts such a terminal into a new tab with no name; the tab is
 *   then named after the folder (#176) through the `herdr-app` document,
 *   the one place tab names live ({@link withTabName}).
 * - Close: `terminal.kill`, then `terminal.rm`.
 * - Pin: the shared `herdr.pinned` label.
 * - Rename names the agent's session through the agent ({@link HcActions.renameAgent});
 *   the terminal's own name is fixed, as hc has no rename.
 * - New tab, split and focus have no hc method: the capabilities hide
 *   them, and a call that slips through says so instead of sending anything.
 *
 * No Obsidian import: everything arrives through the same {@link ActionHost}
 * the herdr actions use.
 */

import {
	agentLabel,
	agentToStart,
	buildAgentName,
	FALLBACK_AGENT_KIND,
	folderName,
	type ActionHost,
	type Requester,
} from '../actions';
import { argIssue, posixCommandIssue, programOf, windowsCommandIssue } from '../agents/catalog';
import { WINDOWS_PATH_PREFIX } from './windowsPath';
import { SESSION_LABEL_KEY } from '../sessionHook/label';
import { remoteVaultPathIssue } from '../runtimes';
import type { RuntimeActions, StartAgentOptions } from '../runtime/kind';
import { HcError } from './connection';
import { describeHcError } from './wire';
import {
	controlledOf,
	hcAgentStatus,
	LABEL_AGENT,
	LABEL_PINNED,
	LABEL_SEEN,
	LABEL_SESSION_NAME,
	LABEL_SPACE,
	LABEL_STREAM,
	LABEL_STREAM_MODE,
	LABEL_STREAM_VIEW,
	isStreamFace,
	parseTerminal,
	type HcTerminal,
} from './model';
import {
	controlledMode,
	controlledStreamRun,
	controlledSwitchIssue,
	controlledTabView,
	controlledTuiArgs,
	CONTROLLED_CLAUDE_BINARY,
	currentControlledSession,
	newSessionId,
	type ControlledAccess,
} from './controlled';
import { DEFAULT_CLAUDE_PERMISSION_MODE, type ClaudePermissionMode } from '../runtimes';
import { managedPlatform } from '../codex/managed';
import { hcScopeKey, type ManagedCodexAccess } from './managedCodex';
import { renameTui } from './rename';
import { cleanSessionName, renameCommand, RENAME_WHILE_WORKING, sessionNameFromTitle } from '../agentName';
import { stripTitleSpinner } from '../herdr/scope';

/** How long `terminal.rm` is retried while a killed terminal is still `live`. */
export const RM_RETRY_MS = 2000;
const RM_POLL_MS = 100;

/**
 * The shell line that starts an agent: the user's own shell, interactive, so
 * its PATH and setup are the ones a terminal has (agents installed by mise,
 * nvm or `~/.local/bin`), and a shell again when the agent exits, as in a
 * herdr pane. The line itself is run by `sh -c` (`terminal.run` `line`); the
 * inner command is plain enough for bash, zsh and fish alike.
 *
 * `args` follow the program (graduation's `--resume <id>`, ADR-0007, or a
 * catalog entry's own, issue #125). They are written into a single-quoted
 * shell line, so only plain words are taken: letters, digits and
 * `._=/:@+,-`, nothing a shell would read twice. `command` is a catalog
 * entry's own program instead of the kind's: a name or a path, `~/` allowed
 * at the front, which bash, zsh and fish all expand.
 */
export function agentLaunchLine(kind: string, args: readonly string[] = [], own?: string): string {
	const program = own?.trim() || programOf(kind);
	const programIssue = posixCommandIssue(program);
	if (programIssue) throw new Error(programIssue);
	for (const arg of args) {
		const issue = argIssue(arg);
		if (issue) throw new Error(issue);
	}
	const command = [program, ...args].join(' ');
	return `SHELL="\${SHELL:-/bin/sh}"; export SHELL; exec "$SHELL" -ic '${command}; exec "$SHELL" -i'`;
}

/**
 * How a Windows core starts an agent (measured on pakkesel, hc 0.1.22,
 * 2026-11-29): hc runs a `line` with `cmd.exe /d /s /c`, so the POSIX line
 * above dies at once. Windows PowerShell instead, as argv: it finds the
 * program as `.exe`, `.cmd` or `.ps1` on the PATH (npm installs all three),
 * `-ExecutionPolicy Bypass` lets npm's `.ps1` shims run on a machine left at
 * the default policy, and `-NoExit` leaves a shell when the agent exits, as
 * the POSIX line does. Every word is single-quoted, which PowerShell reads
 * literally; the checks leave no quote in any of them. The program may be a
 * Windows path (`C:\Program Files\Agent\agent.exe`, either separator, review
 * F2), which the POSIX line refuses. A `~/` or `~\` program is under `$HOME`. No double quote anywhere, so nothing depends on how the
 * command line is re-split on its way to PowerShell.
 *
 * The PATH is first made the one a new terminal gets (`WINDOWS_PATH_PREFIX`,
 * `./windowsPath.ts`), which the agent probe searches too.
 */
export { WINDOWS_PATH_PREFIX };

export function windowsAgentArgv(kind: string, args: readonly string[] = [], own?: string): string[] {
	const program = own?.trim() || programOf(kind);
	const programIssue = windowsCommandIssue(program);
	if (programIssue) throw new Error(programIssue);
	for (const arg of args) {
		const issue = argIssue(arg);
		if (issue) throw new Error(issue);
	}
	const head = /^~[\\/]/.test(program) ? `(Join-Path $HOME '${program.slice(2)}')` : `'${program}'`;
	const command = [WINDOWS_PATH_PREFIX, '&', head, ...args.map((arg) => `'${arg}'`)].join(' ');
	return ['powershell.exe', '-NoLogo', '-NoExit', '-ExecutionPolicy', 'Bypass', '-Command', command];
}

/**
 * Whether a core runs on Windows. hc's API does not say, but it runs a `line`
 * in `cmd.exe` there and in `sh` elsewhere, so `echo %OS%` prints
 * `Windows_NT` on Windows only. Unknown (an older core, an error) counts as
 * not Windows, which is how every core was treated before.
 */
export async function hcCoreIsWindows(send: Requester): Promise<boolean> {
	return (await askCoreIsWindows(send)) ?? false;
}

/**
 * The core's answer to {@link hcCoreIsWindows}; null when it gave none (the
 * connection dropped or the ask timed out), which says nothing about the
 * core. An error the core sent is an answer: it cannot run the line.
 */
async function askCoreIsWindows(send: Requester): Promise<boolean | null> {
	try {
		const result = await send<{ stdout?: unknown } | null>('machine.exec', { line: 'echo %OS%', timeout: 5 });
		// `atob`, not `Buffer`: this module also loads where Node does not (ADR-0012).
		const out = typeof result?.stdout === 'string' ? atob(result.stdout) : '';
		return out.includes('Windows_NT');
	} catch (error) {
		return error instanceof HcError ? false : null;
	}
}

/**
 * A terminal name hc accepts (`[a-z0-9-_.]`, 1-32, not ID-shaped `t7`), from
 * the plugin's agent-name pattern, which is already within that alphabet.
 */
export function hcTerminalName(name: string): string {
	return /^t\d+$/.test(name) ? `a-${name}`.slice(0, 32) : name;
}

/** What the actions need of the scope besides the host: the resolved space. */
export interface HcActionScope {
	readonly space: { id: string; name: string | null } | null;
	/**
	 * The space id or vault root the scope resolved; null while it has not,
	 * when an agent started now would land in no space at all. Absent on a
	 * scope that does not say.
	 */
	readonly workspaceId?: string | null;
	/** The runtime's space setting when the core has no such space (G1); absent or null otherwise. */
	readonly missingBinding?: string | null;
	/** The core's version from its `hello`, null or absent while unknown (`keep` for a controlled agent). */
	readonly coreVersion?: string | null;
	/** A terminal on the core as last reported, in scope or not (the view switch reads it). */
	terminal?(address: string): HcTerminal | undefined;
}

/**
 * Why an agent cannot start in the scope as it is, or null. A space the
 * setting names but the core lacks is never written as `herdr.space`:
 * herdr-app would make a new space of it (G1). A scope still reading its
 * spaces would start the agent in none.
 */
export function startScopeIssue(scope: HcActionScope | null): string | null {
	const missing = scope?.missingBinding;
	if (missing) return missingSpaceSentence(missing);
	if (scope && scope.workspaceId === null) return 'the herdr-app spaces have not been read yet. Try again in a moment.';
	return null;
}

/** A reason as a sentence: capitalised, with a full stop. */
function sentence(reason: string): string {
	const text = reason.trim();
	if (!text) return '';
	const capital = text.charAt(0).toUpperCase() + text.slice(1);
	return /[.!?]$/.test(capital) ? capital : `${capital}.`;
}

/** What the list, the status and a refused start say about a space the core lacks. */
export function missingSpaceSentence(binding: string): string {
	return `the space "${binding}" set for this runtime is not on herdr-core. Open it in Herdr, or pick another in the settings.`;
}

export interface StartedHcAgent {
	paneId: string;
	name: string;
	kind: string;
	/** A controlled agent's session id (ADR-0021), the one its terminal is labelled with. */
	sessionId?: string;
	/** A managed agent's binding (spec 0.12.0, §7); `paneId` is its App Server until the TUI starts. */
	bindingId?: string;
}

/** What starts a controlled agent's TUI after the view switch: Claude's own screen, in the user's shell as any agent. */
function controlledTuiRun(windows: boolean, sessionId: string, mode: ClaudePermissionMode, fresh: boolean): { line: string } | { argv: string[] } {
	const args = controlledTuiArgs(sessionId, mode, fresh);
	return windows ? { argv: windowsAgentArgv('claude', args) } : { line: agentLaunchLine('claude', args) };
}

/**
 * Per connection (its scope), whether the core runs on Windows. Module-wide,
 * because the mobile half makes an {@link HcActions} for each action.
 */
const windowsCores = new WeakMap<object, Promise<boolean>>();

/**
 * Said when "Open as TUI" on a Windows core cannot tell whether Claude wrote
 * the session's transcript yet: with neither `sh` nor the hook's label to find
 * it, a resume of a session with none would leave a bare shell.
 */
export const TUI_NEEDS_HOOK =
	"could not tell whether this agent's session has a conversation yet, so it was not opened as a TUI. On Windows that needs the Claude session hook.";

/**
 * Asks an SSH core whether it runs on Windows as its connection is primed,
 * in the background, so the first agent start does not wait for the
 * `machine.exec` before its `terminal.run` (0.11.0). Once per connection,
 * keyed by its scope as {@link HcActions} looks it up; a later prime asks
 * nothing more once the core has answered.
 */
export function primeCoreIsWindows(scope: object, send: Requester): Promise<boolean> {
	const cached = windowsCores.get(scope);
	if (cached) return cached;
	// Only the core's answer is kept: an ask that got none is asked again next time.
	const known: Promise<boolean> = askCoreIsWindows(send).then((answer) => {
		if (answer === null && windowsCores.get(scope) === known) windowsCores.delete(scope);
		return answer ?? false;
	});
	windowsCores.set(scope, known);
	return known;
}

export class HcActions implements RuntimeActions {
	constructor(
		private readonly host: ActionHost,
		private readonly scope: () => HcActionScope | null,
		/** The connection's controlled agents (ADR-0021), for the switch's session and mode and for Stop. */
		private readonly controlled: () => ControlledAccess | null = () => null,
		/** The connection's managed Codex agents (spec 0.12.0, §8); null where none can start. */
		private readonly managed: () => ManagedCodexAccess | null = () => null,
	) {}

	/**
	 * Whether this connection's core runs on Windows: this machine's OS for a
	 * local core, never for WSL, asked once per connection over SSH and over a
	 * phone's relay (which runs on Windows too), usually already while it was
	 * primed ({@link primeCoreIsWindows}).
	 */
	private coreIsWindows(send: Requester): Promise<boolean> {
		const target = this.host.runtime().target;
		if (target === 'local') return Promise.resolve(this.host.platform?.() === 'win32');
		if (target !== 'ssh') return Promise.resolve(false);
		return primeCoreIsWindows(this.scope() ?? this, send);
	}

	newTabHere(): Promise<null> {
		return Promise.resolve(this.unsupported('new tabs'));
	}

	splitHere(): Promise<null> {
		return Promise.resolve(this.unsupported('splits'));
	}

	/**
	 * "Rename agent" (finding `agent-names`): names the agent's session, the
	 * layer every list, the Herdr app and a resume show, through the agent
	 * itself and never with a model turn. Managed Codex: its App Server names the thread.
	 * A controlled Claude's stream face: `/rename` as a stream-json message.
	 * A Claude or Codex TUI: `/rename` typed, only into an input seen to be
	 * empty ({@link renameTui}). The terminal's own name never changes: hc
	 * has no rename. True once the name was sent.
	 */
	async renameAgent(paneId: string, name: string): Promise<boolean> {
		const clean = cleanSessionName(name);
		const refused = (reason: string): boolean => {
			this.host.notice(`Gjetr: could not rename the agent. ${sentence(reason)}`);
			return false;
		};
		if (!clean) return refused('a name needs at least one letter');
		const send = this.host.connection();
		if (!send) return refused('not connected to herdr-core');
		const managed = this.managed()?.renameAgent?.(paneId, clean);
		if (managed) {
			const problem = await managed;
			return problem ? refused(problem) : true;
		}
		const terminal = this.scope()?.terminal?.(paneId);
		if (isStreamFace(terminal)) {
			// A message written mid-turn would join the turn as text.
			const status = terminal ? hcAgentStatus(terminal) : 'unknown';
			if (status === 'working' || status === 'blocked') return refused(RENAME_WHILE_WORKING);
			const controlled = this.controlled();
			if (!controlled?.rename) return refused('Obsidian is not attached to this agent');
			const problem = await controlled.rename(paneId, clean);
			return problem ? refused(problem) : true;
		}
		const typed = await renameTui(send, paneId, clean, { sleep: (ms) => this.host.sleep(ms), now: () => this.host.now() });
		if (!typed.ok) return refused(typed.reason);
		if (!typed.confirmed) this.host.notice(`Gjetr: sent ${renameCommand(clean)} to the agent; its title has not changed yet.`);
		return true;
	}

	focusPane(): Promise<boolean> {
		this.unsupported('focusing a pane');
		return Promise.resolve(false);
	}

	async startAgentHere(folderAbsPath: string, options?: StartAgentOptions): Promise<StartedHcAgent | null> {
		const send = this.host.connection();
		if (!send) {
			this.host.notice('Gjetr: not connected to herdr-core.');
			return null;
		}
		const issue = remoteVaultPathIssue(this.host.runtime(), this.host.localVaultPath?.());
		if (issue) {
			this.host.notice(`Gjetr: ${issue}. Set it in the plugin settings.`);
			return null;
		}
		const unscoped = startScopeIssue(this.scope());
		if (unscoped) {
			this.host.notice(`Gjetr: ${unscoped}`);
			return null;
		}
		const agent = await agentToStart(this.host, options);
		if (!agent) return null;
		if (agent.managed === true && !agent.template) return this.startManaged(folderAbsPath, agent);
		const settings = this.host.settings();
		const label = folderName(folderAbsPath);
		const kind = agent.kind ?? FALLBACK_AGENT_KIND;
		const labels: Record<string, string> = { [LABEL_SEEN]: '0' };
		// The kind it was started as, the list's fallback when the foreground
		// is not one it knows. A template names no agent kind, so it gets none.
		if (!agent.template) labels[LABEL_AGENT] = kind;
		const space = this.scope()?.space;
		if (space) labels[LABEL_SPACE] = space.id;
		const taken = this.host.takenAgentNames();
		const nameFor = (): string =>
			hcTerminalName(
				buildAgentName(
					settings.agentNamePattern || '{folder}',
					{ folder: label, vault: this.host.vaultName() },
					taken,
				),
			);
		let name = nameFor();
		// A template runs as hc's own argv; a controlled agent as the stream
		// wrapper's (ADR-0021); everything else in the user's shell.
		const controlled = agent.controlled === true && !agent.template;
		const sessionId = controlled ? newSessionId() : '';
		let run: { line: string } | { argv: string[]; keep?: boolean };
		try {
			if (controlled) {
				const wrapper = controlledStreamRun({
					windows: await this.coreIsWindows(send),
					coreVersion: this.scope()?.coreVersion,
					sessionId,
					resume: false,
					cwd: folderAbsPath,
					binary: agent.command,
				});
				run = wrapper.keep ? { argv: wrapper.argv, keep: true } : { argv: wrapper.argv };
				labels[LABEL_STREAM] = sessionId;
				labels[LABEL_STREAM_VIEW] = 'stream';
				labels[LABEL_STREAM_MODE] = DEFAULT_CLAUDE_PERMISSION_MODE;
			} else {
				run = agent.template
					? { argv: [agent.template] }
					: (await this.coreIsWindows(send))
						? { argv: windowsAgentArgv(kind, agent.args, agent.command) }
						: { line: agentLaunchLine(kind, agent.args, agent.command) };
			}
		} catch (error) {
			this.host.notice(`Gjetr: could not start an agent. ${describeHcError(error)}`);
			return null;
		}
		for (let attempt = 0; ; attempt++) {
			try {
				const result = await send<unknown>('terminal.run', { ...run, cwd: folderAbsPath, name, labels });
				const paneId = parseTerminal(result)?.address ?? '';
				if (!paneId) throw new Error('herdr-core answered without a terminal address');
				this.host.notice(`Gjetr: started ${agentLabel(agent)} agent "${name}" in ${label}`);
				// A controlled agent's screen is JSON: its tab is the native view.
				if (settings.openTerminalAfterStart) {
					if (controlled) await this.host.openTerminal(paneId, folderAbsPath, 'native');
					else await this.host.openTerminal(paneId, folderAbsPath);
				}
				return controlled ? { paneId, name, kind, sessionId } : { paneId, name, kind };
			} catch (error) {
				// Another client can take the name between our check and the call.
				if (error instanceof HcError && error.kind === 'name_taken' && attempt === 0) {
					taken.add(name);
					name = nameFor();
					continue;
				}
				this.host.notice(`Gjetr: could not start an agent. ${describeHcError(error)}`);
				return null;
			}
		}
	}

	/**
	 * Managed Codex (spec 0.12.0, §8.1, §21.1): the platform rule and the
	 * scope key first, then the preflight, the hidden App Server and the wait
	 * for its socket. No thread and no TUI yet: the first message starts
	 * both. The tab opens in the native view on the App Server's address,
	 * with an empty conversation.
	 */
	/** "Restart" (spec 0.12.0, §8.3): a new App Server on the same thread, and a new TUI. */
	async restartAgent(paneId: string): Promise<void> {
		const managed = this.managed();
		if (!managed?.restartAgent) return;
		const problem = await managed.restartAgent(paneId).catch((error: unknown) => describeHcError(error));
		if (problem) this.host.notice(`Gjetr: could not restart the agent. ${sentence(problem)}`);
	}

	private async startManaged(folderAbsPath: string, agent: StartAgentOptions): Promise<StartedHcAgent | null> {
		const runtime = this.host.runtime();
		const platform = this.host.platform?.();
		const access = this.managed();
		// The connection's own answer when it has one, else the table's.
		const refused = access?.platformIssue
			? access.platformIssue()
			: managedPlatform({
					target: runtime.target,
					device: platform ? 'desktop' : 'phone',
					clientOs: platform ?? null,
				});
		if (refused || !access) {
			this.host.notice(`Gjetr: ${refused ?? 'managed Codex is not available from this device yet'}.`);
			return null;
		}
		const scope = hcScopeKey(this.scope());
		if (!scope) {
			this.host.notice('Gjetr: this vault has no scope on herdr-core yet, so nothing was started.');
			return null;
		}
		const space = this.scope()?.space;
		// Its terminal name, from the name pattern as every agent's (finding agent-names): its TUI runs under it.
		const name = hcTerminalName(
			buildAgentName(
				this.host.settings().agentNamePattern || '{folder}',
				{ folder: folderName(folderAbsPath), vault: this.host.vaultName() },
				this.host.takenAgentNames(),
			),
		);
		const started = await access.start(
			{ cwd: folderAbsPath, scope, endpointId: runtime.id, program: agent.command, name },
			{ cwd: folderAbsPath, space: space ? { id: space.id } : null },
		);
		if (!started.ok) {
			this.host.notice(`Gjetr: could not start ${agentLabel(agent)}. ${sentence(started.reason)}`);
			return null;
		}
		const { binding } = started;
		const paneId = binding.server ?? '';
		const note = started.note ? ` (${started.note})` : '';
		this.host.notice(`Gjetr: started ${agentLabel(agent)} in ${folderName(folderAbsPath)}${note}`);
		await this.host.openTerminal(paneId, folderAbsPath, 'native');
		return { paneId, name, kind: 'codex', bindingId: binding.session.bindingId };
	}

	/**
	 * Kills the terminal, then removes it. A terminal the core no longer has is
	 * the outcome asked for, as with herdr's `pane_not_found` (issue #90).
	 */
	async closePane(paneId: string, endpointId: string): Promise<boolean> {
		const send: Requester =
			this.host.connection() ?? (<T,>(method: string, params: unknown) => this.host.request<T>(method, params));
		// A managed Codex agent ends whole (spec 0.12.0, §8.3): its turn, its TUI, its App Server.
		const managed = this.managed();
		if (managed?.terminateAgent) {
			try {
				if (await managed.terminateAgent(paneId)) {
					this.host.forgetPane(paneId, endpointId);
					this.host.detachTerminalLeaves(paneId, endpointId);
					return true;
				}
			} catch (error) {
				this.host.notice(`Gjetr: could not close the agent. ${describeHcError(error)}`);
				return false;
			}
		}
		let gone: boolean;
		try {
			// A controlled agent is interrupted before the kill, as its own Stop does
			// (ADR-0021): there is no stdin EOF through its terminal.
			if (isStreamFace(this.scope()?.terminal?.(paneId))) await this.controlled()?.stop(paneId).catch(() => false);
			gone = (await this.killAndRemove(send, paneId)) === 'gone';
		} catch (error) {
			this.host.notice(`Gjetr: could not close the agent. ${describeHcError(error)}`);
			return false;
		}
		// Killed but kept, the row goes all the same: the agent has ended.
		if (gone) this.host.notice('Gjetr: that agent is already gone, so its row was removed from the list.');
		this.host.forgetPane(paneId, endpointId);
		this.host.detachTerminalLeaves(paneId, endpointId);
		return true;
	}

	/**
	 * `terminal.kill`, then `terminal.rm`, retried while the killed process is
	 * still being reaped: `gone` when the core no longer had the terminal,
	 * `kept` when it would not remove it (killed, but kept), else `removed`.
	 * Throws the kill's error when the terminal could not be killed.
	 */
	private async killAndRemove(send: Requester, paneId: string): Promise<'removed' | 'gone' | 'kept'> {
		try {
			await send('terminal.kill', { terminal: paneId });
		} catch (error) {
			if (error instanceof HcError && error.kind === 'not_found') return 'gone';
			if (!(error instanceof HcError && error.kind === 'finished')) throw error;
		}
		const deadline = this.host.now() + RM_RETRY_MS;
		for (;;) {
			try {
				await send('terminal.rm', { terminal: paneId });
				return 'removed';
			} catch (error) {
				if (error instanceof HcError && error.kind === 'not_found') return 'removed';
				// The kill landed but the process has not been reaped yet.
				if (error instanceof HcError && error.kind === 'live' && this.host.now() < deadline) {
					await this.host.sleep(RM_POLL_MS);
					continue;
				}
				return 'kept';
			}
		}
	}

	/**
	 * The view switch of a controlled agent (ADR-0021, #216 slice 5): kill,
	 * remove, then run the other face on the same session under the same
	 * name and labels, `gjetr.stream.view` flipped. The TUI resumes the
	 * session in the user's shell as any agent does; the way back is the
	 * wrapper with `--resume`, kept where the core takes its resume report.
	 * Only between turns ({@link controlledSwitchIssue}).
	 *
	 * - **The session now**, not the one started with: a `/clear` moves it
	 *   ({@link currentControlledSession}). When it moved, the old terminal is
	 *   labelled with it before the kill, so another client's follower pairs
	 *   the row that goes with the one that comes.
	 * - **The mode now** ({@link controlledMode}), kept on the new terminal.
	 * - **An old terminal that stays** (killed but not removed, or still
	 *   live) holds the name, and its process may still be on the session:
	 *   nothing is run, and the notice says so.
	 * - The tabs on the old address are pointed at the new one, in the
	 *   terminal view for the TUI and the native view for the wrapper, and
	 *   only then is the TUI's tab opened, so it finds the tab it moved.
	 */
	async switchControlledView(paneId: string, endpointId: string, to: 'stream' | 'tui'): Promise<string | null> {
		const send = this.host.connection();
		if (!send) {
			this.host.notice('Gjetr: not connected to herdr-core.');
			return null;
		}
		const scope = this.scope();
		const terminal = scope?.terminal?.(paneId);
		if (!terminal) {
			this.host.notice('Gjetr: herdr-core no longer has that agent.');
			return null;
		}
		const controlled = controlledOf(terminal);
		const issue = controlledSwitchIssue(terminal, controlled, to);
		if (issue || !controlled) {
			this.host.notice(`Gjetr: ${issue ?? 'this agent is not a controlled one'}.`);
			return null;
		}
		// The stream's word counts only on the stream face; the TUI's is its hook label.
		const live = controlled.view === 'stream' ? this.controlled() : null;
		const session = currentControlledSession(terminal, live?.session(paneId));
		if (!session) {
			this.host.notice("Gjetr: this agent's session id is not one Claude gave, so it was not switched.");
			return null;
		}
		const mode = controlledMode(terminal, live?.mode(paneId));
		const cwd = terminal.cwd;
		// A session with no prompt yet has no transcript, and is started rather than resumed.
		const written = await this.controlled()?.transcriptExists?.(paneId, session).catch(() => null);
		const fresh = written === false;
		let run: { line: string } | { argv: string[]; keep?: boolean };
		try {
			const windows = await this.coreIsWindows(send);
			if (to === 'tui' && windows && typeof written !== 'boolean') {
				// No `sh` to find the transcript and no hook's label naming it: a resume of a session with none leaves a shell.
				this.host.notice(`Gjetr: ${TUI_NEEDS_HOOK}`);
				return null;
			}
			if (to === 'tui') {
				run = controlledTuiRun(windows, session, mode, fresh);
			} else {
				const wrapper = controlledStreamRun({
					windows,
					coreVersion: scope?.coreVersion,
					sessionId: session,
					resume: !fresh,
					cwd,
					binary: CONTROLLED_CLAUDE_BINARY,
					permissionMode: mode,
				});
				run = wrapper.keep ? { argv: wrapper.argv, keep: true } : { argv: wrapper.argv };
			}
		} catch (error) {
			this.host.notice(`Gjetr: could not switch the agent. ${describeHcError(error)}`);
			return null;
		}
		if (session !== controlled.sessionId) {
			// Best effort: only another client's tabs read it, and they have a minute.
			await send('terminal.label', { terminal: paneId, labels: { [LABEL_STREAM]: session } }).catch(() => undefined);
		}
		let removed: 'removed' | 'gone' | 'kept';
		try {
			removed = await this.killAndRemove(send, paneId);
		} catch (error) {
			this.host.notice(`Gjetr: could not stop the agent to switch it. ${describeHcError(error)}`);
			return null;
		}
		if (removed === 'kept') {
			// Its name is still taken, and a process that outlived the kill may
			// still be on the session: a second one on it would split the conversation.
			this.host.notice(
				`Gjetr: herdr-core did not remove the agent's old terminal, so the agent was not switched. Close it from the list, then switch again. Its conversation is session ${session}.`,
			);
			return null;
		}
		// The session hook's label names the old process's pid; the new one writes its own.
		const { [SESSION_LABEL_KEY]: _hook, ...kept } = terminal.labels;
		const labels: Record<string, string> = { ...kept, [LABEL_STREAM]: session, [LABEL_STREAM_VIEW]: to, [LABEL_STREAM_MODE]: mode };
		// The TUI's title is its session name (a `/rename` typed there included); the stream face shows it from the label.
		const titled = to === 'stream' ? sessionNameFromTitle('claude', stripTitleSpinner(terminal.title ?? '')) : null;
		if (titled) labels[LABEL_SESSION_NAME] = titled;
		let address: string;
		try {
			const result = await send<unknown>('terminal.run', {
				...run,
				cwd,
				...(terminal.name ? { name: terminal.name } : {}),
				labels,
			});
			address = parseTerminal(result)?.address ?? '';
			if (!address) throw new Error('herdr-core answered without a terminal address');
		} catch (error) {
			this.host.notice(
				`Gjetr: the agent stopped but did not start again. ${describeHcError(error)} Its conversation is kept as session ${session}.`,
			);
			return null;
		}
		// Awaited: the TUI's open below must find the tabs already on the new address, not open another.
		await this.host.retargetTerminalLeaves?.(paneId, address, endpointId, controlledTabView(to));
		if (to === 'tui') await this.host.openTerminal(address, cwd, 'terminal');
		return address;
	}

	/** The shared `herdr.pinned` label: `1` pins, empty removes it. */
	async setPinned(paneId: string, pinned: boolean): Promise<boolean> {
		try {
			await this.host.request('terminal.label', {
				terminal: paneId,
				labels: { [LABEL_PINNED]: pinned ? '1' : '' },
			});
			return true;
		} catch (error) {
			this.host.notice(`Gjetr: could not ${pinned ? 'pin' : 'unpin'} the agent. ${describeHcError(error)}`);
			return false;
		}
	}

	private unsupported(what: string): null {
		this.host.notice(`Gjetr: ${what} is not available on herdr-core.`);
		return null;
	}
}
