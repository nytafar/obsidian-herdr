/**
 * herdr-core's terminal model, reduced to what the plugin shows (ADR-0005;
 * [[herdr-core-api]] §4-§6), with no I/O:
 *
 * - {@link parseTerminal}: a Terminal record, unknown fields ignored.
 * - {@link TerminalStore}: herdr-app's reducer (`src/hc.rs`): store the
 *   snapshot, apply events whose seq is above it, replace everything on
 *   `missed`.
 * - {@link hcAgentStatus}: the status mapping, with herdr-app's "done until
 *   seen" rule over `turn` and the shared `herdr.seen` label.
 * - {@link agentKindOf}: what counts as an agent: a terminal that reported a
 *   `status.app`, or whose foreground program is a known agent.
 * - {@link parseSpaces} and {@link resolveHcScope}: the `herdr-app` document's
 *   spaces, and the scope order — the runtime's space override, the space
 *   named like the vault, an unnamed space whose first terminal runs in the
 *   vault, then terminals whose cwd is under the vault root.
 */

import { isUnder, stripTitleSpinner, type ControlledSession, type PaneState, type ResolutionMethod } from '../herdr/scope';
import type { AgentStatus } from '../herdr/types.gen';
import { WRAPPER_RECORD_APP, WRAPPER_RECORD_ID } from '../claude/streamWrapper';
import type { HcEvent } from './streams';
import { isManagedServer } from '../codex/managed';
import { resolveAgentName, sessionNameFromTitle } from '../agentName';

/** Labels herdr clients share (herdr-app `docs/labels.md`). */
export const LABEL_SPACE = 'herdr.space';
/**
 * A tab id some clients label a terminal with. herdr-app never sets it on
 * the terminals it places (measured 2026-12-07): the tab is read from the
 * `herdr-app` layout ({@link tabPlacements}), this only where the layout has
 * no tab for the terminal.
 */
export const LABEL_TAB = 'herdr.tab';
export const LABEL_SEEN = 'herdr.seen';
export const LABEL_PINNED = 'herdr.pinned';
/**
 * This plugin's own label: the agent kind a terminal was started as, set by
 * `terminal.run` and read only as {@link agentKindOf}'s last resort, so a
 * foreground it does not recognise never drops a row it started.
 */
export const LABEL_AGENT = 'obsidian-herdr.agent';
/**
 * On the hidden terminal where Claude Code dictates (#199), the dictation
 * language it was started with. It runs in the vault's folder and is no agent
 * of the user's, so no list shows it.
 */
export const LABEL_DICTATION = 'gjetr.dictation';
/**
 * On a controlled Claude terminal (ADR-0021, #216), the Claude session id the
 * stream wrapper was started with. Its presence marks the terminal as
 * stream-json behind the wrapper: answered by protocol, never by keys, its
 * screen JSON. The view switch keeps it on the TUI terminal that replaces it,
 * so rows and tabs follow the session, not the terminal address.
 */
export const LABEL_STREAM = 'gjetr.stream';
/**
 * Which face of a controlled session the terminal runs: `stream` (the
 * wrapper) or `tui` (Claude's own screen, after the view switch). Absent
 * means `stream`.
 */
export const LABEL_STREAM_VIEW = 'gjetr.stream.view';
/**
 * A controlled session's permission mode (`manual`, `acceptEdits`, …), kept
 * across the view switch: written at start, when the stream says the mode
 * changed, and by the switch, which starts the other face in it.
 */
export const LABEL_STREAM_MODE = 'gjetr.stream.mode';
/**
 * The session name the agent owns (finding `agent-names`, layer 2), as Gjetr
 * last heard it, for a face whose terminal title does not carry it: a
 * controlled Claude's stream face (no title; written when the stream says
 * `session_title_changed`, and by the view switch), and a managed Codex
 * agent's App Server (written when Codex says its thread was renamed), whose
 * row stands for the agent while its TUI is closed. A title that names the
 * session wins over it.
 */
export const LABEL_SESSION_NAME = 'gjetr.session.name';

/** The controlled session's id from a terminal's labels, or null when the terminal is not one. */
export function streamSessionOf(labels: Readonly<Record<string, string>> | undefined): string | null {
	const id = labels?.[LABEL_STREAM];
	return typeof id === 'string' && id !== '' ? id : null;
}

/** Which face a controlled terminal runs, from {@link LABEL_STREAM_VIEW}: absent or unknown is `stream`. */
export function streamViewOf(labels: Readonly<Record<string, string>> | undefined): 'stream' | 'tui' {
	return labels?.[LABEL_STREAM_VIEW] === 'tui' ? 'tui' : 'stream';
}

/**
 * Whether the controlled-Claude wrapper runs in the terminal now: its own
 * 7501 record is there (`../claude/streamWrapper.ts`, `WRAPPER_RECORD_ID`),
 * which hc drops when the program ends. `status.app` alone is Claude's word,
 * which a Claude TUI started by hand in the shell hc left after a rapid
 * loss says too; a JSON line typed into that would be a prompt (#216).
 */
export function streamWrapperRuns(terminal: Pick<HcTerminal, 'records'> | undefined): boolean {
	return terminal?.records?.[WRAPPER_RECORD_ID]?.app === WRAPPER_RECORD_APP;
}

/**
 * Whether a terminal is a controlled agent's stream face: labelled with its
 * session and not switched to the TUI, whatever runs in it now. Nothing is
 * ever typed into such a terminal, a shell that came back after a rapid loss
 * included: its stdin is the protocol, or a shell that would run a JSON line.
 */
export function isStreamFace(terminal: Pick<HcTerminal, 'labels'> | null | undefined): boolean {
	return terminal ? streamSessionOf(terminal.labels) !== null && streamViewOf(terminal.labels) === 'stream' : false;
}

/** A terminal's controlled session, or null when it is not a controlled agent's. */
export function controlledOf(terminal: Pick<HcTerminal, 'labels'>): ControlledSession | null {
	const sessionId = streamSessionOf(terminal.labels);
	return sessionId ? { sessionId, view: streamViewOf(terminal.labels) } : null;
}

export interface HcForeground {
	pid: number | null;
	name: string;
	argv: string[];
	cwd: string;
}

export interface HcStatus {
	/** `idle`, `working`, `done`, `blocked`, `error`; anything else is kept as sent. */
	state: string;
	app: string;
	/**
	 * What a `blocked` program is waiting for, when it said: `permission`,
	 * `question` or `auth` (OSC 7501 `kind=`, [[herdr-core-api]] §6). Absent
	 * otherwise; anything else is kept as sent.
	 */
	kind?: string;
	/**
	 * What the program says it waits for, in words (OSC 7501 `msg`): Claude's
	 * `answer: <question> (A · B)`, `approve Bash: <command>`, `approve plan`
	 * (measured on hc 0.1.18, `docs/architecture.md`, "Answering Claude's
	 * dialogs from the screen"). Absent when it said none.
	 */
	msg?: string;
}

/** The Terminal record fields the plugin reads. */
export interface HcTerminal {
	/** `t7`, or `machine/t7` for a federated one. */
	address: string;
	name: string | null;
	argv: string[];
	cwd: string;
	/** `live` or `finished`. */
	state: string;
	labels: Record<string, string>;
	foreground: HcForeground | null;
	/** Null when the program never reported, or cleared it on exit. */
	status: HcStatus | null;
	/**
	 * The program's other 7501 records, by id (hc `records`, absent when it
	 * keeps none): the controlled-Claude wrapper's own, {@link streamWrapperRuns}.
	 */
	records?: Record<string, HcStatus>;
	reported: boolean;
	turn: number;
	title: string;
	parent: string | null;
	/**
	 * When the status last changed, in the core's clock (`status_ms`), as the
	 * snapshot gave it. Events do not carry it, so it is only as fresh as the
	 * last snapshot: the mobile sheet's "recent" order reads it for terminals
	 * that have not moved since.
	 */
	statusMs?: number;
}

function record(value: unknown): Record<string, unknown> | null {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function str(value: unknown, fallback = ''): string {
	return typeof value === 'string' ? value : fallback;
}

function strings(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

function labelsOf(value: unknown): Record<string, string> {
	const source = record(value);
	const labels: Record<string, string> = {};
	if (!source) return labels;
	for (const [key, entry] of Object.entries(source)) {
		if (typeof entry === 'string') labels[key] = entry;
	}
	return labels;
}

export function parseForeground(value: unknown): HcForeground | null {
	const source = record(value);
	if (!source) return null;
	return {
		pid: typeof source.pid === 'number' ? source.pid : null,
		name: str(source.name),
		argv: strings(source.argv),
		cwd: str(source.cwd),
	};
}

export function parseStatus(value: unknown): HcStatus | null {
	const source = record(value);
	if (!source || typeof source.state !== 'string') return null;
	const kind = str(source.kind);
	const msg = str(source.msg);
	return { state: source.state, app: str(source.app), ...(kind ? { kind } : {}), ...(msg ? { msg } : {}) };
}

/** hc's `records` as `{records}` to spread, or nothing when there are none. */
function recordsOf(value: unknown): { records?: Record<string, HcStatus> } {
	const source = record(value);
	if (!source) return {};
	const records: Record<string, HcStatus> = {};
	for (const [id, raw] of Object.entries(source)) {
		const status = parseStatus(raw);
		if (status) records[id] = status;
	}
	return Object.keys(records).length > 0 ? { records } : {};
}

function withoutRecords(terminal: HcTerminal): HcTerminal {
	if (!terminal.records) return terminal;
	const { records: _records, ...rest } = terminal;
	return rest;
}

/** A Terminal record, or null when it has no address. */
export function parseTerminal(value: unknown): HcTerminal | null {
	const source = record(value);
	if (!source || typeof source.address !== 'string' || source.address.length === 0) return null;
	return {
		address: source.address,
		name: typeof source.name === 'string' && source.name.length > 0 ? source.name : null,
		argv: strings(source.argv),
		cwd: str(source.cwd),
		state: str(source.state, 'live'),
		labels: labelsOf(source.labels),
		foreground: parseForeground(source.foreground),
		status: parseStatus(source.status),
		...recordsOf(source.records),
		reported: source.reported === true,
		turn: typeof source.turn === 'number' ? source.turn : 0,
		title: str(source.title),
		parent: typeof source.parent === 'string' ? source.parent : null,
		...(typeof source.status_ms === 'number' ? { statusMs: source.status_ms } : {}),
	};
}

/**
 * The terminal list kept live from one subscription. Seq restarts with each
 * core process, so a reconnect starts again from a fresh {@link reset}.
 */
export class TerminalStore {
	private terminals = new Map<string, HcTerminal>();
	private seq = 0;

	get lastSeq(): number {
		return this.seq;
	}

	all(): HcTerminal[] {
		return [...this.terminals.values()];
	}

	get(address: string): HcTerminal | undefined {
		return this.terminals.get(address);
	}

	/** The subscribe snapshot, or a `missed` one: replaces everything. */
	reset(seq: number, terminals: readonly unknown[]): void {
		const next = new Map<string, HcTerminal>();
		for (const raw of terminals) {
			const terminal = parseTerminal(raw);
			if (terminal) next.set(terminal.address, terminal);
		}
		this.terminals = next;
		this.seq = seq;
	}

	/** Drops one terminal, for an answer that says it is gone. */
	delete(address: string): void {
		this.terminals.delete(address);
	}

	/**
	 * Applies one event. Returns true when the store changed. Events at or
	 * below the snapshot's seq are already in it, and so are ignored.
	 */
	apply(event: HcEvent): boolean {
		if (event.seq > 0 && event.seq <= this.seq) return false;
		if (event.seq > this.seq) this.seq = event.seq;
		const address = event.terminal;
		if (!address) return false;
		const data = record(event.data) ?? {};
		if (event.type === 'created' || event.type === 'restarted') {
			const terminal = parseTerminal(event.data);
			if (!terminal) return false;
			this.terminals.set(terminal.address, terminal);
			return true;
		}
		if (event.type === 'removed') return this.terminals.delete(address);
		const current = this.terminals.get(address);
		if (!current) return false;
		let next: HcTerminal;
		switch (event.type) {
			case 'foreground':
				next = { ...current, foreground: parseForeground(event.data) };
				break;
			case 'status':
				next = { ...withoutRecords(current), status: parseStatus(data.status), ...recordsOf(data.records), reported: data.reported === true };
				break;
			case 'turn':
				next = { ...current, turn: typeof data.turn === 'number' ? data.turn : current.turn };
				break;
			case 'title':
				next = { ...current, title: str(data.title) };
				break;
			case 'labels':
				next = { ...current, labels: labelsOf(data.labels) };
				break;
			case 'lost':
				next = { ...current, foreground: null };
				break;
			case 'finished':
				next = { ...withoutRecords(current), state: 'finished', foreground: null, status: null };
				break;
			default:
				// `size`, `keep` and anything newer: nothing the rows read.
				return false;
		}
		this.terminals.set(address, next);
		return true;
	}
}

/**
 * Agent programs by the name they report (`status.app`) or run as
 * (`foreground.name`), mapped to the kind the row marks use
 * (`views/kindIcons.ts`). From herdr-app's `defaults/programs.json` agents and
 * the plugin's own `AGENT_KINDS`.
 */
const AGENT_PROGRAMS: Record<string, string> = {
	claude: 'claude',
	'claude-code': 'claude',
	codex: 'codex',
	gemini: 'gemini',
	opencode: 'opencode',
	pi: 'pi',
	pig: 'pig',
	cursor: 'cursor',
	'cursor-agent': 'cursor',
	amp: 'amp',
	copilot: 'copilot',
	'github-copilot': 'copilot',
	kimi: 'kimi',
	droid: 'droid',
	grok: 'grok',
	'grok-build': 'grok',
	qwen: 'qwen',
	kiro: 'kiro',
	'kiro-cli': 'kiro',
	crush: 'crush',
	hermes: 'hermes',
	agy: 'antigravity',
	antigravity: 'antigravity',
	qodercli: 'qoder',
	qoder: 'qoder',
	'dsh-tui': 'dsh-tui',
};

/** Launchers whose next non-flag argument names the real program. */
const INTERPRETERS = new Set(['node', 'bun', 'bunx', 'deno', 'python', 'python3', 'npx', 'uv', 'uvx', 'env']);

/** Shells: one in the foreground with no command to run is a prompt, not an agent. */
const SHELLS = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'mksh', 'tcsh', 'csh', 'nu', 'elvish', 'xonsh']);

/**
 * A shell at its prompt: a known shell given no command (`bash -i`, not
 * `bash -ic 'codex; …'`). The start wrapper (`hc/actions.ts`) runs the agent
 * from `"$SHELL" -ic` and leaves `"$SHELL" -i` when it exits, so this is the
 * terminal after its agent is gone, which the started-as label must not
 * outlive.
 */
function isShellPrompt(foreground: HcForeground): boolean {
	if (!SHELLS.has(baseName(foreground.name).toLowerCase())) return false;
	return !foreground.argv.slice(1).some((arg) => /^-[a-z]*c[a-z]*$/i.test(arg));
}

function baseName(path: string): string {
	const last = path.split('/').pop() ?? path;
	return last.replace(/\.(m?js|cjs|ts|py)$/, '');
}

/** The agent kind a program name stands for, or null. */
export function agentProgram(name: string): string | null {
	const key = baseName(name.trim()).toLowerCase();
	if (!key) return null;
	return Object.prototype.hasOwnProperty.call(AGENT_PROGRAMS, key) ? (AGENT_PROGRAMS[key] ?? null) : null;
}

/**
 * The agent kind of a terminal, or null when it is not an agent. A reported
 * `status.app` wins, known or not (an unknown app keeps its own name); then
 * the foreground program: its name, its `argv[0]` (the process title, which
 * node sets: pi runs as `{name: 'node', argv: ['pi', '']}`, measured on hc
 * 2026-11-06), then through a known launcher (`node …/gemini.js`); last, the
 * kind this plugin started the terminal as ({@link LABEL_AGENT}), unless a
 * shell is back at its prompt, which is the agent gone. herdr's own
 * detection (`src/detect/mod.rs`) looks at argv0 the same way.
 */
export function agentKindOf(terminal: HcTerminal): string | null {
	const app = terminal.status?.app.trim() ?? '';
	if (app) return agentProgram(app) ?? app.toLowerCase();
	const running = foregroundKind(terminal.foreground);
	if (running) return running;
	if (terminal.foreground && isShellPrompt(terminal.foreground)) return null;
	return startedKind(terminal.labels);
}

/**
 * The agent kind the terminal's foreground program is, null when it is no
 * agent (a shell), or undefined when hc reports no foreground: what runs now,
 * where {@link agentKindOf} also keeps a kind the terminal reported or was
 * started as.
 */
export function foregroundAgent(terminal: HcTerminal): string | null | undefined {
	return terminal.foreground ? foregroundKind(terminal.foreground) : undefined;
}

function foregroundKind(foreground: HcForeground | null): string | null {
	if (!foreground) return null;
	const direct = agentProgram(foreground.name);
	if (direct) return direct;
	const title = foreground.argv[0];
	const titled = title ? agentProgram(title) : null;
	if (titled) return titled;
	if (INTERPRETERS.has(baseName(foreground.name))) {
		for (const arg of foreground.argv.slice(1)) {
			if (arg.startsWith('-')) continue;
			const kind = agentProgram(arg);
			if (kind) return kind;
		}
	}
	return null;
}

/** The kind this plugin started the terminal as, or null. */
function startedKind(labels: Record<string, string>): string | null {
	const started = labels[LABEL_AGENT]?.trim() ?? '';
	if (!started) return null;
	return agentProgram(started) ?? started.toLowerCase();
}

/** `herdr.seen` as a turn, or null when missing or unreadable. A missing label is not 0. */
export function seenTurn(labels: Record<string, string>): number | null {
	const raw = labels[LABEL_SEEN];
	if (raw === undefined || raw.trim() === '') return null;
	const value = Number(raw);
	return Number.isInteger(value) ? value : null;
}

/**
 * ADR-0005's mapping. `working` is working; `blocked` and `error` are blocked
 * (herdr-app's "needs you"); `done` and `idle` are done when `turn` is past
 * `herdr.seen`, else idle, and as reported when that label is missing; a
 * terminal that never reported, or cleared it, is unknown.
 */
export function hcAgentStatus(terminal: Pick<HcTerminal, 'status' | 'turn' | 'labels'>): AgentStatus {
	const state = terminal.status?.state;
	if (!state) return 'unknown';
	if (state === 'working') return 'working';
	if (state === 'blocked' || state === 'error') return 'blocked';
	if (state === 'done' || state === 'idle') {
		const seen = seenTurn(terminal.labels);
		if (seen === null) return state;
		return terminal.turn > seen ? 'done' : 'idle';
	}
	return 'unknown';
}

/** The terminal's working directory now: the foreground's, else where it started. */
export function cwdOf(terminal: HcTerminal): string {
	return terminal.foreground?.cwd || terminal.cwd;
}

/** A federated terminal (`machine/t7`), which a target's own scope leaves out (ADR-0004). */
export function isFederated(address: string): boolean {
	return address.includes('/');
}

export function isPinned(terminal: Pick<HcTerminal, 'labels'>): boolean {
	return (terminal.labels[LABEL_PINNED] ?? '') !== '';
}

/**
 * The row for an agent terminal, or null when it is not one. A controlled
 * agent's wrapper (ADR-0021) is a Claude row whatever its foreground says:
 * that is `sh` or `powershell`, and its status is the wrapper's own OSC 7501
 * reports, read like any agent's. Its TUI, after the view switch, is read
 * like any other Claude terminal, and keeps the session on the row.
 */
export function toHcPaneState(
	terminal: HcTerminal,
	scopeId: string,
	statusChangedSeq = 0,
	tab?: TabPlacement,
): PaneState | null {
	if (terminal.state === 'finished') return null;
	// A managed Codex agent's App Server is no agent of its own (spec 0.12.0, §7 rule 3).
	if (isManagedServer(terminal.labels)) return null;
	const controlled = controlledOf(terminal);
	const agent = controlled?.view === 'stream' ? 'claude' : agentKindOf(terminal);
	if (!agent) return null;
	const title = stripTitleSpinner(terminal.title);
	const titled = sessionNameFromTitle(agent, title);
	const row: PaneState = {
		...(controlled ? { controlled } : {}),
		paneId: terminal.address,
		workspaceId: scopeId,
		tabId: tab?.tabId ?? terminal.labels[LABEL_TAB] ?? '',
		agent,
		name: '',
		agentStatus: hcAgentStatus(terminal),
		// The session name alone where the title is "name | folder", so a row does not say it twice.
		title: titled ?? title,
		label: '',
		cwd: cwdOf(terminal),
		focused: false,
		tokens: {},
		statusChangedSeq,
		pinned: isPinned(terminal),
		renamable: agent === 'claude' || agent === 'codex',
	};
	return nameHcRow(row, {
		tabName: tab?.alone ? tab.name : '',
		sessionName: titled ?? keptSessionName(terminal.labels),
		terminalName: terminal.name ?? '',
	});
}

/** {@link LABEL_SESSION_NAME}, or null when absent or blank. */
export function keptSessionName(labels: Readonly<Record<string, string>> | undefined): string | null {
	const name = labels?.[LABEL_SESSION_NAME]?.trim() ?? '';
	return name || null;
}

/**
 * Puts the three name layers on a row (finding `agent-names`): `name` is the
 * one shown, `terminalName` and `sessionName` what it was chosen from. Layers
 * left out keep what the row has.
 */
export function nameHcRow(
	row: PaneState,
	layers: { tabName?: string | null; sessionName?: string | null; terminalName?: string | null },
): PaneState {
	const terminalName = layers.terminalName ?? row.terminalName ?? '';
	const sessionName = layers.sessionName ?? row.sessionName ?? null;
	const { name } = resolveAgentName({ tabName: layers.tabName, sessionName, terminalName });
	row.name = name;
	row.terminalName = terminalName;
	if (sessionName?.trim()) row.sessionName = sessionName.trim();
	else delete row.sessionName;
	return row;
}

/** One tab of a space: its id, its name ('' when the user gave none) and its terminals in layout order. */
export interface HcTab {
	id: string;
	name: string;
	/** Every `content.terminal` in the tab's `root`, depth-first; floating blocks are not walked. */
	terminals: string[];
}

/** One space of the `herdr-app` document, as far as the scope reads it. */
export interface HcSpace {
	id: string;
	name: string;
	folder: string;
	tabs: HcTab[];
	/**
	 * The address of the space's first terminal: the first `content.terminal`
	 * block walking its tabs in order, each tab's `root` depth-first, node
	 * before children (herdr-app `Node::walk`; floating blocks are not
	 * walked). herdr-app names an unnamed space after this terminal.
	 */
	firstTerminal: string | null;
}

/** herdr-app's `Node::terminals().next()` over one tab's `root`, as stored in the document. */
function firstTerminalIn(node: unknown, depth = 0): string | null {
	const n = record(node);
	if (!n || depth > 64) return null;
	const terminal = record(n.content)?.terminal;
	if (typeof terminal === 'string' && terminal.length > 0) return terminal;
	if (!Array.isArray(n.children)) return null;
	for (const child of n.children) {
		const found = firstTerminalIn(child, depth + 1);
		if (found) return found;
	}
	return null;
}

/** The document herdr-app keeps its spaces and tabs in. */
export const HERDR_APP_DOC = 'herdr-app';

/** Every terminal in a tab's `root`, depth-first, node before children, as herdr-app walks it. */
function terminalsIn(node: unknown, into: string[], depth = 0): string[] {
	const n = record(node);
	if (!n || depth > 64) return into;
	const terminal = record(n.content)?.terminal;
	if (typeof terminal === 'string' && terminal.length > 0) into.push(terminal);
	if (Array.isArray(n.children)) for (const child of n.children) terminalsIn(child, into, depth + 1);
	return into;
}

/** The `herdr-app` document's spaces; anything malformed is skipped. */
export function parseSpaces(value: unknown): HcSpace[] {
	const spaces = record(value)?.spaces;
	if (!Array.isArray(spaces)) return [];
	const out: HcSpace[] = [];
	for (const raw of spaces) {
		const space = record(raw);
		if (!space || typeof space.id !== 'string' || space.id.length === 0) continue;
		const tabs: HcTab[] = [];
		let firstTerminal: string | null = null;
		if (Array.isArray(space.tabs)) {
			for (const rawTab of space.tabs) {
				const tab = record(rawTab);
				if (!tab) continue;
				if (typeof tab.id === 'string') tabs.push({ id: tab.id, name: str(tab.name), terminals: terminalsIn(tab.root, []) });
				firstTerminal ??= firstTerminalIn(tab.root);
			}
		}
		out.push({ id: space.id, name: str(space.name), folder: str(space.folder), tabs, firstTerminal });
	}
	return out;
}

/** Where the `herdr-app` layout puts a terminal: its tab, the tab's own name, and whether it is alone there. */
export interface TabPlacement {
	tabId: string;
	/** The name the user gave the tab in the Herdr app; '' for a tab with none, which herdr-app titles from its agent. */
	name: string;
	/** The tab holds this terminal and no other. */
	alone: boolean;
}

/**
 * Each terminal's tab in the `herdr-app` layout, across every space: the
 * tab herdr-app placed it in, which it never labels with `herdr.tab`
 * (measured 2026-12-07). A terminal listed twice keeps its first tab.
 */
export function tabPlacements(spaces: readonly HcSpace[]): Map<string, TabPlacement> {
	const placements = new Map<string, TabPlacement>();
	for (const space of spaces) {
		for (const tab of space.tabs) {
			const alone = new Set(tab.terminals).size === 1;
			for (const address of tab.terminals) {
				if (!placements.has(address)) placements.set(address, { tabId: tab.id, name: tab.name.trim(), alone });
			}
		}
	}
	return placements;
}

/**
 * Tab labels of a space: the tab's name, or its 1-based position when it has
 * none, which is how herdr-app writes `where` ("sysadmin / 1").
 */
export function spaceTabLabels(space: HcSpace | null): Map<string, string> {
	const labels = new Map<string, string>();
	space?.tabs.forEach((tab, index) => labels.set(tab.id, tab.name.trim() || String(index + 1)));
	return labels;
}

export type HcScopeResolution =
	| { kind: 'space'; id: string; name: string | null; method: Extract<ResolutionMethod, 'setting' | 'label'> }
	| { kind: 'cwd'; root: string; method: 'cwd' }
	/**
	 * The runtime names a space the document does not have, by id or by name:
	 * nothing is shown and nothing is started until it is there again or the
	 * setting changes. Never read as an id: herdr-app turns a `herdr.space` it
	 * does not know into a new space with that id (`window.rs` `adopt_layout`),
	 * so a stale name would make a second space rather than find the first.
	 */
	| { kind: 'missing'; binding: string; method: 'setting' }
	| { kind: 'none'; method: 'none' };

export interface HcScopeOptions {
	/** The runtime's space override: an id or a name. Empty resolves. */
	space?: string;
	/** Compared against space names. */
	vaultName: string;
	/** The vault root on the target, for the unnamed-space and cwd rules. */
	root: string;
	/**
	 * A terminal's current directory by address ({@link cwdOf}), for naming an
	 * unnamed space after its first terminal; undefined when the core does not
	 * list it.
	 */
	terminalCwd?: (address: string) => string | undefined;
}

/**
 * Where herdr-app would name an unnamed space from: its first terminal's
 * folder, else the space's own folder (`Model::space_name`). herdr-app takes
 * the git top of the terminal's checkout; the plugin has no git top over the
 * wire, so it takes the terminal's cwd (`foreground.cwd`, else `cwd`), and
 * the caller tests that for being the vault root or inside it.
 */
function unnamedSpaceFolder(space: HcSpace, terminalCwd: HcScopeOptions['terminalCwd']): string {
	const cwd = space.firstTerminal ? terminalCwd?.(space.firstTerminal) : undefined;
	return cwd || space.folder;
}

/** The last path segment, as herdr-app's `folder_name` shows a folder. */
function lastSegment(path: string): string {
	return path.split('/').filter((part) => part.length > 0).pop() ?? '';
}

/**
 * ADR-0005's scope order: override, space named like the vault, an unnamed
 * space whose first terminal runs in the vault, then cwd under the root.
 */
export function resolveHcScope(spaces: readonly HcSpace[], options: HcScopeOptions): HcScopeResolution {
	const override = options.space?.trim() ?? '';
	if (override) {
		const match =
			spaces.find((space) => space.id === override) ?? spaces.find((space) => space.name === override);
		return match
			? { kind: 'space', id: match.id, name: match.name || null, method: 'setting' }
			: { kind: 'missing', binding: override, method: 'setting' };
	}
	const name = options.vaultName.trim();
	if (name) {
		const lower = name.toLowerCase();
		const match =
			spaces.find((space) => space.name === name) ??
			spaces.find((space) => space.name.toLowerCase() === lower);
		if (match) return { kind: 'space', id: match.id, name: match.name || null, method: 'label' };
	}
	const root = options.root.trim();
	if (root) {
		// herdr-app shows an unnamed space under its first terminal's checkout
		// folder, so the space Herdr UI calls "hvelv" can have `name: ""` in
		// the document. Several can qualify; the first in document order
		// (Herdr UI's sidebar order) wins.
		const unnamed = spaces.find(
			(space) => space.name.trim() === '' && isUnder(unnamedSpaceFolder(space, options.terminalCwd), root),
		);
		if (unnamed) return { kind: 'space', id: unnamed.id, name: lastSegment(root) || null, method: 'label' };
		return { kind: 'cwd', root, method: 'cwd' };
	}
	return { kind: 'none', method: 'none' };
}

/** Whether a terminal belongs to a resolved scope (agent or not). */
export function inHcScope(terminal: HcTerminal, resolution: HcScopeResolution): boolean {
	if (isFederated(terminal.address)) return false;
	if (terminal.labels[LABEL_DICTATION] !== undefined) return false;
	if (resolution.kind === 'space') return terminal.labels[LABEL_SPACE] === resolution.id;
	if (resolution.kind === 'cwd') return isUnder(cwdOf(terminal), resolution.root);
	return false;
}
