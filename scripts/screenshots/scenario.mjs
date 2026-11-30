/**
 * What the screenshot run shows: the demo vault's space, its agents (each a
 * short Claude Code session in a vault folder, free to read, run and edit
 * there as it would be for a user, since the vault is a copy) and the state each
 * must reach before the shots. The shots themselves are in `./shots.mjs`.
 *
 * The demo vault, "tindved", lives outside the repo, in the vault docs root
 * (`docs/agents/domain.md`), under `demo-vault/`. Its notes are what these
 * prompts read; change both together.
 */

/** The space, named like the vault so Gjetr scopes to it with no setting. */
export const SPACE = 'tindved';

/**
 * Tabs in the order the list groups them. Every agent's terminal is named
 * after it, and these names are the run's own: it starts only these and
 * removes only terminals it started (CLAUDE.md, "herdr on this machine").
 */
export const TABS = ['ethnobotany', 'food forest', 'water', 'upkeep'];

/**
 * `state` is what the agent must reach before the shots: `done` (finished,
 * unseen), `idle` (finished and marked seen), `blocked` (waiting on its
 * question) or `working` (given more work right before each list shot).
 */
export const AGENTS = [
	{
		name: 'guild-check',
		tab: 'ethnobotany',
		folder: 'wiki/guilds',
		model: 'opus',
		state: 'done',
		prompt:
			'Check medicinal-understory-guild.md row by row. For each plant, test the traditional use against our ' +
			'reading notes in inputs/sources and the tradition notes in wiki, and the site needs against the three ' +
			'sensor digests in inputs/sensor-digests. Answer with one table: plant, claimed use, source check, site fit ' +
			'(with the reading), verdict (holds, check or wrong). Then two lines on what to fix first.',
	},
	{
		name: 'elder-lineage',
		tab: 'ethnobotany',
		folder: 'wiki',
		model: 'sonnet',
		state: 'working',
		prompt:
			'Trace elder through the whole vault: each tradition that uses it, what for, which note says so, and ' +
			'whether a source note backs it. Read every note that mentions elder before you answer.',
		/** Sent before each shot that shows the list, so the row reads Working. */
		more:
			'Now do the same for yarrow, then for nettle: read every note that mentions each again, and give one ' +
			'table per plant.',
	},
	{
		name: 'understory-trial',
		tab: 'food forest',
		folder: 'efforts/understory-guilds-2027',
		model: 'opus',
		state: 'blocked',
		prompt:
			'Read trial-plan.md and the notes it links. Before you plan anything, ask me with the AskUserQuestion ' +
			'tool which guild to trial first on the north terrace: one option per candidate guild, each with a ' +
			'one-line trade-off from the notes. Ask nothing else.',
	},
	{
		name: 'buckthorn-draft',
		tab: 'food forest',
		folder: 'registry/plants',
		model: 'sonnet',
		state: 'done',
		prompt:
			'Draft the missing "Growing it with others" section of sea-buckthorn.md: which guild partners help it and ' +
			'why, 80 to 120 words, with [[wikilinks]] to the partner plants and to the notes that back each claim ' +
			'(interview-maren.md has most of it). Show the draft as a quote block, then two short follow-up ' +
			'suggestions.',
	},
	{
		name: 'swale-audit',
		tab: 'water',
		folder: 'efforts/water-season-2027',
		model: 'sonnet',
		state: 'idle',
		prompt:
			'Compare swale-2-plan.md with the weir gauge and soil readings in the sensor digests: is swale 2 holding ' +
			'water the way the plan expects? Five bullet points at most.',
	},
	{
		name: 'vault-lint',
		tab: 'upkeep',
		folder: '',
		model: 'sonnet',
		state: 'done',
		prompt:
			'Lint this vault: broken wikilinks, notes no other note links to, and properties that differ from their ' +
			'siblings of the same kind. Report as a short list grouped by problem, most useful fix first.',
	},
	{
		name: 'week-digest',
		tab: 'upkeep',
		folder: 'inputs/sensor-digests',
		model: 'sonnet',
		state: 'done',
		prompt:
			'Summarise 2026-w48.md for the crew in three lines: what changed since 2026-w47 and what needs a human ' +
			'this week.',
	},
];

/**
 * Whether a saved run can bring this agent back with `claude --resume` instead
 * of a new session: only one that has finished. A blocked one must ask its
 * question live (a resumed session does not show a pending question again),
 * and a working one must be working.
 */
export function resumable(agent) {
	return agent.state === 'done' || agent.state === 'idle';
}

/**
 * Claude Code's flags for an agent: a new session with the id the run chose,
 * the prompt last, or `resume` an earlier one as it ended, with no prompt.
 */
export function claudeArgs(agent, vault, { session, resume }) {
	return [
		...(resume ? ['--resume', session] : ['--session-id', session]),
		'--model',
		agent.model,
		'--effort',
		'medium',
		'--add-dir',
		vault,
		// No status line: the user's own may show their usage, and the terminal shot shows it.
		'--settings',
		JSON.stringify({ statusLine: { type: 'command', command: 'true' } }),
		...(resume ? [] : ['--', agent.prompt]),
	];
}
