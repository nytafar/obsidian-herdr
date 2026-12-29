/**
 * The prompt box (issue #97, ADR-0003).
 *
 * The multi-line box under the transcript, and the button beside it. It owns
 * no state of its own beyond the text being typed: what it may do is herdr's
 * `agent_status`, which the native surface feeds it on every transition
 * ({@link PromptBox.setStatus}), and what a send *is* belongs to the sender
 * (`./promptSender.ts`).
 *
 * The status table, from the design (`findings/native-view-design.md`) and the
 * facts under it (`docs/architecture.md`, "Agent prompts and session
 * identity"):
 *
 * - `idle`, `done` — **Send**. A freshly started Claude with no session yet is
 *   `idle`, so the first prompt of a session goes out through this same path
 *   and the view starts tailing when herdr reports the new `agent_session`.
 * - `working` — **Queue**, enabled. With the plugin's queue (#159,
 *   `./promptQueue.ts`) the prompt is held as a row above the box and goes
 *   when the turn ends; without one it is handed over at once and Claude
 *   consumes it inside the running turn. Behind rows already waiting, a
 *   prompt is held whatever the status, so it never overtakes them.
 * - `blocked` — disabled. Only `blocked` refuses, with `agent_blocked`, and the
 *   waiting card is the way past it.
 * - `unknown` — disabled, and the box says why: there is no agent in this pane.
 *
 * A failed send is a Notice and the text stays in the box, because the text is
 * the only copy of what the user wrote.
 *
 * **The pane gate** (review of #169, `./paneGate.ts`): while the session bar
 * drives one of Claude's pickers on a herdr or herdr-core pane, or one may
 * still be open there, the sender says why ({@link PromptSender.blocked});
 * the button is disabled with that as its label, a send is refused with it,
 * and the session bar says it under the pickers. Typed text in a picker
 * would be taken by it, and its Enter saves the user's default.
 *
 * **Enter sends** (#103), which reverses #97's "enter is a newline, mod+enter
 * sends": the box reads as a chat input, not as a form, and that is what every
 * chat the user already has does. Shift+enter is the newline, mod+enter still
 * sends so no muscle memory breaks, and two things own the enter before this
 * box does — an input method between `compositionstart` and `compositionend`
 * (#49, `event.isComposing`), and the autocomplete's popover while it is open
 * (#98), which uses the enter to pick a suggestion. Neither is a plugin hotkey:
 * everything is a listener on this element (Obsidian guidelines).
 *
 * **On a touch screen Return is a newline** (as in the phone apps of the chat
 * services): a soft keyboard has no shift+enter, so with Enter-sends there
 * would be no way to write a second line. The primary pointer decides it, read
 * at the keystroke (`(pointer: coarse)`), so a desktop with a mouse is as
 * above; there, Send sends, and a hardware keyboard's mod+enter still does.
 * **Until a hardware keyboard is seen**: an iPad's attached keyboard sends
 * keys a soft keyboard never does (Shift, Tab, the arrows, Escape, the
 * modifiers), and from the first of them Return sends again and shift+Return
 * is the newline, as on a desktop. A phone setting (`returnKey`) can fix it
 * either way instead.
 * A keystroke with key code 229 is an input method's too: WebKit and Android
 * keyboards can send the committing enter after `compositionend`.
 *
 * **A press on Send, Stop or a picker keeps the text area's focus**: a touch
 * press that moved the focus to the button would put the soft keyboard away,
 * the view would grow under the finger and the button move before the click
 * lands. With a mouse the next key would go nowhere.
 *
 * **The empty rounded box folds to one row** while it is not in use, which is
 * not the same as not having the focus: `./boxFold.ts` has the rules.
 *
 * The box grows with what is typed through CSS alone (`field-sizing: content`
 * between a min and a max height in `styles.css`): no height is ever measured
 * or written here. A drag on the text area's own resizer is the browser
 * writing a height on the element, and it wins — until the box is emptied,
 * when that height is dropped so the next prompt starts at the usual size.
 *
 * **Images** (#144) are pasted or dropped onto the box and wait in a strip
 * above the text, each with a thumbnail and a remove button, until the prompt
 * goes with them; a prompt may then be a picture alone. A paste takes images
 * only when the clipboard holds no plain text, so copying from a spreadsheet
 * or a document (which also puts a picture of the selection there) still
 * pastes the text. Whether images can go at all is the sender's to say
 * (`imagesUnavailable`): where they cannot, a paste or drop of one says why
 * in a notice and attaches nothing. A `+` in every style (Lasse, 2026-11-30)
 * opens a menu whose "Attach images" opens the device's picker, beside the
 * permission mode (`plusItems`); on a phone (`imagePicker`) every image is
 * first made fit to send
 * (`prepareImage`: scaled to 2048 px a side and encoded again, which drops a
 * photo's location, `./imageScale.ts`).
 *
 * **One box** (#173): the text area, then a toolbar strip in the same box
 * with the session bar (mounted by the surface into {@link PromptBox.barSlot}),
 * the `+`, Stop and Send. The box style setting is a class on the root
 * (`./composerLook.ts`); the markup is the same in every style. While the
 * waiting card stands in for the box ({@link PromptBox.setHidden}) the box
 * folds to that strip, under the card, so the pickers and the readout stay
 * in sight and the draft stays in the hidden text area.
 *
 * Guidelines: no `innerHTML`, no inline styles (`styles.css` has the classes),
 * every listener goes through a `Component` that is unloaded on `destroy`.
 */

import { Component, Menu, Notice, Platform, setIcon } from 'obsidian';
import { asElement } from '../views/dom';
import {
	DEFAULT_PROMPT_BOX_STYLE,
	iconsOnly,
	PROMPT_BOX_STYLE_CLASSES,
	promptBoxStyleClass,
	type PromptBoxStyle,
} from './composerLook';
import { imagesUnavailable, PromptUnconfirmed, SEND_TWICE_WARNING, type PromptSender } from './promptSender';
import { imageFileProblem, MAX_PROMPT_IMAGES, type PromptImage } from './promptImages';
import { BoxFold } from './boxFold';
import type { PaneQueue } from './promptQueue';
import type { PendingHandle } from './pendingPrompts';
import type { AgentStatus } from '../herdr/types.gen';
import { VoiceInput } from '../voice/voiceInput';
import type { VoiceService } from '../voice/service';

/** What the box shows for one agent status. */
export interface PromptBoxState {
	/** The button's label, sentence case. */
	label: string;
	/** Whether a prompt may be sent at all. */
	enabled: boolean;
	/** Why not, when the reason is not on screen already. Empty for none. */
	hint: string;
}

/** The class the box takes while the waiting card stands in for it (#99, #173). */
export const STANDING_IN_CLASS = 'herdr-is-standing-in';

/** Said when there is no agent to prompt. */
export const NO_AGENT_HINT = 'No agent in this pane.';

/**
 * What the box may do in one agent status. `blocked` gets no hint of its own:
 * the view already says "Waiting for you." above the box, and the waiting card
 * will say it better.
 */
export function promptBoxState(status: AgentStatus): PromptBoxState {
	if (status === 'working') return { label: 'Queue', enabled: true, hint: '' };
	if (status === 'blocked') return { label: 'Send', enabled: false, hint: '' };
	if (status === 'unknown') return { label: 'Send', enabled: false, hint: NO_AGENT_HINT };
	return { label: 'Send', enabled: true, hint: '' };
}

export interface PromptBoxOptions {
	/** The pane to prompt, read per send: a tab can be pointed at another. */
	paneId: () => string;
	/** The Send button's icon, where a style shows it; `arrow-up` when left out. The rounded style always shows `arrow-up`. */
	sendIcon?: string;
	/** Stop and Send show their icons alone in every style (a phone's narrow strip), so their words are the aria label. */
	iconsOnly?: boolean;
	sender: PromptSender;
	/**
	 * The pane's queue (#159), read per send: a prompt it holds becomes a row
	 * and is not sent from here. Left out, every prompt is sent at once.
	 */
	queue?: () => PaneQueue | null;
	/**
	 * A prompt going out now, with how many images: the view shows it as a
	 * row until the transcript does (`./pendingPrompts.ts`), and the handle
	 * hears how the send went. Null for one it shows no row for.
	 */
	pending?: (text: string, images: number) => PendingHandle | null;
	/** How a failure reaches the user. Defaults to an Obsidian notice. */
	notify?: (message: string) => void;
	/**
	 * Called once the box exists, so a suggest can attach to it (#98). What it
	 * returns says how to take that attachment away again, and — for something
	 * that draws a popover over the box — whether the popover is open, because
	 * the enter belongs to it while it is (#103).
	 */
	onInput?: (inputEl: HTMLTextAreaElement) => PromptInputAttachment;
	/**
	 * Reads a pasted or dropped file as base64. Defaults to the file's own
	 * bytes; a test passes a fake.
	 */
	readFile?: (file: ImageFile) => Promise<string>;
	/**
	 * Whether the primary pointer is a finger (`(pointer: coarse)`), read at
	 * each keystroke: there Return is a newline. Defaults to asking the text
	 * area's window; a test passes its answer.
	 */
	coarsePointer?: () => boolean;
	/**
	 * What a plain Return does where the pointer is a finger: `auto` is a
	 * newline until a hardware keyboard is seen, then a send. Left out, `auto`.
	 */
	returnKey?: () => ReturnKeyMode;
	/**
	 * The `+` and the file input its "Attach images" opens, without
	 * {@link plusItems} too (a phone has no other way to attach a photo).
	 * With neither, no button.
	 */
	imagePicker?: boolean;
	/**
	 * What else the `+` offers besides attaching images: the session bar's
	 * permission mode, which has no pill of its own in any style (Lasse,
	 * 2026-11-30). Its presence puts the `+` in the box. Asked per click, since a kind may read the agent first; it
	 * resolves to what adds its items to the menu, or null for nothing.
	 */
	plusItems?: () => Promise<((menu: Menu) => void) | null>;
	/**
	 * Makes a pasted, dropped or picked file fit to send before the box's own
	 * checks: a phone photo scaled down and encoded again
	 * (`./imageScale.ts`). Left out, a file is taken as it is.
	 */
	prepareImage?: (file: ImageFile) => Promise<ImageFile>;
	/**
	 * The plugin's voice input (#195), read per draw: the mic and its
	 * recording bar (`../voice/voiceInput.ts`), shown while a voice profile is
	 * active on this device. Left out, or null, no mic.
	 */
	voice?: () => VoiceService | null;
	/** Whether the empty rounded box folds while it is not in use (`./boxFold.ts`); left out, it does. */
	fold?: () => boolean;
}

/** What opens over the view for the box or its controls, in Obsidian's own classes: a press there is not one elsewhere. */
const OVERLAYS = '.menu, .menu-backdrop, .suggestion-container, .modal-container, .notice';

/** What a plain Return does on a touch screen (a phone setting). */
export type ReturnKeyMode = 'auto' | 'send' | 'newline';

/**
 * Keys only a hardware keyboard sends: a soft keyboard's shift changes the
 * letters without a keystroke of its own, and it has no Tab, arrows or Escape.
 */
const HARDWARE_ONLY_KEYS: ReadonlySet<string> = new Set([
	'Shift',
	'Control',
	'Alt',
	'Meta',
	'CapsLock',
	'Tab',
	'Escape',
	'ArrowUp',
	'ArrowDown',
	'ArrowLeft',
	'ArrowRight',
]);

let hardwareKeyboardSeen = false;

/** Notes a keystroke; true once one has come from a hardware keyboard, for as long as the app runs. */
export function noteKeyboardKey(event: { key: string; shiftKey?: boolean; isComposing?: boolean; keyCode?: number }): boolean {
	if (event.isComposing || event.keyCode === 229) return hardwareKeyboardSeen;
	if (HARDWARE_ONLY_KEYS.has(event.key) || (event.key === 'Enter' && event.shiftKey)) hardwareKeyboardSeen = true;
	return hardwareKeyboardSeen;
}

/** For tests: forget the keyboard. */
export function resetKeyboardSeen(): void {
	hardwareKeyboardSeen = false;
}

/**
 * Whether a plain Return is a newline here: with `newline` always; with
 * `auto` on a touch screen until a hardware keyboard is seen; never with `send`.
 */
export function returnIsNewline(mode: ReturnKeyMode, touch: boolean, keyboardSeen: boolean): boolean {
	if (mode === 'newline') return true;
	if (mode === 'send') return false;
	return touch && !keyboardSeen;
}

/** Whether the window `el` is in has a coarse primary pointer: a finger. */
function coarsePointerAt(el: HTMLElement): boolean {
	const win = el.ownerDocument?.defaultView;
	return win?.matchMedia?.('(pointer: coarse)').matches ?? false;
}

/** What the box reads of a pasted or dropped file: a browser `File`, narrowed. */
export interface ImageFile {
	name: string;
	type: string;
	size: number;
	arrayBuffer(): Promise<ArrayBuffer>;
}

/**
 * The bytes of a file, base64. Through `btoa`, which desktop and mobile both
 * have, and not `Buffer`, which mobile does not (ADR-0012); a chunk at a
 * time, since a spread of megabytes overflows the call stack.
 */
export async function fileBase64(file: Pick<ImageFile, 'arrayBuffer'>): Promise<string> {
	const bytes = new Uint8Array(await file.arrayBuffer());
	let binary = '';
	for (let at = 0; at < bytes.length; at += 0x8000) {
		binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
	}
	return btoa(binary);
}

/** What a paste or drop event carries, narrowed to what the box reads. */
interface TransferLike {
	files?: ArrayLike<ImageFile> | null;
	types?: ArrayLike<string> | null;
	getData?: (format: string) => string;
}

/** The files a paste or drop carries. */
function transferFiles(transfer: TransferLike | null | undefined): ImageFile[] {
	return transfer?.files ? Array.from(transfer.files) : [];
}

/** Whether a drag carries files at all, which is all `dragover` may ask. */
export function carriesFiles(transfer: TransferLike | null | undefined): boolean {
	return Array.from(transfer?.types ?? []).includes('Files');
}

/**
 * The images a paste should attach: the clipboard's image files, but none
 * when it also holds plain text, which is then what is pasted.
 */
export function pastedImages(transfer: TransferLike | null | undefined): ImageFile[] {
	const images = transferFiles(transfer).filter((file) => file.type.startsWith('image/'));
	if (!images.length) return [];
	const text = transfer?.getData?.('text/plain') ?? '';
	return text.trim() ? [] : images;
}

/** A data URL for an image's bytes, for a thumbnail. */
export function imageDataUrl(mediaType: string, data: string): string {
	return `data:${mediaType};base64,${data}`;
}

/** What a paste or drop says when the pane's runtime cannot take images. */
export function imagesRefusedMessage(reason: string): string {
	return `Gjetr: images cannot be sent here (${reason}).`;
}

/** What something hung on the text area tells the box about itself (#103). */
export interface PromptInputHandle {
	/** Called when the box goes, so an open popover goes with it. */
	close: () => void;
	/** True while a popover is showing over the box and owns the enter key. */
	isShowing?: () => boolean;
}

/** A handle, or the bare teardown a caller that draws nothing returns. */
export type PromptInputAttachment = PromptInputHandle | (() => void) | void;

/**
 * Whether this keystroke is a send.
 *
 * Enter sends (#103). Shift+enter is the text area's newline, and an enter that
 * an input method is composing with belongs to the input method (#49) — neither
 * reaches this box at all. Mod+enter stays a send, whatever else is held.
 *
 * With a coarse pointer (`touch`) a plain enter is the newline: only mod+enter
 * sends, and the Send button does. Key code 229 is an input method's enter.
 */
export function isSendKey(
	event: {
		key: string;
		shiftKey?: boolean;
		ctrlKey?: boolean;
		metaKey?: boolean;
		isComposing?: boolean;
		keyCode?: number;
	},
	touch = false,
): boolean {
	if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return false;
	if (event.ctrlKey || event.metaKey) return true;
	return !touch && !event.shiftKey;
}

/**
 * Whether a press on one of the box's controls (Send, Stop, the pickers, the
 * `+`) should leave the focus where it is: a touch or pen press while the
 * text area has it, so the soft keyboard (or an iPad's hardware keyboard
 * bar) stays and the control is still there when the click lands. On a touch
 * screen a trackpad's press too (`coarse`). A desktop mouse moves the focus on
 * its `mousedown`, which {@link PromptBox.keepFocusOn} holds back for a button.
 */
export function keepsTypingFocus(pointerType: string | undefined, inputFocused: boolean, coarse = false): boolean {
	if (!inputFocused || pointerType === undefined || pointerType === '') return false;
	return pointerType !== 'mouse' || coarse;
}

/** A prompt being written: its text and the images waiting to go with it. */
export interface PromptDraft {
	text: string;
	images: readonly PromptImage[];
}

/**
 * What stays in the box once `sent` has gone out of it: nothing when the box
 * still holds exactly what was sent, the tail when the user went on typing
 * after it, and the whole draft when it is no longer that prompt at all. The
 * text in the box is the only copy of what the user wrote, so nothing that was
 * not sent is ever thrown away.
 */
export function remainingDraft(current: string, sent: string): string {
	if (current === sent) return '';
	return current.startsWith(sent) ? current.slice(sent.length) : current;
}

/**
 * The aria label of Send or Stop (#173), which Obsidian also shows as a
 * tooltip: the reason a shut button is shut, else the words only when the
 * floating style shows the icon alone. Null for none, where the button's
 * own words say it.
 */
export function sendButtonLabel(
	words: string,
	blocked: string | null,
	style: PromptBoxStyle,
	alwaysIcons = false,
): string | null {
	if (blocked) return blocked;
	return alwaysIcons || iconsOnly(style) ? words : null;
}

export { SEND_TWICE_WARNING };

/** What the line says once a prompt that was not confirmed turns out delivered (spec 0.12.0, §10.3). */
export const PROMPT_DELIVERED = 'This message was delivered.';

/** What a failed send says, with herdr's own message in the tail. */
export function sendFailureMessage(error: unknown): string {
	const reason = error instanceof Error ? error.message : String(error);
	return `Gjetr: could not send the prompt (${reason})`;
}

/** The box, its button and the one send path they share. */
export class PromptBox {
	private readonly options: PromptBoxOptions;
	private readonly component = new Component();
	private rootEl: HTMLElement | null = null;
	private inputEl: HTMLTextAreaElement | null = null;
	private buttonEl: HTMLButtonElement | null = null;
	/** The send button's words, beside its icon (#173). */
	private buttonLabelEl: HTMLElement | null = null;
	/** Send's icon, which the style picks (`drawIcons`). */
	private sendIconEl: HTMLElement | null = null;
	private readonly drawnIcons: { send?: string } = {};
	/** Stop, for a sender that can interrupt (ADR-0007); null otherwise. */
	private stopEl: HTMLButtonElement | null = null;
	private hintEl: HTMLElement | null = null;
	/** The `+` and its hidden file input, with {@link PromptBoxOptions.plusItems} or `imagePicker`. */
	private attachEl: HTMLButtonElement | null = null;
	private fileEl: HTMLInputElement | null = null;
	/** The toolbar strip under the text area (#173), and in the rounded style around it too ({@link placeForStyle}). */
	private toolbarEl: HTMLElement | null = null;
	/** The one border round the text and the strip. */
	private cardEl: HTMLElement | null = null;
	/** Stop and Send, and in every style but the rounded one the `+` before them. */
	private controlsEl: HTMLElement | null = null;
	/** Whether the text area and the `+` sit as the rounded style has them; null before the first placing. */
	private placedRounded: boolean | null = null;
	/** Whether the empty rounded box is folded. */
	private readonly fold = new BoxFold({
		enabled: () => this.options.fold?.() ?? true,
		focused: () => {
			const active = this.cardEl?.ownerDocument?.activeElement;
			return active ? Boolean(this.cardEl?.contains(active)) : this.inputFocused;
		},
		draw: (folded) => this.cardEl?.toggleClass('herdr-is-folded', folded),
	});
	/** What belongs to the box though it sits outside it ({@link keepFocusOn}). */
	private beside: HTMLElement[] = [];
	/** Where the session bar goes in the strip, before Stop and Send (#173). */
	private barSlotEl: HTMLElement | null = null;
	/** True while the waiting card stands in for the box. */
	private standingIn = false;
	private boxStyle: PromptBoxStyle = DEFAULT_PROMPT_BOX_STYLE;
	/** What `onInput` hung on the text area; null when nothing did. */
	private attachment: PromptInputHandle | null = null;
	/** Images waiting to go with the next prompt (#144), in the order added. */
	private images: PromptImage[] = [];
	/** The strip that shows them, above the text area. */
	private imagesEl: HTMLElement | null = null;
	/**
	 * What became of the last send, over the box (spec 0.12.0, §10.3,
	 * §21.5): "Added to the running turn", or a prompt not confirmed as sent
	 * with "Try again" and "Send anyway". Hidden while there is nothing to say.
	 */
	private receiptEl: HTMLElement | null = null;
	/** The receipt's own listeners, gone with the line. */
	private receiptComponent: Component | null = null;
	/** The intent "Send anyway" on the receipt is for; null when the line offers none. */
	private receiptAnyway: string | null = null;
	/** Whether the line came from the sender's own record ({@link PromptSender.unconfirmed}), which a redraw keeps in step. */
	private receiptFromSender = false;
	/** Whether the line offers "Send anyway" for {@link receiptAnyway}. */
	private receiptOffers = false;
	/** The strip's remove buttons' listeners, replaced on every draw. */
	private imagesComponent: Component | null = null;
	private status: AgentStatus = 'unknown';
	/** True from the moment a send starts until herdr has answered it. */
	private sending = false;
	/** Whether the text area has the focus, from its own focus and blur. */
	private inputFocused = false;
	/** The mic and its recording bar (#195), with {@link PromptBoxOptions.voice}. */
	private voiceInput: VoiceInput | null = null;
	/** Where the last live voice write left the caret, so it keeps following. */
	private voiceCaret = -1;

	constructor(options: PromptBoxOptions) {
		this.options = options;
	}

	/** Builds the box inside `parentEl`. Called once, from the surface's attach. */
	mount(parentEl: HTMLElement): void {
		this.component.load();
		// `herdr-native-sizer`: the box sits at the width of the prose above it
		// when the vault asks for a readable line width (#117).
		const root = parentEl.createDiv({
			cls: ['herdr-native-prompt-box', 'herdr-native-sizer', promptBoxStyleClass(this.boxStyle)],
		});
		this.receiptEl = root.createDiv({ cls: ['herdr-native-prompt-receipt', 'herdr-is-hidden'], attr: { role: 'status' } });
		// One box (#173): what is typed, then the strip, inside one border.
		const card = root.createDiv({ cls: 'herdr-native-prompt-card' });
		// Images waiting to be sent (#144), above the text they go with.
		this.imagesEl = card.createDiv({ cls: ['herdr-native-prompt-images', 'herdr-is-hidden'] });
		const inputEl = card.createEl('textarea', {
			cls: 'herdr-native-prompt-input',
			// The placeholder is gone once something is typed; the label is not.
			// `rows` is what sizes the box where `field-sizing` is not supported.
			attr: { rows: '2', placeholder: 'Message the agent…', 'aria-label': 'Message the agent' },
		});
		// The strip: the session bar's slot, then Stop and Send at its end.
		const toolbar = card.createDiv({ cls: 'herdr-native-prompt-toolbar' });
		this.toolbarEl = toolbar;
		this.barSlotEl = toolbar.createDiv({ cls: 'herdr-native-prompt-bar-slot' });
		const controls = toolbar.createDiv({ cls: 'herdr-native-prompt-controls' });
		this.cardEl = card;
		this.controlsEl = controls;
		this.hintEl = null;
		// The `+` in every style, on desktop as on a phone (Lasse, 2026-11-30):
		// its menu attaches images and holds the permission mode.
		if (this.options.imagePicker || this.options.plusItems) this.mountPicker(controls);
		// An icon and words: the floating style shows the icon alone, and the
		// aria label says what it does.
		if (this.options.sender.interrupt) {
			const stopEl = controls.createEl('button', { cls: 'herdr-native-prompt-stop' });
			setIcon(stopEl.createSpan({ cls: 'herdr-native-prompt-icon' }), 'square');
			stopEl.createSpan({ cls: 'herdr-native-prompt-label', text: 'Stop' });
			this.stopEl = stopEl;
			this.component.registerDomEvent(stopEl, 'click', () => {
				void this.interrupt();
			});
		}
		const buttonEl = controls.createEl('button', { cls: ['herdr-native-prompt-send', 'mod-cta'] });
		this.sendIconEl = buttonEl.createSpan({ cls: 'herdr-native-prompt-icon' });
		this.buttonLabelEl = buttonEl.createSpan({ cls: 'herdr-native-prompt-label', text: 'Send' });
		this.rootEl = root;
		this.inputEl = inputEl;
		this.buttonEl = buttonEl;
		if (this.options.voice) this.mountVoice(card, controls, inputEl);
		this.drawIcons();
		this.component.registerDomEvent(buttonEl, 'click', () => {
			void this.send();
		});
		// A touch press on any of the box's controls leaves the focus in the
		// text area (`keepsTypingFocus`): the keyboard stays up, the box stays
		// open, and the control stays under the finger.
		this.component.registerDomEvent(inputEl, 'focus', () => {
			this.inputFocused = true;
			this.markEmpty();
			this.fold.entered(true);
		});
		this.component.registerDomEvent(inputEl, 'blur', () => {
			this.inputFocused = false;
			// What a suggestion wrote while the box had the focus counts now.
			this.markEmpty();
		});
		const coarse = this.options.coarsePointer ?? (() => coarsePointerAt(inputEl));
		this.component.registerDomEvent(card, 'focusin', () => this.fold.entered(false));
		this.component.registerDomEvent(card, 'focusout', (event: FocusEvent) => {
			const to = asElement(event.relatedTarget);
			if (to && card.contains(to)) return;
			this.fold.left(inputEl.ownerDocument?.hasFocus?.() === false);
		});
		// The whole toolbar: Send and Stop, the session bar's pickers in its
		// slot, the `+` and the attach button.
		this.keepFocusOn(toolbar);
		// Anywhere in the window: a shortcut before the box is focused tells too.
		const doc = inputEl.ownerDocument as Document | undefined;
		if (doc) {
			this.component.registerDomEvent(doc, 'keydown', (event: KeyboardEvent) => void noteKeyboardKey(event));
			// Seen on the way down, before what is pressed can take itself away.
			this.component.registerDomEvent(doc, 'pointerdown', (event: PointerEvent) => this.fold.pressed(this.belongs(event.target)), { capture: true });
			this.component.registerDomEvent(doc, 'pointerup', () => this.fold.released(false), { capture: true });
			this.component.registerDomEvent(doc, 'pointercancel', () => this.fold.released(true), { capture: true });
		}
		this.component.registerDomEvent(inputEl, 'keydown', (event: KeyboardEvent) => {
			const keyboardSeen = noteKeyboardKey(event);
			// The popover owns the enter while it is open: it picks a suggestion
			// with it (#98), and the prompt is not finished yet.
			if (this.attachment?.isShowing?.()) return;
			if (event.key !== 'Enter') return;
			const newline = returnIsNewline(this.options.returnKey?.() ?? 'auto', coarse(), keyboardSeen);
			if (!isSendKey(event, newline)) return;
			event.preventDefault();
			void this.send();
		});
		this.component.registerDomEvent(inputEl, 'input', () => {
			this.dropManualHeight();
			this.markEmpty();
		});
		this.component.registerDomEvent(inputEl, 'paste', (event: ClipboardEvent) => {
			const files = pastedImages(event.clipboardData);
			if (!files.length) return;
			const reason = this.imagesRefused();
			if (reason) {
				this.notify(imagesRefusedMessage(reason));
				return;
			}
			event.preventDefault();
			void this.attachImages(files);
		});
		// A file dragged over the box may be dropped on it. Anything else
		// dragged (text, a note's link) is the text area's, as always.
		// Not while the waiting card stands in: only the strip shows then, and
		// an image dropped on it would go, unseen, with the next prompt.
		this.component.registerDomEvent(root, 'dragover', (event: DragEvent) => {
			if (this.standingIn || !carriesFiles(event.dataTransfer)) return;
			event.preventDefault();
			root.addClass('herdr-is-drop-target');
		});
		this.component.registerDomEvent(root, 'dragleave', () => root.removeClass('herdr-is-drop-target'));
		this.component.registerDomEvent(root, 'drop', (event: DragEvent) => {
			root.removeClass('herdr-is-drop-target');
			if (this.standingIn) return;
			const files = transferFiles(event.dataTransfer);
			if (!files.length) return;
			// Never the browser's own drop: it would type the file's path.
			event.preventDefault();
			const reason = this.imagesRefused();
			if (reason) {
				this.notify(imagesRefusedMessage(reason));
				return;
			}
			void this.attachImages(files);
		});
		this.placeForStyle();
		this.markEmpty();
		this.render();
		const attachment = this.options.onInput?.(inputEl);
		this.attachment =
			typeof attachment === 'function' ? { close: attachment } : (attachment ?? null);
	}

	/**
	 * The mic before Stop and Send, and its recording bar at the top of the
	 * card (#195). The box only says where a transcript goes and how to send:
	 * the voice input is the same component a terminal can mount.
	 */
	private mountVoice(card: HTMLElement, controls: HTMLElement, inputEl: HTMLTextAreaElement): void {
		const voice = this.options.voice;
		if (!voice) return;
		const voiceInput = new VoiceInput({
			voice,
			host: {
				box: {
					read: () => this.inputEl?.value ?? '',
					write: (value, caret) => this.writeVoiceText(value, caret),
				},
				send: () => void this.send(),
				keyTarget: inputEl,
				// Desktop only (#196): on a phone a focused box opens the keyboard.
				...(Platform.isMobile ? {} : { focus: () => this.inputEl?.focus() }),
			},
			// The dictation command acts here when focus is in the box or its view is active.
			focusRoot: () => this.rootEl,
		});
		voiceInput.mountButton(controls, this.stopEl ?? this.buttonEl);
		voiceInput.mountBar(card, this.imagesEl);
		// The rounded card stays open while a take runs or waits in its bar.
		voiceInput.controller.subscribe(() => this.markEmpty());
		this.voiceInput = voiceInput;
	}

	/**
	 * The voice input wrote the box (#201): its pending span changed or
	 * landed. The caret stays where the user had it when that is still in
	 * the text.
	 */
	private writeVoiceText(value: string, caret?: number): void {
		const inputEl = this.inputEl;
		if (!inputEl) return;
		const { selectionStart, selectionEnd } = inputEl;
		const before = inputEl.value;
		// The caret follows live text while it sits where the text grows: at
		// the end of the box, or where the last live write left it. A caret
		// the user put elsewhere stays.
		const following =
			typeof caret === 'number' &&
			selectionStart === selectionEnd &&
			(selectionEnd === before.length || selectionEnd === this.voiceCaret);
		inputEl.value = value;
		if (typeof inputEl.setSelectionRange === 'function') {
			if (following && typeof caret === 'number') {
				inputEl.setSelectionRange(caret, caret);
				this.voiceCaret = caret;
				if (caret === value.length) inputEl.scrollTop = inputEl.scrollHeight;
			} else if (typeof selectionStart === 'number' && typeof selectionEnd === 'number' && selectionEnd <= value.length) {
				inputEl.setSelectionRange(selectionStart, selectionEnd);
			}
		}
		this.markEmpty();
	}

	/**
	 * The attach button (an icon, with its words for a screen reader) and the
	 * file input it opens, which takes images only and several at once. The
	 * input is hidden by its class, never `display: none`, which some
	 * WebViews will not open a picker for.
	 */
	private mountPicker(controls: HTMLElement): void {
		const fileEl = controls.createEl('input', {
			cls: 'herdr-native-prompt-file',
			attr: { type: 'file', accept: 'image/*', multiple: '', tabindex: '-1', 'aria-hidden': 'true' },
		});
		// A menu in every style (Lasse, 2026-11-30): images and the permission mode.
		const attachEl = controls.createEl('button', {
			cls: 'herdr-native-prompt-attach',
			attr: { 'aria-label': 'Attach images or change the permission mode', 'aria-haspopup': 'menu' },
		});
		setIcon(attachEl.createSpan({ cls: 'herdr-native-prompt-icon' }), 'plus');
		this.fileEl = fileEl;
		this.attachEl = attachEl;
		this.component.registerDomEvent(attachEl, 'click', (event: MouseEvent) => {
			if (this.standingIn) return;
			void this.openPlusMenu(event);
		});
		this.component.registerDomEvent(fileEl, 'change', () => {
			const files = Array.from(fileEl.files ?? []) as ImageFile[];
			// The same photo picked again is a change too.
			fileEl.value = '';
			if (files.length) void this.attachImages(files);
		});
	}

	/** Opens the device's image picker, or says why no image may be attached now. */
	private pickImages(): void {
		const reason = this.imagesRefused();
		if (reason) {
			this.notify(imagesRefusedMessage(reason));
			return;
		}
		this.fileEl?.click();
	}

	/**
	 * The `+`, in every style: attaching images, then what
	 * {@link PromptBoxOptions.plusItems} adds (the permission mode).
	 */
	private async openPlusMenu(event: MouseEvent): Promise<void> {
		const at = { x: event.clientX, y: event.clientY };
		const more = (await this.options.plusItems?.()) ?? null;
		if (!this.rootEl) return;
		const menu = new Menu();
		menu.addItem((item) =>
			item
				.setSection('herdr-attach')
				.setTitle('Attach images')
				.setIcon('image-plus')
				.onClick(() => this.pickImages()),
		);
		more?.(menu);
		menu.showAtPosition(at);
	}

	/**
	 * Keeps the rounded box unfolded while `open`: the session bar's context
	 * breakdown sits in the box and would fold away with it.
	 */
	keepOpen(open: boolean): void {
		this.fold.keep(open);
	}

	/** Whether a press on `target` is one in the box, or in what belongs to it. */
	private belongs(target: EventTarget | null): boolean {
		const el = asElement(target);
		if (!el) return false;
		return Boolean(this.rootEl?.contains(el)) || this.beside.some((each) => each.contains(el)) || el.closest(OVERLAYS) !== null;
	}

	/** Drops the box and every listener on it. Idempotent. */
	destroy(): void {
		this.fold.destroy();
		this.beside = [];
		this.voiceInput?.destroy();
		this.voiceInput = null;
		this.attachEl = null;
		this.fileEl = null;
		this.attachment?.close();
		this.attachment = null;
		this.imagesComponent?.unload();
		this.imagesComponent = null;
		this.imagesEl = null;
		this.images = [];
		this.receiptComponent?.unload();
		this.receiptComponent = null;
		this.receiptEl = null;
		this.component.unload();
		this.rootEl?.remove();
		this.rootEl = null;
		this.inputEl = null;
		this.buttonEl = null;
		this.buttonLabelEl = null;
		this.stopEl = null;
		this.hintEl = null;
		this.toolbarEl = null;
		this.barSlotEl = null;
		this.cardEl = null;
		this.controlsEl = null;
		this.placedRounded = null;
	}

	/**
	 * Where the session bar goes (#173): the toolbar strip's start, before
	 * Stop and Send. Null until mounted.
	 */
	get barSlot(): HTMLElement | null {
		return this.barSlotEl;
	}

	/**
	 * Send's icon for the style: the rounded style is Claude's phone app's
	 * arrow, the others the icon the surface asked for. Attach is that app's
	 * `+` in every style, drawn once with the button.
	 */
	private drawIcons(): void {
		const rounded = this.boxStyle === 'rounded';
		const send = rounded ? 'arrow-up' : (this.options.sendIcon ?? 'arrow-up');
		if (this.sendIconEl && this.drawnIcons.send !== send) {
			this.sendIconEl.empty();
			setIcon(this.sendIconEl, send);
			this.drawnIcons.send = send;
		}
	}

	/**
	 * Where the text area, the hint and the `+` sit for the style.
	 *
	 * The rounded style is one wrapping row (styles.css): the text area, the
	 * hint, the `+`, the session bar's slot, then Stop and Send, all in the
	 * strip, the text on a line of its own while the box is open. So the
	 * empty box folds to one line of `+`, text, Stop and Send by its own
	 * classes alone, without `display: contents`, which Obsidian's community
	 * review flags. The other styles keep the text area above the strip and
	 * the `+` with Stop and Send.
	 *
	 * Moved only when the style changes between the two: a move takes the
	 * focus out of the text area.
	 */
	private placeForStyle(): void {
		const rounded = this.boxStyle === 'rounded';
		if (this.placedRounded === rounded) return;
		const { cardEl: card, toolbarEl: toolbar, barSlotEl: barSlot, controlsEl: controls, inputEl } = this;
		if (!card || !toolbar || !barSlot || !controls || !inputEl) return;
		this.placedRounded = rounded;
		const attachEl = this.attachEl;
		if (rounded) {
			toolbar.insertBefore(inputEl, barSlot);
			if (this.hintEl) toolbar.insertBefore(this.hintEl, barSlot);
			if (attachEl) toolbar.insertBefore(attachEl, barSlot);
		} else {
			card.insertBefore(inputEl, toolbar);
			if (this.hintEl) card.insertBefore(this.hintEl, toolbar);
			if (attachEl) controls.insertBefore(attachEl, this.stopEl ?? this.buttonEl);
		}
	}

	/** Where the hint goes: after the text area, wherever the style has put that. */
	private placeHint(hintEl: HTMLElement): void {
		const { cardEl: card, toolbarEl: toolbar, barSlotEl: barSlot } = this;
		if (this.placedRounded && toolbar && barSlot) toolbar.insertBefore(hintEl, this.attachEl ?? barSlot);
		else if (card && toolbar) card.insertBefore(hintEl, toolbar);
	}

	/**
	 * Whether nothing is typed, no image waits and no take runs: only then may
	 * the rounded box fold.
	 */
	private markEmpty(): void {
		const inputEl = this.inputEl;
		if (!inputEl) return;
		const dictating = this.voiceInput?.active ?? false;
		this.fold.setEmpty(inputEl.value === '' && this.images.length === 0 && !dictating);
	}

	/** The box style setting changed (#173): one class swapped, nothing drawn again. */
	setStyle(style: PromptBoxStyle): void {
		this.boxStyle = style;
		const root = this.rootEl;
		if (!root) return;
		for (const cls of PROMPT_BOX_STYLE_CLASSES) root.toggleClass(cls, cls === promptBoxStyleClass(style));
		this.placeForStyle();
		this.drawIcons();
		// The floating style shows icons alone, which then need their words.
		this.render();
	}

	/** Ends the running turn through the sender; a failure is a notice. */
	async interrupt(): Promise<void> {
		const sender = this.options.sender;
		if (!sender.interrupt || this.status !== 'working') return;
		if (sender.canInterrupt && !sender.canInterrupt(this.options.paneId())) return;
		try {
			await sender.interrupt(this.options.paneId());
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			this.notify(`Gjetr: could not stop the turn (${reason})`);
		}
	}

	/**
	 * Takes the text area off screen while the waiting card stands in its
	 * place (#99), and brings it back when the block is over.
	 *
	 * What stays is the toolbar strip, under the card (#173): the session
	 * bar's pickers and readout are in it, and they stay in sight while the
	 * agent asks something (#161). Stop and Send go with the text area.
	 *
	 * A class rather than a removal, and never an inline style (Obsidian
	 * guidelines): the draft in the box is the only copy of what the user wrote,
	 * so it has to survive a block it was typed through.
	 */
	setHidden(hidden: boolean): void {
		this.standingIn = hidden;
		this.fold.cover(hidden);
		this.rootEl?.toggleClass(STANDING_IN_CLASS, hidden);
		if (hidden) this.rootEl?.removeClass('herdr-is-drop-target');
	}

	/**
	 * Puts the cursor in the text area (#145). False when there is none to
	 * take it: not mounted, hidden behind the waiting card, or locked because
	 * there is no agent.
	 */
	focus(): boolean {
		if (!this.canFocus()) return false;
		this.inputEl?.focus();
		return true;
	}

	/** Whether {@link focus} would take; see there. */
	canFocus(): boolean {
		const inputEl = this.inputEl;
		return Boolean(inputEl && !inputEl.disabled && this.rootEl && !this.standingIn);
	}

	/** herdr's view of the agent changed; the button follows it. */
	setStatus(status: AgentStatus): void {
		if (status === this.status) return;
		this.status = status;
		this.render();
	}

	/** The text as typed, for the suggest and for tests. */
	get text(): string {
		return this.inputEl?.value ?? '';
	}

	/** What is written and attached and not sent yet; null when the box is empty. */
	draft(): PromptDraft | null {
		const text = this.text;
		if (text === '' && this.images.length === 0) return null;
		return { text, images: [...this.images] };
	}

	/** The images waiting to go with the next prompt, for tests. */
	get attachedImages(): readonly PromptImage[] {
		return this.images;
	}

	/**
	 * Why no image may be attached now, or null when one may: the sender's
	 * reason first, then a box that is locked because there is no agent.
	 */
	imagesRefused(): string | null {
		const reason = imagesUnavailable(this.options.sender, this.options.paneId());
		if (reason) return reason;
		const hint = promptBoxState(this.status).hint;
		return hint ? hint.replace(/\.$/, '').toLowerCase() : null;
	}

	/**
	 * Reads pasted or dropped files and puts the images among them in the
	 * strip. A file that is no image Claude takes, or too large, is a notice
	 * and is left out; the others are attached.
	 */
	async attachImages(files: readonly ImageFile[]): Promise<void> {
		const read = this.options.readFile ?? fileBase64;
		const prepare = this.options.prepareImage;
		for (const picked of files) {
			// A photo made fit first: scaled down under the cap, its metadata gone.
			const file = prepare ? await prepare(picked).catch(() => picked) : picked;
			if (!this.imagesEl) return;
			const problem = imageFileProblem(file);
			if (problem) {
				this.notify(`Gjetr: ${problem}.`);
				continue;
			}
			if (this.images.length >= MAX_PROMPT_IMAGES) {
				this.notify(`Gjetr: a prompt takes at most ${MAX_PROMPT_IMAGES} images.`);
				break;
			}
			let data: string;
			try {
				data = await read(file);
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				this.notify(`Gjetr: could not read ${file.name || 'the image'} (${reason})`);
				continue;
			}
			// The box went while the file was read.
			if (!this.imagesEl) return;
			this.images = [...this.images, { mediaType: file.type, data, name: file.name || 'Pasted image' }];
			this.renderImages();
		}
	}

	/** Takes one waiting image out of the strip. */
	removeImage(image: PromptImage): void {
		const next = this.images.filter((candidate) => candidate !== image);
		if (next.length === this.images.length) return;
		this.images = next;
		this.renderImages();
	}

	/** Draws the strip of waiting images; hidden while there are none. */
	private renderImages(): void {
		const stripEl = this.imagesEl;
		if (!stripEl) return;
		this.imagesComponent?.unload();
		this.imagesComponent = null;
		stripEl.empty();
		stripEl.toggleClass('herdr-is-hidden', this.images.length === 0);
		this.markEmpty();
		if (!this.images.length) return;
		const component = new Component();
		component.load();
		this.imagesComponent = component;
		for (const image of this.images) {
			const itemEl = stripEl.createDiv({ cls: 'herdr-native-prompt-image' });
			itemEl.createEl('img', {
				cls: 'herdr-native-prompt-image-thumb',
				attr: { src: imageDataUrl(image.mediaType, image.data), alt: image.name },
			});
			const removeEl = itemEl.createEl('button', {
				cls: 'herdr-native-prompt-image-remove',
				text: '×',
				attr: { 'aria-label': `Remove ${image.name}` },
			});
			component.registerDomEvent(removeEl, 'click', () => this.removeImage(image));
		}
	}

	/**
	 * Sends what is in the box, if anything, and if the status allows it.
	 *
	 * The box is emptied only once herdr has taken the text: a failure keeps it,
	 * with a notice saying what herdr said. The prompt shows as a pending row
	 * from the moment it goes ({@link PromptBoxOptions.pending}).
	 */
	async send(anyway?: { sendAnyway: string }): Promise<void> {
		const inputEl = this.inputEl;
		if (!inputEl || this.sending) return;
		// Send while a take runs: transcribe it, then send with its words (#195).
		if (!anyway && this.voiceInput?.stopAndSend()) return;
		if (!promptBoxState(this.status).enabled) return;
		// A prompt found delivered since the last draw clears its unchanged draft first: Enter never sends it again (§10.3).
		if (!anyway) this.syncUnconfirmed();
		const text = inputEl.value;
		// A picture may go alone (#144); nothing at all is no prompt.
		const images = this.images;
		if (text.trim() === '' && !images.length) return;
		// "Send anyway" only for a prompt the sender still holds unconfirmed: one found delivered since is not sent again.
		const record = anyway && this.options.sender.unconfirmed ? this.options.sender.unconfirmed(this.options.paneId()) : undefined;
		if (anyway && record !== undefined && (record?.intentId !== anyway.sendAnyway || record.sendAnyway === false)) {
			this.render();
			return;
		}
		const queue = this.options.queue?.() ?? null;
		// "Send anyway" is the user's own act on an unconfirmed prompt (§10.3): it
		// goes now, past the queue and the pane gate.
		if (!anyway && queue?.holds(this.status)) {
			this.showReceipt(null);
			// Held, not sent (#159): the row is the copy now, so the box empties.
			queue.add(text, images);
			inputEl.value = '';
			this.dropManualHeight();
			this.images = [];
			this.renderImages();
			return;
		}
		// The pane gate (review of #169): while the session bar drives one of
		// Claude's pickers, or one may still be open, nothing is typed into
		// the pane. The text stays; the bar says why.
		const blocked = anyway ? null : this.blocked();
		if (blocked) {
			this.notify(sendFailureMessage(new Error(blocked)));
			return;
		}
		// What the last send said is over once the next one goes; a barred one leaves it standing.
		this.showReceipt(null);
		this.sending = true;
		this.render();
		// Shown at once as a row that is not the transcript yet; the turn
		// itself is drawn when the transcript says it opened (ADR-0003).
		const pending = this.options.pending?.(text, images.length) ?? null;
		try {
			const paneId = this.options.paneId();
			const sent = anyway
				? await this.options.sender.send(paneId, text, images.length ? images : undefined, anyway)
				: images.length
					? await this.options.sender.send(paneId, text, images)
					: await this.options.sender.send(paneId, text);
			pending?.sent();
			if (sent?.note) this.showReceipt({ text: sent.note });
			// Only what went out is taken out of the box: typing stays enabled
			// during the request, so anything composed meanwhile is the user's
			// next prompt, not this one.
			if (this.inputEl) {
				this.inputEl.value = remainingDraft(this.inputEl.value, text);
				this.dropManualHeight();
				this.markEmpty();
			}
			// The same for images: one added while this went out stays.
			if (images.length) {
				this.images = this.images.filter((image) => !images.includes(image));
				this.renderImages();
			}
		} catch (error) {
			pending?.failed();
			// Not known to have arrived (§10.3): the text stays, and only the user sends it again.
			if (error instanceof PromptUnconfirmed) {
				this.showReceipt({ text: error.message, anyway: error.intentId, offer: error.sendAnyway });
				// Where the sender keeps the record (§10.3), the line follows it: proof of delivery later takes Send anyway away.
				this.receiptFromSender = this.options.sender.unconfirmed !== undefined;
			} else this.notify(sendFailureMessage(error));
		} finally {
			this.sending = false;
			this.render();
		}
	}

	/**
	 * Says what became of the last send over the box, or nothing for null.
	 * With `anyway`, the prompt is not confirmed as sent: "Send anyway" sends
	 * the box's text again, saying in so many words that it may arrive twice.
	 */
	private showReceipt(receipt: { text: string; anyway?: string; offer?: boolean } | null): void {
		const el = this.receiptEl;
		if (!el) return;
		this.receiptComponent?.unload();
		this.receiptComponent = null;
		this.receiptAnyway = receipt?.anyway ?? null;
		this.receiptOffers = receipt?.anyway !== undefined && receipt.offer !== false;
		this.receiptFromSender = false;
		el.empty();
		el.toggleClass('herdr-is-hidden', receipt === null);
		if (!receipt) return;
		el.createSpan({ cls: 'herdr-native-prompt-receipt-text', text: receipt.text });
		const intentId = receipt.anyway;
		if (intentId === undefined) return;
		const component = new Component();
		component.load();
		this.receiptComponent = component;
		// "Try again": the agent is asked whether it has the prompt; one found clears the line on the next draw.
		const sender = this.options.sender;
		if (sender.recheck) {
			const againEl = el.createEl('button', { cls: 'herdr-native-prompt-try-again', text: 'Try again' });
			component.registerDomEvent(againEl, 'click', () => {
				void (sender.recheck?.(this.options.paneId(), intentId) ?? Promise.resolve(false)).then(
					() => this.render(),
					() => this.render(),
				);
			});
		}
		// Not offered where the agent takes no "Send anyway" now (a first message only Codex settles, §21.1).
		if (receipt.offer === false) return;
		el.createSpan({ cls: 'herdr-native-prompt-receipt-warning', text: SEND_TWICE_WARNING });
		const buttonEl = el.createEl('button', { cls: 'herdr-native-prompt-send-anyway', text: 'Send anyway' });
		component.registerDomEvent(buttonEl, 'click', () => {
			void this.send({ sendAnyway: intentId });
		});
	}

	/**
	 * Puts a queued row back to be edited (#159): its text before whatever is
	 * in the box already, which is never thrown away, and its images with the
	 * ones waiting, up to the most a prompt takes.
	 */
	restore(text: string, images: readonly PromptImage[] = [], focus = true): void {
		const inputEl = this.inputEl;
		if (!inputEl) return;
		const draft = inputEl.value;
		inputEl.value = draft.trim() === '' ? text : text === '' ? draft : `${text}\n${draft}`;
		this.markEmpty();
		const room = MAX_PROMPT_IMAGES - this.images.length;
		if (room < images.length) this.notify(`Gjetr: a prompt takes at most ${MAX_PROMPT_IMAGES} images.`);
		if (images.length && room > 0) {
			this.images = [...images.slice(0, room), ...this.images];
			this.renderImages();
		}
		if (focus && this.canFocus()) inputEl.focus();
	}

	/** Draws the button again: the pane gate opened or shut (review of #169). */
	refresh(): void {
		this.render();
	}

	/**
	 * Keeps "Send anyway" in step with the sender's record of an unconfirmed
	 * prompt (spec 0.12.0, §10.3): a box mounted after the loss shows it, and
	 * a line the record put up, or a send of this box to a sender that keeps
	 * one, goes once the record has none. Where the sender says that prompt
	 * was delivered after all (§10.3), the line says so instead, and a draft
	 * still the same as the prompt is cleared. A sender with no record leaves
	 * a send's line until the next send, as it always did.
	 */
	private syncUnconfirmed(): void {
		const sender = this.options.sender;
		if (!sender.unconfirmed || this.sending || !this.receiptEl) return;
		const now = sender.unconfirmed(this.options.paneId());
		if (now) {
			const offer = now.sendAnyway !== false;
			if (this.receiptAnyway === now.intentId && this.receiptOffers === offer) return;
			this.showReceipt({ text: now.message, anyway: now.intentId, offer });
			this.receiptFromSender = true;
		} else if (this.receiptFromSender) {
			const intentId = this.receiptAnyway;
			const delivered = intentId !== null ? (sender.delivered?.(this.options.paneId(), intentId) ?? null) : null;
			if (!delivered) {
				this.showReceipt(null);
				return;
			}
			const inputEl = this.inputEl;
			if (inputEl && inputEl.value.trim() === delivered.text.trim()) {
				inputEl.value = '';
				this.dropManualHeight();
				this.markEmpty();
			}
			this.showReceipt({ text: PROMPT_DELIVERED });
		}
	}

	/** Why nothing may be typed into the pane now, from the sender; null when it may. */
	private blocked(): string | null {
		return this.options.sender.blocked?.(this.options.paneId()) ?? null;
	}

	/**
	 * Gives an emptied box its usual size back.
	 *
	 * A drag on the resizer is the browser writing a height on the element, and
	 * that height beats the CSS auto-grow for as long as it is there, which is
	 * what the user asked for. An empty box is a finished prompt, so the height
	 * goes with it — by removing what the browser wrote, never by writing one
	 * here (no inline styles, Obsidian guidelines).
	 */
	private dropManualHeight(): void {
		const inputEl = this.inputEl;
		if (!inputEl || inputEl.value !== '') return;
		inputEl.removeAttribute('style');
	}

	private notify(message: string): void {
		if (this.options.notify) {
			this.options.notify(message);
			return;
		}
		new Notice(message);
	}

	/** Draws the button and the hint for the status the box is in. */
	/**
	 * A press on a control in `el` leaves the focus in the text area
	 * (`keepsTypingFocus`): the keyboard stays up, and the control stays under
	 * the finger until its click lands. For the box's own strip, and for the
	 * buttons the view puts beside it (the queue's rows: `buttonsOnly`, so
	 * their text can still be pressed and selected), which belong to the box
	 * from then on: using them does not fold it. Listens until the box goes.
	 */
	keepFocusOn(el: HTMLElement, buttonsOnly = false): void {
		const inputEl = this.inputEl;
		if (!inputEl) return;
		this.beside.push(el);
		const coarse = this.options.coarsePointer ?? (() => coarsePointerAt(inputEl));
		this.component.registerDomEvent(el, 'pointerdown', (event: PointerEvent) => {
			if (buttonsOnly && !asElement(event.target)?.closest('button')) return;
			// The rounded style lays the text area and the hint out in the strip
			// (`placeForStyle`); a press on them is not a press on a control.
			if (event.target === inputEl || (this.hintEl !== null && event.target === this.hintEl)) return;
			if (keepsTypingFocus(event.pointerType, this.inputFocused, coarse())) event.preventDefault();
		});
		// A mouse, and WebKit after a tap: a button only, so what is drawn in the strip can be selected.
		this.component.registerDomEvent(el, 'mousedown', (event: MouseEvent) => {
			if (this.inputFocused && asElement(event.target)?.closest('button')) event.preventDefault();
		});
	}

	private render(): void {
		const root = this.rootEl;
		if (!root) return;
		this.fold.sync();
		const state = promptBoxState(this.status);
		this.syncUnconfirmed();
		// Only a running turn has anything to stop.
		const stopEl = this.stopEl;
		if (stopEl) {
			const reaches = this.options.sender.canInterrupt?.(this.options.paneId()) ?? true;
			stopEl.toggleClass('herdr-is-hidden', this.status !== 'working' || !reaches);
			const label = sendButtonLabel('Stop the running turn', null, this.boxStyle, this.options.iconsOnly === true);
			if (label) stopEl.setAttr('aria-label', label);
			else stopEl.removeAttribute('aria-label');
		}
		if (this.buttonEl) {
			const blocked = this.blocked();
			this.buttonLabelEl?.setText(state.label);
			this.buttonEl.disabled = !state.enabled || this.sending || blocked !== null;
			// A label only where the button does not show its words already:
			// the floating style's icon alone (#173), or a reason it is shut.
			const label = sendButtonLabel(state.label, blocked, this.boxStyle, this.options.iconsOnly === true);
			if (label) this.buttonEl.setAttr('aria-label', label);
			else this.buttonEl.removeAttribute('aria-label');
		}
		// A blocked agent can still be typed at, so only "no agent" locks the
		// text itself.
		if (this.inputEl) this.inputEl.disabled = state.hint !== '';
		this.voiceInput?.setEnabled(state.hint === '');
		if (!state.hint) {
			this.hintEl?.remove();
			this.hintEl = null;
			return;
		}
		if (!this.hintEl) {
			// In the box, between the text area and the strip.
			const hintEl = root.createDiv({ cls: 'herdr-native-prompt-hint' });
			this.placeHint(hintEl);
			this.hintEl = hintEl;
		}
		this.hintEl.setText(state.hint);
	}
}
