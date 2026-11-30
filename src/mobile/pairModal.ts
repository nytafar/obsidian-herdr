/**
 * Pairing on the phone (spec-relay-daemon, section 3): the question a
 * pairing link asks before anything happens, and the field to paste a link
 * into by hand, for a phone whose camera does not open `obsidian://` links
 * (unverified on iOS, open question 4).
 *
 * The pairing itself is the plugin's (`./plugin.ts`); these only ask and
 * show how it went.
 */
import { Modal, Setting, type App } from 'obsidian';
import { PAIR_ACTION, parsePairLinkText, relayFingerprint, type PairLink } from '../relay/protocol';
import type { ReplacedPairing } from './relayPairing';

const PAIR_LINK_PREFIX = `obsidian://${PAIR_ACTION}`;

/** What the question shows while it waits, and after. */
type PairPhase = { state: 'asking' } | { state: 'pairing' } | { state: 'failed'; message: string };

/** "Pair this phone with <host>?", then the pairing, then done or why not. */
export class PairConfirmModal extends Modal {
	private phase: PairPhase = { state: 'asking' };

	constructor(
		app: App,
		private readonly link: PairLink,
		/** Runs the pairing; resolves to null when it worked, else what to say. */
		private readonly pair: (link: PairLink) => Promise<string | null>,
		/** The pairing this one would replace, said before anything is overwritten. */
		private readonly replaces: ReplacedPairing | null = null,
	) {
		super(app);
	}

	onOpen(): void {
		this.modalEl.addClass('herdr-pair-modal');
		this.render();
	}

	onClose(): void {
		this.contentEl.empty();
	}

	private render(): void {
		const { contentEl, link } = this;
		contentEl.empty();
		this.setTitle(`Pair this phone with ${link.hostLabel}?`);
		const facts = contentEl.createDiv({ cls: 'herdr-pair-facts' });
		facts.createDiv({ text: `Host: ${link.hostLabel}` });
		facts.createDiv({ text: `This phone: ${link.deviceName}` });
		facts.createDiv({ cls: 'herdr-pair-url', text: link.url });
		facts.createDiv({ text: `Relay key: ${relayFingerprint(link.relayKey)}` });
		if (link.vaultPath) facts.createDiv({ text: `Vault on ${link.hostLabel}: ${link.vaultPath}` });
		if (link.space) facts.createDiv({ text: `Space: ${link.space}` });
		const { replaces } = this;
		if (replaces) {
			contentEl.createDiv({
				cls: 'herdr-pair-error mod-warning',
				text: replaces.keyChanged
					? `This replaces the pairing with ${replaces.hostLabel} (${replaces.url}) by a different relay. Only continue if you made this pairing code yourself, and its relay key matches the one the desktop shows.`
					: `This moves the pairing with ${replaces.hostLabel} from ${replaces.url} to the address above.`,
			});
		}
		contentEl.createDiv({
			cls: 'herdr-pair-note',
			text: 'This phone gets a key of its own for this relay, kept on this device only. Its agents become reachable from here.',
		});
		if (this.phase.state === 'failed') {
			contentEl.createDiv({ cls: 'herdr-pair-error mod-warning', text: this.phase.message });
		}
		const pairing = this.phase.state === 'pairing';
		new Setting(contentEl)
			.addButton((button) => button.setButtonText('Cancel').onClick(() => this.close()))
			.addButton((button) =>
			{
				button
					.setButtonText(
						pairing
							? 'Pairing…'
							: this.phase.state === 'failed'
								? 'Try again'
								: this.replaces?.keyChanged
									? 'Replace pairing'
									: 'Pair',
					)
					.setDisabled(pairing)
					.onClick(() => void this.run());
				if (this.replaces?.keyChanged) button.buttonEl.addClass('mod-warning');
				else button.setCta();
			});
	}

	private async run(): Promise<void> {
		if (this.phase.state === 'pairing') return;
		this.phase = { state: 'pairing' };
		this.render();
		const failure = await this.pair(this.link);
		if (failure === null) {
			this.close();
			return;
		}
		this.phase = { state: 'failed', message: failure };
		this.render();
	}
}

/** A field for a pairing link, pasted by hand; a link that reads goes on to the question. */
export class PastePairLinkModal extends Modal {
	constructor(
		app: App,
		private readonly onLink: (link: PairLink) => void,
		/** Why the field is shown: after a revoke, say so. */
		private readonly why: string | null = null,
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		this.modalEl.addClass('herdr-pair-modal');
		this.setTitle('Pair with a relay');
		if (this.why) contentEl.createDiv({ cls: 'herdr-pair-error mod-warning', text: this.why });
		contentEl.createDiv({
			cls: 'herdr-pair-note',
			text: 'On the desktop, click the phone icon at the top of Gjetr\'s agent list and show a pairing code. Scan it with this phone\'s camera, or copy its link and paste it here.',
		});
		let text = '';
		const error = contentEl.createDiv({ cls: 'herdr-pair-error mod-warning' });
		new Setting(contentEl).setName('Pairing link').addTextArea((area) => {
			area.setPlaceholder('Pairing link').onChange((value) => {
				text = value;
				error.setText('');
			});
			area.inputEl.addClass('herdr-pair-link-field');
		});
		new Setting(contentEl)
			.addButton((button) => button.setButtonText('Cancel').onClick(() => this.close()))
			.addButton((button) =>
				button
					.setButtonText('Continue')
					.setCta()
					.onClick(() => {
						const link = parsePairLinkText(text);
						if (!link) {
							error.setText(
								text.trim().toLowerCase().startsWith(PAIR_LINK_PREFIX)
									? 'This pairing link is incomplete or damaged. Copy it again from the desktop.'
									: `That is not a pairing link. A pairing link starts with ${PAIR_LINK_PREFIX}.`,
							);
							return;
						}
						this.close();
						this.onLink(link);
					}),
			);
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
