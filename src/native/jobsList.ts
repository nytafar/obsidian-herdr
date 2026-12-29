/**
 * The agent's subagents and background commands at work, over the prompt box
 * (`./backgroundJobs.ts`): one line that says how many, opened to a row for
 * each with what it is doing now. A row opens the job: a subagent's
 * transcript, a command's output.
 *
 * It says when each started and never how long ago, so nothing is redrawn
 * while nothing happens.
 */

import { Modal, setIcon, type App } from 'obsidian';
import { jobsSummary, type BackgroundJob, type CommandOutput } from './backgroundJobs';
import type { ToolEntry } from './conversation';
import { subagentActivity } from './toolCalls';
import { turnTime } from './turnTime';

/** What the list reads of a job's call, and what a tap does. */
export interface JobsListOptions {
	/** The call a job is known by, or null when the conversation does not hold it. */
	call(callId: string): ToolEntry | null;
	vaultPath: string;
	open(job: BackgroundJob): void;
}

/** One row as it reads: what it is, what it does now, and since when. */
export interface JobRow {
	job: BackgroundJob;
	/** What the job did last (a subagent) or the command that runs; '' when neither is known. */
	activity: string;
	/** "4 calls", or ''. */
	calls: string;
	/** When it started, "22:31", or ''. */
	since: string;
}

/** The rows of `jobs`, subagents first, each kind in the order it started. Pure. */
export function jobRows(jobs: readonly BackgroundJob[], options: Pick<JobsListOptions, 'call' | 'vaultPath'>, now: number, locale?: string): JobRow[] {
	const order = (job: BackgroundJob): string => `${job.kind === 'agent' ? 0 : 1}${job.startedAt ?? ''}`;
	return [...jobs]
		.sort((a, b) => order(a).localeCompare(order(b)))
		.map((job) => {
			const call = job.callId ? options.call(job.callId) : null;
			const progress = call?.subagent;
			const command = typeof call?.input.command === 'string' ? (call.input.command.trim().split('\n')[0] ?? '') : '';
			const time = turnTime(job.startedAt, now, locale);
			return {
				job,
				activity: job.kind === 'agent' ? (progress ? subagentActivity(progress, options.vaultPath) : '') : command,
				calls: progress?.calls ? (progress.calls === 1 ? '1 call' : `${progress.calls} calls`) : '',
				since: time?.label ?? '',
			};
		});
}

/** The line and its rows. */
export class JobsList {
	private readonly el: HTMLDetailsElement;
	private readonly summaryEl: HTMLElement;
	private readonly bodyEl: HTMLElement;
	/** What was last drawn, so an unchanged list draws nothing. */
	private drawn = '[]';
	/** The row the focus is on, which keeps it across a redraw. */
	private focused: string | null = null;

	constructor(
		root: HTMLElement,
		private readonly options: JobsListOptions,
	) {
		this.el = root.createEl('details', { cls: ['herdr-native-jobs', 'herdr-native-sizer', 'herdr-is-hidden'] });
		this.summaryEl = this.el.createEl('summary', { cls: 'herdr-native-plan-summary' });
		this.bodyEl = this.el.createDiv({ cls: ['herdr-native-plan-body', 'herdr-native-jobs-body'] });
	}

	/** Shows `jobs`, or hides the line for none. */
	update(jobs: readonly BackgroundJob[]): void {
		const rows = jobRows(jobs, this.options, Date.now());
		const drawn = JSON.stringify(rows);
		if (drawn === this.drawn) return;
		this.drawn = drawn;
		this.el.toggleClass('herdr-is-hidden', rows.length === 0);
		this.summaryEl.empty();
		const focused = this.focused;
		this.bodyEl.empty();
		this.focused = null;
		if (rows.length === 0) {
			// The next ones start folded, as these did.
			this.el.open = false;
			return;
		}
		const summary = jobsSummary(jobs);
		const only = rows.length === 1 ? rows[0]?.job.title : undefined;
		this.summaryEl.setAttr('aria-label', ['Running', summary, only].filter(Boolean).join(', '));
		const lineEl = this.summaryEl.createSpan({ cls: 'herdr-native-plan-line' });
		const part = (cls: string, text: string): void => void lineEl.createSpan({ cls, text });
		const separator = (): void => void lineEl.createSpan({ cls: 'herdr-native-plan-separator', text: '·', attr: { 'aria-hidden': 'true' } });
		part('herdr-native-plan-title', 'Running');
		separator();
		part('herdr-native-plan-progress', summary);
		if (only) {
			separator();
			part('herdr-native-plan-current', only);
		}
		for (const row of rows) this.row(row, focused);
	}

	private row({ job, activity, calls, since }: JobRow, focused: string | null): void {
		const kind = job.kind === 'agent' ? 'Subagent' : 'Command';
		// One whose call is not held has nothing to open: a line of text, not a button.
		const el = job.callId
			? this.bodyEl.createEl('button', { cls: ['herdr-native-job', 'herdr-is-openable'], attr: { type: 'button' } })
			: this.bodyEl.createDiv({ cls: 'herdr-native-job' });
		el.setAttr('aria-label', [kind, job.title, activity, calls, since && `since ${since}`].filter(Boolean).join(', '));
		setIcon(el.createSpan({ cls: 'herdr-native-job-icon', attr: { 'aria-hidden': 'true' } }), job.kind === 'agent' ? 'bot' : 'terminal');
		const text = el.createSpan({ cls: 'herdr-native-job-text' });
		text.createSpan({ cls: 'herdr-native-job-title', text: job.title || kind });
		const line = text.createSpan({ cls: 'herdr-native-job-line' });
		line.createSpan({ cls: 'herdr-native-job-activity', text: activity });
		line.createSpan({ cls: 'herdr-native-job-facts', text: [calls, since].filter(Boolean).join(' · ') });
		if (!job.callId) return;
		el.addEventListener('click', () => this.options.open(job));
		el.addEventListener('focus', () => (this.focused = job.id));
		el.addEventListener('blur', () => {
			if (this.focused === job.id) this.focused = null;
		});
		if (focused === job.id) el.focus({ preventScroll: true });
	}
}

/** What a background command has printed, newest last, following it while it runs. */
export class CommandOutputModal extends Modal {
	private stop: (() => void) | null = null;

	constructor(
		app: App,
		private readonly title: string,
		private readonly command: string,
		private readonly output: CommandOutput,
	) {
		super(app);
	}

	onOpen(): void {
		this.modalEl.addClass('herdr-subagent-modal');
		this.setTitle(this.title);
		const statusEl = this.contentEl.createDiv({ cls: 'herdr-subagent-status' });
		if (this.command) this.contentEl.createEl('pre', { cls: 'herdr-job-command', text: this.command });
		const textEl = this.contentEl.createEl('pre', { cls: 'herdr-job-output', attr: { tabindex: '0', 'aria-label': 'Output' } });
		let drawn: string | null = null;
		const draw = (): void => {
			const { text, running, problem } = this.output;
			statusEl.setText(problem ?? (running ? 'Running…' : 'Ended'));
			statusEl.toggleClass('is-live', running && !problem);
			const shown = text || (problem ? '' : 'Nothing printed yet.');
			textEl.toggleClass('herdr-is-empty', !text);
			if (shown === drawn) return;
			const atEnd = drawn === null || textEl.scrollHeight - textEl.scrollTop - textEl.clientHeight <= 24;
			drawn = shown;
			textEl.setText(shown);
			if (atEnd) textEl.scrollTop = textEl.scrollHeight;
		};
		const off = this.output.on(draw);
		this.stop = () => {
			off();
			this.output.release();
		};
		draw();
	}

	onClose(): void {
		this.stop?.();
		this.stop = null;
		this.contentEl.empty();
	}
}
