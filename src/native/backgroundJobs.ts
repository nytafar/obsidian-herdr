/**
 * What an agent left running after its own turn, or beside it: subagents and
 * background commands. The runtime names them by id and title (herdr-core's
 * child records); the conversation knows each by the call that started it.
 * This joins the two. Pure.
 */

import type { ToolEntry, Turn } from './conversation';

/** One subagent or command at work. */
export interface BackgroundJob {
	/** The runtime's id for it: Claude's agent id or background task id. */
	id: string;
	kind: 'agent' | 'command';
	/** What the agent called it. */
	title: string;
	/** The newest call that started or resumed it, while the conversation holds one: what it is opened by. */
	callId?: string;
	/** When that call was made (ISO). */
	startedAt?: string;
}

/** What a background command has printed, followed while it is open. */
export interface CommandOutput {
	readonly text: string;
	readonly running: boolean;
	/** Why there is nothing to show, or null. */
	readonly problem: string | null;
	on(listener: () => void): () => void;
	release(): void;
}

const AGENT_CALL = /^(agent|task)$/i;
const SEND_MESSAGE = /^sendmessage$/i;
/** How the answer to a call names what it left running (measured 2026-12-29, 2.1.348). */
const NAMED = /\bagentId:\s*([\w-]+)|"resumedAgentId":\s*"([\w-]+)"|^Command running in background with ID:\s*([\w-]+)/;
/** Claude's agent ids; its background tasks' are shorter. */
const AGENT_ID = /^a[0-9a-f]{16}$/;

/** The id of the work a call left running, or '' for a call that names none. */
export function jobIdOf(call: ToolEntry): string {
	if (call.notification?.taskId) return call.notification.taskId;
	const named = NAMED.exec(call.result ?? '');
	return named?.[1] ?? named?.[2] ?? named?.[3] ?? '';
}

/** Every call of `turns` that started or resumed the job `id`, newest first. */
export function jobCalls(turns: readonly Turn[], id: string): ToolEntry[] {
	const calls: ToolEntry[] = [];
	for (let t = turns.length - 1; t >= 0; t--) {
		const entries = turns[t]?.entries ?? [];
		for (let e = entries.length - 1; e >= 0; e--) {
			const entry = entries[e];
			if (entry?.kind === 'tool' && jobIdOf(entry) === id) calls.push(entry);
		}
	}
	return calls;
}

/** A subagent the agent itself waits for: its call names no id until it is answered, only what it is for. */
function waitedFor(turns: readonly Turn[], title: string): ToolEntry | undefined {
	return turns[turns.length - 1]?.entries.find(
		(entry): entry is ToolEntry =>
			entry.kind === 'tool' && entry.status === 'pending' && AGENT_CALL.test(entry.name.trim()) && entry.input.description === title,
	);
}

/** The runtime's running work, each with the call it is known by in `turns`. */
export function backgroundJobs(running: readonly { id: string; title: string }[], turns: readonly Turn[]): BackgroundJob[] {
	return running.map(({ id, title }) => {
		const call = jobCalls(turns, id)[0] ?? waitedFor(turns, title);
		const name = call?.name.trim() ?? '';
		const agent = call ? AGENT_CALL.test(name) || SEND_MESSAGE.test(name) : AGENT_ID.test(id);
		return {
			id,
			kind: agent ? 'agent' : 'command',
			title,
			...(call ? { callId: call.id } : {}),
			...(call?.startTs ? { startedAt: call.startTs } : {}),
		};
	});
}

/** The list's one line: "1 subagent, 2 commands". */
export function jobsSummary(jobs: readonly BackgroundJob[]): string {
	const agents = jobs.filter((job) => job.kind === 'agent').length;
	const commands = jobs.length - agents;
	return [
		agents ? `${agents} ${agents === 1 ? 'subagent' : 'subagents'}` : '',
		commands ? `${commands} ${commands === 1 ? 'command' : 'commands'}` : '',
	]
		.filter(Boolean)
		.join(', ');
}
