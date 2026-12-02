/**
 * Dictation into notes (#204): a mic in each note's header, "Dictate here"
 * in the editor's menu on desktop, and the prompt box's recording bar at
 * the bottom of the note's tab. One take at a time across Obsidian.
 *
 * What is here is cheap and eager; everything that touches CodeMirror is
 * `./noteEditor.ts`, reached through a `require` on the first take, as
 * `src/mobile/lazyTerminal.ts` reaches the terminal. Both halves install
 * this (`./install.ts`), so it imports no Node.
 *
 * - **The mic** is `ItemView.addAction` on every loaded Markdown view,
 *   added on `layout-change` to those that lack one; deferred tabs are
 *   skipped. Hidden in reading view (CSS on the leaf's `data-mode`), and,
 *   by one class on each window's `body`, while no usable voice profile is
 *   active or "Show the mic in notes" is off. Red while recording, grey
 *   while the microphone starts; a right click or long press opens the
 *   profile menu. Mics in other tabs are disabled while a take runs.
 * - **One voice input** serves every note: one take at a time, so its bar
 *   moves to the tab the take is in, and its live text is that take's
 *   widget ({@link NoteTake}).
 * - **Leaving:** focus moving elsewhere, reading view and source mode change
 *   nothing. The tab opening another note, or closing, stops the take as
 *   Stop would; its text lands in the note it started in, through
 *   `Vault.process`, with a notice. The bar stays in the tab, or, when the
 *   tab closed, moves to the note tab in front or the next one that opens.
 *   The app going to the background on a phone holds the take, as in the
 *   prompt box. Unloading the plugin cancels the take and removes the
 *   widget, the bar and every mic.
 */

import { MarkdownView, Notice, Platform, TFile, type App, type Plugin, type WorkspaceLeaf } from 'obsidian';
import { clearTimer, setTimer, type HostTimer } from '../hostTimers';
import { bindLongPress, type LongPressTimers } from '../mobile/longPress';
import type { NoteSelectionMode } from './noteLanding';
import type { NoteTake } from './noteEditor';
import type { EditorView } from '@codemirror/view';
import type { LiveText } from './pendingSpan';
import type { VoiceService, VoiceSurface } from './service';
import { VoiceInput } from './voiceInput';

type NoteEditorModule = typeof import('./noteEditor');
type LandingModule = typeof import('./noteLanding');

let editorModule: NoteEditorModule | null = null;

/** The editor side, evaluated on the first take. */
function noteEditor(): NoteEditorModule {
	// eslint-disable-next-line @typescript-eslint/no-require-imports -- the lazy, synchronous load described above
	editorModule ??= require('./noteEditor') as NoteEditorModule;
	return editorModule;
}

function noteLanding(): LandingModule {
	// eslint-disable-next-line @typescript-eslint/no-require-imports -- the lazy, synchronous load described above
	return require('./noteLanding') as LandingModule;
}

/** On a `body`: the note mics are hidden (no usable profile, or the setting off). */
export const NOTE_MIC_OFF_CLASS = 'herdr-note-mic-off';

/** The CodeMirror view inside Obsidian's editor; not in its typings. */
interface EditorWithView {
	cm?: EditorView;
}

const PRESS_TIMERS: LongPressTimers = {
	set: (callback, ms) => setTimer(callback, ms) as unknown as number,
	clear: (handle) => clearTimer(handle as unknown as HostTimer),
	now: () => Date.now(),
};

/** A mic in one view's header, and what unbinds its long press. */
interface HeaderMic {
	el: HTMLElement;
	unbind: () => void;
}

/**
 * The voice input's live text: whichever note take runs now. Landing or
 * removing it lets the take go.
 */
class CurrentTake implements LiveText {
	constructor(
		private readonly current: () => NoteTake | null,
		private readonly clear: () => void,
	) {}

	get active(): boolean {
		return this.current()?.active ?? false;
	}

	show(text: string): void {
		this.current()?.show(text);
	}

	finish(text: string, raw?: string): void {
		const take = this.current();
		this.clear();
		take?.finish(text, raw);
	}

	remove(): void {
		const take = this.current();
		this.clear();
		take?.remove();
	}
}

/** What a test hands in instead of Obsidian's editor and the lazy `require`s. */
export interface NoteDictationSeams {
	/** The CodeMirror view of a note's editor. */
	editorOf?: (view: MarkdownView) => EditorView | null;
	editorModule?: () => NoteEditorModule;
	landingModule?: () => LandingModule;
}

export class NoteDictation {
	private input: VoiceInput | null = null;
	/** The take's place and live text, from its start until it lands or is removed. */
	private take: NoteTake | null = null;
	/** The tab the take started in, and the note. */
	private takeView: MarkdownView | null = null;
	private takeFile: TFile | null = null;
	/** The editor let go: the take stops as soon as it records. */
	private stopWhenRecording = false;
	private readonly mics = new Map<MarkdownView, HeaderMic>();
	private readonly docs = new Set<Document>();
	private readonly surface: VoiceSurface;

	constructor(
		private readonly plugin: Plugin,
		private readonly voice: VoiceService,
		private readonly seams: NoteDictationSeams = {},
	) {
		this.surface = {
			toggle: () => this.toggleActive(),
			cancel: () => this.input?.controller.cancel(),
			busy: () => this.input?.controller.busy ?? false,
			focusRoot: () => null,
		};
	}

	private get app(): App {
		return this.plugin.app;
	}

	install(): void {
		const plugin = this.plugin;
		const workspace = this.app.workspace;
		plugin.register(this.voice.addSurface(this.surface));
		plugin.register(this.voice.onChange(() => this.refresh()));
		plugin.register(this.voice.onSlot(() => this.renderMics()));
		plugin.register(() => this.dispose());
		if (typeof document !== 'undefined') this.docs.add(document);
		workspace.onLayoutReady(() => {
			this.addMics();
			this.refresh();
			plugin.registerEvent(workspace.on('layout-change', () => this.layoutChanged()));
			plugin.registerEvent(
				workspace.on('window-open', (_win, win) => {
					this.docs.add(win.document);
					this.refresh();
				}),
			);
			plugin.registerEvent(
				workspace.on('window-close', (_win, win) => {
					this.docs.delete(win.document);
				}),
			);
		});
		if (!Platform.isMobile) {
			plugin.registerEvent(
				workspace.on('editor-menu', (menu, _editor, info) => {
					if (!(info instanceof MarkdownView) || info.getMode() !== 'source') return;
					if (this.voice.usable() === null || this.voice.holder !== null) return;
					menu.addItem((item) =>
						item
							.setTitle('Dictate here')
							.setIcon('mic')
							.onClick(() => this.toggleIn(info)),
					);
				}),
			);
		}
	}

	/** The take running now, if any. */
	get currentTake(): NoteTake | null {
		return this.take;
	}

	/** The voice input, once a take has made it. */
	get voiceInputIfMade(): VoiceInput | null {
		return this.input;
	}

	/** The surface the dictation command falls back to: the active note. */
	get commandSurface(): VoiceSurface {
		return this.surface;
	}

	/** What the selection setting says on this device. */
	private selectionMode(): NoteSelectionMode {
		return this.voice.noteSelection();
	}

	/** The voice input, made on the first take. */
	private voiceInput(): VoiceInput {
		if (this.input) return this.input;
		const input = new VoiceInput({
			voice: () => this.voice,
			host: { live: new CurrentTake(() => this.take, () => (this.take = null)) },
			stopLabel: 'Stop and put the text in the note',
			// Once the tab shows another note, the bar names the one the take lands in.
			label: () => (this.take?.detached && this.takeFile ? `Into ${this.takeFile.basename}` : ''),
			destination: () => ({ kind: 'note', title: this.takeFile?.basename ?? '', before: this.take?.before() ?? '' }),
		});
		input.bind(typeof document === 'undefined' ? null : document);
		input.controller.subscribe((state) => {
			if (this.stopWhenRecording && state.phase === 'recording') {
				this.stopWhenRecording = false;
				void input.controller.stop('insert');
			}
			if (!input.controller.busy) this.stopWhenRecording = false;
			this.renderMics();
		});
		this.input = input;
		return input;
	}

	/** The command, with no take running anywhere: start in the active note in editing view. */
	toggleActive(): void {
		if (this.input?.controller.busy) {
			this.input.toggle();
			return;
		}
		const view = this.app.workspace.getActiveViewOfType(MarkdownView);
		if (!view || view.getMode() !== 'source') {
			new Notice('Open a note in editing view to dictate into it.');
			return;
		}
		this.toggleIn(view);
	}

	/** The mic of `view`, or "Dictate here" in it: start there, or stop this take. */
	toggleIn(view: MarkdownView): void {
		const input = this.voiceInput();
		if (input.controller.busy) {
			// Only the take's own mic, or the command, stops it.
			if (view === this.takeView) input.toggle();
			return;
		}
		if (this.voice.heldElsewhere(input) || view.getMode() !== 'source') return;
		const cm = this.seams.editorOf ? this.seams.editorOf(view) : ((view.editor as unknown as EditorWithView).cm ?? null);
		const file = view.file;
		if (!cm || !file) return;
		input.controller.dismiss();
		this.take?.remove();
		// The bar first: drawing it idle takes any live text away.
		this.takeView = view;
		this.takeFile = file;
		input.mountBar(view.containerEl);
		input.bar?.addClass('herdr-note-voice-bar');
		const { NoteTake } = (this.seams.editorModule ?? noteEditor)();
		this.take = new NoteTake(cm, this.selectionMode(), {
			left: () => this.editorLetGo(),
			landInFile: (remembered, place, text) => void this.landInFile(file, remembered, place, text),
		});
		input.toggle();
		// Not started (no profile, or the slot taken meanwhile): take the marker away.
		if (!input.controller.busy && this.take) {
			const take = this.take;
			this.take = null;
			take.remove();
		}
	}

	/** The tab opened another note or closed: the take stops as Stop would, and lands in its note. */
	private editorLetGo(): void {
		const input = this.input;
		if (!input) return;
		const { phase } = input.controller.state;
		if (phase === 'recording') void input.controller.stop('insert');
		else if (phase === 'starting') this.stopWhenRecording = true;
		this.layoutChanged();
	}

	/** The text of a take whose editor let go, into its note through the vault. */
	private async landInFile(file: TFile, remembered: string, place: import('./noteLanding').NotePlace, text: string): Promise<void> {
		const name = file.basename;
		const current = this.app.vault.getAbstractFileByPath(file.path);
		if (!(current instanceof TFile) || current !== file) {
			await this.offerLost(name, text);
			return;
		}
		try {
			const { landInFile } = (this.seams.landingModule ?? noteLanding)();
			await this.app.vault.process(file, (data) => landInFile(data, remembered, place, text));
			new Notice(`Dictation added to ${name}.`);
		} catch (error) {
			await this.offerLost(name, text, error instanceof Error ? error.message : String(error));
		}
	}

	/** The note is gone: the words go to the clipboard, and the notice holds them too. */
	private async offerLost(name: string, text: string, reason = 'the note is gone'): Promise<void> {
		let copied = false;
		try {
			await navigator.clipboard.writeText(text);
			copied = true;
		} catch {
			copied = false;
		}
		const where = copied ? ' It is on the clipboard.' : '';
		new Notice(`Dictation for ${name} was not added (${reason}).${where}\n\n${text}`, 0);
	}

	/** A tab opened, closed or changed: new mics, and the bar to a tab that still shows. */
	private layoutChanged(): void {
		this.addMics();
		const input = this.input;
		const bar = input?.bar;
		if (!input || !bar) return;
		const takeLeafOpen = this.takeView !== null && this.markdownLeaves().some((leaf) => leaf.view === this.takeView);
		if (takeLeafOpen || !input.active) return;
		// The take's tab closed: the bar goes to the note in front, or waits for one.
		const front = this.app.workspace.getActiveViewOfType(MarkdownView) ?? this.loadedViews()[0] ?? null;
		this.takeView = front;
		if (front) {
			input.mountBar(front.containerEl);
		} else {
			bar.detach();
		}
		this.renderMics();
	}

	private markdownLeaves(): WorkspaceLeaf[] {
		return this.app.workspace.getLeavesOfType('markdown');
	}

	/** The Markdown views that are loaded: deferred tabs are left as they are. */
	private loadedViews(): MarkdownView[] {
		const views: MarkdownView[] = [];
		for (const leaf of this.markdownLeaves()) {
			if (leaf.isDeferred) continue;
			if (leaf.view instanceof MarkdownView) views.push(leaf.view);
		}
		return views;
	}

	private addMics(): void {
		const views = this.loadedViews();
		for (const [view, mic] of this.mics) {
			if (views.includes(view)) continue;
			mic.unbind();
			mic.el.remove();
			this.mics.delete(view);
		}
		for (const view of views) {
			if (this.mics.has(view)) continue;
			const el = view.addAction('mic', 'Start dictation', () => this.toggleIn(view));
			el.addClass('herdr-note-mic');
			// The profile switcher on a right click or long press, bound on the
			// actions row so the click a long press ends with never reaches the mic.
			const unbind = el.parentElement
				? bindLongPress(el.parentElement, {
						selector: '.herdr-note-mic',
						timers: PRESS_TIMERS,
						onLongPress: (_target, at) => this.voiceInput().openSwitcher(at),
					})
				: () => undefined;
			this.mics.set(view, { el, unbind });
		}
		this.renderMics();
	}

	/** The profiles or the setting changed: the body class, then the mics. */
	private refresh(): void {
		const off = !this.voice.noteMic() || (this.voice.usable() === null && !(this.input?.controller.busy ?? false));
		for (const doc of this.docs) doc.body?.toggleClass(NOTE_MIC_OFF_CLASS, off);
		this.renderMics();
	}

	private renderMics(): void {
		const input = this.input;
		const state = input?.controller.state;
		const elsewhere = input ? this.voice.heldElsewhere(input) : this.voice.holder !== null;
		const busy = input?.controller.busy ?? false;
		for (const [view, { el }] of this.mics) {
			const mine = busy && view === this.takeView;
			const recording = mine && state?.phase === 'recording';
			const starting = mine && state?.phase === 'starting';
			el.toggleClass('herdr-is-recording', recording);
			el.toggleClass('herdr-is-starting', starting);
			const disabled = elsewhere || (busy && !mine);
			el.toggleClass('herdr-is-disabled', disabled);
			el.setAttr('aria-disabled', disabled ? 'true' : 'false');
			el.setAttr('aria-pressed', recording || starting ? 'true' : 'false');
			el.setAttr(
				'aria-label',
				starting ? 'Starting the microphone, press to cancel' : recording ? 'Stop and put the text in the note' : 'Start dictation',
			);
		}
	}

	private dispose(): void {
		this.input?.destroy();
		this.input = null;
		this.take?.remove();
		this.take = null;
		for (const { el, unbind } of this.mics.values()) {
			unbind();
			el.remove();
		}
		this.mics.clear();
		for (const doc of this.docs) doc.body?.removeClass(NOTE_MIC_OFF_CLASS);
		this.docs.clear();
		this.takeView = null;
		this.takeFile = null;
	}
}

/** Dictation into notes on a plugin half; everything is undone on unload. */
export function installNoteDictation(plugin: Plugin, voice: VoiceService): NoteDictation {
	const notes = new NoteDictation(plugin, voice);
	notes.install();
	return notes;
}
