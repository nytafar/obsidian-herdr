/**
 * The session tab's layout numbers, shown over the tab on request.
 *
 * How the phone's WebView, Obsidian and the soft keyboard share the screen is
 * only known from the phone itself: whether the window shrinks for the
 * keyboard, what Obsidian puts in `--keyboard-height`, and which box ends up
 * scrolled. A screenshot of these lines with the keyboard up answers that
 * without a debugger. Off by default; the tab's menu turns it on.
 */

/** What the probe reads; the DOM in the app, a stub in tests. */
export interface LayoutProbeHost {
	window: Window;
	/** The tab's content element: the probe draws into it and walks up from it. */
	contentEl: HTMLElement;
}

function box(el: Element | null): string {
	if (!el) return '-';
	const rect = el.getBoundingClientRect();
	return `${Math.round(rect.top)}..${Math.round(rect.bottom)}`;
}

function cssVar(el: Element, name: string): string {
	const value = el.ownerDocument.defaultView?.getComputedStyle(el).getPropertyValue(name).trim() ?? '';
	return value.length > 0 ? value : '-';
}

function label(el: Element): string {
	const cls = typeof el.className === 'string' ? el.className.split(' ').filter(Boolean)[0] : undefined;
	return cls ?? el.tagName.toLowerCase();
}

/** The lines the overlay shows, read fresh. */
export function layoutLines(host: LayoutProbeHost): string[] {
	const { window: win, contentEl } = host;
	const doc = contentEl.ownerDocument;
	const vv = win.visualViewport;
	const body = doc.body;
	const flags = ['keyboard-animating', 'is-floating-nav', 'is-hidden-nav', 'auto-full-screen', 'is-phone']
		.filter((name) => body.classList.contains(name))
		.join(' ');
	const scrolled: string[] = [];
	if (win.scrollY !== 0) scrolled.push(`window ${Math.round(win.scrollY)}`);
	for (let el: Element | null = contentEl; el; el = el.parentElement) {
		if (el.scrollTop !== 0) scrolled.push(`${label(el)} ${Math.round(el.scrollTop)}`);
	}
	const active = doc.activeElement;
	return [
		`win ${win.innerWidth}x${win.innerHeight} screen ${win.screen.height} dpr ${win.devicePixelRatio}`,
		`vv ${vv ? `${Math.round(vv.height)} top ${Math.round(vv.offsetTop)}` : '-'}`,
		`kb ${cssVar(doc.documentElement, '--keyboard-height')} bottom ${cssVar(body, '--view-bottom-spacing')}`,
		`safe ${cssVar(body, '--safe-area-inset-bottom')} ${flags}`,
		`app ${box(doc.querySelector('.app-container'))} leaf ${box(contentEl.closest('.workspace-leaf'))}`,
		`view ${box(contentEl)} nav ${box(doc.querySelector('.mobile-navbar'))}`,
		`focus ${active && active !== body ? label(active) : '-'}`,
		`scrolled ${scrolled.length > 0 ? scrolled.join(', ') : '-'}`,
	];
}
