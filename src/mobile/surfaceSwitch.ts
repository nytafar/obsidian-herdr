/**
 * The native/terminal switch of the session tab (ADR-0013), as each place
 * that offers it draws it: the header, and within thumb reach at the bottom
 * (the prompt box's strip in the native view, the key bar under the
 * terminal). It always shows the surface it switches to.
 */
import { setIcon } from 'obsidian';

export type SessionSurfaceKind = 'native' | 'terminal';

export const SURFACE_ICON: Record<SessionSurfaceKind, string> = {
	native: 'message-square',
	terminal: 'terminal',
};

/** The words for switching to `to`. */
export function switchLabel(to: SessionSurfaceKind): string {
	return to === 'terminal' ? 'Show terminal' : 'Show native view';
}

/** The other surface. */
export function otherSurface(kind: SessionSurfaceKind): SessionSurfaceKind {
	return kind === 'native' ? 'terminal' : 'native';
}

/** Gives `el` the icon and the label of switching to `to`. */
export function drawSwitch(el: HTMLElement, to: SessionSurfaceKind): void {
	el.empty();
	setIcon(el, SURFACE_ICON[to]);
	el.setAttribute('aria-label', switchLabel(to));
}

/**
 * A switch button at the end of `parent`, or its start when `first`, switching to `to`. The press is
 * cancelled, as the key bar's keys do, so it does not take the focus first;
 * the switch is on the click. Returns its teardown.
 */
export function addSwitchButton(
	parent: HTMLElement,
	to: SessionSurfaceKind,
	onTap: () => void,
	cls: string[] = ['clickable-icon'],
	first = false,
): () => void {
	const button = parent.createEl('button', {
		cls: ['herdr-mobile-switch', ...cls],
		attr: { type: 'button', tabindex: '-1' },
	});
	if (first) parent.prepend(button);
	drawSwitch(button, to);
	const press = (event: Event): void => event.preventDefault();
	button.addEventListener('mousedown', press);
	button.addEventListener('click', onTap);
	return () => {
		button.removeEventListener('mousedown', press);
		button.removeEventListener('click', onTap);
		button.remove();
	};
}
