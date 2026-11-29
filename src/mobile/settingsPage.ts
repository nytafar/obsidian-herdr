/**
 * The phone's settings page (ADR-0015), drawn by the agent sheet behind its
 * gear and by Obsidian's settings tab on mobile: **Connection**, per
 * runtime, and **This phone**, the taste settings this phone keeps for itself
 * (`./phoneSettings.ts`). Everything here is stored on this device only.
 */
import { Platform, PluginSettingTab, Setting, type App, type Plugin, type SettingDefinitionItem } from 'obsidian';
import type { HerdrSettings } from '../settings';
import type { AgentSheetHost, AgentSheetModel } from './agentSheet';
import {
	PHONE_SETTINGS,
	PHONE_SETTING_KEYS,
	baselineLabel,
	phoneOverride,
	setPhoneOverride,
	type PhoneSettingKey,
	type PhoneSettingSpec,
	type PhoneSettings,
	type PhoneStore,
} from './phoneSettings';

/** What the connection form does around itself: the sheet's, or the settings tab's. */
export interface ConnectionActions {
	/** Closes what the form is in, before a pairing modal opens. */
	close(): void;
	/** Draws the form again. */
	rerender(): void;
	/** Leaves the form for the agent list (the sheet); nothing in the settings tab. */
	stopEditing(): void;
}

/** A pairing date as a person reads it; the stored text when it is not a date. */
function pairedOn(iso: string): string {
	const date = new Date(iso);
	return Number.isNaN(date.getTime()) ? iso : date.toLocaleDateString();
}

/**
 * The connection settings. A paired relay is shown with its host, this
 * device's name and the pairing date, and "Forget this relay"; a revoked
 * one says so and offers a new pairing. Without keys: "Paste pairing link",
 * and the plain address of an unpaired relay (the trial). For a runtime
 * that names no vault path on the host, the vault's folder there, which
 * starting agents needs. All of it is kept on this device only. The folder
 * is offered from what the agents' folders suggest.
 */
export function renderConnectionSettings(
contentEl: HTMLElement,
model: AgentSheetModel,
host: AgentSheetHost,
actions: ConnectionActions,
): void {
	let address = model.relayAddress;
	let folder = model.vaultFolder ?? '';
	const relay = model.relay;
	if (relay.mode === 'paired') {
		new Setting(contentEl)
			.setName(`Paired with ${relay.hostLabel || 'a relay'}`)
			.setDesc(`As ${relay.deviceName}, since ${pairedOn(relay.pairedAt)}. The keys are kept on this device only.`)
			.addButton((button) =>
				button
					.setButtonText('Forget this relay')
					.setDestructive()
					.onClick(() => {
						actions.stopEditing();
						host.forgetRelay();
						actions.rerender();
					}),
			);
		if (relay.warning) contentEl.createDiv({ cls: 'herdr-agent-sheet-empty mod-warning', text: relay.warning });
	} else {
		if (relay.mode === 'revoked') {
			contentEl.createDiv({
				cls: 'herdr-agent-sheet-empty mod-warning',
				text: `This phone was revoked on ${relay.hostLabel || 'the host'}. Its keys were deleted; pair again to reconnect.`,
			});
		} else {
			contentEl.createDiv({
				cls: 'herdr-agent-sheet-empty',
				text: 'Pair this phone with the relay on the host: on your computer, click the phone icon at the top of Gjetr\'s agent list and press "Show pairing code", then scan the code with this phone\'s camera or paste its link.',
			});
		}
		new Setting(contentEl).addButton((button) =>
			button
				.setButtonText(relay.mode === 'revoked' ? 'Pair again' : 'Paste pairing link')
				.setCta()
				.onClick(() => {
					actions.close();
					if (relay.mode === 'revoked') host.pairAgain();
					else host.pastePairLink();
				}),
		);
	}
	if (relay.mode === 'none' || relay.mode === 'plain') {
		new Setting(contentEl)
			.setName('Unpaired relay address (trial)')
			.setDesc('The address of a relay without keys. Stored on this device only.')
			.addText((text) =>
				text
					.setPlaceholder('wss://host.example.ts.net:18765/path')
					.setValue(address)
					.onChange((value) => {
						address = value;
					}),
			);
	}
	if (model.vaultFolder !== null) {
		const guess = model.vaultGuess;
		const setting = new Setting(contentEl)
			.setName('Vault folder on the host')
			.setDesc('Where this vault is on the host, for starting agents in its folders. Stored on this device only.');
		setting.addText((text) => {
			text
				.setPlaceholder(guess || '/home/you/vault')
				.setValue(folder)
				.onChange((value) => {
					folder = value;
				});
			if (guess && guess !== folder) {
				setting.addButton((button) =>
					button.setButtonText(`Use ${guess}`).onClick(() => {
						folder = guess;
						text.setValue(guess);
					}),
				);
			}
		});
	}
	new Setting(contentEl).addButton((button) =>
		button
			.setButtonText('Connect')
			.setCta()
			.onClick(() => {
				actions.stopEditing();
				// Each one saves and connects again; a press with nothing changed reconnects.
				const folderChanged = model.vaultFolder !== null && folder.trim() !== model.vaultFolder;
				if (folderChanged) host.setVaultFolder(folder);
				const plain = relay.mode === 'none' || relay.mode === 'plain';
				if (plain && (address.trim() !== model.relayAddress || !folderChanged)) host.setRelayAddress(address);
				// Paired, a press with nothing changed reconnects through the folder's path.
				else if (!plain && !folderChanged) host.setVaultFolder(folder);
				actions.rerender();
			}),
	);
}

export interface PhoneSettingsHost {
	/** The synced settings, over the built-in defaults. */
	shared(): HerdrSettings;
	/** Whether this vault's `data.json` reaches the phone. */
	synced(): boolean;
	store: PhoneStore;
	/** A setting changed: open tabs rebuild with it. */
	changed(): void;
}

/**
 * "This phone": one dropdown per setting. The first choice is not to
 * override, named after what that gives (the desktop's value, or the phone
 * default); the rest are the setting's own options.
 */
export function renderPhoneSettings(containerEl: HTMLElement, host: PhoneSettingsHost): void {
	new Setting(containerEl).setName('This phone').setHeading();
	for (const key of shownPhoneSettingKeys()) renderPhoneSetting(containerEl, host, key);
}

function renderPhoneSetting<K extends PhoneSettingKey>(containerEl: HTMLElement, host: PhoneSettingsHost, key: K): void {
	const spec = PHONE_SETTINGS[key] as PhoneSettingSpec<PhoneSettings[K]>;
	new Setting(containerEl)
		.setName(spec.name)
		.setDesc(spec.desc)
		.addDropdown((dropdown) => {
			dropdown.addOption('', baselineLabel(key, host.shared(), host.synced()));
			for (const option of spec.options) dropdown.addOption(JSON.stringify(option.value), option.label);
			const current = phoneOverride(host.store, key);
			dropdown.setValue(current === null ? '' : JSON.stringify(current)).onChange((value) => {
				setPhoneOverride(host.store, key, value === '' ? null : (JSON.parse(value) as PhoneSettings[K]));
				host.changed();
			});
		});
}

/** The settings this device shows: a tablet's own ones only on a tablet. */
function shownPhoneSettingKeys(): PhoneSettingKey[] {
	return PHONE_SETTING_KEYS.filter((key) => !(PHONE_SETTINGS[key] as PhoneSettingSpec<unknown>).tabletOnly || Platform.isTablet);
}

/** The key a "This phone" dropdown has in the settings tab. */
const PHONE_KEY_PREFIX = 'phone.';

function phoneKeyOf(key: string): PhoneSettingKey | null {
	if (!key.startsWith(PHONE_KEY_PREFIX)) return null;
	const name = key.slice(PHONE_KEY_PREFIX.length);
	return (PHONE_SETTING_KEYS as string[]).includes(name) ? (name as PhoneSettingKey) : null;
}

/** A setting's dropdown options: not overriding first, then its own, values as JSON. */
function phoneOptions(key: PhoneSettingKey, host: PhoneSettingsHost): Record<string, string> {
	const spec = PHONE_SETTINGS[key] as PhoneSettingSpec<unknown>;
	const options: Record<string, string> = { '': baselineLabel(key, host.shared(), host.synced()) };
	for (const option of spec.options) options[JSON.stringify(option.value)] = option.label;
	return options;
}

/**
 * Obsidian's settings tab for Gjetr on mobile (ADR-0011's declarative API):
 * the same page as the sheet's gear, for whoever looks for it there. The
 * connection is drawn by the sheet's own form; "This phone" is dropdowns
 * whose values are this device's overrides, not `data.json`.
 */
export class PhoneSettingTab extends PluginSettingTab {
	constructor(
		app: App,
		plugin: Plugin,
		private readonly sheetHost: () => AgentSheetHost,
	) {
		super(app, plugin);
	}

	getSettingDefinitions(): SettingDefinitionItem[] {
		const host = this.sheetHost();
		const model = host.model();
		const items: SettingDefinitionItem[] = [
			{
				type: 'group',
				heading: 'Connection',
				items: [
					{
						name: model.runtimeName,
						desc: model.status,
						render: (setting) => {
							const block = setting.settingEl;
							block.empty();
							block.addClass('herdr-phone-connection');
							renderConnectionSettings(block, host.model(), host, {
								close: () => undefined,
								rerender: () => this.update(),
								stopEditing: () => undefined,
							});
						},
					},
				],
			},
		];
		const phone = host.phoneSettings;
		if (phone) {
			items.push({
				type: 'group',
				heading: 'This phone',
				items: shownPhoneSettingKeys().map((key) => {
					const spec = PHONE_SETTINGS[key] as PhoneSettingSpec<unknown>;
					return {
						name: spec.name,
						desc: spec.desc,
						control: { type: 'dropdown' as const, key: `${PHONE_KEY_PREFIX}${key}`, options: phoneOptions(key, phone) },
					};
				}),
			});
		}
		return items;
	}

	getControlValue(key: string): unknown {
		const phoneKey = phoneKeyOf(key);
		const phone = this.sheetHost().phoneSettings;
		if (!phoneKey || !phone) return undefined;
		const current = phoneOverride(phone.store, phoneKey);
		return current === null ? '' : JSON.stringify(current);
	}

	setControlValue(key: string, value: unknown): Promise<void> {
		const phoneKey = phoneKeyOf(key);
		const phone = this.sheetHost().phoneSettings;
		if (phoneKey && phone && typeof value === 'string') {
			setPhoneOverride(phone.store, phoneKey, value === '' ? null : (JSON.parse(value) as PhoneSettings[PhoneSettingKey]));
			phone.changed();
		}
		return Promise.resolve();
	}
}
