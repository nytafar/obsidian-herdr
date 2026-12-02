/**
 * The voice settings (issue #193): one renderer for the desktop's Voice
 * page and the phone's settings, since the profiles and the active one work
 * the same on both. Where a profile is kept follows ADR-0015
 * (`./profiles.ts`): the desktop adds to the vault's list in `data.json`,
 * the phone to its own in local storage; the active profile and the keys are
 * always this device's.
 *
 * Shared by both halves: Obsidian's UI only, nothing that needs Node.
 */

import { Modal, SecretComponent, Setting, type App } from 'obsidian';
import { VOICE_ROUTE_LABELS } from './backends';
import { blankProfile, defaultWarmupUrl, formatExtraFields, newProfileId, parseExtraFields, profileName, type ProfileOrigin } from './profiles';
import type { VoiceService } from './service';
import { runMicrophoneTest } from './testCommand';
import type { VoiceBackendId, VoiceProfile, VoiceRoute } from './types';

export interface VoiceSettingsHost {
	app: App;
	voice: VoiceService;
	/** Draws the settings again after a change. */
	rerender(): void;
}

const ORIGIN_WORDS: Record<ProfileOrigin, string> = {
	vault: 'Kept in the vault’s settings.',
	device: 'Kept on this device only.',
};

/** Whether this device may change a profile kept there. */
function editable(voice: VoiceService, origin: ProfileOrigin): boolean {
	return origin === 'device' || voice.writesVault;
}

/** One line about a profile: its backend, where it is kept, and what stops it. */
export function profileSummary(voice: VoiceService, profile: VoiceProfile, origin: ProfileOrigin): string {
	const backend = voice.backend(profile);
	const parts = [`${backend.label}.`, ORIGIN_WORDS[origin]];
	const reason = backend.unavailable(profile);
	if (reason) parts.push(`Not available: ${reason}`);
	else if (profile.secretId && voice.secret(profile) === null) parts.push(`The key “${profile.secretId}” is not set on this device.`);
	return parts.join(' ');
}

/**
 * The rows: the active profile, each profile with Edit and Remove, Add, and
 * Test microphone.
 */
export function renderVoiceSettings(containerEl: HTMLElement, host: VoiceSettingsHost): void {
	const { voice, app } = host;
	const entries = voice.profiles();
	new Setting(containerEl)
		.setName('Voice profile on this device')
		.setDesc('The transcription the prompt box’s mic uses here. With none, the mic is hidden. Each device chooses its own.')
		.addDropdown((dropdown) => {
			dropdown.addOption('', 'None');
			for (const { profile } of entries) {
				const unavailable = voice.backend(profile).unavailable(profile) !== null;
				dropdown.addOption(profile.id, unavailable ? `${profileName(profile)} (not available)` : profileName(profile));
			}
			dropdown.setValue(voice.activeId() ?? '').onChange((value) => {
				voice.setActive(value === '' ? null : value);
				host.rerender();
			});
		});
	for (const { profile, origin } of entries) {
		const row = new Setting(containerEl).setName(profileName(profile)).setDesc(profileSummary(voice, profile, origin));
		if (!editable(voice, origin)) continue;
		row.addButton((button) =>
			button.setButtonText('Edit').onClick(() => {
				new VoiceProfileModal(app, voice, profile, origin, () => host.rerender()).open();
			}),
		);
		row.addButton((button) =>
			button
				.setButtonText('Remove')
				.setDestructive()
				.onClick(async () => {
					await voice.remove(profile.id);
					host.rerender();
				}),
		);
	}
	new Setting(containerEl)
		.setName('Add a voice profile')
		.setDesc(
			voice.writesVault
				? 'An OpenAI-compatible transcription endpoint, in the cloud or on your own machine. Kept in the vault’s settings; the key stays on this device.'
				: 'An OpenAI-compatible transcription endpoint, in the cloud or on your own machine. Kept on this device only.',
		)
		.addButton((button) =>
			button.setButtonText('Add').onClick(() => {
				const id = newProfileId(entries.map((entry) => entry.profile.id));
				new VoiceProfileModal(app, voice, blankProfile(id), null, () => host.rerender()).open();
			}),
		);
	new Setting(containerEl)
		.setName('Test microphone')
		.setDesc('Records a few seconds and shows the format, the size and, with a profile active, the transcript and how long it took.')
		.addButton((button) => button.setButtonText('Test').onClick(() => runMicrophoneTest(app, voice)));
}

const BACKEND_CHOICES: readonly VoiceBackendId[] = ['openai', 'claude-voice'];
const ROUTE_CHOICES: readonly VoiceRoute[] = ['direct', 'relay'];

/** Edits one profile on a copy; Save writes it where it is kept. */
export class VoiceProfileModal extends Modal {
	private draft: VoiceProfile;

	constructor(
		app: App,
		private readonly voice: VoiceService,
		profile: VoiceProfile,
		private readonly origin: ProfileOrigin | null,
		private readonly saved: () => void,
	) {
		super(app);
		this.draft = { ...profile, extraFields: { ...profile.extraFields } };
	}

	onOpen(): void {
		const { contentEl, voice } = this;
		this.setTitle(this.origin ? `Voice profile: ${profileName(this.draft)}` : 'New voice profile');
		const draft = this.draft;
		const text = (name: string, desc: string, key: 'label' | 'baseUrl' | 'model' | 'language' | 'prompt', placeholder = ''): void => {
			new Setting(contentEl)
				.setName(name)
				.setDesc(desc)
				.addText((input) =>
					input
						.setPlaceholder(placeholder)
						.setValue(draft[key])
						.onChange((value) => {
							draft[key] = value;
						}),
				);
		};
		text('Name', 'What the settings call it.', 'label', 'Cloud');
		new Setting(contentEl)
			.setName('Backend')
			.setDesc('Cloud and local endpoints both speak the OpenAI transcription API.')
			.addDropdown((dropdown) => {
				for (const id of BACKEND_CHOICES) {
					const backend = voice.backends[id];
					const probe = { ...draft, backend: id, route: 'direct' as const, baseUrl: 'https://x' };
					dropdown.addOption(id, backend.unavailable(probe) ? `${backend.label} (not available yet)` : backend.label);
				}
				dropdown.setValue(draft.backend).onChange((value) => {
					draft.backend = value as VoiceBackendId;
				});
			});
		new Setting(contentEl)
			.setName('Route')
			.setDesc('How the audio reaches the endpoint.')
			.addDropdown((dropdown) => {
				for (const route of ROUTE_CHOICES) dropdown.addOption(route, VOICE_ROUTE_LABELS[route]);
				dropdown.setValue(draft.route).onChange((value) => {
					draft.route = value as VoiceRoute;
				});
			});
		text('Base URL', 'The endpoint’s OpenAI-compatible base, usually ending in /v1.', 'baseUrl', 'https://api.example.com/v1');
		text('Model', 'Sent as the model field. Servers that serve one model accept any name.', 'model', 'whisper-1');
		text('Language', 'A language code such as no or en. Empty lets the server detect it.', 'language', 'no');
		text('Prompt', 'Context or spellings for the start of each recording. Empty sends none.', 'prompt');
		new Setting(contentEl)
			.setName('Warm up the endpoint')
			.setDesc(
				'Post to a warmup route when recording starts and every 5 seconds while it runs, so a server that sleeps is awake when the recording is done. Only for endpoints that have one.',
			)
			.addToggle((toggle) =>
				toggle.setValue(draft.warmup).onChange((value) => {
					draft.warmup = value;
				}),
			);
		new Setting(contentEl)
			.setName('Warmup URL')
			.setDesc('Where the warmup goes. Empty is the base URL’s origin with /warmup.')
			.addText((input) => {
				input.setValue(draft.warmupUrl).onChange((value) => {
					draft.warmupUrl = value;
				});
				// The default follows the base URL as it is typed; read when the field is drawn.
				input.setPlaceholder(defaultWarmupUrl(draft.baseUrl) || 'https://…/warmup');
			});
		new Setting(contentEl)
			.setName('Extra fields')
			.setDesc('More form fields the endpoint takes, one name=value per line, such as hotwords. A field with no value is not sent.')
			.addTextArea((area) =>
				area.setValue(formatExtraFields(draft.extraFields)).onChange((value) => {
					draft.extraFields = parseExtraFields(value);
				}),
			);
		new Setting(contentEl)
			.setName('API key')
			.setDesc('Kept in Obsidian’s secret storage on this device, never in the plugin’s settings. Other devices set it under the same name.')
			.addComponent((el) =>
				new SecretComponent(this.app, el).setValue(draft.secretId).onChange((value) => {
					draft.secretId = value ?? '';
				}),
			);
		new Setting(contentEl)
			.addButton((button) => button.setButtonText('Cancel').onClick(() => this.close()))
			.addButton((button) =>
				button
					.setButtonText('Save')
					.setCta()
					.onClick(async () => {
						await voice.save(this.draft, this.origin ?? undefined);
						// The first profile is the one this device uses, until it chooses another.
						if (voice.activeId() === null) voice.setActive(this.draft.id);
						this.close();
						this.saved();
					}),
			);
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
