/**
 * Read aloud's source (#206, ADR-0017 layer 1): what to read and where it is
 * shown. The first is a turn's answer (`../native/turnRenderer.ts`); a note,
 * a selection or a voice mode's mid-turn updates are sources too, later, and
 * the rest of read aloud knows only this.
 */

export interface ReadAloudSource {
	/**
	 * Stable for the same text in the same place: a second play of the same
	 * key pauses or resumes, and its audio is kept under it.
	 */
	key: string;
	/** The Markdown to read, read at the click. */
	markdown(): string;
	/** The elements the text is shown in, in order; empty when it is not on screen. */
	elements(): HTMLElement[];
}
