/**
 * The agent sheet (ADR-0013): the agent list in mobile mode, a sheet that
 * slides up from the bottom over whatever is on screen and closes again.
 *
 * A `Modal` and not a `Menu`: a menu is rows of title and icon only, and the
 * list needs status, grouping and room to grow. `styles.css` pins the modal to
 * the bottom edge on mobile.
 */
import { Modal } from 'obsidian';

export class AgentSheet extends Modal {
	onOpen(): void {
		this.modalEl.addClass('herdr-agent-sheet');
		this.setTitle('Agents');
		this.contentEl.createDiv({
			cls: 'herdr-agent-sheet-empty',
			text: 'Not connected. Connecting from this device is not built yet.',
		});
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
