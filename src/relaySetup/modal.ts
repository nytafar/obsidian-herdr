/**
 * "Set up phone access" as one modal with a checklist (spec-relay-daemon,
 * section 5). What each step says and which one can be acted on is
 * `./flow.ts`; this draws the model and maps a click to the flow's action.
 * The pairing code is an SVG from `./qr.ts`. No inline styles and no markup
 * strings: classes in `styles.css`.
 */
import { App, Modal, setIcon } from 'obsidian';
import {
	DEFAULT_DEVICE_NAME,
	type DeviceInfo,
	type InstallOffer,
	type RelaySetupFlow,
	type RelaySetupModel,
	type SetupStep,
	type StepState,
} from './flow';
import { parsePairLinkText, relayFingerprint } from '../relay/protocol';
import { drawQr } from './qr';

const STEP_ICONS: Record<StepState, string> = {
	done: 'check-circle',
	warning: 'alert-triangle',
	todo: 'circle-dot',
	waiting: 'circle',
	checking: 'loader',
};

const STEP_LABELS: Record<StepState, string> = {
	done: 'Done',
	warning: 'Done, with a warning',
	todo: 'To do',
	waiting: 'Waiting for an earlier step',
	checking: 'Checking',
};

/** `m:ss` until `at`. */
export function countdown(at: number, now: number): string {
	const left = Math.max(0, Math.round((at - now) / 1000));
	return `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
}

function when(iso: string | null): string {
	if (!iso) return 'never';
	const date = new Date(iso);
	return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

export class RelaySetupModal extends Modal {
	private unsubscribe: (() => void) | null = null;
	private ticker: number | null = null;
	private countdownEl: HTMLElement | null = null;
	private deviceName = DEFAULT_DEVICE_NAME;
	/** The device whose Revoke asks "sure?" now. */
	private confirming: string | null = null;
	private shown = false;

	constructor(
		app: App,
		private readonly flow: RelaySetupFlow,
		private readonly offers: () => { terminal: string | null; askClaude: string | null; terminalLabel?: string },
	) {
		super(app);
	}

	/** Closes it when it is open: the plugin's unload, which may come after. */
	closeIfOpen(): void {
		if (this.shown) this.close();
	}

	override onOpen(): void {
		this.shown = true;
		this.modalEl.addClass('herdr-relay-setup');
		this.unsubscribe = this.flow.subscribe(() => this.draw());
		this.ticker = window.setInterval(() => this.tick(), 1000);
		this.draw();
		void this.flow.refresh();
	}

	override onClose(): void {
		this.shown = false;
		this.unsubscribe?.();
		this.unsubscribe = null;
		if (this.ticker !== null) window.clearInterval(this.ticker);
		this.ticker = null;
		this.flow.dispose();
		this.contentEl.empty();
	}

	private tick(): void {
		const model = this.flow.model();
		if (this.countdownEl && model.pair.state === 'showing') {
			this.countdownEl.setText(`Expires in ${countdown(model.pair.expiresAt, Date.now())}`);
		}
	}

	private draw(): void {
		const model = this.flow.model();
		const { contentEl } = this;
		contentEl.empty();
		this.countdownEl = null;
		this.setTitle(`Phone access: ${model.runtimeName}`);
		contentEl.createDiv({
			cls: 'herdr-relay-setup-intro',
			text: `gjetr-relay lets Gjetr on your phone reach this runtime over your tailnet, with a key paired per device. Each step runs gjetr-relay on ${model.where}.`,
		});
		const list = contentEl.createDiv({ cls: 'herdr-relay-steps' });
		for (const step of model.steps) this.drawStep(list, step, model);
		const footer = contentEl.createDiv({ cls: 'herdr-relay-setup-footer' });
		const again = footer.createEl('button', { text: 'Check again' });
		again.disabled = model.busy;
		again.addEventListener('click', () => void this.flow.refresh());
		contentEl.createDiv({
			cls: 'herdr-relay-setup-note',
			text: 'Not done here: installing Tailscale, logging in, and enabling HTTPS on the tailnet. They need your account or root; each failed check says how.',
		});
	}

	private drawStep(parent: HTMLElement, step: SetupStep, model: RelaySetupModel): void {
		const el = parent.createDiv({ cls: ['herdr-relay-step', `mod-${step.state}`] });
		const head = el.createDiv({ cls: 'herdr-relay-step-head' });
		const mark = head.createSpan({ cls: 'herdr-relay-step-mark', attr: { 'aria-label': STEP_LABELS[step.state] } });
		setIcon(mark, STEP_ICONS[step.state]);
		head.createSpan({ cls: 'herdr-relay-step-title', text: step.title });
		const body = el.createDiv({ cls: 'herdr-relay-step-body' });
		for (const line of step.lines) body.createDiv({ cls: 'herdr-relay-step-line', text: line });
		if (step.install) this.drawInstall(body, step.install);
		if (step.warning) {
			const warning = body.createDiv({ cls: 'herdr-relay-step-warning' });
			warning.createDiv({ text: step.warning.text });
			if (step.warning.copy) this.copyable(warning, step.warning.copy);
		}
		for (const fix of step.fixes ?? []) {
			const row = body.createDiv({ cls: 'herdr-relay-step-fix' });
			row.createDiv({ text: fix.message });
			if (fix.copy) this.copyable(row, fix.copy);
			if (fix.url) row.createEl('a', { href: fix.url, text: fix.url });
		}
		if (step.button) {
			const { action, label } = step.button;
			const button = body.createEl('button', { cls: 'mod-cta', text: label });
			button.disabled = model.busy;
			button.addEventListener('click', () => {
				switch (action) {
					case 'start-service':
						void this.flow.startService();
						break;
					case 'publish':
						void this.flow.publish();
						break;
					case 'open-get-started':
						this.close();
						this.flow.openGetStarted();
						break;
					case 'check-again':
						void this.flow.refresh();
						break;
				}
			});
		}
		if (step.id === 'pair') this.drawPair(body, model);
		if (step.id === 'devices') this.drawDevices(body, model.devices, model.busy);
	}

	/** A command in a box, with Copy beside it. */
	private copyable(parent: HTMLElement, command: string): void {
		const row = parent.createDiv({ cls: 'herdr-relay-command' });
		row.createEl('code', { text: command });
		const copy = row.createEl('button', { text: 'Copy' });
		copy.addEventListener('click', () => void this.flow.copy(command));
	}

	/** The installer, three ways, as Get started offers hc's. */
	private drawInstall(parent: HTMLElement, offer: InstallOffer): void {
		const box = parent.createDiv({ cls: 'herdr-relay-install' });
		box.createDiv({ cls: 'herdr-relay-step-line', text: offer.label === 'Update' ? 'Update with:' : 'Install with:' });
		const row = box.createDiv({ cls: 'herdr-relay-command' });
		row.createEl('code', { text: offer.command });
		const actions = box.createDiv({ cls: 'herdr-relay-actions' });
		const copy = actions.createEl('button', { text: 'Copy' });
		copy.addEventListener('click', () => void this.flow.copy(offer.command));
		const offers = this.offers();
		const terminal = actions.createEl('button', { text: offers.terminalLabel ?? 'Run in a terminal tab' });
		terminal.disabled = offers.terminal !== null;
		terminal.addEventListener('click', () => {
			this.close();
			void this.flow.runInstallerInTerminal();
		});
		const ask = actions.createEl('button', { text: 'Ask Claude' });
		ask.disabled = offers.askClaude !== null;
		ask.addEventListener('click', () => {
			this.close();
			void this.flow.askClaudeToInstall();
		});
		for (const reason of [offers.terminal, offers.askClaude]) {
			if (reason) box.createDiv({ cls: 'herdr-relay-reason', text: reason });
		}
		if (offers.askClaude === null) {
			box.createDiv({ cls: 'herdr-relay-reason', text: 'Claude asks before it runs the command; nothing runs until you allow it.' });
		}
		if (offer.terminalCommand !== offer.command) {
			box.createDiv({ cls: 'herdr-relay-reason', text: `The terminal tab runs: ${offer.terminalCommand}` });
		}
	}

	private drawPair(parent: HTMLElement, model: RelaySetupModel): void {
		if (!model.canPair) return;
		const pair = model.pair;
		if (pair.state === 'showing') {
			const box = parent.createDiv({ cls: 'herdr-relay-pair' });
			box.createDiv({
				cls: 'herdr-relay-step-line',
				text: `Scan this with the phone's camera to pair it as ${pair.deviceName}. Or copy the link and paste it in Gjetr on the phone ("Pair with a relay").`,
			});
			drawQr(box, pair.link);
			const link = box.createDiv({ cls: 'herdr-relay-command' });
			link.createEl('code', { cls: 'herdr-relay-link', text: pair.link });
			const copy = link.createEl('button', { text: 'Copy link' });
			copy.addEventListener('click', () => void this.flow.copy(pair.link, 'The pairing link'));
			const relayKey = parsePairLinkText(pair.link)?.relayKey;
			if (relayKey) {
				box.createDiv({
					cls: 'herdr-relay-step-line',
					text: `Relay key: ${relayFingerprint(relayKey)}. The phone shows the same before it pairs.`,
				});
			}
			this.countdownEl = box.createDiv({
				cls: 'herdr-relay-countdown',
				text: `Expires in ${countdown(pair.expiresAt, Date.now())}`,
			});
			const cancel = box.createEl('button', { text: 'Cancel' });
			cancel.addEventListener('click', () => {
				this.flow.cancelPair();
				this.draw();
			});
			return;
		}
		if (pair.state === 'paired') {
			parent.createDiv({ cls: 'herdr-relay-paired', text: `Paired: ${pair.device.name}` });
		} else if (pair.state === 'expired') {
			parent.createDiv({ cls: 'herdr-relay-step-line', text: 'The pairing code expired before a phone used it.' });
		} else if (pair.state === 'failed') {
			parent.createDiv({ cls: 'herdr-relay-step-warning', text: pair.message });
		} else if (pair.state === 'starting') {
			parent.createDiv({ cls: 'herdr-relay-step-line', text: 'Asking the relay for a pairing code…' });
			return;
		}
		const row = parent.createDiv({ cls: 'herdr-relay-actions' });
		const input = row.createEl('input', {
			type: 'text',
			cls: 'herdr-relay-device-name',
			attr: { 'aria-label': 'Device name', placeholder: DEFAULT_DEVICE_NAME },
		});
		input.value = this.deviceName;
		input.addEventListener('input', () => {
			this.deviceName = input.value;
		});
		const show = row.createEl('button', {
			cls: 'mod-cta',
			text: pair.state === 'expired' || pair.state === 'paired' ? 'Show a new pairing code' : 'Show pairing code',
		});
		show.addEventListener('click', () => void this.flow.pair(this.deviceName));
	}

	private drawDevices(parent: HTMLElement, devices: readonly DeviceInfo[], busy: boolean): void {
		for (const device of devices) {
			const row = parent.createDiv({ cls: device.revokedAt ? ['herdr-relay-device', 'is-revoked'] : 'herdr-relay-device' });
			const text = row.createDiv({ cls: 'herdr-relay-device-text' });
			text.createDiv({ cls: 'herdr-relay-device-name-line', text: device.name || device.id });
			const facts = device.revokedAt
				? `Revoked ${when(device.revokedAt)}`
				: `Paired ${when(device.pairedAt)} · last seen ${when(device.lastSeen)}${device.sessions > 0 ? ` · ${device.sessions} open` : ''}`;
			text.createDiv({ cls: 'herdr-relay-device-facts', text: facts });
			if (device.revokedAt) continue;
			if (this.confirming === device.id) {
				const sure = row.createEl('button', { cls: 'mod-warning', text: `Revoke ${device.name || 'it'}` });
				sure.disabled = busy;
				sure.addEventListener('click', () => {
					this.confirming = null;
					void this.flow.revoke(device.id);
				});
				const keep = row.createEl('button', { text: 'Keep' });
				keep.addEventListener('click', () => {
					this.confirming = null;
					this.draw();
				});
			} else {
				const revoke = row.createEl('button', { text: 'Revoke' });
				revoke.disabled = busy;
				revoke.addEventListener('click', () => {
					this.confirming = device.id;
					this.draw();
				});
			}
		}
	}
}
