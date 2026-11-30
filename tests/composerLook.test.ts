/**
 * How the prompt box looks (#173): the two settings' values, the readout's
 * label in each form, and the gauge's arc.
 */

import { describe, expect, it } from 'vitest';
import {
	contextReadoutLabel,
	gaugeDash,
	CONTEXT_READOUT_SETTINGS,
	DEFAULT_CONTEXT_READOUT,
	normalizeContextReadout,
	normalizePromptBoxStyle,
	PROMPT_BOX_STYLE_CLASSES,
	PROMPT_BOX_STYLES,
	promptBoxStyleClass,
	resolveContextReadout,
	styleReadout,
	storedContextReadout,
} from '../src/native/composerLook';
import { contextReadout } from '../src/native/sessionSettings';

describe('composer look: the settings', () => {
	it('reads the four box styles, and anything else as rounded', () => {
		expect(normalizePromptBoxStyle('divided')).toBe('divided');
		expect(normalizePromptBoxStyle('joined')).toBe('joined');
		expect(normalizePromptBoxStyle('floating')).toBe('floating');
		expect(normalizePromptBoxStyle('rounded')).toBe('rounded');
		expect(normalizePromptBoxStyle('round')).toBe('rounded');
		expect(normalizePromptBoxStyle(undefined)).toBe('rounded');
	});

	it('reads the readout as by style, detail or gauge, and anything else as by style', () => {
		expect(CONTEXT_READOUT_SETTINGS).toEqual(['auto', 'detail', 'gauge']);
		expect(DEFAULT_CONTEXT_READOUT).toBe('auto');
		expect(normalizeContextReadout('auto')).toBe('auto');
		// A stored explicit choice survives (Lasse, 2026-11-30).
		expect(normalizeContextReadout('detail')).toBe('detail');
		expect(normalizeContextReadout('gauge')).toBe('gauge');
		expect(normalizeContextReadout(3)).toBe('auto');
		expect(normalizeContextReadout(undefined)).toBe('auto');
	});

	it('gives every box style its own class', () => {
		expect(promptBoxStyleClass('floating')).toBe('herdr-prompt-style-floating');
		expect(new Set(PROMPT_BOX_STYLE_CLASSES).size).toBe(4);
	});
});

describe('composer look: the readout each style gets', () => {
	it('is the ring in the styles drawn as icons, never the long detail in the rounded card', () => {
		expect(styleReadout('rounded')).toBe('gauge');
		expect(styleReadout('floating')).toBe('gauge');
		expect(styleReadout('divided')).toBe('detail');
		expect(styleReadout('joined')).toBe('detail');
	});

	it('follows the style by default, and an explicit choice overrides it in every style', () => {
		for (const style of PROMPT_BOX_STYLES) {
			expect(resolveContextReadout('auto', style)).toBe(styleReadout(style));
			expect(resolveContextReadout('detail', style)).toBe('detail');
			expect(resolveContextReadout('gauge', style)).toBe('gauge');
		}
	});
});

describe('composer look: the readout', () => {
	const known = contextReadout({ contextUsed: 46_000, contextWindow: { tokens: 200_000, source: 'context-command' } });
	const bare = contextReadout({ contextUsed: 46_000 });

	it('labels the detail form with the exact count', () => {
		expect(contextReadoutLabel(known, 'detail')).toBe(known.title);
	});

	it('leads the gauge’s label with the counts it does not show', () => {
		expect(contextReadoutLabel(known, 'gauge')).toBe(`46k / 200k · 23%. ${known.title}`);
	});

	it('labels a gauge with no window as the detail form, which it falls back to', () => {
		expect(contextReadoutLabel(bare, 'gauge')).toBe(bare.title);
	});

	it('draws the share as the arc over a 100-long circle, clamped', () => {
		expect(known.share).toBeCloseTo(0.23);
		expect(gaugeDash(known.share)).toBe('23 100');
		expect(gaugeDash(null)).toBe('0 100');
		expect(gaugeDash(1.4)).toBe('100 100');
		expect(gaugeDash(-1)).toBe('0 100');
		expect(gaugeDash(0.12345)).toBe('12.3 100');
	});
});

describe('storedContextReadout: a detail saved before "By style" was the old default', () => {
	it('reads a pre-0.9.0 file holding detail as by style, and asks for one write back', () => {
		expect(storedContextReadout({ nativeContextReadout: 'detail' })).toEqual({ setting: 'auto', migrated: true });
	});

	it('keeps a detail saved since, which carries the marker', () => {
		expect(storedContextReadout({ nativeContextReadout: 'detail', nativeContextReadoutByStyle: true })).toEqual({
			setting: 'detail',
			migrated: false,
		});
	});

	it('keeps gauge and by style either way, and reads no file as by style', () => {
		expect(storedContextReadout({ nativeContextReadout: 'gauge' })).toEqual({ setting: 'gauge', migrated: false });
		expect(storedContextReadout({ nativeContextReadout: 'auto' })).toEqual({ setting: 'auto', migrated: false });
		expect(storedContextReadout({})).toEqual({ setting: 'auto', migrated: false });
		expect(storedContextReadout(null)).toEqual({ setting: 'auto', migrated: false });
	});
});
