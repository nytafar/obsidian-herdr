/**
 * The mobile half of the plugin (ADR-0012): what runs in Obsidian on a phone
 * or tablet, where nothing can start a process or open a Unix socket.
 *
 * Nothing under `src/mobile/` may import `node:*`, `electron` or the desktop
 * plugin, and nothing it imports may need them at load: the lint rule for this
 * folder and the bundle test hold that line.
 *
 * This first step only proves the loading split: the half loads, and the agent
 * sheet opens from the ribbon menu and from a command. It reads and writes no
 * settings, so a synced `data.json` is left exactly as desktop wrote it.
 */
import { Plugin } from 'obsidian';
import { AgentSheet } from './agentSheet';

export default class GjetrMobilePlugin extends Plugin {
	/** Which half this class is; the bundle test reads it, since minifying renames the class. */
	static readonly half = 'mobile';

	onload(): void {
		// On a phone the ribbon is the menu behind the last button of the
		// navigation bar; the user can make this item its quick access.
		this.addRibbonIcon('bot', 'Show agents', () => this.showAgents());
		// The same id as the desktop command, so a hotkey or a mobile quick
		// action chosen on one device means the same thing on the other.
		this.addCommand({
			id: 'show-agents',
			name: 'Show agents',
			callback: () => this.showAgents(),
		});
	}

	private showAgents(): void {
		new AgentSheet(this.app).open();
	}
}
