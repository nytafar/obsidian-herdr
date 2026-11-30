/**
 * What a Claude Code session runs with before its transcript says anything
 * (Lasse, 2026-11-29): Claude writes no transcript until the first prompt, so
 * until then the session bar's model, effort and mode had nothing to show.
 * Two sources fill them in the meantime, both read again until the
 * transcript (or the runtime) states its own value, which always wins
 * (`../../native/sessionStart.ts`):
 *
 * - **The TUI's banner and footer** on herdr and herdr-core, as 2.1.332 draws
 *   them at the top of a fresh session:
 *
 *   ```
 *    ▐▛███▜▌   Claude Code v2.1.332
 *   ▝▜█████▛▘  Opus 5.5 with high effort · CVP: Defense Access · Claude Team
 *     ▘▘ ▝▝    /tmp/oh-test-preturn
 *   ```
 *
 *   The model is the text before the first ` · ` on the line under "Claude
 *   Code v…", without " with <effort> effort", which Linux showed and
 *   Lasse's Windows screen did not. The mode is the footer's
 *   (`parseClaudeSettingsScreen`); a prompt with no mode word under it is
 *   the default mode. Both together are `claudeScreenStart` in
 *   `./screenDialog.ts`, Claude's settings screen reader.
 * - **Claude's user settings** (`$CLAUDE_CONFIG_DIR/settings.json`, else
 *   `~/.claude/settings.json`) on the runtime's machine: the effort default
 *   per model (`modelSettings.<id>.effortLevel`, then a top-level
 *   `effortLevel`), and for the `claude` kind, which has no screen before its
 *   first message, the model (`model`, an alias or an id).
 *
 * Pure: strings in, `SessionInfo` out.
 */

import type { SessionInfo } from '../../native/conversation';
import { claudeModelName } from '../../native/sessionSettings';

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The mascot's block characters and the blanks around them, before the banner's words. */
const MASCOT = /^[\s▀-▟]+/;
/** The banner's first line: Claude Code and its version. */
const VERSION_LINE = /^Claude Code v(\d+(?:\.\d+)+)\b/;
/** A model's name as the banner shows it: `Opus 5.5`, optionally `(1M context)` after it. */
const MODEL_NAME = /^([A-Z][a-z]+) (\d+(?:\.\d+)?)(?: \(([^)]*)\))?$/;
/** What Claude's effort words look like: one lowercase word. */
const EFFORT_WORD = /^[a-z]+$/;

/** What the banner at the top of a fresh session says. */
export interface ClaudeBanner {
	version: string;
	/** The model as named there, with the id it stands for; null when the line names none this reads. */
	model: { id: string; label: string } | null;
	/** The effort, where the banner says it (`with high effort`); null where it does not. */
	effort: string | null;
}

/**
 * The model id a banner name stands for, the way Claude names its ids:
 * `Opus 5.5` is `claude-opus-5-5`, `Haiku 4` is `claude-haiku-4`. Null for a
 * name of another shape.
 */
export function claudeModelId(name: string): string | null {
	const match = MODEL_NAME.exec(name.trim());
	if (!match) return null;
	const [, family = '', version = ''] = match;
	return `claude-${family.toLowerCase()}-${version.replace('.', '-')}`;
}

/** Reads the banner off a screen, or null when the screen shows none whole. */
export function parseClaudeBanner(screen: string): ClaudeBanner | null {
	const lines = screen.split('\n').map((line) => line.replace(MASCOT, '').replace(/\s+$/, ''));
	const at = lines.findIndex((line) => VERSION_LINE.test(line));
	if (at < 0) return null;
	const version = VERSION_LINE.exec(lines[at] ?? '')?.[1] ?? '';
	const first = (lines[at + 1] ?? '').split(' · ')[0]?.trim() ?? '';
	const withEffort = /^(.+) with ([a-z]+) effort$/.exec(first);
	const name = withEffort ? (withEffort[1] ?? '') : first;
	const effort = withEffort?.[2] ?? null;
	const id = claudeModelId(name);
	return {
		version,
		model: id ? { id, label: name } : null,
		effort: effort && EFFORT_WORD.test(effort) ? effort : null,
	};
}

/** An id without what an alias or a wide window adds: `claude-opus-5-5[1m]` is `claude-opus-5-5`. */
export function baseModelId(id: string): string {
	return id.replace(/\[[^\]]*\]$/, '').replace(/-\d{8}$/, '');
}

/** The newest id of `family` among `ids` (`claude-opus-5-5` over `claude-opus-5`), or null. */
function newestOf(family: string, ids: readonly string[]): string | null {
	let best: { id: string; major: number; minor: number } | null = null;
	for (const id of ids) {
		const match = new RegExp(`^claude-${family}-(\\d+)(?:-(\\d{1,2}))?$`).exec(id);
		if (!match) continue;
		const major = Number(match[1]);
		const minor = Number(match[2] ?? 0);
		if (!best || major > best.major || (major === best.major && minor > best.minor)) best = { id, major, minor };
	}
	return best?.id ?? null;
}

function effortOf(value: unknown): string | null {
	return typeof value === 'string' && EFFORT_WORD.test(value.trim()) ? value.trim() : null;
}

/**
 * What Claude's user settings say a new session starts with, for `model`
 * when the screen named one (its effort default), else for the settings'
 * own `model`. An alias (`opus`) is shown as the alias, and its effort is the
 * one set for the newest model of that family the settings name, since
 * Claude takes an alias as its family's newest. Empty for no file, a file
 * that is no JSON object, or nothing in it that says.
 */
export function claudeUserDefaults(text: string | null, model: SessionInfo['model'] | null): SessionInfo {
	if (!text) return {};
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch {
		return {};
	}
	if (!isRecord(json)) return {};
	const perModel = isRecord(json.modelSettings) ? json.modelSettings : {};
	const info: SessionInfo = {};
	let id = model ? baseModelId(model.id) : '';
	if (!model && typeof json.model === 'string') {
		const named = baseModelId(json.model.trim());
		if (named.startsWith('claude-')) {
			id = named;
			info.model = { id: named, label: claudeModelName(named) };
		} else if (/^[a-z]+$/i.test(named)) {
			const family = named.toLowerCase();
			id = newestOf(family, Object.keys(perModel)) ?? '';
			info.model = { id: family, label: `${family.charAt(0).toUpperCase()}${family.slice(1)}` };
		}
	}
	const settings = id ? perModel[id] : undefined;
	const effort = (isRecord(settings) ? effortOf(settings.effortLevel) : null) ?? effortOf(json.effortLevel);
	if (effort) info.effort = effort;
	return info;
}
