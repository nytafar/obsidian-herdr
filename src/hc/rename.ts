/**
 * Renaming an agent whose own TUI runs in an hc terminal: Claude Code, or
 * Codex outside managed mode (finding `agent-names`, Lasse's answers of
 * 2026-12-07). Both take `/rename <name>` as a local command: no model turn,
 * the session's name set, the terminal title following within a second
 * (measured on Claude Code 2.1.337 and Codex 0.174.0, hc 0.1.23).
 *
 * Gjetr types it only into an input it has seen to be empty: the agent idle
 * or done, and its input holding nothing but the agent's own suggestion on
 * a fresh read of the screen. Anything else, or a screen it cannot read, and
 * nothing is typed: the caller tells the user to run `/rename` in the
 * terminal. `terminal.send` carries `if: idle` when the agent said idle, so
 * a turn that starts in between refuses the send; hc's own wait for a
 * person's unfinished draft stands behind that.
 *
 * No Node and no Obsidian: it runs on a phone too (ADR-0012).
 */

import type { Requester } from '../actions';
import { cleanSessionName, renameCommand, renameInTerminal, RENAME_WHILE_WORKING, sessionNameFromTitle } from '../agentName';
import { codexComposerInput } from '../agents/codex/composer';
import { parseClaudeSettingsScreen } from '../agents/claude/screenDialog';
import { stripTitleSpinner } from '../herdr/scope';
import { HcError } from './connection';
import { agentKindOf, LABEL_SEEN, parseTerminal, seenTurn, type HcTerminal } from './model';
import { describeHcError } from './wire';

/** How long the title is watched for the new name after the command went. */
export const RENAME_CONFIRM_MS = 3_000;
const RENAME_POLL_MS = 250;

export type TuiRename =
	/** Typed; `confirmed` once the title showed the name within {@link RENAME_CONFIRM_MS}. */
	| { ok: true; confirmed: boolean }
	| { ok: false; reason: string };

export interface TuiRenameClock {
	sleep(ms: number): Promise<void>;
	now(): number;
}

/** Whether the TUI's input holds nothing a command typed now would be sent after. */
export function tuiInputClear(agent: string, screen: string): boolean {
	if (agent === 'claude') {
		const shown = parseClaudeSettingsScreen(screen);
		return shown.kind === 'prompt' && (shown.input === 'empty' || shown.input === 'placeholder');
	}
	if (agent === 'codex') {
		const input = codexComposerInput(screen);
		return input === 'empty' || input === 'placeholder';
	}
	return false;
}

async function terminalNow(send: Requester, address: string): Promise<HcTerminal | null> {
	return parseTerminal(await send<unknown>('terminal.get', { terminal: address }));
}

/** Types `/rename <name>` into a Claude or Codex TUI whose input is seen to be empty, or says why it did not. */
export async function renameTui(send: Requester, address: string, name: string, clock: TuiRenameClock): Promise<TuiRename> {
	const clean = cleanSessionName(name);
	if (!clean) return { ok: false, reason: 'a name needs at least one letter' };
	let before: HcTerminal | null;
	let screen: string;
	try {
		before = await terminalNow(send, address);
		if (!before || before.state === 'finished') return { ok: false, reason: 'the agent is no longer running' };
		const agent = agentKindOf(before);
		if (agent !== 'claude' && agent !== 'codex') return { ok: false, reason: 'Gjetr renames only Claude and Codex agents' };
		const state = before.status?.state;
		if (state === 'working') return { ok: false, reason: RENAME_WHILE_WORKING };
		if (state !== 'idle' && state !== 'done') return { ok: false, reason: renameInTerminal(clean) };
		const read = await send<{ text?: unknown } | null>('terminal.read', { terminal: address, lines: 0 });
		if (typeof read?.text !== 'string') return { ok: false, reason: renameInTerminal(clean) };
		screen = read.text;
		if (!tuiInputClear(agent, screen)) return { ok: false, reason: renameInTerminal(clean) };
		await send('terminal.send', { terminal: address, text: renameCommand(clean), ...(state === 'idle' ? { if: 'idle' } : {}) });
	} catch (error) {
		if (error instanceof HcError && (error.kind === 'status_mismatch' || error.kind === 'blocked')) {
			return { ok: false, reason: RENAME_WHILE_WORKING };
		}
		return { ok: false, reason: describeHcError(error) };
	}
	const agent = agentKindOf(before) ?? '';
	const deadline = clock.now() + RENAME_CONFIRM_MS;
	while (clock.now() < deadline) {
		await clock.sleep(RENAME_POLL_MS);
		let after: HcTerminal | null;
		try {
			after = await terminalNow(send, address);
		} catch {
			continue;
		}
		if (!after) break;
		if (sessionNameFromTitle(agent, stripTitleSpinner(after.title)) !== clean) continue;
		await keepSeen(send, before, after);
		return { ok: true, confirmed: true };
	}
	return { ok: true, confirmed: false };
}

/**
 * Claude Code counts the command as a turn of its own (hc's `turn` went 0 to 1
 * for `/rename`, measured), which would light the row as done and unseen. A
 * turn the user had seen before the rename stays seen after it.
 */
async function keepSeen(send: Requester, before: HcTerminal, after: HcTerminal): Promise<void> {
	const seen = seenTurn(before.labels);
	if (seen === null || seen < before.turn || after.turn <= before.turn) return;
	await send('terminal.label', { terminal: after.address, labels: { [LABEL_SEEN]: String(after.turn) } }).catch(() => undefined);
}
