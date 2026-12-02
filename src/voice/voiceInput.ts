/**
 * The voice input (issue #195): one mic button and one recording bar, the
 * same whatever the backend and on every device.
 *
 * It is a component of its own, not part of the prompt box: the native
 * view's box mounts it now, and a terminal surface can mount it later, where
 * Claude voice's text arrives in Claude's own prompt. Its only inputs are the
 * voice service (`./service.ts`, the active profile and its backend) and a
 * small {@link VoiceHost}: where a transcript goes, and how to send. A
 * backend that delivers to the agent needs neither.
 *
 * What it shows, from the controller's one state (`./controller.ts`):
 *
 * - the mic, hidden while no usable voice profile is active on this device;
 *   pressed while a take runs (`aria-pressed`), and a press then stops and
 *   puts the text in the box;
 * - while recording, the bar: Cancel, the elapsed time, a level meter, a
 *   word while the endpoint warms up, and Stop. Send in the host's own
 *   button stops and sends ({@link VoiceInput.stopAndSend}); nothing is ever
 *   sent unasked;
 * - while transcribing, the bar says so, with Cancel;
 * - a failure stays in the bar with Retry and Discard, never a toast, and
 *   the audio is kept until its text has landed;
 * - a take stopped by the app going to the background (a phone, where
 *   nothing records there) waits in the bar with Transcribe and Discard.
 *
 * The text in the box is only ever added to: a live take's text so far
 * (issue #201) is a pending span after it (`./pendingSpan.ts`), which the
 * stop finalises in place and Cancel or Discard removes; a take without
 * live text adds its transcript at the end when it lands. Record, cancel,
 * failure and retry leave whatever was typed, before or during the take,
 * as it is. A failed live take keeps its span until Retry replaces it or
 * Discard removes it.
 *
 * **Switching profiles** is on the mic itself, the same on every device: a
 * right click on a desktop, a long press on a touch screen, opens a menu of
 * this device's profiles, and a pick makes it the active one
 * ({@link VoiceService.setActive}).
 *
 * Guidelines: no `innerHTML`, no inline styles (the meter is classes),
 * every listener on a `Component` unloaded on {@link VoiceInput.destroy}.
 */

import { Component, Menu, setIcon } from 'obsidian';
import { clearTimer, setTimer, type HostTimer } from '../hostTimers';
import { bindLongPress, type LongPressTimers } from '../mobile/longPress';
import { menuProfiles, profileName } from './profiles';
import { VoiceController, type VoiceIntent, type VoiceState } from './controller';
import { MediaVoiceRecorder, windowMediaHost, type VoiceRecorder } from './recorder';
import type { VoiceService } from './service';
import type { VoiceResult } from './types';
import { PendingSpan, type TextBox } from './pendingSpan';

/** Where a voice input puts its result. */
export interface VoiceHost {
	/**
	 * The box's text, where live text shows as a pending span and a
	 * transcript lands. Left out where results go to the agent itself.
	 */
	box?: TextBox;
	/** Puts a transcript where the user writes, for a host without a {@link box}. */
	insert?(text: string): void;
	/** Sends what is written, after a stop-and-send. */
	send?(): void;
	/** The text area: Escape there cancels a running take, and its `input` events move the live text's range. */
	keyTarget?: HTMLElement;
}

export interface VoiceInputOptions {
	/** The plugin's voice service, read on every draw; null hides the mic. */
	voice: () => VoiceService | null;
	host: VoiceHost;
	/** A recorder per take; the window's microphone when left out. */
	recorder?: () => VoiceRecorder;
}

/** How many bars the level meter has. */
export const METER_BARS = 12;

/** How long "Nothing was heard." stays. */
const DISMISS_MS = 3000;

/** `m:ss`. */
export function formatElapsed(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/** How many of the meter's bars a level lights: none for silence, all at full voice. */
export function litBars(level: number, bars = METER_BARS): number {
	return Math.max(0, Math.min(bars, Math.round(level * bars)));
}

/**
 * The box's text with a transcript added: after a space where the text does
 * not end in whitespace already, and nothing of what was there changed.
 */
export function appendTranscript(current: string, transcript: string): string {
	const text = transcript.trim();
	if (!text) return current;
	if (current === '' || /\s$/.test(current)) return current + text;
	return `${current} ${text}`;
}

/** The long press's timers, on the host's (`../hostTimers`), so both halves time it alike. */
const PRESS_TIMERS: LongPressTimers = {
	set: (callback, ms) => setTimer(callback, ms) as unknown as number,
	clear: (handle) => clearTimer(handle as unknown as HostTimer),
	now: () => Date.now(),
};

/** A recorder that fails at once: there is no microphone API here. */
class MissingRecorder implements VoiceRecorder {
	start(): Promise<void> {
		return Promise.reject(new Error('this device has no microphone access'));
	}
	stop(): Promise<never> {
		return Promise.reject(new Error('not recording'));
	}
	abort(): void {}
	level(): number {
		return 0;
	}
	elapsedMs(): number {
		return 0;
	}
	onEnded(): void {}
}

/** The recorder on the window an element is in. */
export function recorderFor(el: HTMLElement | null): VoiceRecorder {
	const win = el?.ownerDocument?.defaultView ?? (typeof window === 'undefined' ? null : window);
	const host = win ? windowMediaHost(win) : null;
	return host ? new MediaVoiceRecorder(host) : new MissingRecorder();
}

export class VoiceInput {
	readonly controller: VoiceController;
	private readonly component = new Component();
	/** The bar's buttons, replaced with every change of phase. */
	private barComponent: Component | null = null;
	private buttonEl: HTMLButtonElement | null = null;
	private barEl: HTMLElement | null = null;
	private timeEl: HTMLElement | null = null;
	/** Text so far, from a backend that streams it. */
	private partialEl: HTMLElement | null = null;
	private meterBars: HTMLElement[] = [];
	private drawnPhase: string | null = null;
	private enabled = true;
	private dismissTimer: HostTimer | null = null;
	private readonly unsubscribe: (() => void)[] = [];
	/** The live text in the host's box, while a take has some. */
	private readonly span: PendingSpan | null;

	constructor(private readonly options: VoiceInputOptions) {
		this.span = options.host.box ? new PendingSpan(options.host.box) : null;
		this.controller = new VoiceController({
			source: () => this.options.voice()?.usable() ?? null,
			recorder: () => (options.recorder ?? options.voice()?.recorder ?? null)?.() ?? recorderFor(this.buttonEl),
			finalStage: (source) => this.options.voice()?.finalStage(source.profile) ?? null,
		});
		this.component.load();
		this.unsubscribe.push(this.controller.subscribe((state) => this.render(state)));
		this.unsubscribe.push(this.controller.onResult((result, intent) => this.land(result, intent)));
	}

	/** The mic, in `parent` before `before`. */
	mountButton(parent: HTMLElement, before: HTMLElement | null = null): void {
		const buttonEl = parent.createEl('button', {
			cls: 'herdr-voice-mic',
			attr: { 'aria-label': 'Start voice input', 'aria-pressed': 'false' },
		});
		setIcon(buttonEl, 'mic');
		if (before && before.parentElement === parent) parent.insertBefore(buttonEl, before);
		this.buttonEl = buttonEl;
		this.component.registerDomEvent(buttonEl, 'click', () => this.toggle());
		// The profile switcher: a right click, or a long press. Bound on the
		// parent, so the click a long press ends with never reaches the mic.
		this.component.register(
			bindLongPress(parent, {
				selector: '.herdr-voice-mic',
				timers: PRESS_TIMERS,
				onLongPress: (_target, at) => this.openSwitcher(at),
			}),
		);
		const voice = this.options.voice();
		if (voice) this.unsubscribe.push(voice.onChange(() => this.render(this.controller.state)));
		// A phone cannot record in the background: the take stops and waits.
		const doc = parent.ownerDocument as Document | undefined;
		if (doc && voice?.stopWhenHidden) {
			this.component.registerDomEvent(doc, 'visibilitychange', () => {
				if (doc.visibilityState === 'hidden') void this.controller.hold();
			});
		}
		const keyTarget = this.options.host.keyTarget;
		if (keyTarget) {
			this.component.registerDomEvent(keyTarget, 'keydown', (event: KeyboardEvent) => {
				if (event.key !== 'Escape') return;
				const { phase } = this.controller.state;
				if (phase !== 'starting' && phase !== 'recording' && phase !== 'transcribing') return;
				event.preventDefault();
				this.controller.cancel();
			});
			// Each edit the user makes, so the live text's range follows it.
			this.component.registerDomEvent(keyTarget, 'input', () => this.span?.sync());
		}
		this.render(this.controller.state);
	}

	/** The recording bar, in `parent` before `before`; hidden while idle. */
	mountBar(parent: HTMLElement, before: HTMLElement | null = null): void {
		const barEl = parent.createDiv({
			cls: ['herdr-voice-bar', 'herdr-is-hidden'],
			attr: { role: 'status', 'aria-live': 'polite' },
		});
		if (before && before.parentElement === parent) parent.insertBefore(barEl, before);
		this.barEl = barEl;
		this.drawnPhase = null;
		this.render(this.controller.state);
	}

	/** Whether a take is under way or waits in the bar. */
	get active(): boolean {
		return this.controller.busy || this.controller.state.message !== '';
	}

	/** Whether the host's text area is usable: the mic follows it. */
	setEnabled(enabled: boolean): void {
		if (this.enabled === enabled) return;
		this.enabled = enabled;
		this.render(this.controller.state);
	}

	/**
	 * The host's Send while a take runs or waits: stop (or transcribe what is
	 * kept) and send. True when it took the press; false leaves Send to the host.
	 */
	stopAndSend(): boolean {
		const { phase } = this.controller.state;
		if (phase === 'recording' || phase === 'held') {
			void this.controller.stop('send');
			return true;
		}
		// Sending now would go without the words still on their way.
		return phase === 'starting' || phase === 'transcribing';
	}

	private toggle(): void {
		const { phase } = this.controller.state;
		if (phase === 'recording') {
			void this.controller.stop('insert');
			return;
		}
		if (phase === 'starting') {
			this.controller.cancel();
			return;
		}
		if (this.controller.busy || !this.enabled) return;
		this.controller.dismiss();
		void this.controller.start();
	}

	/**
	 * This device's profiles as a menu at `at`: the active one checked, one
	 * that cannot be used now shown but not offered, one used only as a
	 * fallback left out, and a way to turn the mic off. A take already running keeps the profile it started on.
	 */
	openSwitcher(at: { x: number; y: number }): void {
		const voice = this.options.voice();
		if (!voice) return;
		const activeId = voice.activeId();
		const menu = new Menu();
		for (const { profile } of menuProfiles(voice.profiles(), activeId)) {
			const reason = voice.backend(profile).unavailable(profile);
			menu.addItem((item) =>
				item
					.setTitle(reason ? `${profileName(profile)} (not available)` : profileName(profile))
					.setChecked(profile.id === activeId)
					.setDisabled(reason !== null)
					.onClick(() => voice.setActive(profile.id)),
			);
		}
		menu.addSeparator();
		menu.addItem((item) =>
			item
				.setTitle('Turn voice input off')
				.setIcon('mic-off')
				.onClick(() => voice.setActive(null)),
		);
		menu.showAtPosition(at);
	}

	private land(result: VoiceResult, intent: VoiceIntent): void {
		const { host } = this.options;
		if (result.kind === 'text') {
			// In the pending span's place, or at the end without one.
			if (this.span) this.span.finish(result.text);
			else host.insert?.(result.text);
		} else {
			this.span?.remove();
		}
		if (intent === 'send') host.send?.();
	}

	/**
	 * The pending span follows the take's live text while it runs or waits
	 * on Retry; idle (cancelled, discarded) removes it. An ended take leaves
	 * it to the result landing just after ({@link land}); one that ended with
	 * nothing has had its live text cleared first.
	 */
	private follow(state: VoiceState): void {
		const span = this.span;
		if (!span) return;
		switch (state.phase) {
			case 'idle':
				span.remove();
				break;
			case 'done':
				break;
			default:
				if (state.partial !== '' || span.active) span.show(state.partial);
				break;
		}
	}

	/** Whether the mic shows: a usable profile, or a take still to finish. */
	private shown(): boolean {
		if (this.controller.busy) return true;
		return (this.options.voice()?.usable() ?? null) !== null;
	}

	private render(state: VoiceState): void {
		this.follow(state);
		const buttonEl = this.buttonEl;
		if (buttonEl) {
			const running = state.phase === 'starting' || state.phase === 'recording';
			buttonEl.toggleClass('herdr-is-hidden', !this.shown());
			// Red only once the microphone is really listening: speech before that is lost.
			buttonEl.toggleClass('herdr-is-recording', state.phase === 'recording');
			buttonEl.toggleClass('herdr-is-starting', state.phase === 'starting');
			buttonEl.setAttr('aria-pressed', running ? 'true' : 'false');
			buttonEl.setAttr(
				'aria-label',
				state.phase === 'starting' ? 'Starting the microphone, press to cancel' : running ? 'Stop and put the text in the box' : 'Start voice input',
			);
			buttonEl.disabled = !running && (!this.enabled || this.controller.busy);
		}
		this.renderBar(state);
	}

	private renderBar(state: VoiceState): void {
		const barEl = this.barEl;
		if (!barEl) return;
		const visible = state.phase !== 'idle' && !(state.phase === 'done' && !state.message);
		barEl.toggleClass('herdr-is-hidden', !visible);
		const key = `${state.phase}|${state.message}|${state.retryable}|${state.readiness ?? ''}|${state.stage}`;
		if (key !== this.drawnPhase) {
			this.drawnPhase = key;
			this.drawBar(barEl, state);
		}
		this.timeEl?.setText(formatElapsed(state.elapsedMs));
		const lit = litBars(state.level);
		this.meterBars.forEach((bar, index) => bar.toggleClass('herdr-is-lit', index < lit));
		// Text that goes to the box shows there; the bar shows it only for a host without one.
		this.partialEl?.setText(this.span ? '' : state.partial);
	}

	private drawBar(barEl: HTMLElement, state: VoiceState): void {
		this.barComponent?.unload();
		const component = new Component();
		component.load();
		this.barComponent = component;
		barEl.empty();
		this.timeEl = null;
		this.partialEl = null;
		this.meterBars = [];
		clearTimer(this.dismissTimer);
		this.dismissTimer = null;
		const controller = this.controller;
		const button = (text: string, icon: string, onClick: () => void, cta = false): void => {
			const el = barEl.createEl('button', { cls: ['herdr-voice-button', ...(cta ? ['mod-cta'] : [])], attr: { 'aria-label': text } });
			setIcon(el.createSpan({ cls: 'herdr-voice-icon' }), icon);
			el.createSpan({ cls: 'herdr-voice-label', text });
			component.registerDomEvent(el, 'click', onClick);
		};
		const words = (text: string, cls = 'herdr-voice-text'): void => {
			barEl.createSpan({ cls, text });
		};
		barEl.toggleClass('herdr-is-failed', state.phase === 'failed');
		switch (state.phase) {
			case 'starting':
				button('Cancel', 'x', () => controller.cancel());
				words('Starting the microphone…');
				break;
			case 'recording': {
				button('Cancel', 'x', () => controller.cancel());
				barEl.createSpan({ cls: 'herdr-voice-dot' });
				this.timeEl = barEl.createSpan({ cls: 'herdr-voice-time' });
				const meter = barEl.createSpan({ cls: 'herdr-voice-meter', attr: { 'aria-hidden': 'true' } });
				for (let index = 0; index < METER_BARS; index++) this.meterBars.push(meter.createSpan({ cls: 'herdr-voice-meter-bar' }));
				if (state.readiness === 'warming') words('Waking the endpoint', 'herdr-voice-note');
				this.partialEl = barEl.createSpan({ cls: 'herdr-voice-partial' });
				button('Stop', 'check', () => void controller.stop('insert'), true);
				break;
			}
			case 'transcribing':
				button('Cancel', 'x', () => controller.cancel());
				words(state.stage || (state.delivers === 'agent' ? 'Sending to the agent…' : 'Transcribing…'));
				this.partialEl = barEl.createSpan({ cls: 'herdr-voice-partial' });
				break;
			case 'held':
				words(state.message);
				button('Discard', 'trash-2', () => controller.cancel());
				button('Transcribe', 'check', () => void controller.stop('insert'), true);
				break;
			case 'failed':
				words(state.message);
				button('Discard', 'trash-2', () => controller.cancel());
				if (state.retryable) button('Retry', 'rotate-ccw', () => void controller.retry(), true);
				break;
			case 'done':
				if (state.message) {
					words(state.message);
					this.dismissTimer = setTimer(() => controller.dismiss(), DISMISS_MS);
				}
				break;
			default:
				break;
		}
	}

	destroy(): void {
		clearTimer(this.dismissTimer);
		this.dismissTimer = null;
		for (const off of this.unsubscribe.splice(0)) off();
		this.controller.dispose();
		this.barComponent?.unload();
		this.barComponent = null;
		this.component.unload();
		this.buttonEl?.remove();
		this.barEl?.remove();
		this.buttonEl = null;
		this.barEl = null;
		this.timeEl = null;
		this.meterBars = [];
	}
}
