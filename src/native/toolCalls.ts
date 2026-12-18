/**
 * What a turn's tool calls look like on screen (issue #95).
 *
 * The native surface draws a turn as prose with the tool calls folded away: a
 * run of consecutive calls becomes one **tool group** (CONTEXT.md), a summary
 * line such as "Read 4 files, ran 2 commands" that expands to one row per call.
 * Two kinds of call escape that fold, because they are the two things a reader
 * of this vault actually wants in the text: a **vault change** (a write or an
 * edit, shown as "Updated [[note]]") and a **source** (a web search or fetch).
 * They render at their chronological position between the prose blocks and are
 * not counted in the summary — unless the setting says to collapse everything,
 * in which case they go back inside the group and are counted like the rest
 * (native-view-design.md).
 *
 * Everything here is pure and DOM-free: the alias table, the phrases, the vault
 * path arithmetic and the plan of what to draw in which order. The surface does
 * the drawing. Nothing outside `src/native/` imports this: the kind-to-renderer
 * map is internal until a second consumer exists, which is what the design
 * settled.
 */

import {
	type ToolKind,
	type CompactionEntry,
	type ImageEntry,
	type NoticeEntry,
	type ResumeEntry,
	type ShellEntry,
	type ThinkingEntry,
	type TextEntry,
	type SteerEntry,
	type SubagentProgress,
	type ToolEntry,
	type ToolStatus,
	type Turn,
	type TurnEntry,
} from './conversation';
import { toolKindOf, type ToolTable } from '../agents/format';
import { pathInside, trimTrailingSlashes } from '../paths';
import type { AgentStatus } from '../herdr/types.gen';

export type { ToolKind } from './conversation';

/** One kind's share of a summary line: "ran 2 commands", "read 1 file". */
interface ToolPhrase {
	verb: string;
	one: string;
	many: string;
}

/**
 * What each kind says in a summary. One shape for all of them — verb, then the
 * count, then the unit — so a kind added later needs no new sentence.
 */
const TOOL_PHRASES: Readonly<Record<ToolKind, ToolPhrase>> = {
	bash: { verb: 'ran', one: 'command', many: 'commands' },
	read: { verb: 'read', one: 'file', many: 'files' },
	edit: { verb: 'edited', one: 'file', many: 'files' },
	write: { verb: 'wrote', one: 'file', many: 'files' },
	grep: { verb: 'searched', one: 'pattern', many: 'patterns' },
	glob: { verb: 'matched', one: 'pattern', many: 'patterns' },
	webfetch: { verb: 'fetched', one: 'page', many: 'pages' },
	websearch: { verb: 'ran', one: 'web search', many: 'web searches' },
	todo: { verb: 'updated', one: 'to-do list', many: 'to-do lists' },
	agent: { verb: 'ran', one: 'subagent', many: 'subagents' },
	question: { verb: 'asked', one: 'question', many: 'questions' },
	other: { verb: 'used', one: 'tool', many: 'tools' },
};

/**
 * The group's summary line, counted by kind in the order the kinds first
 * appear: "Read 4 files, ran 2 commands". Only the first letter is capitalised,
 * so the parts read as one sentence however they are ordered.
 */
export function toolGroupSummary(tools: readonly ToolEntry[], table?: ToolTable): string {
	const line = toolGroupCounts(tools, table);
	return line ? `${line.charAt(0).toUpperCase()}${line.slice(1)}` : '';
}

/**
 * The counts by kind as they read after a title, all lower case: "read 4
 * files, ran 2 commands". Empty for a group with no calls.
 */
export function toolGroupCounts(tools: readonly ToolEntry[], table?: ToolTable): string {
	const counts = new Map<ToolKind, number>();
	for (const entry of tools) {
		const kind = toolKindOf(entry.name, table);
		counts.set(kind, (counts.get(kind) ?? 0) + 1);
	}
	const parts: string[] = [];
	for (const [kind, count] of counts) {
		const phrase = TOOL_PHRASES[kind];
		parts.push(`${phrase.verb} ${count} ${count === 1 ? phrase.one : phrase.many}`);
	}
	return parts.join(', ');
}

/**
 * What the agent is doing in a turn, as far as that turn's tool groups care
 * (#128): `working` or `blocked` for the session's latest turn while herdr's
 * status says so, and nothing for every other turn, which has finished
 * whatever its calls still say. A call left pending in an old turn is one the
 * agent was interrupted in, not one it is still making.
 */
export type TurnActivity = 'working' | 'blocked';

/** The activity a turn shows for an agent status, or null when it shows none. */
export function turnActivity(status: AgentStatus): TurnActivity | null {
	return status === 'working' || status === 'blocked' ? status : null;
}

/**
 * Where a tool group stands (#128): `live` while the agent is making its
 * calls, `waiting` while it is blocked on the reader in them, `settled` once
 * the work moved on or the turn ended.
 */
export type ToolGroupState = 'live' | 'waiting' | 'settled';

/**
 * Where a group stands, from its turn's activity and whether it is the
 * turn's open run (`openRun`, {@link openRunIndex}): the run the next call
 * would join. That run is the one working, or the one the agent is blocked
 * in. A group further up is settled, unless a call in it has not come back —
 * a background subagent still at work — which keeps it live, never waiting:
 * the block is in the open run.
 */
export function toolGroupState(
	tools: readonly ToolEntry[],
	activity: TurnActivity | null,
	openRun: boolean,
): ToolGroupState {
	if (!activity) return 'settled';
	if (openRun) return activity === 'blocked' ? 'waiting' : 'live';
	const unanswered = tools.some((entry) => entry.status === 'pending' || entry.status === 'running');
	return unanswered ? 'live' : 'settled';
}

/**
 * The index of the turn's open run among its items, or -1: the last group,
 * when nothing that ends a run comes after it. A call that escaped the group
 * (a vault change, a source) or the runtime's notice does not end it
 * (`turnItems`), so it does not end it here either; anything else does.
 */
export function openRunIndex(items: readonly TurnItem[]): number {
	for (let index = items.length - 1; index >= 0; index--) {
		const kind = items[index]?.kind;
		if (kind === 'group') return index;
		// A subagent at work reads under its group and does not end the run.
		if (kind !== 'change' && kind !== 'source' && kind !== 'todo' && kind !== 'notice' && kind !== 'subagent') {
			return -1;
		}
	}
	return -1;
}

/** What a group's header says, in the three parts it is drawn in. */
export interface ToolGroupHeader {
	/** "Working…", "Needs you" or "Worked". */
	title: string;
	/** The counts by kind ({@link toolGroupCounts}); may be cut short on screen. */
	counts: string;
	/**
	 * "2 failed", or null when nothing did. Its own part so a narrow view that
	 * cuts the counts short never cuts this: a failure is what a glance at a
	 * folded group must not miss.
	 */
	failed: string | null;
}

/** A group's header for where it stands (#128). */
export function toolGroupHeader(
	tools: readonly ToolEntry[],
	state: ToolGroupState,
	table?: ToolTable,
): ToolGroupHeader {
	const title = state === 'live' ? 'Working…' : state === 'waiting' ? 'Needs you' : 'Worked';
	const failures = tools.filter((entry) => entry.status === 'error').length;
	// Work the agent left running when it went away (#135) is as much a thing
	// a glance must not miss as a failure.
	const lost = tools.filter((entry) => entry.status === 'lost').length;
	// A call the user refused, where the agent tells that from a failure.
	const declined = tools.filter((entry) => entry.status === 'declined').length;
	const parts = [
		failures > 0 ? `${failures} failed` : '',
		declined > 0 ? `${declined} declined` : '',
		lost > 0 ? `${lost} lost` : '',
	].filter(Boolean);
	return {
		title,
		counts: toolGroupCounts(tools, table),
		failed: parts.length ? parts.join(', ') : null,
	};
}

/**
 * Whether a group starts open, until the reader opens or closes it (#128):
 * open while it runs or waits on the reader, who may need what is in it to
 * answer, and folded once it settles, so a finished turn reads as its prose.
 * The reader's own choice always wins (`./foldMemory.ts`).
 */
export function toolGroupStartsOpen(state: ToolGroupState): boolean {
	return state !== 'settled';
}

/**
 * How much of a turn's tool calls the view folds away: vault changes and
 * sources kept out in the prose, or everything inside the group.
 */
export type ToolGroupPresentation = 'highlight' | 'collapse';

/** Highlighting is the default: this vault is read for the notes it changes. */
export const DEFAULT_TOOL_GROUP_PRESENTATION: ToolGroupPresentation = 'highlight';

/** A stored or hand-edited value read as a presentation; anything else is the default. */
export function normalizeToolGroupPresentation(value: unknown): ToolGroupPresentation {
	return value === 'collapse' ? 'collapse' : DEFAULT_TOOL_GROUP_PRESENTATION;
}

/** The kinds shown as a vault change, in the order a reader thinks of them. */
const CHANGE_KINDS: readonly ToolKind[] = ['write', 'edit'];
/** The kinds shown as a source. */
const SOURCE_KINDS: readonly ToolKind[] = ['websearch', 'webfetch'];

/**
 * Whether this call renders on its own instead of inside the group: a vault
 * change, a source, and a to-do list update (#143), which is where a long
 * turn has got to.
 */
export function escapesToolGroup(kind: ToolKind, presentation: ToolGroupPresentation): boolean {
	if (presentation === 'collapse') return false;
	return CHANGE_KINDS.includes(kind) || SOURCE_KINDS.includes(kind) || kind === 'todo';
}

/** Where one item of the agent's to-do list stands, as `TodoWrite` says it. */
export type TodoStatus = 'pending' | 'in_progress' | 'completed';

/** One item of the agent's to-do list. */
export interface TodoItem {
	content: string;
	status: TodoStatus;
	/** What the item says while it is being done ("Writing the tests"), if given. */
	activeForm: string | null;
}

/**
 * The to-do list a `TodoWrite` call left, or null when it is not one or its
 * list cannot be read (#143).
 *
 * Claude Code sends the whole list on every update, as `todos: [{ content,
 * status, activeForm }]`, so the input is the list as it stands. An item with
 * no words makes the list unreadable rather than shorter: a list missing an
 * item would read as further along than it is. A status this build does not
 * know reads as pending.
 */
export function todoList(entry: ToolEntry, table?: ToolTable): TodoItem[] | null {
	if (toolKindOf(entry.name, table) !== 'todo') return null;
	const todos = entry.input.todos;
	if (!Array.isArray(todos)) return null;
	const items: TodoItem[] = [];
	for (const todo of todos as unknown[]) {
		if (typeof todo !== 'object' || todo === null) return null;
		const { content, status, activeForm } = todo as Record<string, unknown>;
		if (typeof content !== 'string' || !content.trim()) return null;
		items.push({
			content: content.trim(),
			status: status === 'completed' || status === 'in_progress' ? status : 'pending',
			activeForm: typeof activeForm === 'string' && activeForm.trim() ? activeForm.trim() : null,
		});
	}
	return items;
}

/** How far a list has got: done of total, and the item being worked on. */
export interface TodoProgress {
	done: number;
	total: number;
	/** The first item in progress, else null. */
	current: TodoItem | null;
}

export function todoProgress(items: readonly TodoItem[]): TodoProgress {
	return {
		done: items.filter((item) => item.status === 'completed').length,
		total: items.length,
		current: items.find((item) => item.status === 'in_progress') ?? null,
	};
}

/** The last readable list one turn left, and the call that left it. */
export interface TurnTodo {
	entryId: string;
	items: TodoItem[];
}

/** The session's newest list: its turn, its call and its items (#143). */
export interface LatestTodo extends TurnTodo {
	turnId: string;
}

/** The last readable list in one turn, or null when it left none. */
export function turnTodo(turn: Turn, table?: ToolTable): TurnTodo | null {
	const entries = turn.entries;
	for (let e = entries.length - 1; e >= 0; e--) {
		const entry = entries[e];
		if (entry?.kind !== 'tool') continue;
		const items = todoList(entry, table);
		if (items) return { entryId: entry.id, items };
	}
	return null;
}

/**
 * The session's current to-do list: the one the latest readable `TodoWrite`
 * left, or null when the agent has kept none (#143). Read from the end, so a
 * session that keeps a list finds it at once.
 */
export function latestTodo(
	turns: readonly Turn[],
	ofTurn: (turn: Turn) => TurnTodo | null = turnTodo,
): LatestTodo | null {
	for (let t = turns.length - 1; t >= 0; t--) {
		const turn = turns[t];
		const todo = turn ? ofTurn(turn) : null;
		if (turn && todo) return { turnId: turn.id, ...todo };
	}
	return null;
}

/** {@link latestTodo}'s items alone. */
export function latestTodoList(turns: readonly Turn[], table?: ToolTable): TodoItem[] | null {
	return latestTodo(turns, (turn) => turnTodo(turn, table))?.items ?? null;
}

/**
 * {@link latestTodo} over a session that changes a few turns at a time: each
 * turn's own list is read once and kept until the turn changes. The parser
 * replaces a turn it changes and shares the rest (`reduce`), so a turn object
 * seen before still says what it said; only a changed turn's entries are read
 * again, and the rest of the walk is one lookup per turn.
 */
export class TodoIndex {
	private readonly byTurn = new Map<string, { turn: Turn; todo: TurnTodo | null }>();

	/** `table` is the session's format's; the index is cleared when the session changes. */
	latest(turns: readonly Turn[], table?: ToolTable): LatestTodo | null {
		return latestTodo(turns, (turn) => {
			const known = this.byTurn.get(turn.id);
			if (known?.turn === turn) return known.todo;
			const todo = turnTodo(turn, table);
			this.byTurn.set(turn.id, { turn, todo });
			return todo;
		});
	}

	/** How many turns it holds a reading of. */
	get size(): number {
		return this.byTurn.size;
	}

	/** Forgets one turn, which a rewind dropped. */
	forget(turnId: string): void {
		this.byTurn.delete(turnId);
	}

	/** Forgets every turn: the session is being drawn again from the start. */
	clear(): void {
		this.byTurn.clear();
	}
}

/**
 * The field of a call's input worth showing beside its name: the file, the
 * command, the pattern, the query or the description. The first one present
 * wins, which is enough for every tool that has an obvious subject and leaves
 * the rest with just their name.
 */
const DETAIL_FIELDS = [
	'file_path',
	'path',
	'command',
	'pattern',
	'query',
	'url',
	'description',
	'notebook_path',
] as const;

/** The one line a tool row says after the tool's name; empty when there is none. */
export function toolDetail(entry: ToolEntry, vaultPath: string): string {
	for (const field of DETAIL_FIELDS) {
		const value = entry.input[field];
		if (typeof value !== 'string' || !value.trim()) continue;
		const text = field.endsWith('path') ? displayPath(value, vaultPath) : value;
		return firstLine(text);
	}
	return '';
}

/**
 * What a tool row calls the call: the session's format's label for it where
 * it has one (Codex's item types, spec 0.12.0 §11.2), else its name.
 */
export function toolLabel(entry: ToolEntry, table?: ToolTable): string {
	return table?.toolLabels?.[entry.name.trim().toLowerCase()] ?? entry.name;
}

/** A row's one line: its label and its detail. */
export function toolLine(entry: ToolEntry, vaultPath: string, table?: ToolTable): string {
	const detail = toolDetail(entry, vaultPath);
	const label = toolLabel(entry, table);
	return detail ? `${label} ${detail}` : label;
}

/**
 * What a command's row says of how it ended (spec 0.12.0, §11.2): its exit
 * code once it has one; empty while it runs, or when the agent gave none.
 */
export function exitText(entry: ToolEntry): string {
	const row = entry.row;
	if (row?.kind !== 'command' || row.exitCode === null) return '';
	return `exit ${row.exitCode}`;
}

/** Whether a row opens to its output: a command or an unknown item with something to show. */
export function rowOpens(entry: ToolEntry): boolean {
	return entry.row !== undefined && (entry.result ?? '') !== '';
}

/**
 * What a row's output adds to its signature, so streaming output draws the
 * row again: its length and its tail, which change with every delta even
 * when the kept tail is at its cap.
 */
export function outputSignature(entry: ToolEntry): string {
	if (!entry.row) return '';
	const output = entry.result ?? '';
	return `${output.length}:${output.slice(-120)}`;
}

/** One file of a change that names several (Codex's `fileChange`, spec 0.12.0 §11.2). */
export interface FileChange {
	path: string;
	kind: 'add' | 'delete' | 'update' | 'other';
	/** Where an update moved the file; null when it stayed. */
	movePath: string | null;
}

/**
 * The files a change names, each with what was done to it, or null for a
 * call that names one path the usual way (a write or an edit), whose line
 * {@link changeLine} words.
 */
export function fileChanges(entry: ToolEntry): FileChange[] | null {
	const changes = entry.input.changes;
	if (!Array.isArray(changes)) return null;
	const files: FileChange[] = [];
	for (const change of changes as unknown[]) {
		if (typeof change !== 'object' || change === null) continue;
		const { path, kind, movePath } = change as Record<string, unknown>;
		if (typeof path !== 'string' || !path) continue;
		files.push({
			path,
			kind: kind === 'add' || kind === 'delete' || kind === 'update' ? kind : 'other',
			movePath: typeof movePath === 'string' && movePath ? movePath : null,
		});
	}
	return files;
}

/**
 * What one file's line says, by what was done to it once it landed:
 * "Created", "Deleted", "Updated", "Moved"; before that, as
 * {@link changeLine} says it for any change.
 */
export function fileChangeLine(status: ToolStatus, change: FileChange): { lead: string; trail: string } {
	if (status !== 'done') return changeLine(status);
	if (change.movePath) return { lead: 'Moved ', trail: '' };
	if (change.kind === 'add') return { lead: 'Created ', trail: '' };
	if (change.kind === 'delete') return { lead: 'Deleted ', trail: '' };
	if (change.kind === 'update') return { lead: 'Updated ', trail: '' };
	return { lead: 'Changed ', trail: '' };
}

/** A long value cut to its first line, so one row stays one row. */
function firstLine(text: string): string {
	const line = text.split('\n', 1)[0] ?? '';
	return line.trim();
}

/**
 * A path inside the vault, relative to it, or null when it is somewhere else.
 * Both sides are compared without trailing slashes, and the vault root itself
 * is not "inside" anything.
 */
export function vaultRelativePath(path: string, vaultPath: string): string | null {
	if (!trimTrailingSlashes(vaultPath)) return null;
	return pathInside(path, vaultPath);
}

/**
 * What a path is called on screen: vault-relative inside the vault, and the
 * path as the tool gave it outside, where there is nothing to strip.
 */
export function displayPath(path: string, vaultPath: string): string {
	return vaultRelativePath(path, vaultPath) ?? path;
}

/**
 * The wikilink target for a changed note, or null when the file is not one:
 * outside the vault, or not a Markdown note. Obsidian's links carry no `.md`,
 * so the extension goes.
 */
export function vaultNoteLink(path: string, vaultPath: string): string | null {
	const relative = vaultRelativePath(path, vaultPath);
	if (!relative) return null;
	return relative.endsWith('.md') ? relative.slice(0, -'.md'.length) : relative;
}

/**
 * What a vault-change line says around the note, for the state the call is in
 * (#91, #95): an edit that was refused or has not answered yet must not read
 * like one that landed. Sentence case, and the note itself goes between.
 */
export function changeLine(status: ToolStatus): { lead: string; trail: string } {
	if (status === 'error') return { lead: 'Could not update ', trail: '' };
	if (status === 'declined') return { lead: 'Declined to update ', trail: '' };
	if (status === 'done') return { lead: 'Updated ', trail: '' };
	// Answered, and no record says whether it landed (#137): never "Updated".
	if (status === 'unknown') return { lead: 'Tried to update ', trail: '' };
	return { lead: 'Updating ', trail: '…' };
}

/** The class a vault-change line carries beside its own, for a state worth showing. */
export function changeStateClass(status: ToolStatus): string | null {
	if (status === 'error' || status === 'declined') return 'is-error';
	if (status === 'done' || status === 'unknown') return null;
	return 'is-pending';
}

/** The path a write or an edit changed, empty when the call named none. */
export function changedPath(entry: ToolEntry): string {
	const value = entry.input.file_path ?? entry.input.notebook_path ?? entry.input.path;
	return typeof value === 'string' ? value : '';
}

/** One page a search returned: what a reader clicks to check a fact. */
export interface SourceLink {
	title: string;
	url: string;
}

/**
 * The `Links:` line of a `WebSearch` result, which is where its sources are.
 *
 * A search's input holds only the query; the pages it found come back in the
 * `tool_result`, as `Web search results for query: "…"`, then one line of JSON
 * objects with a title and a url, then the model's prose. Measured against the
 * WebSearch results in this machine's transcripts on 2026-09-15. Anything that
 * does not parse is no sources rather than an error: a search that failed, or a
 * shape a later Claude Code writes, simply shows its query.
 */
export function searchSources(result: string | null): SourceLink[] {
	const line = /^Links: (\[.*\])\s*$/m.exec(result ?? '');
	if (!line?.[1]) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(line[1]);
	} catch {
		return [];
	}
	if (!Array.isArray(parsed)) return [];
	const links: SourceLink[] = [];
	for (const item of parsed) {
		if (typeof item !== 'object' || item === null) continue;
		const { title, url } = item as { title?: unknown; url?: unknown };
		const href = typeof url === 'string' ? webUrl(url) : null;
		if (!href) continue;
		links.push({ title: typeof title === 'string' && title ? title : href, url: href });
	}
	return links;
}

/**
 * `value` when it names a web page, else null.
 *
 * Every url a source line shows comes out of a transcript, which is tool output
 * and says whatever the page or the model said. Only `http:` and `https:` may
 * become a link, so a `javascript:` url is shown as text and never followed.
 */
export function webUrl(value: string): string | null {
	try {
		const { protocol } = new URL(value);
		return protocol === 'http:' || protocol === 'https:' ? value : null;
	} catch {
		return null;
	}
}

/**
 * What a source line says: the page a fetch named, or the query a search ran
 * and the pages it came back with (#95, #91 user story 13).
 */
export function sourceText(entry: ToolEntry): {
	label: string;
	url: string | null;
	links: SourceLink[];
} {
	const url = typeof entry.input.url === 'string' ? entry.input.url : '';
	// A url that is not a web page still reads as what was fetched, as text.
	if (url) return { label: url, url: webUrl(url), links: [] };
	const query = typeof entry.input.query === 'string' ? entry.input.query : '';
	return {
		label: `Searched the web for “${query}”`,
		url: null,
		links: searchSources(entry.result),
	};
}

/**
 * A subagent's report, ready to render, or empty when there is none to show.
 *
 * A synchronous `Agent` call carries its report in the tool result. An async one
 * carries a launch notice there instead — internal metadata that says not to
 * quote it — and its report is read out of the file its notification named
 * (`docs/architecture.md`, issue #96), so until that read lands there is
 * nothing to show and the notice is never shown at all.
 *
 * The parser's status is what tells the two apart, with no agent's notice text
 * read here: a call whose work went on after its result is `running` (or
 * `lost`, when the agent went away meanwhile) until a notification ends it,
 * and between the launch and that moment the notice would otherwise read as
 * the report.
 */
export function subagentReport(entry: ToolEntry, table?: ToolTable): string {
	if (toolKindOf(entry.name, table) !== 'agent') return '';
	const background = entry.notification !== null || entry.status === 'running' || entry.status === 'lost';
	const report = background ? entry.report : entry.report ?? entry.result;
	return report?.trim() ? report : '';
}

/** The longest a subagent's last words are shown in one line (#147). */
const ACTIVITY_CHARS = 160;

/**
 * What a subagent at work is called (#147): the description its call gave,
 * or the gist of the message that set it working again.
 */
export function subagentLabel(entry: ToolEntry): string {
	for (const field of ['description', 'summary'] as const) {
		const value = entry.input[field];
		if (typeof value === 'string' && value.trim()) return firstLine(value);
	}
	return 'Subagent';
}

/**
 * What a subagent did last, in one line (#147): its newest call as a tool
 * row says it, or the start of what it last said; "Starting" before it did
 * anything.
 */
export function subagentActivity(progress: SubagentProgress, vaultPath: string): string {
	const latest = progress.latest;
	if (!latest) return 'Starting';
	if (latest.kind === 'tool') {
		const detail = toolDetail(latest, vaultPath);
		return detail ? `${latest.name} ${detail}` : latest.name;
	}
	const line = firstLine(latest.text);
	return line.length > ACTIVITY_CHARS ? `${line.slice(0, ACTIVITY_CHARS - 1)}…` : line;
}

/** One thing the surface draws inside a turn, in the order it draws them. */
export type TurnItem =
	| { kind: 'text'; entry: TextEntry }
	| { kind: 'thinking'; entry: ThinkingEntry }
	| { kind: 'steer'; entry: SteerEntry }
	| { kind: 'group'; tools: ToolEntry[] }
	| { kind: 'change'; entry: ToolEntry }
	| { kind: 'source'; entry: ToolEntry }
	| { kind: 'report'; entry: ToolEntry }
	/**
	 * A subagent at work (#147): what it did last, under the group that holds
	 * the call it hangs under. Drawn while its progress says it is working.
	 */
	| { kind: 'subagent'; entry: ToolEntry }
	/**
	 * A to-do list update (#143). Whether it is the session's newest, the one
	 * drawn open, is not the turn's to say (`ItemFacts.latestTodo`).
	 */
	| { kind: 'todo'; entry: ToolEntry }
	| MarkItem;

/**
 * The entries that are neither the agent speaking nor a call it made, each
 * drawn as an item of its own kind: a picture sent with the prompt (#129), a
 * compaction (#130), the runtime's notice and a bash-mode command (#133), and
 * where the agent took up work again on its own (#139).
 */
export type MarkEntry = ImageEntry | CompactionEntry | NoticeEntry | ShellEntry | ResumeEntry;

/** One {@link MarkEntry} as an item, under its own kind. */
export type MarkItem =
	/**
	 * Pictures side by side: images with nothing visible between them, or
	 * those the calls of one tool group looked at. `entry` is the first, which
	 * names the row; `entries` all of them, in order.
	 */
	| { kind: 'image'; entry: ImageEntry; entries: ImageEntry[] }
	| { kind: 'compaction'; entry: CompactionEntry }
	| { kind: 'notice'; entry: NoticeEntry }
	| { kind: 'shell'; entry: ShellEntry }
	| { kind: 'resume'; entry: ResumeEntry };

/**
 * Whether this entry draws nothing at all.
 *
 * An encrypted thought carries only a signature and has no text, and the view
 * shows nothing for it; an empty text block is the same. Between two tool calls
 * that is the commonest thing a real transcript holds (#107), so an entry the
 * reader never sees must not be allowed to split what they do see.
 */
function rendersNothing(entry: TurnEntry): boolean {
	return (entry.kind === 'thinking' || entry.kind === 'text') && !entry.text.trim();
}

/** A {@link MarkEntry} under its own kind, for the switch that draws it. */
function markItem(entry: MarkEntry): MarkItem {
	switch (entry.kind) {
		case 'image':
			return { kind: 'image', entry, entries: [entry] };
		case 'compaction':
			return { kind: 'compaction', entry };
		case 'notice':
			return { kind: 'notice', entry };
		case 'shell':
			return { kind: 'shell', entry };
		case 'resume':
			return { kind: 'resume', entry };
	}
}

/**
 * A turn's entries as the things to draw.
 *
 * Consecutive tool calls join one group; anything *visible* — prose, a thought,
 * a steer — ends the run, so a steer is never inside a group (issue #96). An
 * entry that renders nothing, such as a signature-only thinking block, neither
 * draws nor ends the run, so one stretch of work stays one summary (#107,
 * amending #95's rule). A call that escapes the group is drawn where it
 * happened and does not end the run: the reads around a write are still one
 * group, and the write sits after it, before whatever prose comes next. A group
 * whose calls all escaped is not drawn at all.
 */
export function turnItems(
	entries: readonly TurnEntry[],
	presentation: ToolGroupPresentation,
	table?: ToolTable,
): TurnItem[] {
	const items: TurnItem[] = [];
	let group: { kind: 'group'; tools: ToolEntry[] } | null = null;
	// The row images join until something visible comes between: the run's
	// calls do not end it, so what a run of calls looked at reads as one row
	// after its group (gjetr-live ADR-0018).
	let row: Extract<TurnItem, { kind: 'image' }> | null = null;

	for (const entry of entries) {
		if (rendersNothing(entry)) continue;
		if (entry.kind === 'image') {
			if (row) row.entries.push(entry);
			else {
				row = { kind: 'image', entry, entries: [entry] };
				items.push(row);
			}
			continue;
		}
		if (entry.kind === 'text') {
			group = null;
			row = null;
			items.push({ kind: 'text', entry });
			continue;
		}
		if (entry.kind === 'thinking') {
			group = null;
			row = null;
			items.push({ kind: 'thinking', entry });
			continue;
		}
		if (entry.kind === 'steer') {
			group = null;
			row = null;
			items.push({ kind: 'steer', entry });
			continue;
		}
		if (entry.kind === 'notice') {
			// The runtime speaking mid-work is not the agent stopping: like a
			// vault change, it is drawn where it was written and the run goes on.
			// Pictures after it read after it.
			row = null;
			items.push(markItem(entry));
			continue;
		}
		if (entry.kind !== 'tool') {
			// Visible, so it ends the run like a steer does.
			group = null;
			row = null;
			items.push(markItem(entry));
			continue;
		}
		const kind = toolKindOf(entry.name, table);
		if (escapesToolGroup(kind, presentation)) {
			if (kind === 'todo') items.push({ kind: 'todo', entry });
			else items.push({ kind: SOURCE_KINDS.includes(kind) ? 'source' : 'change', entry });
			continue;
		}
		if (!group) {
			group = { kind: 'group', tools: [] };
			items.push(group);
			// A new run's pictures read after it, not in the row before it.
			row = null;
		}
		group.tools.push(entry);
		// The call itself folds into the group; what the subagent reported is
		// prose, and reads after it (#96).
		// Prose ends the run, as a text block does, so a later call reads after it.
		if (subagentReport(entry, table)) {
			items.push({ kind: 'report', entry });
			group = null;
			row = null;
		}
		// A subagent at work reads after the group that holds its call, which
		// goes on taking the calls after it (#147); one at work again, after
		// its report.
		if (entry.subagent?.running) items.push({ kind: 'subagent', entry });
	}
	return items;
}
