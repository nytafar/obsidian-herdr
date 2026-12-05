/**
 * Folder and row actions, prompts and keys on a herdr-core runtime
 * (ADR-0005's action mapping):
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
 * - Prompt: `terminal.send`; keys: `terminal.keys`.
 * - Screen access for dialog answers (#164): `terminal.read`, one key per
 *   `terminal.keys`, text over a short attach.
 * - New tab, split, rename and focus have no hc method: the capabilities hide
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
import {
	NO_CONNECTION_MESSAGE,
	PromptHeldBack,
	type KeySender,
	type PromptClient,
	type PromptSendOptions,
	type PromptSender,
} from '../native/promptSender';
import { imageExtension, imagePaste, type PromptImage } from '../native/promptImages';
import { checkScreenKey, checkScreenText, type ScreenAccess, type ScreenKey } from '../native/screenAccess';
import { HcError } from './connection';
import {
	controlledOf,
	HERDR_APP_DOC,
	LABEL_AGENT,
	LABEL_PINNED,
	LABEL_SEEN,
	LABEL_SPACE,
	LABEL_STREAM,
	LABEL_STREAM_MODE,
	LABEL_STREAM_VIEW,
	isStreamFace,
	parseTerminal,
	withTabName,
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

/** How long a started agent's tab is waited for to be named (#176). */
export const TAB_NAME_WAIT_MS = 10_000;
/** herdr-app reconciles on its 500 ms listing; polled at the same pace. */
const TAB_NAME_POLL_MS = 500;
/** `doc.set` conflicts taken before the name is given up. */
const TAB_NAME_CONFLICTS = 3;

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

/** herdr key names (`Down`, `Enter`, `C-c`) as hc's (`down`, `enter`, `ctrl+c`). */
export function hcKeyName(key: string): string {
	const trimmed = key.trim();
	const modified = /^([CMS])-(.+)$/.exec(trimmed);
	if (modified) {
		const prefix = modified[1] === 'C' ? 'ctrl' : modified[1] === 'M' ? 'alt' : 'shift';
		return `${prefix}+${hcKeyName(modified[2] ?? '')}`;
	}
	const lower = trimmed.toLowerCase();
	if (lower === 'escape') return 'esc';
	if (lower === 'return') return 'enter';
	if (trimmed.length === 1) return trimmed;
	return lower;
}

/** A readable failure: the core's message and its `data.kind`. */
function describe(error: unknown): string {
	if (error instanceof HcError) return `${error.message} (${error.kind})`;
	return error instanceof Error ? error.message : String(error);
}

/** What the actions need of the scope besides the host: the resolved space. */
export interface HcActionScope {
	readonly space: { id: string; name: string | null } | null;
	/** The core's version from its `hello`, null or absent while unknown (`keep` for a controlled agent). */
	readonly coreVersion?: string | null;
	/** A terminal on the core as last reported, in scope or not (the view switch reads it). */
	terminal?(address: string): HcTerminal | undefined;
}

export interface StartedHcAgent {
	paneId: string;
	name: string;
	kind: string;
	/** A controlled agent's session id (ADR-0021), the one its terminal is labelled with. */
	sessionId?: string;
}

/** What starts a controlled agent's TUI after the view switch: Claude's own screen, in the user's shell as any agent. */
function controlledTuiRun(windows: boolean, sessionId: string, mode: ClaudePermissionMode): { line: string } | { argv: string[] } {
	const args = controlledTuiArgs(sessionId, mode);
	return windows ? { argv: windowsAgentArgv('claude', args) } : { line: agentLaunchLine('claude', args) };
}

/**
 * Per connection (its scope), whether the core runs on Windows. Module-wide,
 * because the mobile half makes an {@link HcActions} for each action.
 */
const windowsCores = new WeakMap<object, Promise<boolean>>();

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
	) {}

	/** The last tab naming started, for tests; it never rejects. */
	tabNamed: Promise<void> = Promise.resolve();

	/**
	 * Whether this connection's core runs on Windows: this machine's OS for a
	 * local core, never for WSL, asked once per connection over SSH, usually
	 * already while it was primed ({@link primeCoreIsWindows}).
	 */
	private coreIsWindows(send: Requester): Promise<boolean> {
		const target = this.host.runtime().target;
		if (target === 'local') return Promise.resolve(this.host.platform?.() === 'win32');
		if (target !== 'ssh' || this.host.posixCore) return Promise.resolve(false);
		return primeCoreIsWindows(this.scope() ?? this, send);
	}

	newTabHere(): Promise<null> {
		return Promise.resolve(this.unsupported('new tabs'));
	}

	splitHere(): Promise<null> {
		return Promise.resolve(this.unsupported('splits'));
	}

	renameAgent(): Promise<null> {
		return Promise.resolve(this.unsupported('renaming agents'));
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
		const agent = await agentToStart(this.host, options);
		if (!agent) return null;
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
			this.host.notice(`Gjetr: could not start an agent. ${describe(error)}`);
			return null;
		}
		for (let attempt = 0; ; attempt++) {
			try {
				const result = await send<unknown>('terminal.run', { ...run, cwd: folderAbsPath, name, labels });
				const paneId = parseTerminal(result)?.address ?? '';
				if (!paneId) throw new Error('herdr-core answered without a terminal address');
				this.host.notice(`Gjetr: started ${agentLabel(agent)} agent "${name}" in ${label}`);
				// Only a terminal with a space is put in a tab by herdr-app.
				if (space) this.tabNamed = this.nameAdoptedTab(send, paneId, label);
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
				this.host.notice(`Gjetr: could not start an agent. ${describe(error)}`);
				return null;
			}
		}
	}

	/**
	 * Kills the terminal, then removes it. A terminal the core no longer has is
	 * the outcome asked for, as with herdr's `pane_not_found` (issue #90).
	 */
	async closePane(paneId: string, endpointId: string): Promise<boolean> {
		const send: Requester =
			this.host.connection() ?? (<T,>(method: string, params: unknown) => this.host.request<T>(method, params));
		let gone: boolean;
		try {
			// A controlled agent is interrupted before the kill, as its own Stop does
			// (ADR-0021): there is no stdin EOF through its terminal.
			if (isStreamFace(this.scope()?.terminal?.(paneId))) await this.controlled()?.stop(paneId).catch(() => false);
			gone = (await this.killAndRemove(send, paneId)) === 'gone';
		} catch (error) {
			this.host.notice(`Gjetr: could not close the agent. ${describe(error)}`);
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
		let run: { line: string } | { argv: string[]; keep?: boolean };
		try {
			const windows = await this.coreIsWindows(send);
			if (to === 'tui') {
				run = controlledTuiRun(windows, session, mode);
			} else {
				const wrapper = controlledStreamRun({
					windows,
					coreVersion: scope?.coreVersion,
					sessionId: session,
					resume: true,
					cwd,
					binary: CONTROLLED_CLAUDE_BINARY,
					permissionMode: mode,
				});
				run = wrapper.keep ? { argv: wrapper.argv, keep: true } : { argv: wrapper.argv };
			}
		} catch (error) {
			this.host.notice(`Gjetr: could not switch the agent. ${describe(error)}`);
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
			this.host.notice(`Gjetr: could not stop the agent to switch it. ${describe(error)}`);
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
		const labels = { ...kept, [LABEL_STREAM]: session, [LABEL_STREAM_VIEW]: to, [LABEL_STREAM_MODE]: mode };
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
				`Gjetr: the agent stopped but did not start again. ${describe(error)} Its conversation is kept as session ${session}.`,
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
			this.host.notice(`Gjetr: could not ${pinned ? 'pin' : 'unpin'} the agent. ${describe(error)}`);
			return false;
		}
	}

	/**
	 * Names the tab herdr-app adopts `address` into after its folder (#176),
	 * once it is there: the `herdr-app` document is read until a tab holds the
	 * terminal, then written back with that tab's name, at the version read.
	 * A tab already named is left alone, a conflict reads again, and anything
	 * else (no herdr-app running, a core without documents) gives up quietly:
	 * the agent runs either way, in a tab called by its number.
	 */
	private async nameAdoptedTab(send: Requester, address: string, name: string): Promise<void> {
		const deadline = this.host.now() + TAB_NAME_WAIT_MS;
		let conflicts = 0;
		while (this.host.now() < deadline) {
			let doc: { value?: unknown; version?: unknown } | null;
			try {
				doc = await send<{ value?: unknown; version?: unknown } | null>('doc.get', { name: HERDR_APP_DOC });
			} catch {
				return;
			}
			const version = doc?.version;
			const named = typeof version === 'number' ? withTabName(doc?.value, address, name) : null;
			if (named === 'named') return;
			if (named) {
				try {
					await send('doc.set', { name: HERDR_APP_DOC, value: named, version });
					return;
				} catch (error) {
					if (error instanceof HcError && error.kind === 'conflict' && ++conflicts < TAB_NAME_CONFLICTS) continue;
					return;
				}
			}
			await this.host.sleep(TAB_NAME_POLL_MS);
		}
	}

	private unsupported(what: string): null {
		this.host.notice(`Gjetr: ${what} is not available on herdr-core.`);
		return null;
	}
}

/** What images need of an hc client beyond `request` (`HcClient` has both). */
export interface HcImageClient extends PromptClient {
	/** Types text into a terminal's program with no Enter. */
	input(terminal: string, text: string): Promise<void>;
	/** Whether the core lists a method in its `hello`. */
	hasMethod(method: string): boolean;
}

function imageClient(client: PromptClient | null): HcImageClient | null {
	const candidate = client as Partial<HcImageClient> | null;
	return candidate && typeof candidate.input === 'function' && typeof candidate.hasMethod === 'function'
		? (candidate as HcImageClient)
		: null;
}

/** Why images cannot go out over this herdr-core connection, or null (#144). */
export function hcImagesUnavailable(client: PromptClient | null): string | null {
	if (!client) return 'herdr-core is not connected';
	const images = imageClient(client);
	if (!images) return 'this herdr-core connection cannot type into a terminal';
	if (!images.hasMethod('terminal.put')) return 'this herdr-core has no terminal.put; a newer hc sends images';
	return null;
}

/** A file name for one image `terminal.put` writes beside the terminal. */
export function hcImageName(image: PromptImage, index: number, now: number): string {
	return `image-${now}-${index + 1}.${imageExtension(image.mediaType)}`;
}

/**
 * The prompt box over `terminal.send`: pasted, then Enter, one call.
 *
 * Images (#144) go as a dropped file does on Claude's terminal: each is put,
 * all at once, beside the terminal with `terminal.put` (on the terminal's own machine,
 * removed with the terminal), the paths are typed as one bracketed paste with
 * no Enter ({@link HcImageClient.input}), which Claude turns into image
 * attachments, and `terminal.send` then pastes the text and presses the Enter
 * that sends both — an empty text included (measured 2026-11-06, hc 0.1.18,
 * `docs/architecture.md`, "Images in prompts").
 *
 * A held row (#159) asks the core first: a terminal whose program says
 * `working` or `blocked` gets nothing, and the row waits for the next turn
 * ({@link PromptHeldBack}). An `idle` one is typed with `if: "idle"`, so a
 * turn that starts in between is refused with `status_mismatch` and nothing
 * typed. `if` takes only `idle` or `working`, and Claude stays `done` after a
 * turn until it is prompted (hc 0.1.18 refuses a `done` terminal with "t48 is
 * done, not idle", measured 2026-11-06), so a `done` one is typed with no
 * guard, as herdr types every held row. Images are pasted before the send, so
 * a held row with images is never guarded: a refusal would strand the paste
 * in the input.
 */
export function hcPromptSender(client: () => PromptClient | null, now: () => number = Date.now): PromptSender {
	return {
		async send(
			paneId: string,
			text: string,
			images: readonly PromptImage[] = [],
			options: PromptSendOptions = {},
		): Promise<void> {
			const connected = client();
			if (!connected) throw new Error(NO_CONNECTION_MESSAGE);
			try {
				const guard = options.held ? await heldGuard(connected, paneId, images.length > 0) : {};
				if (images.length) {
					const reason = hcImagesUnavailable(connected);
					const typer = imageClient(connected);
					if (reason || !typer) throw new Error(reason ?? 'images cannot be sent');
					const stamp = now();
					// All at once: each put is a round trip, and the paths keep the images' order.
					const paths = await Promise.all(
						images.map(async (image, index) => {
							const put = await connected.request<{ path?: unknown } | null>('terminal.put', {
								terminal: paneId,
								name: hcImageName(image, index, stamp),
								data: image.data,
							});
							if (typeof put?.path !== 'string' || !put.path) throw new Error('herdr-core did not say where the image went');
							return put.path;
						}),
					);
					await typer.input(paneId, imagePaste(paths));
				}
				await connected.request('terminal.send', { terminal: paneId, text, ...guard });
			} catch (error) {
				if (error instanceof PromptHeldBack) throw error;
				if (options.held && error instanceof HcError && HELD_BACK_KINDS.has(error.kind)) {
					throw new PromptHeldBack(describe(error));
				}
				throw new Error(describe(error));
			}
		},
		imagesUnavailable: () => hcImagesUnavailable(client()),
	};
}

/** The refusals of `terminal.send` that mean "not now" to a held row (#159). */
const HELD_BACK_KINDS: ReadonlySet<string> = new Set(['status_mismatch', 'blocked']);

/** The program states a held row is not typed into (#159). */
const NOT_READY: ReadonlySet<string> = new Set(['working', 'blocked']);

/**
 * What a held row's `terminal.send` carries (#159): `if: "idle"` when the
 * program says `idle` and nothing was pasted before it, none otherwise; a
 * program that is working or blocked holds the row back.
 */
async function heldGuard(client: PromptClient, paneId: string, pasted: boolean): Promise<{ if?: 'idle' }> {
	const state = parseTerminal(await client.request<unknown>('terminal.get', { terminal: paneId }))?.status?.state;
	if (state && NOT_READY.has(state)) throw new PromptHeldBack(`${paneId} is ${state}`);
	return state === 'idle' && !pasted ? { if: 'idle' } : {};
}

/** Key presses over `terminal.keys`, in hc's key names. */
export function hcKeySender(client: () => PromptClient | null): KeySender {
	return {
		async sendKeys(paneId: string, keys: readonly string[]): Promise<void> {
			const connected = client();
			if (!connected) throw new Error(NO_CONNECTION_MESSAGE);
			try {
				await connected.request('terminal.keys', { terminal: paneId, keys: keys.map(hcKeyName) });
			} catch (error) {
				throw new Error(describe(error));
			}
		},
	};
}

/** What typing needs of an hc client beyond `request` (`HcClient` has it). */
type HcTypingClient = PromptClient & Pick<HcImageClient, 'input'>;

function typingClient(client: PromptClient): HcTypingClient | null {
	const candidate = client as Partial<HcTypingClient>;
	return typeof candidate.input === 'function' ? (candidate as HcTypingClient) : null;
}

/**
 * `text` as `terminal.keys` names, one per character, or null when a
 * character has no key name. hc 0.1.18 names only the unshifted keys of a US
 * layout, lowercases a bare letter (a capital is `shift+<letter>`), calls a
 * space `space`, and types `shift+<digit or punctuation>` as the unshifted
 * character, so `!`, `?`, `:`, `(` and anything outside ASCII cannot go this
 * way (measured 2026-11-06, `docs/architecture.md`, "Screen access, as
 * built").
 */
export function hcTextKeys(text: string): string[] | null {
	const keys: string[] = [];
	for (const char of text) {
		if (/^[a-z0-9,.;\-/\\'[\]=`]$/.test(char)) keys.push(char);
		else if (/^[A-Z]$/.test(char)) keys.push(`shift+${char.toLowerCase()}`);
		else if (char === ' ') keys.push('space');
		else return null;
	}
	return keys;
}

/**
 * Screen access on herdr-core (#164, ADR-0009): `terminal.read {lines: 0}`
 * for the visible screen, `terminal.keys` with one key per call (its reply is
 * the status from before the key, so it confirms nothing and is not read).
 * Text goes key by key in one `terminal.keys` call when every character has a
 * key name ({@link hcTextKeys}): that never touches the terminal's size, and
 * the call answers once the keys are in, so a key pressed after it lands
 * after the text. Other text goes as one AUTOMATIC_INPUT frame on a short
 * resumed attach at the terminal's own grid ({@link HcImageClient.input}),
 * which refuses where closing it would resize the terminal (#172);
 * `terminal.send` presses Enter.
 */
export function hcScreenAccess(client: () => PromptClient | null): ScreenAccess {
	const connected = (): PromptClient => {
		const current = client();
		if (!current) throw new Error(NO_CONNECTION_MESSAGE);
		return current;
	};
	return {
		async read(paneId: string): Promise<string> {
			const requester = connected();
			let result: { text?: unknown } | null;
			try {
				result = await requester.request<{ text?: unknown } | null>('terminal.read', {
					terminal: paneId,
					lines: 0,
				});
			} catch (error) {
				throw new Error(describe(error));
			}
			if (typeof result?.text !== 'string') throw new Error('herdr-core did not return the screen');
			return result.text;
		},
		async press(paneId: string, key: ScreenKey): Promise<void> {
			const checked = checkScreenKey(key);
			const requester = connected();
			try {
				await requester.request('terminal.keys', { terminal: paneId, keys: [checked] });
			} catch (error) {
				throw new Error(describe(error));
			}
		},
		async type(paneId: string, text: string): Promise<void> {
			checkScreenText(text);
			const requester = connected();
			if (!text) return;
			const keys = hcTextKeys(text);
			const typer = keys ? null : typingClient(requester);
			if (!keys && !typer) throw new Error('this herdr-core connection cannot type into a terminal');
			try {
				if (keys) await requester.request('terminal.keys', { terminal: paneId, keys });
				else await typer?.input(paneId, text);
			} catch (error) {
				throw new Error(describe(error));
			}
		},
	};
}

/**
 * The terminal's agent status as hc reports it now (`terminal.get`'s
 * `status.state`: `idle`, `working`, `blocked`, `done`), or null while the
 * agent reports none: what the session settings driver checks before it
 * sends anything (#169, #170).
 */
export function hcAgentStatus(client: () => PromptClient | null): (paneId: string) => Promise<string | null> {
	return async (paneId) => {
		const connected = client();
		if (!connected) throw new Error(NO_CONNECTION_MESSAGE);
		let result: unknown;
		try {
			result = await connected.request<unknown>('terminal.get', { terminal: paneId });
		} catch (error) {
			throw new Error(describe(error));
		}
		return parseTerminal(result)?.status?.state ?? null;
	};
}
