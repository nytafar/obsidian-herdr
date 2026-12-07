/**
 * One agent's session in the main area on mobile (ADR-0013): a tab with two
 * surfaces, the native view and the terminal, switched from the header.
 *
 * This file is only the shell: the leaf, its state, the header and the switch.
 * What a surface draws is its own module (`nativeSurface.ts`,
 * `terminalSurface.ts`), built from a {@link SessionSurfaceFactory}, so the
 * two can be worked on apart.
 */
import type { PhoneSettings } from './phoneSettings';
import type { PromptDraft } from '../native/promptBox';
import { ItemView, type App, type Component, type Menu, type ViewStateResult, type WorkspaceLeaf } from 'obsidian';
import { PANE_VIEW_NAMES } from '../native/renderMode';
import type { ReadingPosition } from '../native/surface';
import type { MobileConnection } from './connection';
import { layoutLines } from './layoutProbe';
import { followSoftKeyboard } from './softKeyboard';
import type { MobileTocOptions } from './tocModal';
import { drawSwitch, otherSurface, SURFACE_ICON, type SessionSurfaceKind } from './surfaceSwitch';
import type { PhoneMemory } from './phoneMemory';

export const MOBILE_SESSION_VIEW_TYPE = 'herdr-mobile-session';

export type { SessionSurfaceKind } from './surfaceSwitch';

/** The leaf's saved state: which agent, and which surface is in front. */
export interface SessionViewState {
	paneId: string;
	surface: SessionSurfaceKind;
	/**
	 * The host the agent is on (`MobileConnection.hostId`): a pane id means
	 * another terminal, or none, on another host. Empty in a tab saved before
	 * tabs said so; such a tab takes the host it is first shown on.
	 */
	host?: string;
}

/** What a surface gets to work with. */
export interface SessionSurfaceContext {
	app: App;
	/** The terminal's address on the core: the agent this tab shows. */
	paneId: string;
	/** The live connection; the surface is unmounted before it is replaced. */
	connection: MobileConnection;
	/**
	 * The view, for `registerDomEvent`, `registerInterval` and `register`.
	 * Whatever is registered here lives until the tab closes, so a surface
	 * still releases its own listeners in {@link SessionSurface.unmount}.
	 */
	owner: Component;
	/**
	 * Calls back when the connection's state or its agents changed; returns the
	 * release. Left out where nothing is listened to (a test).
	 */
	onChange?: (listener: () => void) => () => void;
	/** Shows the other surface in this tab, for a switch of the surface's own. */
	switchSurface?: () => void;
	/**
	 * Shows another terminal of the same agent in this tab, on `surface`: a
	 * managed Codex agent's TUI once "Open in terminal" started it.
	 */
	showPane?: (paneId: string, surface?: SessionSurfaceKind) => void;
	/** This phone's settings as they are now (ADR-0015); absent, every one at its baseline (a test). */
	phone?: () => PhoneSettings;
	/** The conversation came up or went: {@link SessionSurface.toc} answers otherwise now. */
	conversationChanged?: () => void;
	/** What this phone kept from last time (`./phoneMemory.ts`); absent, nothing is kept. */
	memory?: PhoneMemory;
	/** Runs this tab's controlled Claude agent (ADR-0021) as its TUI or controlled again; absent in a test. */
	switchControlled?: (to: 'stream' | 'tui') => void;
}

/** One way of showing the agent. Mounted once into an empty container, then unmounted. */
export interface SessionSurface {
	mount(container: HTMLElement): void;
	unmount(): void;
	/** The conversation's own moves, where the surface shows one; null while it shows none. */
	conversation?(): ConversationMoves | null;
	/** The conversation's table of contents, the same object for as long as it is up; null while it shows none. */
	toc?(): MobileTocOptions | null;
	/** Where the reader is, where the surface keeps a position; null while it follows the end. */
	readingPosition?(): ReadingPosition | null;
	restoreReadingPosition?(position: ReadingPosition): void;
	/** Adds the surface's own entries to the tab's menu, while it is mounted. */
	onMenu?(menu: Menu): void;
	/** True once the surface no longer fits its pane (its role became known), so the tab builds it again. */
	outdated?(): boolean;
	/** The prompt being written, where the surface has a prompt box; null when it is empty. */
	draft?(): PromptDraft | null;
	restoreDraft?(draft: PromptDraft): void;
}

/** The phone settings a mounted surface is built with; the others take effect elsewhere. */
const SURFACE_SETTINGS = ['toolGroups', 'promptStyle', 'contextReadout', 'terminalFontSize', 'terminalTheme', 'terminalFontFamily'] as const;

function surfaceSettingsKey(phone: PhoneSettings | undefined): string {
	return phone ? JSON.stringify(SURFACE_SETTINGS.map((key) => phone[key])) : '';
}

/**
 * Where the reader was in each agent's conversation when its tab last
 * showed it (ovis item 8). A phone shows one tab at a time: opening a note
 * in the tab, or the terminal, puts the native view away, and coming back
 * should not jump to the end. Obsidian's history carries the same through
 * the tab's ephemeral state on Back. Kept on the device by the phone's
 * memory (`./tabMemory.ts`) when the host gives one, so it survives the app
 * being ended in the background (0.11.0); here, for as long as the plugin
 * runs, when it does not.
 */
const readingPositions = new Map<string, ReadingPosition>();

/** A reading position read back from Obsidian's history, or null when it is not one. */
export function parseReadingPosition(value: unknown): ReadingPosition | null {
	const record = (value ?? {}) as Partial<Record<keyof ReadingPosition, unknown>>;
	if (typeof record.turnId !== 'string' || record.turnId === '') return null;
	if (typeof record.offset !== 'number' || !Number.isFinite(record.offset)) return null;
	return { turnId: record.turnId, offset: record.offset };
}

/** What the tab's menu and the commands do in a conversation (desktop #145). */
export interface ConversationMoves {
	find(): void;
	stepTurn(direction: 1 | -1): void;
	/** Puts the cursor in the prompt box; false when there is none to take it. */
	focusPrompt(): boolean;
	canFocusPrompt(): boolean;
}

/** The session tab's commands, by the ids desktop gives them, so a binding means the same on both. */
export type SessionCommand = 'switch-render-mode' | 'find-in-conversation' | 'next-turn' | 'previous-turn' | 'focus-prompt';

export const SESSION_COMMANDS: readonly { id: SessionCommand; name: string }[] = [
	{ id: 'switch-render-mode', name: 'Switch render mode' },
	{ id: 'focus-prompt', name: 'Focus prompt box' },
	{ id: 'next-turn', name: 'Go to next turn' },
	{ id: 'previous-turn', name: 'Go to previous turn' },
	{ id: 'find-in-conversation', name: 'Find in conversation' },
];

export type SessionSurfaceFactory = (context: SessionSurfaceContext) => SessionSurface;

/** What the view needs from the plugin. */
export interface SessionViewHost {
	/** The current connection, or null while there is none. */
	connection(): MobileConnection | null;
	/** Calls back when the connection, its state or its agents changed. */
	onChange(listener: () => void): () => void;
	surfaces: Record<SessionSurfaceKind, SessionSurfaceFactory>;
	/** What the tab is called for an agent. */
	agentName(paneId: string): string;
	/** Opens the agent sheet over this tab, to look at or switch to another agent. */
	/** This phone's settings (ADR-0015), handed to each surface. */
	phone?: () => PhoneSettings;
	showAgents(): void;
	/** A tab's conversation came up or went, for the table of contents in the sidebar. */
	conversationChanged?(): void;
	/**
	 * Why there is no connection, when the plugin knows more than "not
	 * connected" (a relay that revoked this phone), with "Pair again".
	 */
	notConnected?(): { text: string; pairAgain: (() => void) | null } | null;
	/**
	 * What a tab for an agent on `host`, not the host connected now, says,
	 * with the switch to that host's runtime when this phone has it.
	 */
	elsewhere?(host: string): { text: string; switchTo: (() => void) | null };
	/** Whether the plugin is dialling, or about to: the tab says so rather than "Not connected." */
	starting?(): boolean;
	/** What this phone kept from last time, handed to each surface. */
	memory?: PhoneMemory;
	/** The view switch of a controlled Claude agent (ADR-0021), handed to each surface for its own pane. */
	switchControlled?(paneId: string, to: 'stream' | 'tui'): void;
	/** Whether the agent's session can be named from here (finding `agent-names`). */
	canRename?(paneId: string): boolean;
	/** "Rename agent": the prompt, then the rename, of the agent at `paneId` on `host` only. */
	renameAgent?(paneId: string, host: string): void;
}

function parseState(state: unknown): SessionViewState {
	const record = (state ?? {}) as Partial<Record<keyof SessionViewState, unknown>>;
	return {
		paneId: typeof record.paneId === 'string' ? record.paneId : '',
		surface: record.surface === 'terminal' ? 'terminal' : 'native',
		host: typeof record.host === 'string' ? record.host : '',
	};
}

/** Whether a tab saved for `host` shows an agent of the host connected now; a tab that names none does. */
export function sameHost(host: string | undefined, current: string | null | undefined): boolean {
	return !host || host === current;
}

export class MobileSessionView extends ItemView {
	private state: SessionViewState = { paneId: '', surface: 'native' };
	private surface: SessionSurface | null = null;
	/** The connection the mounted surface was built on; a different one means a remount. */
	private mountedOn: MobileConnection | null = null;
	/** The phone settings the mounted surface was built with ({@link SURFACE_SETTINGS}). */
	private mountedSettings = '';
	/** Runtime and pane of the mounted surface, which its reading position is kept under. */
	private mountedKey: string | null = null;
	/** The host and pane of the mounted surface, for its reading position. */
	private mountedAgent: { host: string; paneId: string } | null = null;
	private switchButton: HTMLElement | null = null;
	/** The layout numbers over the tab, while they are asked for (`layoutProbe.ts`). */
	private probeEl: HTMLElement | null = null;
	private probeTimer: number | null = null;
	/** The tab's title as last drawn, to redraw the header only when the agent's name changes. */
	private shownTitle = '';
	/** The last name the core gave this tab's pane, for while it cannot. */
	private knownTitle: { paneId: string; title: string } | null = null;
	/**
	 * The prompt being written when the surface went (a switch to the
	 * terminal, a remount), under the host and pane it was written for, until
	 * a surface with a prompt box is mounted for them again.
	 */
	private keptDraft: { key: string; draft: PromptDraft } | null = null;

	constructor(
		leaf: WorkspaceLeaf,
		private readonly host: SessionViewHost,
	) {
		super(leaf);
	}

	/** The agent this tab shows; empty while none is chosen. */
	get paneId(): string {
		return this.state.paneId;
	}

	/** The host of the agent this tab shows; empty while it has not been shown on one. */
	get hostId(): string {
		return this.state.host ?? '';
	}

	/** Whether the agent this tab shows is on the host connected now. */
	private onCurrentHost(): boolean {
		return sameHost(this.state.host, this.host.connection()?.hostId);
	}

	getViewType(): string {
		return MOBILE_SESSION_VIEW_TYPE;
	}

	getDisplayText(): string {
		const paneId = this.state.paneId;
		if (!paneId) return 'Agent';
		// Another host's core has another agent under this address, or none.
		if (!this.onCurrentHost()) return this.knownTitle?.paneId === paneId ? this.knownTitle.title : paneId;
		const name = this.host.agentName(paneId);
		// With no connection (a revoke, a drop) the core cannot name the pane
		// and the name falls back to its address: keep the last real one.
		if (name !== paneId) this.knownTitle = { paneId, title: name };
		else if (this.knownTitle?.paneId === paneId) return this.knownTitle.title;
		return name;
	}

	getIcon(): string {
		return SURFACE_ICON[this.state.surface];
	}

	getEphemeralState(): Record<string, unknown> {
		const state = super.getEphemeralState();
		const reading = this.surface?.readingPosition?.() ?? null;
		return reading ? { ...state, reading } : state;
	}

	setEphemeralState(state: unknown): void {
		super.setEphemeralState(state);
		const reading = parseReadingPosition((state as { reading?: unknown } | null)?.reading);
		if (reading) this.surface?.restoreReadingPosition?.(reading);
	}

	getState(): Record<string, unknown> {
		return { ...this.state };
	}

	async setState(state: unknown, result: ViewStateResult): Promise<void> {
		this.state = parseState(state);
		this.remount();
		await super.setState(state, result);
	}

	onOpen(): Promise<void> {
		this.contentEl.addClass('herdr-mobile-session');
		// No room for Obsidian's navigation bar while the keyboard has it out of the page.
		this.register(followSoftKeyboard(this.contentEl, this.contentEl.win));
		// Actions are added right to left: the sheet's button ends up outermost.
		this.addAction('bot', 'Show agents', () => this.host.showAgents());
		this.switchButton = this.addAction(SURFACE_ICON.terminal, 'Show terminal', () => this.switchTo());
		// A new connection (another relay address) replaces the client a
		// surface holds; a state change on the same one is the surface's own.
		this.register(
			this.host.onChange(() => {
				// Nothing mounted yet: what the tab says may have moved on ("Connecting…").
				if (this.host.connection() !== this.mountedOn || (!this.mountedOn && this.state.paneId) || this.surface?.outdated?.()) this.remount();
				this.refreshTitle();
			}),
		);
		this.guardScroll();
		// Hidden is the last a phone hears before it may end the app: keep the place now.
		this.registerDomEvent(this.contentEl.doc, 'visibilitychange', () => {
			if (this.contentEl.doc.visibilityState === 'hidden') this.keepReading();
		});
		this.remount();
		return Promise.resolve();
	}

	/** Where the reader is now, kept for the mounted agent; nothing while nothing is mounted. */
	private keepReading(): void {
		const mounted = this.mountedAgent;
		if (!mounted || !this.surface?.readingPosition) return;
		const reading = this.surface.readingPosition();
		const memory = this.host.memory;
		if (memory) memory.rememberReading(mounted.host, mounted.paneId, reading);
		else if (reading) readingPositions.set(`${mounted.host}\n${mounted.paneId}`, reading);
		else readingPositions.delete(`${mounted.host}\n${mounted.paneId}`);
	}

	/** Where the reader was in the agent's conversation, as {@link keepReading} kept it. */
	private keptReading(host: string, paneId: string): ReadingPosition | null {
		const memory = this.host.memory;
		return memory ? memory.reading(host, paneId) : (readingPositions.get(`${host}\n${paneId}`) ?? null);
	}

	onClose(): Promise<void> {
		this.hideProbe();
		this.unmount();
		return Promise.resolve();
	}

	onPaneMenu(menu: Menu, source: string): void {
		super.onPaneMenu(menu, source);
		// What the tab shows, as desktop's render mode menu offers it (#104).
		for (const kind of ['native', 'terminal'] as const) {
			menu.addItem((item) =>
				item
					.setSection('herdr-view')
					.setTitle(PANE_VIEW_NAMES[kind])
					.setIcon(SURFACE_ICON[kind])
					.setChecked(this.state.surface === kind)
					.onClick(() => this.switchTo(kind)),
			);
		}
		const moves = this.conversation();
		if (moves) {
			menu.addItem((item) =>
				item
					.setSection('herdr-conversation')
					.setTitle('Find in conversation')
					.setIcon('search')
					.onClick(() => moves.find()),
			);
			menu.addItem((item) =>
				item
					.setSection('herdr-conversation')
					.setTitle('Previous turn')
					.setIcon('arrow-up')
					.onClick(() => moves.stepTurn(-1)),
			);
			menu.addItem((item) =>
				item
					.setSection('herdr-conversation')
					.setTitle('Next turn')
					.setIcon('arrow-down')
					.onClick(() => moves.stepTurn(1)),
			);
		}
		this.surface?.onMenu?.(menu);
		const paneId = this.state.paneId;
		// Another host's core may have another agent at this address.
		const host = this.state.host ?? '';
		if (paneId && this.onCurrentHost() && this.host.renameAgent && this.host.canRename?.(paneId)) {
			menu.addItem((item) =>
				item
					.setSection('herdr-agent')
					.setTitle('Rename agent')
					.setIcon('pencil')
					.onClick(() => this.host.renameAgent?.(paneId, host)),
			);
		}
		menu.addItem((item) =>
			item
				.setTitle(this.probeTimer === null ? 'Show layout numbers' : 'Hide layout numbers')
				.setIcon('ruler')
				.onClick(() => (this.probeTimer === null ? this.showProbe() : this.hideProbe())),
		);
	}

	/**
	 * Puts back any box in the tab that has no scrollbar but was scrolled.
	 * Focusing a text box while the soft keyboard comes up makes the WebView
	 * scroll the box into view, and it picks the nearest box that can be
	 * scrolled by code, scrollbar or not: xterm's hidden input scrolled the
	 * terminal host by a third of the screen, and once the terminal had
	 * refitted nothing scrolled it back, so the session sat shifted off the
	 * screen. The turns and xterm's viewport, which do scroll, are left alone.
	 * Scroll events do not bubble, so one listener in the capture phase sees
	 * them all.
	 */
	private guardScroll(): void {
		const putBack = (el: HTMLElement): void => {
			if (el.scrollTop === 0 && el.scrollLeft === 0) return;
			const overflow = el.win.getComputedStyle(el).overflowY;
			if (el === this.contentEl || overflow === 'hidden' || overflow === 'clip' || overflow === 'visible') {
				el.scrollTop = 0;
				el.scrollLeft = 0;
			}
		};
		this.registerDomEvent(
			this.contentEl,
			'scroll',
			(event) => {
				if (event.target instanceof HTMLElement) putBack(event.target);
			},
			{ capture: true },
		);
		// The leaf's own box above the tab, which Obsidian never scrolls either.
		const leafContent = this.contentEl.parentElement;
		if (leafContent) {
			this.registerDomEvent(leafContent, 'scroll', () => {
				leafContent.scrollTop = 0;
			});
		}
		const win = this.contentEl.win;
		this.registerDomEvent(win, 'scroll', () => {
			if (win.scrollY !== 0 && this.app.workspace.getActiveViewOfType(MobileSessionView) === this) {
				win.scrollTo(0, 0);
			}
		});
	}

	/** Redraws the tab's header once the agent's name is known or changes. */
	private refreshTitle(): void {
		const title = this.getDisplayText();
		if (title === this.shownTitle) return;
		this.shownTitle = title;
		// The view's own header (the only one a phone shows), then the tab's.
		// Neither is in the typings: `updateHeader` redraws only the tab, and
		// the header's title is the view's `titleEl`.
		(this as unknown as { titleEl?: HTMLElement }).titleEl?.setText(title);
		(this.leaf as WorkspaceLeaf & { updateHeader?: () => void }).updateHeader?.();
	}

	/** Shows `to` in this tab, the other surface when left out, and keeps the choice. */
	/**
	 * The phone's settings, or the synced ones under them, changed: build the
	 * surface again when one it is built with changed, keeping the prompt
	 * being written. A notice setting or a synced pin leaves the tab alone.
	 */
	settingsChanged(): void {
		if (surfaceSettingsKey(this.host.phone?.()) === this.mountedSettings) return;
		this.remount();
	}

	switchTo(to: SessionSurfaceKind = otherSurface(this.state.surface)): void {
		if (to === this.state.surface) return;
		this.state = { ...this.state, surface: to };
		this.remount();
		this.app.workspace.requestSaveLayout();
	}

	/**
	 * Shows `paneId` on `to` in this tab, on the same host, and keeps the
	 * choice. It is another terminal of the same agent (a managed Codex TUI, a
	 * controlled agent's other face), so the prompt being written goes with it.
	 */
	showPane(paneId: string, to: SessionSurfaceKind = this.state.surface): void {
		if (!paneId || (paneId === this.state.paneId && to === this.state.surface)) return;
		const mounted = this.mountedAgent;
		this.unmount();
		const kept = this.keptDraft;
		if (mounted && kept?.key === `${mounted.host}\n${mounted.paneId}`) this.keptDraft = { key: `${mounted.host}\n${paneId}`, draft: kept.draft };
		this.state = { ...this.state, paneId, surface: to };
		this.remount();
		this.app.workspace.requestSaveLayout();
	}

	/** The conversation's moves of the surface in front; null where it shows none. */
	conversation(): ConversationMoves | null {
		return this.surface?.conversation?.() ?? null;
	}

	/** The table of contents of the conversation in front; null where the tab shows none. */
	toc(): MobileTocOptions | null {
		return this.surface?.toc?.() ?? null;
	}

	/**
	 * Runs or checks one of the tab's commands: the render mode switch
	 * anywhere there is an agent, the rest while a conversation is shown.
	 */
	command(id: SessionCommand, checking: boolean): boolean {
		if (id === 'switch-render-mode') {
			if (!this.state.paneId) return false;
			if (!checking) this.switchTo();
			return true;
		}
		const moves = this.conversation();
		if (!moves) return false;
		if (id === 'focus-prompt') return checking ? moves.canFocusPrompt() : moves.focusPrompt();
		if (checking) return true;
		if (id === 'find-in-conversation') moves.find();
		else moves.stepTurn(id === 'next-turn' ? 1 : -1);
		return true;
	}

	/** Which surface is in front. */
	get surfaceKind(): SessionSurfaceKind {
		return this.state.surface;
	}

	private showProbe(): void {
		if (this.probeTimer !== null) return;
		this.drawProbe();
		// The keyboard moving is what is being looked at, so this follows it
		// closely; it runs only while the numbers are shown.
		this.probeTimer = this.registerInterval(this.contentEl.win.setInterval(() => this.drawProbe(), 300));
	}

	private hideProbe(): void {
		if (this.probeTimer !== null) this.contentEl.win.clearInterval(this.probeTimer);
		this.probeTimer = null;
		this.probeEl?.remove();
		this.probeEl = null;
	}

	private drawProbe(): void {
		if (!this.probeEl || !this.probeEl.isConnected) {
			this.probeEl = this.contentEl.createDiv({ cls: 'herdr-mobile-layout-probe' });
		}
		this.probeEl.setText(layoutLines({ window: this.contentEl.win, contentEl: this.contentEl }).join('\n'));
	}

	private unmount(): void {
		// The key of what was mounted: a new state is already in place when a
		// change of agent remounts.
		const key = this.mountedKey;
		this.mountedKey = null;
		// The prompt being written stays with the tab (ovis: a switch to the
		// terminal and back, a settings remount), never with another agent.
		if (key && this.surface?.draft) {
			const draft = this.surface.draft();
			this.keptDraft = draft ? { key, draft } : null;
		}
		this.keepReading();
		this.mountedAgent = null;
		this.surface?.unmount();
		this.surface = null;
		this.mountedOn = null;
		this.contentEl.empty();
	}

	private remount(): void {
		this.unmount();
		const { paneId, surface } = this.state;
		// The button shows the surface it switches to.
		if (this.switchButton) drawSwitch(this.switchButton, otherSurface(surface));
		const connection = this.host.connection();
		if (!paneId || !connection) {
			const why = paneId ? this.host.notConnected?.() ?? null : null;
			const empty = this.contentEl.createDiv({
				cls: 'herdr-mobile-session-empty',
				text: why?.text ?? (paneId ? (this.host.starting?.() ? 'Connecting…' : 'Not connected.') : 'No agent is chosen.'),
			});
			const pairAgain = why?.pairAgain;
			if (pairAgain) {
				const button = empty.createDiv().createEl('button', { cls: 'mod-cta', text: 'Pair again' });
				button.addEventListener('click', () => pairAgain());
			}
			return;
		}
		if (!sameHost(this.state.host, connection.hostId)) {
			this.showElsewhere(this.state.host ?? '', connection);
			return;
		}
		if (!this.state.host) {
			// A tab saved before tabs named their host: it is this one's now.
			this.state = { ...this.state, host: connection.hostId };
			this.app.workspace.requestSaveLayout();
		}
		this.refreshTitle();
		this.mountedOn = connection;
		this.mountedSettings = surfaceSettingsKey(this.host.phone?.());
		this.surface = this.host.surfaces[surface]({
			app: this.app,
			paneId,
			connection,
			owner: this,
			onChange: (listener) => this.host.onChange(listener),
			switchSurface: () => this.switchTo(),
			showPane: (pane, to) => this.showPane(pane, to),
			conversationChanged: () => this.host.conversationChanged?.(),
			...(this.host.phone ? { phone: this.host.phone } : {}),
			...(this.host.memory ? { memory: this.host.memory } : {}),
			...(this.host.switchControlled ? { switchControlled: (to: 'stream' | 'tui') => this.host.switchControlled?.(paneId, to) } : {}),
		});
		this.surface.mount(this.contentEl.createDiv({ cls: `herdr-mobile-surface herdr-mobile-surface-${surface}` }));
		const key = `${connection.hostId}\n${paneId}`;
		this.mountedKey = key;
		this.mountedAgent = { host: connection.hostId, paneId };
		const reading = this.keptReading(connection.hostId, paneId);
		if (reading) this.surface.restoreReadingPosition?.(reading);
		const kept = this.keptDraft;
		if (kept?.key === key && this.surface.restoreDraft) {
			this.keptDraft = null;
			this.surface.restoreDraft(kept.draft);
		}
	}

	/**
	 * The tab's agent is on another host than the one connected now: nothing
	 * is mounted, since the same address here is another terminal, and the
	 * tab says where its agent is.
	 */
	private showElsewhere(host: string, connection: MobileConnection): void {
		this.mountedOn = connection;
		this.refreshTitle();
		const elsewhere = this.host.elsewhere?.(host) ?? {
			text: 'This agent is on another host than the one this phone is connected to now.',
			switchTo: null,
		};
		const empty = this.contentEl.createDiv({ cls: 'herdr-mobile-session-empty', text: elsewhere.text });
		const switchTo = elsewhere.switchTo;
		if (switchTo) {
			const button = empty.createDiv().createEl('button', { cls: 'mod-cta', text: 'Switch to it' });
			button.addEventListener('click', () => switchTo());
		}
	}
}
