/**
 * How the prompt box looks (#173): its style and how its context readout
 * reads. Two settings, applied live to every open native view.
 *
 * Both are CSS classes only. The box is one structure in every style — the
 * text area, then a toolbar strip with the session bar's pickers, the context
 * readout, a `+`, Stop and Send — and the readout carries both its forms, so
 * a change of setting swaps a class and draws nothing again.
 *
 * Every style has the same controls (Lasse, 2026-11-30): a `+` that opens a
 * menu with attaching images and the permission mode, on desktop as on a
 * phone, so the mode has no pill of its own in any style. What differs is
 * the look:
 *
 * - **Divided**: the strip has its own background and a rule above it.
 * - **Joined**: one surface; the strip is the box's last row.
 * - **Floating**: raised over the transcript with the theme's shadow and a
 *   fade above it; Send and Stop are icon buttons with the theme's own
 *   button radius (Lasse, 2026-11-07: not round, as the mockup had them).
 * - **Rounded** (default, Lasse 2026-11-28: "slippes som default der og"):
 *   one rounded card as in Claude's phone app (Lasse, 2026-11-28). The round
 *   `+` leads the row; the model is a pill; Stop and Send round at the
 *   right, Send an arrow in the accent. It alone folds to one row when empty
 *   and lets the transcript scroll on under it. A stored choice of another
 *   style stays as it is.
 *
 * The readout is **Detail** (`46k / 200k · 23%`) or **Gauge** (a small ring
 * with the percentage, the token count in the tooltip). With no known window
 * the gauge falls back to the token count. The setting's default is **By
 * style** (`auto`, Lasse 2026-11-30): the gauge in the styles drawn as icons
 * (rounded, floating), so the long detail never sits in the compact card, and
 * the detail in the styles with words (divided, joined). Detail or gauge
 * chosen outright holds in every style.
 */

import type { ContextReadout } from './sessionSettings';

export type PromptBoxStyle = 'divided' | 'joined' | 'floating' | 'rounded';
/** The readout's form as drawn. */
export type ContextReadoutStyle = 'detail' | 'gauge';
/** The readout's setting: by style, or one form in every style. */
export type ContextReadoutSetting = 'auto' | ContextReadoutStyle;

export const PROMPT_BOX_STYLES: readonly PromptBoxStyle[] = ['divided', 'joined', 'floating', 'rounded'];
export const CONTEXT_READOUT_SETTINGS: readonly ContextReadoutSetting[] = ['auto', 'detail', 'gauge'];

/** What the settings dropdowns show, sentence case. */
export const PROMPT_BOX_STYLE_LABELS: Readonly<Record<PromptBoxStyle, string>> = {
	divided: 'Divided',
	joined: 'Joined',
	floating: 'Floating',
	rounded: 'Rounded',
};

/** The styles that show Stop, Send and attach as icons alone, so their words go in the aria label. */
export function iconsOnly(style: PromptBoxStyle): boolean {
	return style === 'floating' || style === 'rounded';
}

export const CONTEXT_READOUT_SETTING_LABELS: Readonly<Record<ContextReadoutSetting, string>> = {
	auto: 'By style',
	detail: 'Detail',
	gauge: 'Gauge',
};

export const DEFAULT_PROMPT_BOX_STYLE: PromptBoxStyle = 'rounded';
export const DEFAULT_CONTEXT_READOUT: ContextReadoutSetting = 'auto';

/** The readout a style gets by default: the ring where the style shows icons alone. */
export function styleReadout(style: PromptBoxStyle): ContextReadoutStyle {
	return iconsOnly(style) ? 'gauge' : 'detail';
}

/** The form the readout is drawn in: the setting's, or the style's own when it says by style. */
export function resolveContextReadout(setting: ContextReadoutSetting, style: PromptBoxStyle): ContextReadoutStyle {
	return setting === 'auto' ? styleReadout(style) : setting;
}

/** A stored or hand-edited value read as a box style; anything else is the default. */
export function normalizePromptBoxStyle(value: unknown): PromptBoxStyle {
	return PROMPT_BOX_STYLES.find((style) => style === value) ?? DEFAULT_PROMPT_BOX_STYLE;
}

/**
 * A stored or hand-edited value read as the readout setting; anything else is
 * the default. A stored `detail` or `gauge` stays what it was.
 */
export function normalizeContextReadout(value: unknown): ContextReadoutSetting {
	return CONTEXT_READOUT_SETTINGS.find((setting) => setting === value) ?? DEFAULT_CONTEXT_READOUT;
}

/**
 * The stored readout from a settings file. Before 0.9.0 the setting had no
 * "By style" and the desktop saved every setting, so a file without
 * `nativeContextReadoutByStyle` holds `detail` as the old default, not as a
 * choice: it reads as `auto`. Every save from 0.9.0 on writes the marker, so a
 * `detail` chosen after that holds. `migrated` is true when the file said
 * `detail` and reads as `auto`, so the desktop writes it back once.
 */
export function storedContextReadout(stored: unknown): { setting: ContextReadoutSetting; migrated: boolean } {
	if (typeof stored !== 'object' || stored === null) return { setting: DEFAULT_CONTEXT_READOUT, migrated: false };
	const file = stored as { nativeContextReadout?: unknown; nativeContextReadoutByStyle?: unknown };
	const setting = normalizeContextReadout(file.nativeContextReadout);
	if (file.nativeContextReadoutByStyle !== true && setting === 'detail') return { setting: 'auto', migrated: true };
	return { setting, migrated: false };
}

/** The class a box style puts on the prompt box. */
export function promptBoxStyleClass(style: PromptBoxStyle): string {
	return `herdr-prompt-style-${style}`;
}

/** Every box style's class, so a change takes the old one off. */
export const PROMPT_BOX_STYLE_CLASSES: readonly string[] = PROMPT_BOX_STYLES.map(promptBoxStyleClass);

/** The class the gauge puts on the readout. */
export const GAUGE_CLASS = 'herdr-is-gauge';

/** What the two settings come to, as the surface reads them per draw: the readout resolved. */
export interface ComposerLook {
	boxStyle: PromptBoxStyle;
	readout: ContextReadoutStyle;
}

/** The look from the two settings as stored, each read through its normalizer. */
export function composerLook(boxStyle: unknown, readout: unknown): ComposerLook {
	const style = normalizePromptBoxStyle(boxStyle);
	return { boxStyle: style, readout: resolveContextReadout(normalizeContextReadout(readout), style) };
}

/**
 * The readout's label, which is also its hover tooltip. The detail form shows
 * the numbers already, so its label is the exact count; the gauge shows only
 * the percentage, so its label leads with the `46k / 200k · 23%` the detail
 * form would have shown. Without a window the gauge shows the token count and
 * the label is the detail one.
 */
export function contextReadoutLabel(readout: ContextReadout, style: ContextReadoutStyle): string {
	if (style === 'gauge' && readout.percent !== '') {
		return `${readout.tokens} · ${readout.percent}. ${readout.title}`;
	}
	return readout.title;
}

/**
 * The ring's arc as an SVG `stroke-dasharray` over a circle whose
 * `pathLength` is 100: the share of the window used, clamped to the ring.
 * An attribute, not a style, so no inline style is ever written.
 */
export function gaugeDash(share: number | null): string {
	const filled = share === null || !Number.isFinite(share) ? 0 : Math.min(100, Math.max(0, share * 100));
	return `${Math.round(filled * 10) / 10} 100`;
}
