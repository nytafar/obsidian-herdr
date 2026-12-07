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
 * A prompt typed while the agent works is queued as on desktop
 * (`../native/promptQueue.ts`), one queue per pane on the connection, sent
 * through the same delivering sender, so a row in flight when the socket
 * dropped fails rather than going twice. The rows are kept on this device
 * (`./queueStore.ts`) across Obsidian being ended in the background.
 *
 * The table of contents is a modal (`./tocModal.ts`), from the tab's menu,
 * and a sidebar (`./tocPane.ts`).
 * The prompt box has an attach button for the device's image picker, and a
 * photo is scaled to 2048 px a side and encoded again before it goes
 * (`../native/imageScale.ts`), as pasted images go: `terminal.put`.
 *
 * A controlled Claude agent (ADR-0021) is driven here as on desktop: the same
 * controller (`../hc/controlledAgents.ts`) attaches over the connection's
 * terminal link, the relay socket its terminal tabs share (ADR-0020), so its
 * prompts, Stop, cards, pickers and context breakdown go by protocol, and
 * nothing is ever typed into its terminal (`../hc/controlledSenders.ts`).
 * Its transcript is read from the path the hook's label names, as every
 * agent's is here.
 */
import {
	MOBILE_PROMPT_STYLES,
	appStore,
	phoneOverride,
	setPhoneOverride,
	type MobilePromptStyle,
	type PhoneSettings,
} from './phoneSettings';
import { Notice, type App, type Menu, type WorkspaceLeaf } from 'obsidian';
import {
	DEFAULT_CONTEXT_READOUT,
	resolveContextReadout,
	type ComposerLook,
	type ContextReadoutSetting,
} from '../native/composerLook';
import { TocModal, type MobileTocOptions } from './tocModal';
import { canvasCodec, fitImage } from '../native/imageScale';
import type { HcScope } from '../hc/scope';
import { hcSessionWatcher, NATIVE_NO_LABEL_REASON } from '../hc/sessionWatcher';
import { HcTranscriptSource, type HcFileReader } from '../hc/transcriptSource';
import { HcTranscriptCache } from '../hc/transcriptCache';
import { LABEL_SEEN } from '../hc/model';
import type { HcClient, HcTimers } from '../hc/client';
import { clearTimer, setTimer } from '../hostTimers';
import { linkSourcePath } from '../native/noteLinks';
import type { KeySender, PromptSender } from '../native/promptSender';
import { onPaneGateChange } from '../native/paneGate';
import { PromptQueues, type PromptQueueSource, type QueueStore, type QueueTimers } from '../native/promptQueue';
import { NO_CONNECTION_MESSAGE, PromptHeldBack } from '../native/promptSender';
import { deviceQueueStore } from './queueStore';
import { HC_WIRE } from '../hc/wire';
import { multiplexerControls } from '../native/agentControls';
import { controlledClient, controlledTranscriptExists, HcControlledAgents } from '../hc/controlledAgents';
import { controlledSessionWatcher } from '../hc/controlledWatcher';
import { ControlledTranscripts } from '../hc/controlledTranscript';
import { controlledGuard, controlledPromptSender, type ControlledRouting } from '../hc/controlledSenders';
import type { HcTerminalLink } from '../hc/terminalLink';
import type { HcManagedAgents } from '../hc/managedAgents';
import { managedSessionWatcher } from '../hc/managedWatcher';
import {
	managedCommandCatalog,
	managedGuard,
	managedPromptSender,
	managedResponder,
	managedSessionSettings,
	managedSettingsControls,
} from '../hc/managedSenders';
import type { ControlledAccess } from '../hc/controlled';
import {
	protocolContextUsage,
	protocolPromptSender,
	protocolResponder,
	protocolSessionSettings,
} from '../claude/nativeSenders';
import type { WaitingResponder } from '../native/pendingRequest';
import type { ContextUsageReader } from '../native/contextBreakdown';
import type { PromptClient } from '../native/promptSender';
import { agentFormat, type AgentFormat } from '../agents/format';
import { runningFormat } from '../agents/catalog';
import { builtinCatalog } from '../agents/claude/commands';
import { HcCommandCatalog } from '../hc/commandCatalog';
import type { CommandCatalogSource } from '../native/commandCatalog';
import { attachPromptSuggest, type PromptSuggestOptions } from '../native/promptSuggest';
import type { PromptDraft, PromptInputAttachment } from '../native/promptBox';
import type { SessionSettingsSender } from '../native/sessionSettings';
import { deviceCommandUsage, saveDeviceCommandUsed } from './device';
import { ScreenAnswerers, type ScreenAnswering } from '../native/screenAnswerers';
import { deliveringSender, promptTexts, type DeliveryClient } from './promptDelivery';
import {
	SessionModelRegistry,
	type SessionHandleOf,
	type SessionModels,
	type SessionModelView,
} from '../native/sessionModel';
import type { SessionWatcher } from '../native/sessionWatcher';
import { NativePaneSurface, type ReadingPosition } from '../native/surface';
import { normalizeToolGroupPresentation } from '../native/toolCalls';
import type { MobileConnection } from './connection';
import type { ConversationMoves, SessionSurface, SessionSurfaceContext, SessionSurfaceFactory } from './sessionView';
import { openInTerminalHere } from './managedTerminal';
import { tabConnectionStatus, type TabConnectionStatus } from './connectionStatus';
import { seededWatcher, type PhoneMemory, type SessionSeeds } from './phoneMemory';
import type { TabSession } from './tabMemory';

/** Timers on the window: this is view code, with no Node behind it. */
const WINDOW_TIMERS: HcTimers = {
	set: (callback, ms) => window.setTimeout(callback, ms),
	clear: (handle) => window.clearTimeout(handle as number),
};

/** The host's timers (the window's on a phone), for a surface not given its own. */
const HOST_TIMERS: HcTimers = {
	set: (callback, ms) => setTimer(callback, ms),
	clear: (handle) => clearTimer(handle as ReturnType<typeof setTimer>),
};

/**
 * The newest lines of the transcripts read on this device, by runtime, kept
 * across connections: a reconnect after the app was in the background paints
 * an agent at once. In memory; the plugin keeps a copy across an app kill
 * (`./tailStore.ts`) when the phone's setting allows.
 */
export const DEVICE_TRANSCRIPTS = new HcTranscriptCache();

/**
 * Whether what a pane's native view shows is last time's, not yet
 * confirmed by the host: the session remembered from before the scope
 * resolved, or kept turns its tail has not checked against the file yet.
 */
export interface NativeFreshness {
	stale(paneId: string): boolean;
	/** Whether the pane's session is the one remembered, the scope not having resolved yet. */
	fromMemory(paneId: string): boolean;
	/** Calls `listener` whenever {@link stale} may answer otherwise; returns the release. */
	onChange(listener: () => void): () => void;
}

/** What every native tab on one connection shares: one watcher, one source, one model per pane. */
export interface ConnectionNative {
	watcher: SessionWatcher;
	models: SessionModels;
	/** Present on a connection built with remembered sessions or a shared cache. */
	freshness?: NativeFreshness;
	/** The controlled Claude agents (ADR-0021) attached over the connection's terminal link; absent without one. */
	controlled?: HcControlledAgents;
	/** The connection's managed Codex agents (spec 0.12.0, §13.3); absent on a connection without them. */
	managed?: HcManagedAgents;
}

/** The parts of a connection the native view reads. */
export interface NativeConnection {
	client: HcFileReader;
	scope: HcScope;
	/**
	 * The terminal link a controlled agent's channel goes on (ADR-0020: on a
	 * phone, one relay socket for the terminal tabs); absent, no agent is
	 * attached to, and a controlled one is shown but never typed into.
	 */
	link?: () => HcTerminalLink | null;
	/**
	 * The connection's managed Codex agents (spec 0.12.0, §13.3): their panes
	 * read their thread from the App Server, as on desktop. Absent, a managed
	 * agent is its terminal.
	 */
	managed?: HcManagedAgents | null;
}

/** The phone's timers as a controlled agent's process takes them. */
function claudeTimers(timers: HcTimers) {
	return {
		setTimeout: (callback: () => void, ms: number): unknown => timers.set(callback, ms),
		clearTimeout: (handle: unknown): void => timers.clear(handle),
	};
}

/**
 * The watcher, the transcript source and the session models over one
 * connection. `home` is empty: a session is only ever read from the path its
 * label names, and this device has no home folder the host would know.
 */
export function connectionNative(
	connection: NativeConnection,
	timers: HcTimers = WINDOW_TIMERS,
	cacheKey?: string,
	memory: { cache?: HcTranscriptCache; seeds?: SessionSeeds } = {},
): ConnectionNative {
	const { client, scope } = connection;
	const base = hcSessionWatcher(scope, {
		writeSeen: (address, turn) =>
			client.request('terminal.label', { terminal: address, labels: { [LABEL_SEEN]: String(turn) } }),
	});
	// The link is made on first use: a phone with no controlled agent dials nothing for it.
	const link = connection.link?.() ?? null;
	const controlled = link
		? new HcControlledAgents({
				link,
				terminal: (address) => scope.terminal(address),
				onTerminals: (listener) => scope.onIngested((address) => listener(address)),
				timers: claudeTimers(timers),
				writeLabels: (address, labels) => client.request('terminal.label', { terminal: address, labels }),
				// No hook labels a controlled terminal on a POSIX host: its machine says where the transcript is.
				transcripts: new ControlledTranscripts(<T,>(method: string, params: unknown) => client.request<T>(method, params)),
			})
		: null;
	// This device has no home a transcript is under: the hook's label names one, or the host does.
	const laid = controlled ? controlledSessionWatcher(base, scope, controlled, { localTranscripts: false }) : base;
	// Managed Codex panes read their thread (spec 0.12.0, §6.4), as on desktop.
	const managed = connection.managed ?? null;
	const live = managed ? managedSessionWatcher(laid, scope, managed) : laid;
	// Before the scope resolves, the panes this phone remembers answer from memory.
	const seeds = memory.seeds;
	const seeded = seeds ? seededWatcher(live, scope, seeds) : null;
	const watcher: SessionWatcher = seeded ?? live;
	const source = new HcTranscriptSource({ request: (method, params) => client.request(method, params) }, scope, {
		timers,
		...(cacheKey === undefined ? {} : { cache: memory.cache ?? DEVICE_TRANSCRIPTS, cacheKey }),
	});
	const models = new SessionModelRegistry({
		watcher: () => watcher,
		source: () => source,
		home: '',
		...(managed ? { threads: () => managed } : {}),
		subagentTimers: timers,
		// A switch to the terminal and back, or a look at a note, reads nothing again.
		timers,
	});
	const freshness: NativeFreshness = {
		fromMemory: (paneId) => seeded?.seeded(paneId) === true,
		stale: (paneId) => {
			if (seeded?.seeded(paneId)) return true;
			const path = watcher.snapshot(paneId)?.transcriptPath;
			return path !== undefined && source.unconfirmed(path);
		},
		onChange: (listener) => {
			const offs = [source.onConfirmed(() => listener()), scope.onIngested(() => listener())];
			if (seeds) offs.push(seeds.onReady(listener), scope.on('workspaceResolved', () => listener()), scope.on('added', () => listener()));
			return () => {
				for (const off of offs) off();
			};
		},
	};
	return { watcher, models, freshness, ...(controlled ? { controlled } : {}), ...(managed ? { managed } : {}) };
}

/**
 * Per connection, so two tabs on one agent read its transcript once, and a
 * prompt one of them lost in flight is known to the other.
 */
const shared = new WeakMap<MobileConnection, SharedNative>();

/** What every native tab on one connection shares. */
interface SharedNative {
	native: ConnectionNative;
	senders: ConnectionSenders;
	queues: PromptQueues;
}

function sharedOf(connection: MobileConnection, app: App, memory?: PhoneMemory): SharedNative {
	let entry = shared.get(connection);
	if (!entry) {
		const native = connectionNative(
			{
				client: connection.client,
				scope: connection.scope,
				link: () => connection.transport().link ?? null,
				managed: connection.managed,
			},
			WINDOW_TIMERS,
			connection.runtime.id,
			memory ? { cache: memory.transcripts, seeds: memory.seeds(connection.hostId) } : {},
		);
		const senders = connectionSenders(() => connection.client, native, connection.runtime.id);
		const queues = connectionQueues({
			native,
			sender: senders.sender,
			client: connection.client,
			store: deviceQueueStore(app, connection.hostId),
		});
		entry = { native, senders, queues };
		shared.set(connection, entry);
		// A managed Codex agent's row moved (spec 0.12.0, §7 rule 8): its queued prompts follow, by binding.
		const offMoved = native.managed?.onMoved((from, to) => queues.move(connection.runtime.id, from, to));
		// Its holds and its timers go with the connection; its rows stay on the device.
		// Its controlled agents are let go of, never stopped.
		connection.onDispose(() => {
			offMoved?.();
			queues.dispose();
			native.controlled?.dispose();
		});
	}
	return entry;
}

/**
 * What the phone's row actions read of a connection's controlled agents
 * (ADR-0021): the switch's session and mode, and Stop, which interrupts
 * before the kill. The agents a native tab attached when there are any;
 * else Stop attaches for itself, once, over the connection's terminal link.
 */
export function controlledAccessFor(connection: MobileConnection): ControlledAccess | null {
	const agents = shared.get(connection)?.native.controlled;
	if (agents) return agents.access();
	return {
		session: () => null,
		mode: () => null,
		// The same check a native tab's agents make: a session with no transcript yet is started, not resumed.
		transcriptExists: (address, session) =>
			controlledTranscriptExists(
				connection.scope.terminal(address),
				session,
				new ControlledTranscripts(<T,>(method: string, params: unknown) => connection.client.request<T>(method, params)),
			),
		stop: async (address) => {
			const link = connection.transport().link;
			if (!link) return false;
			const once = new HcControlledAgents({
				link,
				terminal: (terminal) => connection.scope.terminal(terminal),
				timers: claudeTimers(WINDOW_TIMERS),
			});
			try {
				return await once.access().stop(address);
			} finally {
				once.dispose();
			}
		},
	};
}

/**
 * The prompt queues of one connection, as desktop's (#159), with two things
 * a phone adds: the rows are kept in `store`, and a row is held back, not
 * failed, while the client is not connected, and tried again the moment it
 * is. A row that went out on a live connection and lost it on the way fails
 * with the delivering sender's `MAYBE_SENT`, and waits for the user.
 */
export function connectionQueues(options: {
	native: ConnectionNative;
	sender: PromptSender;
	client: Pick<HcClient, 'state' | 'on'>;
	store?: QueueStore;
	timers?: QueueTimers;
	notify?: (message: string) => void;
}): PromptQueues {
	const { client, sender } = options;
	const held: PromptSender = {
		...sender,
		send: (paneId, text, images, sendOptions) => {
			if (sendOptions?.held && client.state !== 'connected') {
				return Promise.reject(new PromptHeldBack(NO_CONNECTION_MESSAGE));
			}
			return sender.send(paneId, text, images, sendOptions);
		},
	};
	return new PromptQueues({
		models: options.native.models,
		sender: () => held,
		...(options.store ? { store: options.store } : {}),
		...(options.timers ? { timers: options.timers } : {}),
		notify: options.notify ?? ((message) => new Notice(message)),
		gateChanges: (listener) => {
			const offGate = onPaneGateChange(listener);
			const offConnected = client.on('connected', listener);
			return () => {
				offGate();
				offConnected();
			};
		},
	});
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
	/** A controlled agent's waiting card, answered with `control_response` (ADR-0021). */
	responder: WaitingResponder;
	/** A controlled agent's context breakdown by `get_context_usage`; null for a pane sent `/context`. */
	contextUsage: (paneId: string) => ContextUsageReader | null;
}

/** Why Stop pressed nothing: the turn had ended, or the agent waits on a dialog Esc would answer. */
export function notWorkingReason(state: string | null): string {
	return `Claude is ${state ?? 'not reporting its status'} now, not working, so nothing was pressed`;
}

/**
 * The senders over one connection's client, assembled as the desktop's
 * herdr-core kind assembles them (`multiplexerControls` over `HC_WIRE`):
 * `terminal.send` behind the pane gate, keys with `terminal.keys`, the screen
 * with `terminal.read`. Two things a phone adds:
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
	// Nothing is ever typed into a controlled agent's terminal (ADR-0021, #216 review).
	const routing = (): ControlledRouting | null => native.controlled ?? null;
	const agents = native.controlled;
	const protocolClient = (): PromptClient | null => (agents ? controlledClient(agents) : null);
	const controlledPane = (paneId: string): boolean => routing()?.controls(paneId) ?? false;
	// Managed Codex panes go by intent to their App Server (spec 0.12.0, §10.2), never by keys.
	const managed = (): HcManagedAgents | null => native.managed ?? null;
	const managedPane = (paneId: string): boolean => managed()?.pane(paneId) != null;
	// No start defaults: Claude's settings on the host are not read from here.
	const controls = multiplexerControls(HC_WIRE, client, {
		guard: managedGuard(controlledGuard(routing), managed),
		prompt: ({ typer, keys, status }) => {
			const delivering = deliveringSender({ client, inner: typer, texts });
			delivering.interrupt = async (paneId) => {
				const state = await status(paneId);
				if (state !== 'working') throw new Error(notWorkingReason(state));
				await keys.sendKeys(paneId, ['Escape']);
			};
			return delivering;
		},
	});
	const glance = (paneId: string) => native.watcher.glance?.(paneId) ?? null;
	// The agent the core sees running in the pane, or the default agent's.
	const formatOf = (paneId: string): AgentFormat | null => runningFormat(glance(paneId)?.agent);
	const remoteCatalog = new HcCommandCatalog({
		request: <T,>(method: string, params: unknown): Promise<T> => {
			const current = client();
			return current ? current.request<T>(method, params) : Promise.reject(new Error('not connected'));
		},
	});
	const claudeCatalog: CommandCatalogSource = {
		catalog: (cwd) => (client()?.state === 'connected' ? remoteCatalog.catalog(cwd) : builtinCatalog()),
		prefetch: (cwd) => {
			if (client()?.state === 'connected') remoteCatalog.prefetch(cwd);
		},
	};
	// One per agent format, so a pane's change is locked across redraws.
	const settings = new Map<string, SessionSettingsSender>();
	const protocolSettings = protocolSessionSettings(protocolClient, () => Promise.resolve(null), 'A controlled agent');
	const plainSender = agents ? controlledPromptSender(controls.prompt, protocolPromptSender(protocolClient), routing) : controls.prompt;
	const managedSettings = managedSettingsControls({}, managed);
	const codexCatalog = managedCommandCatalog(managed);
	return {
		sender: managedPromptSender(plainSender, managed),
		keySender: controls.keys,
		responder: managedResponder(protocolResponder(protocolClient), managed),
		contextUsage: (paneId) =>
			managedSettings.contextUsage(paneId) ?? (controlledPane(paneId) ? protocolContextUsage(protocolClient) : null),
		catalog: (agent) => {
			if (agent === 'claude') return claudeCatalog;
			// A managed agent's from its own App Server; any other Codex pane's built-ins.
			if (agent === 'codex' && managed()) {
				return {
					catalog: (cwd, paneId) =>
						managedPane(paneId ?? '') ? codexCatalog.catalog(cwd, paneId) : (agentFormat(agent)?.commands.builtin() ?? []),
					prefetch: (cwd, paneId) => {
						if (managedPane(paneId ?? '')) codexCatalog.prefetch?.(cwd, paneId);
					},
				};
			}
			return { catalog: () => agentFormat(agent)?.commands.builtin() ?? [] };
		},
		// As desktop's herdr-core kind builds them (`multiplexerControls`).
		sessionSettings: (paneId) => {
			// A managed agent's change its thread's settings (§17).
			if (managedPane(paneId)) return managedSessionSettings(managed, paneId);
			// A controlled agent's by control request, as desktop's.
			if (controlledPane(paneId)) return protocolSettings;
			const format = formatOf(paneId);
			if (!format?.screenSettings) return null;
			const kept = settings.get(format.agent);
			if (kept) return kept;
			const sender = controls.sessionSettings?.(format) ?? null;
			if (sender) settings.set(format.agent, sender);
			return sender;
		},
		// One driver per agent format, shared by every tab on this connection,
		// so a pane has one answer in flight at a time (ADR-0009 §5).
		screen: (paneId) => {
			// A controlled agent's screen is its protocol: never read for a dialog.
			if (glance(paneId)?.answeredByProtocol === true || controlledPane(paneId) || managedPane(paneId)) return null;
			return answerers.forPane({ endpointId, kind: 'herdr-core', paneId, screen: controls.screen, glance: () => glance(paneId) });
		},
	};
}

/** What {@link MobileNativeSurface} is built from; the context, narrowed, so a test builds one. */
export interface MobileNativeOptions {
	app: App;
	/** This phone's settings (ADR-0015); absent, the baselines. */
	phone?: () => PhoneSettings;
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
	/** A controlled agent's waiting card answers (ADR-0021); left out, none is answered by protocol. */
	responder?: WaitingResponder;
	/** The readout's breakdown for a controlled agent; left out or null, `/context` as before. */
	contextUsage?: () => ContextUsageReader | null;
	/** The waiting card's answers on the screen (ADR-0009); left out, the card only describes the block. */
	screen?: () => ScreenAnswering | null;
	/** The connection's prompt queues; left out, a prompt typed while the agent works goes at once. */
	queues?: PromptQueueSource;
	/** What the prompt box's `/` and `@` suggest reads; left out, the box suggests nothing. */
	prompt?: Omit<PromptSuggestOptions, 'app'>;
	/** The session bar's pickers; left out, the bar only reads. */
	sessionSettings?: () => SessionSettingsSender | null;
	/** Shows the terminal in this tab instead. */
	showTerminal: () => void;
	/** The native view came up or went ({@link MobileNativeSurface.toc}). */
	conversationChanged?: () => void;
	leaf: () => WorkspaceLeaf | null;
	notify?: (message: string) => void;
	/**
	 * Whether a person is in front of the tab, for sharing `herdr.seen` and
	 * for pausing the transcript's tail while nobody is; left out, neither.
	 */
	presence?: Presence;
	/** The connection while it is not up, for the strip over the view; left out, no strip. */
	connection?: {
		status(): TabConnectionStatus | null;
		/** Calls back when the status may have changed; returns the release. */
		onChange(listener: () => void): () => void;
		/** Dials again now, for the strip's button. */
		reconnect(): void;
		/** A new pairing, for a relay that refused this phone's key. */
		pairAgain?(): void;
	};
	/** What the wait before pausing a tab nobody looks at runs on; the window's when left out. */
	timers?: HcTimers;
	/** Keeps the pane's live session on the device, so the next start paints it before the relay answers. */
	rememberSession?: (session: TabSession) => void;
}

/**
 * How long a tab nobody looks at (behind another tab, or the app in the
 * background) keeps its transcript's tail polling, as the terminal keeps
 * its session (`./terminalSurface.ts`): a glance at a note and back costs
 * nothing, and a tab left behind stops reading over the connection.
 */
export const NATIVE_HIDDEN_GRACE_MS = 30_000;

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
	/** The table of contents of {@link surface}; a new one with each, so what follows it knows. */
	private contents: MobileTocOptions | null = null;
	private messageEl: HTMLElement | null = null;
	/** A reading position given before the view was up; null for none. */
	private pendingPosition: ReadingPosition | null = null;
	/** A draft carried over from the surface this one replaced, until the native view is up. */
	private pendingDraft: PromptDraft | null = null;
	/** The connection strip over the view (`./connectionStatus.ts`); empty while connected. */
	private statusEl: HTMLElement | null = null;
	/** What the strip shows, so it is redrawn only when that changes. */
	private shownStatus = '';
	private offs: (() => void)[] = [];
	/** What the watcher was last told about this tab. */
	private looking = false;
	/** The session models the surface holds, so a tab nobody looks at can pause them. */
	private readonly handles = new Set<SessionHandleOf<SessionModelView>>();
	/** The models handed to the native surface: the connection's, with each hold tracked. */
	private readonly models: SessionModels;
	/** Whether the tab's tails are paused: nobody has looked for {@link NATIVE_HIDDEN_GRACE_MS}. */
	private paused = false;
	private awayTimer: unknown = null;
	/** Whether nobody looked at the tab when presence last said; a mount starts looked at. */
	private isAway = false;

	constructor(private readonly options: MobileNativeOptions) {
		this.models = {
			acquire: (endpointId, paneId) => {
				const handle = options.native.models.acquire(endpointId, paneId);
				this.handles.add(handle);
				if (this.paused) handle.pause?.();
				return {
					...handle,
					release: () => {
						this.handles.delete(handle);
						handle.release();
					},
				};
			},
		};
	}

	mount(container: HTMLElement): void {
		this.container = container;
		const link = this.options.connection;
		if (link) {
			// First in the surface, over the view or the message.
			this.statusEl = container.createDiv({ cls: ['herdr-mobile-terminal-status', 'herdr-mobile-native-status'] });
			this.offs.push(link.onChange(() => this.drawStatus()));
			this.drawStatus();
		}
		const { watcher, freshness } = this.options.native;
		const mine = (paneId: string): void => {
			if (paneId === this.options.paneId) this.update();
		};
		this.offs.push(watcher.onAvailability?.(mine) ?? (() => undefined), watcher.onMembership(mine));
		if (freshness) this.offs.push(freshness.onChange(() => this.drawFreshness()));
		const presence = this.options.presence;
		if (presence) {
			// Seen as on desktop: the core's `herdr.seen` label is raised to the
			// turn while the tab is in front, which turns a done row idle
			// everywhere. And a tab nobody looks at stops polling its transcript.
			const look = (): void => {
				const looking = presence.looking(container);
				if (watcher.looking) this.look(looking);
				this.away(!looking);
			};
			this.offs.push(presence.watch(container, look));
			look();
		}
		this.update();
	}

	unmount(): void {
		for (const off of this.offs) off();
		this.offs = [];
		this.clearAway();
		this.paused = false;
		this.isAway = false;
		this.look(false);
		this.showMessage(null);
		this.detachSurface();
		this.statusEl?.remove();
		this.statusEl = null;
		this.shownStatus = '';
		this.container?.removeClass('herdr-mobile-native-stale');
		this.stale = false;
		this.container = null;
	}

	/** The connection strip, drawn again only when what it says changed. */
	private drawStatus(): void {
		const el = this.statusEl;
		const link = this.options.connection;
		if (!el || !link) return;
		const status = link.status();
		const key = status ? `${status.text}\n${status.detail ?? ''}\n${status.reconnect}\n${status.pairAgain === true}` : '';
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
		if (status.pairAgain && link.pairAgain) {
			const pair = link.pairAgain.bind(link);
			const button = el.createEl('button', { cls: 'herdr-mobile-terminal-reconnect', text: 'Pair again' });
			button.addEventListener('click', () => pair());
		}
	}

	/**
	 * Nobody looks at the tab (`away`), or somebody does again. Away for
	 * {@link NATIVE_HIDDEN_GRACE_MS}, its models' tails pause and its
	 * subagents stop being followed; looked at again, they read at once.
	 */
	private away(away: boolean): void {
		const wasAway = this.isAway;
		this.isAway = away;
		if (!away) {
			this.clearAway();
			// Back within the grace (the app in front again after seconds, the
			// tab shown again): one look now, for what was written meanwhile,
			// which would otherwise wait for the next event or the idle poll.
			if (!this.paused) {
				if (wasAway) for (const handle of this.handles) handle.look?.();
				return;
			}
			this.paused = false;
			for (const handle of this.handles) handle.resume?.();
			void this.surface?.setVisible(true);
			return;
		}
		if (this.paused || this.awayTimer !== null) return;
		const timers = this.options.timers ?? HOST_TIMERS;
		this.awayTimer = timers.set(() => {
			this.awayTimer = null;
			this.paused = true;
			for (const handle of this.handles) handle.pause?.();
			void this.surface?.setVisible(false);
		}, NATIVE_HIDDEN_GRACE_MS);
	}

	private clearAway(): void {
		if (this.awayTimer === null) return;
		(this.options.timers ?? HOST_TIMERS).clear(this.awayTimer);
		this.awayTimer = null;
	}

	/** The tab's menu: the table of contents, while the native view is up. */
	onMenu(menu: Menu): void {
		if (!this.surface) return;
		menu.addItem((item) =>
			item
				.setTitle('Table of contents')
				.setIcon('list')
				.onClick(() => this.openToc()),
		);
		// The prompt box's four looks, kept on the device.
		const store = appStore(this.options.app);
		const current = this.options.phone?.().promptStyle ?? mobilePromptStyle(this.options.app);
		for (const style of MOBILE_PROMPT_STYLES) {
			menu.addItem((item) =>
				item
					.setSection('herdr-prompt-style')
					.setTitle(MOBILE_PROMPT_STYLE_TITLES[style])
					.setChecked(style === current)
					.onClick(() => {
						setPhoneOverride(store, 'promptStyle', style);
						this.surface?.refresh();
					}),
			);
		}
	}

	/** Opens the table of contents over the tab. */
	openToc(): void {
		if (this.contents) new TocModal(this.options.app, this.contents).open();
	}

	/** What the table of contents is drawn from, while the native view is up. */
	toc(): MobileTocOptions | null {
		return this.contents;
	}

	/** Brings a turn, or one heading of it, into view: a row of the table of contents was tapped. */
	pickTurn(turnId: string, heading?: number): void {
		if (heading === undefined) this.surface?.scrollToTurn(turnId);
		else this.surface?.scrollToHeading(turnId, heading);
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

	/** The prompt being written, to carry over when the tab is built again. */
	draft(): PromptDraft | null {
		return this.surface ? this.surface.draft() : this.pendingDraft;
	}

	/** Puts a carried-over draft back, once the native view is up. */
	restoreDraft(draft: PromptDraft): void {
		if (this.surface) this.surface.restoreDraft(draft);
		else this.pendingDraft = draft;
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
		this.drawFreshness();
	}

	/** What the conversation shows is last time's: dimmed until the host confirms or replaces it. */
	private stale = false;

	/**
	 * Dims the conversation while it is last time's, and keeps the pane's
	 * session on the device once the host has said what it is.
	 */
	private drawFreshness(): void {
		const container = this.container;
		const freshness = this.options.native.freshness;
		if (!container || !freshness) return;
		const { paneId } = this.options;
		const stale = this.surface !== null && freshness.stale(paneId);
		if (stale !== this.stale) {
			this.stale = stale;
			container.toggleClass('herdr-mobile-native-stale', stale);
		}
		const remember = this.options.rememberSession;
		if (!remember || freshness.fromMemory(paneId)) return;
		const snapshot = this.options.native.watcher.snapshot(paneId);
		if (snapshot?.transcriptPath) {
			remember({ session: snapshot.agentSession, path: snapshot.transcriptPath, cwd: snapshot.cwd });
		}
	}

	private attachSurface(container: HTMLElement): void {
		// The connection's models, each hold tracked so an unwatched tab pauses them.
		const options = { ...this.options, native: { ...this.options.native, models: this.models } };
		const surface = new NativePaneSurface({
			app: options.app,
			identity: { paneId: options.paneId, endpointId: options.endpointId, mode: 'control' },
			// The desktop's strip under the view; a phone has no room for it.
			onStatus: () => undefined,
			models: options.native.models,
			// Three pickers wrap a phone's strip onto three lines; two do not.
			combineModelEffort: true,
			// Send as the key it stands for: the strip shows icons only on a phone.
			sendIcon: 'corner-down-left',
			iconsOnly: true,
			// The look chosen on this device, and the readout by style unless set (ADR-0015).
			composer: () =>
				mobileComposerLook(
					options.phone?.().promptStyle ?? mobilePromptStyle(options.app),
					options.phone?.().contextReadout ?? DEFAULT_CONTEXT_READOUT,
				),
			sender: options.sender,
			keySender: options.keySender,
			...(options.responder ? { responder: options.responder } : {}),
			...(options.contextUsage ? { contextUsage: options.contextUsage } : {}),
			...(options.screen ? { screen: options.screen } : {}),
			...(options.sessionSettings ? { sessionSettings: options.sessionSettings } : {}),
			...(options.queues ? { queues: options.queues } : {}),
			// A phone's way to attach a photo, made fit to send first.
			returnKey: () => options.phone?.().returnKey ?? 'auto',
			images: {
				imagePicker: true,
				prepareImage: (file) => fitImage(file, canvasCodec(container.ownerDocument)),
			},
			...(options.prompt ? { onPromptInput: (inputEl: HTMLTextAreaElement) => this.suggest(inputEl) } : {}),
			openInTerminal: () => options.showTerminal(),
			// Nothing is answered unasked from a device that keeps no settings.
			autoTrustFolders: () => false,
			presentation: () => options.phone?.().toolGroups ?? normalizeToolGroupPresentation(undefined),
			vaultPath: () => options.remoteVaultPath(),
			linkSourcePath: () => linkSourcePath(options.cwd(), options.remoteVaultPath()),
			leaf: options.leaf,
			notify: (message) => (options.notify ? options.notify(message) : new Notice(message)),
		});
		this.surface = surface;
		this.contents = {
			models: this.models,
			endpointId: options.endpointId,
			paneId: options.paneId,
			onPick: (turnId, heading) => this.pickTurn(turnId, heading),
		};
		options.conversationChanged?.();
		void surface.attach(container).then(() => {
			// Attached while nobody looks (the view came back behind another tab).
			if (this.paused && this.surface === surface) void surface.setVisible(false);
		});
		if (this.pendingPosition) surface.restoreReadingPosition(this.pendingPosition);
		this.pendingPosition = null;
		if (this.pendingDraft) surface.restoreDraft(this.pendingDraft);
		this.pendingDraft = null;
	}

	/**
	 * The `/` and `@` popover on the prompt box, as the desktop tab attaches
	 * it: closed with the box, and asked whether it owns the enter (#103).
	 */
	private suggest(inputEl: HTMLTextAreaElement): PromptInputAttachment {
		const prompt = this.options.prompt;
		if (!prompt) return;
		return attachPromptSuggest(inputEl, { app: this.options.app, ...prompt });
	}

	private detachSurface(): void {
		const surface = this.surface;
		this.surface = null;
		this.contents = null;
		if (!surface) return;
		this.options.conversationChanged?.();
		void surface.detach();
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

const MOBILE_PROMPT_STYLE_TITLES: Record<MobilePromptStyle, string> = {
	rounded: 'Prompt box: rounded',
	divided: 'Prompt box: divided',
	joined: 'Prompt box: joined',
	floating: 'Prompt box: floating',
};

/** This device's prompt box look; the rounded card until another is chosen. */
export function mobilePromptStyle(app: App): MobilePromptStyle {
	return phoneOverride(appStore(app), 'promptStyle') ?? 'rounded';
}

/**
 * The composer look on a phone: the style, and the readout resolved as on the
 * desktop, by style unless the setting names one form.
 */
export function mobileComposerLook(style: MobilePromptStyle, readout: ContextReadoutSetting): ComposerLook {
	return { boxStyle: style, readout: resolveContextReadout(readout, style) };
}

export const createNativeSurface: SessionSurfaceFactory = (context: SessionSurfaceContext) => {
	const { connection, owner } = context;
	const leaf = (owner as { leaf?: WorkspaceLeaf }).leaf ?? null;
	const memory = context.memory;
	const { native, senders, queues } = sharedOf(connection, context.app, memory);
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
		responder: senders.responder,
		contextUsage: () => senders.contextUsage(context.paneId),
		queues,
		screen: () => senders.screen(context.paneId),
		sessionSettings: () => senders.sessionSettings(context.paneId),
		prompt: mobilePromptSource({ app: context.app, paneId: context.paneId, native, senders, cwd, remoteVaultPath }),
		// The tab's own switch, as the header button does it; a managed agent's TUI is started first when it is missing.
		showTerminal: () => {
			const switchOver = (): void => {
				if (context.switchSurface) {
					context.switchSurface();
					return;
				}
				if (!leaf) return;
				const state = leaf.getViewState();
				void leaf.setViewState({ ...state, state: { ...(state.state ?? {}), surface: 'terminal' } });
			};
			void openInTerminalHere(context, switchOver);
		},
		leaf: () => leaf,
		...(context.phone ? { phone: context.phone } : {}),
		...(context.conversationChanged ? { conversationChanged: context.conversationChanged } : {}),
		presence: DOCUMENT_PRESENCE,
		...(memory
			? { rememberSession: (session: TabSession) => memory.rememberSession(connection.hostId, context.paneId, session) }
			: {}),
		...(context.onChange
			? {
					connection: {
						status: () =>
							tabConnectionStatus({
								state: connection.state,
								error: connection.error,
								connectedOnce: connection.connectedOnce,
								relayIssue: connection.relayIssue,
							}),
						onChange: context.onChange,
						reconnect: () => connection.reconnect(),
						pairAgain: () => connection.pairAgain(),
					},
				}
			: {}),
	});
};
