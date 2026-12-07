/**
 * Codex's vocabulary (spec 0.12.0, §6.1, §9.1): what the views need to show
 * a managed Codex agent's thread, whose content comes over the App Server
 * (`src/codex/threadConversation.ts`), not from a transcript.
 *
 * Its name, its tool table and its permission presets; no screen to answer
 * on. Its `/` list is not here either: the thread's skills come from the
 * agent's own App Server (`../../codex/slashCommands.ts`, read by the managed
 * agent), so the vocabulary carries no commands of its own. The models and
 * each model's efforts are not here:
 * the agent's own App Server lists them (`model/list`), so the session bar
 * takes them from the managed sender (`../../hc/managedSenders.ts`). It is deliberately not an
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
import type { ModeLabel, SettingQuestion } from '../../native/sessionSettings';

/** The item types the thread reducer names its tool entries by, as the agent calls them. */
export const CODEX_TOOL_NAMES = {
	command: 'commandExecution',
	fileChange: 'fileChange',
	mcp: 'mcpToolCall',
	webSearch: 'webSearch',
	/** Not an item: the turn's plan, kept as one to-do list per turn (§11.4). */
	plan: 'plan',
} as const;

/** What a row calls each of them (spec 0.12.0, §11.2); an unknown item keeps its type. */
const TOOL_LABELS: Readonly<Record<string, string>> = {
	[CODEX_TOOL_NAMES.command.toLowerCase()]: 'Command',
	[CODEX_TOOL_NAMES.fileChange.toLowerCase()]: 'Edit',
	[CODEX_TOOL_NAMES.mcp.toLowerCase()]: 'MCP tool',
	[CODEX_TOOL_NAMES.webSearch.toLowerCase()]: 'Web search',
	[CODEX_TOOL_NAMES.plan.toLowerCase()]: 'Plan',
};

const TOOL_KINDS: Readonly<Record<string, ToolKind>> = {
	[CODEX_TOOL_NAMES.command.toLowerCase()]: 'bash',
	[CODEX_TOOL_NAMES.fileChange.toLowerCase()]: 'edit',
	[CODEX_TOOL_NAMES.webSearch.toLowerCase()]: 'websearch',
	[CODEX_TOOL_NAMES.mcp.toLowerCase()]: 'other',
	[CODEX_TOOL_NAMES.plan.toLowerCase()]: 'todo',
};

/**
 * A permission preset as Codex's own `/permissions` offers it (parity
 * recordings, 0.172.0 and 0.174.0): what picking it there makes the thread
 * run with, which is what the session bar sends and how it knows the preset
 * again. The sandbox is set by the named permissions profile, as the TUI
 * sets it.
 */
export interface CodexModePreset {
	/** The mode's word, for the bar. */
	mode: string;
	label: ModeLabel;
	approvalPolicy: string;
	approvalsReviewer: string;
	/** The permissions profile that sets the sandbox. */
	permissions: string;
	/** The sandbox type the profile makes, as the thread's settings say it. */
	sandbox: string;
	/** Asked before it is sent, in Codex's own words, as its TUI asks. */
	confirm?: SettingQuestion;
}

/** The presets, in the order Codex's `/permissions` lists them. */
export const CODEX_MODES: readonly CodexModePreset[] = [
	{
		mode: 'ask',
		label: { label: 'Ask for approval', short: 'Ask' },
		approvalPolicy: 'on-request',
		approvalsReviewer: 'user',
		permissions: ':workspace',
		sandbox: 'workspaceWrite',
	},
	{
		mode: 'auto-review',
		label: { label: 'Approve for me', short: 'Auto' },
		approvalPolicy: 'on-request',
		approvalsReviewer: 'auto_review',
		permissions: ':workspace',
		sandbox: 'workspaceWrite',
	},
	{
		mode: 'full-access',
		label: { label: 'Full access', short: 'Full' },
		approvalPolicy: 'never',
		approvalsReviewer: 'user',
		permissions: ':danger-full-access',
		sandbox: 'dangerFullAccess',
		confirm: {
			title: 'Enable full access?',
			body: 'Exercise caution when enabling full access. This significantly increases the risk of data loss, leaks, or unexpected behavior.',
			confirm: 'Yes, continue anyway',
			cancel: 'Cancel',
		},
	},
	{
		mode: 'read-only',
		label: { label: 'Read only', short: 'Read' },
		approvalPolicy: 'on-request',
		approvalsReviewer: 'user',
		permissions: ':read-only',
		sandbox: 'readOnly',
	},
];

/** What a thread's settings say of its permissions: the policy, the reviewer and the sandbox type. */
export interface CodexPermissions {
	approvalPolicy: string | null;
	approvalsReviewer: string | null;
	sandbox: string | null;
}

const APPROVAL_WORDS: Readonly<Record<string, string>> = {
	untrusted: 'Ask for untrusted',
	'on-request': 'Ask on request',
	'on-failure': 'Ask on failure',
	never: 'Never ask',
};

const SANDBOX_WORDS: Readonly<Record<string, string>> = {
	readOnly: 'read only',
	workspaceWrite: 'workspace write',
	dangerFullAccess: 'full access',
	externalSandbox: 'external sandbox',
};

/** `auto_review` under its legacy name too (the schema's `ApprovalsReviewer`). */
function reviewerOf(reviewer: string | null): string | null {
	return reviewer === 'guardian_subagent' ? 'auto_review' : reviewer;
}

/**
 * The mode a thread's settings are: a preset's word when they are exactly
 * one, else the settings in words ("Ask on request, full access"), which the
 * bar shows as they are and checks nothing for. Undefined when the settings
 * say nothing.
 */
export function codexMode(settings: CodexPermissions | null): string | undefined {
	if (!settings || (settings.approvalPolicy === null && settings.sandbox === null)) return undefined;
	const reviewer = reviewerOf(settings.approvalsReviewer) ?? 'user';
	const preset = CODEX_MODES.find(
		(mode) =>
			mode.approvalPolicy === settings.approvalPolicy && mode.approvalsReviewer === reviewer && mode.sandbox === settings.sandbox,
	);
	if (preset) return preset.mode;
	const approval = settings.approvalPolicy === null ? 'Custom approvals' : (APPROVAL_WORDS[settings.approvalPolicy] ?? settings.approvalPolicy);
	const parts = [approval];
	if (settings.sandbox !== null) parts.push(SANDBOX_WORDS[settings.sandbox] ?? settings.sandbox);
	if (reviewer === 'auto_review') parts.push('auto review');
	return parts.join(', ');
}

/** The preset for a mode word, or null. */
export function codexPreset(mode: string): CodexModePreset | null {
	return CODEX_MODES.find((preset) => preset.mode === mode) ?? null;
}

export const CODEX_VOCABULARY: AgentVocabulary = {
	agent: 'codex',
	name: 'Codex',
	// A Codex request carries what it asks; nothing is read off a dangling call.
	pendingCall: () => null,
	toolKinds: TOOL_KINDS,
	toolLabels: TOOL_LABELS,
	commands: {
		builtin: () => [],
		local: () => ({ catalog: () => [] }),
	},
	// Each model's own, from `model/list`, by the managed sender.
	efforts: [],
	modes: CODEX_MODES.map((preset) => preset.mode),
	modeLabels: Object.fromEntries(CODEX_MODES.map((preset) => [preset.mode, preset.label])),
};
