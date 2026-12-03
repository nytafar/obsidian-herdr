/**
 * Providers with a dialect, and typed speech profiles that point at them
 * (issue #205, ADR-0018).
 *
 * - **A provider** is a service entered once: its dialect (the API shape it
 *   speaks), base URL, key id and, for a Modal deployment, a warmup. The
 *   model is never part of it: it is a field in each request.
 * - **A profile** has a kind (`stt`, `tts`, `cleanup`), names its provider
 *   and model, and carries its kind's own fields. Each kind has its own
 *   active profile per device.
 * - **The path** comes from the capability asked for and the provider's
 *   dialect ({@link DIALECTS}); a profile whose provider's dialect lacks its
 *   capability is unavailable, with that reason.
 * - **Where they are kept** follows 0.10.0's two scopes (ADR-0015): the
 *   vault's in `data.json` as `speech`, a device's own in local storage.
 *
 * The backends (`./openai.ts`, `./realtime.ts`, `./chain.ts`) still take the
 * flat {@link VoiceProfile} they took in 0.10.0: {@link resolveStt} makes one
 * from an `stt` profile and its provider, so voice input behaves as before.
 *
 * 0.10.0's `voiceProfiles` are read once by {@link migrateLegacy} and left
 * alone, so a downgrade still finds them.
 *
 * Shared by both halves: nothing here needs Node or the DOM.
 */

import { normalizeProfiles } from './profiles';
import type { RealtimeProtocol, VoiceProfile, VoiceRoute } from './types';

/** The API shapes a provider may speak. `elevenlabs` is ElevenLabs' own (`./elevenlabs.ts`). `claude-code` is declared for Claude voice (#199) and has nothing built. */
export type Dialect = 'openai' | 'elevenlabs' | 'claude-code';

/** What a profile asks of its provider. */
export type Capability = 'transcribe' | 'transcribe-live' | 'speak' | 'complete' | 'list-models' | 'list-voices';

export interface DialectInfo {
	/** Sentence case, for the settings. */
	label: string;
	/** What it can do now. */
	capabilities: readonly Capability[];
	/** Whether its providers have a base URL. */
	needsUrl: boolean;
	/** The base URL of a provider that sets none; empty when there is no such default. */
	defaultUrl: string;
	/** Why a profile on it cannot be used at all yet; null when it can. */
	notBuilt: string | null;
}

/** Why Claude voice cannot be picked yet. */
export const CLAUDE_CODE_NOT_BUILT = 'Claude voice needs the relay’s audio channel, which is not built yet.';

export const DIALECTS: Readonly<Record<Dialect, DialectInfo>> = {
	openai: {
		label: 'OpenAI-compatible',
		capabilities: ['transcribe', 'transcribe-live', 'speak', 'complete', 'list-models'],
		needsUrl: true,
		defaultUrl: '',
		notBuilt: null,
	},
	elevenlabs: {
		label: 'ElevenLabs',
		capabilities: ['transcribe', 'transcribe-live', 'speak', 'list-models', 'list-voices'],
		needsUrl: true,
		defaultUrl: 'https://api.elevenlabs.io/v1',
		notBuilt: null,
	},
	'claude-code': {
		label: 'Claude Code (not available yet)',
		capabilities: [],
		needsUrl: false,
		defaultUrl: '',
		notBuilt: CLAUDE_CODE_NOT_BUILT,
	},
};

const DIALECT_IDS = Object.keys(DIALECTS) as Dialect[];

/** A service, entered once and referenced by profiles. */
export interface Provider {
	/** Stable id, lowercase letters, digits and dashes. */
	id: string;
	label: string;
	dialect: Dialect;
	/** The API's base, `…/v1`; the capability's path follows it. Empty for a dialect with no URL. */
	baseUrl: string;
	/** The id of the key in Obsidian's secret storage; empty for none. */
	secretId: string;
	/**
	 * Warm the server while recording runs. Built for the Modal deployment
	 * (`POST <origin>/warmup`, retried on 503); not an API other services have.
	 */
	warmup: boolean;
	/** Where the warmup goes when not the base URL's origin and `/warmup`; empty for that. */
	warmupUrl: string;
}

export type SpeechKind = 'stt' | 'tts' | 'cleanup';
export const SPEECH_KINDS: readonly SpeechKind[] = ['stt', 'tts', 'cleanup'];

/**
 * How an `stt` profile is live: cut at pauses and each piece transcribed
 * (`pauses`), or a realtime protocol whose adapter knows its vendor's
 * layout (`openai`, `opper`).
 */
export type LiveProtocol = 'pauses' | RealtimeProtocol;
const LIVE_PROTOCOLS: readonly LiveProtocol[] = ['pauses', 'openai', 'opper', 'elevenlabs'];

interface ProfileBase {
	id: string;
	label: string;
	providerId: string;
	/** The `model` field of each request. */
	model: string;
	/** Used only as a fallback: left out of menus. */
	hidden: boolean;
	/** Other profiles of the same kind to try, in order. */
	fallbacks: string[];
}

export interface SttProfile extends ProfileBase {
	kind: 'stt';
	/** ISO 639-1, or empty to let the server detect it. */
	language: string;
	prompt: string;
	/** More form fields (`hotwords`), each sent only when set. */
	extraFields: Record<string, string>;
	/** Whether the text streams in while recording runs. */
	live: boolean;
	liveProtocol: LiveProtocol;
	/**
	 * Which device sends the audio: this one, or through the relay (#198,
	 * not built). It sits above the provider, so it stays on the profile.
	 */
	route: VoiceRoute;
}

export interface TtsProfile extends ProfileBase {
	kind: 'tts';
	voice: string;
	/** 0.25 to 4; null for the server's default. */
	speed: number | null;
	/** How to speak, for models that take it; empty for none. */
	instructions: string;
}

/** Cleanup (#202): its prompt comes from the vault note. Stored only, for now. */
export interface CleanupProfile extends ProfileBase {
	kind: 'cleanup';
}

export type SpeechProfile = SttProfile | TtsProfile | CleanupProfile;

/** What the vault's `data.json` and a device's local storage keep. */
export interface SpeechStore {
	providers: Provider[];
	profiles: SpeechProfile[];
}

/** The capability a profile needs from its provider. */
export function capabilityOf(profile: SpeechProfile): Capability {
	switch (profile.kind) {
		case 'stt':
			return profile.live && profile.liveProtocol !== 'pauses' ? 'transcribe-live' : 'transcribe';
		case 'tts':
			return 'speak';
		default:
			return 'complete';
	}
}

const CAPABILITY_WORDS: Record<Capability, string> = {
	transcribe: 'transcription',
	'transcribe-live': 'realtime transcription',
	speak: 'speech',
	complete: 'chat completions',
	'list-models': 'a model list',
	'list-voices': 'a voice list',
};

/**
 * Why a profile cannot be used with its provider, from the provider's side:
 * it is gone, its dialect has nothing built, lacks the capability, or has
 * no base URL. Null when the provider is fine; the backend may still object.
 */
export function providerUnavailable(profile: SpeechProfile, provider: Provider | null): string | null {
	if (!provider) {
		// A provider may be removed on another device, which cannot see this device's profiles.
		return profile.providerId
			? `Its provider “${profile.providerId}” is gone. Pick another provider for this profile in Gjetr’s voice settings.`
			: 'It names no provider.';
	}
	const dialect = DIALECTS[provider.dialect];
	if (dialect.notBuilt) return dialect.notBuilt;
	const capability = capabilityOf(profile);
	if (!dialect.capabilities.includes(capability)) return `${providerName(provider)} has no ${CAPABILITY_WORDS[capability]}.`;
	if (dialect.needsUrl && !/^https?:\/\//i.test(providerBase(provider))) return `${providerName(provider)} has no base URL.`;
	// ElevenLabs has a realtime protocol of its own, and no other provider speaks it.
	if (capability === 'transcribe-live' && profile.kind === 'stt' && (profile.liveProtocol === 'elevenlabs') !== (provider.dialect === 'elevenlabs')) {
		return provider.dialect === 'elevenlabs'
			? 'ElevenLabs has its own realtime protocol. Choose “ElevenLabs realtime” under Live transcription.'
			: `${providerName(provider)} does not speak ElevenLabs’ realtime protocol. Choose another under Live transcription.`;
	}
	return null;
}

function text(value: unknown): string {
	return typeof value === 'string' ? value : '';
}

function record(value: unknown): Record<string, unknown> | null {
	return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function stringFields(value: unknown): Record<string, string> {
	const fields: Record<string, string> = {};
	const raw = record(value);
	if (!raw) return fields;
	for (const [name, field] of Object.entries(raw)) {
		if (typeof field === 'string' || typeof field === 'number' || typeof field === 'boolean') fields[name] = String(field);
	}
	return fields;
}

function idList(value: unknown, own: string): string[] {
	if (!Array.isArray(value)) return [];
	const ids: string[] = [];
	for (const item of value) {
		const id = text(item).trim();
		if (id && id !== own && !ids.includes(id)) ids.push(id);
	}
	return ids;
}

export function blankProvider(id: string): Provider {
	return { id, label: '', dialect: 'openai', baseUrl: '', secretId: '', warmup: false, warmupUrl: '' };
}

export function blankSpeechProfile(id: string, kind: 'stt'): SttProfile;
export function blankSpeechProfile(id: string, kind: 'tts'): TtsProfile;
export function blankSpeechProfile(id: string, kind: 'cleanup'): CleanupProfile;
export function blankSpeechProfile(id: string, kind: SpeechKind): SpeechProfile;
export function blankSpeechProfile(id: string, kind: SpeechKind): SpeechProfile {
	const base = { id, label: '', providerId: '', model: '', hidden: false, fallbacks: [] };
	switch (kind) {
		case 'stt':
			return { ...base, kind, language: '', prompt: '', extraFields: {}, live: false, liveProtocol: 'pauses', route: 'direct' };
		case 'tts':
			return { ...base, kind, voice: '', speed: null, instructions: '' };
		default:
			return { ...base, kind: 'cleanup' };
	}
}

/** Whatever was stored, as a provider; null when it has no id. Unknown fields are dropped. */
export function normalizeProvider(value: unknown): Provider | null {
	const raw = record(value);
	if (!raw) return null;
	const id = text(raw.id).trim();
	if (!id) return null;
	return {
		id,
		label: text(raw.label),
		dialect: DIALECT_IDS.includes(raw.dialect as Dialect) ? (raw.dialect as Dialect) : 'openai',
		baseUrl: text(raw.baseUrl),
		secretId: text(raw.secretId),
		warmup: raw.warmup === true,
		warmupUrl: text(raw.warmupUrl),
	};
}

/** A speed as stored: a number from 0.25 to 4, else null. */
export function normalizeSpeed(value: unknown): number | null {
	const speed = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
	return typeof speed === 'number' && Number.isFinite(speed) && speed >= 0.25 && speed <= 4 ? speed : null;
}

/** Whatever was stored, as a profile; null with no id or no known kind. Unknown fields are dropped. */
export function normalizeSpeechProfile(value: unknown): SpeechProfile | null {
	const raw = record(value);
	if (!raw) return null;
	const id = text(raw.id).trim();
	const kind = raw.kind as SpeechKind;
	if (!id || !SPEECH_KINDS.includes(kind)) return null;
	const base = {
		id,
		label: text(raw.label),
		providerId: text(raw.providerId),
		model: text(raw.model),
		hidden: raw.hidden === true,
		fallbacks: idList(raw.fallbacks, id),
	};
	switch (kind) {
		case 'stt':
			return {
				...base,
				kind,
				language: text(raw.language),
				prompt: text(raw.prompt),
				extraFields: stringFields(raw.extraFields),
				live: raw.live === true,
				liveProtocol: LIVE_PROTOCOLS.includes(raw.liveProtocol as LiveProtocol) ? (raw.liveProtocol as LiveProtocol) : 'pauses',
				route: raw.route === 'relay' ? 'relay' : 'direct',
			};
		case 'tts':
			return { ...base, kind, voice: text(raw.voice), speed: normalizeSpeed(raw.speed), instructions: text(raw.instructions) };
		default:
			return { ...base, kind: 'cleanup' };
	}
}

function firstOfEach<T extends { id: string }>(items: readonly unknown[], read: (item: unknown) => T | null): T[] {
	const seen = new Set<string>();
	const result: T[] = [];
	for (const item of items) {
		const value = read(item);
		if (!value || seen.has(value.id)) continue;
		seen.add(value.id);
		result.push(value);
	}
	return result;
}

/**
 * A stored store, from `data.json` or local storage (a JSON string there);
 * null when nothing is stored, which is what sends the reader to the
 * 0.10.0 profiles.
 */
export function normalizeSpeechStore(value: unknown): SpeechStore | null {
	if (typeof value === 'string') {
		try {
			value = JSON.parse(value);
		} catch {
			return null;
		}
	}
	const raw = record(value);
	if (!raw) return null;
	return {
		providers: firstOfEach(Array.isArray(raw.providers) ? raw.providers : [], normalizeProvider),
		profiles: firstOfEach(Array.isArray(raw.profiles) ? raw.profiles : [], normalizeSpeechProfile),
	};
}

/** A base URL without the slashes it ends in. */
export function trimBase(url: string): string {
	return url.trim().replace(/\/+$/, '');
}

/** A provider's base URL: its own, or its dialect's where it sets none. */
export function providerBase(provider: Provider): string {
	return provider.baseUrl.trim() || DIALECTS[provider.dialect].defaultUrl;
}

/** `scheme://host:port`, lowercased, or empty for something that is not a URL. */
export function originOf(url: string): string {
	return (/^(https?:\/\/[^/?#]+)/i.exec(url.trim())?.[1] ?? '').toLowerCase();
}

/** The host and port of a URL, or empty. */
function hostOf(url: string): string {
	return /^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)/i.exec(url.trim())?.[1] ?? '';
}

/**
 * The OpenAI-shaped base of an Opper realtime profile's base: Opper's
 * OpenAI-compatible API is `/v3/compat` beside its own `/v3`, and the Opper
 * realtime adapter reaches `/v3/realtime-sessions` from either.
 */
function opperCompatBase(base: string): string {
	const trimmed = trimBase(base);
	if (!trimmed || /\/compat$/i.test(trimmed)) return trimmed;
	return `${trimmed}/compat`;
}

/**
 * The base a 0.10.0 profile's provider gets: its own, except for an Opper
 * realtime profile, whose provider gets the OpenAI-shaped base beside it.
 */
function providerBaseOf(profile: VoiceProfile): string {
	if (profile.backend === 'realtime' && profile.realtimeProtocol === 'opper') return opperCompatBase(profile.baseUrl);
	return trimBase(profile.baseUrl);
}

/** A provider id from a URL's host, unique among `taken`. */
function providerIdFor(url: string, taken: Set<string>, prefix: string): string {
	const host = hostOf(url).toLowerCase();
	const slug = host.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'service';
	let id = `${prefix}-${slug}`;
	for (let n = 2; taken.has(id); n += 1) id = `${prefix}-${slug}-${n}`;
	taken.add(id);
	return id;
}

/** A provider's label from its URL: the host, without a leading `api.`. */
function providerLabelFor(url: string): string {
	return hostOf(url).replace(/^api\./i, '') || 'Provider';
}

/** The 0.10.0 stt profile fields, without its connection. */
function sttFrom(profile: VoiceProfile, providerId: string): SttProfile {
	const live = profile.backend === 'realtime' || (profile.backend === 'openai' && profile.live);
	return {
		id: profile.id,
		label: profile.label,
		kind: 'stt',
		providerId,
		model: profile.model,
		hidden: profile.hidden,
		fallbacks: [...profile.fallbacks],
		language: profile.language,
		prompt: profile.prompt,
		extraFields: { ...profile.extraFields },
		live,
		liveProtocol: profile.backend === 'realtime' ? profile.realtimeProtocol : 'pauses',
		route: profile.route,
	};
}

/** How {@link migrateLegacy} treats one scope's profiles; left out, the vault's. */
export interface LegacyMigration {
	/** Before each provider id: `provider` for the vault's, `device` for a device's own. */
	idPrefix?: string;
	/** After each provider's label: ` (this device)` for a device's own. */
	labelSuffix?: string;
	/** Providers kept elsewhere (the vault's, for a device's) that a profile on the same service points at instead. */
	shared?: readonly Provider[];
}

/** The warmup URL a 0.10.0 profile asks for: empty when it warms none, or warms at the default. */
function warmupUrlOf(profile: VoiceProfile): string {
	return profile.warmup ? profile.warmupUrl.trim() : '';
}

/**
 * 0.10.0's profiles as providers and `stt` profiles, read once.
 *
 * - Every profile becomes an `stt` profile with its id, so the active
 *   profile and the fallbacks still name it.
 * - Profiles that share base URL and key id share a provider. An Opper
 *   realtime profile at `/v3` counts as the OpenAI-shaped `/v3/compat`
 *   beside it, so it joins the batch profiles there. Two profiles on one
 *   origin and key with different paths are two services and keep a
 *   provider each, so neither changes where it sends.
 * - The provider warms up when any of its profiles did, at the warmup URL
 *   one of them set. Profiles warmed at two different URLs are not merged:
 *   each URL keeps a provider of its own.
 * - A Claude voice profile points at a `claude-code` provider.
 * - The route stays on the profile: it chooses the device that sends,
 *   above any provider.
 *
 * Provider ids come from the host, after the id prefix, and a second
 * service on one host gets `-2`, in the order the profiles are listed: the
 * same profiles give the same ids on every device and every read, and a
 * profile appended later never moves an id an earlier one has.
 *
 * A device's own profiles ({@link LegacyMigration}) use another prefix, so
 * their providers never take a vault provider's id, and a label that says
 * they are this device's. A device profile on a service a vault provider
 * already has (same base URL, key id and warmup) points at that one
 * instead, so a desktop does not list the service twice.
 */
export function migrateLegacy(legacy: readonly VoiceProfile[], options: LegacyMigration = {}): SpeechStore {
	const idPrefix = options.idPrefix ?? 'provider';
	const labelSuffix = options.labelSuffix ?? '';
	const shared = options.shared ?? [];
	const ids = new Set<string>();
	const created: Provider[] = [];
	const chosen = new Map<string, string>();
	for (const profile of legacy) {
		if (profile.backend === 'claude-voice') {
			let provider = shared.find((candidate) => candidate.dialect === 'claude-code') ?? created.find((candidate) => candidate.dialect === 'claude-code');
			if (!provider) {
				const id = `${idPrefix}-claude-code`;
				ids.add(id);
				provider = { ...blankProvider(id), label: `Claude Code${labelSuffix}`, dialect: 'claude-code' };
				created.push(provider);
			}
			chosen.set(profile.id, provider.id);
			continue;
		}
		const base = providerBaseOf(profile);
		const warmupUrl = warmupUrlOf(profile);
		const same = shared.find(
			(candidate) =>
				candidate.dialect === 'openai' &&
				trimBase(candidate.baseUrl) === base &&
				candidate.secretId === profile.secretId &&
				candidate.warmup === profile.warmup &&
				(!profile.warmup || candidate.warmupUrl.trim() === warmupUrl),
		);
		if (same) {
			chosen.set(profile.id, same.id);
			continue;
		}
		let provider = created.find(
			(candidate) =>
				candidate.dialect === 'openai' &&
				candidate.baseUrl === base &&
				candidate.secretId === profile.secretId &&
				(!warmupUrl || !candidate.warmupUrl || candidate.warmupUrl === warmupUrl),
		);
		if (!provider) {
			provider = {
				id: providerIdFor(base, ids, idPrefix),
				label: `${providerLabelFor(base)}${labelSuffix}`,
				dialect: 'openai',
				baseUrl: base,
				secretId: profile.secretId,
				warmup: false,
				warmupUrl: '',
			};
			created.push(provider);
		}
		if (profile.warmup) {
			provider.warmup = true;
			if (!provider.warmupUrl) provider.warmupUrl = warmupUrl;
		}
		chosen.set(profile.id, provider.id);
	}
	return {
		providers: created,
		profiles: legacy.map((profile) => sttFrom(profile, chosen.get(profile.id) ?? '')),
	};
}

/** 0.10.0's stored `voiceProfiles` (a list, or a JSON string of one), migrated. */
export function migrateStored(legacy: unknown, options: LegacyMigration = {}): SpeechStore {
	return migrateLegacy(normalizeProfiles(legacy), options);
}

/** The hosts a phone cannot reach as themselves. */
const LOCAL_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * A URL on `localhost`, `127.0.0.1` or `::1` with its host replaced by
 * `host`, keeping scheme, port and path; any other URL, or no host, as it is.
 */
export function rewriteLocalhost(url: string, host: string | null): string {
	if (!host) return url;
	const match = /^([a-z][a-z0-9+.-]*:\/\/)(\[[^\]]*\]|[^/?#:]*)(.*)$/i.exec(url.trim());
	if (!match) return url;
	const [, scheme = '', name = '', rest = ''] = match;
	return LOCAL_HOSTS.has(name.toLowerCase()) ? `${scheme}${host}${rest}` : url;
}

/** The host of a relay URL (`wss://oma.tailnet.ts.net:18767/…`), without its port; null for none. */
export function relayHost(url: string | null | undefined): string | null {
	if (!url) return null;
	const match = /^[a-z][a-z0-9+.-]*:\/\/(\[[^\]]*\]|[^/?#:]+)/i.exec(url.trim());
	return match?.[1] ?? null;
}

/** The warmup URL when none is set: the base URL's origin and `/warmup`, nb-whisper-api's shape. */
export function defaultProviderWarmupUrl(baseUrl: string): string {
	const origin = /^(https?:\/\/[^/?#]+)/i.exec(baseUrl.trim())?.[1];
	return origin ? `${origin}/warmup` : '';
}

/**
 * The flat profile the backends take, from an `stt` profile and its
 * provider: the provider's base URL, key and warmup; a realtime backend for
 * a live profile on a realtime protocol, otherwise the one for the
 * provider's dialect, Claude voice for a `claude-code` provider. `localHost`
 * replaces a local host in its URLs (a phone, `rewriteLocalhost`).
 */
export function resolveStt(profile: SttProfile, provider: Provider | null, localHost: string | null = null): VoiceProfile {
	const realtime = profile.live && profile.liveProtocol !== 'pauses';
	const backend =
		provider?.dialect === 'claude-code' ? 'claude-voice' : realtime ? 'realtime' : provider?.dialect === 'elevenlabs' ? 'elevenlabs' : 'openai';
	const baseUrl = provider ? rewriteLocalhost(providerBase(provider), localHost) : '';
	return {
		id: profile.id,
		label: profile.label,
		backend,
		route: profile.route,
		baseUrl,
		model: profile.model,
		language: profile.language,
		prompt: profile.prompt,
		warmup: provider?.warmup ?? false,
		warmupUrl: provider ? rewriteLocalhost(provider.warmupUrl, localHost) : '',
		extraFields: { ...profile.extraFields },
		secretId: provider?.secretId ?? '',
		fallbacks: [...profile.fallbacks],
		hidden: profile.hidden,
		live: profile.live && profile.liveProtocol === 'pauses',
		realtimeProtocol: profile.liveProtocol === 'pauses' ? 'openai' : profile.liveProtocol,
	};
}

/** What the settings call a provider: its label, else its host, else its id. */
export function providerName(provider: Provider): string {
	return provider.label.trim() || hostOf(provider.baseUrl) || provider.id;
}

/** What the settings call a profile: its label, else its model, else its id. */
export function speechProfileName(profile: SpeechProfile): string {
	return profile.label.trim() || profile.model.trim() || profile.id;
}

/** A new id, unique among `taken`. */
export function newId(prefix: string, taken: Iterable<string>, random: () => number = Math.random): string {
	const used = new Set(taken);
	for (;;) {
		const id = `${prefix}-${Math.floor(random() * 0xffffff).toString(16).padStart(6, '0')}`;
		if (!used.has(id)) return id;
	}
}

/** The model ids of a `GET {base}/models` answer: `{data: [{id}]}`, `{models: […]}` or a bare list. */
export function modelIds(body: string): string[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		return [];
	}
	const raw = record(parsed);
	const list = Array.isArray(parsed) ? parsed : Array.isArray(raw?.data) ? raw.data : Array.isArray(raw?.models) ? raw.models : [];
	const ids = new Set<string>();
	for (const item of list as unknown[]) {
		const id = typeof item === 'string' ? item : text(record(item)?.id) || text(record(item)?.name);
		if (id.trim()) ids.add(id.trim());
	}
	return [...ids].sort((a, b) => a.localeCompare(b));
}
