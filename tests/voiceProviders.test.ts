/**
 * Providers with a dialect and typed speech profiles (issue #205,
 * ADR-0018): the one-time migration from 0.10.0's profiles, the capability
 * check, `localhost` from a phone, the provider in use, the model list, and
 * the `speak` capability.
 */

import { describe, expect, it } from 'vitest';
import type { VoiceHttp, VoiceHttpRequest, VoiceHttpResponse } from '../src/voice/openai';
import { normalizeProfiles } from '../src/voice/profiles';
import {
	blankProvider,
	blankSpeechProfile,
	migrateLegacy,
	migrateStored,
	modelIds,
	normalizeSpeechStore,
	relayHost,
	resolveStt,
	rewriteLocalhost,
	type SpeechStore,
	type SttProfile,
	type TtsProfile,
} from '../src/voice/providers';
import { OPPER_DIALECT } from '../src/voice/realtime';
import { VoiceService, type DeviceStore } from '../src/voice/service';
import { acceptedFormat, speak, speechBody } from '../src/voice/speak';

function memoryStore(initial: Record<string, unknown> = {}): DeviceStore & { values: Map<string, unknown> } {
	const values = new Map<string, unknown>(Object.entries(initial));
	return {
		values,
		loadLocalStorage: (key) => values.get(key) ?? null,
		saveLocalStorage: (key, value) => {
			if (value === null) values.delete(key);
			else values.set(key, value);
		},
	};
}

/**
 * 0.10.0's `voiceProfiles` as a real vault held them on 2026-12-02: five
 * Opper profiles on one key, at `/v3/compat` and, for realtime, `/v3`; the
 * Modal nb-whisper-api with warmup on and Opper fallbacks; a keyless
 * Parakeet on the tailnet; chains between them. As written by 0.10.0, with
 * every field.
 */
const V0100: unknown[] = [
	{
		id: 'voice-0a1b2c',
		label: 'Modal NB-Whisper',
		backend: 'openai',
		route: 'direct',
		baseUrl: 'https://lasse--nb-whisper-api-serve.modal.run/v1',
		model: 'NbAiLab/nb-whisper-large',
		language: 'no',
		prompt: 'Dette er en melding til en kodeagent.',
		warmup: true,
		warmupUrl: '',
		extraFields: { hotwords: 'Gjetr, herdr' },
		secretId: 'modal-nbw',
		fallbacks: ['voice-opper-nb', 'voice-parakeet'],
		hidden: false,
		live: true,
		realtimeProtocol: 'openai',
	},
	{
		id: 'voice-opper-nb',
		label: 'Opper NB-Whisper',
		backend: 'openai',
		route: 'direct',
		baseUrl: 'https://api.opper.ai/v3/compat',
		model: 'nb-whisper-large',
		language: 'no',
		prompt: '',
		warmup: false,
		warmupUrl: '',
		extraFields: {},
		secretId: 'opper',
		fallbacks: [],
		hidden: true,
		live: false,
		realtimeProtocol: 'openai',
	},
	{
		id: 'voice-opper-mini',
		label: 'Opper mini',
		backend: 'openai',
		route: 'direct',
		baseUrl: 'https://api.opper.ai/v3/compat/',
		model: 'gpt-4o-mini-transcribe',
		language: '',
		prompt: '',
		warmup: false,
		warmupUrl: '',
		extraFields: {},
		secretId: 'opper',
		fallbacks: [],
		hidden: true,
		live: false,
		realtimeProtocol: 'openai',
	},
	{
		id: 'voice-voxtral-live',
		label: 'Voxtral live',
		backend: 'realtime',
		route: 'direct',
		baseUrl: 'https://api.opper.ai/v3',
		model: 'mistral/voxtral-mini-transcribe-realtime-3-0',
		language: 'no',
		prompt: '',
		warmup: false,
		warmupUrl: '',
		extraFields: {},
		secretId: 'opper',
		fallbacks: ['voice-opper-nb', 'voice-opper-mini'],
		hidden: false,
		live: false,
		realtimeProtocol: 'opper',
	},
	{
		id: 'voice-voxtral',
		label: 'Voxtral batch',
		backend: 'openai',
		route: 'direct',
		baseUrl: 'https://api.opper.ai/v3/compat',
		model: 'mistral/voxtral-mini-2507',
		language: 'no',
		prompt: '',
		warmup: false,
		warmupUrl: '',
		extraFields: {},
		secretId: 'opper',
		fallbacks: [],
		hidden: false,
		live: true,
		realtimeProtocol: 'openai',
	},
	{
		id: 'voice-parakeet',
		label: 'Parakeet on oma',
		backend: 'openai',
		route: 'direct',
		baseUrl: 'http://oma:8000/v1',
		model: 'parakeet-tdt-0.6b-v3',
		language: '',
		prompt: '',
		warmup: false,
		warmupUrl: '',
		extraFields: {},
		secretId: '',
		fallbacks: ['voice-opper-mini'],
		hidden: false,
		live: false,
		realtimeProtocol: 'openai',
	},
];

const OPPER = 'provider-api-opper-ai';
const MODAL = 'provider-lasse-nb-whisper-api-serve-modal-run';
const PARAKEET = 'provider-oma-8000';

describe('migrating 0.10.0 profiles', () => {
	const migrated = migrateStored(V0100);

	it('makes one provider per service: origin and key shared, the OpenAI-shaped base kept', () => {
		expect(migrated.providers).toEqual([
			{
				id: MODAL,
				label: 'lasse--nb-whisper-api-serve.modal.run',
				dialect: 'openai',
				baseUrl: 'https://lasse--nb-whisper-api-serve.modal.run/v1',
				secretId: 'modal-nbw',
				warmup: true,
				warmupUrl: '',
			},
			{ id: OPPER, label: 'opper.ai', dialect: 'openai', baseUrl: 'https://api.opper.ai/v3/compat', secretId: 'opper', warmup: false, warmupUrl: '' },
			{ id: PARAKEET, label: 'oma:8000', dialect: 'openai', baseUrl: 'http://oma:8000/v1', secretId: '', warmup: false, warmupUrl: '' },
		]);
	});

	it('makes every profile an stt profile with its id, order, fallbacks and fields', () => {
		expect(migrated.profiles.map((profile) => [profile.id, profile.kind, profile.providerId])).toEqual([
			['voice-0a1b2c', 'stt', MODAL],
			['voice-opper-nb', 'stt', OPPER],
			['voice-opper-mini', 'stt', OPPER],
			['voice-voxtral-live', 'stt', OPPER],
			['voice-voxtral', 'stt', OPPER],
			['voice-parakeet', 'stt', PARAKEET],
		]);
		const modal = migrated.profiles[0] as SttProfile;
		expect(modal).toEqual({
			id: 'voice-0a1b2c',
			label: 'Modal NB-Whisper',
			kind: 'stt',
			providerId: MODAL,
			model: 'NbAiLab/nb-whisper-large',
			hidden: false,
			fallbacks: ['voice-opper-nb', 'voice-parakeet'],
			language: 'no',
			prompt: 'Dette er en melding til en kodeagent.',
			extraFields: { hotwords: 'Gjetr, herdr' },
			live: true,
			liveProtocol: 'pauses',
			route: 'direct',
		});
		expect(migrated.profiles[3]).toMatchObject({ live: true, liveProtocol: 'opper' });
		expect(migrated.profiles[1]).toMatchObject({ live: false, hidden: true });
	});

	it('resolves each profile to what 0.10.0 sent, base and key from the provider', () => {
		const legacy = normalizeProfiles(V0100);
		const providers = new Map(migrated.providers.map((provider) => [provider.id, provider]));
		migrated.profiles.forEach((profile, index) => {
			const resolved = resolveStt(profile as SttProfile, providers.get(profile.providerId) ?? null);
			const before = legacy[index]!;
			if (before.backend === 'realtime') {
				// Its provider has the compat base; the Opper adapter reaches /v3 from it (below).
				expect(resolved).toEqual({ ...before, baseUrl: 'https://api.opper.ai/v3/compat' });
			} else {
				expect(resolved).toEqual({ ...before, baseUrl: before.baseUrl.replace(/\/+$/, '') });
			}
		});
	});

	it('keeps the Opper realtime routes under /v3 with the compat base', async () => {
		const sent: string[] = [];
		const http: VoiceHttp = async (request) => {
			sent.push(request.url);
			return { status: 200, text: JSON.stringify({ client_secret: 'ticket' }) };
		};
		const providers = new Map(migrated.providers.map((provider) => [provider.id, provider]));
		const live = migrated.profiles[3] as SttProfile;
		const resolved = resolveStt(live, providers.get(live.providerId)!);
		const connection = await OPPER_DIALECT.connect(resolved, 'key', http);
		expect(sent).toEqual(['https://api.opper.ai/v3/realtime-sessions']);
		expect(connection.url).toBe('wss://api.opper.ai/v3/realtime');
	});

	it('gives the same ids on every read', () => {
		expect(migrateStored(V0100)).toEqual(migrated);
		expect(migrateStored(JSON.stringify(V0100))).toEqual(migrated);
	});

	it('warms a provider when any of its profiles did, at the URL one of them set', () => {
		const legacy = normalizeProfiles([
			{ id: 'a', baseUrl: 'https://x.modal.run/v1', model: 'm' },
			{ id: 'b', baseUrl: 'https://x.modal.run/v1', model: 'n', warmup: true, warmupUrl: 'https://x.modal.run/wake' },
		]);
		expect(migrateLegacy(legacy).providers).toMatchObject([{ warmup: true, warmupUrl: 'https://x.modal.run/wake' }]);
	});

	it('keeps two services on one origin and key apart when their paths differ', () => {
		const legacy = normalizeProfiles([
			{ id: 'a', baseUrl: 'https://gw.example/whisper/v1', secretId: 'k' },
			{ id: 'b', baseUrl: 'https://gw.example/parakeet/v1', secretId: 'k' },
			{ id: 'c', baseUrl: 'https://gw.example/whisper/v1', secretId: 'other' },
		]);
		const { providers, profiles } = migrateLegacy(legacy);
		expect(providers.map((provider) => [provider.id, provider.baseUrl, provider.secretId])).toEqual([
			['provider-gw-example', 'https://gw.example/whisper/v1', 'k'],
			['provider-gw-example-2', 'https://gw.example/parakeet/v1', 'k'],
			['provider-gw-example-3', 'https://gw.example/whisper/v1', 'other'],
		]);
		expect(profiles.map((profile) => profile.providerId)).toEqual(['provider-gw-example', 'provider-gw-example-2', 'provider-gw-example-3']);
	});

	it('keeps a provider’s id when a 0.10.0 device appends a profile', () => {
		const before = normalizeProfiles([{ id: 'live', backend: 'realtime', realtimeProtocol: 'opper', baseUrl: 'https://api.opper.ai/v3', secretId: 'old' }]);
		const after = normalizeProfiles([...before, { id: 'batch', baseUrl: 'https://api.opper.ai/v3/compat', secretId: 'new' }]);
		const id = migrateLegacy(before).profiles[0]?.providerId;
		expect(id).toBe('provider-api-opper-ai');
		expect(migrateLegacy(after).profiles.map((profile) => profile.providerId)).toEqual([id, 'provider-api-opper-ai-2']);
	});

	it('keeps the ids a real vault’s services have, whatever the order of its profiles', () => {
		const opperLive = { id: 'live', backend: 'realtime', realtimeProtocol: 'opper', baseUrl: 'https://api.opper.ai/v3', secretId: 'opper' };
		const opper = { id: 'nb', baseUrl: 'https://api.opper.ai/v3/compat', secretId: 'opper' };
		const parakeet = { id: 'parakeet', baseUrl: 'http://oma.tailf63b9a.ts.net:8620/v1' };
		const modal = { id: 'modal', baseUrl: 'https://nytafar--nb-whisper-api-whisper-eu-west-modal.modal.run/v1', secretId: 'modal', warmup: true };
		const ids = ['provider-api-opper-ai', 'provider-oma-tailf63b9a-ts-net-8620', 'provider-nytafar-nb-whisper-api-whisper-eu-west-m'];
		for (const order of [
			[opperLive, opper, parakeet, modal],
			[modal, opper, parakeet, opperLive],
		]) {
			expect(new Set(migrateLegacy(normalizeProfiles(order)).providers.map((provider) => provider.id))).toEqual(new Set(ids));
		}
	});

	it('keeps profiles warmed at different URLs on providers of their own', () => {
		const legacy = normalizeProfiles([
			{ id: 'a', baseUrl: 'https://x.modal.run/v1', warmup: true, warmupUrl: 'https://x.modal.run/wake' },
			{ id: 'b', baseUrl: 'https://x.modal.run/v1', warmup: true, warmupUrl: 'https://x.modal.run/other' },
			{ id: 'c', baseUrl: 'https://x.modal.run/v1', warmup: true },
		]);
		const { providers, profiles } = migrateLegacy(legacy);
		expect(providers.map((provider) => [provider.id, provider.warmupUrl])).toEqual([
			['provider-x-modal-run', 'https://x.modal.run/wake'],
			['provider-x-modal-run-2', 'https://x.modal.run/other'],
		]);
		expect(profiles.map((profile) => profile.providerId)).toEqual(['provider-x-modal-run', 'provider-x-modal-run-2', 'provider-x-modal-run']);
	});

	it('leaves an Opper realtime profile with no base URL with none', () => {
		const legacy = normalizeProfiles([{ id: 'live', backend: 'realtime', realtimeProtocol: 'opper', baseUrl: '' }]);
		expect(migrateLegacy(legacy).providers[0]?.baseUrl).toBe('');
	});

	it('points a Claude voice profile at a claude-code provider, unavailable without a host', () => {
		const store = memoryStore({ 'gjetr-voice-active': 'cv' });
		const voice = new VoiceService({ store, secrets: null, legacy: () => [{ id: 'cv', backend: 'claude-voice' }], stopWhenHidden: false });
		expect(voice.providers()[0]?.provider).toMatchObject({ dialect: 'claude-code', id: 'provider-claude-code' });
		expect(voice.active()?.unavailable).toMatch(/herdr-core/);
		expect(voice.usable()).toBeNull();
	});

	it('writes nothing to the vault at load, and the migration with the first edit; voiceProfiles left as it was', async () => {
		const legacy = structuredClone(V0100);
		let shared: SpeechStore | undefined;
		let saves = 0;
		const store = memoryStore();
		const voice = new VoiceService({
			store,
			secrets: null,
			shared: () => shared,
			legacy: () => legacy,
			saveShared: async (speech) => {
				saves += 1;
				shared = structuredClone(speech);
			},
			stopWhenHidden: false,
		});
		voice.migrate();
		voice.migrate();
		// A device that upgrades offline must not write a migration that could win the sync later.
		expect(saves).toBe(0);
		expect(shared).toBeUndefined();
		expect(voice.vaultStore()).toEqual(migrated);
		// Choosing the active profile is this device's, not an edit of the vault's.
		voice.setActive('voice-opper-nb');
		voice.setActive('voice-opper-nb', 'tts');
		expect(saves).toBe(0);
		const tts = { ...blankSpeechProfile('read', 'tts'), providerId: OPPER, model: 'tts' };
		await voice.saveProfile(tts);
		expect(saves).toBe(1);
		expect(shared).toEqual({ ...migrated, profiles: [...migrated.profiles, tts] });
		expect(legacy).toEqual(V0100);
	});

	it('persists the migration with the first provider save or removal too', async () => {
		const fresh = () => {
			let shared: SpeechStore | undefined;
			const voice = new VoiceService({
				store: memoryStore(),
				secrets: null,
				shared: () => shared,
				legacy: () => V0100,
				saveShared: async (speech) => {
					shared = structuredClone(speech);
				},
				stopWhenHidden: false,
			});
			return { voice, shared: () => shared };
		};
		const renamed = fresh();
		await renamed.voice.saveProvider({ ...migrated.providers[1]!, label: 'Opper' });
		expect(renamed.shared()?.providers.map((provider) => provider.label)).toEqual(['lasse--nb-whisper-api-serve.modal.run', 'Opper', 'oma:8000']);
		expect(renamed.shared()?.profiles).toEqual(migrated.profiles);
		const refused = fresh();
		expect(await refused.voice.removeProvider(OPPER)).not.toEqual([]);
		expect(refused.shared()).toBeUndefined();
	});

	it('writes nothing for a vault that had no profiles', async () => {
		let saves = 0;
		const voice = new VoiceService({
			store: memoryStore(),
			secrets: null,
			shared: () => undefined,
			legacy: () => [],
			saveShared: async () => {
				saves += 1;
			},
			stopWhenHidden: false,
		});
		voice.migrate();
		expect(saves).toBe(0);
	});

	it('migrates a device’s own profiles into its local storage, with ids no vault provider has', async () => {
		const device = [V0100[5]];
		const store = memoryStore({ 'gjetr-voice-profiles': JSON.stringify(device), 'gjetr-voice-active': 'voice-parakeet' });
		const voice = new VoiceService({ store, secrets: null, legacy: () => [V0100[1]], stopWhenHidden: true });
		voice.migrate();
		const written = normalizeSpeechStore(store.values.get('gjetr-speech'));
		expect(written?.providers.map((provider) => [provider.id, provider.label])).toEqual([['device-oma-8000', 'oma:8000 (this device)']]);
		expect(store.values.get('gjetr-voice-profiles')).toBe(JSON.stringify(device));
		expect(voice.profiles().map((entry) => [entry.profile.id, entry.origin])).toEqual([
			['voice-opper-nb', 'vault'],
			['voice-parakeet', 'device'],
		]);
		expect(voice.active()?.profile.baseUrl).toBe('http://oma:8000/v1');
	});

	it('points a device’s own profile at the vault’s provider for the same service, else at one of its own', () => {
		const device = [
			{ ...(V0100[2] as object), id: 'mine-opper' },
			{ ...(V0100[2] as object), id: 'mine-other-key', secretId: 'opper-2' },
			{ ...(V0100[0] as object), id: 'mine-modal-cold', warmup: false },
		];
		const store = memoryStore({ 'gjetr-voice-profiles': JSON.stringify(device) });
		const voice = new VoiceService({ store, secrets: null, legacy: () => V0100, stopWhenHidden: false });
		voice.migrate();
		const written = normalizeSpeechStore(store.values.get('gjetr-speech'));
		expect(written?.profiles.map((profile) => [profile.id, profile.providerId])).toEqual([
			['mine-opper', OPPER],
			['mine-other-key', 'device-api-opper-ai'],
			// Warmed nowhere, unlike the vault's: kept apart, so it is not warmed now.
			['mine-modal-cold', 'device-lasse-nb-whisper-api-serve-modal-run'],
		]);
		expect(written?.providers.map((provider) => provider.label)).toEqual(['opper.ai (this device)', 'lasse--nb-whisper-api-serve.modal.run (this device)']);
		expect(voice.providers().filter((entry) => entry.provider.id === OPPER)).toHaveLength(1);
	});

	it('keeps the active profile and its chain after the migration', () => {
		const store = memoryStore({ 'gjetr-voice-active': 'voice-0a1b2c' });
		const voice = new VoiceService({
			store,
			secrets: { getSecret: (id) => (id === 'modal-nbw' ? 'mk' : id === 'opper' ? 'ok' : null) },
			legacy: () => V0100,
			stopWhenHidden: false,
		});
		const active = voice.active();
		expect(active).toMatchObject({ unavailable: null, secret: 'mk' });
		expect(active?.profile).toMatchObject({ warmup: true, live: true, backend: 'openai' });
		// Live mode and two fallbacks: pause-split around a chain.
		const usable = voice.usable();
		expect(usable?.backend).not.toBe(voice.backends.openai);
		expect(usable?.profile.id).toBe('voice-0a1b2c');
	});
});

describe('stored providers and profiles', () => {
	it('drop unknown fields, entries with no id and repeated ids', () => {
		const store = normalizeSpeechStore({
			providers: [{ id: 'p', dialect: 'nope', baseUrl: 'https://x/v1', extra: 1 }, { id: 'p' }, { label: 'no id' }],
			profiles: [
				{ id: 'a', kind: 'tts', providerId: 'p', speed: '1.5', voice: 'alloy', language: 'no' },
				{ id: 'b', kind: 'mystery' },
				{ id: 'c', kind: 'stt', liveProtocol: 'bogus', live: true, route: 'relay' },
				{ id: 'd', kind: 'tts', speed: 9 },
			],
			later: true,
		});
		expect(store?.providers).toEqual([{ ...blankProvider('p'), baseUrl: 'https://x/v1' }]);
		expect(store?.profiles).toEqual([
			{ ...blankSpeechProfile('a', 'tts'), providerId: 'p', speed: 1.5, voice: 'alloy' },
			{ ...blankSpeechProfile('c', 'stt'), live: true, route: 'relay' },
			blankSpeechProfile('d', 'tts'),
		]);
		expect(normalizeSpeechStore(undefined)).toBeNull();
		expect(normalizeSpeechStore('not json')).toBeNull();
	});
});

describe('localhost from a phone', () => {
	it('is the relay’s host, keeping scheme, port and path', () => {
		const host = relayHost('wss://oma.tail1234.ts.net:18767/relay');
		expect(host).toBe('oma.tail1234.ts.net');
		expect(rewriteLocalhost('http://localhost:8000/v1', host)).toBe('http://oma.tail1234.ts.net:8000/v1');
		expect(rewriteLocalhost('http://127.0.0.1:8000/v1', host)).toBe('http://oma.tail1234.ts.net:8000/v1');
		expect(rewriteLocalhost('http://[::1]:8000/v1', host)).toBe('http://oma.tail1234.ts.net:8000/v1');
		expect(rewriteLocalhost('https://LOCALHOST/v1', host)).toBe('https://oma.tail1234.ts.net/v1');
		expect(rewriteLocalhost('http://oma:8000/v1', host)).toBe('http://oma:8000/v1');
		expect(rewriteLocalhost('http://localhost.example/v1', host)).toBe('http://localhost.example/v1');
		expect(rewriteLocalhost('http://localhost:8000/v1', null)).toBe('http://localhost:8000/v1');
		expect(relayHost('ws://[fd7a::1]:18767')).toBe('[fd7a::1]');
		expect(relayHost(null)).toBeNull();
	});

	it('applies to a provider’s base and warmup URLs where the service has a local host', () => {
		const speech: SpeechStore = {
			providers: [{ ...blankProvider('local'), baseUrl: 'http://localhost:8000/v1', warmup: true, warmupUrl: 'http://127.0.0.1:8000/warmup' }],
			profiles: [{ ...blankSpeechProfile('s', 'stt'), providerId: 'local' }],
		};
		const voice = new VoiceService({ store: memoryStore(), secrets: null, shared: () => speech, localHost: () => 'oma', stopWhenHidden: true });
		expect(voice.profiles()[0]?.profile).toMatchObject({ baseUrl: 'http://oma:8000/v1', warmupUrl: 'http://oma:8000/warmup' });
		const desktop = new VoiceService({ store: memoryStore(), secrets: null, shared: () => speech, stopWhenHidden: false });
		expect(desktop.profiles()[0]?.profile.baseUrl).toBe('http://localhost:8000/v1');
	});
});

/** A vault with an OpenAI-compatible provider, a Claude Code one, and profiles on both. */
function speechService(http?: VoiceHttp, store = memoryStore()) {
	let shared: SpeechStore = {
		providers: [
			{ ...blankProvider('opper'), label: 'Opper', baseUrl: 'https://api.opper.ai/v3/compat', secretId: 'opper' },
			{ ...blankProvider('claude'), dialect: 'claude-code' },
		],
		profiles: [
			{ ...blankSpeechProfile('nb', 'stt'), label: 'NB', providerId: 'opper', model: 'nb-whisper' },
			{ ...blankSpeechProfile('iselin', 'tts'), label: 'Iselin', providerId: 'opper', model: 'azure/tts', voice: 'nb-NO-IselinNeural', speed: 1.1 },
			{ ...blankSpeechProfile('cv-tts', 'tts'), providerId: 'claude', model: 'x' },
			{ ...blankSpeechProfile('gone', 'tts'), providerId: 'nowhere', model: 'x' },
			{ ...blankSpeechProfile('tidy', 'cleanup'), providerId: 'opper', model: 'gpt' },
		],
	};
	const voice = new VoiceService({
		store,
		secrets: { getSecret: (id) => (id === 'opper' ? 'op-key' : null) },
		shared: () => shared,
		saveShared: async (speech) => {
			shared = speech;
		},
		stopWhenHidden: false,
		...(http ? { http } : {}),
	});
	return { voice, store };
}

describe('capabilities and kinds', () => {
	it('makes a profile whose provider cannot do its kind unavailable, with the reason', () => {
		const { voice } = speechService();
		const byId = (id: string) => voice.speechProfiles().find((entry) => entry.profile.id === id)!.profile;
		expect(voice.unavailableSpeech(byId('nb'))).toBeNull();
		expect(voice.unavailableSpeech(byId('iselin'))).toBeNull();
		expect(voice.unavailableSpeech(byId('cv-tts'))).toMatch(/has no speech/);
		expect(voice.unavailableSpeech(byId('gone'))).toMatch(/“nowhere” is gone/);
		expect(voice.unavailableSpeech(byId('gone'))).toMatch(/Pick another provider for this profile/);
		expect(voice.unavailableSpeech(byId('tidy'))).toMatch(/Cleanup/);
		expect(voice.unavailableSpeech({ ...(byId('iselin') as TtsProfile), model: '' })).toMatch(/no model/);
	});

	it('keeps one active profile per kind on the device', () => {
		const { voice, store } = speechService();
		voice.setActive('nb');
		voice.setActive('iselin', 'tts');
		expect(store.values.get('gjetr-voice-active')).toBe('nb');
		expect(store.values.get('gjetr-speech-active-tts')).toBe('iselin');
		expect(voice.active()?.profile.id).toBe('nb');
		expect(voice.activeSpeaker()).toMatchObject({ profile: { id: 'iselin' }, secret: 'op-key', unavailable: null });
		// Voice input sees only stt profiles.
		expect(voice.profiles().map((entry) => entry.profile.id)).toEqual(['nb']);
	});

	it('clears the active profile of the removed profile’s kind only', async () => {
		const { voice } = speechService();
		voice.setActive('nb');
		voice.setActive('iselin', 'tts');
		await voice.removeProfile('iselin');
		expect(voice.activeId('tts')).toBeNull();
		expect(voice.activeId()).toBe('nb');
	});
});

describe('removing a provider', () => {
	it('is refused while a profile uses it, naming them', async () => {
		const { voice } = speechService();
		expect(await voice.removeProvider('opper')).toEqual(['NB', 'Iselin', 'gpt']);
		expect(voice.provider('opper')).not.toBeNull();
		await voice.removeProfile('cv-tts');
		expect(await voice.removeProvider('claude')).toEqual([]);
		expect(voice.provider('claude')).toBeNull();
	});
});

describe('the model list', () => {
	it('comes from GET {base}/models with the provider’s key', async () => {
		const sent: VoiceHttpRequest[] = [];
		const http: VoiceHttp = async (request) => {
			sent.push(request);
			return { status: 200, text: JSON.stringify({ object: 'list', data: [{ id: 'b-model' }, { id: 'a-model' }, { id: 'a-model' }] }) };
		};
		const { voice } = speechService(http);
		expect(await voice.models(voice.provider('opper')!)).toEqual(['a-model', 'b-model']);
		expect(sent[0]).toMatchObject({ url: 'https://api.opper.ai/v3/compat/models', method: 'GET', headers: { Authorization: 'Bearer op-key' } });
	});

	it('is empty where the provider does not answer with one', async () => {
		const { voice } = speechService(async () => ({ status: 404, text: 'no' }));
		expect(await voice.models(voice.provider('opper')!)).toEqual([]);
		const failing = speechService(async () => Promise.reject(new Error('down'))).voice;
		expect(await failing.models(failing.provider('opper')!)).toEqual([]);
		expect(await failing.models(failing.provider('claude')!)).toEqual([]);
		expect(modelIds('["x", {"name": "y"}]')).toEqual(['x', 'y']);
	});
});

describe('speak', () => {
	const decoder = new TextDecoder();
	const audio = new Uint8Array([1, 2, 3]).buffer;

	function recording(answers: VoiceHttpResponse[]) {
		const sent: { url: string; body: Record<string, unknown>; headers: Record<string, string> }[] = [];
		const http: VoiceHttp = async (request) => {
			sent.push({ url: request.url, body: JSON.parse(decoder.decode(request.body)) as Record<string, unknown>, headers: request.headers });
			return answers.shift() ?? { status: 500, text: '' };
		};
		return { http, sent };
	}

	it('posts JSON to {base}/audio/speech with the profile’s fields', async () => {
		const { http, sent } = recording([{ status: 200, text: '', arrayBuffer: audio }]);
		const { voice } = speechService(http);
		voice.setActive('iselin', 'tts');
		const spoken = await voice.speak('Hei.');
		expect(spoken).toEqual({ data: audio, format: 'mp3', mimeType: 'audio/mpeg' });
		expect(sent).toEqual([
			{
				url: 'https://api.opper.ai/v3/compat/audio/speech',
				headers: { Authorization: 'Bearer op-key' },
				body: { model: 'azure/tts', input: 'Hei.', response_format: 'mp3', voice: 'nb-NO-IselinNeural', speed: 1.1 },
			},
		]);
	});

	it('sends voice, speed and instructions only when set', () => {
		const request = { baseUrl: 'x', secret: null, model: 'm', voice: '', input: 'i', speed: null, instructions: '  ' };
		expect(speechBody(request, 'wav')).toEqual({ model: 'm', input: 'i', response_format: 'wav' });
		expect(speechBody({ ...request, instructions: 'calm' }, 'mp3')).toMatchObject({ instructions: 'calm' });
	});

	it('tries once more in the format a 400 says the model accepts', async () => {
		const opper = JSON.stringify({ error: { message: 'format "mp3" is not supported by this model; it accepts: wav' } });
		const { http, sent } = recording([
			{ status: 400, text: opper },
			{ status: 200, text: '', arrayBuffer: audio },
		]);
		const spoken = await speak(http, { baseUrl: 'https://api.opper.ai/v3/compat/', secret: 'k', model: 'gemini-tts', voice: '', input: 'Hei.', speed: null, instructions: '' });
		expect(sent.map((request) => request.body.response_format)).toEqual(['mp3', 'wav']);
		expect(spoken).toMatchObject({ format: 'wav', mimeType: 'audio/wav' });
		expect(acceptedFormat('format "mp3" is not supported by this model; it accepts: wav')).toBe('wav');
		expect(acceptedFormat('voice "x" is unknown')).toBeNull();
	});

	it('fails with the server’s message, and does not retry the same format', async () => {
		const { http, sent } = recording([
			{ status: 400, text: JSON.stringify({ error: 'format "wav" is not supported; it accepts: wav' }) },
			{ status: 200, text: '', arrayBuffer: audio },
		]);
		const request = { baseUrl: 'https://x/v1', secret: null, model: 'm', voice: '', input: 'i', speed: null, instructions: '', format: 'wav' };
		await expect(speak(http, request)).rejects.toThrow(/answered 400/);
		expect(sent).toHaveLength(1);
		const refused = recording([{ status: 401, text: '' }]);
		await expect(speak(refused.http, request)).rejects.toThrow(/refused the key/);
		const down: VoiceHttp = async () => Promise.reject(new Error('offline'));
		await expect(speak(down, request)).rejects.toMatchObject({ transient: true });
	});

	it('refuses a profile that cannot be used, before any request', async () => {
		const { http, sent } = recording([]);
		const { voice } = speechService(http);
		await expect(voice.speak('Hei.')).rejects.toThrow(/No read-aloud profile/);
		voice.setActive('cv-tts', 'tts');
		await expect(voice.speak('Hei.')).rejects.toThrow(/has no speech/);
		expect(sent).toHaveLength(0);
	});
});
