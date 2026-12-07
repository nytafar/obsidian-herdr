/**
 * What an agent is called, and the words a rename sends (finding
 * `agent-names`, 2026-12-07). Three layers; the highest that exists is shown,
 * the same in the desktop list, the phone list, the native view and the
 * terminal tab:
 *
 * 1. **The tab name the user gave in the Herdr app**, only for an agent in a
 *    Herdr space that is alone in its tab. Gjetr reads it and never writes it.
 * 2. **The session name the agent owns**: Claude's `custom-title` or
 *    `ai-title`, Codex's thread name. Read off the terminal's title where the
 *    agent's own screen sets one (Claude Code's TUI titles itself with the
 *    session name, "Claude Code" before it has one; Codex's TUI with
 *    "name | folder", the folder alone before), else as Gjetr last heard it.
 * 3. **The terminal name** from the name pattern, fixed for the terminal's
 *    life: what `hc ls` shows, and the fallback until a session name comes.
 *
 * A rename writes layer 2, through the agent itself, so the name follows the
 * session into the Herdr app, the agent's own session list and a resume.
 *
 * Pure: no Node, no Obsidian; loads on both halves (ADR-0012).
 */

/** Claude Code's terminal title while its session has no name (measured on 2.1.337). */
export const CLAUDE_UNNAMED_TITLE = 'Claude Code';

/** Where the name shown came from. */
export type AgentNameSource = 'tab' | 'session' | 'terminal';

export interface AgentNameLayers {
	/** The Herdr app tab's name when it may name the agent (named, in a space, alone in its tab); else empty or absent. */
	tabName?: string | null;
	/** The session name the agent owns; empty or absent while it has none. */
	sessionName?: string | null;
	/** The terminal's own name. */
	terminalName?: string | null;
}

/** The name shown and its layer; an empty name with `terminal` when no layer has one. */
export function resolveAgentName(layers: AgentNameLayers): { name: string; source: AgentNameSource } {
	const tab = layers.tabName?.trim() ?? '';
	if (tab) return { name: tab, source: 'tab' };
	const session = layers.sessionName?.trim() ?? '';
	if (session) return { name: session, source: 'session' };
	return { name: layers.terminalName?.trim() ?? '', source: 'terminal' };
}

/**
 * The session name an agent's own screen puts in the terminal title, or null
 * when the title carries none: Claude's TUI titles itself with the session
 * name and "Claude Code" until there is one; Codex's TUI with
 * "name | folder", and the folder alone before the thread has a name
 * (measured on Codex 0.174.0). Other agents' titles are not read as names.
 * `title` is the title with its spinner already stripped.
 */
export function sessionNameFromTitle(agent: string, title: string): string | null {
	const text = title.trim();
	if (!text) return null;
	if (agent === 'claude') return text === CLAUDE_UNNAMED_TITLE ? null : text;
	if (agent === 'codex') {
		const at = text.lastIndexOf(' | ');
		if (at <= 0) return null;
		const name = text.slice(0, at).trim();
		return name || null;
	}
	return null;
}

/** The longest session name a rename sends; longer input is cut. */
export const SESSION_NAME_MAX = 120;

/**
 * A name as a rename sends it: one line, control characters and runs of
 * white space made one space, trimmed, cut at {@link SESSION_NAME_MAX}.
 * Empty when nothing is left, which no rename sends.
 */
export function cleanSessionName(name: string): string {
	// eslint-disable-next-line no-control-regex -- control characters are what is removed
	const flat = name.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim();
	return Array.from(flat).slice(0, SESSION_NAME_MAX).join('').trim();
}

/** The command Claude Code and Codex both take to name their session: `/rename <name>`. */
export function renameCommand(name: string): string {
	return `/rename ${cleanSessionName(name)}`;
}

/** Said when a TUI's input could not be seen to be empty, so nothing was typed into it. */
export function renameInTerminal(name: string): string {
	return `the terminal's input is not empty, or could not be read, so nothing was typed. Run ${renameCommand(name)} in the terminal instead.`;
}

/** Said when the agent is in a turn: a rename typed now would join it. */
export const RENAME_WHILE_WORKING = 'the agent is working. Rename it once the turn has finished.';
