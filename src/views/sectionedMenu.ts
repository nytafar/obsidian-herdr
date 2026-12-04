/**
 * A menu of checked choices in labelled sections, a separator between
 * sections: the list's sort and group menu, its quick settings, and the
 * phone's sheet menu. Imports nothing but `obsidian`, so both halves use it.
 */

import { Menu } from 'obsidian';

export interface SectionedChoice<S> {
	section: S;
	label: string;
	checked: boolean;
}

/** Shows the choices at the pointer; `pick` runs with the one clicked. */
export function showSectionedMenu<C extends SectionedChoice<unknown>>(
	event: MouseEvent,
	choices: readonly C[],
	heading: (section: C['section']) => string,
	pick: (choice: C) => void,
): void {
	const menu = new Menu();
	let section: { current: C['section'] } | null = null;
	for (const choice of choices) {
		if (!section || choice.section !== section.current) {
			if (section) menu.addSeparator();
			section = { current: choice.section };
			const title = heading(choice.section);
			menu.addItem((entry) => entry.setTitle(title).setIsLabel(true));
		}
		menu.addItem((entry) =>
			entry
				.setTitle(choice.label)
				.setChecked(choice.checked)
				.onClick(() => pick(choice)),
		);
	}
	menu.showAtMouseEvent(event);
}
