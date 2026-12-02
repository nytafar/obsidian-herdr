/**
 * Read aloud's button (#206): play, which becomes pause while reading and
 * resume while paused; stop beside it while a reading lasts; and a thin bar
 * under them showing how far the reading is. Hidden when no read-aloud
 * profile can be used, or the source has nothing to read.
 *
 * Its listeners are on `component`, so they go when the row is drawn again.
 * Shared by both halves.
 */

import { setIcon, setTooltip, type Component } from 'obsidian';
import type { ReadAloud, ReadAloudStatus } from './controller';
import type { ReadAloudSource } from './source';

const LOOK: Record<ReadAloudStatus, { icon: string; label: string }> = {
	idle: { icon: 'play', label: 'Read aloud' },
	loading: { icon: 'pause', label: 'Pause reading' },
	playing: { icon: 'pause', label: 'Pause reading' },
	paused: { icon: 'play', label: 'Resume reading' },
};

/** The CSS variable the bar's width reads. */
export const PROGRESS_VARIABLE = '--herdr-read-aloud-progress';

export interface ReadAloudButton {
	el: HTMLElement;
	/** Shows what is true now: offered or not, the status, the progress. */
	refresh(): void;
}

export function readAloudButton(
	parent: HTMLElement,
	component: Component,
	reader: ReadAloud,
	source: ReadAloudSource,
): ReadAloudButton {
	const el = parent.createSpan({ cls: 'herdr-read-aloud' });
	const play = el.createEl('button', { cls: ['herdr-read-aloud-play', 'clickable-icon'], attr: { type: 'button' } });
	const stop = el.createEl('button', { cls: ['herdr-read-aloud-stop', 'clickable-icon'], attr: { type: 'button' } });
	setIcon(stop, 'square');
	setTooltip(stop, 'Stop reading');
	stop.setAttr('aria-label', 'Stop reading');
	el.createDiv({ cls: 'herdr-read-aloud-progress' }).createDiv({ cls: 'herdr-read-aloud-bar' });

	let shown: { hidden: boolean; status: ReadAloudStatus; percent: number } | null = null;
	const refresh = (): void => {
		const hidden = !reader.available() || !source.markdown().trim();
		const status = reader.status(source.key);
		const percent = Math.round(reader.progress(source.key) * 1000) / 10;
		if (shown && shown.hidden === hidden && shown.status === status && shown.percent === percent) return;
		if (!shown || shown.hidden !== hidden) el.toggleClass('herdr-is-hidden', hidden);
		if (!shown || shown.status !== status) {
			const look = LOOK[status];
			setIcon(play, look.icon);
			setTooltip(play, look.label);
			play.setAttr('aria-label', look.label);
			el.toggleClass('is-active', status !== 'idle');
			el.toggleClass('is-loading', status === 'loading');
		}
		if (!shown || shown.percent !== percent) el.setCssProps({ [PROGRESS_VARIABLE]: `${percent}%` });
		shown = { hidden, status, percent };
	};

	component.registerDomEvent(play, 'click', () => {
		reader.toggle(source);
		refresh();
	});
	component.registerDomEvent(stop, 'click', () => {
		if (reader.status(source.key) !== 'idle') reader.stop();
		refresh();
	});
	component.register(reader.onChange(refresh));
	component.register(reader.mount(source.key));
	refresh();
	return { el, refresh };
}
