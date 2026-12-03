/**
 * The phone's own settings (ADR-0015): the taste settings a phone may set
 * for itself, kept in Obsidian's local storage and never in `data.json`,
 * which the mobile half never writes.
 *
 * Each resolves, first that has a value: this phone's override; the phone
 * default, for the few a desktop's value is wrong for on a small screen; the
 * shared value in `data.json` (over the built-in defaults, `mobileSettings`).
 * A vault whose `data.json` never reaches the phone reads the built-in
 * defaults as the shared values.
 *
 * Nothing here needs Node or the DOM.
 */
import type { App } from 'obsidian';
import type { HerdrSettings } from '../settings';
import { PANE_VIEW_NAMES, type PaneView } from '../native/renderMode';
import type { ToolGroupPresentation } from '../native/toolCalls';
import type { ReturnKeyMode } from '../native/promptBox';
import { TERMINAL_THEMES, TERMINAL_THEME_LABELS, type TerminalThemeName } from '../views/renderer/themes';
import {
	CONTEXT_READOUT_SETTINGS,
	CONTEXT_READOUT_SETTING_LABELS,
	PROMPT_BOX_STYLE_LABELS,
	type ContextReadoutSetting,
	type PromptBoxStyle,
} from '../native/composerLook';

/**
 * The prompt box's looks on a phone: the four the desktop has (Lasse,
 * 2026-11-30), the rounded card (Claude's app) first as the phone default.
 */
export const MOBILE_PROMPT_STYLES: readonly PromptBoxStyle[] = ['rounded', 'divided', 'joined', 'floating'];
export type MobilePromptStyle = PromptBoxStyle;

/** The taste settings this phone may choose for itself, each a row in its settings. */
export interface PhoneChoices {
	/** A notice when an agent is blocked. */
	notifyBlocked: boolean;
	/** A notice when an agent finished its turn. */
	notifyDone: boolean;
	/** What a tapped agent opens in. */
	openIn: PaneView;
	toolGroups: ToolGroupPresentation;
	promptStyle: MobilePromptStyle;
	/** How the prompt box shows how full the context is; by style unless set. */
	contextReadout: ContextReadoutSetting;
	/** Terminal font size in pixels. */
	terminalFontSize: number;
	terminalTheme: TerminalThemeName;
	/** What Return does in the prompt box. */
	returnKey: ReturnKeyMode;
	/** Which sidebar holds the agent list on a tablet. */
	agentListSide: 'left' | 'right';
	/** Where the agent list is on a phone: a sheet over what is on screen, or a sidebar, a swipe away. */
	agentListPlace: 'sheet' | 'left' | 'right';
	/**
	 * Whether the last turns of recent conversations are kept on this device
	 * across Obsidian being ended (`./tailStore.ts`). A machine fact more than
	 * a taste (ADR-0015): it has a phone default and no shared value.
	 */
	keepTurns: boolean;
}

/**
 * Every taste setting as this phone uses it: its own choices, and the shared
 * ones it offers no choice for, which follow `data.json` (ADR-0015).
 */
export interface PhoneSettings extends PhoneChoices {
	/** The terminal's font, the desktop's; blank is Obsidian's monospace font. */
	terminalFontFamily: string;
}

export type PhoneSettingKey = keyof PhoneChoices;

export interface PhoneOption<T> {
	value: T;
	label: string;
}

/**
 * One setting: its options, and either the shared value it follows or the
 * phone default it starts from. Exactly one of `shared` and `phoneDefault`.
 */
export interface PhoneSettingSpec<T> {
	name: string;
	desc: string;
	options: readonly PhoneOption<T>[];
	shared?: (settings: HerdrSettings) => T;
	phoneDefault?: T;
	/** Shown on a tablet only: it has no meaning on a phone. */
	tabletOnly?: boolean;
	/** Shown on a phone only: it has no meaning on a tablet. */
	phoneOnly?: boolean;
}

const ON_OFF: readonly PhoneOption<boolean>[] = [
	{ value: true, label: 'On' },
	{ value: false, label: 'Off' },
];

export const MOBILE_FONT_SIZES = [11, 12, 13, 14, 15, 16, 18] as const;

export const PHONE_SETTINGS: { readonly [K in PhoneSettingKey]: PhoneSettingSpec<PhoneSettings[K]> } = {
	notifyBlocked: {
		name: 'Notify when an agent is blocked',
		desc: 'A notice when an agent waits for an answer. Tap it to open the agent.',
		options: ON_OFF,
		shared: (settings) => settings.notifications.blocked.notice,
	},
	notifyDone: {
		name: 'Notify when an agent is done',
		desc: 'A notice when an agent finished its turn.',
		options: ON_OFF,
		shared: (settings) => settings.notifications.done.notice,
	},
	openIn: {
		name: 'Open agents in',
		desc: 'What a tapped agent shows first. Either can switch to the other from the tab.',
		options: [
			{ value: 'native', label: PANE_VIEW_NAMES.native },
			{ value: 'terminal', label: PANE_VIEW_NAMES.terminal },
		],
		shared: (settings) => settings.defaultView,
	},
	toolGroups: {
		name: 'Tool groups',
		desc: 'What a turn’s tool calls look like in the native view.',
		options: [
			{ value: 'highlight', label: 'Highlight changes and sources' },
			{ value: 'collapse', label: 'Collapse everything' },
		],
		shared: (settings) => settings.nativeToolGroups,
	},
	promptStyle: {
		name: 'Prompt box',
		desc: 'How the box you type in looks. Rounded is one card, as in Claude’s app; divided and joined are a low strip that leaves more room for the conversation; floating raises the box over it. Each has a + for images and the permission mode.',
		options: MOBILE_PROMPT_STYLES.map((style) => ({ value: style, label: PROMPT_BOX_STYLE_LABELS[style] })),
		phoneDefault: 'rounded',
	},
	contextReadout: {
		name: 'Context readout',
		desc: 'How the prompt box shows how full the context window is. By style is a ring in the rounded and floating boxes and the token counts in the others; detail and gauge hold in every style.',
		options: CONTEXT_READOUT_SETTINGS.map((setting) => ({ value: setting, label: CONTEXT_READOUT_SETTING_LABELS[setting] })),
		shared: (settings) => settings.nativeContextReadout,
	},
	returnKey: {
		name: 'Return key',
		desc: 'What Return does in the prompt box. Automatic: a new line on the on-screen keyboard; with a hardware keyboard, Return sends and Shift+Return is a new line.',
		options: [
			{ value: 'auto', label: 'Automatic' },
			{ value: 'send', label: 'Sends' },
			{ value: 'newline', label: 'New line' },
		],
		phoneDefault: 'auto',
	},
	terminalFontSize: {
		name: 'Terminal font size',
		desc: 'In pixels. A larger size gives fewer columns, and the agent redraws to fit them.',
		options: MOBILE_FONT_SIZES.map((size) => ({ value: size, label: `${size} px` })),
		phoneDefault: 13,
	},
	terminalTheme: {
		name: 'Terminal theme',
		desc: 'The terminal tab’s colours. Obsidian follows the vault’s theme.',
		options: TERMINAL_THEMES.map((theme) => ({ value: theme, label: TERMINAL_THEME_LABELS[theme] })),
		shared: (settings) => settings.terminalTheme,
	},
	agentListSide: {
		name: 'Agent list on a tablet',
		desc: 'The sidebar the agent list sits in. A tablet’s sidebar shows one view at a time, so on the right it leaves the files their own.',
		options: [
			{ value: 'right', label: 'Right sidebar' },
			{ value: 'left', label: 'Left sidebar' },
		],
		phoneDefault: 'right',
		tabletOnly: true,
	},
	agentListPlace: {
		name: 'Agent list',
		desc: 'Where the agents button opens the list: a sheet over what is on screen, or a sidebar, which you can also swipe in.',
		options: [
			{ value: 'sheet', label: 'Sheet' },
			{ value: 'left', label: 'Left sidebar' },
			{ value: 'right', label: 'Right sidebar' },
		],
		phoneDefault: 'sheet',
		phoneOnly: true,
	},
	keepTurns: {
		name: 'Keep recent turns on this phone',
		desc: 'The last turns of your six most recent conversations, up to 256 KB each, are kept in Obsidian’s own storage on this phone, so a conversation shows at once when Obsidian starts again. They may hold tool output and file contents. Never written to the vault or its settings, and never synced. Turning this off deletes them, and so does forgetting the relay.',
		options: ON_OFF,
		phoneDefault: true,
	},
};

export const PHONE_SETTING_KEYS = Object.keys(PHONE_SETTINGS) as PhoneSettingKey[];

/** Where an override is kept. The prompt style keeps the key it had before this module. */
function storageKey(key: PhoneSettingKey): string {
	return key === 'promptStyle' ? 'gjetr-prompt-style' : `gjetr-phone:${key}`;
}

/** Reads and writes this device's overrides; `App` in the plugin, a map in a test. */
export interface PhoneStore {
	loadLocalStorage(key: string): unknown;
	saveLocalStorage(key: string, value: unknown): void;
}

/** The stored override when it is one of the setting's options, else null. */
export function phoneOverride<K extends PhoneSettingKey>(store: PhoneStore, key: K): PhoneSettings[K] | null {
	const raw = store.loadLocalStorage(storageKey(key));
	if (raw === null || raw === undefined) return null;
	let value: unknown = raw;
	// The prompt style was stored as the bare string; the others as JSON.
	if (key !== 'promptStyle' && typeof raw === 'string') {
		try {
			value = JSON.parse(raw);
		} catch {
			return null;
		}
	}
	const spec = PHONE_SETTINGS[key] as PhoneSettingSpec<PhoneSettings[K]>;
	const option = spec.options.find((candidate) => candidate.value === value);
	return option ? option.value : null;
}

/** Stores an override, or clears it with null so the setting follows again. */
export function setPhoneOverride<K extends PhoneSettingKey>(
	store: PhoneStore,
	key: K,
	value: PhoneSettings[K] | null,
): void {
	if (value === null) {
		store.saveLocalStorage(storageKey(key), null);
		return;
	}
	store.saveLocalStorage(storageKey(key), key === 'promptStyle' ? value : JSON.stringify(value));
}

/** A setting's value without this phone's override: the phone default, or the shared value. */
export function phoneBaseline<K extends PhoneSettingKey>(key: K, shared: HerdrSettings): PhoneSettings[K] {
	const spec = PHONE_SETTINGS[key] as PhoneSettingSpec<PhoneSettings[K]>;
	if (spec.phoneDefault !== undefined) return spec.phoneDefault;
	const value = spec.shared?.(shared);
	// A hand-edited data.json may hold anything: an unknown value is the first option.
	const option = spec.options.find((candidate) => candidate.value === value);
	return option ? option.value : (spec.options[0] as PhoneOption<PhoneSettings[K]>).value;
}

/** Every setting as this phone uses it now. */
export function resolvePhoneSettings(store: PhoneStore, shared: HerdrSettings): PhoneSettings {
	const resolved = {} as Record<PhoneSettingKey, unknown>;
	for (const key of PHONE_SETTING_KEYS) resolved[key] = phoneOverride(store, key) ?? phoneBaseline(key, shared);
	const choices = resolved as unknown as PhoneChoices;
	const fontFamily = typeof shared.terminalFontFamily === 'string' ? shared.terminalFontFamily : '';
	return { ...choices, terminalFontFamily: fontFamily };
}

/**
 * What the "not overridden" choice is called: the phone's own default, the
 * desktop's value when this vault's `data.json` reaches the phone, else the
 * built-in default.
 */
export function baselineLabel<K extends PhoneSettingKey>(key: K, shared: HerdrSettings, synced: boolean): string {
	const spec = PHONE_SETTINGS[key] as PhoneSettingSpec<PhoneSettings[K]>;
	const value = phoneBaseline(key, shared);
	const label = spec.options.find((option) => option.value === value)?.label ?? String(value);
	if (spec.phoneDefault !== undefined) return `Phone default (${label})`;
	return synced ? `Same as desktop (${label})` : `Default (${label})`;
}

/** Local storage through Obsidian, per vault and per device. */
export function appStore(app: App): PhoneStore {
	return {
		loadLocalStorage: (key) => app.loadLocalStorage(key) as unknown,
		saveLocalStorage: (key, value) => app.saveLocalStorage(key, value),
	};
}
