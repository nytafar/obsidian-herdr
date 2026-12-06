/**
 * Folder actions: new tab, split, start agent (PRD M19, M20; T6).
 *
 * The three actions all mean "do this in herdr, where this vault folder is".
 * Two things make that non-trivial:
 *
 *   - **Paths.** Obsidian speaks vault-relative paths; herdr wants an absolute
 *     cwd on the machine it runs on. Locally that is
 *     `FileSystemAdapter.getBasePath()`, and on an `ssh` runtime it is the
 *     runtime's `remoteVaultPath` (PRD S5, M19). See {@link resolveFolderPath}.
 *   - **Agent names.** herdr rejects a name that does not match
 *     `[a-z][a-z0-9_-]{0,31}` with `invalid_agent_name`, and a duplicate with
 *     `agent_name_taken`. {@link buildAgentName} makes both impossible up front.
 *
 * No `obsidian` import lives here on purpose: menus and commands are wired in
 * `src/main.ts`, everything the action needs from Obsidian arrives through
 * {@link ActionHost}, and the module stays unit testable against a fake client.
 */

import { canonicalPath, isWindowsPath, lastPathSegment, samePath, trimTrailingSlashes } from './paths';
import { clampPanesPerTab, type HerdrSettings } from './settings';
import { remoteVaultPathIssue, type RuntimeConfig } from './runtimes';
import { splitPathList, windowsPanePath } from './platform';
import { machinePhrase } from './runtimes';
import { HerdrError } from './herdr/error';
import type { PaneInfo, TabInfo } from './herdr/types.gen';
import type { StartAgentOptions } from './runtime/kind';
import type { PaneView } from './native/renderMode';

/** herdr's own rule from `src/app/agents.rs`: `[a-z][a-z0-9_-]{0,31}`. */
export const AGENT_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const MAX_AGENT_NAME = 32;

/** How long to wait for the new tab's pane to show up before giving up. */
export const PANE_WAIT_TIMEOUT_MS = 5000;
const PANE_POLL_INTERVAL_MS = 150;

/**
 * How long `agent.start` is retried while the new pane's shell is still coming
 * up, and how often. Same window and interval as herdr's own CLI
 * (`src/cli/agent.rs`: `PANE_SHELL_READINESS_RETRY_TIMEOUT` 2 s,
 * `AGENT_START_POLL_INTERVAL` 100 ms).
 */
export const AGENT_START_RETRY_MS = 2000;
const AGENT_START_POLL_MS = 100;

/**
 * herdr's answers when the pane exists but cannot host an agent *yet*
 * (`src/app/agents.rs`): no terminal runtime attached, or no shell prompt found
 * by `available_shell_name`. Both are the launch race, not a real refusal.
 */
const PANE_NOT_READY_CODES = new Set(['agent_pane_unavailable', 'agent_pane_busy']);

/**
 * herdr's answer when the pane id it was given names nothing:
 * `{"code":"pane_not_found","message":"pane w2:pZZ not found"}`, measured
 * against 0.8.2. For a close that is not a failure but the outcome asked for.
 */
const PANE_NOT_FOUND = 'pane_not_found';

/**
 * One JSON API call over a connection the caller has already captured. What
 * {@link ActionHost.connection} hands out, so an action made of two requests
 * cannot have the client swapped underneath it between them.
 */
export type Requester = <T>(method: string, params: unknown) => Promise<T>;

/** The bits of the plugin an action needs. Everything Obsidian-shaped is here. */
export interface ActionHost {
	/** Live settings; read through a function because the object is replaced. */
	settings(): HerdrSettings;
	/**
	 * The runtime the actions go to: the published connection's snapshot, or
	 * the active runtime while none is published (ADR-0004).
	 */
	runtime(): RuntimeConfig;
	/** Scoped workspace id, or null when no herdr workspace matches this vault. */
	workspaceId(): string | null;
	/** The workspace setting when herdr has no such workspace (G3); absent or null otherwise. */
	missingWorkspace?(): string | null;
	/** One JSON API call, over the connection as it is now. Rejects with `HerdrError`. */
	request<T>(method: string, params: unknown): Promise<T>;
	/**
	 * The connection as it is now, bound. An action that sends a second request
	 * after herdr answered the first captures this once instead of calling
	 * {@link request} twice: a reconnect in between replaces the client, and the
	 * follow-up belongs to the connection the action was decided on. Null when
	 * the plugin has no connection at all.
	 */
	connection(): Requester | null;
	/** Agent names herdr already uses session-wide, for uniqueness (M20). */
	takenAgentNames(): Set<string>;
	/**
	 * Agent panes of the scoped workspace, as the scope currently knows them.
	 * Only {@link chooseSplitTarget} reads this (issue #29).
	 */
	agentPanes(): readonly AgentPaneSummary[];
	/** Vault folder name, for the `{vault}` placeholder. */
	vaultName(): string;
	/** This machine's vault path, for the WSL mapping check; absent in tests that need none. */
	localVaultPath?(): string;
	/**
	 * This machine's OS (`process.platform`). Absent counts as not Windows, so
	 * tests read the same on every CI host.
	 */
	platform?(): NodeJS.Platform;
	/**
	 * The core is known to run on macOS or Linux, so a herdr-core runtime
	 * over SSH need not ask: true on a phone, whose relay runs only there.
	 */
	posixCore?: boolean;
	/** This process's environment; absent is `process.env`. */
	processEnv?(): NodeJS.ProcessEnv;
	/**
	 * The machine's and the user's `Path` from the Windows registry, as a new
	 * process would get it now, or null when it cannot be read. Asked only for
	 * a pane on a local Windows herdr; absent, none is read and the pane gets
	 * the rest of its Path. `main.ts` passes `paneRegistryPath` from
	 * `herdr/binary`, which this module must not import: it loads Node
	 * built-ins, and the mobile build imports this module.
	 */
	windowsRegistryPath?(): Promise<string | null>;
	/** Show a message to the user. */
	notice(message: string): void;
	/**
	 * Opens the terminal view for a pane. `cwd` is the pane's working directory
	 * for a caller that knows it before the scope does — {@link
	 * HerdrActions.startAgentHere} creates the pane itself — so the terminal is
	 * placed beside the note the same way attaching to that folder is (#28).
	 */
	openTerminal(paneId: string, cwd?: string, view?: PaneView): Promise<void>;
	/**
	 * Detaches every open terminal leaf for `paneId` on `endpointId` (issue #66).
	 * Called after a successful `pane.close` from the row menu, so the tab
	 * disappears along with the row instead of sitting there showing "Session
	 * closed". Never touches a leaf pinned to another endpoint with the same
	 * pane id (issue #54's endpoint-aware lookup) — which is why the endpoint is
	 * passed rather than read from the plugin: the toolbar may have switched
	 * herdrs while `pane.close` was in flight (PR #89).
	 */
	detachTerminalLeaves(paneId: string, endpointId: string): void;
	/**
	 * Points every terminal leaf showing `from` on `endpointId` at `to`, in
	 * `view` when given: a controlled agent's view switch (ADR-0021) moves its
	 * session to a new terminal address. Absent: tabs are left where they are.
	 * Settles once every tab has taken its new state, so a tab opened for the
	 * new address after it finds the moved one.
	 */
	retargetTerminalLeaves?(from: string, to: string, endpointId: string, view?: PaneView): void | Promise<void>;
	/**
	 * Takes `paneId` out of the scoped pane list on `endpointId`, so its row
	 * goes. Only for a pane herdr has told us, in an answer rather than an
	 * event, that it no longer has — see {@link HerdrActions.closePane}. The
	 * endpoint travels with the id for the same reason it does above: ids alias
	 * across herdrs (issue #54).
	 */
	forgetPane(paneId: string, endpointId: string): void;
	/** Sleep, injected so tests do not actually wait. */
	sleep(ms: number): Promise<void>;
	/** Clock, injected for the pane wait timeout. */
	now(): number;
	/**
	 * The runtime's default agent from its catalog (issue #125), or null when
	 * nothing in the catalog can start there. Absent: Claude.
	 */
	defaultAgent?(): Promise<StartAgentOptions | null>;
}

/** What "Start agent here" falls back to without a catalog: herdr's `claude`. */
export const FALLBACK_AGENT_KIND = 'claude';

/**
 * The agent a start goes ahead with: the options given, else the runtime's
 * default. Null, with a notice, when the catalog has nothing that can start.
 */
export async function agentToStart(
	host: Pick<ActionHost, 'defaultAgent' | 'notice' | 'runtime'>,
	options: StartAgentOptions | undefined,
): Promise<StartAgentOptions | null> {
	if (options) return options;
	if (!host.defaultAgent) return { kind: FALLBACK_AGENT_KIND };
	const chosen = await host.defaultAgent();
	if (chosen) return chosen;
	const where = machinePhrase(host.runtime());
	host.notice(`Gjetr: no agent CLI was found ${where}. Add one under Settings → Gjetr → Agents.`);
	return null;
}

/** What a started agent's notice calls it. */
export function agentLabel(options: StartAgentOptions): string {
	return options.label?.trim() || options.kind || FALLBACK_AGENT_KIND;
}

/**
 * Joins path segments with `/` and collapses `.`, `..` and duplicate slashes.
 * A Windows path (`C:\\…`) is canonicalised first and keeps its drive as the
 * root: `C:\\a\\..\\b\\` → `C:/b`, `C:\\` → `C:/`.
 */
export function normalizePosixPath(path: string): string {
	if (isWindowsPath(path)) {
		const canonical = canonicalPath(path);
		const drive = /^[A-Z]:/.exec(canonical)?.[0];
		if (drive) return `${drive}${normalizeSegments(`/${canonical.slice(drive.length)}`)}`;
		// A UNC path: `//server/share` stays its root.
		const unc = /^\/\/[^/]+\/[^/]+/.exec(canonical)?.[0] ?? canonical;
		const rest = normalizeSegments(`/${canonical.slice(unc.length)}`);
		return rest === '/' ? unc : `${unc}${rest}`;
	}
	return normalizeSegments(path);
}

/**
 * The POSIX half of {@link normalizePosixPath}, also used for the part of a
 * Windows path after its root: that part is never itself a Windows path, even
 * when it starts with `//` (`C://Users` would otherwise read as a UNC share).
 */
function normalizeSegments(path: string): string {
	const absolute = path.startsWith('/');
	const parts: string[] = [];
	for (const segment of path.split('/')) {
		if (segment === '' || segment === '.') continue;
		if (segment === '..') {
			if (parts.length > 0 && parts[parts.length - 1] !== '..') parts.pop();
			else if (!absolute) parts.push('..');
			continue;
		}
		parts.push(segment);
	}
	const joined = parts.join('/');
	if (absolute) return `/${joined}`;
	return joined === '' ? '.' : joined;
}

export interface PathRoots {
	/** `FileSystemAdapter.getBasePath()`. */
	basePath: string;
	/** The runtime's `remoteVaultPath`, only when it is on an `ssh` target. */
	remoteVaultPath?: string;
}

/**
 * Turns a vault-relative folder path into the absolute path herdr should use.
 *
 * The remote root wins on an `ssh` runtime, because the cwd is
 * interpreted on the remote host. An already-absolute input is passed through
 * untouched: the file explorer never produces one, but a caller resolving a
 * folder outside the vault might.
 */
export function resolveFolderPath(vaultRelativePath: string, roots: PathRoots): string {
	const relative = vaultRelativePath.trim();
	if (relative.startsWith('/') || isWindowsPath(relative)) return normalizePosixPath(relative);
	const root = trimTrailingSlashes(roots.remoteVaultPath?.trim() || roots.basePath);
	if (!root) return normalizePosixPath(relative);
	// The vault root itself comes through as '' or '/' from TFolder.isRoot().
	if (relative === '' || relative === '/' || relative === '.') return normalizePosixPath(root);
	return normalizePosixPath(`${root}/${relative}`);
}

/** Last path segment, used as a tab label and for `{folder}`. The root is `/`. */
export function folderName(absolutePath: string): string {
	return lastPathSegment(absolutePath) || '/';
}

/**
 * What {@link chooseSplitTarget} needs of an agent pane. `PaneState` from
 * `src/herdr/scope.ts` satisfies it; the structural type keeps this module free
 * of the scope.
 */
export interface AgentPaneSummary {
	paneId: string;
	tabId: string;
	/** Absolute cwd as herdr reports it. */
	cwd: string;
	/**
	 * The scope's monotonic status stamp, higher meaning more recently changed.
	 * Optional and zero for a pane that has not moved since it was first listed,
	 * so it can only ever break a tie, never invent an order.
	 */
	statusChangedSeq?: number;
}

/** Where the next agent of a folder goes: into an existing tab, or a new one. */
export type SplitTarget =
	| { kind: 'split'; paneId: string; tabId: string }
	| { kind: 'new-tab' };

/** Per-tab tally {@link chooseSplitTarget} builds while scanning the panes. */
interface TabTally {
	tabId: string;
	/** Agent panes of this tab that the scope knows about. */
	count: number;
	/** False as soon as one of them sits somewhere other than the folder. */
	sameFolder: boolean;
	/** The pane to split, and its stamp. */
	paneId: string;
	seq: number;
}

/**
 * Picks the herdr tab a new agent for `folderPath` should be split into, or
 * `new-tab` when none qualifies (issue #29).
 *
 * A tab qualifies when *every* agent pane the scope knows in it has that folder
 * as its cwd — an exact match after normalisation, not `isUnder`, so a parent
 * folder's tab never swallows a subfolder's agent — and when it holds fewer than
 * `panesPerTab` of them. Among the qualifying tabs the most recently active one
 * wins, measured by the highest `statusChangedSeq` in the tab; with no stamps to
 * compare (everything a fresh `pane.list` primed is 0) that is the first tab in
 * list order, and the pane chosen inside it is likewise its most recent one.
 *
 * Only agent panes are counted, because only those are in scope (PRD M7). A tab
 * where the user also keeps a plain shell therefore reads as holding one pane,
 * and the cap is a cap on *agents* per tab. That is the number the setting talks
 * about, and it is the only one herdr tells us about without a second call.
 */
export function chooseSplitTarget(
	panes: readonly AgentPaneSummary[],
	folderPath: string,
	panesPerTab: number,
): SplitTarget {
	const cap = clampPanesPerTab(panesPerTab);
	// A cap of one is "always a new tab": no tab can be under it and non-empty.
	if (cap < 2) return { kind: 'new-tab' };
	const folder = normalizePosixPath(folderPath);
	if (folder === '' || folder === '.') return { kind: 'new-tab' };

	const tabs = new Map<string, TabTally>();
	for (const pane of panes) {
		if (!pane.paneId || !pane.tabId) continue;
		const seq = typeof pane.statusChangedSeq === 'number' ? pane.statusChangedSeq : 0;
		const sameFolder = pane.cwd ? samePath(normalizePosixPath(pane.cwd), folder) : false;
		const tally = tabs.get(pane.tabId);
		if (!tally) {
			tabs.set(pane.tabId, {
				tabId: pane.tabId,
				count: 1,
				sameFolder,
				paneId: pane.paneId,
				seq,
			});
			continue;
		}
		tally.count += 1;
		tally.sameFolder = tally.sameFolder && sameFolder;
		if (seq > tally.seq) {
			tally.paneId = pane.paneId;
			tally.seq = seq;
		}
	}

	let best: TabTally | null = null;
	for (const tally of tabs.values()) {
		if (!tally.sameFolder || tally.count >= cap) continue;
		// Strictly greater, so a tie keeps the tab seen first.
		if (!best || tally.seq > best.seq) best = tally;
	}
	return best ? { kind: 'split', paneId: best.paneId, tabId: best.tabId } : { kind: 'new-tab' };
}

/**
 * Forces a string into herdr's agent-name shape, `[a-z][a-z0-9_-]{0,31}`.
 *
 * Lower-cases, folds anything else to `-`, collapses runs, trims separators, and
 * prefixes `a-` when the result would not start with a letter (herdr requires
 * one). An input with nothing usable left becomes `agent`.
 */
export function sanitizeAgentName(raw: string): string {
	let name = raw
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, '-')
		.replace(/-{2,}/g, '-')
		.replace(/^[-_]+/, '')
		.replace(/[-_]+$/, '');
	if (name === '') return 'agent';
	if (!/^[a-z]/.test(name)) name = `a-${name}`;
	name = name.slice(0, MAX_AGENT_NAME).replace(/[-_]+$/, '');
	return name === '' ? 'agent' : name;
}

/** Appends `-n` to a name without breaking the 32-character limit. */
function withSuffix(base: string, n: number): string {
	const suffix = `-${n}`;
	const head = base.slice(0, MAX_AGENT_NAME - suffix.length).replace(/[-_]+$/, '');
	return `${head || 'agent'}${suffix}`;
}

export interface AgentNameVars {
	/** Folder the agent starts in. */
	folder: string;
	/** Vault folder name. */
	vault: string;
}

/**
 * Expands the name pattern, sanitises it, and makes it unique against `taken`.
 *
 * `{n}` is a counter the user can place anywhere; when the pattern has none, the
 * uniqueness suffix is appended instead. Counting starts at 2, so the first
 * agent in a folder is just `notes`, the next `notes-2`.
 */
export function buildAgentName(
	pattern: string,
	vars: AgentNameVars,
	taken: Set<string> = new Set(),
): string {
	const expand = (n: number): string =>
		pattern
			.replaceAll('{folder}', vars.folder)
			.replaceAll('{vault}', vars.vault)
			.replaceAll('{n}', String(n));
	const hasCounter = pattern.includes('{n}');
	const base = sanitizeAgentName(expand(1));
	if (!taken.has(base) && !hasCounter) return base;

	for (let n = hasCounter ? 1 : 2; n < 1000; n++) {
		const candidate = hasCounter ? sanitizeAgentName(expand(n)) : withSuffix(base, n);
		if (!taken.has(candidate)) return candidate;
	}
	// 998 collisions in one folder: fall back to something certainly free.
	return sanitizeAgentName(`agent-${Date.now().toString(36)}`);
}

/** `{tab, root_pane}` as returned by `tab.create`. */
interface TabCreatedResult {
	tab: TabInfo;
	root_pane?: PaneInfo | null;
}

/** `{pane}` as returned by `pane.split` and `pane.focus`. */
interface PaneResult {
	pane: PaneInfo;
}

interface PaneListResult {
	panes?: PaneInfo[];
}

/** Result of {@link startAgentHere}, so callers and tests can assert on it. */
export interface StartedAgent {
	tabId: string;
	paneId: string;
	name: string;
	kind: string;
}

/** What {@link HerdrActions.renameAgent} managed to do, and with which call. */
export interface RenameOutcome {
	method: 'agent.rename' | 'pane.rename';
	/** The name as sent: trimmed, otherwise as typed. */
	name: string;
}

/** The three folder actions (PRD M19, M20), one method each. */
export class HerdrActions {
	constructor(private readonly host: ActionHost) {}

	/** `tab.create` in the scoped workspace, cwd = folder, label = folder name. */
	async newTabHere(folderAbsPath: string): Promise<TabInfo | null> {
		// Before the workspace is read, so the request goes where it was decided.
		const env = await this.paneEnv();
		const workspaceId = this.host.workspaceId();
		if (!this.guard(workspaceId)) return null;
		const label = folderName(folderAbsPath);
		try {
			const result = await this.host.request<TabCreatedResult>('tab.create', {
				workspace_id: workspaceId,
				cwd: folderAbsPath,
				...env,
				label,
				focus: true,
			});
			this.host.notice(`Gjetr: new tab "${result.tab?.label ?? label}"`);
			return result.tab ?? null;
		} catch (error) {
			this.reportFailure('create a tab', error);
			return null;
		}
	}

	/**
	 * `pane.split` with cwd = folder. Splitting to the right and passing only the
	 * workspace id makes herdr split *that workspace's* focused pane, which is
	 * what "here" means for a vault scoped to one workspace (notes/herdr-api.md).
	 */
	async splitHere(folderAbsPath: string): Promise<PaneInfo | null> {
		const env = await this.paneEnv();
		const workspaceId = this.host.workspaceId();
		if (!this.guard(workspaceId)) return null;
		try {
			const result = await this.host.request<PaneResult>('pane.split', {
				direction: 'right',
				workspace_id: workspaceId,
				cwd: folderAbsPath,
				...env,
				focus: true,
			});
			this.host.notice(`Gjetr: split in ${folderName(folderAbsPath)}`);
			return result.pane ?? null;
		} catch (error) {
			this.reportFailure('split a pane', error);
			return null;
		}
	}

	/**
	 * Makes a pane for the folder, waits for it to exist, then starts an agent in
	 * it (PRD M20).
	 *
	 * The pane comes from splitting the folder's existing herdr tab when one is
	 * under the panes-per-tab cap (issue #29), and from a new tab otherwise.
	 * Either way the pane is only usable once herdr lists it, so the id from the
	 * reply is confirmed against `pane.list` first. That still does not mean the
	 * pane sits at a prompt, so the start itself is retried on the two "not ready
	 * yet" codes for {@link AGENT_START_RETRY_MS} — see the retry loop.
	 *
	 * `options` names another agent kind and the arguments after its program,
	 * which `agent.start` takes as `args`: graduation from Claude run by
	 * Obsidian starts `claude --resume <id>` this way (ADR-0007).
	 */
	async startAgentHere(folderAbsPath: string, options?: StartAgentOptions): Promise<StartedAgent | null> {
		const workspaceId = this.host.workspaceId();
		if (!this.guard(workspaceId)) return null;
		const agent = await agentToStart(this.host, options);
		if (!agent) return null;
		// `agent.start` runs the kind's own program; a wrapper needs herdr-core.
		if (agent.command || agent.template) {
			this.host.notice(
				`Gjetr: herdr starts ${agent.kind ?? 'an agent'} with its own program, so "${agentLabel(agent)}" cannot start here.`,
			);
			return null;
		}
		const settings = this.host.settings();
		const label = folderName(folderAbsPath);
		const env = await this.paneEnv();

		// Sharing off: every agent gets its own tab, the herdr way (issue #29).
		const target: SplitTarget = settings.splitIntoFolderTab
			? chooseSplitTarget(this.host.agentPanes(), folderAbsPath, settings.panesPerTab)
			: { kind: 'new-tab' };
		let tabId = '';
		let paneId: string | null = null;
		if (target.kind === 'split') {
			const split = await this.splitForAgent(folderAbsPath, target, env);
			if (split) {
				tabId = split.tabId;
				paneId = split.paneId;
			}
		}

		if (!paneId) {
			let created: TabCreatedResult;
			try {
				created = await this.host.request<TabCreatedResult>('tab.create', {
					workspace_id: workspaceId,
					cwd: folderAbsPath,
					...env,
					label,
					focus: false,
				});
			} catch (error) {
				this.reportFailure('create a tab', error);
				return null;
			}
			tabId = created.tab?.tab_id ?? '';
			paneId = await this.waitForPane(tabId, created.root_pane?.pane_id);
		}
		if (!paneId) {
			this.host.notice('Gjetr: the new tab never reported a pane, so no agent was started.');
			return null;
		}

		const kind = agent.kind ?? FALLBACK_AGENT_KIND;
		const args = agent.args && agent.args.length > 0 ? { args: [...agent.args] } : {};
		const taken = this.host.takenAgentNames();
		let name = buildAgentName(settings.agentNamePattern || '{folder}', {
			folder: label,
			vault: this.host.vaultName(),
		}, taken);

		const readyDeadline = this.host.now() + AGENT_START_RETRY_MS;
		let renamed = false;
		for (;;) {
			try {
				await this.host.request('agent.start', { name, kind, pane_id: paneId, ...args });
				this.host.notice(`Gjetr: started ${agentLabel(agent)} agent "${name}" in ${label}`);
				// The folder is this pane's cwd, and the scope cannot know that yet:
				// it admits a pane on `pane.agent_detected` plus a `pane.list`, both
				// still in flight here (issue #28).
				if (settings.openTerminalAfterStart) await this.host.openTerminal(paneId, folderAbsPath);
				return { tabId, paneId, name, kind };
			} catch (error) {
				if (error instanceof HerdrError) {
					// Another client can take the name between our check and the call.
					if (error.code === 'agent_name_taken' && !renamed) {
						renamed = true;
						taken.add(name);
						name = buildAgentName(settings.agentNamePattern || '{folder}', {
							folder: label,
							vault: this.host.vaultName(),
						}, taken);
						continue;
					}
					// The listed pane is not the same thing as a pane at a prompt, and
					// herdr has no "wait until interactive" call: `agent.start`'s own
					// `timeout_ms` only bounds agent *detection* after the command has
					// been typed, and `pane.wait_for_output` would need a prompt regex
					// per shell. herdr's CLI solves it by retrying the start itself
					// while the shell initialises, so this does the same.
					if (PANE_NOT_READY_CODES.has(error.code) && this.host.now() < readyDeadline) {
						await this.host.sleep(AGENT_START_POLL_MS);
						continue;
					}
				}
				this.reportFailure('start an agent', error);
				return null;
			}
		}
	}

	/**
	 * Closes a pane in herdr (`pane.close`, issue #35). This kills whatever runs
	 * in it, agent included, so the caller asks first; this method only sends.
	 *
	 * A successful close also detaches any terminal leaf still open for the pane
	 * (issue #66): the row is going away, and a menu-driven terminate should take
	 * its tab with it, unlike a pane that just exits on its own, which leaves the
	 * tab showing "Session closed". A failed close leaves the tab untouched.
	 *
	 * **`pane_not_found` counts as done, not as a failure.** herdr replays stale
	 * `pane.updated` frames to every new subscriber (issue #90), so a row could
	 * outlive the pane behind it, and terminating such a ghost then reported a
	 * failure and left it sitting there — the only action on it did nothing.
	 * A pane herdr does not have is exactly the state the user asked for, so the
	 * row and its terminal leaves go, with a notice saying which of the two
	 * happened. Every other error is still reported and changes nothing.
	 *
	 * The endpoint travels with the pane id, and the caller's endpoint is what is
	 * detached on: pane ids alias across herdrs (issue #54), so resolving the
	 * endpoint after the await could close a same-id tab on the herdr the list
	 * switched to meanwhile (PR #89).
	 */
	async closePane(paneId: string, endpointId: string): Promise<boolean> {
		try {
			await this.host.request('pane.close', { pane_id: paneId });
		} catch (error) {
			if (!(error instanceof HerdrError && error.code === PANE_NOT_FOUND)) {
				this.reportFailure('close the pane', error);
				return false;
			}
			this.host.notice('Gjetr: that pane is already gone, so its row was removed from the list.');
		}
		// Not only on the `pane_not_found` path: doing it on a plain success too
		// makes the row go now rather than when `pane.closed` comes round, and
		// closes the window in which a replayed frame could still touch it.
		this.host.forgetPane(paneId, endpointId);
		this.host.detachTerminalLeaves(paneId, endpointId);
		return true;
	}

	/**
	 * Renames the agent in a pane (issue #35). `agent.rename` takes the pane id
	 * as `target` and sets the agent label — the name the list shows. On a herdr
	 * without it, the pane label (`pane.rename`) is the closest thing there is,
	 * so that is the fallback, and only for that one error: an unsupported
	 * method is an ordinary error (CLAUDE.md), not a reason to give up or to
	 * paper over a genuine refusal such as `agent_name_taken`.
	 *
	 * The name is sent as typed, apart from trimming: herdr owns the naming rule
	 * and answers `invalid_agent_name` when it minds, which the user then sees.
	 * An empty name is refused here, since both calls read it as "clear".
	 *
	 * Both requests go over one captured connection (PR #89). A reconnect while
	 * herdr answers the first would otherwise send the fallback to a client that
	 * may not know this pane id at all.
	 */
	async renameAgent(paneId: string, name: string): Promise<RenameOutcome | null> {
		const trimmed = name.trim();
		if (!trimmed) {
			this.host.notice('Gjetr: the name cannot be empty.');
			return null;
		}
		// Falls back to the plugin's own lookup when nothing is connected, which
		// rejects with the same "not connected" error the first request would.
		const send: Requester =
			this.host.connection() ??
			(<T,>(method: string, params: unknown) => this.host.request<T>(method, params));
		try {
			await send('agent.rename', { target: paneId, name: trimmed });
			return { method: 'agent.rename', name: trimmed };
		} catch (error) {
			if (!(error instanceof HerdrError && error.isUnsupportedMethod)) {
				this.reportFailure('rename the agent', error);
				return null;
			}
		}
		try {
			await send('pane.rename', { pane_id: paneId, label: trimmed });
			this.host.notice(
				'Gjetr: this herdr cannot rename agents, so the pane label was set instead.',
			);
			return { method: 'pane.rename', name: trimmed };
		} catch (error) {
			this.reportFailure('rename the pane', error);
			return null;
		}
	}

	/** Focuses a pane in herdr; the one source of truth for "seen" (PRD M9). */
	async focusPane(paneId: string): Promise<boolean> {
		try {
			await this.host.request<PaneResult>('pane.focus', { pane_id: paneId });
			return true;
		} catch (error) {
			this.reportFailure('focus the pane', error);
			return false;
		}
	}

	/**
	 * Splits an existing agent pane of the folder's tab and returns the new pane
	 * (issue #29). `pane.split` answers with the *new* pane
	 * (notes/herdr-api.md), which is the one the agent starts in.
	 *
	 * Returns null instead of reporting when herdr refuses, because the caller
	 * then falls back to creating a tab: the pane list behind the choice is
	 * event-driven, so it can still name a pane that closed a moment ago, and a
	 * new tab is a better answer to that than an error the user cannot act on.
	 */
	private async splitForAgent(
		folderAbsPath: string,
		target: { paneId: string; tabId: string },
		env: { env?: Record<string, string> },
	): Promise<{ tabId: string; paneId: string } | null> {
		let result: PaneResult;
		try {
			result = await this.host.request<PaneResult>('pane.split', {
				direction: 'right',
				target_pane_id: target.paneId,
				cwd: folderAbsPath,
				...env,
				focus: false,
			});
		} catch (error) {
			// Not reported to the user — the caller falls back to a new tab, which
			// is a better answer than an error nobody can act on — but a refusal
			// here is worth knowing about when a split unexpectedly became a tab.
			console.warn('Gjetr: pane.split for a new agent failed', error);
			return null;
		}
		const created = result.pane?.pane_id;
		if (!created) return null;
		const tabId = result.pane?.tab_id || target.tabId;
		// Only this pane will do: the tab already holds an agent, and falling back
		// to "any pane of the tab" would start a second agent on top of it.
		// A `pane.list` that never confirms it is not a reason to create a tab as
		// well: the pane exists, herdr just said so, and creating another one would
		// leave the split behind as an empty shell.
		const paneId = await this.waitForPane(tabId, created, true);
		return { tabId, paneId: paneId ?? created };
	}

	/**
	 * Polls `pane.list` until a pane of `tabId` exists, or the timeout passes.
	 * `hint` is `tab.create`'s `root_pane.pane_id` (or `pane.split`'s new pane);
	 * it is preferred when the list confirms it, so a tab that already holds
	 * several panes cannot mislead us. With `onlyHint`, nothing else is accepted.
	 */
	private async waitForPane(
		tabId: string,
		hint?: string | null,
		onlyHint = false,
	): Promise<string | null> {
		if (!tabId && hint) return hint;
		const deadline = this.host.now() + PANE_WAIT_TIMEOUT_MS;
		for (;;) {
			try {
				const result = await this.host.request<PaneListResult>('pane.list', {
					workspace_id: this.host.workspaceId(),
				});
				const panes = result.panes ?? [];
				if (hint && panes.some((pane) => pane.pane_id === hint)) return hint;
				const match = onlyHint ? undefined : panes.find((pane) => pane.tab_id === tabId);
				if (match) return match.pane_id;
			} catch (error) {
				this.reportFailure('list panes', error);
				return null;
			}
			if (this.host.now() >= deadline) return hint ?? null;
			await this.host.sleep(PANE_POLL_INTERVAL_MS);
		}
	}

	/**
	 * True when the action can run: a workspace to act in, and a path root that
	 * belongs to the machine herdr runs on. Otherwise it explains why not.
	 */
	/**
	 * The env a new pane gets: on a local herdr on Windows, a `Path` its
	 * agent is found on ({@link windowsPanePath}): the extra PATH,
	 * `%USERPROFILE%\.local\bin`, the registry's current machine and user
	 * Path, then Obsidian's own. The registry's Path is read fresh (at most
	 * 30 s old, {@link ActionHost.windowsRegistryPath}), so
	 * an agent installed after Obsidian started (Node and npm add themselves to
	 * the registry Path only), which the probe already lists, also runs
	 * (review F4); unreadable, the pane gets the rest as before. Nothing
	 * elsewhere, where the pane's own login shell sets the PATH.
	 */
	private async paneEnv(): Promise<{ env?: Record<string, string> }> {
		if (this.host.platform?.() !== 'win32' || this.host.runtime().target !== 'local') return {};
		const env = this.host.processEnv?.() ?? process.env;
		const extra = splitPathList(this.host.settings().extraPath ?? '', 'win32');
		let registry: string | null = null;
		try {
			registry = (await this.host.windowsRegistryPath?.()) ?? null;
		} catch {
			registry = null;
		}
		const path = windowsPanePath(env, extra, registry);
		return path ? { env: { Path: path } } : {};
	}

	private guard(workspaceId: string | null): workspaceId is string {
		if (!workspaceId) {
			const missing = this.host.missingWorkspace?.();
			this.host.notice(
				missing
					? `Gjetr: the workspace "${missing}" set for this runtime is not open in herdr. Open it, or pick another in the settings.`
					: 'Gjetr: no herdr workspace matches this vault yet. Open one in herdr, or set a workspace ID in the settings.',
			);
			return false;
		}
		const issue = remoteVaultPathIssue(this.host.runtime(), this.host.localVaultPath?.());
		if (issue) {
			this.host.notice(`Gjetr: ${issue}. Set it in the plugin settings.`);
			return false;
		}
		return true;
	}

	private reportFailure(what: string, error: unknown): void {
		const message =
			error instanceof HerdrError
				? `${error.message} (${error.code})`
				: error instanceof Error
					? error.message
					: String(error);
		this.host.notice(`Gjetr: could not ${what}. ${message}`);
	}
}
