/**
 * A dialog the runtime itself is waiting on, and the answers the waiting card
 * can give it (ADR-0007).
 *
 * herdr and herdr-core only say that an agent is blocked, and the card can do
 * no more than describe the block and send the user to the terminal
 * (`./waitingCard.ts`). A runtime that owns the dialog — the `claude` kind,
 * whose permission prompts arrive as `can_use_tool` control requests on the
 * process's stdout — reports the request itself, with what it asks, and takes
 * a {@link WaitingAnswer} back through its {@link WaitingResponder}. The kind
 * turns the answer into its own wire format; the view never builds one.
 *
 * Kind-neutral and pure: no Obsidian, no process.
 */

/** One option of an `AskUserQuestion` question. */
export interface PendingQuestionOption {
	label: string;
	description: string;
}

/** One question of an `AskUserQuestion` call, as Claude asked it. */
export interface PendingQuestion {
	/** The question text, which is also the key its answer is sent under. */
	question: string;
	/** A short tag Claude gives the question; empty for none. */
	header: string;
	options: PendingQuestionOption[];
	/** Whether more than one option may be chosen. */
	multiSelect: boolean;
}

/**
 * The questions of an `AskUserQuestion` call's input, as Claude asked them:
 * what the `claude` kind's request carries and what a herdr or herdr-core
 * card reads off a dangling call. Entries that are not a question with text
 * are skipped, and options without a label too.
 */
export function questionsFromInput(input: Readonly<Record<string, unknown>>): PendingQuestion[] {
	const list = Array.isArray(input.questions) ? (input.questions as unknown[]) : [];
	const questions: PendingQuestion[] = [];
	for (const entry of list) {
		const question = recordOf(entry);
		if (!question || typeof question.question !== 'string') continue;
		const options = (Array.isArray(question.options) ? (question.options as unknown[]) : [])
			.map(recordOf)
			.filter((option): option is Record<string, unknown> => option !== null && typeof option.label === 'string')
			.map((option) => ({ label: textOf(option.label), description: textOf(option.description) }));
		questions.push({
			question: question.question,
			header: textOf(question.header),
			options,
			multiSelect: question.multiSelect === true,
		});
	}
	return questions;
}

function recordOf(value: unknown): Record<string, unknown> | null {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function textOf(value: unknown): string {
	return typeof value === 'string' ? value : '';
}

/**
 * What a "remember this" choice would grant, in words, for the card to say
 * before it is pressed.
 */
export interface PendingGrant {
	/** One line per permission update, e.g. `allow Bash(touch two.txt)`. */
	lines: string[];
}

/** The project-wide grant: what is written, to which file, and how far it reaches. */
export interface PendingProjectGrant extends PendingGrant {
	/** The settings file the grant is written to, absolute: the one the runtime itself writes. */
	file: string;
	/** The folder that file belongs to. */
	root: string;
	/**
	 * `repository`: the rule applies to every agent in the git repository at
	 * `root`, its worktrees included, not just the agent's own folder.
	 * `folder`: only to agents started in `root` itself.
	 */
	scope: 'repository' | 'folder';
}

/** The line under "Always allow in this project": the file, the rule, and its reach. */
export function projectGrantText(grant: PendingProjectGrant): string {
	const reach =
		grant.scope === 'repository'
			? `It applies to the whole project at ${grant.root}, every agent in it and its worktrees, not just this folder.`
			: 'It applies to agents started in this folder.';
	return `Writes ${grant.file}: ${grant.lines.join('; ')}. ${reach}`;
}

/** A request the runtime is waiting on. */
export interface PendingRequest {
	/** The runtime's own id for the request; what an answer is sent under. */
	id: string;
	/** Which card answers it. */
	kind: 'permission' | 'question' | 'plan';
	/** The tool asking, as the runtime names it. */
	toolName: string;
	/** The `tool_use` this request is about; empty when the runtime gave none. */
	toolUseId: string;
	/** The tool's input, exactly as the runtime sent it. Never written to. */
	input: Readonly<Record<string, unknown>>;
	/** Why the runtime is asking, when it says (a path outside the cwd). Empty for none. */
	reason: string;
	/** The questions, for a `question` request; empty for every other kind. */
	questions: PendingQuestion[];
	/** The plan, for a `plan` request; empty for every other kind. */
	plan: string;
	/** "Allow for this session", or null when the runtime suggested no such grant. */
	session: PendingGrant | null;
	/** "Always allow in this project", or null when the runtime suggested none. */
	project: PendingProjectGrant | null;
	/**
	 * The agent is stopping, and the request is denied with it: the card says
	 * so and takes no answer. Absent or false otherwise.
	 */
	stopping?: boolean;
	/**
	 * Where a request an agent's App Server holds stands, by the evidence
	 * rules of spec 0.12.0 (§9.3, §10.4, §11.3): managed Codex. Absent for
	 * every other request, whose card answers as before.
	 */
	managed?: ManagedRequestCard;
}

/** A managed agent's request as its card draws it (spec 0.12.0, §10.4, §11.3). */
export interface ManagedRequestCard {
	/**
	 * The card's state: `open` delivered on the open connection, `sent` an
	 * answer is on its way, `uncertain` one went and nothing confirmed it,
	 * `carried` known from a connection that ended.
	 */
	state: 'open' | 'sent' | 'uncertain' | 'carried';
	/** A carried request the thread says it still waits on: answer in the terminal. */
	waiting: boolean;
	/** Delivered again after an answer that is not confirmed (§21.2): "Codex is still asking". */
	stillAsking: boolean;
	/** The answers the card offers now; none when it offers no buttons. */
	answers: ('allow' | 'deny' | 'allow-session')[];
	/** Whether the view can answer this kind of request at all. */
	supported: boolean;
	/** What an unsupported request asks for, in plain words, when known; null otherwise. */
	asking: string | null;
}

/** What the user chose on the card. */
export type WaitingAnswer =
	| { type: 'allow' }
	| { type: 'allow-session' }
	| { type: 'allow-project' }
	| { type: 'deny' }
	/**
	 * Answers keyed by question text. Each is an option's label as Claude wrote
	 * it, the user's own typed words (the dialog's "Other", #141), or, for a
	 * multiple choice, the labels and then the typed words joined with ", ". A
	 * kind with a responder delivers the text as it is; the `claude` kind's
	 * `can_use_tool` answer does (measured on Claude Code 2.1.318).
	 */
	| { type: 'answer'; answers: Record<string, string> }
	| { type: 'dismiss' }
	| { type: 'approve-plan' }
	| { type: 'reject-plan'; feedback: string };

/** How a card's answer reaches the runtime that asked. */
export interface WaitingResponder {
	/** Sends the answer to request `requestId` of the pane's agent. Rejects with a readable message. */
	respond(paneId: string, requestId: string, answer: WaitingAnswer): Promise<void>;
}
