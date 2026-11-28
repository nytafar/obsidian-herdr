/**
 * The native view of an agent on mobile (ADR-0012, ADR-0006): the desktop's
 * own native surface (`../native/surface.ts`), its session model, turn
 * renderer and prompt box, over the mobile connection instead of a runtime
 * kind.
 *
 * What a herdr-core runtime over SSH gives the desktop view, this gives it
 * from the relay: the session is the label the Claude session hook writes on
 * the terminal (`../hc/sessionWatcher.ts`), and the transcript is read on the
 * host with `file.read` over the same connection
 * (`../hc/transcriptSource.ts`), kicked by the terminal's events and polled
 * while the agent works. Rotation (`/clear`, `--resume`) is the label written
 * again, which the model follows. A reconnect after Obsidian was frozen in
 * the background is a new snapshot, which reads every open file again.
 *
 * The prompt box suggests as on desktop: `/` offers the host's commands and
 * skills (`../hc/commandCatalog.ts`, one `machine.exec` over this
 * connection), ranked by this device's own picks (`./device.ts`), and `@`
 * this vault's files, mentioned by the host's copy under the runtime's
 * remote vault path. The session bar's pickers drive the agent's own on its
 * screen (`../native/screenSettings.ts`), as desktop's herdr-core kind does.
 *
 * Left out: the prompt queue (a prompt typed while the agent works goes at
 * once, and Claude takes it in as a steer), and the table of contents.
 */
import { Notice, type App, type WorkspaceLeaf } from 'obsidian';
import type { HcScope } from '../hc/scope';
import { hcSessionWatcher, NATIVE_NO_LABEL_REASON } from '../hc/sessionWatcher';
import { HcTranscriptSource, type HcFileReader } from '../hc/transcriptSource';
import { LABEL_SEEN } from '../hc/model';
import type { HcTimers } from '../hc/client';
import { linkSourcePath } from '../native/noteLinks';
import type { KeySender, PromptSender } from '../native/promptSender';
import { gatePromptSender } from '../native/paneGate';
import { hcAgentStatus, hcKeySender, hcPromptSender, hcScreenAccess } from '../hc/actions';
import { agentFormat, type AgentFormat } from '../agents/format';
import { defaultAgentFormat } from '../agents/catalog';
import { builtinCatalog } from '../agents/claude/commands';
import { HcCommandCatalog } from '../hc/commandCatalog';
import type { CommandCatalogSource } from '../native/commandCatalog';
import { PromptSuggest, type PromptSuggestOptions } from '../native/promptSuggest';
import type { PromptInputAttachment } from '../native/promptBox';
import { screenSettingsSender } from '../native/screenSettings';
import type { SessionSettingsSender } from '../native/sessionSettings';
import { deviceCommandUsage, saveDeviceCommandUsed } from './device';
import { ScreenAnswerer } from '../native/screenAnswer';
import { ScreenAnswerers, type ScreenAnswering } from '../native/screenAnswerers';
import { deliveringSender, promptTexts, type DeliveryClient } from './promptDelivery';
import { SessionModelRegistry, type SessionModels } from '../native/sessionModel';
import type { SessionWatcher } from '../native/sessionWatcher';
import { NativePaneSurface, type ReadingPosition } from '../native/surface';
import { normalizeToolGroupPresentation } from '../native/toolCalls';
import type { MobileConnection } from './connection';
import type { ConversationMoves, SessionSurface, SessionSurfaceContext, SessionSurfaceFactory } from './sessionView';
import { tabConnectionStatus, type TabConnectionStatus } from './connectionStatus';
import { addSwitchButton } from './surfaceSwitch';

/** Timers on the window: this is view code, with no Node behind it. */
const WINDOW_TIMERS: HcTimers = {
	set: (callback, ms) => window.setTimeout(callback, ms),
	clear: (handle) => window.clearTimeout(handle as number),
};

/** What every native tab on one connection shares: one watcher, one source, one model per pane. */
export interface ConnectionNative {
	watcher: SessionWatcher;
	models: SessionModels;
}

/** The parts of a connection the native view reads. */
export interface NativeConnection {
	client: HcFileReader;
	scope: HcScope;
}

/**
 * The watcher, the transcript source and the session models over one
 * connection. `home` is empty: a session is only ever read from the path its
 * label names, and this device has no home folder the host would know.
 */
export function connectionNative(connection: NativeConnection, timers: HcTimers = WINDOW_TIMERS): ConnectionNative {
	const { client, scope } = connection;
	const watcher = hcSessionWatcher(scope, {
		writeSeen: (address, turn) =>
			client.request('terminal.label', { terminal: address, labels: { [LABEL_SEEN]: String(turn) } }),
	});
	const source = new HcTranscriptSource({ request: (method, params) => client.request(method, params) }, scope, {
		timers,
	});
	const models = new SessionModelRegistry({
		watcher: () => watcher,
		source: () => source,
		home: '',
		subagentTimers: timers,
	});
	return { watcher, models };
}

/**
 * Per connection, so two tabs on one agent read its transcript once, and a
 * prompt one of them lost in flight is known to the other.
 */
const shared = new WeakMap<MobileConnection, { native: ConnectionNative; senders: ConnectionSenders }>();

function sharedOf(connection: MobileConnection): { native: ConnectionNative; senders: ConnectionSenders } {
	let entry = shared.get(connection);
	if (!entry) {
		const native = connectionNative(connection);
		entry = { native, senders: connectionSenders(() => connection.client, native, connection.runtime.id) };
		shared.set(connection, entry);
	}
	return entry;
}

/** Why the agent cannot be shown here, in words for this device; null when it can. */
export function unavailableText(reason: string): string {
	if (reason === NATIVE_NO_LABEL_REASON) {
		return 'This Claude has not labelled its terminal with its session, so its conversation cannot be found. Install the Claude session hook on the host from Gjetr on a desktop (Install or remove the Claude session hook), then start or resume the agent.';
	}
	return `The native view cannot show this agent: ${reason}.`;
}

/** How the native view reaches the agent over the connection's client. */
export interface ConnectionSenders {
	sender: PromptSender;
	keySender: KeySender;
	/** Reading and answering a pane's dialog on its screen (ADR-0009), per pane. */
	screen: (paneId: string) => ScreenAnswering | null;
	/**
	 * The `/` catalogue of an agent on the host, as desktop's herdr-core kind
	 * reads it over SSH: Claude's commands and skills in one `machine.exec`,
	 * another agent's built-ins. While the connection is down it offers the
	 * built-ins and remembers nothing, so a drop does not hide the host's
	 * commands for the catalogue's TTL.
	 */
	catalog: (agent: string) => CommandCatalogSource;
	/** The session bar's pickers for the pane's agent (#169, #170); null when its format reads none. */
	sessionSettings: (paneId: string) => SessionSettingsSender | null;
}

/** Why Stop pressed nothing: the turn had ended, or the agent waits on a dialog Esc would answer. */
export function notWorkingReason(state: string | null): string {
	return `Claude is ${state ?? 'not reporting its status'} now, not working, so nothing was pressed`;
}

/**
 * The senders over one connection's client, as the desktop's herdr-core kind
 * and pane context build them: `terminal.send` behind the pane gate, keys
 * with `terminal.keys`, the screen with `terminal.read`. Two things a phone
 * adds:
 *
 * - A prompt lost as the connection dropped is never typed twice
 *   (`./promptDelivery.ts`).
 * - **Stop** presses Esc, Claude's own interrupt key, as the `claude` kind's
 *   terminal does. Only after the core says the agent is `working`: on a
 *   dialog Esc is an answer (it denies a permission), and the status the
 *   view last heard may be a moment old.
 */
export function connectionSenders(
	client: () => DeliveryClient | null,
	native: ConnectionNative,
	endpointId: string,
	answerers: ScreenAnswerers = new ScreenAnswerers(),
): ConnectionSenders {
	const texts = (paneId: string): string[] => {
		const handle = native.models.acquire(endpointId, paneId);
		try {
			return promptTexts(handle.model.state);
		} finally {
			handle.release();
		}
	};
	const keySender = hcKeySender(client);
	const status = hcAgentStatus(client);
	const delivering = deliveringSender({ client, inner: (inner) => hcPromptSender(inner), texts });
	delivering.interrupt = async (paneId) => {
		const state = await status(paneId);
		if (state !== 'working') throw new Error(notWorkingReason(state));
		await keySender.sendKeys(paneId, ['Escape']);
	};
	const access = hcScreenAccess(client);
	const glance = (paneId: string) => native.watcher.glance?.(paneId) ?? null;
	// The agent the core sees running in the pane, or the default agent's.
	const formatOf = (paneId: string): AgentFormat | null => {
		const running = glance(paneId)?.agent ?? undefined;
		return running ? agentFormat(running) : defaultAgentFormat();
	};
	const remoteCatalog = new HcCommandCatalog({
		request: <T,>(method: string, params: unknown): Promise<T> => {
			const current = client();
			return current ? current.request<T>(method, params) : Promise.reject(new Error('not connected'));
		},
	});
	const claudeCatalog: CommandCatalogSource = {
		catalog: (cwd) => (client()?.state === 'connected' ? remoteCatalog.catalog(cwd) : builtinCatalog()),
	};
	// One per agent format, so a pane's change is locked across redraws.
	const settings = new Map<string, SessionSettingsSender>();
	return {
		sender: gatePromptSender(delivering, () => client()),
		keySender,
		catalog: (agent) =>
			agent === 'claude' ? claudeCatalog : { catalog: () => agentFormat(agent)?.commands.builtin() ?? [] },
		// As desktop's herdr-core kind builds them: the prompt ungated, since the
		// driver holds the pane in the gate itself for the whole change.
		sessionSettings: (paneId) => {
			const format = formatOf(paneId);
			const reader = format?.screenSettings;
			if (!format || !reader) return null;
			let sender = settings.get(format.agent);
			if (!sender) {
				sender = screenSettingsSender({
					screen: access,
					prompt: hcPromptSender(client),
					reader,
					status,
					owner: () => client(),
					...(format.models ? { models: format.models } : {}),
					...(format.modeLabels ? { modeLabels: format.modeLabels } : {}),
				});
				settings.set(format.agent, sender);
			}
			return sender;
		},
		// One driver per agent format, shared by every tab on this connection,
		// so a pane has one answer in flight at a time (ADR-0009 §5).
		screen: (paneId) => {
			const format = formatOf(paneId);
			const parse = format?.screenDialog;
			if (!format || !parse) return null;
			const trustKey = `${endpointId}\n${paneId}`;
			return {
				answerer: answerers.answerer(
					`${endpointId}\nherdr-core\n${format.agent}`,
					() => new ScreenAnswerer({ screen: access, parse }),
				),
				screen: access,
				parse,
				statusMessage: () => glance(paneId)?.blockMessage ?? null,
				cwd: () => glance(paneId)?.cwd ?? '',
				claimTrust: () => answerers.claimTrust(trustKey),
				releaseTrust: () => answerers.releaseTrust(trustKey),
			};
		},
	};
}

/** What {@link MobileNativeSurface} is built from; the context, narrowed, so a test builds one. */
export interface MobileNativeOptions {
	app: App;
	paneId: string;
	/** The runtime the agent is on, which is what a session model is keyed by beside the pane. */
	endpointId: string;
	native: ConnectionNative;
	/** The vault's root on the host, which the agent's paths are under. */
	remoteVaultPath: () => string;
	/** The agent's folder on the host, for links relative to it. */
	cwd: () => string;
	sender: PromptSender;
	keySender: KeySender;
	/** The waiting card's answers on the screen (ADR-0009); left out, the card only describes the block. */
	screen?: () => ScreenAnswering | null;
	/** What the prompt box's `/` and `@` suggest reads; left out, the box suggests nothing. */
	prompt?: Omit<PromptSuggestOptions, 'app'>;
	/** The session bar's pickers; left out, the bar only reads. */
	sessionSettings?: () => SessionSettingsSender | null;
	/** Shows the terminal in this tab instead. */
	showTerminal: () => void;
	/**
	 * Puts a switch to the terminal in the prompt box's strip, beside Send,
	 * within thumb reach; left out, the header's switch is the only one.
	 */
	bottomSwitch?: boolean;
	leaf: () => WorkspaceLeaf | null;
	notify?: (message: string) => void;
	/** Whether a person is in front of the tab, for sharing `herdr.seen`; left out, it is never shared. */
	presence?: Presence;
	/** The connection while it is not up, for the strip over the view; left out, no strip. */
	connection?: {
		status(): TabConnectionStatus | null;
		/** Calls back when the status may have changed; returns the release. */
		onChange(listener: () => void): () => void;
		/** Dials again now, for the strip's button. */
		reconnect(): void;
	};
}

/**
 * Whether a person is in front of a view (herdr-app's "looking",
 * `docs/labels.md`), and when that may have changed. On a phone that is the
 * app in front and the tab drawn: a tab behind another one has no box.
 */
export interface Presence {
	looking(container: HTMLElement): boolean;
	/** Calls `changed` whenever {@link looking} may answer otherwise; returns the release. */
	watch(container: HTMLElement, changed: () => void): () => void;
}

/** The document's visibility and the container's box, as the terminal surface reads them. */
export const DOCUMENT_PRESENCE: Presence = {
	looking: (container) =>
		container.ownerDocument.visibilityState === 'visible' &&
		(container.clientWidth > 0 || container.clientHeight > 0),
	watch: (container, changed) => {
		const doc = container.ownerDocument;
		doc.addEventListener('visibilitychange', changed);
		const observer = new ResizeObserver(() => changed());
		observer.observe(container);
		return () => {
			doc.removeEventListener('visibilitychange', changed);
			observer.disconnect();
		};
	},
};

/**
 * The native view of one agent, or why it cannot be shown. It follows the
 * terminal's availability as hc reports it: a Claude that labels its
 * terminal brings the view, one that exits or hands the terminal to another
 * program takes it away again, and the tab says why.
 */
export class MobileNativeSurface implements SessionSurface {
	private container: HTMLElement | null = null;
	private surface: NativePaneSurface | null = null;
	private messageEl: HTMLElement | null = null;
	/** A reading position given before the view was up; null for none. */
	private pendingPosition: ReadingPosition | null = null;
	/** Takes the strip's switch out again; null while there is none. */
	private switchOff: (() => void) | null = null;
	/** The connection strip over the view (`./connectionStatus.ts`); empty while connected. */
	private statusEl: HTMLElement | null = null;
	/** What the strip shows, so it is redrawn only when that changes. */
	private shownStatus = '';
	private offs: (() => void)[] = [];
	/** What the watcher was last told about this tab. */
	private looking = false;

	constructor(private readonly options: MobileNativeOptions) {}

	mount(container: HTMLElement): void {
		this.container = container;
		const link = this.options.connection;
		if (link) {
			// First in the surface, over the view or the message.
			this.statusEl = container.createDiv({ cls: ['herdr-mobile-terminal-status', 'herdr-mobile-native-status'] });
			this.offs.push(link.onChange(() => this.drawStatus()));
			this.drawStatus();
		}
		const { watcher } = this.options.native;
		const mine = (paneId: string): void => {
			if (paneId === this.options.paneId) this.update();
		};
		this.offs.push(watcher.onAvailability?.(mine) ?? (() => undefined), watcher.onMembership(mine));
		const presence = this.options.presence;
		if (presence && watcher.looking) {
			// Seen as on desktop: the core's `herdr.seen` label is raised to the
			// turn while the tab is in front, which turns a done row idle everywhere.
			const look = (): void => this.look(presence.looking(container));
			this.offs.push(presence.watch(container, look));
			look();
		}
		this.update();
	}

	unmount(): void {
		for (const off of this.offs) off();
		this.offs = [];
		this.look(false);
		this.showMessage(null);
		this.detachSurface();
		this.statusEl?.remove();
		this.statusEl = null;
		this.shownStatus = '';
		this.container = null;
	}

	/** The connection strip, drawn again only when what it says changed. */
	private drawStatus(): void {
		const el = this.statusEl;
		const link = this.options.connection;
		if (!el || !link) return;
		const status = link.status();
		const key = status ? `${status.text}\n${status.detail ?? ''}\n${status.reconnect}` : '';
		if (key === this.shownStatus) return;
		this.shownStatus = key;
		el.empty();
		if (!status) return;
		const text = el.createDiv({ cls: 'herdr-mobile-terminal-status-text', text: status.text });
		if (status.detail) text.createDiv({ cls: 'herdr-mobile-terminal-status-detail', text: status.detail });
		if (status.reconnect) {
			const button = el.createEl('button', { cls: 'herdr-mobile-terminal-reconnect', text: 'Reconnect' });
			button.addEventListener('click', () => link.reconnect());
		}
	}

	/** Tells the watcher whether this tab is looked at, once per change. */
	private look(looking: boolean): void {
		if (this.looking === looking) return;
		this.looking = looking;
		this.options.native.watcher.looking?.(this.options.paneId, this, looking);
	}

	/** Where the reader is in the conversation; null while it follows the end. */
	readingPosition(): ReadingPosition | null {
		return this.surface ? this.surface.readingPosition() : this.pendingPosition;
	}

	/** Goes back to where the reader was, once the conversation is drawn. */
	restoreReadingPosition(position: ReadingPosition): void {
		if (this.surface) this.surface.restoreReadingPosition(position);
		else this.pendingPosition = position;
	}

	/** Find, the turns and the prompt box, while the view is up (desktop #145). */
	conversation(): ConversationMoves | null {
		const surface = this.surface;
		if (!surface) return null;
		return {
			find: () => surface.findInConversation(),
			stepTurn: (direction) => surface.stepTurn(direction),
			focusPrompt: () => surface.focusPrompt(),
			canFocusPrompt: () => surface.canFocusPrompt(),
		};
	}

	/** Whether the native view is up now, rather than a message; for tests. */
	get showing(): boolean {
		return this.surface !== null;
	}

	private update(): void {
		const container = this.container;
		if (!container) return;
		const reason = this.options.native.watcher.unavailable?.(this.options.paneId) ?? null;
		if (reason) {
			this.detachSurface();
			this.showMessage(unavailableText(reason));
			return;
		}
		this.showMessage(null);
		if (!this.surface) this.attachSurface(container);
	}

	private attachSurface(container: HTMLElement): void {
		const { options } = this;
		const surface = new NativePaneSurface({
			app: options.app,
			identity: { paneId: options.paneId, endpointId: options.endpointId, mode: 'control' },
			// The desktop's strip under the view; a phone has no room for it.
			onStatus: () => undefined,
			models: options.native.models,
			sender: options.sender,
			keySender: options.keySender,
			...(options.screen ? { screen: options.screen } : {}),
			...(options.sessionSettings ? { sessionSettings: options.sessionSettings } : {}),
			...(options.prompt ? { onPromptInput: (inputEl: HTMLTextAreaElement) => this.suggest(inputEl) } : {}),
			openInTerminal: () => options.showTerminal(),
			// Nothing is answered unasked from a device that keeps no settings.
			autoTrustFolders: () => false,
			presentation: () => normalizeToolGroupPresentation(undefined),
			vaultPath: () => options.remoteVaultPath(),
			linkSourcePath: () => linkSourcePath(options.cwd(), options.remoteVaultPath()),
			leaf: options.leaf,
			notify: (message) => (options.notify ? options.notify(message) : new Notice(message)),
		});
		this.surface = surface;
		void surface.attach(container);
		if (this.pendingPosition) surface.restoreReadingPosition(this.pendingPosition);
		this.pendingPosition = null;
		// The box is built by the time `attach` first yields: nothing in it
		// waits before the prompt box is mounted.
		const controls = options.bottomSwitch ? container.querySelector<HTMLElement>('.herdr-native-prompt-controls') : null;
		if (controls) {
			// Before Stop and Send, which stay at the strip's end.
			this.switchOff = addSwitchButton(
				controls,
				'terminal',
				() => options.showTerminal(),
				['clickable-icon', 'herdr-mobile-switch-bottom'],
				true,
			);
		}
	}

	/**
	 * The `/` and `@` popover on the prompt box, as the desktop tab attaches
	 * it: closed with the box, and asked whether it owns the enter (#103).
	 */
	private suggest(inputEl: HTMLTextAreaElement): PromptInputAttachment {
		const prompt = this.options.prompt;
		if (!prompt) return;
		const suggest = new PromptSuggest(inputEl, { app: this.options.app, ...prompt });
		return { close: () => suggest.close(), isShowing: () => suggest.isShowing() };
	}

	private detachSurface(): void {
		this.switchOff?.();
		this.switchOff = null;
		const surface = this.surface;
		this.surface = null;
		if (surface) void surface.detach();
	}

	private showMessage(text: string | null): void {
		this.messageEl?.remove();
		this.messageEl = null;
		if (text === null || !this.container) return;
		const el = this.container.createDiv({ cls: ['herdr-mobile-session-empty', 'herdr-mobile-native-unavailable'] });
		el.createDiv({ text });
		const button = el.createEl('button', { cls: 'herdr-mobile-native-terminal', text: 'Show terminal' });
		button.addEventListener('click', () => this.options.showTerminal());
		this.messageEl = el;
	}
}

/**
 * What the prompt box suggests from for one pane, as desktop's pane context
 * gives it (`../views/paneContext.ts`, `promptSource`): the host's catalogue,
 * the pane's cwd on the host, and the host's copy of a mentioned file.
 *
 * Two things differ. The use counts are this device's (`./device.ts`), since
 * mobile never writes `data.json`. And with no remote vault path (the
 * runtime built from the relay address alone) a mention is the file's
 * vault-relative path, which is right for an agent started at the vault's
 * root on the host, the case that runtime's space-by-vault-name scope is for.
 */
export function mobilePromptSource(options: {
	app: App;
	paneId: string;
	native: ConnectionNative;
	senders: Pick<ConnectionSenders, 'catalog'>;
	cwd: () => string;
	remoteVaultPath: () => string;
}): Omit<PromptSuggestOptions, 'app'> {
	const { app, paneId, native, senders } = options;
	return {
		cwd: options.cwd,
		catalog: (agent) => senders.catalog(agent),
		format: () => {
			const agent = native.watcher.glance?.(paneId)?.agent;
			return agent ? agentFormat(agent) : undefined;
		},
		paneId: () => paneId,
		usage: () => deviceCommandUsage(app),
		onCommandUsed: (name) => saveDeviceCommandUsed(app, name),
		vaultPath: options.remoteVaultPath,
	};
}

export const createNativeSurface: SessionSurfaceFactory = (context: SessionSurfaceContext) => {
	const { connection, owner } = context;
	const leaf = (owner as { leaf?: WorkspaceLeaf }).leaf ?? null;
	const { native, senders } = sharedOf(connection);
	const remoteVaultPath = (): string => connection.runtime.remoteVaultPath;
	const cwd = (): string => connection.scope.get(context.paneId)?.cwd ?? '';
	return new MobileNativeSurface({
		app: context.app,
		paneId: context.paneId,
		endpointId: connection.runtime.id,
		native,
		remoteVaultPath,
		cwd,
		sender: senders.sender,
		keySender: senders.keySender,
		screen: () => senders.screen(context.paneId),
		sessionSettings: () => senders.sessionSettings(context.paneId),
		prompt: mobilePromptSource({ app: context.app, paneId: context.paneId, native, senders, cwd, remoteVaultPath }),
		// The tab's own switch, as the header button does it.
		showTerminal: () => {
			if (context.switchSurface) {
				context.switchSurface();
				return;
			}
			if (!leaf) return;
			const state = leaf.getViewState();
			void leaf.setViewState({ ...state, state: { ...(state.state ?? {}), surface: 'terminal' } });
		},
		bottomSwitch: context.switchSurface !== undefined,
		leaf: () => leaf,
		presence: DOCUMENT_PRESENCE,
		...(context.onChange
			? {
					connection: {
						status: () =>
							tabConnectionStatus({
								state: connection.state,
								error: connection.error,
								connectedOnce: connection.connectedOnce,
							}),
						onChange: context.onChange,
						reconnect: () => connection.resumed(),
					},
				}
			: {}),
	});
};
