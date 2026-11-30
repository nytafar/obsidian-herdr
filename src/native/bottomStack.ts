/**
 * The transcript runs under the prompt box (Lasse, 2026-11-28: no gap between
 * the output and the box, "the output goes under the box when we scroll").
 *
 * Everything laid out after the scroll container at the bottom of the view
 * (status line, to-do chip, plan, queue rows, the waiting card, the box) is
 * "the bottom stack". In the overlay layout the scroll container reaches the
 * view's bottom edge, under the stack, and needs to know how tall the stack
 * is: a negative bottom margin of that height lets it extend under the stack,
 * and the same height as bottom padding lets the last line scroll clear of it.
 * The height goes in one CSS variable on the view, `--herdr-native-stack`;
 * the CSS decides whether to use it.
 *
 * The stack's height does not depend on where it sits, so writing the variable
 * moves the stack without changing what is measured next: no feedback loop.
 */

export const STACK_VARIABLE = '--herdr-native-stack';

/**
 * The stack's height: from the top of the highest in-flow child that starts
 * below the scroll container's top (its margin included) to the view's content
 * bottom. Children above the transcript (the empty and failure lines), hidden
 * ones and absolutely placed ones (the jump button's row is zero-height and
 * in flow, so it adds nothing) are not part of it.
 */
export function measureStack(root: HTMLElement, scrollEl: HTMLElement): number {
	const scrollTop = scrollEl.getBoundingClientRect().top;
	const rootRect = root.getBoundingClientRect();
	const rootStyle = getComputedStyle(root);
	const contentBottom = rootRect.bottom - parseFloat(rootStyle.paddingBottom || '0') - parseFloat(rootStyle.borderBottomWidth || '0');
	let stackTop = contentBottom;
	for (const child of Array.from(root.children)) {
		if (child === scrollEl || !child.instanceOf(HTMLElement)) continue;
		const style = getComputedStyle(child);
		if (style.display === 'none' || style.position === 'absolute' || style.position === 'fixed') continue;
		const rect = child.getBoundingClientRect();
		if (rect.top <= scrollTop) continue;
		stackTop = Math.min(stackTop, rect.top - parseFloat(style.marginTop || '0'));
	}
	return Math.max(0, Math.round(contentBottom - stackTop));
}

/**
 * Keeps `--herdr-native-stack` on the view at the stack's height as children
 * come, go and resize (the box grows with what is typed, the waiting card
 * stands in for it). Returns the function that stops watching. Where there is
 * no `ResizeObserver` (the unit tests under node) it watches nothing.
 */
export function watchBottomStack(root: HTMLElement, scrollEl: HTMLElement): () => void {
	if (typeof ResizeObserver === 'undefined' || typeof MutationObserver === 'undefined') return () => undefined;
	let written = -1;
	const update = (): void => {
		const height = measureStack(root, scrollEl);
		if (height === written) return;
		written = height;
		// Obsidian's own setter for a CSS variable, not an inline style rule.
		root.setCssProps({ [STACK_VARIABLE]: `${height}px` });
	};
	const sizes = new ResizeObserver(update);
	const observeChildren = (): void => {
		for (const child of Array.from(root.children)) if (child !== scrollEl) sizes.observe(child);
	};
	sizes.observe(root);
	observeChildren();
	// New children (the waiting card, a line) join the watch. A child shown or
	// hidden by a class changes size, which the resize observer already sees;
	// the turns' own subtree is never watched.
	const changes = new MutationObserver(() => {
		observeChildren();
		update();
	});
	changes.observe(root, { childList: true });
	update();
	return () => {
		sizes.disconnect();
		changes.disconnect();
	};
}
