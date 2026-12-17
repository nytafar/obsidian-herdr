/**
 * The voice settings (issues #193, #205): one renderer for the desktop's
 * Voice page and the phone's settings, in three sections (ADR-0018):
 *
 * - **Providers**: each service entered once, with its dialect, base URL,
 *   key and, for a Modal deployment, its warmup.
 * - **Voice input**: the `stt` profiles, the one this device uses, Test
 *   microphone, and dictation into notes.
 * - **Read aloud**: the `tts` profiles, the one this device uses, and Test
 *   read aloud.
 *
 * Where an entry is kept follows ADR-0015 (`./profiles.ts`): the desktop
 * adds to the vault's in `data.json`, the phone to its own in local
 * storage; the active profiles and the keys are always this device's.
 *
 * Shared by both halves: Obsidian's UI only, nothing that needs Node.
 */

import { Modal, Notice, SecretComponent, Setting, type App, type TextComponent } from 'obsidian';
import { VOICE_ROUTE_LABELS } from './backends';
import type { ProfileOrigin } from './profiles';
import {
	DIALECTS,
	blankProvider,
	blankSpeechProfile,
	capabilityOf,
	defaultProviderWarmupUrl,
	newId,
	normalizeSpeed,
	providerBase,
	providerName,
	speechProfileName,
	type Dialect,
	type LiveProtocol,
	type Provider,
	type SpeechProfile,
	type SttProfile,
	type TtsProfile,
} from './providers';
import type { ProviderVoice } from './elevenlabs';
import { formatExtraFields, parseExtraFields } from './profiles';
import { CLAUDE_LANGUAGES } from './claudeVoice';
import { CLAUDE_AUTO_LANGUAGE, CLAUDE_PROFILE_ID, type VoiceService } from './service';
import { runMicrophoneTest } from './testCommand';
import { runReadAloudTest } from './readAloudTest';
import type { VoiceRoute } from './types';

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

/** Whether this device may change an entry kept there. */
function editable(voice: VoiceService, origin: ProfileOrigin): boolean {
	return origin === 'device' || voice.writesVault;
}

/** One line about a provider: its dialect and base, where it is kept, its key and warmup. */
export function providerSummary(voice: VoiceService, provider: Provider, origin: ProfileOrigin): string {
	const dialect = DIALECTS[provider.dialect];
	const parts = [dialect.needsUrl && provider.baseUrl.trim() ? `${dialect.label}, ${provider.baseUrl.trim()}.` : `${dialect.label}.`, ORIGIN_WORDS[origin]];
	const reached = voice.baseUrlOf(provider);
	if (reached !== providerBase(provider)) parts.push(`Reached at ${reached} from here.`);
	if (provider.secretId && voice.secret(provider) === null) parts.push(`The key “${provider.secretId}” is not set on this device: Edit to set it.`);
	if (provider.warmup) parts.push(`Warmed up at ${provider.warmupUrl.trim() || defaultProviderWarmupUrl(provider.baseUrl)} while recording.`);
	const users = voice.usersOf(provider.id);
	if (users.length > 0) parts.push(`Used by ${users.map((entry) => speechProfileName(entry.profile)).join(', ')}.`);
	return parts.join(' ');
}

const LIVE_WORDS: Record<LiveProtocol, string> = {
	pauses: 'Live: sent at each pause while recording.',
	opper: 'Live: Opper realtime.',
	openai: 'Live: OpenAI Realtime transcription.',
	elevenlabs: 'Live: ElevenLabs realtime.',
};

/** One line about a profile: its provider and model, where it is kept, and what stops it. */
export function speechProfileSummary(voice: VoiceService, profile: SpeechProfile, origin: ProfileOrigin): string {
	const provider = voice.provider(profile.providerId);
	const through = provider ? providerName(provider) : profile.providerId || 'no provider';
	const parts = [profile.model.trim() ? `${profile.model.trim()} through ${through}.` : `Through ${through}.`, ORIGIN_WORDS[origin]];
	if (profile.kind === 'tts' && profile.voice.trim()) parts.push(`Voice ${profile.voice.trim()}.`);
	const reason = voice.unavailableSpeech(profile);
	if (reason) parts.push(`Not available: ${reason}`);
	else if (provider?.secretId && voice.secret(provider) === null) parts.push(`The key “${provider.secretId}” is not set on this device.`);
	const others = voice.speechProfiles(profile.kind);
	const chain = profile.fallbacks
		.map((id) => others.find((entry) => entry.profile.id === id)?.profile)
		.filter((member): member is SpeechProfile => member !== undefined);
	if (chain.length > 0) parts.push(`Falls back to ${chain.map((member) => speechProfileName(member)).join(', then ')}.`);
	if (profile.hidden) parts.push(profile.kind === 'stt' ? 'Only a fallback: not in the mic’s menu.' : 'Only a fallback.');
	if (profile.kind === 'stt' && profile.live) parts.push(LIVE_WORDS[profile.liveProtocol]);
	return parts.join(' ');
}

/** All three sections, each under its heading: the phone's settings and the agent sheet. */
export function renderVoiceSettings(containerEl: HTMLElement, host: VoiceSettingsHost): void {
	new Setting(containerEl).setName('Providers').setHeading();
	renderProviderSettings(containerEl, host);
	new Setting(containerEl).setName('Voice input').setHeading();
	renderVoiceInputSettings(containerEl, host);
	new Setting(containerEl).setName('Read aloud').setHeading();
	renderReadAloudSettings(containerEl, host);
}

/** The providers, each with Edit and Remove, and Add. */
export function renderProviderSettings(containerEl: HTMLElement, host: VoiceSettingsHost): void {
	const { voice, app } = host;
	const entries = voice.providers();
	for (const { provider, origin } of entries) {
		const row = new Setting(containerEl).setName(providerName(provider)).setDesc(providerSummary(voice, provider, origin));
		const canEdit = editable(voice, origin);
		row.addButton((button) =>
			button.setButtonText(canEdit ? 'Edit' : 'Set key').onClick(() => {
				new ProviderModal(app, voice, provider, origin, () => host.rerender()).open();
			}),
		);
		if (!canEdit) continue;
		row.addButton((button) =>
			button
				.setButtonText('Remove')
				.setDestructive()
				.onClick(async () => {
					const users = await voice.removeProvider(provider.id);
					if (users.length > 0) {
						new Notice(`${providerName(provider)} is used by ${users.join(', ')}. Point them at another provider or remove them first.`);
						return;
					}
					host.rerender();
				}),
		);
	}
	new Setting(containerEl)
		.setName('Add a provider')
		.setDesc(
			voice.writesVault
				? 'A service you enter once and use from any profile: in the cloud or on your own machine. Kept in the vault’s settings; the key stays on this device.'
				: 'A service you enter once and use from any profile: in the cloud or on your own machine. Kept on this device only.',
		)
		.addButton((button) =>
			button.setButtonText('Add').onClick(() => {
				const id = newId('provider', entries.map((entry) => entry.provider.id));
				new ProviderModal(app, voice, blankProvider(id), null, () => host.rerender()).open();
			}),
		);
}

/** The profiles of one kind, each with Edit and Remove, and Add. */
function renderProfileRows(containerEl: HTMLElement, host: VoiceSettingsHost, kind: 'stt' | 'tts'): void {
	const { voice, app } = host;
	const entries = voice.speechProfiles(kind);
	for (const { profile, origin } of entries) {
		const row = new Setting(containerEl).setName(speechProfileName(profile)).setDesc(speechProfileSummary(voice, profile, origin));
		if (!editable(voice, origin)) continue;
		row.addButton((button) =>
			button.setButtonText('Edit').onClick(() => {
				new SpeechProfileModal(app, voice, profile, origin, () => host.rerender()).open();
			}),
		);
		row.addButton((button) =>
			button
				.setButtonText('Remove')
				.setDestructive()
				.onClick(async () => {
					await voice.removeProfile(profile.id);
					host.rerender();
				}),
		);
	}
	const what = kind === 'stt' ? 'voice input profile' : 'read-aloud profile';
	new Setting(containerEl)
		.setName(`Add a ${what}`)
		.setDesc(
			voice.providers().length === 0
				? 'Add a provider first: a profile names its provider and a model.'
				: voice.writesVault
					? 'A provider and a model, with what this kind needs. Kept in the vault’s settings.'
					: 'A provider and a model, with what this kind needs. Kept on this device only.',
		)
		.addButton((button) =>
			button.setButtonText('Add').onClick(() => {
				const id = newId(kind === 'stt' ? 'voice' : 'speech', voice.speechProfiles().map((entry) => entry.profile.id));
				const draft = blankSpeechProfile(id, kind);
				draft.providerId = voice.providers()[0]?.provider.id ?? '';
				new SpeechProfileModal(app, voice, draft, null, () => host.rerender()).open();
			}),
		);
}

/** The dropdown that chooses this device's profile of a kind. */
function renderActiveChoice(containerEl: HTMLElement, host: VoiceSettingsHost, kind: 'stt' | 'tts', name: string, desc: string): void {
	const { voice } = host;
	new Setting(containerEl)
		.setName(name)
		.setDesc(desc)
		.addDropdown((dropdown) => {
			dropdown.addOption('', 'None');
			if (kind === 'stt') dropdown.addOption(CLAUDE_PROFILE_ID, voice.claudeUnavailable() === null ? 'Claude' : 'Claude (not available)');
			for (const { profile } of voice.speechProfiles(kind)) {
				const unavailable = voice.unavailableSpeech(profile) !== null;
				dropdown.addOption(profile.id, unavailable ? `${speechProfileName(profile)} (not available)` : speechProfileName(profile));
			}
			dropdown.setValue(voice.activeId(kind) ?? '').onChange((value) => {
				voice.setActive(value === '' ? null : value, kind);
				host.rerender();
			});
		});
}

/** Voice input: the active profile, the profiles, Add, Test microphone, and dictation into notes. */
export function renderVoiceInputSettings(containerEl: HTMLElement, host: VoiceSettingsHost): void {
	const { voice, app } = host;
	renderActiveChoice(
		containerEl,
		host,
		'stt',
		'Voice profile on this device',
		'The transcription the mics in the prompt box and in notes use here: Claude, where the connected machine can do it, until you choose another. With none, the mics are hidden. Each device chooses its own.',
	);
	const reason = voice.claudeUnavailable();
	new Setting(containerEl)
		.setName('Language for Claude')
		.setDesc(reason ? `What you speak when Claude transcribes on this device. Not available: ${reason}` : 'What you speak when Claude transcribes on this device.')
		.addDropdown((dropdown) => {
			dropdown.addOption(CLAUDE_AUTO_LANGUAGE, 'Auto (finds it, and you can mix)');
			for (const [code, name] of Object.entries(CLAUDE_LANGUAGES)) dropdown.addOption(code, name);
			dropdown.setValue(voice.claudeLanguage()).onChange((value) => voice.setClaudeLanguage(value));
		});
	renderProfileRows(containerEl, host, 'stt');
	new Setting(containerEl)
		.setName('Test microphone')
		.setDesc('Records a few seconds and shows the format, the size and, with a profile active, the transcript and how long it took.')
		.addButton((button) => button.setButtonText('Test').onClick(() => runMicrophoneTest(app, voice)));
	renderNoteSettings(containerEl, host);
}

/** Read aloud: the active profile, the profiles, Add, and Test read aloud. */
export function renderReadAloudSettings(containerEl: HTMLElement, host: VoiceSettingsHost): void {
	const { voice } = host;
	renderActiveChoice(
		containerEl,
		host,
		'tts',
		'Read-aloud profile on this device',
		'The voice that reads text aloud here. Each device chooses its own.',
	);
	renderProfileRows(containerEl, host, 'tts');
	new Setting(containerEl)
		.setName('Test read aloud')
		.setDesc('Speaks a short sentence through the read-aloud profile on this device and says how long the audio took to arrive.')
		.addButton((button) => button.setButtonText('Test').onClick(() => runReadAloudTest(voice)));
}

/** Dictation into notes (#204): the header mic and what a take does with a selection, per device. */
function renderNoteSettings(containerEl: HTMLElement, host: VoiceSettingsHost): void {
	const { voice } = host;
	new Setting(containerEl)
		.setName('Show the mic in notes')
		.setDesc(
			'A mic in each note’s header, in editing view, that puts what you say at the cursor. The start or stop dictation command does the same from a hotkey, or on a phone from the mobile toolbar, which you set up under interface in the app’s settings.',
		)
		.addToggle((toggle) =>
			toggle.setValue(voice.noteMic()).onChange((value) => {
				voice.setNoteMic(value);
			}),
		);
	new Setting(containerEl)
		.setName('Dictating over selected text')
		.setDesc('What a take started with text selected in a note does with it.')
		.addDropdown((dropdown) => {
			dropdown.addOption('replace', 'Replace the selection');
			dropdown.addOption('after', 'Insert after the selection');
			dropdown.setValue(voice.noteSelection()).onChange((value) => {
				voice.setNoteSelection(value === 'after' ? 'after' : 'replace');
			});
		});
}

/** Edits one provider on a copy; Save writes it where it is kept. Where this device may not change it, only its key. */
export class ProviderModal extends Modal {
	private draft: Provider;

	constructor(
		app: App,
		private readonly voice: VoiceService,
		provider: Provider,
		private readonly origin: ProfileOrigin | null,
		private readonly saved: () => void,
	) {
		super(app);
		this.draft = { ...provider };
	}

	onOpen(): void {
		const { contentEl, voice } = this;
		const draft = this.draft;
		const canEdit = this.origin === null || editable(voice, this.origin);
		this.setTitle(this.origin ? `Provider: ${providerName(draft)}` : 'New provider');
		if (canEdit) {
			new Setting(contentEl)
				.setName('Name')
				.setDesc('What the settings call it.')
				.addText((input) =>
					input
						.setPlaceholder('Opper')
						.setValue(draft.label)
						.onChange((value) => {
							draft.label = value;
						}),
				);
			let baseInput: TextComponent | null = null;
			new Setting(contentEl)
				.setName('API shape')
				.setDesc('How the service is spoken to. OpenAI-compatible covers OpenAI, Opper’s compat API, Mistral, and local servers such as Speaches, Kokoro-FastAPI and Parakeet. ElevenLabs is its own API, with exact word timing for read aloud.')
				.addDropdown((dropdown) => {
					for (const id of (Object.keys(DIALECTS) as Dialect[]).filter((dialect) => dialect !== 'claude-code')) dropdown.addOption(id, DIALECTS[id].label);
					dropdown.setValue(draft.dialect).onChange((value) => {
						draft.dialect = value as Dialect;
						baseInput?.setPlaceholder(basePlaceholder(draft.dialect));
					});
				});
			new Setting(contentEl)
				.setName('Base URL')
				.setDesc(
					'The API’s base, usually ending in /v1; for Opper, the one ending in /v3/compat. Requests go to its /audio/transcriptions, /audio/speech and /models. On a phone, localhost is reached at the paired relay’s host. Leave it empty for ElevenLabs.',
				)
				.addText((input) => {
					baseInput = input;
					input
						.setPlaceholder(basePlaceholder(draft.dialect))
						.setValue(draft.baseUrl)
						.onChange((value) => {
							draft.baseUrl = value;
						});
				});
		}
		new Setting(contentEl)
			.setName('API key')
			.setDesc('Kept in Obsidian’s secret storage on this device, never in the plugin’s settings. Other devices set it under the same name.')
			.addComponent((el) =>
				new SecretComponent(this.app, el).setValue(draft.secretId).onChange((value) => {
					if (canEdit) draft.secretId = value ?? '';
				}),
			);
		if (canEdit) {
			new Setting(contentEl)
				.setName('Warm up a Modal server')
				.setDesc(
					'For a server deployed on Modal with a warmup route, such as nb-whisper-api: post to it when recording starts and every 5 seconds while it runs, so a sleeping server is awake when the recording is done. Leave it off for every other service.',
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
					input.setPlaceholder(defaultProviderWarmupUrl(draft.baseUrl) || 'https://…/warmup');
				});
		}
		new Setting(contentEl)
			.addButton((button) => button.setButtonText('Cancel').onClick(() => this.close()))
			.addButton((button) =>
				button
					.setButtonText(canEdit ? 'Save' : 'Done')
					.setCta()
					.onClick(async () => {
						if (canEdit) await voice.saveProvider(this.draft, this.origin ?? undefined);
						this.close();
						this.saved();
					}),
			);
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

const LIVE_CHOICES: Record<'off' | LiveProtocol, string> = {
	off: 'Off: the whole recording when you stop',
	pauses: 'Cut at pauses',
	opper: 'Opper realtime',
	openai: 'OpenAI Realtime transcription',
	elevenlabs: 'ElevenLabs realtime',
};

let datalistCount = 0;

/** What an empty base URL field shows: the dialect's own base, where it has one. */
function basePlaceholder(dialect: Dialect): string {
	return DIALECTS[dialect].defaultUrl || 'https://api.example.com/v1';
}

/** Edits one profile on a copy; Save writes it where it is kept. */
export class SpeechProfileModal extends Modal {
	private draft: SpeechProfile;
	private fallbacksEl: HTMLElement | null = null;
	private modelList: HTMLDataListElement | null = null;
	private modelNote: HTMLElement | null = null;
	private voiceList: HTMLElement | null = null;
	private voiceNote: HTMLElement | null = null;
	private voices: ProviderVoice[] = [];

	constructor(
		app: App,
		private readonly voice: VoiceService,
		profile: SpeechProfile,
		private readonly origin: ProfileOrigin | null,
		private readonly saved: () => void,
	) {
		super(app);
		this.draft = JSON.parse(JSON.stringify(profile)) as SpeechProfile;
	}

	onOpen(): void {
		const { contentEl } = this;
		const draft = this.draft;
		const noun = draft.kind === 'stt' ? 'Voice input profile' : draft.kind === 'tts' ? 'Read-aloud profile' : 'Cleanup profile';
		this.setTitle(this.origin ? `${noun}: ${speechProfileName(draft)}` : `New ${noun.toLowerCase()}`);
		new Setting(contentEl)
			.setName('Name')
			.setDesc('What the settings and the menus call it.')
			.addText((input) =>
				input.setValue(draft.label).onChange((value) => {
					draft.label = value;
				}),
			);
		this.providerRow();
		this.modelRow();
		if (draft.kind === 'stt') this.sttRows(draft);
		if (draft.kind === 'tts') this.ttsRows(draft);
		this.fallbacksEl = contentEl.createDiv();
		this.drawFallbacks();
		new Setting(contentEl)
			.setName('Only as a fallback')
			.setDesc('Leave it out of the menus. Other profiles can still fall back to it, and the settings can still choose it.')
			.addToggle((toggle) =>
				toggle.setValue(draft.hidden).onChange((value) => {
					draft.hidden = value;
				}),
			);
		new Setting(contentEl)
			.addButton((button) => button.setButtonText('Cancel').onClick(() => this.close()))
			.addButton((button) =>
				button
					.setButtonText('Save')
					.setCta()
					.onClick(async () => {
						const { voice } = this;
						await voice.saveProfile(this.draft, this.origin ?? undefined);
						// The first profile of its kind is the one this device uses, until it chooses another.
						if (voice.activeId(this.draft.kind) === null) voice.setActive(this.draft.id, this.draft.kind);
						this.close();
						this.saved();
					}),
			);
	}

	/** The providers this profile may name: a vault profile only the vault's, so every device has it. */
	private providerChoices(): Provider[] {
		const vaultOnly = (this.origin ?? (this.voice.writesVault ? 'vault' : 'device')) === 'vault';
		return this.voice
			.providers()
			.filter((entry) => !vaultOnly || entry.origin === 'vault' || entry.provider.id === this.draft.providerId)
			.map((entry) => entry.provider);
	}

	private providerRow(): void {
		const draft = this.draft;
		new Setting(this.contentEl)
			.setName('Provider')
			.setDesc('The service it uses, with its base URL and key. Add one under providers.')
			.addDropdown((dropdown) => {
				const choices = this.providerChoices();
				if (!choices.some((provider) => provider.id === draft.providerId)) dropdown.addOption(draft.providerId, draft.providerId ? `${draft.providerId} (missing)` : 'Choose a provider');
				for (const provider of choices) {
					const capable = DIALECTS[provider.dialect].capabilities.includes(capabilityOf(draft));
					dropdown.addOption(provider.id, capable ? providerName(provider) : `${providerName(provider)} (cannot do this)`);
				}
				dropdown.setValue(draft.providerId).onChange((value) => {
					draft.providerId = value;
					void this.loadModels();
					void this.loadVoices();
				});
			});
	}

	/** The model: free text, with the provider's model list as suggestions where it answers. */
	private modelRow(): void {
		const draft = this.draft;
		datalistCount += 1;
		const listId = `herdr-voice-models-${datalistCount}`;
		const row = new Setting(this.contentEl)
			.setName('Model')
			.setDesc(draft.kind === 'stt' ? 'Sent as the model field. Servers that serve one model accept any name.' : 'Sent as the model field.')
			.addText((input) => {
				input.inputEl.setAttribute('list', listId);
				input.setPlaceholder(draft.kind === 'stt' ? 'whisper-1' : 'gpt-4o-mini-tts').setValue(draft.model).onChange((value) => {
					draft.model = value;
				});
			});
		this.modelList = row.controlEl.createEl('datalist', { attr: { id: listId } });
		this.modelNote = row.descEl.createDiv();
		void this.loadModels();
	}

	private async loadModels(): Promise<void> {
		const list = this.modelList;
		const note = this.modelNote;
		if (!list || !note) return;
		list.empty();
		note.setText('');
		const provider = this.voice.provider(this.draft.providerId);
		if (!provider) return;
		const asked = provider.id;
		const models = await this.voice.models(provider, this.draft.kind);
		if (this.modelList !== list || this.draft.providerId !== asked) return;
		for (const model of models) list.createEl('option', { attr: { value: model } });
		note.setText(models.length > 0 ? `${models.length} models from the provider; any name works.` : 'The provider gave no model list; type the name.');
	}

	/** The voices the provider's key may use, suggested by name; their IDs say nothing. */
	private async loadVoices(): Promise<void> {
		const list = this.voiceList;
		if (!list) return;
		list.empty();
		this.voices = [];
		this.nameVoice();
		const provider = this.voice.provider(this.draft.providerId);
		if (!provider) return;
		const voices = await this.voice.voices(provider);
		if (this.voiceList !== list || this.draft.providerId !== provider.id) return;
		this.voices = voices;
		for (const { id, name } of voices) list.createEl('option', { text: name, attr: { value: id } });
		this.nameVoice();
	}

	/** Says which voice the ID in the field is. */
	private nameVoice(): void {
		if (this.draft.kind !== 'tts') return;
		const chosen = this.draft.voice.trim();
		const name = this.voices.find((voice) => voice.id === chosen)?.name;
		this.voiceNote?.setText(name ?? (this.voices.length > 0 ? `${this.voices.length} voices from the provider.` : ''));
	}

	private sttRows(draft: SttProfile): void {
		const { contentEl } = this;
		const text = (name: string, desc: string, key: 'language' | 'prompt', placeholder = ''): void => {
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
		text('Language', 'A language code such as no or en. Empty lets the server detect it.', 'language', 'no');
		text(
			'Prompt',
			'Context or spellings for the start of each recording, written as a sentence. A bare word can make the model take the recording for its continuation and miss the first word. Empty sends none.',
			'prompt',
		);
		new Setting(contentEl)
			.setName('Live transcription')
			.setDesc(
				'Text that appears while you speak. Cut at pauses sends each piece to the provider’s transcription as you go, and the whole recording if a piece fails. The realtime protocols stream the audio over a WebSocket and need a realtime model; Gjetr mints a short-lived key with the provider’s key for each recording.',
			)
			.addDropdown((dropdown) => {
				for (const [value, label] of Object.entries(LIVE_CHOICES)) dropdown.addOption(value, label);
				dropdown.setValue(draft.live ? draft.liveProtocol : 'off').onChange((value) => {
					draft.live = value !== 'off';
					if (value !== 'off') draft.liveProtocol = value as LiveProtocol;
				});
			});
		new Setting(contentEl)
			.setName('Route')
			.setDesc('How the audio reaches the provider.')
			.addDropdown((dropdown) => {
				for (const route of Object.keys(VOICE_ROUTE_LABELS) as VoiceRoute[]) dropdown.addOption(route, VOICE_ROUTE_LABELS[route]);
				dropdown.setValue(draft.route).onChange((value) => {
					draft.route = value === 'relay' ? 'relay' : 'direct';
				});
			});
		new Setting(contentEl)
			.setName('Extra fields')
			.setDesc('More form fields the endpoint takes, one name=value per line, such as hotwords, or keyterms with commas between for ElevenLabs. A field with no value is not sent.')
			.addTextArea((area) =>
				area.setValue(formatExtraFields(draft.extraFields)).onChange((value) => {
					draft.extraFields = parseExtraFields(value);
				}),
			);
	}

	private ttsRows(draft: TtsProfile): void {
		const { contentEl } = this;
		datalistCount += 1;
		const listId = `herdr-voice-voices-${datalistCount}`;
		const row = new Setting(contentEl)
			.setName('Voice')
			.setDesc('Sent as the voice field: a name such as alloy, or the provider’s voice ID. Empty sends none; ElevenLabs needs one.')
			.addText((input) => {
				input.inputEl.setAttribute('list', listId);
				input.setValue(draft.voice).onChange((value) => {
					draft.voice = value;
					this.nameVoice();
				});
			});
		this.voiceList = row.controlEl.createEl('datalist', { attr: { id: listId } });
		this.voiceNote = row.descEl.createDiv();
		void this.loadVoices();
		new Setting(contentEl)
			.setName('Speed')
			.setDesc('From 0.25 to 4. Empty is the provider’s own.')
			.addText((input) =>
				input
					.setPlaceholder('1')
					.setValue(draft.speed === null ? '' : String(draft.speed))
					.onChange((value) => {
						draft.speed = normalizeSpeed(value);
					}),
			);
		new Setting(contentEl)
			.setName('Instructions')
			.setDesc('How to speak, for models that take it, such as calm and clear. Empty sends none; ElevenLabs takes none.')
			.addTextArea((area) =>
				area.setValue(draft.instructions).onChange((value) => {
					draft.instructions = value;
				}),
			);
	}

	/**
	 * The fallbacks, profiles of the same kind in order, each with Up and
	 * Remove, and a dropdown that adds one. Drawn again on every change.
	 */
	private drawFallbacks(): void {
		const el = this.fallbacksEl;
		if (!el) return;
		el.empty();
		const draft = this.draft;
		const others = this.voice.speechProfiles(draft.kind).filter((entry) => entry.profile.id !== draft.id);
		const nameOf = (id: string): string => {
			const found = others.find((entry) => entry.profile.id === id)?.profile;
			return found ? speechProfileName(found) : `${id} (missing)`;
		};
		new Setting(el)
			.setName('Fallbacks')
			.setDesc(
				draft.kind === 'stt'
					? 'Profiles to try, in order, when this one is not ready or fails: a fallback whose provider’s warmup has answered, or that has none, takes the recording while this one wakes. Each uses its own provider and model with this profile’s language and prompt.'
					: 'Profiles to try, in order, when this one fails.',
			)
			.setHeading();
		draft.fallbacks.forEach((id, index) => {
			const row = new Setting(el).setName(`${index + 1}. ${nameOf(id)}`);
			if (index > 0) {
				row.addExtraButton((button) =>
					button
						.setIcon('arrow-up')
						.setTooltip('Try earlier')
						.onClick(() => {
							const list = draft.fallbacks;
							[list[index - 1], list[index]] = [list[index] ?? '', list[index - 1] ?? ''];
							this.drawFallbacks();
						}),
				);
			}
			row.addExtraButton((button) =>
				button
					.setIcon('x')
					.setTooltip('Remove the fallback')
					.onClick(() => {
						draft.fallbacks = draft.fallbacks.filter((candidate) => candidate !== id);
						this.drawFallbacks();
					}),
			);
		});
		const addable = others.filter((entry) => !draft.fallbacks.includes(entry.profile.id));
		if (addable.length === 0) return;
		new Setting(el).setName('Add a fallback').addDropdown((dropdown) => {
			dropdown.addOption('', 'Choose a profile');
			for (const { profile } of addable) dropdown.addOption(profile.id, speechProfileName(profile));
			dropdown.setValue('').onChange((value) => {
				if (!value) return;
				draft.fallbacks = [...draft.fallbacks, value];
				this.drawFallbacks();
			});
		});
	}

	onClose(): void {
		this.contentEl.empty();
		this.fallbacksEl = null;
		this.modelList = null;
		this.modelNote = null;
	}
}
