/**
 * One agent's session in the main area on mobile (ADR-0013): a tab with two
 * surfaces, the native view and the terminal, switched from the header.
 *
 * This file is only the shell: the leaf, its state, the header and the switch.
 * What a surface draws is its own module (`nativeSurface.ts`,
 * `terminalSurface.ts`), built from a {@link SessionSurfaceFactory}, so the
 * two can be worked on apart.
 */
import { ItemView, type App, type Component, type ViewStateResult, type WorkspaceLeaf } from 'obsidian';
import type { MobileConnection } from './connection';

export const MOBILE_SESSION_VIEW_TYPE = 'herdr-mobile-session';

export type SessionSurfaceKind = 'native' | 'terminal';

/** The leaf's saved state: which agent, and which surface is in front. */
export interface SessionViewState {
	paneId: string;
	surface: SessionSurfaceKind;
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
}

/** One way of showing the agent. Mounted once into an empty container, then unmounted. */
export interface SessionSurface {
	mount(container: HTMLElement): void;
	unmount(): void;
}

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
	showAgents(): void;
}

const SURFACE_ICON: Record<SessionSurfaceKind, string> = {
	native: 'message-square',
	terminal: 'terminal',
};

function parseState(state: unknown): SessionViewState {
	const record = (state ?? {}) as Partial<Record<keyof SessionViewState, unknown>>;
	return {
		paneId: typeof record.paneId === 'string' ? record.paneId : '',
		surface: record.surface === 'terminal' ? 'terminal' : 'native',
	};
}

export class MobileSessionView extends ItemView {
	private state: SessionViewState = { paneId: '', surface: 'native' };
	private surface: SessionSurface | null = null;
	/** The connection the mounted surface was built on; a different one means a remount. */
	private mountedOn: MobileConnection | null = null;
	private switchButton: HTMLElement | null = null;

	constructor(
		leaf: WorkspaceLeaf,
		private readonly host: SessionViewHost,
	) {
		super(leaf);
	}

	getViewType(): string {
		return MOBILE_SESSION_VIEW_TYPE;
	}

	getDisplayText(): string {
		return this.state.paneId ? this.host.agentName(this.state.paneId) : 'Agent';
	}

	getIcon(): string {
		return SURFACE_ICON[this.state.surface];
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
		// Actions are added right to left: the sheet's button ends up outermost.
		this.addAction('bot', 'Show agents', () => this.host.showAgents());
		this.switchButton = this.addAction('terminal', 'Switch view', () => {
			this.state = { ...this.state, surface: this.state.surface === 'native' ? 'terminal' : 'native' };
			this.remount();
			this.app.workspace.requestSaveLayout();
		});
		// A new connection (another relay address) replaces the client a
		// surface holds; a state change on the same one is the surface's own.
		this.register(
			this.host.onChange(() => {
				if (this.host.connection() !== this.mountedOn) this.remount();
			}),
		);
		this.remount();
		return Promise.resolve();
	}

	onClose(): Promise<void> {
		this.unmount();
		return Promise.resolve();
	}

	private unmount(): void {
		this.surface?.unmount();
		this.surface = null;
		this.mountedOn = null;
		this.contentEl.empty();
	}

	private remount(): void {
		this.unmount();
		const { paneId, surface } = this.state;
		// The button shows the surface it switches to.
		this.switchButton?.setAttribute('aria-label', surface === 'native' ? 'Show terminal' : 'Show native view');
		const connection = this.host.connection();
		if (!paneId || !connection) {
			this.contentEl.createDiv({
				cls: 'herdr-mobile-session-empty',
				text: paneId ? 'Not connected.' : 'No agent is chosen.',
			});
			return;
		}
		this.mountedOn = connection;
		this.surface = this.host.surfaces[surface]({ app: this.app, paneId, connection, owner: this });
		this.surface.mount(this.contentEl.createDiv({ cls: `herdr-mobile-surface herdr-mobile-surface-${surface}` }));
	}
}
