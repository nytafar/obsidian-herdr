/**
 * The header at the top of the transcript (Lasse, 2026-11-29): what Claude
 * Code's TUI shows when a session opens, the mascot beside three lines, the
 * agent and its version, the model and effort, and the working folder with
 * its branch. Read from the session info (`SessionInfo.agentVersion`, `cwd`,
 * `gitBranch`, `model`, `effort`), so it follows a `/model` or a resume with a
 * newer Claude Code like the session bar does.
 *
 * First in the transcript's sizer, created before the earlier-turns bar and
 * any turn, so it stays above both: turns are appended and removed one by one,
 * never by emptying the sizer.
 */

import type { SessionInfo } from './conversation';
import { modelText } from './sessionSettings';

/** Claude Code's mascot as its TUI draws it, in block characters. */
const CLAUDE_MASCOT = [' ▐▛███▜▌', '▝▜█████▛▘', '  ▘▘ ▝▝'].join('\n');

export interface HeaderLines {
	/** "Claude Code", or the format's name for another agent. */
	title: string;
	/** "v2.1.332", or '' when no line said. */
	version: string;
	/** "Opus 5.5 · high", or '' before any reply named a model. */
	model: string;
	/** The working folder, the home folder as `~`. */
	folder: string;
	/** The folder's git branch, or ''. */
	branch: string;
	/** Whether the agent's mascot goes beside the lines. */
	mascot: boolean;
}

/** A host path with its home folder as `~` (`/home/x`, `/Users/x`, `/root`). */
export function homeShortened(path: string): string {
	return path.replace(/^(?:\/home\/[^/]+|\/Users\/[^/]+|\/root)(?=\/|$)/, '~');
}

/**
 * What the header says, or null while the session has said nothing it would
 * show (no version and no folder yet). Pure, for the tests.
 */
export function headerLines(info: SessionInfo, agent: string | undefined, name: string | undefined): HeaderLines | null {
	if (!info.agentVersion && !info.cwd) return null;
	const claude = agent === 'claude';
	const model = info.model ? modelText(info.model).full : '';
	return {
		title: claude ? 'Claude Code' : name ?? '',
		version: info.agentVersion ? `v${info.agentVersion}` : '',
		model: model && info.effort ? `${model} · ${info.effort}` : model,
		folder: info.cwd ? homeShortened(info.cwd) : '',
		branch: info.gitBranch ?? '',
		mascot: claude,
	};
}

/** The header element, drawn once and then only its words changed. */
export class SessionHeader {
	private readonly el: HTMLElement;
	private readonly mascotEl: HTMLElement;
	private readonly titleEl: HTMLElement;
	private readonly versionEl: HTMLElement;
	private readonly modelEl: HTMLElement;
	private readonly folderEl: HTMLElement;
	private readonly branchEl: HTMLElement;
	private shown = '';

	constructor(parentEl: HTMLElement) {
		this.el = parentEl.createDiv({ cls: ['herdr-native-session-header', 'herdr-is-hidden'] });
		this.mascotEl = this.el.createEl('pre', {
			cls: 'herdr-native-session-header-mascot',
			attr: { 'aria-hidden': 'true' },
		});
		const lines = this.el.createDiv({ cls: 'herdr-native-session-header-lines' });
		const first = lines.createDiv({ cls: 'herdr-native-session-header-line' });
		this.titleEl = first.createSpan({ cls: 'herdr-native-session-header-title' });
		this.versionEl = first.createSpan({ cls: 'herdr-native-session-header-muted' });
		this.modelEl = lines.createDiv({ cls: ['herdr-native-session-header-line', 'herdr-native-session-header-muted'] });
		const third = lines.createDiv({ cls: ['herdr-native-session-header-line', 'herdr-native-session-header-muted'] });
		this.folderEl = third.createSpan({ cls: 'herdr-native-session-header-folder' });
		this.branchEl = third.createSpan({ cls: 'herdr-native-session-header-branch' });
	}

	/** Brings the header in line with the session; touches the DOM only when its words change. */
	update(info: SessionInfo, agent: string | undefined, name: string | undefined): void {
		const lines = headerLines(info, agent, name);
		const key = lines ? JSON.stringify(lines) : '';
		if (key === this.shown) return;
		this.shown = key;
		this.el.toggleClass('herdr-is-hidden', !lines);
		if (!lines) return;
		this.mascotEl.setText(lines.mascot ? CLAUDE_MASCOT : '');
		this.mascotEl.toggleClass('herdr-is-hidden', !lines.mascot);
		this.titleEl.setText(lines.title);
		this.versionEl.setText(lines.version ? ` ${lines.version}` : '');
		this.modelEl.setText(lines.model);
		this.modelEl.toggleClass('herdr-is-hidden', !lines.model);
		this.folderEl.setText(lines.folder);
		this.branchEl.setText(lines.branch ? ` · ${lines.branch}` : '');
	}
}
