/**
 * A managed Codex agent's terminal on a phone (spec 0.12.0, §7 rule 2,
 * §10.1), as the desktop tab treats it:
 *
 * - A row that is the App Server alone is never attached: its output is no
 *   conversation. The terminal surface says why instead
 *   (`HcManagedAgents.terminalPlaceholder`), with **Open in terminal** where
 *   the TUI can be started again on the same thread.
 * - **Open in terminal** starts the binding's TUI when it is missing, then
 *   shows it in this tab; any other pane only switches surface.
 */

import { Notice } from 'obsidian';
import { managedAgentsOf, TERMINAL_CLOSED_PLACEHOLDER } from '../hc/managedAgents';
import type { SessionSurface, SessionSurfaceContext, SessionSurfaceFactory } from './sessionView';

/**
 * "Open in terminal" from a tab: a managed agent's TUI, started when it is
 * missing, shown in the tab; a problem is said and nothing switches. Any
 * other pane is `fallback`, the plain switch.
 */
export async function openInTerminalHere(
	context: Pick<SessionSurfaceContext, 'connection' | 'paneId' | 'showPane'>,
	fallback: () => void,
	notify: (message: string) => void = (message) => void new Notice(message),
): Promise<void> {
	const managed = managedAgentsOf(context.connection.scope);
	let opened: Awaited<ReturnType<NonNullable<typeof managed>['openTerminal']>> = null;
	try {
		opened = managed ? await managed.openTerminal(context.paneId) : null;
	} catch (error) {
		notify(`Gjetr: ${error instanceof Error ? error.message : String(error)}`);
		return;
	}
	if (opened === null) {
		fallback();
		return;
	}
	if ('problem' in opened) {
		notify(`Gjetr: ${opened.problem}`);
		return;
	}
	if (context.showPane) context.showPane(opened.address, 'terminal');
	else fallback();
}

/** What the terminal surface shows for a managed agent's App Server row, in place of its output. */
export class ManagedPlaceholderSurface implements SessionSurface {
	constructor(
		private readonly context: SessionSurfaceContext,
		private readonly text: string,
	) {}

	mount(container: HTMLElement): void {
		const el = container.createDiv({ cls: 'herdr-mobile-session-empty', text: this.text });
		// Only a TUI that closed can be opened again; before the first message, or with the server stopped, there is none.
		if (this.text !== TERMINAL_CLOSED_PLACEHOLDER) return;
		const button = el.createDiv().createEl('button', { cls: 'mod-cta', text: 'Open in terminal' });
		this.context.owner.registerDomEvent(button, 'click', () => {
			void openInTerminalHere(this.context, () => undefined);
		});
	}

	unmount(): void {
		// Nothing of its own: the view empties the container.
	}
}

/**
 * The terminal surface for a pane: the placeholder for a managed agent's
 * App Server row, else `terminal`. A tab restored before the agent list was
 * read cannot tell yet: its terminal is outdated once the pane turns out to
 * be an App Server, and the tab builds the placeholder instead.
 */
export function managedAwareTerminal(terminal: SessionSurfaceFactory): SessionSurfaceFactory {
	return (context) => {
		const placeholder = (): string | null => managedAgentsOf(context.connection.scope)?.terminalPlaceholder(context.paneId) ?? null;
		const text = placeholder();
		if (text !== null) return new ManagedPlaceholderSurface(context, text);
		const surface = terminal(context);
		surface.outdated = () => placeholder() !== null;
		return surface;
	};
}
