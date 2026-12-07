/**
 * The Runtimes page (ADR-0004, issue #178): the runtime registry as a `list`
 * with one page per runtime, and what applies to every runtime on this
 * machine, the PATH additions herdr and ssh are spawned with. The entry on
 * the root shows the active runtime.
 *
 * A runtime's page holds Name, Kind and Target, then one group of fields per
 * kind and target, shown and hidden by `visible`; then its default agent,
 * the Claude session hook (herdr-core), Problems, and what acts on the
 * runtime: use it, its place in the list, remove it. Fields are keyed
 * `runtimes.<id>.<field>` (`runtimeKeys.ts`).
 *
 * Every fact is shown in one place, next to where it is acted on, and state
 * lives with what it describes: the root has one line naming the active
 * runtime and whether it is connected; the active runtime's page opens on
 * its Status group, the connection's full lines; the list rows mark the
 * active runtime and the ones with problems.
 *
 * The definitions are cached by Obsidian until `update()`, so whatever a
 * field changes about a runtime's row (its name, its summary, Active) is
 * read in a getter or a function when the row is drawn, and only the shape
 * of the list (adding, removing, reordering) asks for `update()`.
 */

import {
	Component,
	Notice,
	type ButtonComponent,
	type SettingDefinition,
	type SettingDefinitionAction,
	type SettingDefinitionControl,
	type SettingDefinitionGroup,
	type SettingDefinitionItem,
	type SettingDefinitionList,
	type SettingDefinitionPage,
	type SettingDefinitionRender,
} from 'obsidian';
import {
	connectionDetails,
	connectionSummary,
	renderStatusLines,
	type ConnectionStatusSource,
	type HerdrSettings,
} from '../settings';
import {
	offersPhoneAccess,
	activeRuntimeOf,
	CLAUDE_PERMISSION_MODE_LABELS,
	DEFAULT_HERDR_SOCKET,
	issueSentence,
	kindTargets,
	newRuntime,
	removeRuntime,
	runtimeById,
	runtimeDisplayName,
	runtimeIssues,
	runtimeSummary,
	RUNTIME_KIND_FACTS,
	RUNTIME_KINDS,
	RUNTIME_TARGET_LABELS,
	type RuntimeConfig,
	type RuntimeKind,
} from '../runtimes';
import { isWindows, type HostOs } from '../platform';
import { pinnablePathOf, VAULT_MARKER_FILE, vaultStateLine, type RemoteVaultState } from '../remoteVault';
import type { TabKey } from './effects';
import { blockOf } from './lists';
import { runtimeKey, type RuntimeField } from './runtimeKeys';
import { REMOVE_UNFINISHED_QUESTION } from '../codex/managed';

/** "Leave empty to search …": where this machine's search looks for a program. */
export function searchSentence(os: HostOs = process.platform): string {
	return isWindows(os)
		? 'Leave empty to search the usual install folders, then the PATH in the registry.'
		: 'Leave empty to search Homebrew, /usr/local/bin, ~/.local/bin, a login-shell PATH and other usual install folders.';
}

/** The kinds the dropdown offers. */
function kindOptions(): Record<string, string> {
	return Object.fromEntries(RUNTIME_KINDS.map((kind) => [kind, RUNTIME_KIND_FACTS[kind].label]));
}

/** The targets the dropdown offers: WSL only where Obsidian runs on Windows. */
function targetOptions(os: HostOs = process.platform): Record<string, string> {
	const options: Record<string, string> = { ...RUNTIME_TARGET_LABELS };
	if (!isWindows(os)) delete options.wsl;
	return options;
}

/** How the extra PATH entries are separated on this machine. */
function extraPathDescription(os: HostOs = process.platform): string {
	return `${isWindows(os) ? 'Semicolon' : 'Colon'}-separated directories put before PATH for every process the plugin spawns, so your agents find their tools.`;
}

/** The page's name, and the first step of every runtime page's path. */
export const RUNTIMES_PAGE = 'Runtimes';

/** What the Runtimes page may do besides write through its keys. The tab builds it. */
export interface RuntimesHost {
	/** Why runtimes of this kind cannot connect in this build, or null when they can. */
	kindUnavailable(kind: RuntimeKind): string | null;
	/** This machine's vault path, which tells whether WSL mounts the vault. */
	vaultPath?(): string;
	/** Makes the runtime the active one and reconnects at once, as the switcher does. */
	activate(id: string): Promise<void>;
	/** Persists the settings as they now are. */
	save(): Promise<void>;
	/** A runtime's name or the list changed: retitle the switcher and the status bar. */
	refreshRuntimes(): void;
	/** Asks before something destructive; resolves true to go ahead. */
	confirm(text: { title: string; body: string; confirm: string }): Promise<boolean>;
	/** Reads the definitions again and redraws the open page in place (`update()`). */
	update(): void;
	/**
	 * Opens a page of this tab by its path of page ids. Obsidian has no public
	 * call for it; where the build lacks the one the tab uses, nothing happens.
	 */
	openPage(path: string[]): void;
	/** Runs the listener after every per-runtime write; returns what stops it. */
	onRuntimeWrite(listener: (id: string, field: RuntimeField) => void): () => void;
	/**
	 * The active herdr-core runtime's Claude session hook (ADR-0006): its
	 * status line (null while not connected), and the review modal, which
	 * calls back after it wrote something.
	 */
	sessionHook?: {
		status(): Promise<{ text: string; warning: boolean } | null>;
		review(onDone: () => void): void;
	};
	/**
	 * The managed Codex starts a crash left behind on a herdr-core runtime
	 * (spec 0.12.0, §8.2): App Server terminals without a thread, by address,
	 * while the runtime is connected; and how one is removed, after asking.
	 */
	managedStarts?: {
		unfinished(id: string): readonly string[];
		remove(id: string, address: string): Promise<boolean>;
	};
	/** Whether {@link openPage} can open anything in this build. */
	canOpenPages: boolean;
	/**
	 * Runtimes removed from their own page in this opening of the settings,
	 * by id, with their name, where the build cannot go back to the list:
	 * their pages say so until the settings close. The tab holds it.
	 */
	removed: Map<string, string>;
	/** The connection's state now, and word that it changed (the root line, the Status group). */
	connection: ConnectionStatusSource;
	/** Draws the runtime's default agent (issue #125, the catalog's setting) into the row. */
	drawDefaultAgent(el: HTMLElement, runtime: RuntimeConfig): void;
	/** Opens "Set up phone access" for a herdr-core runtime (spec-relay-daemon, section 5). */
	openPhoneAccess?(id: string): void;
	/**
	 * Where the vault is on an SSH runtime's host (issue #124): what the
	 * search said, a new search, and a path found written into the field.
	 */
	remoteVault?: {
		state(runtime: RuntimeConfig): RemoteVaultState | null;
		search(id: string): Promise<void>;
		pin(id: string, path: string): Promise<void>;
	};
}

/**
 * Kind and target decide which rows a page shows, and several rows of the
 * page hold the same field under the name its kind gives it (the binary,
 * the workspace). A change of either draws the open page again in place, so
 * a row that comes into view shows the field as it is now. The dropdown
 * that changed keeps its focus: Obsidian leaves a focused control alone.
 */
export function redrawsPage(field: RuntimeField): boolean {
	return field === 'kind' || field === 'target';
}

export function runtimesPage(settings: () => HerdrSettings, host: RuntimesHost): SettingDefinitionPage<TabKey> {
	return {
		type: 'page',
		name: RUNTIMES_PAGE,
		desc: 'Which herdr, herdr-core or Claude to connect to, on this machine or over SSH.',
		// The root line names the active runtime; the entry only marks problems,
		// as the list rows do.
		status: () => (settings().runtimes.some((runtime) => problemsOf(runtime, host).length > 0) ? 'warning' : null),
		items: [
			runtimeList(settings, host),
			{
				type: 'group',
				heading: 'Connection',
				items: [
					{
						name: 'Extra PATH entries',
						desc: extraPathDescription(),
						control: {
							type: 'text',
							key: 'extraPath',
							placeholder: isWindows(process.platform) ? 'C:\\Tools;C:\\Other' : '/opt/homebrew/bin:/usr/local/bin',
						},
					},
				],
			},
		],
	};
}

/**
 * One page per runtime, in the switcher's order. The ids are taken when the
 * definitions are, which is also when the list is drawn from them, so an
 * index the list hands back names the runtime that row was drawn for.
 */
function runtimeList(settings: () => HerdrSettings, host: RuntimesHost): SettingDefinitionList<TabKey> {
	const ids = settings().runtimes.map((runtime) => runtime.id);
	return {
		type: 'list',
		heading: 'Runtimes',
		addItem: { name: 'Add runtime', action: () => void addRuntime(settings(), host) },
		onDelete: (index) => {
			const id = ids[index];
			if (id !== undefined) void removeRuntimeAfterAsking(settings(), id, host, false);
		},
		onReorder: (from, to) => void moveRuntime(settings(), ids, from, to, host),
		// A removed runtime's page comes last, hidden, so the indexes the list
		// hands back still name the runtimes drawn.
		items: [
			...ids.map((id) => runtimePage(settings, id, host)),
			...[...host.removed].filter(([id]) => !ids.includes(id)).map(([id, name]) => removedRuntimePage(id, name)),
		],
	};
}

/**
 * A runtime removed from its own page where the build has no call that
 * leaves a page: the page stays findable, hidden from the list, and says so,
 * until the settings close, as a removed agent CLI's does.
 */
function removedRuntimePage(id: string, name: string): SettingDefinitionPage<TabKey> & { id: string } {
	return {
		type: 'page',
		id,
		name,
		visible: false,
		items: [
			{
				type: 'group',
				items: [{ name: 'Removed', desc: `"${name}" is no longer a runtime. Go back to the runtimes.`, searchable: false }],
			},
		],
	};
}

/** What keeps a runtime from working: its kind missing from this build, then its own gaps. */
function problemsOf(runtime: RuntimeConfig, host: RuntimesHost): string[] {
	const unavailable = host.kindUnavailable(runtime.kind);
	return [...(unavailable ? [unavailable] : []), ...runtimeIssues(runtime, host.vaultPath?.())];
}

/**
 * A runtime's page. Its `id` is the runtime's: Obsidian finds a page by
 * `id`, else by name (`docs/architecture.md`, "The settings tab"), so a
 * rename leaves the open page where it is and two runtimes may share a name.
 * `id` is not in Obsidian's typings, hence the wider type.
 */
export function runtimePage(
	settings: () => HerdrSettings,
	id: string,
	host: RuntimesHost,
): SettingDefinitionPage<TabKey> & { id: string } {
	const runtime = (): RuntimeConfig | undefined => runtimeById(settings(), id);
	const isActive = (): boolean => activeRuntimeOf(settings()).id === id;
	const when =
		(test: (runtime: RuntimeConfig) => boolean) =>
		(): boolean => {
			const current = runtime();
			return current ? test(current) : false;
		};
	const text = (
		name: string,
		desc: string,
		placeholder: string,
		field: RuntimeField,
	): SettingDefinitionControl<TabKey> => ({
		name,
		desc,
		control: { type: 'text', key: runtimeKey(id, field), placeholder },
	});
	const variant = (
		test: (runtime: RuntimeConfig) => boolean,
		items: (SettingDefinitionControl<TabKey> | SettingDefinitionRender)[],
	): SettingDefinitionGroup<TabKey> => ({ type: 'group', visible: when(test), items });
	const herdrOn = (target: string) => (r: RuntimeConfig) => r.kind === 'herdr' && r.target === target;
	const coreOn = (target: string) => (r: RuntimeConfig) => r.kind === 'herdr-core' && r.target === target;

	const sections: SettingDefinitionItem<TabKey>[] = [
		{
			type: 'group',
			heading: 'Status',
			visible: isActive,
			items: [statusLinesDefinition(id, isActive, host)],
		},
		{
			type: 'group',
			items: [
				{
					name: 'Name',
					desc: 'What the switcher, the status bar and the runtime list call it. Left empty, it is named after its kind and host.',
					control: {
						type: 'text',
						key: runtimeKey(id, 'name'),
						// The name it gets when left empty. Read when the row is drawn:
						// a kind or target change redraws the page, and so does a host
						// change while the name is empty (the tab, after a pause).
						get placeholder(): string {
							const current = runtime();
							return current ? runtimeDisplayName({ ...current, name: '' }) : '';
						},
					},
				},
				{
					name: 'Kind',
					desc: 'Herdr is the terminal multiplexer with tabs and splits. Herdr-core is the headless hc runtime, which has neither. Claude run by Obsidian starts Claude itself, on this machine, with no multiplexer: its agents stop when Obsidian closes and resume when opened.',
					// The fields each kind shows, so search finds the page whatever it
					// is now: a row hidden by `visible` is not searched.
					aliases: [
						'runtime',
						'socket path',
						'SSH host',
						'binary',
						'remote vault path',
						'workspace',
						'space',
						'permission mode',
						'claude session hook',
						'default agent',
					],
					control: { type: 'dropdown', key: runtimeKey(id, 'kind'), options: kindOptions() },
				},
				{
					name: 'Target',
					desc: isWindows(process.platform)
						? 'Where it runs: this machine, a host reached over SSH, or a WSL distribution (herdr-core only). herdr over SSH needs macOS or Linux here.'
						: 'Where it runs: this machine, or a host reached over SSH.',
					aliases: ['SSH', 'remote host', 'WSL'],
					// No choice to make for a kind that runs here only (ADR-0007).
					visible: when((r) => kindTargets(r.kind).length > 1),
					control: { type: 'dropdown', key: runtimeKey(id, 'target'), options: targetOptions() },
				},
			],
		},
		variant(herdrOn('local'), [
			text(
				'Socket path',
				'Socket of the running herdr server (on Windows, the file that names its pipe). Leave the default unless you start herdr with a custom socket.',
				DEFAULT_HERDR_SOCKET,
				'socketPath',
			),
			text(
				'Herdr binary',
				`Absolute path to the herdr executable. ${searchSentence()} Set it if Obsidian cannot find herdr.`,
				'Auto-discover',
				'binary',
			),
			text('Workspace ID', WORKSPACE_DESC, 'Auto-detect', 'workspace'),
		]),
		variant(herdrOn('ssh'), [
			text('SSH host', SSH_HOST_DESC, 'user@host', 'host'),
			text(
				'Remote socket path',
				'Socket of the herdr server on the remote host. It is forwarded to this machine over SSH.',
				DEFAULT_HERDR_SOCKET,
				'socketPath',
			),
			text(
				'Remote herdr binary',
				'Path to herdr on the remote host; a leading ~/ is the remote home. Leave empty to search the non-interactive SSH PATH, then Homebrew, /usr/local/bin and ~/.local/bin on the remote host.',
				'Search the remote host',
				'binary',
			),
			text('Remote vault path', REMOTE_VAULT_DESC, 'Search the remote host', 'remoteVaultPath'),
			remoteVaultDefinition(id, runtime, host),
			text('Workspace ID', WORKSPACE_DESC, 'Auto-detect', 'workspace'),
		]),
		variant(coreOn('local'), [
			text(
				'Hc binary',
				`Absolute path to the hc executable. ${searchSentence()}`,
				'hc',
				'binary',
			),
			text('Space', SPACE_DESC, 'Auto-detect', 'workspace'),
			text(
				'Relay binary',
				`Path to gjetr-relay, for phone access. ${searchSentence()}`,
				'gjetr-relay',
				'relayBinary',
			),
		]),
		variant(coreOn('ssh'), [
			text('SSH host', SSH_HOST_DESC, 'user@host', 'host'),
			text(
				'Remote hc binary',
				'Path to hc on the remote host. Leave empty to use hc or herdr-core from the non-interactive SSH PATH, then ~/.local/bin. For a Windows host, enter hc.exe or its full path.',
				'hc',
				'binary',
			),
			text('Remote vault path', REMOTE_VAULT_DESC, 'Search the remote host', 'remoteVaultPath'),
			remoteVaultDefinition(id, runtime, host),
			text('Space', SPACE_DESC, 'Auto-detect', 'workspace'),
			text(
				'Remote relay binary',
				'Path to gjetr-relay on the remote host, for phone access. Leave empty to use gjetr-relay from the non-interactive SSH PATH, then ~/.local/bin.',
				'gjetr-relay',
				'relayBinary',
			),
		]),
		variant(coreOn('wsl'), [
			text(
				'Distribution',
				'The WSL distribution hc runs in, as `wsl -l` lists it. Leave empty for the default one.',
				'Default',
				'host',
			),
			text(
				'Hc binary in WSL',
				'Path to hc inside the distribution. Leave empty to use hc or herdr-core from its PATH, then ~/.local/bin.',
				'hc',
				'binary',
			),
			text(
				'Vault path in WSL',
				'Path of this vault inside the distribution. Leave empty to use the vault as WSL mounts it, /mnt/c/… for C:\\….',
				'/mnt/c/…',
				'remoteVaultPath',
			),
			text('Space', SPACE_DESC, 'Auto-detect', 'workspace'),
		]),
		// The fields of a `claude` runtime (ADR-0007): no socket, no workspace, no host.
		{
			type: 'group',
			visible: when((r) => r.kind === 'claude'),
			items: [
				text(
					'Claude binary',
					`Absolute path to the claude executable. ${searchSentence()}`,
					'Auto-discover',
					'binary',
				),
				{
					name: 'Permission mode',
					desc: 'What new and resumed agents may do without asking. In the default mode every tool that needs permission waits for you in the native view.',
					control: {
						type: 'dropdown',
						key: runtimeKey(id, 'permissionMode'),
						options: { ...CLAUDE_PERMISSION_MODE_LABELS },
					},
				},
				{ name: 'Terminal view', desc: 'Not available yet: agents of this runtime open in the native view.' },
			],
		},
		{
			type: 'group',
			items: [
				sessionHookDefinition(id, runtime, isActive, host),
				{
					name: 'Phone access',
					desc: 'Reach this runtime from Gjetr on your phone through gjetr-relay on its host, over your tailnet, with a key paired per device.',
					visible: when((r) => offersPhoneAccess(r)),
					render: (setting) => {
						setting.addButton((button) =>
							button
								.setButtonText('Set up')
								.setDisabled(!host.openPhoneAccess)
								.onClick(() => host.openPhoneAccess?.(id)),
						);
					},
				},
				{
					name: 'Default agent',
					desc: 'What the + button in the agent list and the folder menus start on this runtime.',
					// Claude run by Obsidian has Claude only, so it has no choice to make.
					visible: when((r) => RUNTIME_KIND_FACTS[r.kind].agents !== 'claude'),
					// Drawn again when the connection moves: a preflight that answered
					// puts "Codex (managed)" on offer, or takes it away (spec 0.12.0, §11.1).
					render: (setting) => {
						const el = blockOf(setting);
						let drawn = false;
						const draw = (): void => {
							const current = runtime();
							if (!current) return;
							if (drawn) el.empty();
							drawn = true;
							host.drawDefaultAgent(el, current);
						};
						draw();
						return host.connection.onChange(draw);
					},
				},
				problemsDefinition(id, runtime, host),
			],
		},
		{ type: 'group', items: actionDefinitions(settings, id, isActive, host) },
	];

	return {
		type: 'page',
		id,
		get name(): string {
			const current = runtime();
			return current ? runtimeDisplayName(current) : id;
		},
		get desc(): string {
			const current = runtime();
			if (!current) return '';
			const unavailable = host.kindUnavailable(current.kind);
			return [issueSentence(runtimeSummary(current)), ...(unavailable ? [issueSentence(unavailable)] : [])].join(' ');
		},
		displayValue: () => (isActive() ? 'Active' : ''),
		status: () => {
			const current = runtime();
			return current && problemsOf(current, host).length > 0 ? 'warning' : null;
		},
		items: sections,
	};
}

const SSH_HOST_DESC =
	'SSH destination, for example user@host or an alias from your SSH config. Key-based login without a passphrase prompt is required.';
const REMOTE_VAULT_DESC = `Absolute path of this vault on the remote host; a leading ~/ is the remote home. Folder actions resolve note paths against it. Leave empty to search the host for the vault's ${VAULT_MARKER_FILE} file, then for a folder named like the vault.`;
const WORKSPACE_DESC =
	'Pin this runtime to one herdr workspace. Leave empty to match the workspace labelled like the vault folder, then the one whose panes run inside the vault. Ids are opaque and change between servers. While herdr has no workspace by this id or label, the list says so and starts nothing.';
const SPACE_DESC =
	'Pin this runtime to one herdr-app space, by id or name. An id survives a rename; a name does not. Leave empty to match the space named like the vault folder, then the terminals running inside the vault. While herdr-core has no such space, the list says so and starts nothing.';

/**
 * The root's one line (PRD M1): "Active runtime: <name> · connected", a
 * warning when it is not connected or has an error, a mismatch or a kind
 * this build cannot run. Drawn again whenever the connection changes. Where
 * the build can open a page, it opens the active runtime's; otherwise it is
 * plain text.
 */
export function activeRuntimeLine(host: RuntimesHost): SettingDefinitionRender {
	return {
		name: 'Active runtime',
		aliases: ['connection status', 'connected', 'server', 'socket', 'binary', 'protocol'],
		render: (setting) => {
			setting.setClass('herdr-settings-active-runtime');
			const draw = (): void => {
				const line = connectionSummary(host.connection.status());
				setting.setName(line.text);
				setting.setDesc('');
				setting.settingEl.toggleClass('mod-warning', line.warning);
			};
			draw();
			const stop = host.connection.onChange(draw);
			if (!host.canOpenPages) return stop;
			setting.settingEl.addClass('mod-clickable');
			const open = (): void => host.openPage([RUNTIMES_PAGE, host.connection.status().runtime.id]);
			const onKey = (event: KeyboardEvent): void => {
				if (event.key !== 'Enter' && event.key !== ' ') return;
				event.preventDefault();
				open();
			};
			setting.settingEl.addEventListener('click', open);
			setting.settingEl.addEventListener('keydown', onKey);
			return () => {
				stop();
				setting.settingEl.removeEventListener('click', open);
				setting.settingEl.removeEventListener('keydown', onKey);
			};
		},
	};
}

/**
 * The active runtime's Status group: tunnel, binary, socket, server,
 * mismatches, workspace and errors, without naming the runtime, since the
 * page is its own. Drawn again whenever the connection changes.
 */
function statusLinesDefinition(id: string, isActive: () => boolean, host: RuntimesHost): SettingDefinitionRender {
	return {
		name: 'Connection',
		aliases: ['connection status', 'server', 'socket', 'binary', 'protocol', 'tunnel', 'workspace', 'unfinished managed start', 'codex (managed)', 'managed codex'],
		visible: isActive,
		render: (setting) => {
			const el = blockOf(setting, 'herdr-settings-status');
			let component: Component | null = null;
			const draw = (): void => {
				component?.unload();
				component = new Component();
				component.load();
				el.empty();
				if (!isActive()) return;
				renderStatusLines(el, connectionDetails(host.connection.status()));
				drawUnfinishedStarts(el, id, host, component);
			};
			draw();
			const off = host.connection.onChange(draw);
			return () => {
				off();
				component?.unload();
				component = null;
			};
		},
	};
}

/** What the status lines call a start a crash left behind (§8.2). */
export const UNFINISHED_START = 'Unfinished managed start';

/** The status line of one unfinished start. */
export function unfinishedStartText(address: string): string {
	return `${UNFINISHED_START}: a managed Codex start that did not finish left its App Server in terminal ${address}.`;
}

/**
 * The status lines' "Unfinished managed start" with "Remove" (spec 0.12.0,
 * §8.2): an App Server a crashed start left without a thread, which never
 * becomes a row. Remove asks first, since another Obsidian may still be
 * starting it, then redraws the page. Listeners on `component`, which the
 * caller unloads with the lines.
 */
function drawUnfinishedStarts(el: HTMLElement, id: string, host: RuntimesHost, component: Component): void {
	const starts = host.managedStarts;
	if (!starts) return;
	for (const address of starts.unfinished(id)) {
		el.createDiv({ cls: 'herdr-settings-unfinished', text: unfinishedStartText(address) });
		const buttonEl = el.createEl('button', { cls: ['herdr-settings-unfinished-remove', 'mod-warning'], text: 'Remove' });
		component.registerDomEvent(buttonEl, 'click', () => {
			void (async () => {
				const confirmed = await host.confirm({ title: UNFINISHED_START, body: REMOVE_UNFINISHED_QUESTION, confirm: 'Remove' });
				if (!confirmed) return;
				try {
					if (!(await starts.remove(id, address))) new Notice('Gjetr: that start is no longer unfinished, so nothing was removed.');
				} catch (error) {
					new Notice(`Gjetr: could not remove the start. ${error instanceof Error ? error.message : String(error)}`);
				}
				host.update();
			})();
		});
	}
}

/**
 * The Claude session hook on a herdr-core runtime's machine (ADR-0006): a
 * status line and the button to the review modal, for the active runtime
 * only, since it acts over the runtime's connection.
 */
function sessionHookDefinition(
	id: string,
	runtime: () => RuntimeConfig | undefined,
	isActive: () => boolean,
	host: RuntimesHost,
): SettingDefinitionRender {
	const purpose = 'Lets the native view follow Claude in this runtime’s terminals.';
	return {
		name: 'Claude session hook',
		desc: purpose,
		visible: () => runtime()?.kind === 'herdr-core',
		render: (setting) => {
			const hook = runtime()?.kind === 'herdr-core' && isActive() ? host.sessionHook : undefined;
			setting.setDesc(`${purpose} ${hook ? 'Checking…' : 'Use this runtime to see or change it on its machine.'}`);
			setting.addButton((button) =>
				button
					.setButtonText('Review')
					.setDisabled(!hook)
					.onClick(() => hook?.review(() => host.update())),
			);
			if (!hook) return;
			let drawn = true;
			void hook.status().then((line) => {
				if (!drawn) return;
				setting.setDesc(`${purpose} ${line ? line.text : 'Not connected to it yet.'}`);
				setting.descEl.toggleClass('mod-warning', line?.warning === true);
			});
			return () => {
				drawn = false;
			};
		},
	};
}

/**
 * Where the vault is on the host (issue #124): what the search said, with
 * "Search again", and "Use this path" for a path found or suggested, which
 * writes it into the field. Drawn again whenever the connection or a search
 * moves.
 */
export function remoteVaultDefinition(
	id: string,
	runtime: () => RuntimeConfig | undefined,
	host: RuntimesHost,
): SettingDefinitionRender {
	return {
		name: 'Vault on the host',
		aliases: ['remote vault', 'find vault', 'marker'],
		render: (setting) => {
			const vault = host.remoteVault;
			let pin: string | null = null;
			let searching = false;
			setting.addButton((button) =>
				button.setButtonText('Search again').onClick(() => {
					if (!vault || searching) return;
					searching = true;
					void vault.search(id).finally(() => {
						searching = false;
					});
				}),
			);
			let pinButton: ButtonComponent | null = null;
			setting.addButton((button) => {
				pinButton = button;
				button.setButtonText('Use this path').onClick(() => {
					if (vault && pin) void vault.pin(id, pin);
				});
			});
			const draw = (): void => {
				const current = runtime();
				if (!current) return;
				const state = vault?.state(current) ?? null;
				pin = pinnablePathOf(state);
				const line = state
					? vaultStateLine(state, current.host)
					: { text: 'Not searched yet: the search runs when the runtime connects.', warning: false };
				setting.setDesc(line.text);
				setting.descEl.toggleClass('mod-warning', line.warning);
				// Nothing to write while there is no path, or it is already the field's.
				pinButton?.setDisabled(pin === null || pin === current.remoteVaultPath.trim());
			};
			draw();
			const stopConnection = host.connection.onChange(draw);
			const stopWrites = host.onRuntimeWrite((changed) => {
				if (changed === id) draw();
			});
			return () => {
				stopConnection();
				stopWrites();
			};
		},
	};
}

/** Every problem the page can see, drawn again after each write to this runtime. */
function problemsDefinition(
	id: string,
	runtime: () => RuntimeConfig | undefined,
	host: RuntimesHost,
): SettingDefinitionRender {
	return {
		name: 'Problems',
		desc: 'What the runtime still lacks.',
		render: (setting) => {
			setting.setClass('herdr-runtime-problems');
			const draw = (): void => {
				const current = runtime();
				if (!current) return;
				const issues = problemsOf(current, host);
				setting.setDesc(issues.length > 0 ? issues.map(issueSentence).join(' ') : 'None.');
				setting.descEl.toggleClass('mod-warning', issues.length > 0);
			};
			draw();
			return host.onRuntimeWrite((changed) => {
				if (changed === id) draw();
			});
		},
	};
}

/**
 * What acts on the runtime. Obsidian draws a page in a list as a plain link,
 * with neither the list's delete button nor its drag handle (only the
 * keyboard's Delete and Alt+arrow reach it), and with no room for a button
 * of the plugin's: so the plug, the order and the bin are rows of the page.
 */
function actionDefinitions(
	settings: () => HerdrSettings,
	id: string,
	isActive: () => boolean,
	host: RuntimesHost,
): SettingDefinition<TabKey>[] {
	const use: SettingDefinitionAction = {
		get name(): string {
			return isActive() ? 'Reconnect' : 'Use this runtime';
		},
		get desc(): string {
			return isActive()
				? 'This is the active runtime. Connect to it again.'
				: 'Not active. Make this the active runtime and connect to it, as the agent list’s switcher does.';
		},
		action: () => {
			void host.activate(id).then(() => host.update());
		},
	};
	const order: SettingDefinitionRender = {
		name: 'Order',
		desc: 'Its place in the switcher and in the runtime list.',
		render: (setting) => {
			const ids = settings().runtimes.map((runtime) => runtime.id);
			const at = ids.indexOf(id);
			setting.setDesc(`Its place in the switcher and in the runtime list: ${at + 1} of ${ids.length}.`);
			setting.addExtraButton((button) =>
				button
					.setIcon('arrow-up')
					.setTooltip('Move up')
					.setDisabled(at <= 0)
					.onClick(() => void moveRuntime(settings(), ids, at, at - 1, host)),
			);
			setting.addExtraButton((button) =>
				button
					.setIcon('arrow-down')
					.setTooltip('Move down')
					.setDisabled(at < 0 || at >= ids.length - 1)
					.onClick(() => void moveRuntime(settings(), ids, at, at + 1, host)),
			);
		},
	};
	const remove: SettingDefinitionRender = {
		name: 'Remove runtime',
		get desc(): string {
			return settings().runtimes.length <= 1
				? 'The last runtime cannot be removed: the plugin always needs one to connect to.'
				: 'Asks first. Terminal tabs opened on it stop reconnecting, and its pinned agents are forgotten.';
		},
		render: (setting) => {
			setting.addButton((button) =>
				button
					.setButtonText('Remove')
					.setDestructive()
					.setDisabled(settings().runtimes.length <= 1)
					.onClick(() => void removeRuntimeAfterAsking(settings(), id, host, true)),
			);
		},
	};
	return [use, order, remove];
}

/** **Add runtime**: a herdr runtime over SSH with a fresh id, its page opened. */
export async function addRuntime(settings: HerdrSettings, host: RuntimesHost): Promise<void> {
	// A removed runtime's page may still be open under its id.
	const runtime = newRuntime('herdr', 'ssh', [...settings.runtimes.map((entry) => entry.id), ...host.removed.keys()]);
	settings.runtimes = [...settings.runtimes, runtime];
	await host.save();
	host.refreshRuntimes();
	host.update();
	host.openPage([RUNTIMES_PAGE, runtime.id]);
}

/**
 * Removes a runtime after asking, with its pins, and reconnects when it was
 * the active one. The last runtime stays: the plugin always needs one. From
 * the runtime's own page, goes back to the list where the build can, and
 * otherwise leaves the page saying it was removed.
 */
export async function removeRuntimeAfterAsking(
	settings: HerdrSettings,
	id: string,
	host: RuntimesHost,
	fromItsPage: boolean,
): Promise<void> {
	const runtime = runtimeById(settings, id);
	if (!runtime) return;
	if (settings.runtimes.length <= 1) {
		new Notice('Gjetr: the last runtime cannot be removed.');
		return;
	}
	const confirmed = await host.confirm({
		title: `Remove "${runtimeDisplayName(runtime)}"?`,
		body: 'Terminal tabs opened on it stop reconnecting, and its pinned agents are forgotten.',
		confirm: 'Remove runtime',
	});
	if (!confirmed) return;
	const name = runtimeDisplayName(runtime);
	const { removed, activeChanged } = removeRuntime(settings, id);
	if (!removed) return;
	const back = fromItsPage && host.canOpenPages;
	if (fromItsPage && !back) host.removed.set(id, name);
	if (activeChanged) await host.activate(settings.activeRuntime);
	else await host.save();
	host.refreshRuntimes();
	host.update();
	if (back) host.openPage([RUNTIMES_PAGE]);
}

/**
 * Moves the runtime drawn at `from` to `to`, in the order the list was drawn
 * in (`ids`). The switcher shows the new order. Runtimes the drawing did not
 * know keep their place after the others.
 */
export async function moveRuntime(
	settings: HerdrSettings,
	ids: readonly string[],
	from: number,
	to: number,
	host: RuntimesHost,
): Promise<void> {
	if (from === to || from < 0 || to < 0 || from >= ids.length || to >= ids.length) return;
	const order = [...ids];
	const [moved] = order.splice(from, 1);
	if (moved === undefined) return;
	order.splice(to, 0, moved);
	const byId = new Map(settings.runtimes.map((runtime) => [runtime.id, runtime]));
	const placed = order.flatMap((runtimeId) => byId.get(runtimeId) ?? []);
	const rest = settings.runtimes.filter((runtime) => !order.includes(runtime.id));
	settings.runtimes = [...placed, ...rest];
	await host.save();
	host.refreshRuntimes();
	host.update();
}
