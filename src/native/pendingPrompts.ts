/**
 * Prompts sent from the native view that the transcript does not show yet
 * (ADR-0003, amended for 0.11.0).
 *
 * The view draws a turn only from the transcript, which is what keeps it
 * true; but a prompt crosses a request and the agent's own write before its
 * line is there to read, 0.5-1.5 s over SSH. So the prompt box puts what it
 * sends here at once, and the queue rows draw it as a row that is plainly
 * not the transcript. A row goes when the prompt lands (a new turn that
 * opens with it, a steer in the running turn, or Claude's own queue holding
 * it), when the send fails (the box says why and keeps the text), or after
 * {@link PENDING_TIMEOUT_MS} with a notice.
 *
 * A leading `/` is a command, and many open no turn at all, so none gets a
 * row. Matching ignores whitespace and the `[Image #n]` stand-ins of pasted
 * images, which is all a paste changes on the way; a new turn no row's text
 * matches settles the oldest row sent before it, so a format that writes
 * the prompt differently still clears its row.
 *
 * No `obsidian` import: the surface owns the notice.
 */

import { clearTimer, setTimer, type HostTimer } from '../hostTimers';
import type { Turn } from './conversation';

/** How long a sent prompt may take to show up before its row goes with a notice. */
export const PENDING_TIMEOUT_MS = 20_000;

/** One prompt the view sent and the transcript does not show yet. */
export interface PendingPrompt {
	readonly id: number;
	readonly text: string;
	/** How many images went with it. */
	readonly images: number;
	/** True while the request is out; false once the runtime took it. */
	sending: boolean;
}

/** What the box holds while its request is out. */
export interface PendingHandle {
	/** The runtime took it: from now on it waits for the transcript. */
	sent(): void;
	/** The send failed: the row goes, and the box says why. */
	failed(): void;
}

export interface PendingPromptsOptions {
	/** A row was added, settled or dropped. */
	onChange: () => void;
	/** A sent prompt did not show up in time; its row is gone already. */
	onTimeout: (prompt: PendingPrompt) => void;
	timeoutMs?: number;
}

interface Entry {
	prompt: PendingPrompt;
	timer: HostTimer | null;
}

/** The words of a prompt as compared: no whitespace, no image stand-ins. */
export function promptKey(text: string): string {
	return text.replace(/\[Image #\d+\]/g, '').replace(/\s+/g, '');
}

/** Whether `landed` is the prompt `sent`, as far as the transcript can tell. */
function samePrompt(sent: string, landed: string): boolean {
	if (sent === landed) return true;
	// A prompt the agent wrapped, or one it cut: the longer holds the shorter.
	if (sent.length < 8 || landed.length < 8) return false;
	return landed.includes(sent) || sent.includes(landed);
}

export class PendingPrompts {
	private entries: Entry[] = [];
	private nextId = 1;
	/** The turns already seen: drawn when a row was added, or at the last settle. */
	private known = new Set<string>();
	/** How many steers each known turn held then. */
	private steers = new Map<string, number>();

	constructor(private readonly options: PendingPromptsOptions) {}

	get rows(): readonly PendingPrompt[] {
		return this.entries.map((entry) => entry.prompt);
	}

	/**
	 * A prompt going out now, over the turns drawn now; null for a command,
	 * which gets no row. The handle says how the request went.
	 */
	add(text: string, images: number, turns: readonly Turn[]): PendingHandle | null {
		if (text.trimStart().startsWith('/')) return null;
		// Nothing drawn now is this prompt's.
		this.rebase(turns);
		const entry: Entry = { prompt: { id: this.nextId++, text, images, sending: true }, timer: null };
		this.entries.push(entry);
		this.options.onChange();
		return {
			sent: () => {
				if (!this.entries.includes(entry) || !entry.prompt.sending) return;
				entry.prompt.sending = false;
				entry.timer = setTimer(() => {
					entry.timer = null;
					if (!this.remove(entry)) return;
					this.options.onChange();
					this.options.onTimeout(entry.prompt);
				}, this.options.timeoutMs ?? PENDING_TIMEOUT_MS);
				this.options.onChange();
			},
			failed: () => {
				if (this.remove(entry)) this.options.onChange();
			},
		};
	}

	/**
	 * The transcript moved: every row whose prompt it now shows goes. `held`
	 * is what Claude's own queue holds (the transcript's enqueues). What it
	 * shows now is known afterwards, so a turn settles one row at most.
	 * `byOrder` false matches by the words alone: for another session, whose
	 * turns say nothing about what this view sent.
	 */
	settle(turns: readonly Turn[], held: readonly string[], byOrder = true): void {
		if (!this.entries.length) return;
		const landed: string[] = [];
		const opened: string[] = [];
		for (const turn of turns) {
			const isNew = !this.known.has(turn.id);
			if (isNew) opened.push(promptKey(turn.prompt));
			const before = this.steers.get(turn.id) ?? 0;
			let steer = 0;
			for (const entry of turn.entries) {
				if (entry.kind !== 'steer') continue;
				if (isNew || steer >= before) landed.push(promptKey(entry.text));
				steer++;
			}
		}
		for (const content of held) landed.push(promptKey(content));
		const gone = new Set<Entry>();
		// By their words first: each landed prompt settles one row.
		const unmatched = [...opened];
		for (const entry of this.entries) {
			const key = promptKey(entry.prompt.text);
			const turnAt = unmatched.findIndex((candidate) => samePrompt(key, candidate));
			if (turnAt !== -1) {
				unmatched.splice(turnAt, 1);
				gone.add(entry);
				continue;
			}
			const at = landed.findIndex((candidate) => samePrompt(key, candidate));
			if (at !== -1) {
				landed.splice(at, 1);
				gone.add(entry);
			}
		}
		// A new turn no row's words matched settles the oldest row sent.
		for (let i = 0; byOrder && i < unmatched.length; i++) {
			const oldest = this.entries.find((entry) => !gone.has(entry) && !entry.prompt.sending);
			if (!oldest) break;
			gone.add(oldest);
		}
		this.rebase(turns);
		if (!gone.size) return;
		for (const entry of gone) this.remove(entry);
		this.options.onChange();
	}

	/**
	 * Earlier turns were loaded above the ones known (#152). They are old and
	 * settle nothing, but the read that loaded them caught up with the end
	 * and may bring a turn after the last one known, which is new and settles
	 * a row as any new turn does; then all of them are known.
	 */
	earlier(turns: readonly Turn[], held: readonly string[]): void {
		let last = -1;
		for (let i = turns.length - 1; i >= 0 && last === -1; i--) if (this.known.has((turns[i] as Turn).id)) last = i;
		if (this.entries.length && last !== -1) {
			const knownTurns = turns.slice(0, last + 1).filter((turn) => this.known.has(turn.id));
			this.settle([...knownTurns, ...turns.slice(last + 1)], held);
		}
		this.rebase(turns);
	}

	/**
	 * Another session, or the same one drawn afresh: what it holds now is
	 * what is known, and a row still waiting waits for what comes after.
	 */
	rebase(turns: readonly Turn[]): void {
		this.known = new Set(turns.map((turn) => turn.id));
		this.steers = new Map(turns.map((turn) => [turn.id, turn.entries.filter((entry) => entry.kind === 'steer').length]));
	}

	/** Drops every row, for a view pointed at another pane or taken away. */
	clear(): void {
		const had = this.entries.length > 0;
		for (const entry of this.entries) clearTimer(entry.timer);
		this.entries = [];
		if (had) this.options.onChange();
	}

	private remove(entry: Entry): boolean {
		const at = this.entries.indexOf(entry);
		if (at === -1) return false;
		clearTimer(entry.timer);
		entry.timer = null;
		this.entries.splice(at, 1);
		return true;
	}
}
