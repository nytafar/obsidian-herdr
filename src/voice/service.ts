/**
 * The plugin's speech services (issues #193, #205): the providers, the
 * typed profiles that point at them (ADR-0018), the backends, the active
 * profile of each kind on this device, and what a voice input on either
 * half reads to know whether to show its mic.
 *
 * One per plugin half, made by `./install.ts` and found by an `App` through
 * {@link voiceOf}, so a surface mounting a voice input needs no plumbing
 * from the plugin to reach it.
 *
 * Voice input still sees 0.10.0's flat profile ({@link VoiceProfile}):
 * {@link VoiceService.profiles} resolves each `stt` profile against its
 * provider (`./providers.ts`), so the backends, the chain and the mic menu
 * are unchanged.
 *
 * Shared by both halves (ADR-0012): nothing here needs Node.
 */

import type { App } from 'obsidian';
import { setTimer } from '../hostTimers';
import { claudeLanguageCode, claudeVoiceLacks, NO_DICTATION_HOST, type DictationHost } from './claudeVoice';
import { voiceBackends, type VoiceBackends } from './backends';
import { chainBackend } from './chain';
import { pauseSplitBackend, type PauseSplitOptions } from './pauseSplit';
import type { VoiceSource } from './controller';
import { authHeaders, obsidianHttp, type VoiceHttp } from './openai';
import { ACTIVE_PROFILE_KEY, DEVICE_PROFILES_KEY, blankProfile, chainOf, normalizeProfiles, resolveActive, type ProfileOrigin, type StoredProfile } from './profiles';
import {
	DIALECTS,
	migrateStored,
	modelIds,
	normalizeSpeechStore,
	providerBase,
	providerUnavailable,
	resolveStt,
	rewriteLocalhost,
	speechProfileName,
	trimBase,
	type Provider,
	type SpeechKind,
	type SpeechProfile,
	type SpeechStore,
	type SttProfile,
	type TtsProfile,
} from './providers';
import type { VoiceRecorder } from './recorder';
import { elevenLabsHeaders, elevenLabsSpeechModels, elevenLabsVoices, SCRIBE_MODELS, speakElevenLabs, type ProviderVoice } from './elevenlabs';
import { speak, type SpokenAudio } from './speak';
import { VoiceError, type FinalTextStage, type VoiceBackend, type VoiceProfile } from './types';

/** Local storage, as Obsidian's `App` has it per vault. */
export interface DeviceStore {
	loadLocalStorage(key: string): unknown;
	saveLocalStorage(key: string, value: unknown): void;
}

/** Secret storage, as Obsidian's `App` has it per vault. */
export interface SecretReader {
	getSecret(id: string): string | null;
}

export interface VoiceServiceOptions {
	store: DeviceStore;
	secrets: SecretReader | null;
	/** The vault's providers and profiles, `speech` in `data.json`; undefined before they were first written. */
	shared?: () => unknown;
	/** 0.10.0's `voiceProfiles` in `data.json`, read while `speech` is missing and never written. */
	legacy?: () => unknown;
	/** Writes the vault's providers and profiles; left out where `data.json` is never written (the phone). */
	saveShared?: (speech: SpeechStore) => Promise<void>;
	/**
	 * The host a provider on `localhost` is reached at from here: the paired
	 * relay's, on a phone (ADR-0018). Left out, or null, for none.
	 */
	localHost?: () => string | null;
	/** Requests for model lists and speech; left out, Obsidian's `requestUrl`. */
	http?: VoiceHttp;
	/** Whether a take stops and is kept when the app is hidden: a phone, where nothing records in the background. */
	stopWhenHidden: boolean;
	/** The connected herdr-core, where Claude Code dictates (#199); left out, or null, for none. */
	dictationHost?: () => DictationHost | null;
	/**
	 * Why the connected machine cannot dictate through Claude; null when it can. Left out, Claude Code's
	 * own check run there through {@link dictationHost}. A device whose Claude runs behind a server that
	 * does the check itself (Gjetr Live) asks that server instead.
	 */
	claudeLacks?: (host: DictationHost) => Promise<string | null>;
	backends?: VoiceBackends;
	/** A recorder per take; left out, the microphone of the window the mic is in. */
	recorder?: () => VoiceRecorder;
	/** Pause-split's segmenter settings and timing hooks; tests and the latency script set them. */
	pauseSplit?: PauseSplitOptions;
	/**
	 * The stage run once over a take's whole text at stop (the seam for LLM
	 * cleanup, issue #202): null, or left out, for none.
	 */
	finalStage?: (profile: VoiceProfile) => FinalTextStage | null;
}

/**
 * A place a take can run (the prompt box's voice input, the notes'), as
 * the dictation command (`./commands.ts`) finds it.
 */
export interface VoiceSurface {
	/** Starts a take, or stops (or cancels, while the microphone starts) the one running. */
	toggle(): void;
	/** Throws the running take away. */
	cancel(): void;
	/** Whether a take is under way or waits on the user here. */
	busy(): boolean;
	/** What focus and the active view are judged by; null when the surface has no element. */
	focusRoot(): HTMLElement | null;
}

/** Local storage: whether this device shows the mic in notes (#204); on unless set off. */
export const NOTE_MIC_KEY = 'gjetr-voice-note-mic';
/** Local storage: what a note take does with a selection (#204), `replace` unless set to `after`. */
export const NOTE_SELECTION_KEY = 'gjetr-voice-note-selection';
/** Local storage: this device's own providers and profiles, a JSON {@link SpeechStore}. */
export const DEVICE_SPEECH_KEY = 'gjetr-speech';

/** Local storage: the active profile of each kind on this device; `stt` keeps 0.10.0's key. */
export const ACTIVE_KEYS: Readonly<Record<SpeechKind, string>> = {
	stt: ACTIVE_PROFILE_KEY,
	tts: 'gjetr-speech-active-tts',
	cleanup: 'gjetr-speech-active-cleanup',
};

/** The built-in profile: Claude Code's own dictation, there by itself where the connected machine can do it. */
export const CLAUDE_PROFILE_ID = 'gjetr-claude';
/** Stored as the active voice-input profile when the user turned it off: with nothing stored, Claude is used. */
const OFF = 'off';
/** Local storage: the language this device dictates to Claude in. */
export const CLAUDE_LANGUAGE_KEY = 'gjetr-voice-claude-language';
/** Claude hears which language is spoken, and settles on it as the take goes on; languages can be mixed. */
export const CLAUDE_AUTO_LANGUAGE = 'auto';

/** What a voice input shows for the active profile. */
export interface ActiveVoice extends VoiceSource {
	origin: ProfileOrigin;
	/** Why it cannot be used now; null when it can. */
	unavailable: string | null;
}

export interface StoredProvider {
	provider: Provider;
	origin: ProfileOrigin;
}

export interface StoredSpeech<P extends SpeechProfile = SpeechProfile> {
	profile: P;
	origin: ProfileOrigin;
}

/** The active read-aloud profile, its provider and key. */
export interface ActiveSpeaker {
	profile: TtsProfile;
	origin: ProfileOrigin;
	provider: Provider | null;
	secret: string | null;
	unavailable: string | null;
}

/** The text "Test read aloud" speaks. */
export const TEST_SENTENCE = 'This is how read aloud sounds with this profile.';

function replacedById<T extends { id: string }>(list: readonly T[], item: T): T[] {
	const at = list.findIndex((candidate) => candidate.id === item.id);
	if (at < 0) return [...list, item];
	return list.map((candidate, index) => (index === at ? item : candidate));
}

/** The vault's entries, then the device's; a device entry with a vault entry's id is left out. */
function merged<T extends { id: string }>(vault: readonly T[], device: readonly T[]): { item: T; origin: ProfileOrigin }[] {
	const ids = new Set(vault.map((item) => item.id));
	return [
		...vault.map((item) => ({ item, origin: 'vault' as const })),
		...device.filter((item) => !ids.has(item.id)).map((item) => ({ item, origin: 'device' as const })),
	];
}

export class VoiceService {
	readonly backends: VoiceBackends;
	readonly stopWhenHidden: boolean;
	readonly recorder: (() => VoiceRecorder) | null;
	private readonly http: VoiceHttp;
	private readonly listeners = new Set<() => void>();
	/** The one take at a time across Obsidian (#204): whoever holds the slot. */
	private slotHolder: object | null = null;
	private readonly slotListeners = new Set<() => void>();
	private readonly surfaceSet = new Set<VoiceSurface>();
	/** The machine last asked whether it can dictate through Claude, and its answer: null when it can, undefined before it answered. */
	private claudeHost: string | null = null;
	private claudeLacks: string | null | undefined;
	private claudeRetries = 0;

	constructor(private readonly options: VoiceServiceOptions) {
		this.backends = options.backends ?? voiceBackends({}, {}, options.dictationHost ? { host: options.dictationHost } : {});
		this.stopWhenHidden = options.stopWhenHidden;
		this.recorder = options.recorder ?? null;
		this.http = options.http ?? obsidianHttp;
	}

	/** Whether new providers and profiles go to `data.json`; false on a phone. */
	get writesVault(): boolean {
		return this.options.saveShared !== undefined;
	}

	backend(profile: VoiceProfile): VoiceBackend {
		return this.backends[profile.backend];
	}

	// Storage.

	/** The vault's providers and profiles; 0.10.0's profiles migrated while none are stored. */
	vaultStore(): SpeechStore {
		return normalizeSpeechStore(this.options.shared?.()) ?? migrateStored(this.options.legacy?.());
	}

	/**
	 * This device's own; 0.10.0's device profiles migrated while none are
	 * stored, pointing at the vault's provider where it has the same service.
	 */
	deviceStore(): SpeechStore {
		const stored = normalizeSpeechStore(this.options.store.loadLocalStorage(DEVICE_SPEECH_KEY));
		if (stored) return stored;
		return migrateStored(this.options.store.loadLocalStorage(DEVICE_PROFILES_KEY), {
			idPrefix: 'device',
			labelSuffix: ' (this device)',
			shared: this.vaultStore().providers,
		});
	}

	/**
	 * Writes the migration of this device's 0.10.0 profiles into its local
	 * storage, once, where it holds none; local storage is never synced, so
	 * no other device's edits can be lost to it.
	 *
	 * The vault's is never written here: a device that upgrades offline
	 * would write a migration that could win the sync later and drop what
	 * another device changed after it migrated. {@link vaultStore} migrates
	 * 0.10.0's profiles on every read while `speech` is missing, with the
	 * same ids every time, and the first real edit (a provider or profile
	 * saved or removed) writes it with that edit. The old fields are left as
	 * they are, so a downgrade still finds them.
	 */
	migrate(): void {
		if (normalizeSpeechStore(this.options.store.loadLocalStorage(DEVICE_SPEECH_KEY)) === null) {
			const legacy = normalizeProfiles(this.options.store.loadLocalStorage(DEVICE_PROFILES_KEY));
			if (legacy.length > 0) this.writeDevice(this.deviceStore());
		}
		this.dropClaudeProfiles();
	}

	/** Takes away the Claude provider and profile 0.10.2 had this device's user make, and keeps the language. The vault's are only left out of the lists. */
	private dropClaudeProfiles(): void {
		const store = this.deviceStore();
		const claude = new Set(this.claudeProfiles().map((profile) => profile.id));
		const providers = store.providers.filter((provider) => provider.dialect !== 'claude-code');
		const profiles = store.profiles.filter((profile) => !claude.has(profile.id));
		if (providers.length === store.providers.length && profiles.length === store.profiles.length) return;
		const { store: local } = this.options;
		if (local.loadLocalStorage(CLAUDE_LANGUAGE_KEY) === null) {
			const language = claudeLanguageCode(this.claudeProfiles()[0]?.language ?? '');
			if (language) local.saveLocalStorage(CLAUDE_LANGUAGE_KEY, language);
		}
		const active = local.loadLocalStorage(ACTIVE_KEYS.stt);
		if (typeof active === 'string' && claude.has(active)) local.saveLocalStorage(ACTIVE_KEYS.stt, CLAUDE_PROFILE_ID);
		this.writeDevice({ ...store, providers, profiles });
	}

	private writeDevice(store: SpeechStore): void {
		this.options.store.saveLocalStorage(DEVICE_SPEECH_KEY, JSON.stringify(store));
	}

	private async write(origin: ProfileOrigin, change: (store: SpeechStore) => SpeechStore): Promise<boolean> {
		if (origin === 'vault') {
			if (!this.options.saveShared) return false;
			await this.options.saveShared(change(this.vaultStore()));
		} else {
			this.writeDevice(change(this.deviceStore()));
		}
		return true;
	}

	/** Where a new entry goes: the vault where this device writes it, else the device. */
	private newOrigin(): ProfileOrigin {
		return this.writesVault ? 'vault' : 'device';
	}

	// Providers.

	/** Every provider this device offers: the vault's, then its own. */
	providers(): StoredProvider[] {
		return this.allProviders().filter((entry) => entry.provider.dialect !== 'claude-code');
	}

	/** With the Claude Code ones 0.10.2 had users add: the built-in profile has taken their place. */
	private allProviders(): StoredProvider[] {
		return merged(this.vaultStore().providers, this.deviceStore().providers).map(({ item, origin }) => ({ provider: item, origin }));
	}

	provider(id: string): Provider | null {
		return this.allProviders().find((entry) => entry.provider.id === id)?.provider ?? null;
	}

	/** A provider's base URL as this device reaches it: `localhost` as the relay's host on a phone. */
	baseUrlOf(provider: Provider): string {
		return rewriteLocalhost(providerBase(provider), this.options.localHost?.() ?? null);
	}

	/** Adds or replaces a provider where it is kept; a new one goes to the vault where this device writes it. */
	async saveProvider(provider: Provider, origin?: ProfileOrigin): Promise<void> {
		const where = origin ?? this.allProviders().find((entry) => entry.provider.id === provider.id)?.origin ?? this.newOrigin();
		await this.write(where, (store) => ({ ...store, providers: replacedById(store.providers, provider) }));
		this.changed();
	}

	/** The profiles, of any kind, that point at a provider. */
	usersOf(providerId: string): StoredSpeech[] {
		return this.speechProfiles().filter((entry) => entry.profile.providerId === providerId);
	}

	/**
	 * Removes a provider, unless a profile points at it: then nothing is
	 * removed and the names of those profiles come back. Empty when it was
	 * removed (or was not there).
	 */
	async removeProvider(id: string): Promise<string[]> {
		const users = this.usersOf(id);
		if (users.length > 0) return users.map((entry) => speechProfileName(entry.profile));
		const entry = this.allProviders().find((candidate) => candidate.provider.id === id);
		if (!entry) return [];
		const removed = await this.write(entry.origin, (store) => ({ ...store, providers: store.providers.filter((provider) => provider.id !== id) }));
		if (removed) this.changed();
		return [];
	}

	/**
	 * A provider's model list from `GET {base}/models`; empty when it has none
	 * or did not answer. ElevenLabs' holds speech models only, so its Scribe
	 * models are named for voice input.
	 */
	async models(provider: Provider, kind?: SpeechKind): Promise<string[]> {
		if (!DIALECTS[provider.dialect].capabilities.includes('list-models')) return [];
		if (provider.dialect !== 'elevenlabs') return modelIds(await this.list(provider, 'models'));
		return kind === 'stt' ? [...SCRIBE_MODELS] : elevenLabsSpeechModels(await this.list(provider, 'models'));
	}

	/** The voices a provider's key may use; empty when its dialect has no such list or it did not answer. */
	async voices(provider: Provider): Promise<ProviderVoice[]> {
		if (!DIALECTS[provider.dialect].capabilities.includes('list-voices')) return [];
		return elevenLabsVoices(await this.list(provider, 'voices'));
	}

	/** The body of `GET {base}/{path}`, or empty when it did not answer with one. */
	private async list(provider: Provider, path: string): Promise<string> {
		const base = this.baseUrlOf(provider);
		if (!/^https?:\/\//i.test(base.trim())) return '';
		const secret = this.secret(provider);
		const headers = provider.dialect === 'elevenlabs' ? elevenLabsHeaders(secret) : authHeaders(secret);
		try {
			const response = await this.http({ url: `${trimBase(base)}/${path}`, method: 'GET', headers });
			return response.status >= 200 && response.status < 300 ? response.text : '';
		} catch {
			return '';
		}
	}

	// Profiles.

	/** Every speech profile this device offers, of one kind or all: the vault's, then its own. */
	speechProfiles(): StoredSpeech[];
	speechProfiles(kind: 'stt'): StoredSpeech<SttProfile>[];
	speechProfiles(kind: 'tts'): StoredSpeech<TtsProfile>[];
	speechProfiles(kind?: SpeechKind): StoredSpeech[];
	speechProfiles(kind?: SpeechKind): StoredSpeech[] {
		const claude = new Set(this.claudeProfiles().map((profile) => profile.id));
		const all = this.allProfiles().filter((entry) => !claude.has(entry.profile.id));
		return kind ? all.filter((entry) => entry.profile.kind === kind) : all;
	}

	private allProfiles(): StoredSpeech[] {
		return merged(this.vaultStore().profiles, this.deviceStore().profiles).map(({ item, origin }) => ({ profile: item, origin }));
	}

	/** The voice-input profiles 0.10.2 had users make for Claude: the built-in one stands for them, with the first one's language. */
	private claudeProfiles(): SttProfile[] {
		const providers = new Set(this.allProviders().filter((entry) => entry.provider.dialect === 'claude-code').map((entry) => entry.provider.id));
		return this.allProfiles().flatMap(({ profile }) => (profile.kind === 'stt' && providers.has(profile.providerId) ? [profile] : []));
	}

	/** Adds or replaces a profile where it is kept; a new one goes to the vault where this device writes it. */
	async saveProfile(profile: SpeechProfile, origin?: ProfileOrigin): Promise<void> {
		const where = origin ?? this.allProfiles().find((entry) => entry.profile.id === profile.id)?.origin ?? this.newOrigin();
		await this.write(where, (store) => ({ ...store, profiles: replacedById(store.profiles, profile) }));
		this.changed();
	}

	/** Removes a profile where this device may; the active one of its kind is cleared. */
	async removeProfile(id: string): Promise<void> {
		const entry = this.allProfiles().find((candidate) => candidate.profile.id === id);
		if (!entry) return;
		const removed = await this.write(entry.origin, (store) => ({ ...store, profiles: store.profiles.filter((profile) => profile.id !== id) }));
		if (!removed) return;
		const kind = entry.profile.kind;
		if (this.activeId(kind) === id) this.options.store.saveLocalStorage(ACTIVE_KEYS[kind], null);
		this.changed();
	}

	/**
	 * Why a profile cannot be used now; null when it can. Its provider first
	 * (gone, no such capability in its dialect, no base URL), then what its
	 * backend says of it.
	 */
	unavailableSpeech(profile: SpeechProfile): string | null {
		const provider = this.provider(profile.providerId);
		const reason = providerUnavailable(profile, provider);
		if (reason) return reason;
		switch (profile.kind) {
			case 'stt': {
				const resolved = this.resolve(profile, provider);
				return this.backend(resolved).unavailable(resolved);
			}
			case 'tts':
				if (!profile.model.trim()) return 'The profile names no model.';
				return provider?.dialect === 'elevenlabs' && !profile.voice.trim() ? 'The profile names no voice, and ElevenLabs needs one.' : null;
			default:
				return 'Cleanup is not built yet.';
		}
	}

	private resolve(profile: SttProfile, provider: Provider | null): VoiceProfile {
		return resolveStt(profile, provider, this.options.localHost?.() ?? null);
	}

	/**
	 * Every voice-input profile this device offers, as the flat profile the
	 * backends take: the vault's, then its own.
	 */
	profiles(): StoredProfile[] {
		const providers = this.providers();
		const stored = this.speechProfiles('stt').map(({ profile, origin }) => ({
			profile: this.resolve(profile, providers.find((entry) => entry.provider.id === profile.providerId)?.provider ?? null),
			origin,
		}));
		return this.claudeLacks === null || this.activeId() === CLAUDE_PROFILE_ID ? [{ profile: this.claudeProfile(), origin: 'device' }, ...stored] : stored;
	}

	// Claude Code's own dictation, built in.

	private claudeProfile(): VoiceProfile {
		return {
			...blankProfile(CLAUDE_PROFILE_ID),
			label: 'Claude',
			backend: 'claude-voice',
			// Empty: Claude is given no language and finds it itself.
			language: this.claudeLanguage() === CLAUDE_AUTO_LANGUAGE ? '' : this.claudeLanguage(),
		};
	}

	/**
	 * The language this device dictates to Claude in, or {@link CLAUDE_AUTO_LANGUAGE}: the one chosen, else the
	 * one of an earlier Claude profile, else auto, which settles on what is spoken and lets languages be mixed.
	 */
	claudeLanguage(): string {
		const chosen = this.options.store.loadLocalStorage(CLAUDE_LANGUAGE_KEY);
		if (chosen === CLAUDE_AUTO_LANGUAGE) return CLAUDE_AUTO_LANGUAGE;
		return [chosen, this.claudeProfiles()[0]?.language].map((code) => (typeof code === 'string' ? claudeLanguageCode(code) : null)).find((code) => code !== null) ?? CLAUDE_AUTO_LANGUAGE;
	}

	setClaudeLanguage(code: string): void {
		this.options.store.saveLocalStorage(CLAUDE_LANGUAGE_KEY, code);
		this.changed();
	}

	/** Why Claude cannot dictate now; null when it can. */
	claudeUnavailable(): string | null {
		if (!this.options.dictationHost?.()) return NO_DICTATION_HOST;
		return this.claudeLacks === undefined ? 'Gjetr is asking the connected machine whether it can.' : this.claudeLacks;
	}

	/** Asks a newly connected machine whether it can dictate through Claude. */
	private lookForClaude(): void {
		const host = this.options.dictationHost?.() ?? null;
		if (!host) {
			// What it lacked may be there when it is back; what it could do, it still can.
			if (this.claudeLacks !== null) this.claudeHost = null;
			return;
		}
		if (host.id === this.claudeHost) return;
		this.claudeHost = host.id;
		this.claudeLacks = undefined;
		(this.options.claudeLacks ?? claudeVoiceLacks)(host).then(
			(lacks) => {
				if (this.claudeHost !== host.id) return;
				this.claudeLacks = lacks;
				this.claudeRetries = 0;
				this.changed();
			},
			() => {
				// Asked again soon, a few times, and at the next change of the connection.
				if (this.claudeHost !== host.id) return;
				this.claudeHost = null;
				if (this.claudeRetries++ < 3) setTimer(() => this.lookForClaude(), 5000);
			},
		);
	}

	/** Why a resolved voice-input profile cannot be used now; null when it can. */
	private unavailable(profile: VoiceProfile): string | null {
		if (profile.id === CLAUDE_PROFILE_ID) return this.claudeUnavailable();
		const stored = this.speechProfiles('stt').find((entry) => entry.profile.id === profile.id)?.profile;
		if (stored) {
			const reason = providerUnavailable(stored, this.provider(stored.providerId));
			if (reason) return reason;
		}
		return this.backend(profile).unavailable(profile);
	}

	/** The profile this device uses. For voice input, Claude where none was chosen and the connected machine can do it. */
	activeId(kind: SpeechKind = 'stt'): string | null {
		const value = this.options.store.loadLocalStorage(ACTIVE_KEYS[kind]);
		const id = typeof value === 'string' && value !== '' ? value : null;
		if (kind !== 'stt') return id;
		if (id === null) return this.claudeLacks === null ? CLAUDE_PROFILE_ID : null;
		if (id === OFF) return null;
		return this.claudeProfiles().some((profile) => profile.id === id) ? CLAUDE_PROFILE_ID : id;
	}

	setActive(id: string | null, kind: SpeechKind = 'stt'): void {
		this.options.store.saveLocalStorage(ACTIVE_KEYS[kind], id ?? (kind === 'stt' ? OFF : null));
		this.changed();
	}

	/** The active voice-input profile with its backend and key; null when none is chosen. */
	active(): ActiveVoice | null {
		const entry = resolveActive(this.profiles(), this.activeId());
		if (!entry) return null;
		const backend = this.backend(entry.profile);
		const id = entry.profile.id;
		return {
			profile: entry.profile,
			origin: entry.origin,
			backend,
			secret: this.secret(entry.profile),
			unavailable: this.unavailable(entry.profile),
			reread: () => this.reread(id, backend),
		};
	}

	/**
	 * A take's profile and key as stored now, for a Retry after the user
	 * corrected them; as a fallback of `chosenId`, with the chosen profile's
	 * language and prompt. Null when it is gone, names another backend now,
	 * or cannot be used: the take then keeps what it had.
	 */
	private reread(id: string, backend: VoiceBackend, chosenId?: string): { profile: VoiceProfile; secret: string | null } | null {
		const profiles = this.profiles();
		const stored = profiles.find((entry) => entry.profile.id === id)?.profile;
		if (!stored || this.backend(stored) !== backend) return null;
		let profile = stored;
		if (chosenId !== undefined) {
			const chosen = profiles.find((entry) => entry.profile.id === chosenId)?.profile;
			if (!chosen) return null;
			profile = { ...stored, language: chosen.language, prompt: chosen.prompt };
		}
		if (this.unavailable(profile) !== null) return null;
		return { profile, secret: this.secret(profile) };
	}

	/**
	 * What a take uses: the active profile, when it can be used now, and
	 * the fallbacks it names (issue #200). The one place a take's profile is
	 * resolved (the mic, the controller and Test microphone all ask here).
	 *
	 * A fallback is left out when it cannot be used now, when it cannot
	 * transcribe the file recording (a realtime or Claude voice profile), or
	 * when it delivers elsewhere than the chosen one. With fallbacks left,
	 * the source's backend is the chain (`./chain.ts`); its profile stays the
	 * chosen one. A chosen OpenAI-compatible profile with live mode on is
	 * cut at pauses (`./pauseSplit.ts`), each piece through the chain.
	 */
	usable(): VoiceSource | null {
		const active = this.active();
		if (!active || active.unavailable !== null) return null;
		const members: VoiceSource[] = [active];
		for (const profile of chainOf(active.profile, this.profiles()).slice(1)) {
			const backend = this.backend(profile);
			if (backend.audio !== 'file' || backend.delivers !== active.backend.delivers || this.unavailable(profile) !== null) continue;
			const chosenId = active.profile.id;
			members.push({ profile, backend, secret: this.secret(profile), reread: () => this.reread(profile.id, backend, chosenId) });
		}
		let backend = members.length === 1 ? active.backend : chainBackend(members);
		if (active.profile.live && active.backend.audio === 'file') backend = pauseSplitBackend(backend, this.options.pauseSplit);
		if (backend === active.backend) return active;
		return { ...active, backend };
	}

	/** The final text stage for a profile's takes, or null (issue #202). */
	finalStage(profile: VoiceProfile): FinalTextStage | null {
		return this.options.finalStage?.(profile) ?? null;
	}

	/** The key a profile or provider names, from this device's secret storage; null for none or not set here. */
	secret(holder: { secretId: string }): string | null {
		if (!holder.secretId) return null;
		try {
			return this.options.secrets?.getSecret(holder.secretId) ?? null;
		} catch {
			return null;
		}
	}

	// Read aloud.

	/** The active read-aloud profile with its provider and key; null when none is chosen. */
	activeSpeaker(): ActiveSpeaker | null {
		const id = this.activeId('tts');
		if (!id) return null;
		const entry = this.speechProfiles('tts').find((candidate) => candidate.profile.id === id);
		if (!entry) return null;
		const provider = this.provider(entry.profile.providerId);
		return {
			profile: entry.profile,
			origin: entry.origin,
			provider,
			secret: provider ? this.secret(provider) : null,
			unavailable: this.unavailableSpeech(entry.profile),
		};
	}

	/**
	 * `text` as audio, through a read-aloud profile (the active one when
	 * left out). Rejects with a {@link VoiceError} when it cannot be used or
	 * the provider fails.
	 */
	async speak(text: string, profile?: TtsProfile): Promise<SpokenAudio> {
		const chosen = profile ?? this.activeSpeaker()?.profile;
		if (!chosen) throw new VoiceError('No read-aloud profile is active on this device.', false);
		const reason = this.unavailableSpeech(chosen);
		const provider = this.provider(chosen.providerId);
		if (reason !== null || !provider) throw new VoiceError(reason ?? 'It names no provider.', false);
		const say = provider.dialect === 'elevenlabs' ? speakElevenLabs : speak;
		return await say(this.http, {
			baseUrl: this.baseUrlOf(provider),
			secret: this.secret(provider),
			model: chosen.model,
			voice: chosen.voice,
			input: text,
			speed: chosen.speed,
			instructions: chosen.instructions,
		});
	}

	// This device's choices for dictation into notes.

	/** Whether this device shows the mic in each note's header (#204); on by default. */
	noteMic(): boolean {
		return this.options.store.loadLocalStorage(NOTE_MIC_KEY) !== false;
	}

	setNoteMic(on: boolean): void {
		this.options.store.saveLocalStorage(NOTE_MIC_KEY, on);
		this.changed();
	}

	/** What a note take does with a selection on this device: replace it (the default) or go after it. */
	noteSelection(): 'replace' | 'after' {
		return this.options.store.loadLocalStorage(NOTE_SELECTION_KEY) === 'after' ? 'after' : 'replace';
	}

	setNoteSelection(mode: 'replace' | 'after'): void {
		this.options.store.saveLocalStorage(NOTE_SELECTION_KEY, mode);
		this.changed();
	}

	/**
	 * Takes the one-take slot for `owner`: false while another holds it, so
	 * a second take does not start anywhere in Obsidian while one runs.
	 */
	claim(owner: object): boolean {
		if (this.slotHolder !== null && this.slotHolder !== owner) return false;
		if (this.slotHolder === owner) return true;
		this.slotHolder = owner;
		this.slotChanged();
		return true;
	}

	/** Gives the slot back; nothing when `owner` does not hold it. */
	release(owner: object): void {
		if (this.slotHolder !== owner) return;
		this.slotHolder = null;
		this.slotChanged();
	}

	/** Whether someone other than `owner` holds the slot. */
	heldElsewhere(owner: object): boolean {
		return this.slotHolder !== null && this.slotHolder !== owner;
	}

	/** Who holds the slot, or null. */
	get holder(): object | null {
		return this.slotHolder;
	}

	/** Hears when the slot is taken or given back. */
	onSlot(listener: () => void): () => void {
		this.slotListeners.add(listener);
		return () => {
			this.slotListeners.delete(listener);
		};
	}

	private slotChanged(): void {
		for (const listener of [...this.slotListeners]) listener();
	}

	/** Makes a surface known to the dictation command; returns what forgets it. */
	addSurface(surface: VoiceSurface): () => void {
		this.surfaceSet.add(surface);
		return () => {
			this.surfaceSet.delete(surface);
		};
	}

	surfaces(): VoiceSurface[] {
		return [...this.surfaceSet];
	}

	/** Something a voice input shows may have changed: the profiles, the active one, a synced file. */
	changed(): void {
		this.lookForClaude();
		for (const listener of [...this.listeners]) listener();
	}

	onChange(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	dispose(): void {
		this.listeners.clear();
		this.slotListeners.clear();
		this.surfaceSet.clear();
		this.slotHolder = null;
	}
}

const SERVICES = new WeakMap<App, VoiceService>();

/** Makes `service` the one `voiceOf(app)` finds; null takes it away again. */
export function provideVoice(app: App, service: VoiceService | null): void {
	if (service) SERVICES.set(app, service);
	else SERVICES.delete(app);
}

/** The plugin's voice input for this app, or null before it is installed or after unload. */
export function voiceOf(app: App): VoiceService | null {
	return SERVICES.get(app) ?? null;
}
