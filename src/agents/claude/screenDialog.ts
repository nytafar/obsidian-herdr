/**
 * Claude Code's dialogs, read off a pane's visible screen (issue #163,
 * ADR-0009 §1): a question, its review, a tool permission, plan approval and
 * the workspace trust prompt, as Claude Code 2.1.318 draws them, and a
 * numbered choice that is none of these ("Try the new fullscreen renderer?"
 * at start-up, 2.1.332). The screen
 * is herdr's `pane.read {source: visible, format: text}` or hc's
 * `terminal.read {lines: 0}`; the recorded screens, wide and at 60 and 90
 * columns, are `tests/fixtures/screens/claude-2.1.318/`, and the facts are in
 * `docs/architecture.md`, "Answering Claude's dialogs from the screen".
 *
 * How a screen is read:
 *
 * - A dialog starts under a rule of `─` and runs to the last line of the
 *   screen. The rules are tried from the bottom up, and the first region
 *   that is wholly one dialog, every line accounted for, is the answer.
 *   Anything left over, a line out of place, a second cursor or a row
 *   numbered out of turn makes the region no dialog. A screen whose dialog
 *   is taller than the pane has lost its rule and reads as `unknown`.
 * - Empty rows are dropped first; nothing here depends on them.
 * - A titled rule as the screen's last line (`──── create-d-txt-file ─`),
 *   which Claude draws under the dialog once the session has a name (seen
 *   under the Write permission after a plan was approved), is the frame's
 *   bottom, not a line of the dialog, and is dropped. Only there, only with
 *   a lowercase hyphenated name for its title: anywhere else, or with any
 *   other title, it is a line out of place.
 * - Rows are recognised by their shape (cursor column, number, indent), and
 *   their text is kept per screen line (`../screenDialog.ts`). Nothing here
 *   picks a row by position or a label by guess.
 * - Hint lines are only checked for their wording, never read for state:
 *   they lag the cursor (finding `answering-on-screen` §5).
 *
 * Pure: a string in, a {@link ScreenDialog} out.
 */

import {
	joinWrapped,
	UNKNOWN_DIALOG,
	type ChoiceDialog,
	type PermissionDialog,
	type PlanDialog,
	type QuestionDialog,
	type ReviewDialog,
	type ScreenDialog,
	type ScreenTab,
	type TrustDialog,
} from '../screenDialog';
import {
	UNKNOWN_SETTINGS_SCREEN,
	type CommandResult,
	type EffortPickerScreen,
	type ModelPickerScreen,
	type PickerRow,
	type PromptScreen,
	type ScreenSettingsReader,
	type SettingsScreen,
	type SwitchModelScreen,
} from '../settingsScreen';
import type { SessionInfo } from '../../native/conversation';
import { isSafeSlug } from './planFile';
import { parseClaudeBanner } from './startInfo';

const CURSOR = '❯';

/** A rule of `─` across the screen, possibly indented (plan approval's is). */
const RULE = /^ *─{10,}$/;
/** A dotted rule around a permission's command or a plan. */
const DOTTED = /^ *╌{10,}$/;
/** The titled rule under a dialog once the session has a name: `──── create-d-txt-file ─`. */
const TITLED_RULE = /^─{10,} [a-z0-9]+(?:-[a-z0-9]+)* ─$/;

/** Reads the dialog on a visible screen, or `unknown` when it is not wholly one. */
export function parseClaudeScreen(screen: string): ScreenDialog {
	const lines = screen
		.split('\n')
		.map((line) => line.replace(/\s+$/, ''))
		.filter((line) => line !== '');
	if (TITLED_RULE.test(lines[lines.length - 1] ?? '')) lines.pop();
	for (let i = lines.length - 1; i >= 0; i--) {
		if (!RULE.test(lines[i] ?? '')) continue;
		const dialog = parseRegion(lines.slice(i + 1));
		if (dialog) return dialog;
	}
	return parseChoice(screen) ?? UNKNOWN_DIALOG;
}

function parseRegion(region: string[]): ScreenDialog | null {
	const first = region[0];
	if (first === undefined) return null;
	if (first === ' Accessing workspace:') return parseTrust(region);
	if (first === '   Ready to code?') return parsePlan(region);
	if (tabsOf(first)) return region[1] === 'Review your answers' ? parseReview(region) : parseQuestion(region);
	if (/^ \S/.test(first)) return parsePermission(region);
	return null;
}

// ---------------------------------------------------------------- questions

/** The tab bar (`←  ☐ Size  ☒ Lid  ✔ Submit  →`) or a lone question's header (` ☐ Drink`). */
function tabsOf(line: string): { tabs: ScreenTab[]; submitTab: boolean } | null {
	const bar = /^← {2}(.+) {2}✔ Submit {2}→$/.exec(line);
	if (bar) {
		const tabs: ScreenTab[] = [];
		for (const part of (bar[1] ?? '').split(/ {2}/)) {
			const tab = tabOf(part);
			if (!tab) return null;
			tabs.push(tab);
		}
		return { tabs, submitTab: true };
	}
	const lone = /^ (.+)$/.exec(line);
	const tab = lone ? tabOf(lone[1] ?? '') : null;
	return tab ? { tabs: [tab], submitTab: false } : null;
}

function tabOf(part: string): ScreenTab | null {
	const match = /^([☐☒]) (\S.*)$/.exec(part);
	if (!match) return null;
	return { header: match[2] ?? '', answered: match[1] === '☒' };
}

/** A question's numbered row: cursor column, number, then for multi-select a box. */
const QUESTION_ROW = /^([❯ ]) (\d+)\. (\[[ ✔]\] )?(\S.*)$/;
/** Multi-select's unnumbered `Submit` row, exactly: a torn repaint leaves letters after it. */
const SUBMIT_ROW = /^([❯ ]) {4}Submit$/;
const SINGLE_PLACEHOLDER = 'Type something.';
const MULTI_PLACEHOLDER = 'Type something';

interface RawRow {
	number: number;
	cursor: boolean;
	box: string | null;
	lines: string[];
}

function parseQuestion(region: string[]): QuestionDialog | null {
	const head = tabsOf(region[0] ?? '');
	if (!head) return null;
	let at = 1;

	const question: string[] = [];
	for (; at < region.length; at++) {
		const line = region[at] ?? '';
		if (QUESTION_ROW.test(line)) break;
		if (line.startsWith('│ ')) question.push(line.slice(2).trim());
		else if (/^\S/.test(line)) question.push(line.trim());
		else return null;
	}
	if (question.length === 0) return null;

	const rows: RawRow[] = [];
	let submit: { cursor: boolean } | null = null;
	for (; at < region.length; at++) {
		const line = region[at] ?? '';
		if (RULE.test(line)) break;
		const row = QUESTION_ROW.exec(line);
		if (row) {
			if (submit) return null;
			const box = row[3] ?? null;
			const indent = ' '.repeat(line.length - (row[4] ?? '').length);
			rows.push({ number: Number(row[2]), cursor: row[1] === CURSOR, box, lines: [row[4] ?? ''] });
			// Continuations sit at the label's own column.
			while (at + 1 < region.length && continues(region[at + 1] ?? '', indent)) {
				at++;
				rows[rows.length - 1]?.lines.push((region[at] ?? '').trim());
			}
			continue;
		}
		const sub = SUBMIT_ROW.exec(line);
		if (sub && !submit) {
			submit = { cursor: sub[1] === CURSOR };
			continue;
		}
		return null;
	}
	if (!RULE.test(region[at] ?? '')) return null;
	at++;

	const chatLine = /^([❯ ]) (\d+)\. Chat about this$/.exec(region[at] ?? '');
	if (!chatLine) return null;
	at++;
	if (!hintIs(region.slice(at), 'Enter to select · ', 'Esc to cancel')) return null;

	if (!numberedFromOne(rows)) return null;
	const textRow = rows[rows.length - 1];
	if (!textRow || rows.length < 2) return null;
	const chat = Number(chatLine[2]);
	if (chat !== textRow.number + 1) return null;

	const multiSelect = textRow.box !== null;
	if (rows.some((row) => (row.box !== null) !== multiSelect)) return null;
	if (multiSelect !== (submit !== null)) return null;
	// A lone single-choice question has a header, not a bar; a multi-select always a bar.
	if (multiSelect && !head.submitTab) return null;

	const cursors: (number | 'submit')[] = rows.filter((row) => row.cursor).map((row) => row.number);
	if (submit?.cursor) cursors.push('submit');
	if (chatLine[1] === CURSOR) cursors.push(chat);
	const cursor = cursors[0];
	if (cursors.length !== 1 || cursor === undefined) return null;

	const placeholder = multiSelect ? MULTI_PLACEHOLDER : SINGLE_PLACEHOLDER;
	const typed = textRow.lines.length === 1 && textRow.lines[0] === placeholder ? null : textRow.lines;
	return {
		kind: 'question',
		tabs: head.tabs,
		submitTab: head.submitTab,
		question,
		multiSelect,
		options: rows.slice(0, -1).map((row) => ({ number: row.number, lines: row.lines, ticked: tickOf(row.box) })),
		text: { number: textRow.number, lines: typed, ticked: tickOf(textRow.box) },
		submitRow: submit !== null,
		chat,
		cursor,
	};
}

function tickOf(box: string | null): boolean | null {
	return box === null ? null : box.startsWith('[✔]');
}

function parseReview(region: string[]): ReviewDialog | null {
	const head = tabsOf(region[0] ?? '');
	if (!head?.submitTab || region[1] !== 'Review your answers') return null;
	let at = 2;
	const answers: ReviewDialog['answers'] = [];
	while (at < region.length && region[at] !== 'Ready to submit your answers?') {
		// ` ● question` / `   more`, or behind a gutter: ` │ ● question` / ` │   more`.
		// Both were recorded for a wrapped question at 60 columns.
		const line = region[at] ?? '';
		const question: string[] = [];
		if (line.startsWith(' ● ')) {
			question.push(line.slice(3).trim());
			at++;
			while (/^ {3}\S/.test(region[at] ?? '') && !(region[at] ?? '').startsWith('   → ')) {
				question.push((region[at++] ?? '').trim());
			}
		} else if (line.startsWith(' │ ● ')) {
			question.push(line.slice(5).trim());
			at++;
			while (/^ │ {3}\S/.test(region[at] ?? '')) question.push((region[at++] ?? '').slice(4).trim());
		} else return null;
		const arrow = region[at] ?? '';
		if (!arrow.startsWith('   → ')) return null;
		const answer = [arrow.slice(5).trim()];
		at++;
		while (/^ {3}\S/.test(region[at] ?? '') && !(region[at] ?? '').startsWith('   → ')) {
			answer.push((region[at++] ?? '').trim());
		}
		if (answer[0] === '') return null;
		answers.push({ question, answer });
	}
	if (answers.length === 0 || region[at] !== 'Ready to submit your answers?') return null;
	const submit = /^([❯ ]) 1\. Submit answers$/.exec(region[at + 1] ?? '');
	const cancel = /^([❯ ]) 2\. Cancel$/.exec(region[at + 2] ?? '');
	if (!submit || !cancel || region.length !== at + 3) return null;
	const onSubmit = submit[1] === CURSOR;
	if (onSubmit === (cancel[1] === CURSOR)) return null;
	return { kind: 'review', tabs: head.tabs, answers, cursor: onSubmit ? 'submit' : 'cancel' };
}

// -------------------------------------------------------------- permissions

const PERMISSION_ROW = /^ ([❯ ]) (\d+)\. (\S.*)$/;
const TOOLS: Readonly<Record<string, PermissionDialog['tool']>> = {
	'Bash command': 'Bash',
	'Create file': 'Write',
	'Edit file': 'Edit',
};
const AMEND_PLACEHOLDER = 'and tell Claude what to do differently';
/** The hint under the rows: `Tab to amend` goes once the last row is open for words. */
const PERMISSION_HINTS = new Set(['Esc to cancel · Tab to amend', 'Esc to cancel']);

function parsePermission(region: string[]): PermissionDialog | null {
	const title = (region[0] ?? '').trim();
	// The rows come after the last dotted rule; what the rules frame may look like rows.
	let lastDotted = -1;
	region.forEach((line, i) => {
		if (DOTTED.test(line)) lastDotted = i;
	});
	const firstRow = region.findIndex((line, i) => i > lastDotted && PERMISSION_ROW.test(line));
	if (lastDotted < 0 || firstRow < 0) return null;

	const sections: string[][] = [[]];
	for (const line of region.slice(1, firstRow)) {
		if (DOTTED.test(line)) sections.push([]);
		else sections[sections.length - 1]?.push(line);
	}
	// The header, what the dotted rules frame, and the prompt: nothing else.
	if (sections.length !== 3) return null;
	const [headerLines = [], contentLines = [], promptLines = []] = sections;
	if (!headerLines.every((line) => /^ \S/.test(line))) return null;
	if (!promptLines.every((line) => /^ \S/.test(line))) return null;
	const prompt = promptLines.map((line) => line.trim());
	const header = headerLines.map((line) => line.trim());
	if (!/(^| )Do you want to .*\?$/.test(prompt.join(' '))) return null;
	const content = contentLines.map((line) => (line.startsWith(' │ ') ? line.slice(3) : line.slice(1)).trimEnd());

	const rows: RawRow[] = [];
	let at = firstRow;
	for (; at < region.length; at++) {
		const line = region[at] ?? '';
		const row = PERMISSION_ROW.exec(line);
		if (!row) break;
		const indent = ' '.repeat(line.length - (row[3] ?? '').length);
		rows.push({ number: Number(row[2]), cursor: row[1] === CURSOR, box: null, lines: [row[3] ?? ''] });
		while (at + 1 < region.length && continues(region[at + 1] ?? '', indent)) {
			at++;
			rows[rows.length - 1]?.lines.push((region[at] ?? '').trim());
		}
	}
	const hint = region.slice(at);
	if (!hint.every((line) => /^ \S/.test(line)) || !PERMISSION_HINTS.has(joinWrapped(hint))) return null;
	if (!numberedFromOne(rows) || rows.length < 2) return null;
	const cursor = onlyCursor(rows);
	if (cursor === null) return null;

	const last = rows[rows.length - 1];
	if (!last) return null;
	const head = last.lines[0] ?? '';
	let amending = false;
	let feedback: string[] | null = null;
	if (head === 'No' && last.lines.length === 1) {
		amending = false;
	} else if (head.startsWith('No, ')) {
		amending = true;
		const words = [head.slice(4), ...last.lines.slice(1)];
		feedback = words.length === 1 && words[0] === AMEND_PLACEHOLDER ? null : words;
	} else return null;

	const tool = TOOLS[title] ?? null;
	return {
		kind: 'permission',
		title,
		tool,
		command: tool === 'Bash' ? content.filter((line) => line.trim() !== '') : null,
		file: tool === 'Write' || tool === 'Edit' ? header : null,
		header,
		content,
		prompt,
		options: rows.map((row) => ({ number: row.number, lines: row.lines, ticked: null })),
		cursor,
		amending,
		feedback,
	};
}

// ---------------------------------------------------------------------- plan

const PLAN_ROW = /^ {3}([❯ ]) (\d+)\. (\S.*)$/;
const PLAN_PROMPT = 'Claude has written up a plan and is ready to execute. Would you like to proceed?';
const PLAN_LABELS = ['Yes, and use auto mode', 'Yes, manually approve edits'];
const PLAN_PLACEHOLDER = 'Tell Claude what to change';
const PLAN_FEEDBACK_HINT = 'shift+tab to approve with this feedback';

function parsePlan(region: string[]): PlanDialog | null {
	if (region[0] !== '   Ready to code?' || region[1] !== "   Here is Claude's plan:") return null;
	if (!DOTTED.test(region[2] ?? '')) return null;
	let at = 3;
	const plan: string[] = [];
	while (at < region.length && !DOTTED.test(region[at] ?? '')) plan.push((region[at++] ?? '').trim());
	if (!DOTTED.test(region[at] ?? '') || !RULE.test(region[at + 1] ?? '')) return null;
	at += 2;

	const prompt: string[] = [];
	while (at < region.length && !PLAN_ROW.test(region[at] ?? '')) {
		const line = region[at++] ?? '';
		if (!/^ {3}\S/.test(line)) return null;
		prompt.push(line.trim());
	}
	if (prompt.join(' ') !== PLAN_PROMPT) return null;

	const rows: RawRow[] = [];
	for (; at < region.length; at++) {
		const line = region[at] ?? '';
		const row = PLAN_ROW.exec(line);
		if (!row) break;
		const indent = ' '.repeat(line.length - (row[3] ?? '').length);
		rows.push({ number: Number(row[2]), cursor: row[1] === CURSOR, box: null, lines: [row[3] ?? ''] });
		while (at + 1 < region.length && continues(region[at + 1] ?? '', indent)) {
			at++;
			rows[rows.length - 1]?.lines.push((region[at] ?? '').trim());
		}
	}
	if (rows.length !== 3 || !numberedFromOne(rows)) return null;
	const [one, two, three] = rows;
	if (!one || !two || !three) return null;
	if (!sameLines(one.lines, [PLAN_LABELS[0] ?? '']) || !sameLines(two.lines, [PLAN_LABELS[1] ?? ''])) return null;
	// Row 3 ends in its `shift+tab` line, under the placeholder or the words typed.
	if (three.lines.length < 2 || three.lines[three.lines.length - 1] !== PLAN_FEEDBACK_HINT) return null;
	const words = three.lines.slice(0, -1);
	const feedback = words.length === 1 && words[0] === PLAN_PLACEHOLDER ? null : words;
	const cursor = onlyCursor(rows);
	if (cursor === null) return null;

	const hint = region.slice(at);
	if (hint.length === 0 || !hint.every((line) => /^ {3}\S/.test(line))) return null;
	const planFile = planFileOf(hint.map((line) => line.trim()));
	const slug = planFile ? slugOf(planFile) : null;
	return {
		kind: 'plan',
		plan,
		planFile: slug ? planFile : null,
		slug,
		options: [
			{ number: 1, lines: one.lines, ticked: null },
			{ number: 2, lines: two.lines, ticked: null },
			{ number: 3, lines: words, ticked: null },
		],
		cursor,
		feedback,
	};
}

/**
 * The plan file at the end of the hint, `… · ~/.claude/plans/<slug>.md`.
 * A path has no spaces here, so it runs from where it starts to the end of
 * the hint, its lines joined as they are: it wraps mid-word, or after the `·`.
 */
function planFileOf(hint: string[]): string | null {
	for (let i = 0; i < hint.length; i++) {
		const line = hint[i] ?? '';
		const dot = line.lastIndexOf('· ');
		const start = /^[~/]/.test(line) ? 0 : dot >= 0 && /^[~/]/.test(line.slice(dot + 2)) ? dot + 2 : -1;
		if (start < 0) continue;
		const path = [line.slice(start), ...hint.slice(i + 1)].join('');
		return /^\S+\.md$/.test(path) ? path : null;
	}
	return null;
}

function slugOf(path: string): string | null {
	const match = /(?:^|\/)plans\/([^/]+)\.md$/.exec(path);
	const slug = match?.[1] ?? '';
	return isSafeSlug(slug) ? slug : null;
}

// --------------------------------------------------------------------- trust

const TRUST_SAFETY = ' Quick safety check: ';

function parseTrust(region: string[]): TrustDialog | null {
	let at = 1;
	const folder: string[] = [];
	while (at < region.length && !(region[at] ?? '').startsWith(TRUST_SAFETY)) {
		const line = region[at++] ?? '';
		if (!/^ \S/.test(line)) return null;
		folder.push(line.trim());
	}
	if (folder.length === 0 || at >= region.length) return null;
	// The safety text runs to "Security guide"; its wording is not checked.
	while (at < region.length && region[at] !== ' Security guide') {
		if (!/^ \S/.test(region[at] ?? '')) return null;
		at++;
	}
	const no = /^ ([❯ ]) No, exit$/.exec(region[at + 1] ?? '');
	const yes = /^ ([❯ ]) Yes, I trust this folder$/.exec(region[at + 2] ?? '');
	if (!no || !yes) return null;
	if (!hintIs(region.slice(at + 3), ' Enter to confirm · ', 'Esc to cancel')) return null;
	const onNo = no[1] === CURSOR;
	if (onNo === (yes[1] === CURSOR)) return null;
	return { kind: 'trust', folder, cursor: onNo ? 'no' : 'yes' };
}

// -------------------------------------------------------------------- choice

/** The hint under a numbered start-up choice, as under the trust prompt. */
const CHOICE_HINT = 'Enter to confirm · Esc to cancel';
/** A choice's row: its indent, the cursor column, the number and the label. */
const CHOICE_ROW = /^( *)([❯ ]) (\d+)\. (\S.*)$/;
/** The rule a settings picker sits under (`/model`, "Switch model?"): the settings driver's screens. */
const SETTINGS_RULE = /^ *▔{10,}/;
/** The most text lines a choice's question and body may take. */
const MAX_CHOICE_TEXT = 12;

/**
 * A numbered choice Claude asks with when nothing else is up, like "Try the
 * new fullscreen renderer?" at start-up (Lasse's Windows screen, 2.1.332):
 *
 * ```
 * Try the new fullscreen renderer?
 * · Flicker-free output
 * ❯ 1. Yes, try it
 *   2. Not now
 * Enter to confirm · Esc to cancel
 * ```
 *
 * From the bottom up: the hint as the last line, the rows over it (one line
 * each, one indent, numbered 1, 2, … with exactly one cursor, at least two),
 * then the question and its body ({@link choiceText}); any indent is the
 * screen's. A list under a settings picker's `▔` rule is
 * the settings driver's ("Switch model?"), never this. Anything that does not
 * fit (a wrapped row, a description under one, more text than a dialog has)
 * is no choice.
 */
function parseChoice(screen: string): ChoiceDialog | null {
	const lines = screen.split('\n').map((line) => line.replace(/\s+$/, ''));
	while (lines.length && lines[lines.length - 1] === '') lines.pop();
	if (TITLED_RULE.test(lines[lines.length - 1] ?? '')) lines.pop();
	while (lines.length && lines[lines.length - 1] === '') lines.pop();
	if ((lines.pop() ?? '').trim() !== CHOICE_HINT) return null;
	let at = lines.length - 1;
	while (at >= 0 && lines[at] === '') at--;

	const rows: { number: number; cursor: boolean; label: string; indent: string }[] = [];
	for (; at >= 0; at--) {
		const row = CHOICE_ROW.exec(lines[at] ?? '');
		if (!row) break;
		rows.unshift({ number: Number(row[3]), cursor: row[2] === CURSOR, label: row[4] ?? '', indent: row[1] ?? '' });
	}
	if (rows.length < 2 || !rows.every((row, i) => row.number === i + 1)) return null;
	if (rows.some((row) => row.indent !== rows[0]?.indent)) return null;
	const under = rows.filter((row) => row.cursor);
	if (under.length !== 1) return null;

	const text = choiceText(lines, at);
	if (!text) return null;
	const [title, ...body] = text;
	if (!title) return null;
	return {
		kind: 'choice',
		title: [title],
		body,
		options: rows.map((row) => ({ number: row.number, lines: [row.label], ticked: null })),
		cursor: under[0]?.number ?? 0,
	};
}

/**
 * The question and body over a choice's rows, which end at `at`: every
 * line from a rule of `─` above them, empty rows dropped, when the rule
 * comes before two empty rows in a row; else only the lines directly over
 * the rows, up to the first empty row, so nothing of the screen above (a
 * shell's prompt, the banner) is taken for the question. Null when a line
 * there cannot be a dialog's or there are too many.
 */
function choiceText(lines: readonly string[], at: number): string[] | null {
	let top = at;
	while (top >= 0 && lines[top] === '') top--;
	const end = top;
	let rule = -1;
	let blanks = 0;
	for (let i = top; i >= 0 && end - i <= MAX_CHOICE_TEXT * 2; i--) {
		const line = lines[i] ?? '';
		if (line === '') {
			if (++blanks >= 2) break;
			continue;
		}
		blanks = 0;
		if (SETTINGS_RULE.test(line)) return null;
		if (RULE.test(line)) {
			rule = i;
			break;
		}
	}
	let start = rule + 1;
	if (rule < 0) {
		start = end;
		while (start > 0 && (lines[start - 1] ?? '') !== '' && !RULE.test(lines[start - 1] ?? '')) start--;
		if (SETTINGS_RULE.test(lines[start - 1] ?? '')) return null;
	}
	const text: string[] = [];
	for (let i = start; i <= end; i++) {
		const line = lines[i] ?? '';
		if (line === '') continue;
		// A row out of place, the prompt or a settings picker: not one dialog.
		if (CHOICE_ROW.test(line) || line.trimStart().startsWith(CURSOR) || SETTINGS_RULE.test(line)) return null;
		text.push(line.trim());
	}
	return text.length > 0 && text.length <= MAX_CHOICE_TEXT ? text : null;
}

// ------------------------------------------------------------------- helpers

/** A wrapped line of the row whose text starts at `indent`'s width. */
function continues(line: string, indent: string): boolean {
	return line.startsWith(indent) && line.length > indent.length && line.trim() !== '';
}

/** Rows numbered 1, 2, 3, … with none missing. */
function numberedFromOne(rows: readonly RawRow[]): boolean {
	return rows.every((row, i) => row.number === i + 1);
}

/** The number of the one row under the cursor, or null for none or several. */
function onlyCursor(rows: readonly RawRow[]): number | null {
	const under = rows.filter((row) => row.cursor);
	return under.length === 1 ? (under[0]?.number ?? null) : null;
}

/** A hint, possibly wrapped: its first line starts with `start`, and the whole ends with `end`. */
function hintIs(lines: readonly string[], start: string, end: string): boolean {
	const first = lines[0];
	if (first === undefined || !first.startsWith(start)) return false;
	return joinWrapped(lines).endsWith(end);
}

function sameLines(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((line, i) => line === b[i]);
}

// ------------------------------------------------- settings pickers (#169, #170)

/*
 * Claude Code's own settings screens (issues #169, #170): the `/model` and
 * `/effort` pickers, the "Switch model?" confirm, and the prompt with its
 * footer, as 2.1.318 and 2.1.332 draw them (fixtures `*-model-picker*`,
 * `*-effort-picker*`, `*-switch-model`, `*-footer-*`). A picker sits under a
 * rule of `▔` (which may carry `◐ medium · /effort` near its end) and runs to
 * the last line; the prompt sits between two rules of `─`, with the user's
 * own statusline, whatever it shows, and the footer under it. The facts are
 * in `docs/architecture.md`, "Model, effort, permission mode and context".
 */

/** The rule over a picker: `▔` across, maybe with the effort indicator near its end. */
const PICKER_RULE = /^▔{10,}(?: .* ▔)?$/;
/** The tick on the model the session runs now. */
const CURRENT_TICK = ' ✔';
/** The `… +3 models` line under a scrolled list. */
const MORE_MODELS = /^ +… \+\d+ models?$/;
const SWITCH_YES = /^Yes, switch to (.+)$/;

/**
 * How one Claude release draws its pickers: the indent every line of a
 * picker has, and the words of its key hints. A screen is read by one
 * release's layout throughout, never a mix.
 */
interface PickerLayout {
	/** Which release this is, for the reader of this file. */
	release: string;
	/** The title (`Select model`), the rows' marks and the hints start after it. */
	pad: string;
	modelHint: string;
	effortHint: string;
	/** The hint under "Switch model?"'s two rows; null where there is none. */
	switchHint: string | null;
	/** A model row: cursor or scroll mark, number, then the name and, two spaces on, a description. */
	modelRow: RegExp;
	/**
	 * The effort row inside the model picker (`◐ Medium effort (default) ←/→
	 * to adjust`), or, with the cursor on a model that takes none, `○ Effort
	 * not supported for Haiku 4.5` (fixture `herdr-model-picker-no-effort`).
	 */
	effortRow: RegExp;
	switchRow: RegExp;
	/**
	 * 2.1.332's `▸   More models` under the rows, which opens the rest as a
	 * menu of its own; not a model, and nothing the driver moves to. Null
	 * where the list scrolls instead.
	 */
	moreMenu: RegExp | null;
}

function pickerLayout(
	release: string,
	pad: string,
	hints: Pick<PickerLayout, 'modelHint' | 'effortHint' | 'switchHint'>,
	moreMenu: boolean,
): PickerLayout {
	const p = ` {${pad.length}}`;
	return {
		release,
		pad,
		...hints,
		modelRow: new RegExp(`^${p}([❯↑↓ ]) (\\d+)\\.\\s+(\\S.*)$`),
		effortRow: new RegExp(`^${p}\\S+ (?:.*effort.* ←\\/→ to adjust|Effort not supported for .+)$`),
		switchRow: new RegExp(`^${p}([❯ ]) ([12])\\. (\\S.*)$`),
		moreMenu: moreMenu ? new RegExp(`^${p}  ▸ +More models$`) : null,
	};
}

const PICKER_LAYOUTS: readonly PickerLayout[] = [
	pickerLayout(
		'2.1.318',
		'   ',
		{
			modelHint: 'Enter to set as default · s to use this session only · Esc to cancel',
			effortHint: '←/→ to adjust · Enter to confirm · s for this session only · Esc to cancel',
			switchHint: null,
		},
		false,
	),
	pickerLayout(
		'2.1.332',
		'  ',
		{
			modelHint: 's to use this session only · Enter to save · Esc to cancel',
			effortHint: '←/→ to adjust · s to use this session only · Enter to save · Esc to cancel',
			switchHint: 'Enter to confirm · Esc to cancel',
		},
		true,
	),
	// 2.1.337 put `↑/↓ to navigate` before the model picker's hint; the rest is 2.1.332's.
	pickerLayout(
		'2.1.337',
		'  ',
		{
			modelHint: '↑/↓ to navigate · s to use this session only · Enter to save · Esc to cancel',
			effortHint: '←/→ to adjust · s to use this session only · Enter to save · Esc to cancel',
			switchHint: 'Enter to confirm · Esc to cancel',
		},
		true,
	),
	// 2.1.348 writes the keys in lower case; the rest is 2.1.337's.
	pickerLayout(
		'2.1.348',
		'  ',
		{
			modelHint: '↑/↓ to navigate · s to use this session only · enter to save · esc to cancel',
			effortHint: '←/→ to adjust · s to use this session only · enter to save · esc to cancel',
			switchHint: 'enter to confirm · esc to cancel',
		},
		true,
	),
];

/** Whether `line` is one of the layout's: its indent, then a word. */
function padded(layout: PickerLayout, line: string): boolean {
	return line.startsWith(layout.pad) && /\S/.test(line.charAt(layout.pad.length));
}
const SWITCH_NO = 'No, go back';

/**
 * The footer under the prompt, by mode: `⏸ manual mode on`, `⏵⏵ accept edits
 * on (shift+tab to cycle)`, `⏸ plan mode on …`, `⏵⏵ auto mode on …`; what
 * follows the words (`· ← for agents`) is not read. The bypass wording is
 * Claude's for a session started to allow it, not measured here.
 */
const FOOTER_MODES: readonly (readonly [RegExp, string])[] = [
	[/^ {2}⏸ manual mode on(?: |$)/, 'default'],
	[/^ {2}⏵⏵ accept edits on(?: |$)/, 'acceptEdits'],
	[/^ {2}⏸ plan mode on(?: |$)/, 'plan'],
	[/^ {2}⏵⏵ auto mode on(?: |$)/, 'auto'],
	[/^ {2}⏵⏵ bypass permissions on(?: |$)/, 'bypassPermissions'],
];
/** The most lines a statusline draws between the prompt's lower rule and the footer. */
const MAX_STATUS_LINES = 4;
/** A rule of `─` across the screen, as the prompt is framed. */
const PROMPT_RULE = /^─{10,}$/;
/**
 * The prompt's upper rule once the session has a name `/rename` or
 * `--name` gave it: the name near its right end, `──── Mitt navn ─`
 * (measured on 2.1.337, finding `agent-names`). An `ai-title` alone does not
 * draw it.
 */
const PROMPT_TITLED_RULE = /^─{10,} \S.* ─$/;

/** Reads Claude's settings pickers, or the prompt with its footer, off a visible screen. */
export function parseClaudeSettingsScreen(screen: string): SettingsScreen {
	const lines = screen
		.split('\n')
		.map((line) => line.replace(/\s+$/, ''))
		.filter((line) => line !== '');
	for (let i = lines.length - 1; i >= 0; i--) {
		if (!PICKER_RULE.test(lines[i] ?? '')) continue;
		const region = lines.slice(i + 1);
		for (const layout of PICKER_LAYOUTS) {
			const read = parseModelPicker(region, layout) ?? parseEffortPicker(region, layout) ?? parseSwitchModel(region, layout);
			if (read) return read;
		}
		return UNKNOWN_SETTINGS_SCREEN;
	}
	// A dialog Claude asks with (a question, a permission, …) is never the prompt.
	if (parseClaudeScreen(screen).kind !== 'unknown') return UNKNOWN_SETTINGS_SCREEN;
	return parsePrompt(lines) ?? UNKNOWN_SETTINGS_SCREEN;
}

function parseModelPicker(region: string[], layout: PickerLayout): ModelPickerScreen | null {
	if (region[0] !== `${layout.pad}Select model`) return null;
	const MODEL_ROW = layout.modelRow;
	let at = 1;
	while (at < region.length && !MODEL_ROW.test(region[at] ?? '')) {
		if (!padded(layout, region[at] ?? '')) return null;
		at++;
	}
	const rows: PickerRow[] = [];
	const marks: string[] = [];
	let cursor: number | null = null;
	let cursors = 0;
	for (; at < region.length; at++) {
		const line = region[at] ?? '';
		const row = MODEL_ROW.exec(line);
		if (!row) break;
		const text = row[3] ?? '';
		const named = text.split(/ {2,}/)[0] ?? '';
		const current = named.endsWith(CURRENT_TICK);
		const label = current ? named.slice(0, -CURRENT_TICK.length) : named;
		const number = Number(row[2]);
		const previous = rows[rows.length - 1];
		if (!label || (previous && number !== previous.number + 1)) return null;
		if (row[1] === CURSOR) {
			cursor = number;
			cursors++;
		}
		rows.push({ number, label, current });
		marks.push(row[1] ?? ' ');
		// A description wraps under its own column, past the name's.
		const column = line.length - text.length + named.length;
		while (at + 1 < region.length && describes(region[at + 1] ?? '', column, layout)) at++;
	}
	const more = MORE_MODELS.test(region[at] ?? '');
	if (more) at++;
	// Not a model and not a scroll: the rows above are the whole list a pick is made from.
	else if (layout.moreMenu?.test(region[at] ?? '')) at++;
	if (layout.effortRow.test(region[at] ?? '')) at++;
	const hint = region.slice(at);
	if (hint.length === 0 || !hint.every((line) => padded(layout, line)) || joinWrapped(hint) !== layout.modelHint) {
		return null;
	}
	if (rows.length < 2 || cursors !== 1 || cursor === null) return null;
	if (rows.filter((row) => row.current).length > 1) return null;
	// A scrolled list marks the first row shown `↑` and the last `↓`, with
	// `… +N models` under it; a list that does not start at 1 is scrolled too.
	const above = marks[0] === '↑' || (rows[0]?.number ?? 1) > 1;
	const below = marks[marks.length - 1] === '↓' || more;
	return { kind: 'model-picker', rows, cursor, above, below };
}

/** A line of a description wrapped under a model row: indented past the row's name. */
function describes(line: string, column: number, layout: PickerLayout): boolean {
	const indent = line.length - line.trimStart().length;
	return (
		indent > column &&
		!layout.modelRow.test(line) &&
		!MORE_MODELS.test(line) &&
		!(layout.moreMenu?.test(line) ?? false) &&
		!layout.effortRow.test(line)
	);
}

function parseEffortPicker(region: string[], layout: PickerLayout): EffortPickerScreen | null {
	if (region[0] !== `${layout.pad}Effort`) return null;
	if (!/^ +Faster +Smarter$/.test(region[1] ?? '')) return null;
	const slider = region[2] ?? '';
	if (!/^ +─*▲─*$/.test(slider)) return null;
	const mark = slider.indexOf('▲');
	const levels: Level[] = [];
	for (const match of (region[3] ?? '').matchAll(/\S+/g)) {
		const word = match[0];
		if (!/^[a-z]+$/.test(word)) return null;
		levels.push({ word, start: match.index, end: match.index + word.length - 1 });
	}
	if (levels.length < 2) return null;
	// At most one line saying what the level costs, then the hint.
	let at = 4;
	while (at < region.length && !(region[at] ?? '').startsWith(`${layout.pad}←/→`)) at++;
	const hint = region.slice(at);
	if (
		at > 5 ||
		hint.length === 0 ||
		!hint.every((line) => padded(layout, line)) ||
		joinWrapped(hint) !== layout.effortHint
	) {
		return null;
	}
	return { kind: 'effort-picker', levels: levels.map((level) => level.word), selected: levelUnder(levels, mark) };
}

interface Level {
	word: string;
	start: number;
	end: number;
}

/**
 * The level whose word the slider's mark stands over: within the word, or
 * one column beside it. Two candidates, or none, is no level.
 */
function levelUnder(levels: readonly Level[], mark: number): string | null {
	const near = levels.filter((level) => mark >= level.start - 1 && mark <= level.end + 1);
	return near.length === 1 ? (near[0]?.word ?? null) : null;
}

function parseSwitchModel(region: string[], layout: PickerLayout): SwitchModelScreen | null {
	if (region[0] !== `${layout.pad}Switch model?`) return null;
	const SWITCH_ROW = layout.switchRow;
	const body: string[] = [];
	let at = 1;
	while (at < region.length && !SWITCH_ROW.test(region[at] ?? '')) {
		const line = region[at++] ?? '';
		if (!padded(layout, line)) return null;
		body.push(line.trim());
	}
	const one = SWITCH_ROW.exec(region[at] ?? '');
	const two = SWITCH_ROW.exec(region[at + 1] ?? '');
	if (!one || !two || one[2] !== '1' || two[2] !== '2') return null;
	// The rows end the screen, or the release's hint does.
	const hint = region.slice(at + 2);
	if (layout.switchHint === null ? hint.length !== 0 : !hint.every((line) => padded(layout, line)) || joinWrapped(hint) !== layout.switchHint) {
		return null;
	}
	const yes = one[3] ?? '';
	const no = two[3] ?? '';
	const target = SWITCH_YES.exec(yes)?.[1] ?? '';
	if (!target || no !== SWITCH_NO || body.length === 0) return null;
	// The body names the model the yes row names.
	if (!joinWrapped(body).includes(`Switching to ${target} `)) return null;
	const onYes = one[1] === CURSOR;
	if (onYes === (two[1] === CURSOR)) return null;
	return { kind: 'switch-model', title: 'Switch model?', body, target, yes, no, cursor: onYes ? 'yes' : 'no' };
}

function parsePrompt(lines: string[]): PromptScreen | null {
	// The prompt's lower rule, with at most the statusline between it and the footer.
	let bottom = -1;
	for (let i = lines.length - 2; i >= Math.max(0, lines.length - 2 - MAX_STATUS_LINES); i--) {
		if (PROMPT_RULE.test(lines[i] ?? '')) {
			bottom = i;
			break;
		}
	}
	if (bottom < 0) return null;
	let top = -1;
	for (let i = bottom - 1; i >= 0; i--) {
		if (PROMPT_RULE.test(lines[i] ?? '') || PROMPT_TITLED_RULE.test(lines[i] ?? '')) {
			top = i;
			break;
		}
	}
	if (top < 0 || !(lines[top + 1] ?? '').startsWith(CURSOR)) return null;
	const footer = lines[lines.length - 1] ?? '';
	const mode = FOOTER_MODES.find(([pattern]) => pattern.test(footer))?.[1] ?? null;
	const { input, inputText } = promptInput(lines.slice(top + 1, bottom));
	return { kind: 'prompt', mode, input, inputText, last: lastEcho(lines.slice(0, top)) };
}

/**
 * Claude's suggestion in an empty input, drawn dim after the prompt glyph:
 * `Try "how does <filepath> work?"`, `Try "edit <filepath> to..."`.
 */
const PLACEHOLDER = /^Try "[^"]*"$/;

/**
 * What the input between the prompt's rules holds, from its lines with their
 * trailing blanks (the no-break space after `❯` among them) trimmed: `❯`
 * alone is empty; one line `❯\u00a0Try "…"` is Claude's suggestion; anything
 * else, a second line included, is a draft. On a text read a draft typed to
 * read exactly like a suggestion is taken for one; where the runtime reads
 * styles the driver checks it is drawn dim ({@link placeholderStyled}).
 */
function promptInput(box: readonly string[]): Pick<PromptScreen, 'input' | 'inputText'> {
	const first = box[0] ?? '';
	const text = [first.slice(CURSOR.length).replace(/^\s+/, ''), ...box.slice(1)].join('\n');
	if (box.length === 1 && text === '') return { input: 'empty', inputText: '' };
	if (box.length === 1 && first.startsWith(`${CURSOR}\u00a0`) && PLACEHOLDER.test(text)) {
		return { input: 'placeholder', inputText: text };
	}
	return { input: 'draft', inputText: text };
}

/** An SGR sequence at the start of a string, and anywhere in one. */
// eslint-disable-next-line no-control-regex -- an escape sequence is the point
const SGR_AT_START = /^\u001b\[([0-9;]*)m/;
// eslint-disable-next-line no-control-regex -- an escape sequence is the point
const SGR_ANYWHERE = /\u001b\[[0-9;]*m/g;

/**
 * Whether `placeholder` is drawn dim after the prompt glyph on a styled
 * (ANSI) read, as Claude draws its suggestion, and not plain, as typed text
 * is: true or false, or null when no input line shows that text. Measured on
 * 2.1.318 and herdr 0.9.5 (`pane.read format: ansi`): the suggestion is
 * `❯\u00a0ESC[0mESC[2mTry "…"ESC[0m`, the same words typed are
 * `❯\u00a0Try "…"`.
 */
export function placeholderStyled(styled: string, placeholder: string): boolean | null {
	for (const raw of styled.split('\n')) {
		const line = raw.replace(/\r$/, '');
		if (!line.startsWith(`${CURSOR}\u00a0`)) continue;
		let rest = line.slice(CURSOR.length + 1);
		let dim = false;
		for (let match = SGR_AT_START.exec(rest); match; match = SGR_AT_START.exec(rest)) {
			const params = (match[1] ?? '').split(';');
			if (params.includes('2')) dim = true;
			else if (params.some((param) => param === '' || param === '0' || param === '22')) dim = false;
			rest = rest.slice(match[0].length);
		}
		if (rest.replace(SGR_ANYWHERE, '').replace(/\s+$/, '') !== placeholder) continue;
		return dim;
	}
	return null;
}

/**
 * The newest echoed prompt in the history (`❯ /model`) and the `⎿` lines
 * under it, wrapped lines joined.
 */
function lastEcho(history: string[]): PromptScreen['last'] {
	for (let i = history.length - 1; i >= 0; i--) {
		const line = history[i] ?? '';
		if (!line.startsWith(`${CURSOR} `)) continue;
		const out: string[] = [];
		let at = i + 1;
		// 2.1.318 draws two spaces after the `⎿`, 2.1.332 a space and a no-break space.
		const first = /^ {2}⎿ [ \u00a0](\S.*)$/.exec(history[at] ?? '');
		if (first) {
			out.push(first[1] ?? '');
			at++;
			while (/^ {5}\S/.test(history[at] ?? '')) out.push((history[at++] ?? '').trim());
		}
		return { echo: line.slice(2).trim(), result: out.length ? commandResult(out.join(' ')) : null };
	}
	return null;
}

/** What `/model` or `/effort` printed, in Claude 2.1.318's words; backticks, where drawn, dropped. */
export function commandResult(text: string): CommandResult {
	const plain = text.replace(/`/g, '').trim();
	const model = /^Set model to (.+?) (for this session only|and saved as your default for new sessions)\b/.exec(plain);
	if (model) {
		return { kind: 'model', label: model[1] ?? '', scope: model[2] === 'for this session only' ? 'session' : 'default' };
	}
	const effort = /^Set effort level to ([a-z]+) \((this session only|saved as your default for new sessions)\)/.exec(plain);
	if (effort) {
		return { kind: 'effort', level: effort[1] ?? '', scope: effort[2] === 'this session only' ? 'session' : 'default' };
	}
	const kept = /^Kept model as (.+)$/.exec(plain);
	if (kept) return { kind: 'kept', label: kept[1] ?? '' };
	if (plain === 'Cancelled') return { kind: 'cancelled' };
	return { kind: 'other', text: plain };
}

/** A model's name as the picker shows it (`Sonnet 5.5`): its family, and its version as numbers. */
function modelName(label: string): { family: string; version: number[] } | null {
	const match = /^([A-Za-z]+) (\d+(?:\.\d+)*)$/.exec(label.trim());
	if (!match) return null;
	return { family: (match[1] ?? '').toLowerCase(), version: (match[2] ?? '').split('.').map(Number) };
}

function newer(a: readonly number[], b: readonly number[]): boolean {
	for (let i = 0; i < Math.max(a.length, b.length); i++) {
		const diff = (a[i] ?? 0) - (b[i] ?? 0);
		if (diff !== 0) return diff > 0;
	}
	return false;
}

/**
 * The effort Claude names right above the prompt for a while after a start or
 * a model change (`◐ medium · /effort`, 2.1.348): there also where the banner
 * leaves out an effort that is the model's own default.
 */
const EFFORT_NOTE = /^\s*\S ([a-z]+) · \/effort$/;

function effortNote(screen: string): string | null {
	const lines = screen.split('\n').map((line) => line.trimEnd());
	for (let i = lines.length - 1; i >= 0; i--) {
		const effort = EFFORT_NOTE.exec(lines[i] ?? '')?.[1];
		if (effort) return effort;
	}
	return null;
}

/**
 * What a fresh session's screen says it runs with: the banner's version,
 * model and effort (or the effort named above the prompt), and the footer's
 * mode (the default mode when the prompt shows none). Null when the screen
 * shows neither the banner nor the prompt.
 */
export function claudeScreenStart(screen: string): SessionInfo | null {
	const banner = parseClaudeBanner(screen);
	const shown = parseClaudeSettingsScreen(screen);
	const info: SessionInfo = {};
	if (banner?.version) info.agentVersion = banner.version;
	if (banner?.model) info.model = banner.model;
	const effort = banner?.effort ?? (shown.kind === 'prompt' ? effortNote(screen) : null);
	if (effort) info.effort = effort;
	if (shown.kind === 'prompt') info.permissionMode = shown.mode ?? 'default';
	return Object.keys(info).length > 0 ? info : null;
}

/**
 * Claude's settings screens, for the settings driver
 * (`../../native/screenSettings.ts`). A model choice is a family alias
 * (`sonnet`), which Claude takes as that family's newest model, so its row is
 * the one named `<Family> <version>` with the highest version on screen:
 * never "Default (recommended)", and never a row by its place.
 */
export const CLAUDE_SCREEN_SETTINGS: ScreenSettingsReader = {
	parse: parseClaudeSettingsScreen,
	modelCommand: '/model',
	effortCommand: '/effort',
	modelRow(choice, rows) {
		let best: { row: PickerRow; version: number[] } | null = null;
		for (const row of rows) {
			const name = modelName(row.label);
			if (!name || name.family !== choice.value.toLowerCase()) continue;
			if (!best || newer(name.version, best.version)) best = { row, version: name.version };
		}
		return best?.row ?? null;
	},
	isModel: (choice, label) => modelName(label)?.family === choice.value.toLowerCase(),
	placeholderStyled,
	sameMode(a, b) {
		const plain = (mode: string): string => (mode === 'manual' ? 'default' : mode);
		return plain(a) === plain(b);
	},
	// Measured on 2.1.318: manual, accept edits, plan, auto, and round again.
	// `dontAsk` is not on it; `bypassPermissions` only for a session started to allow it.
	cycleModes: ['default', 'acceptEdits', 'plan', 'auto'],
	startInfo: claudeScreenStart,
};
