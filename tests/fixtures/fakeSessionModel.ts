/**
 * A pane's session model as the waiting card and its screen request read it,
 * set by hand, and the transcript line a scripted Claude's result becomes.
 */

import { emptyTranscript, type TranscriptState } from '../../src/agents/claude/transcript';
import type { AgentStatus } from '../../src/herdr/types.gen';
import type { ToolEntry, Turn } from '../../src/native/conversation';
import type { BlockKind, SessionChange, SessionModelView } from '../../src/native/sessionModel';
import type { SimDialog, SimResult } from './fakeClaudeScreen';

/** The folder the scripted dialogs are about. */
export const CWD = '/tmp/oh-test-sim';

export class FakeModel implements SessionModelView {
	state: TranscriptState = emptyTranscript();
	path: string | null = '/transcript.jsonl';
	loaded = true;
	agentSession = 'session-1';
	agentStatus: AgentStatus = 'idle';
	blockKind: BlockKind | null = null;
	plan: string | null = null;
	connected = true;
	private readonly listeners = new Set<(change: SessionChange) => void>();

	claimBlock(): boolean {
		return true;
	}

	on(listener: (change: SessionChange) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	setStatus(status: AgentStatus, blockKind: BlockKind | null = null): void {
		this.agentStatus = status;
		this.blockKind = status === 'blocked' ? blockKind : null;
		this.emit();
	}

	/** Claude got past the trust prompt: the runtime names its session. */
	start(): void {
		this.agentSession = 'session-2';
		this.emit();
	}

	/** A transcript line landed. */
	add(entry: ToolEntry): void {
		const turns = this.state.turns;
		const last = turns[turns.length - 1];
		const next: Turn = last
			? { ...last, entries: [...last.entries, entry] }
			: { id: 'u1', prompt: 'go', entries: [entry], headings: [] };
		this.state = { ...this.state, turns: [...turns.slice(0, -1), next] };
		this.emit();
	}

	private emit(): void {
		for (const listener of [...this.listeners]) listener({ changedTurnIds: [], reset: false });
	}
}

/** What the transcript writes for a result the fake screen sent: the call and its result together. */
export function entryFor(result: SimResult, dialogs: Map<string, SimDialog>): ToolEntry {
	const dialog = dialogs.get(result.id);
	const text = result.receipt.kind === 'result' ? result.receipt.text : '';
	const base = { kind: 'tool' as const, id: result.id, result: text, notification: null, report: null };
	const status = result.receipt.kind === 'result' && result.receipt.isError ? 'error' : 'done';
	if (dialog?.kind === 'question') {
		return { ...base, name: 'AskUserQuestion', input: { questions: dialog.questions }, status };
	}
	if (dialog?.kind === 'permission') {
		const input = dialog.tool === 'Bash' ? { command: dialog.subject } : { file_path: `${CWD}/${dialog.subject}` };
		return { ...base, name: dialog.tool, input, status };
	}
	return { ...base, name: 'ExitPlanMode', input: { plan: 'x' }, status };
}
