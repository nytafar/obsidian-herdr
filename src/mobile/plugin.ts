/**
 * The mobile half of the plugin (ADR-0012): what runs in Obsidian on a phone
 * or tablet, where nothing can start a process or open a Unix socket.
 *
 * Nothing under `src/mobile/` may import `node:*`, `electron` or the desktop
 * plugin, and nothing it imports may need them at load: the lint rule for this
 * folder and the bundle test hold that line.
 *
 * It reaches the same herdr-core runtime entries desktop wrote (kind
 * herdr-core, target ssh), through a relay on the host: a `gjetr-relay` this
 * device paired with (its keys kept on this device, `./relayStore.ts`, the
 * session under Noise). Only a paired relay is reached: unpaired, the phone
 * shows how to pair and dials nothing (spec-relay-daemon, section 6).
 * `data.json` is read and never written here, so a synced file is left
 * exactly as desktop wrote it.
 */
import { appStore, resolvePhoneSettings, type PhoneSettings } from './phoneSettings';
import { Notice, Platform, Plugin, type Modal, type WorkspaceLeaf } from 'obsidian';
import { migrateRuntimes, runtimeDisplayName, type RuntimeConfig, type RuntimeSettings } from '../runtimes';
import { AgentSheet, type AgentSheetHost, type AgentSheetModel } from './agentSheet';
import { PhoneSettingTab } from './settingsPage';
import { installVoice } from '../voice/install';
import { relayHost } from '../voice/providers';
import { voiceOf } from '../voice/service';
import { AgentListPane, MOBILE_AGENTS_VIEW_TYPE } from './agentListPane';
import { MobileConnection } from './connection';
import { deviceActiveRuntime, saveDeviceActiveRuntime } from '../deviceState';
import {
	hostVaultFolder,
	saveHostVaultFolder,
	hostSpace,
	saveHostSpace,
	withHostSpace,
	withHostVaultFolder,
} from './device';
import { addNavbarAgentsButton, type NavbarAgentsButton } from './navbarButton';
import { AgentAlerts, agentBadge } from './agentAlerts';
import { addNewTabAgentAction } from './newTabAction';
import { createNativeSurface, DEVICE_TRANSCRIPTS } from './nativeSurface';
import { DevicePhoneMemory } from './phoneMemory';
import { TabMemory } from './tabMemory';
import { indexedDbTails, TailStore } from './tailStore';
import {
	MOBILE_SESSION_VIEW_TYPE,
	MobileSessionView,
	SESSION_COMMANDS,
	sameHost,
	type SessionSurfaceKind,
	type SessionViewState,
} from './sessionView';
import { createTerminalSurface } from './lazyTerminal';
import { managedAwareTerminal } from './managedTerminal';
import { deviceClientId } from '../machineSettings';
import { MobileToc } from './tocPane';
import { sessionTitle } from './sessionTitle';
import type { HerdrSettings } from '../settings';
import { MobileAgents, mobileSettings } from './agentMenus';
import {
	base64urlEncode,
	PAIR_ACTION,
	parsePairLink,
	parsePairLinkText,
	type PairLink,
	type RelayCloseKind,
} from '../relay/protocol';
import { scanWithCamera } from './qrScan';
import { PairError } from '../relay/pairing';
import { relayProtocolExpected } from '../relay/version';
import { relayCodexStreams } from '../relay/codexStreams';
import { forgetRelay, markRelayRevoked, noteRelayVersion, pairedRelay, sheetRelay, storedRelay } from './relayStore';
import { pairDevice, pairingReplaces, pairingRuntimeId, pairsSameRelay } from './relayPairing';
import { PairConfirmModal, PastePairLinkModal } from './pairModal';
import { PhoneRows, relayHostId, rowsLive, waitUntil } from './phoneRows';
import { openWhenLive } from '../views/rowCache';
import { clearTimer, setTimer, type HostTimer } from '../hostTimers';

/**
 * The runtimes mobile can reach: a core on a host, where a relay can run, and
 * a desktop's own core (target local) once this device paired with the relay
 * beside it, since the setup flow pairs those too.
 */
function reachable(settings: RuntimeSettings, paired: (id: string) => boolean): RuntimeConfig[] {
	return settings.runtimes.filter(
		(runtime) => runtime.kind === 'herdr-core' && (runtime.target === 'ssh' || paired(runtime.id)),
	);
}

/**
 * The runtime of a device whose `data.json` holds none mobile can reach: a
 * vault sync does not have to carry plugin settings, and then the phone has
 * only the relay it paired with. The relay names the host; with no vault
 * path on that host, the scope is the space named like the vault.
 */
export const DEVICE_RUNTIME: RuntimeConfig = {
	id: 'device-relay',
	name: 'herdr-core',
	kind: 'herdr-core',
	target: 'ssh',
	host: '',
	binary: '',
	socketPath: '',
	remoteVaultPath: '',
	workspace: '',
};

/** Set once the agent list was shown on this tablet's first load. */
const AGENT_PANE_SHOWN_KEY = 'gjetr-agent-pane-shown';

/**
 * The runtime this device last connected with, as `data.json` and this
 * device's choice made it, so the next start can dial before `data.json` is
 * read. Read after layout ready on a cold start, `loadData()` waited 8 s
 * behind Obsidian's startup scan on a phone (Galaxy S22+, 2026-12-04); read
 * from `onload` it took 40 ms there, but nothing promises that, while local
 * storage answers at once.
 */
export const LAST_RUNTIME_KEY = 'gjetr-mobile-last-runtime';

/** A runtime kept under {@link LAST_RUNTIME_KEY}, or null when there is none or it is not one. */
function keptRuntime(value: unknown): RuntimeConfig | null {
	if (typeof value !== 'string' || !value) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(value);
	} catch {
		return null;
	}
	if (typeof parsed !== 'object' || parsed === null) return null;
	const record = parsed as Record<string, unknown>;
	if (typeof record.id !== 'string' || !record.id || record.kind !== 'herdr-core') return null;
	if (record.target !== 'ssh' && record.target !== 'local') return null;
	const fields = ['name', 'host', 'binary', 'socketPath', 'remoteVaultPath', 'workspace'] as const;
	if (!fields.every((key) => typeof record[key] === 'string')) return null;
	// As it was kept, every field, so the runtime read later compares equal when nothing changed.
	return record as unknown as RuntimeConfig;
}

/** A runtime as text with its keys in order, so two that say the same compare equal. */
function runtimeKey(runtime: RuntimeConfig): string {
	const record = runtime as unknown as Record<string, unknown>;
	return JSON.stringify(Object.keys(record).sort().map((key) => [key, record[key]]));
}

/** How long a row drawn from last time waits for the connection before it gives up, as on desktop. */
const OPEN_CACHED_ROW_MS = 15_000;

/** The host's timers (the window's on a phone), as the row cache and the waits take them. */
const PHONE_TIMERS = {
	set: (callback: () => void, ms: number): unknown => setTimer(callback, ms),
	clear: (handle: unknown): void => clearTimer(handle as HostTimer),
};

/**
 * Asks the WebView to keep this app's storage under pressure, where it can
 * (spec-relay-v2 section 7): only a request, and the kept turns are a cache
 * either way.
 */
function askPersistentStorage(): void {
	const storage = typeof navigator === 'undefined' ? undefined : navigator.storage;
	if (!storage?.persisted || !storage.persist) return;
	void storage
		.persisted()
		.then((already) => (already ? true : storage.persist()))
		.catch(() => undefined);
}

export default class GjetrMobilePlugin extends Plugin {
	/** Which half this class is; the bundle test reads it, since minifying renames the class. */
	static readonly half = 'mobile';

	private runtime: RuntimeConfig = DEVICE_RUNTIME;
	/** The synced registry's runtimes this device can reach. */
	private candidates: RuntimeConfig[] = [];
	/** Every herdr-core runtime of the synced registry, which a pairing link may name. */
	private cores: RuntimeConfig[] = [];
	private connection: MobileConnection | null = null;
	private readonly listeners = new Set<() => void>();
	/** Set once the settings were read and the first connection made: before that, the phone is starting. */
	private started = false;
	/**
	 * When this load reached each step of its start, in ms since the epoch:
	 * loaded, Obsidian's layout ready, the first dial, `data.json` read and
	 * reconciled. Nothing reads it but a timing harness, from outside.
	 */
	readonly timings: { onload?: number; layoutReady?: number; dial?: number; settled?: number } = {};
	/** The agent list's rows from last time, per host, on this device (`./phoneRows.ts`). */
	private readonly rows = new PhoneRows(
		{
			loadLocalStorage: (key) => this.app.loadLocalStorage(key) as unknown,
			saveLocalStorage: (key, value) => this.app.saveLocalStorage(key, value),
		},
		PHONE_TIMERS,
	);
	/** Rows from last time tapped before the connection was live, drawn as waiting. */
	private readonly waitingRows = new Set<string>();
	/** The last turns of recent sessions, kept in this app's IndexedDB across an app kill (`./tailStore.ts`). */
	private readonly tails = new TailStore({
		cache: DEVICE_TRANSCRIPTS,
		backend: () => indexedDbTails(typeof indexedDB === 'undefined' ? null : indexedDB),
		// The phone's setting; off, nothing is written or read, and what was kept is deleted.
		enabled: () => this.phone().keepTurns,
		timers: PHONE_TIMERS,
		persist: () => askPersistentStorage(),
	});
	/** What this phone paints before its relay answers: kept turns, tab sessions, reading positions. */
	private readonly memory = new DevicePhoneMemory(
		DEVICE_TRANSCRIPTS,
		new TabMemory({
			loadLocalStorage: (key) => this.app.loadLocalStorage(key) as unknown,
			saveLocalStorage: (key, value) => this.app.saveLocalStorage(key, value),
		}),
		this.tails,
	);
	/** The synced settings as read at load; the mobile half never writes them. */
	private synced: HerdrSettings = mobileSettings(null);
	/** Whether a `data.json` was found: the vault syncs plugin settings to this phone. */
	private hasSynced = false;
	/**
	 * Obsidian's settings tab for Gjetr here. Its "Same as desktop" choices
	 * depend on `hasSynced`, so it is drawn again once the settings are read.
	 */
	private settingTab: PhoneSettingTab | null = null;
	/** Ends a "Scan with camera" still under way: its input, and the photo being read. */
	private cancelScan: (() => void) | null = null;
	/**
	 * The agent sheet while it is open. A modal is not a view: it outlives the
	 * plugin unless it is closed, and one left open by an update would be
	 * bound to the instance that is gone.
	 */
	private sheet: AgentSheet | null = null;
	/** The pairing modals open now, closed on unload like the sheet. */
	private readonly modals = new Set<Modal>();
	/**
	 * Set by {@link onunload}: work that was waiting then (the settings read
	 * at start, a pairing) must not connect for a plugin that is gone.
	 */
	private unloaded = false;
	/** The navigation bar's agents button, for its count; null before load. */
	private navbar: NavbarAgentsButton | null = null;
	/** Notices on blocked and done (`./agentAlerts.ts`), over the connection's scope. */
	private readonly alerts = new AgentAlerts({
		// The notices as this phone has them (ADR-0015); a phone has no OS notification.
		settings: () => {
			const phone = this.phone();
			const { notifications } = this.synced;
			return {
				...notifications,
				blocked: { ...notifications.blocked, notice: phone.notifyBlocked },
				done: { ...notifications.done, notice: phone.notifyDone },
			};
		},
		inFront: (paneId) => this.inFront(paneId),
		showNotice: (message, onTap) => {
			const notice = new Notice(message);
			// Obsidian hides a notice on a tap; this one opens its agent too.
			notice.containerEl.addEventListener('click', onTap);
		},
		openAgent: (paneId) => void this.openAgent(paneId),
		now: () => Date.now(),
	});
	/** The sheet's row menu and the file menu's entries (`./agentMenus.ts`). */
	private readonly agents = new MobileAgents({
		app: this.app,
		connection: () => this.connection,
		settings: () => this.synced,
		openAgent: (paneId, surface, into) => this.openAgent(paneId, surface, into),
		changed: () => this.changed(),
	});

	/**
	 * Starts the runtime's default agent at the vault root on the host, as the
	 * desktop list's + does, and opens it in `leaf` when given (the empty tab
	 * the tap came from), else in the session tab.
	 */
	async startDefaultAgent(leaf?: WorkspaceLeaf): Promise<void> {
		await this.agents.startAtRoot(undefined, leaf);
	}

	onload(): void {
		this.timings.onload = Date.now();
		// On a phone the ribbon is the menu behind the last button of the
		// navigation bar; the user can make this item its quick access.
		this.addRibbonIcon('bot', 'Show agents', () => this.showAgents());
		// The same id as the desktop command, so a hotkey or a mobile quick
		// action chosen on one device means the same thing on the other.
		// The phone's settings in Obsidian's own settings too (ADR-0015).
		// The prompt box's mic (#193): the vault's profiles read, this phone's own
		// kept in local storage; a take stops and waits when the app is hidden.
		// A provider on localhost is reached at the paired relay's host (ADR-0018).
		installVoice(this, {
			shared: () => this.synced.speech,
			legacy: () => this.synced.voiceProfiles,
			localHost: () => relayHost(pairedRelay(this.app, this.runtime.id)?.url),
			stopWhenHidden: true,
			// Through the relay, over the API it already carries (#199).
			dictationHost: () => {
				const client = this.connection?.client;
				if (client?.state !== 'connected') return null;
				// Where the agents run: a folder Claude does not know asks for trust first.
				return { id: this.runtime.id, cwd: this.agents.vaultPath(), request: (method, params) => client.request(method, params) };
			},
		});
		this.settingTab = new PhoneSettingTab(this.app, this, () => this.sheetHost());
		this.addSettingTab(this.settingTab);
		this.addCommand({
			id: 'show-agents',
			name: 'Show agents',
			callback: () => this.showAgents(),
		});
		// A pairing link, pasted by hand where the camera does not open it.
		this.addCommand({
			id: 'pair-with-relay',
			name: 'Pair with a relay',
			callback: () => this.openPastePairLink(),
		});
		this.registerObsidianProtocolHandler(PAIR_ACTION, (params) => {
			const link = parsePairLink(params);
			if (!link) {
				new Notice('Gjetr: that pairing link cannot be read. Show a new pairing code on the desktop.');
				return;
			}
			this.askToPair(link);
		});
		this.addCommand({
			id: 'new-agent',
			name: 'New agent',
			callback: () => void this.startDefaultAgent(),
		});
		// Desktop's ids, offered while a session tab is in front.
		for (const { id, name } of SESSION_COMMANDS) {
			this.addCommand({
				id,
				name,
				checkCallback: (checking) =>
					this.app.workspace.getActiveViewOfType(MobileSessionView)?.command(id, checking) ?? false,
			});
		}
		this.navbar = addNavbarAgentsButton(this, () => this.showAgents());
		// The + in the navigation bar opens an empty tab; New agent starts in it.
		addNewTabAgentAction(this, (leaf) => void this.startDefaultAgent(leaf));
		const toc = new MobileToc(this.app.workspace);
		toc.register(this);
		this.registerView(
			MOBILE_SESSION_VIEW_TYPE,
			(leaf) =>
				new MobileSessionView(leaf, {
					connection: () => this.connection,
					onChange: (listener) => this.onChange(listener),
					surfaces: { native: createNativeSurface, terminal: managedAwareTerminal(createTerminalSurface) },
					showAgents: () => this.showAgents(),
					conversationChanged: () => toc.changed(),
					notConnected: () => this.notConnected(),
					elsewhere: (host) => this.elsewhere(host),
					phone: () => this.phone(),
					agentName: (paneId) => {
						const scope = this.connection?.scope;
						// The name from last time's rows until the connection names it.
						const row = scope?.get(paneId) ?? this.rows.row(this.rowsHost(), paneId);
						return sessionTitle(paneId, row, scope?.terminal(paneId));
					},
					starting: () => this.connecting(),
					memory: this.memory,
					switchControlled: (paneId, to) => void this.agents.switchControlled(paneId, to),
					canRename: (paneId) => {
						const row = this.connection?.scope.get(paneId);
						return row !== undefined && row.renamable !== false;
					},
					renameAgent: (paneId, host) => void this.agents.renameAgent(paneId, host),
				}),
		);
		// A tablet keeps the list in a sidebar, as the desktop does (ADR-0013); a phone may.
		this.registerView(MOBILE_AGENTS_VIEW_TYPE, (leaf) => new AgentListPane(leaf, () => this.sheetHost()));
		// Obsidian is frozen in the background on mobile and the socket goes
		// with it; coming back in front, or back online, is when to look.
		this.registerDomEvent(document, 'visibilitychange', () => {
			if (document.visibilityState === 'visible') this.connection?.resumed();
			// Hidden is the last a phone hears before it may end the app.
			else {
				this.rows.flush();
				void this.tails.flush();
			}
		});
		this.registerDomEvent(window, 'online', () => this.connection?.resumed());
		// The dial and the kept turns need neither the vault nor the workspace:
		// they start now, while Obsidian is still loading its layout (2 s on a
		// phone), and the session tabs it restores paint from them as they open.
		void this.tails.load();
		void this.start();
		this.app.workspace.onLayoutReady(() => {
			this.timings.layoutReady = Date.now();
			this.agents.register(this);
			if (Platform.isTablet) {
				// Shown once, the first time Gjetr loads on this tablet, as the
				// desktop list opens when the plugin is turned on; unpaired, it is
				// the pairing steps.
				const first = this.app.loadLocalStorage(AGENT_PANE_SHOWN_KEY) === null;
				if (first) this.app.saveLocalStorage(AGENT_PANE_SHOWN_KEY, '1');
				void this.openAgentPane(first);
			} else {
				void this.openAgentPane(false);
			}
		});
	}

	onunload(): void {
		this.unloaded = true;
		// A camera still open, or a photo still being read, must not reach a plugin that is gone.
		this.cancelScan?.();
		this.cancelScan = null;
		this.sheet?.close();
		this.sheet = null;
		for (const modal of [...this.modals]) modal.close();
		this.modals.clear();
		this.alerts.stop();
		this.connection?.dispose();
		this.connection = null;
		this.rows.flush();
		void this.tails.flush();
		this.tails.dispose();
	}

	/** This phone's settings as they are now (ADR-0015). */
	phone(): PhoneSettings {
		return resolvePhoneSettings(appStore(this.app), this.synced);
	}

	/** A phone setting changed: the open tabs build their surfaces again, the sheet redraws. */
	phoneSettingsChanged(): void {
		// "Keep recent turns on this phone" turned off: what was kept goes now.
		if (!this.phone().keepTurns) void this.tails.clear().then((cleared) => this.keptCleared(cleared));
		// Where the agent list is may have changed.
		void this.openAgentPane(false);
		for (const leaf of this.app.workspace.getLeavesOfType(MOBILE_SESSION_VIEW_TYPE)) {
			if (leaf.view instanceof MobileSessionView) leaf.view.settingsChanged();
		}
		voiceOf(this.app)?.changed();
		this.changed();
	}

	/**
	 * A vault sync wrote `data.json` from another device (ADR-0015): read it
	 * again. Reconnects only when the runtime this phone stands on changed.
	 */
	override async onExternalSettingsChange(): Promise<void> {
		const before = JSON.stringify(this.runtime);
		await this.readSettings();
		if (this.unloaded) return;
		if (JSON.stringify(this.runtime) !== before) this.connect();
		else this.phoneSettingsChanged();
	}

	/**
	 * Connects to this device's runtime. Dials at once from what local storage
	 * holds (the runtime connected with last time, and its pairing), since
	 * `data.json` can take seconds to read on a cold start; once it is read,
	 * the runtime it picks is compared with the one dialled: another runtime,
	 * or the same one changed, dials again, and the same one leaves the
	 * connection alone.
	 */
	private async start(): Promise<void> {
		const early = this.earlyRuntime();
		if (early) {
			this.runtime = early;
			this.candidates = [early];
			this.connect();
		}
		const stored = (await this.loadData()) as unknown;
		if (this.unloaded) return;
		const synced = JSON.stringify(this.synced);
		this.applySettings(stored);
		this.started = true;
		if (!early || runtimeKey(this.runtime) !== runtimeKey(early)) this.connect();
		else if (JSON.stringify(this.synced) !== synced) this.phoneSettingsChanged();
		this.timings.settled = Date.now();
	}

	/**
	 * The runtime to dial before `data.json` is read: the one connected with
	 * last time while it is still this device's choice (or it made none), else
	 * this device's own relay runtime when that is the choice; null when only
	 * the synced settings can say, or when that runtime has no pairing here.
	 */
	private earlyRuntime(): RuntimeConfig | null {
		const chosen = deviceActiveRuntime(this.app);
		const last = keptRuntime(this.app.loadLocalStorage(LAST_RUNTIME_KEY));
		let runtime: RuntimeConfig | null = null;
		if (last && (!chosen || chosen === last.id)) runtime = last;
		else if (!chosen || chosen === DEVICE_RUNTIME.id) runtime = this.deviceRuntime();
		return runtime && pairedRelay(this.app, runtime.id) ? runtime : null;
	}

	/**
	 * The host whose rows from last time are drawn: the connection's, or
	 * before the settings are read, the one this device chose last, so the
	 * first frame after a start has its rows.
	 */
	private rowsHost(): string | null {
		if (this.connection) return this.connection.hostId;
		if (this.started) return null;
		const id = this.earlyRuntimeId();
		const paired = pairedRelay(this.app, id);
		return paired ? relayHostId(id, paired.relayKey) : null;
	}

	/** Whether a dial is under way, or about to be: what a tab says instead of "Not connected." */
	private connecting(): boolean {
		if (this.connection) return this.connection.state !== 'connected' && this.connection.state !== 'disposed';
		return !this.started && this.rowsHost() !== null;
	}

	/** Reads `data.json` and picks this device's runtime; connects nothing. */
	private async readSettings(): Promise<void> {
		this.applySettings((await this.loadData()) as unknown);
	}

	/** Takes `data.json` as read (`stored`) and picks this device's runtime; connects nothing. */
	private applySettings(stored: unknown): void {
		// Whether this vault's settings reach the phone at all: they name what "same as desktop" is.
		this.hasSynced = typeof stored === 'object' && stored !== null;
		this.synced = mobileSettings(stored);
		const settings = migrateRuntimes(stored);
		this.cores = settings.runtimes.filter((runtime) => runtime.kind === 'herdr-core');
		const candidates = reachable(settings, (id) => storedRelay(this.app, id) !== null);
		// This device's own runtime joins them once it paired with a relay of its own.
		const own = this.deviceRuntime();
		if (storedRelay(this.app, own.id) && !candidates.some((runtime) => runtime.id === own.id)) candidates.push(own);
		this.candidates = candidates;
		// This device's own choice, else the vault's, else the first that fits.
		const wanted = [deviceActiveRuntime(this.app), settings.activeRuntime];
		this.runtime =
			wanted.map((id) => candidates.find((runtime) => runtime.id === id)).find((runtime) => runtime) ??
			candidates.at(0) ??
			own;
		// A tab opened in the first moments after load was drawn with "Default (…)"
		// where a synced vault has "Same as desktop (…)": draw it again.
		this.settingTab?.update();
	}

	/** This device's own runtime, named after the host it paired with. */
	private deviceRuntime(): RuntimeConfig {
		const host = storedRelay(this.app, DEVICE_RUNTIME.id)?.relay.hostLabel ?? '';
		return host ? { ...DEVICE_RUNTIME, name: `herdr-core on ${host}` } : DEVICE_RUNTIME;
	}

	/** "Pair this phone with <host>?" for a link, from the camera or pasted. */
	private askToPair(link: PairLink): void {
		const replaces = pairingReplaces(link, this.app, pairingRuntimeId(link, this.cores, DEVICE_RUNTIME.id));
		this.openOwned(new PairConfirmModal(this.app, link, (chosen) => this.pair(chosen), replaces));
	}

	/** "Scan with camera": the phone's camera app, then the code read from its photo. */
	private scanPairingCode(): void {
		this.cancelScan?.();
		this.cancelScan = scanWithCamera(document, (text) => {
			this.cancelScan = null;
			if (text === null) {
				new Notice('Gjetr: no code found in the photo. Try again closer to the screen, or paste the link.');
				return;
			}
			const link = parsePairLinkText(text);
			if (!link) {
				new Notice('Gjetr: that code is not a Gjetr pairing code.');
				return;
			}
			this.sheet?.close();
			this.askToPair(link);
		});
	}

	/** The field for a pairing link, with why it is asked for when there is a reason. */
	private openPastePairLink(why: string | null = null): void {
		this.openOwned(new PastePairLinkModal(this.app, (link) => this.askToPair(link), why));
	}

	/** Opens `modal` and closes it on unload, should it still be open then. */
	private openOwned(modal: Modal): void {
		if (this.unloaded) return;
		this.modals.add(modal);
		const onClose = modal.onClose.bind(modal);
		modal.onClose = () => {
			this.modals.delete(modal);
			onClose();
		};
		modal.open();
	}

	/** Pairs, stores the keys, makes the runtime active here and connects; null when it worked, else what to say. */
	private async pair(link: PairLink): Promise<string | null> {
		const runtimeId = pairingRuntimeId(link, this.cores, DEVICE_RUNTIME.id);
		const sameRelay = pairsSameRelay(link, this.app, runtimeId);
		try {
			await pairDevice(link, { store: this.app, runtimeId, client: `gjetr ${this.manifest.version}` });
		} catch (error) {
			if (error instanceof PairError) return error.message;
			return `The pairing failed: ${error instanceof Error ? error.message : String(error)}`;
		}
		// What the desktop said about the host; a runtime from the synced settings keeps its own.
		// Another relay's facts go when its link leaves them out: they name another host.
		// Another relay under the same runtime: what was kept of the old host goes.
		if (link.vaultPath || !sameRelay) saveHostVaultFolder(this.app, runtimeId, link.vaultPath ?? '');
		if (link.space || !sameRelay) saveHostSpace(this.app, runtimeId, link.space ?? '');
		saveDeviceActiveRuntime(this.app, runtimeId);
		// Unloaded while the handshake ran: what was paired is stored, and the
		// next load picks it up; nothing connects for this instance.
		if (this.unloaded) {
			if (!sameRelay) this.forgetKept(runtimeId);
			return null;
		}
		if (runtimeId === DEVICE_RUNTIME.id) {
			const own = this.deviceRuntime();
			this.candidates = [...this.candidates.filter((c) => c.id !== own.id), own];
			this.runtime = own;
		} else {
			const named = this.cores.find((c) => c.id === runtimeId);
			if (named && !this.candidates.some((c) => c.id === runtimeId)) this.candidates = [...this.candidates, named];
			this.runtime = named ?? this.runtime;
		}
		new Notice(`Gjetr: paired with ${link.hostLabel}.`);
		this.connect();
		// After the old connection's tabs let go, which keeps their place (`forgetKept`).
		if (!sameRelay) this.forgetKept(runtimeId);
		return null;
	}

	/** "Forget this relay": the keys go, and the runtime has no relay on this device. */
	private forgetRelay(): void {
		const runtimeId = this.runtime.id;
		forgetRelay(this.app, runtimeId);
		this.connect();
		this.forgetKept(runtimeId);
	}

	/**
	 * What this phone kept of a runtime's host, which goes with its relay's
	 * keys. Called once the connection to it is gone and its tabs have heard
	 * so: a tab letting go keeps its reading position, and a live connection's
	 * change keeps its rows, so earlier would write them back.
	 */
	private forgetKept(runtimeId: string): void {
		this.rows.forget(runtimeId);
		void this.memory.forget(runtimeId).then((cleared) => this.keptCleared(cleared));
	}

	/** Says so when the turns kept on this phone could not be deleted; silence would be a promise not kept. */
	private keptCleared(cleared: boolean): void {
		if (cleared) return;
		new Notice('Gjetr: the turns kept on this phone could not be deleted. Clearing the app’s storage deletes them.');
	}

	/** A key the relay refused: 4002 deletes it, as the spec says; 4001 keeps it for a new pairing to reuse. */
	private pairingLost(runtimeId: string, kind: RelayCloseKind): void {
		if (kind !== 'revoked') return;
		markRelayRevoked(this.app, runtimeId);
		// After the socket's own close has run its course, which still calls
		// the connection changed while it reads as connected; then the
		// connection goes, and only then what was kept of the host.
		void Promise.resolve().then(() => {
			if (this.runtime.id === runtimeId) this.connect();
			this.forgetKept(runtimeId);
		});
	}

	/** Why a session tab has no connection, when it is more than "not connected". */
	private notConnected(): { text: string; pairAgain: (() => void) | null } | null {
		const stored = storedRelay(this.app, this.runtime.id);
		if (stored?.state !== 'revoked') return null;
		const text = `This phone was revoked on ${stored.relay.hostLabel || 'the host'}.`;
		return { text, pairAgain: () => this.openPastePairLink(text) };
	}

	private connect(): void {
		if (this.unloaded) return;
		this.alerts.stop();
		this.connection?.dispose();
		this.connection = null;
		// A runtime that names no vault path on the host takes the one this device was given.
		const runtime = withHostSpace(
			withHostVaultFolder(this.runtime, hostVaultFolder(this.app, this.runtime.id)),
			hostSpace(this.app, this.runtime.id),
		);
		// Paired: the relay's URL and keys. Revoked or never paired: nothing until a pairing.
		const paired = pairedRelay(this.app, runtime.id);
		if (paired) {
			// What the next start dials before `data.json` is read.
			this.app.saveLocalStorage(LAST_RUNTIME_KEY, JSON.stringify(this.runtime));
			this.timings.dial ??= Date.now();
			this.connection = new MobileConnection({
				runtime,
				url: paired.url,
				vaultName: this.app.vault.getName(),
				onChange: () => this.changed(),
				relay: {
					keys: {
						relayKey: paired.relayKey,
						device: paired.device,
						deviceName: paired.deviceName,
						client: `gjetr ${this.manifest.version}`,
					},
					hostLabel: paired.hostLabel,
				},
				onPairingLost: (kind) => this.pairingLost(runtime.id, kind),
				onRelayHello: (hello) => noteRelayVersion(this.app, runtime.id, hello.relay),
				// A relay last heard at 1.1 or newer has one socket for everything.
				relayProtocol: relayProtocolExpected(paired.relayVersion),
				// Managed Codex (spec 0.12.0, §13.3): its messages name this vault on this device.
				clientId: deviceClientId({
					loadLocalStorage: (key): unknown => this.app.loadLocalStorage(key) as unknown,
					saveLocalStorage: (key, value) => this.app.saveLocalStorage(key, value),
				}),
				clientVersion: this.manifest.version,
				// Its App Server through the relay's Codex pipes, when the relay opens them.
				appServerStreams: (connection) => relayCodexStreams(connection.relaySession),
				pairAgain: () => this.openPastePairLink(this.connection?.relayIssue?.text ?? null),
				// Warn, never refuse (ADR-0005), as the desktop does.
				onMismatch: (mismatch) => {
					new Notice(
						`Gjetr: ${runtimeDisplayName(runtime)} speaks herdr-core generation ${mismatch.server ?? 'unknown'}, this plugin speaks ${mismatch.expected}. Connecting anyway.`,
					);
				},
			});
			this.alerts.watch(this.connection.scope, runtime.id);
			// A managed Codex agent's row moved (spec 0.12.0, §7 rule 8): its tabs follow, by binding.
			const moving = this.connection;
			moving.managed.onMoved((from, to) => this.retargetTabs(moving, from, to));
			this.connection.start();
		}
		this.changed();
	}

	/** Points the session tabs of `from` on this connection's host at `to`, keeping their surface. */
	private retargetTabs(connection: MobileConnection, from: string, to: string): void {
		if (this.connection !== connection) return;
		for (const leaf of this.app.workspace.getLeavesOfType(MOBILE_SESSION_VIEW_TYPE)) {
			const state = leaf.getViewState();
			const saved = state.state as Partial<SessionViewState> | undefined;
			if (saved?.paneId !== from || !sameHost(saved.host, connection.hostId)) continue;
			// The same agent: a loaded tab keeps the prompt being written.
			if (leaf.view instanceof MobileSessionView) leaf.view.showPane(to);
			else void leaf.setViewState({ ...state, state: { ...(state.state ?? {}), paneId: to, host: connection.hostId } });
		}
	}

	/** Whether the voice service last heard of a connection: every scope event lands in {@link changed}. */
	private voiceConnected = false;

	private changed(): void {
		// Claude voice can be used only while the host is connected (#199).
		const connected = this.connection?.client.state === 'connected';
		if (connected !== this.voiceConnected) {
			this.voiceConnected = connected;
			voiceOf(this.app)?.changed();
		}
		this.navbar?.setBadge(agentBadge(this.connection?.agents() ?? []));
		// What a live list shows, kept for the next start's first frame.
		this.rows.remember(this.connection);
		for (const listener of this.listeners) listener();
	}

	/** Whether the agent's session tab is the one in front, with the app in front: no notice then. */
	private inFront(paneId: string): boolean {
		if (document.visibilityState !== 'visible') return false;
		const view = this.app.workspace.getActiveViewOfType(MobileSessionView);
		return view?.paneId === paneId && sameHost(view.hostId, this.connection?.hostId);
	}

	/**
	 * What a tab for an agent on another host says: that host's runtime by
	 * name, with the switch to it while this phone still reaches it there.
	 */
	private elsewhere(host: string): { text: string; switchTo: (() => void) | null } {
		const at = host.lastIndexOf('#');
		const runtimeId = host.slice(0, at);
		const relayKey = host.slice(at + 1);
		const runtime = this.candidates.find((candidate) => candidate.id === runtimeId);
		const paired = runtime ? pairedRelay(this.app, runtime.id) : null;
		if (runtime && paired && base64urlEncode(paired.relayKey) === relayKey) {
			return {
				text: `This agent is on ${runtimeDisplayName(runtime)}, not on the runtime this phone is on now.`,
				switchTo: () => this.sheetHost().setRuntime(runtime.id),
			};
		}
		return { text: 'This agent is on a host this phone no longer connects to.', switchTo: null };
	}

	private onChange(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/**
	 * Shows an agent in the main area: the tab that already shows it, else the
	 * current tab. A phone shows one tab at a time, so reusing the current one
	 * keeps the tab count from growing with every agent looked at.
	 */
	private async openAgent(
		paneId: string,
		surface: SessionSurfaceKind = this.phone().openIn,
		into?: WorkspaceLeaf,
	): Promise<void> {
		const { workspace } = this.app;
		const host = this.connection?.hostId ?? '';
		const open = into
			? undefined
			: workspace.getLeavesOfType(MOBILE_SESSION_VIEW_TYPE).find((leaf) => {
					const state = leaf.getViewState().state as Partial<SessionViewState> | undefined;
					return state?.paneId === paneId && sameHost(state.host, host);
				});
		const leaf = into ?? open ?? workspace.getLeaf(false);
		if (!open) {
			const state: SessionViewState = { paneId, surface, host };
			await leaf.setViewState({ type: MOBILE_SESSION_VIEW_TYPE, active: true, state: { ...state } });
		}
		await workspace.revealLeaf(leaf);
	}

	private model(): AgentSheetModel {
		const runtime = this.runtime;
		const connection = this.connection;
		const relay = sheetRelay(this.app, connection || this.started ? runtime.id : this.earlyRuntimeId(), connection?.relayHello?.relay ?? '');
		const issue = connection?.relayIssue ?? null;
		// Not live yet (a start, or a new connection still resolving its
		// scope): the rows this phone saw last time on the host, drawn as such.
		const cached = !rowsLive(connection) && (connection?.agents().length ?? 0) === 0 ? this.rows.read(this.rowsHost()) : null;
		const cachedRows = cached && cached.rows.length > 0 ? cached : null;
		let status = 'Not connected';
		if (!connection && this.connecting()) {
			status = cachedRows ? 'Connecting. These agents are from last time.' : 'Connecting…';
		} else if (relay.mode === 'revoked') {
			status = `This phone was revoked on ${relay.hostLabel || 'the host'}.`;
		} else if (issue && connection?.state !== 'connected') {
			status = issue.text;
		} else if (connection) {
			if (connection.state === 'connected') status = connection.scopeLabel ?? 'Connected';
			// A drop with agents still listed is usually seconds long: say so
			// quietly and keep the rows, instead of an error over a full list.
			else if (connection.agents().length > 0) status = 'Reconnecting…';
			else if (connection.error) status = `Not connected: ${connection.error.message}`;
			else status = cachedRows ? `Connecting to ${runtimeDisplayName(runtime)}. These agents are from last time.` : 'Connecting…';
		}
		return {
			runtimeName: runtimeDisplayName(runtime),
			runtimes: this.candidates.map((candidate) => ({ id: candidate.id, name: runtimeDisplayName(candidate) })),
			activeRuntime: runtime.id,
			relay,
			pairAgain: relay.mode === 'revoked' || issue?.pairAgain === true,
			status,
			connected: connection?.state === 'connected',
			agents: cachedRows?.rows ?? connection?.agents() ?? [],
			cached: cachedRows !== null,
			waiting: this.waitingRows,
			tabLabels: cachedRows ? new Map(Object.entries(cachedRows.tabLabels)) : this.agents.tabLabels(),
			vaultPath: this.agents.vaultPath(),
			listOptions: this.agents.listOptions(),
			statusMs: (paneId) => this.agents.statusMs(paneId),
			// Asked for only where the synced runtime names no vault path on the host.
			vaultFolder: runtime.remoteVaultPath.trim() ? null : hostVaultFolder(this.app, runtime.id),
			vaultGuess: this.agents.vaultGuess(),
			startIssue: this.agents.startIssue(),
		};
	}

	/** The runtime this device chose last, before the settings are read: what the first frame draws. */
	private earlyRuntimeId(): string {
		return deviceActiveRuntime(this.app) || DEVICE_RUNTIME.id;
	}

	/**
	 * A row of the list tapped: opened at once when the list is live, else
	 * once the connection is and if the host still has the agent, as the
	 * desktop list opens a row from last time.
	 */
	private async openRow(paneId: string): Promise<void> {
		if (rowsLive(this.connection) || (this.connection?.agents().length ?? 0) > 0) {
			await this.openAgent(paneId);
			return;
		}
		const host = this.rowsHost();
		if (!host || this.waitingRows.has(paneId)) return;
		this.waitingRows.add(paneId);
		this.changed();
		try {
			await openWhenLive(
				{ endpointId: host, paneId },
				{
					ready: (hostId) =>
						waitUntil(
							() => this.connection?.hostId === hostId && rowsLive(this.connection),
							(listener) => this.onChange(listener),
							PHONE_TIMERS,
							OPEN_CACHED_ROW_MS,
						),
					currentEndpoint: () => this.rowsHost() ?? '',
					has: (id) => this.connection?.scope.get(id) !== undefined,
					open: (id) => void this.openAgent(id),
					notice: (message) => {
						new Notice(message);
					},
				},
			);
		} finally {
			this.waitingRows.delete(paneId);
			this.changed();
		}
	}

	/** The sidebar this device keeps the agent list in; null for a phone's sheet. */
	private agentPaneSide(): 'left' | 'right' | null {
		const { agentListSide, agentListPlace } = this.phone();
		if (Platform.isTablet) return agentListSide;
		return agentListPlace === 'sheet' ? null : agentListPlace;
	}

	/**
	 * The agent list in the sidebar this device chose: made the first time,
	 * moved when the choice changed, gone when a phone went back to the sheet.
	 * With `reveal` the sidebar opens on it, whatever it showed before. Never
	 * held: `getLeavesOfType` finds it.
	 */
	private async openAgentPane(reveal: boolean): Promise<void> {
		const workspace = this.app.workspace;
		const chosen = this.agentPaneSide();
		if (chosen === null) {
			for (const leaf of workspace.getLeavesOfType(MOBILE_AGENTS_VIEW_TYPE)) leaf.detach();
			return;
		}
		const right = chosen === 'right';
		const side = right ? workspace.rightSplit : workspace.leftSplit;
		let leaf = workspace.getLeavesOfType(MOBILE_AGENTS_VIEW_TYPE).at(0) ?? null;
		// On the other side: a sidebar's view cannot move, so it is made again where it belongs.
		if (leaf && leaf.getRoot() !== side) {
			leaf.detach();
			leaf = null;
		}
		if (!leaf) {
			leaf = right ? workspace.getRightLeaf(false) : workspace.getLeftLeaf(false);
			if (!leaf) return;
			await leaf.setViewState({ type: MOBILE_AGENTS_VIEW_TYPE, active: reveal });
		}
		if (reveal) await workspace.revealLeaf(leaf);
	}

	private showAgents(): void {
		// A tablet has the list in a sidebar, and so has a phone that chose one.
		if (this.agentPaneSide() !== null) {
			void this.openAgentPane(true);
			return;
		}
		// One sheet at a time: a second tap shows the same agents again.
		this.sheet?.close();
		const sheet = new AgentSheet(this.app, {
			...this.sheetHost(),
			onClosed: () => {
				if (this.sheet === sheet) this.sheet = null;
			},
		});
		this.sheet = sheet;
		sheet.open();
	}

	/** What the sheet and the settings tab act through. */
	sheetHost(): AgentSheetHost {
		return {
			model: () => this.model(),
			pastePairLink: () => this.openPastePairLink(),
			scanPairingCode: () => this.scanPairingCode(),
			pairAgain: () => this.openPastePairLink(this.model().status),
			forgetRelay: () => this.forgetRelay(),
			setVaultFolder: (folder) => {
				saveHostVaultFolder(this.app, this.runtime.id, folder);
				this.connect();
			},
			setRuntime: (id) => {
				const chosen = this.candidates.find((candidate) => candidate.id === id);
				if (!chosen) return;
				this.runtime = chosen;
				saveDeviceActiveRuntime(this.app, id);
				this.connect();
			},
			openAgent: (paneId) => void this.openRow(paneId),
			showRowMenu: (paneId, at, closeSheet) => this.agents.showRowMenu(paneId, at, closeSheet),
			setListOptions: (options) => this.agents.setListOptions(options),
			startAgent: () => void this.startDefaultAgent(),
			showStartMenu: (at, closeSheet) => void this.agents.showStartMenu(at, closeSheet),
			onChange: (listener) => this.onChange(listener),
			phoneSettings: {
				shared: () => this.synced,
				synced: () => this.hasSynced,
				store: appStore(this.app),
				changed: () => this.phoneSettingsChanged(),
			},
			voiceSettings: () => {
				const voice = voiceOf(this.app);
				return voice ? { app: this.app, voice } : null;
			},
		};
	}
}
