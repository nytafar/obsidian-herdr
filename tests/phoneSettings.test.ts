/**
 * The phone's own settings (ADR-0015): an override wins, then the phone
 * default, then the synced value over the built-in defaults.
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, type HerdrSettings } from '../src/settings';
import {
	PHONE_SETTINGS,
	PHONE_SETTING_KEYS,
	baselineLabel,
	phoneOverride,
	resolvePhoneSettings,
	setPhoneOverride,
	type PhoneStore,
} from '../src/mobile/phoneSettings';
import { mobileSettings } from '../src/mobile/agentMenus';

function store(): PhoneStore & { map: Map<string, unknown> } {
	const map = new Map<string, unknown>();
	return {
		map,
		loadLocalStorage: (key) => map.get(key) ?? null,
		saveLocalStorage: (key, value) => {
			if (value === null) map.delete(key);
			else map.set(key, value);
		},
	};
}

function shared(overrides: Partial<HerdrSettings> = {}): HerdrSettings {
	return { ...structuredClone(DEFAULT_SETTINGS), ...overrides };
}

describe('phone settings', () => {
	it('each has exactly one of a shared value and a phone default', () => {
		for (const key of PHONE_SETTING_KEYS) {
			const spec = PHONE_SETTINGS[key] as { shared?: unknown; phoneDefault?: unknown };
			expect([spec.shared !== undefined, spec.phoneDefault !== undefined].filter(Boolean)).toHaveLength(1);
		}
	});

	it('follow the desktop, except the phone defaults, until overridden', () => {
		const s = store();
		const desktop = shared({
			defaultView: 'terminal',
			nativeToolGroups: 'collapse',
			terminalTheme: 'nord',
			terminalFontSize: 20,
			terminalFontFamily: 'JetBrains Mono',
			nativePromptBoxStyle: 'floating',
			nativeContextReadout: 'detail',
			notifications: { ...DEFAULT_SETTINGS.notifications, done: { notice: false, os: true } },
		});
		expect(resolvePhoneSettings(s, desktop)).toEqual({
			notifyBlocked: true,
			notifyDone: false,
			openIn: 'terminal',
			toolGroups: 'collapse',
			// The desktop's 20 px and floating box are not the phone's.
			promptStyle: 'rounded',
			// The readout is shared taste with no phone default (ADR-0015).
			contextReadout: 'detail',
			returnKey: 'auto',
			agentListSide: 'right',
			agentListPlace: 'sheet',
			// This phone's own, on until it says otherwise.
			keepTurns: true,
			terminalFontSize: 13,
			terminalTheme: 'nord',
			// Shared taste with no phone choice follows the desktop (ADR-0015).
			terminalFontFamily: 'JetBrains Mono',
		});
		setPhoneOverride(s, 'openIn', 'native');
		setPhoneOverride(s, 'terminalFontSize', 16);
		setPhoneOverride(s, 'notifyDone', true);
		expect(resolvePhoneSettings(s, desktop)).toMatchObject({ openIn: 'native', terminalFontSize: 16, notifyDone: true });
		setPhoneOverride(s, 'openIn', null);
		expect(resolvePhoneSettings(s, desktop).openIn).toBe('terminal');
	});

	it('offers all four prompt box styles, and keeps what the phone kept before (Lasse, 2026-11-30)', () => {
		expect(PHONE_SETTINGS.promptStyle.options.map((option) => option.value)).toEqual([
			'rounded',
			'divided',
			'joined',
			'floating',
		]);
		const s = store();
		for (const style of ['joined', 'floating', 'divided', 'rounded'] as const) {
			setPhoneOverride(s, 'promptStyle', style);
			// The bare string, under the key it always had.
			expect(s.map.get('gjetr-prompt-style')).toBe(style);
			expect(phoneOverride(s, 'promptStyle')).toBe(style);
		}
	});

	it('reads the context readout by style unless the desktop or the phone says otherwise', () => {
		const s = store();
		expect(PHONE_SETTINGS.contextReadout.options.map((option) => option.value)).toEqual(['auto', 'detail', 'gauge']);
		expect(resolvePhoneSettings(s, shared()).contextReadout).toBe('auto');
		expect(resolvePhoneSettings(s, shared({ nativeContextReadout: 'gauge' })).contextReadout).toBe('gauge');
		expect(baselineLabel('contextReadout', shared({ nativeContextReadout: 'gauge' }), true)).toBe('Same as desktop (Gauge)');
		setPhoneOverride(s, 'contextReadout', 'detail');
		expect(s.map.get('gjetr-phone:contextReadout')).toBe('"detail"');
		expect(resolvePhoneSettings(s, shared({ nativeContextReadout: 'gauge' })).contextReadout).toBe('detail');
		// A hand-edited data.json is read as by style.
		const odd = { ...shared(), nativeContextReadout: 'ring' } as unknown as HerdrSettings;
		expect(resolvePhoneSettings(store(), odd).contextReadout).toBe('auto');
	});

	it('keeps the prompt style where the phone kept it before, and ignores what is not an option', () => {
		const s = store();
		s.map.set('gjetr-prompt-style', 'divided');
		expect(phoneOverride(s, 'promptStyle')).toBe('divided');
		s.map.set('gjetr-phone:terminalFontSize', '99');
		expect(phoneOverride(s, 'terminalFontSize')).toBeNull();
		s.map.set('gjetr-phone:terminalTheme', 'not json');
		expect(phoneOverride(s, 'terminalTheme')).toBeNull();
	});

	it('names the choice of not overriding after what it gives', () => {
		expect(baselineLabel('openIn', shared({ defaultView: 'terminal' }), true)).toBe('Same as desktop (Terminal)');
		expect(baselineLabel('openIn', shared(), false)).toBe('Default (Native view)');
		expect(baselineLabel('terminalFontSize', shared(), true)).toBe('Phone default (13 px)');
	});
});

describe('synced notifications that are partial or broken (review F4)', () => {
	it('fill in the rest from the defaults, so the phone settings resolve', () => {
		const partial = mobileSettings({ notifications: { done: { notice: false } } });
		expect(partial.notifications).toEqual({
			...DEFAULT_SETTINGS.notifications,
			done: { ...DEFAULT_SETTINGS.notifications.done, notice: false },
		});
		expect(resolvePhoneSettings(store(), partial).notifyBlocked).toBe(DEFAULT_SETTINGS.notifications.blocked.notice);
		expect(mobileSettings({ notifications: null }).notifications).toEqual(DEFAULT_SETTINGS.notifications);
		expect(mobileSettings({ notifications: { blocked: 'yes', statusBar: 3 } }).notifications).toEqual(
			DEFAULT_SETTINGS.notifications,
		);
	});
});

describe('the synced readout a phone reads', () => {
	it('a detail from a desktop that saved before "By style" existed is by style; one saved since holds', () => {
		expect(mobileSettings({ nativeContextReadout: 'detail' }).nativeContextReadout).toBe('auto');
		expect(mobileSettings({ nativeContextReadout: 'detail', nativeContextReadoutByStyle: true }).nativeContextReadout).toBe('detail');
		expect(mobileSettings({ nativeContextReadout: 'gauge' }).nativeContextReadout).toBe('gauge');
	});
});
