/**
 * Voice profiles (issue #193) and where they are kept (ADR-0015).
 *
 * - **The vault's profiles** are `voiceProfiles` in `data.json` (vault
 *   scope): a desktop writes them, and every device that receives the file
 *   offers them.
 * - **A device's own profiles** are in local storage (machine scope): the
 *   phone never writes `data.json`, and in a vault whose plugin settings do
 *   not sync it receives none, so it keeps its own. A desktop may too.
 * - **The active profile** is per device, in local storage: one device may
 *   dictate to a local endpoint on the tailnet while another uses the cloud.
 * - **Keys** are in Obsidian's secret storage, per vault and never synced; a
 *   profile holds only the key's id, so a shared profile needs its key set
 *   once on each device.
 *
 * Shared by both halves: nothing here needs Node or the DOM.
 */

import type { RealtimeProtocol, VoiceBackendId, VoiceProfile, VoiceRoute } from './types';

/** Local storage keys. */
export const DEVICE_PROFILES_KEY = 'gjetr-voice-profiles';
export const ACTIVE_PROFILE_KEY = 'gjetr-voice-active';

/** Where a profile is kept. */
export type ProfileOrigin = 'vault' | 'device';

export interface StoredProfile {
	profile: VoiceProfile;
	origin: ProfileOrigin;
}

const BACKEND_IDS: readonly VoiceBackendId[] = ['openai', 'realtime', 'claude-voice'];
const REALTIME_PROTOCOLS: readonly RealtimeProtocol[] = ['openai', 'opper'];
const ROUTES: readonly VoiceRoute[] = ['direct', 'relay'];

function text(value: unknown): string {
	return typeof value === 'string' ? value : '';
}

/** A blank profile on the OpenAI-compatible backend, direct. */
export function blankProfile(id: string): VoiceProfile {
	return {
		id,
		label: '',
		backend: 'openai',
		route: 'direct',
		baseUrl: '',
		model: '',
		language: '',
		prompt: '',
		warmup: false,
		warmupUrl: '',
		extraFields: {},
		secretId: '',
		fallbacks: [],
		hidden: false,
		live: false,
		realtimeProtocol: 'openai',
	};
}

/** Whatever was stored, as a profile; null when it has no id. Unknown fields are dropped. */
export function normalizeProfile(value: unknown): VoiceProfile | null {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
	const raw = value as Record<string, unknown>;
	const id = text(raw.id).trim();
	if (!id) return null;
	const extra: Record<string, string> = {};
	if (raw.extraFields && typeof raw.extraFields === 'object' && !Array.isArray(raw.extraFields)) {
		for (const [name, field] of Object.entries(raw.extraFields as Record<string, unknown>)) {
			if (typeof field === 'string' || typeof field === 'number' || typeof field === 'boolean') extra[name] = String(field);
		}
	}
	return {
		id,
		label: text(raw.label),
		backend: BACKEND_IDS.includes(raw.backend as VoiceBackendId) ? (raw.backend as VoiceBackendId) : 'openai',
		route: ROUTES.includes(raw.route as VoiceRoute) ? (raw.route as VoiceRoute) : 'direct',
		baseUrl: text(raw.baseUrl),
		model: text(raw.model),
		language: text(raw.language),
		prompt: text(raw.prompt),
		warmup: raw.warmup === true,
		warmupUrl: text(raw.warmupUrl),
		extraFields: extra,
		secretId: text(raw.secretId),
		fallbacks: fallbackIds(raw.fallbacks, id),
		hidden: raw.hidden === true,
		live: raw.live === true,
		realtimeProtocol: REALTIME_PROTOCOLS.includes(raw.realtimeProtocol as RealtimeProtocol)
			? (raw.realtimeProtocol as RealtimeProtocol)
			: 'openai',
	};
}

/** Stored fallback ids: strings, trimmed, each once, never the profile's own. Missing before 0.10.0-beta.2. */
function fallbackIds(value: unknown, own: string): string[] {
	if (!Array.isArray(value)) return [];
	const ids: string[] = [];
	for (const item of value) {
		const id = text(item).trim();
		if (id && id !== own && !ids.includes(id)) ids.push(id);
	}
	return ids;
}

/**
 * The profiles a take on `chosen` may use, in order: the chosen one, then
 * each fallback it names that still exists (issue #200). A fallback keeps
 * its own connection (backend, route, base URL, key, model, warmup, extra
 * fields) and takes the chosen profile's language and prompt. Its own
 * fallbacks are not followed.
 */
export function chainOf(chosen: VoiceProfile, profiles: readonly StoredProfile[]): VoiceProfile[] {
	const chain = [chosen];
	for (const id of chosen.fallbacks) {
		if (chain.some((member) => member.id === id)) continue;
		const fallback = profiles.find((entry) => entry.profile.id === id)?.profile;
		if (fallback) chain.push({ ...fallback, language: chosen.language, prompt: chosen.prompt });
	}
	return chain;
}

/** The profiles the mic's menu offers: all but those used only as fallbacks, and the active one always. */
export function menuProfiles(profiles: readonly StoredProfile[], activeId: string | null): StoredProfile[] {
	return profiles.filter((entry) => !entry.profile.hidden || entry.profile.id === activeId);
}

/** A stored list as profiles, the first of each id kept. */
export function normalizeProfiles(value: unknown): VoiceProfile[] {
	if (typeof value === 'string') {
		try {
			value = JSON.parse(value);
		} catch {
			return [];
		}
	}
	if (!Array.isArray(value)) return [];
	const seen = new Set<string>();
	const result: VoiceProfile[] = [];
	for (const item of value) {
		const profile = normalizeProfile(item);
		if (!profile || seen.has(profile.id)) continue;
		seen.add(profile.id);
		result.push(profile);
	}
	return result;
}

/** The vault's profiles, then the device's; a device profile with a vault profile's id is left out. */
export function mergeProfiles(vault: readonly VoiceProfile[], device: readonly VoiceProfile[]): StoredProfile[] {
	const ids = new Set(vault.map((profile) => profile.id));
	return [
		...vault.map((profile) => ({ profile, origin: 'vault' as const })),
		...device.filter((profile) => !ids.has(profile.id)).map((profile) => ({ profile, origin: 'device' as const })),
	];
}

/**
 * The profile this device uses: the one its stored id names, if that still
 * exists. None is chosen for it: with no active profile the mic is hidden.
 */
export function resolveActive(profiles: readonly StoredProfile[], activeId: string | null): StoredProfile | null {
	if (!activeId) return null;
	return profiles.find((entry) => entry.profile.id === activeId) ?? null;
}

/**
 * The warmup URL when none is set: the base URL's origin and `/warmup`,
 * nb-whisper-api's shape (base `…/v1`, warmup at `…/warmup`). Empty for a
 * base URL that is not one.
 */
export function defaultWarmupUrl(baseUrl: string): string {
	const origin = /^(https?:\/\/[^/?#]+)/i.exec(baseUrl.trim())?.[1];
	return origin ? `${origin}/warmup` : '';
}

/** Where a profile's warmups go: nowhere with the toggle off, else the override or the default. */
export function warmupUrlOf(profile: Pick<VoiceProfile, 'warmup' | 'warmupUrl' | 'baseUrl'>): string {
	if (!profile.warmup) return '';
	return profile.warmupUrl.trim() || defaultWarmupUrl(profile.baseUrl);
}

/** What the settings call a profile: its label, else its host, else its id. */
export function profileName(profile: VoiceProfile): string {
	if (profile.label.trim()) return profile.label.trim();
	const host = /^https?:\/\/([^/]+)/i.exec(profile.baseUrl.trim())?.[1];
	return host ?? profile.id;
}

/** A new id, unique among `taken`: lowercase, digits and dashes, as secret ids are too. */
export function newProfileId(taken: Iterable<string>, random: () => number = Math.random): string {
	const used = new Set(taken);
	for (;;) {
		const id = `voice-${Math.floor(random() * 0xffffff).toString(16).padStart(6, '0')}`;
		if (!used.has(id)) return id;
	}
}

/** Extra fields as the settings edit them: one `name=value` per line. */
export function formatExtraFields(fields: Readonly<Record<string, string>>): string {
	return Object.entries(fields)
		.map(([name, value]) => `${name}=${value}`)
		.join('\n');
}

/** `name=value` lines as fields; a line with no `=` or no name is skipped. */
export function parseExtraFields(source: string): Record<string, string> {
	const fields: Record<string, string> = {};
	for (const line of source.split('\n')) {
		const at = line.indexOf('=');
		if (at <= 0) continue;
		const name = line.slice(0, at).trim();
		if (name) fields[name] = line.slice(at + 1).trim();
	}
	return fields;
}
