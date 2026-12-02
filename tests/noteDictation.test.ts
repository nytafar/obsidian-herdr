/**
 * Dictation into notes (#204) and the dictation commands (#196): the mic in
 * each note's header, a take from start to landing in a note's editor, the
 * bar at the bottom of the tab, what happens when the tab opens another note
 * or closes, one take at a time across prompt boxes and notes, the final
 * text stage's destination and its two undo steps, and teardown.
 *
 * The editor is a real CodeMirror `EditorState` behind a stand-in for its
 * view (no DOM here); the editor letting go, which the take's `ViewPlugin`
 * hears in Obsidian, is called on the take as that plugin would.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { EditorSelection, EditorState, type Extension, type TransactionSpec } from '@codemirror/state';
import { history, undo } from '@codemirror/commands';
import type { EditorView } from '@codemirror/view';
import type { MarkdownView as RealMarkdownView, Plugin } from 'obsidian';
import { FakeElement, hostEl } from './fixtures/dom';
import { MarkdownView, Menu, Notice, TFile } from './fixtures/obsidian';
import { NoteDictation, NOTE_MIC_OFF_CLASS } from '../src/voice/noteDictation';
import * as noteEditorModule from '../src/voice/noteEditor';
import * as noteLandingModule from '../src/voice/noteLanding';

const { takeOf } = noteEditorModule;
import { installDictationCommands, pickSurface } from '../src/voice/commands';
import { PromptBox } from '../src/native/promptBox';
import type { PromptSender } from '../src/native/promptSender';
import { VoiceService, type DeviceStore, type VoiceSurface } from '../src/voice/service';
import { voiceBackends } from '../src/voice/backends';
import { blankProfile } from '../src/voice/profiles';
import type { VoiceRecorder } from '../src/voice/recorder';
import type { VoiceHttp } from '../src/voice/openai';
import type { FinalStageInput, FinalTextStage, VoiceAudio } from '../src/voice/types';

class FakeRecorder implements VoiceRecorder {
	async start(): Promise<void> {}
	async stop(): Promise<VoiceAudio> {
		const blob = new Blob(['x'.repeat(5000)], { type: 'audio/webm' });
		return { blob, mimeType: 'audio/webm', extension: 'webm', durationMs: 2500, size: blob.size };
	}
	abort(): void {}
	level(): number {
		return 0.4;
	}
	elapsedMs(): number {
		return 2500;
	}
	onEnded(): void {}
}

function memoryStore(): DeviceStore {
	const values = new Map<string, unknown>();
	return {
		loadLocalStorage: (key) => values.get(key) ?? null,
		saveLocalStorage: (key, value) => void (value === null ? values.delete(key) : values.set(key, value)),
	};
}

/** An endpoint the test answers by hand, one request at a time. */
function manualHttp(): VoiceHttp & { answer: (status: number, text?: string) => Promise<void>; pending: number } {
	const queue: ((response: { status: number; text: string }) => void)[] = [];
	const http = ((): Promise<{ status: number; text: string }> =>
		new Promise((resolve) => {
			queue.push(resolve);
		})) as unknown as VoiceHttp & { answer: (status: number, text?: string) => Promise<void>; pending: number };
	http.answer = async (status, text = '') => {
		for (let tries = 0; queue.length === 0 && tries < 50; tries++) await new Promise((resolve) => setTimeout(resolve, 0));
		queue.shift()?.({ status, text });
		await settle();
	};
	Object.defineProperty(http, 'pending', { get: () => queue.length });
	return http;
}

const settle = async (rounds = 5): Promise<void> => {
	for (let round = 0; round < rounds; round++) await new Promise((resolve) => setTimeout(resolve, 0));
};

/** The slice of CodeMirror's view a take uses, over a real state. */
class FakeEditor {
	state: EditorState;
	hasFocus = true;
	visibleRanges: { from: number; to: number }[] = [];
	constructor(doc: string, anchor: number, head = anchor, extensions: Extension = []) {
		this.state = EditorState.create({ doc, selection: EditorSelection.single(anchor, head), extensions: [history(), extensions] });
	}
	dispatch(spec: TransactionSpec): void {
		this.state = this.state.update(spec).state;
	}
	type(from: number, to: number, insert: string): void {
		this.dispatch({ changes: { from, to, insert }, userEvent: 'input.type' });
	}
	get text(): string {
		return this.state.doc.toString();
	}
}

interface NoteView {
	view: RealMarkdownView;
	containerEl: FakeElement;
	editor: FakeEditor;
	file: TFile & { basename: string };
	mic(): FakeElement;
	setMode(mode: 'source' | 'preview'): void;
}

function noteView(name: string, editor: FakeEditor): NoteView {
	const containerEl = new FakeElement('div');
	containerEl.createDiv({ cls: 'view-content' });
	const actionsEl = containerEl.createDiv({ cls: 'view-actions' });
	const file = Object.assign(new TFile(), { path: `${name}.md`, basename: name });
	let mode: 'source' | 'preview' = 'source';
	const view = Object.create(MarkdownView.prototype) as RealMarkdownView & Record<string, unknown>;
	Object.assign(view, {
		containerEl,
		file,
		editor: { cm: editor },
		getMode: () => mode,
		addAction: (_icon: string, title: string, callback: () => void) => {
			const el = actionsEl.createDiv({ cls: 'clickable-icon', attr: { 'aria-label': title } });
			el.addEventListener('click', () => callback());
			return el;
		},
	});
	return {
		view,
		containerEl,
		editor,
		file,
		mic: () => actionsEl.find('herdr-note-mic'),
		setMode: (next) => {
			mode = next;
		},
	};
}

function setup(options: { stage?: FinalTextStage; active?: boolean } = {}) {
	const http = manualHttp();
	const profile = { ...blankProfile('voice-1'), baseUrl: 'https://stt.example/v1' };
	const voice = new VoiceService({
		store: memoryStore(),
		secrets: null,
		shared: () => [profile],
		stopWhenHidden: false,
		backends: voiceBackends({ http, clock: { now: () => 0, sleep: async () => undefined } }),
		recorder: () => new FakeRecorder(),
		...(options.stage ? { finalStage: () => options.stage ?? null } : {}),
	});
	if (options.active !== false) voice.setActive('voice-1');
	const leaves: { view: RealMarkdownView; isDeferred: boolean }[] = [];
	let active: RealMarkdownView | null = null;
	const events = new Map<string, ((...args: unknown[]) => void)[]>();
	const files = new Map<string, string>();
	const teardowns: (() => void)[] = [];
	const commands: { id: string; callback?: () => void; checkCallback?: (checking: boolean) => boolean | void }[] = [];
	const app = {
		workspace: {
			onLayoutReady: (callback: () => void) => callback(),
			on: (name: string, callback: (...args: unknown[]) => void) => {
				events.set(name, [...(events.get(name) ?? []), callback]);
				return { name };
			},
			getLeavesOfType: () => leaves,
			getActiveViewOfType: () => active,
		},
		vault: {
			getAbstractFileByPath: (path: string) => {
				const leaf = leaves.find((candidate) => candidate.view.file?.path === path);
				return files.has(path) ? (leaf?.view.file ?? notes.get(path) ?? null) : null;
			},
			process: async (file: TFile, change: (data: string) => string) => {
				const next = change(files.get(file.path) ?? '');
				files.set(file.path, next);
				return next;
			},
		},
	};
	const notes = new Map<string, TFile>();
	const plugin = {
		app,
		register: (callback: () => void) => void teardowns.push(callback),
		registerEvent: () => undefined,
		addCommand: (command: (typeof commands)[number]) => void commands.push(command),
	} as unknown as Plugin;
	const fire = (name: string, ...args: unknown[]): void => {
		for (const callback of events.get(name) ?? []) callback(...args);
	};
	const open = (name: string, doc: string, anchor: number, head = anchor, extensions: Extension = []): NoteView => {
		const note = noteView(name, new FakeEditor(doc, anchor, head, extensions));
		leaves.push({ view: note.view, isDeferred: false });
		files.set(note.file.path, doc);
		notes.set(note.file.path, note.file);
		active = note.view;
		fire('layout-change');
		return note;
	};
	const close = (note: NoteView): void => {
		const at = leaves.findIndex((leaf) => leaf.view === note.view);
		if (at >= 0) leaves.splice(at, 1);
		note.containerEl.remove();
		if (active === note.view) active = leaves[0]?.view ?? null;
		fire('layout-change');
	};
	const dictation = new NoteDictation(plugin, voice, {
		editorOf: (view) => (view as unknown as { editor: { cm: EditorView } }).editor.cm,
		editorModule: () => noteEditorModule,
		landingModule: () => noteLandingModule,
	});
	dictation.install();
	installDictationCommands(plugin, voice, dictation.commandSurface);
	const command = (id: string) => {
		const found = commands.find((candidate) => candidate.id === id);
		if (!found) throw new Error(`no command ${id}`);
		return found;
	};
	return {
		voice,
		http,
		dictation,
		open,
		close,
		fire,
		files,
		leaves,
		command,
		setActive: (view: RealMarkdownView | null) => {
			active = view;
		},
		unload: () => {
			for (const teardown of teardowns.splice(0).reverse()) teardown();
		},
	};
}

function buttonIn(bar: FakeElement, label: string): FakeElement {
	const button = bar.findAll('herdr-voice-button').find((candidate) => candidate.attrs['aria-label'] === label);
	if (!button) throw new Error(`no ${label} in the bar`);
	return button;
}

const barOf = (note: NoteView): FakeElement => note.containerEl.find('herdr-note-voice-bar');

afterEach(() => {
	Notice.shown = [];
	Menu.shown = [];
});

describe('the mic in a note', () => {
	it('is in the header of every loaded note, also of one opened later, and not of a deferred tab', () => {
		const { open, leaves, fire } = setup();
		const first = open('Første', 'a', 1);
		expect(first.mic().attrs['aria-label']).toBe('Start dictation');
		const deferred = noteView('Utsatt', new FakeEditor('', 0));
		leaves.push({ view: deferred.view, isDeferred: true });
		fire('layout-change');
		expect(deferred.containerEl.findAll('herdr-note-mic')).toHaveLength(0);
		const second = open('Andre', 'b', 1);
		expect(second.containerEl.findAll('herdr-note-mic')).toHaveLength(1);
		expect(first.containerEl.findAll('herdr-note-mic')).toHaveLength(1);
	});

	it('hides every mic by one class on the body without a usable profile or with the setting off', () => {
		const body = new FakeElement('body');
		(globalThis as { document?: unknown }).document = { body };
		try {
			const { voice, open } = setup({ active: false });
			open('Notat', 'a', 1);
			expect(body.hasClass(NOTE_MIC_OFF_CLASS)).toBe(true);
			voice.setActive('voice-1');
			expect(body.hasClass(NOTE_MIC_OFF_CLASS)).toBe(false);
			voice.setNoteMic(false);
			expect(body.hasClass(NOTE_MIC_OFF_CLASS)).toBe(true);
		} finally {
			delete (globalThis as { document?: unknown }).document;
		}
	});

	it('defaults to on', () => {
		const { voice } = setup();
		expect(voice.noteMic()).toBe(true);
		expect(voice.noteSelection()).toBe('replace');
	});

	it('starts nothing in reading view', async () => {
		const { open } = setup();
		const note = open('Notat', 'a', 1);
		note.setMode('preview');
		note.mic().dispatch('click');
		await settle();
		expect(takeOf(note.editor.state)).toBeNull();
	});

	it('opens the profile menu on a right click', () => {
		const { open } = setup();
		const note = open('Notat', 'a', 1);
		note.mic().dispatch('contextmenu', { clientX: 3, clientY: 4 });
		expect(Menu.shown[0]?.position).toEqual({ x: 3, y: 4 });
	});

	it('offers "Dictate here" in the editor menu on desktop', () => {
		const { open, fire } = setup();
		const note = open('Notat', 'a', 1);
		const menu = new Menu();
		fire('editor-menu', menu, {}, note.view);
		expect(menu.items.map((item) => item.title)).toEqual(['Dictate here']);
		menu.items[0]?.click?.();
		expect(takeOf(note.editor.state)).not.toBeNull();
	});
});

describe('a take in a note', () => {
	it('shows a marker, leaves the note alone while it runs, and lands at the caret on Stop', async () => {
		const { open, http, files } = setup();
		const note = open('Notat', 'Hei.', 4);
		note.mic().dispatch('click');
		await settle();
		expect(takeOf(note.editor.state)?.live).toBe('');
		expect(note.mic().hasClass('herdr-is-recording')).toBe(true);
		expect(note.mic().attrs['aria-label']).toBe('Stop and put the text in the note');
		const bar = barOf(note);
		expect(bar.hasClass('herdr-is-hidden')).toBe(false);
		expect(bar.parent).toBe(note.containerEl);
		// Typed during the take: kept.
		note.editor.type(0, 0, '> ');
		note.mic().dispatch('click');
		await settle();
		expect(note.editor.text).toBe('> Hei.');
		await http.answer(200, '{"text":"Ha det."}');
		expect(note.editor.text).toBe('> Hei. Ha det.');
		expect(files.get('Notat.md')).toBe('Hei.');
		expect(takeOf(note.editor.state)).toBeNull();
		expect(note.mic().hasClass('herdr-is-recording')).toBe(false);
		undo({ state: note.editor.state, dispatch: (tr) => void (note.editor.state = tr.state) });
		expect(note.editor.text).toBe('> Hei.');
	});

	it('leaves the note untouched on Cancel', async () => {
		const { open, http } = setup();
		const note = open('Notat', 'Hei.', 4);
		note.mic().dispatch('click');
		await settle();
		buttonIn(barOf(note), 'Cancel').dispatch('click');
		await settle();
		expect(note.editor.text).toBe('Hei.');
		expect(takeOf(note.editor.state)).toBeNull();
		expect(http.pending).toBe(0);
	});

	it('keeps the marker on failure, lands on Retry, and leaves the note untouched on Discard', async () => {
		const { open, http } = setup();
		const note = open('Notat', 'Hei.', 4);
		note.mic().dispatch('click');
		await settle();
		note.mic().dispatch('click');
		await http.answer(401);
		expect(barOf(note).hasClass('herdr-is-failed')).toBe(true);
		expect(takeOf(note.editor.state)).not.toBeNull();
		expect(note.editor.text).toBe('Hei.');
		buttonIn(barOf(note), 'Retry').dispatch('click');
		await http.answer(200, '{"text":"Igjen."}');
		expect(note.editor.text).toBe('Hei. Igjen.');

		note.mic().dispatch('click');
		await settle();
		note.mic().dispatch('click');
		await http.answer(400, '{"error":"bad"}');
		buttonIn(barOf(note), 'Discard').dispatch('click');
		expect(note.editor.text).toBe('Hei. Igjen.');
		expect(takeOf(note.editor.state)).toBeNull();
	});

	it('replaces a selection by default, and goes after it with the setting', async () => {
		const { open, http, voice } = setup();
		const note = open('Notat', 'en fin dag', 3, 6);
		note.mic().dispatch('click');
		await settle();
		note.mic().dispatch('click');
		await http.answer(200, '{"text":"grå"}');
		expect(note.editor.text).toBe('en grå dag');
		voice.setNoteSelection('after');
		const other = open('Annet', 'en fin dag', 3, 6);
		other.mic().dispatch('click');
		await settle();
		other.mic().dispatch('click');
		await http.answer(200, '{"text":"og grå"}');
		expect(other.editor.text).toBe('en fin og grå dag');
	});

	it('gives a final text stage the note as its destination, and lands in two undo steps', async () => {
		const inputs: FinalStageInput[] = [];
		const stage: FinalTextStage = {
			label: 'Cleaning up…',
			run: async (input) => {
				inputs.push(input);
				return 'Renset.';
			},
		};
		const { open, http } = setup({ stage });
		const note = open('Dagbok', 'I dag', 5);
		note.mic().dispatch('click');
		await settle();
		note.mic().dispatch('click');
		await http.answer(200, '{"text":"eh renset"}');
		await settle();
		expect(inputs[0]?.destination).toEqual({ kind: 'note', title: 'Dagbok', before: 'I dag' });
		expect(note.editor.text).toBe('I dag Renset.');
		const step = () => undo({ state: note.editor.state, dispatch: (tr) => void (note.editor.state = tr.state) });
		step();
		expect(note.editor.text).toBe('I dag eh renset');
		step();
		expect(note.editor.text).toBe('I dag');
	});
});

describe('leaving a take', () => {
	it('stops when the tab opens another note, and lands in the note it started in through the vault', async () => {
		const { open, http, files, dictation } = setup();
		const note = open('Probe', 'Linje.', 6);
		note.mic().dispatch('click');
		await settle();
		// The tab opens another note: Obsidian destroys the take's plugin.
		dictation.currentTake?.letGo(note.editor.state);
		note.editor.state = EditorState.create({ doc: 'En annen note' });
		await settle();
		expect(barOf(note).textContent).toContain('Into Probe');
		await http.answer(200, '{"text":"Til slutt."}');
		expect(files.get('Probe.md')).toBe('Linje. Til slutt.');
		expect(note.editor.text).toBe('En annen note');
		expect(Notice.shown).toContain('Dictation added to Probe.');
	});

	it('lands as a new paragraph when the note changed since the editor let go', async () => {
		const { open, http, files, dictation } = setup();
		const note = open('Probe', 'Linje.', 6);
		note.mic().dispatch('click');
		await settle();
		dictation.currentTake?.letGo(note.editor.state);
		files.set('Probe.md', 'Linje.\nEndret et annet sted.');
		await settle();
		await http.answer(200, '{"text":"Til slutt."}');
		expect(files.get('Probe.md')).toBe('Linje.\nEndret et annet sted.\n\nTil slutt.');
	});

	it('moves the bar to the note in front when the take’s tab closes', async () => {
		const { open, close, http, files, dictation } = setup();
		const other = open('Annen', 'x', 1);
		const note = open('Probe', 'Linje.', 6);
		note.mic().dispatch('click');
		await settle();
		dictation.currentTake?.letGo(note.editor.state);
		close(note);
		await settle();
		expect(barOf(other).hasClass('herdr-is-hidden')).toBe(false);
		await http.answer(200, '{"text":"Med."}');
		expect(files.get('Probe.md')).toBe('Linje. Med.');
	});

	it('changes nothing when focus moves elsewhere or the note goes to reading view', async () => {
		const { open, http, setActive } = setup();
		const note = open('Probe', 'Linje.', 6);
		note.mic().dispatch('click');
		await settle();
		note.editor.hasFocus = false;
		setActive(null);
		note.setMode('preview');
		note.setMode('source');
		note.mic().dispatch('click');
		await settle();
		await http.answer(200, '{"text":"Ja."}');
		expect(note.editor.text).toBe('Linje. Ja.');
	});

	it('is cancelled on unload, with the widget, the bar and every mic gone', async () => {
		const { open, unload, http } = setup();
		const note = open('Probe', 'Linje.', 6);
		note.mic().dispatch('click');
		await settle();
		unload();
		expect(takeOf(note.editor.state)).toBeNull();
		expect(note.containerEl.findAll('herdr-note-mic')).toHaveLength(0);
		expect(note.containerEl.findAll('herdr-voice-bar')).toHaveLength(0);
		expect(note.editor.text).toBe('Linje.');
		expect(http.pending).toBe(0);
	});
});

describe('one take at a time', () => {
	it('disables the other mics while a take runs, in notes and in the prompt box', async () => {
		const { open, voice, http } = setup();
		const first = open('En', 'a', 1);
		const second = open('To', 'b', 1);
		const sender: PromptSender = { send: async () => undefined };
		const { el, host } = hostEl();
		const box = new PromptBox({ paneId: () => 'p1', sender, voice: () => voice, notify: () => undefined });
		box.mount(host);
		box.setStatus('idle');
		const promptMic = el.find('herdr-voice-mic');
		first.mic().dispatch('click');
		await settle();
		expect(second.mic().hasClass('herdr-is-disabled')).toBe(true);
		expect(promptMic.disabled).toBe(true);
		second.mic().dispatch('click');
		promptMic.dispatch('click');
		await settle();
		expect(takeOf(second.editor.state)).toBeNull();
		first.mic().dispatch('click');
		await http.answer(200, '{"text":"ferdig"}');
		expect(second.mic().hasClass('herdr-is-disabled')).toBe(false);
		expect(promptMic.disabled).toBe(false);
		// And the other way round: a prompt box take holds the notes.
		promptMic.dispatch('click');
		await settle();
		expect(second.mic().hasClass('herdr-is-disabled')).toBe(true);
		second.mic().dispatch('click');
		await settle();
		expect(takeOf(second.editor.state)).toBeNull();
		box.destroy();
	});
});

describe('the dictation commands', () => {
	it('start in the active note, stop the running take from anywhere, and cancel', async () => {
		const { open, command, setActive, http } = setup();
		const note = open('Notat', 'a', 1);
		command('toggle-dictation').callback?.();
		await settle();
		expect(takeOf(note.editor.state)).not.toBeNull();
		setActive(null);
		command('toggle-dictation').callback?.();
		await http.answer(200, '{"text":"b"}');
		expect(note.editor.text).toBe('a b');
		expect(command('cancel-dictation').checkCallback?.(true)).toBe(false);
		setActive(note.view);
		command('toggle-dictation').callback?.();
		await settle();
		expect(command('cancel-dictation').checkCallback?.(true)).toBe(true);
		command('cancel-dictation').checkCallback?.(false);
		expect(takeOf(note.editor.state)).toBeNull();
		expect(note.editor.text).toBe('a b');
	});

	it('say so when no note is open in editing view', () => {
		const { command, setActive } = setup();
		setActive(null);
		command('toggle-dictation').callback?.();
		expect(Notice.shown).toEqual(['Open a note in editing view to dictate into it.']);
	});

	it('pick the surface with a take, then the focused one, then the one in the active view', () => {
		const el = (children: unknown[] = []) => ({ contains: (other: unknown) => other === el || children.includes(other) }) as unknown as HTMLElement;
		const surface = (root: HTMLElement | null, busy = false): VoiceSurface => ({ toggle: () => undefined, cancel: () => undefined, busy: () => busy, focusRoot: () => root });
		const textarea = {} as Element;
		const rootA = el([textarea]);
		const rootB = el();
		const viewB = el([rootB]);
		const a = surface(rootA);
		const b = surface(rootB);
		expect(pickSurface([a, b], { focused: textarea, activeView: viewB })).toBe(a);
		expect(pickSurface([a, b], { focused: null, activeView: viewB })).toBe(b);
		expect(pickSurface([a, b], { focused: null, activeView: null })).toBeNull();
		const running = surface(null, true);
		expect(pickSurface([a, running], { focused: textarea, activeView: null })).toBe(running);
	});
});
