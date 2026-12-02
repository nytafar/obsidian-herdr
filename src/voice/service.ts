/**
 * The plugin's voice input (issue #193): the profiles, the backends, the
 * active profile on this device, and what a voice input on either half
 * reads to know whether to show its mic.
 *
 * One per plugin half, made by `./install.ts` and found by an `App` through
 * {@link voiceOf}, so a surface mounting a voice input needs no plumbing
 * from the plugin to reach it.
 *
 * Shared by both halves (ADR-0012): nothing here needs Node.
 */

import type { App } from 'obsidian';
import { voiceBackends, type VoiceBackends } from './backends';
import { chainBackend } from './chain';
import { pauseSplitBackend, type PauseSplitOptions } from './pauseSplit';
import type { VoiceSource } from './controller';
import {
	ACTIVE_PROFILE_KEY,
	DEVICE_PROFILES_KEY,
	chainOf,
	mergeProfiles,
	normalizeProfiles,
	resolveActive,
	type ProfileOrigin,
	type StoredProfile,
} from './profiles';
import type { VoiceRecorder } from './recorder';
import type { FinalTextStage, VoiceBackend, VoiceProfile } from './types';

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
	/** The vault's profiles as `data.json` holds them. */
	shared: () => unknown;
	/** Writes the vault's profiles; left out where `data.json` is never written (the phone). */
	saveShared?: (profiles: VoiceProfile[]) => Promise<void>;
	/** Whether a take stops and is kept when the app is hidden: a phone, where nothing records in the background. */
	stopWhenHidden: boolean;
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

/** What a voice input shows for the active profile. */
export interface ActiveVoice extends VoiceSource {
	origin: ProfileOrigin;
	/** Why it cannot be used now; null when it can. */
	unavailable: string | null;
}

export class VoiceService {
	readonly backends: VoiceBackends;
	readonly stopWhenHidden: boolean;
	readonly recorder: (() => VoiceRecorder) | null;
	private readonly listeners = new Set<() => void>();
	/** The one take at a time across Obsidian (#204): whoever holds the slot. */
	private slotHolder: object | null = null;
	private readonly slotListeners = new Set<() => void>();
	private readonly surfaceSet = new Set<VoiceSurface>();

	constructor(private readonly options: VoiceServiceOptions) {
		this.backends = options.backends ?? voiceBackends();
		this.stopWhenHidden = options.stopWhenHidden;
		this.recorder = options.recorder ?? null;
	}

	/** Whether new profiles go to `data.json`; false on a phone. */
	get writesVault(): boolean {
		return this.options.saveShared !== undefined;
	}

	backend(profile: VoiceProfile): VoiceBackend {
		return this.backends[profile.backend];
	}

	/** Every profile this device offers: the vault's, then its own. */
	profiles(): StoredProfile[] {
		return mergeProfiles(normalizeProfiles(this.options.shared()), this.deviceProfiles());
	}

	private deviceProfiles(): VoiceProfile[] {
		return normalizeProfiles(this.options.store.loadLocalStorage(DEVICE_PROFILES_KEY));
	}

	activeId(): string | null {
		const value = this.options.store.loadLocalStorage(ACTIVE_PROFILE_KEY);
		return typeof value === 'string' && value !== '' ? value : null;
	}

	setActive(id: string | null): void {
		this.options.store.saveLocalStorage(ACTIVE_PROFILE_KEY, id);
		this.changed();
	}

	/** The active profile with its backend and key; null when none is chosen. */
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
			unavailable: backend.unavailable(entry.profile),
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
		if (backend.unavailable(profile) !== null) return null;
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
			if (backend.audio !== 'file' || backend.delivers !== active.backend.delivers || backend.unavailable(profile) !== null) continue;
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

	secret(profile: VoiceProfile): string | null {
		if (!profile.secretId) return null;
		try {
			return this.options.secrets?.getSecret(profile.secretId) ?? null;
		} catch {
			return null;
		}
	}

	/** Adds or replaces a profile where it is kept; a new one goes to the vault where this device writes it. */
	async save(profile: VoiceProfile, origin?: ProfileOrigin): Promise<void> {
		const where = origin ?? this.profiles().find((entry) => entry.profile.id === profile.id)?.origin ?? (this.writesVault ? 'vault' : 'device');
		if (where === 'vault' && this.options.saveShared) {
			const list = normalizeProfiles(this.options.shared());
			await this.options.saveShared(replaced(list, profile));
		} else {
			this.options.store.saveLocalStorage(DEVICE_PROFILES_KEY, JSON.stringify(replaced(this.deviceProfiles(), profile)));
		}
		this.changed();
	}

	async remove(id: string): Promise<void> {
		const entry = this.profiles().find((candidate) => candidate.profile.id === id);
		if (!entry) return;
		if (entry.origin === 'vault') {
			if (!this.options.saveShared) return;
			await this.options.saveShared(normalizeProfiles(this.options.shared()).filter((profile) => profile.id !== id));
		} else {
			this.options.store.saveLocalStorage(
				DEVICE_PROFILES_KEY,
				JSON.stringify(this.deviceProfiles().filter((profile) => profile.id !== id)),
			);
		}
		if (this.activeId() === id) this.options.store.saveLocalStorage(ACTIVE_PROFILE_KEY, null);
		this.changed();
	}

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

function replaced(list: readonly VoiceProfile[], profile: VoiceProfile): VoiceProfile[] {
	const at = list.findIndex((candidate) => candidate.id === profile.id);
	if (at < 0) return [...list, profile];
	return list.map((candidate, index) => (index === at ? profile : candidate));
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
