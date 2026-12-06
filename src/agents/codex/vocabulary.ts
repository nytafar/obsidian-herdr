/**
 * Codex's vocabulary (spec 0.12.0, §6.1, §9.1): what the views need to show
 * a managed Codex agent's thread, whose content comes over the App Server
 * (`src/codex/threadConversation.ts`), not from a transcript.
 *
 * Its name and its tool table, and empty lists: no `/` list, no pickers
 * (they come later, §17), no screen to answer on. It is deliberately not an
 * `AgentFormat` and not in `FORMATS` (`../format.ts`): that list is the
 * agents whose transcripts the native view reads, and
 * `offersNativeView(kind, 'codex')` stays false. A Codex pane gets the
 * native view only through a verified managed binding on that very pane
 * (§6.1, "the gate per pane").
 *
 * The tool names are the thread reducer's: each item type is the tool name
 * of the entry it becomes, and `toolKindOf` looks it up lower-cased.
 */

import type { AgentVocabulary } from '../format';
import type { ToolKind } from '../../native/conversation';

/** The item types the thread reducer names its tool entries by, as the agent calls them. */
export const CODEX_TOOL_NAMES = {
	command: 'commandExecution',
	fileChange: 'fileChange',
	mcp: 'mcpToolCall',
	webSearch: 'webSearch',
} as const;

const TOOL_KINDS: Readonly<Record<string, ToolKind>> = {
	[CODEX_TOOL_NAMES.command.toLowerCase()]: 'bash',
	[CODEX_TOOL_NAMES.fileChange.toLowerCase()]: 'edit',
	[CODEX_TOOL_NAMES.webSearch.toLowerCase()]: 'websearch',
	[CODEX_TOOL_NAMES.mcp.toLowerCase()]: 'other',
};

export const CODEX_VOCABULARY: AgentVocabulary = {
	agent: 'codex',
	name: 'Codex',
	// A Codex request carries what it asks; nothing is read off a dangling call.
	pendingCall: () => null,
	toolKinds: TOOL_KINDS,
	commands: {
		builtin: () => [],
		local: () => ({ catalog: () => [] }),
	},
	efforts: [],
	modes: [],
};
