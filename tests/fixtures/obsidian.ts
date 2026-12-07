/**
 * Runtime stub for the `obsidian` module (vitest only).
 *
 * `obsidian` ships types but no runtime entry point, so importing a plugin file
 * that pulls in `ItemView` or `setIcon` explodes under node. Most of this file
 * therefore only has to be loadable: it is aliased in `vitest.config.ts` and
 * never used by the bundle.
 *
 * `Setting` is the exception. The settings tab's section builders (issue #85)
 * are plain functions over a container, so a `Setting` that records what it was
 * asked to render — and hands a test the change handler of a control — is
 * enough to assert a whole section without a DOM. Everything a control records
 * is a plain field; `change()` on a control is the only thing tests drive.
 *
 * Type checking still happens against the real `obsidian.d.ts`, because `tsc`
 * does not see this alias. Tests that want the recording API import this file
 * by path instead.
 */

/**
 * Enough of `Component` for a view to register what it has to give back: the
 * native surface hangs its DOM listeners and its rendered Markdown off one and
 * unloads it on detach (issue #93).
 */
export class Component {
	/** Registered teardowns, run by `unload` and countable from a test. */
	readonly registered: (() => void)[] = [];
	loaded = false;
	load(): void {
		this.loaded = true;
	}
	unload(): void {
		this.loaded = false;
		for (const off of this.registered.splice(0)) off();
	}
	register(cb: () => void): void {
		this.registered.push(cb);
	}
	registerDomEvent(el: unknown, type: string, handler: (event: unknown) => void): void {
		const target = el as {
			addEventListener(type: string, handler: (event: unknown) => void): void;
			removeEventListener(type: string, handler: (event: unknown) => void): void;
		};
		target.addEventListener(type, handler);
		this.register(() => target.removeEventListener(type, handler));
	}
}

/** An ATX heading, which the stub below turns into an `h1`-`h6`. */
const STUB_HEADING = /^ {0,3}(#{1,6})[ \t]+(.*)$/;

/** A code fence, which opens or closes a `pre > code` block. */
const STUB_FENCE = /^ {0,3}(```|~~~)/;

/**
 * The inline shapes the stub renders, in the order they are tried: a code
 * span, a wikilink, a Markdown link, an autolink, and a bare `http(s)` URL.
 */
const STUB_INLINE =
	/`([^`]+)`|\[\[([^[\]|]+)(?:\|([^[\]]*))?\]\]|\[([^\]]*)\]\(([^)\s]+)\)|<([a-z][a-z0-9+.-]*:[^>\s]+)>|(https?:\/\/[^\s<]+)/g;

/**
 * Recording stand-in for `MarkdownRenderer`. The real one turns Markdown into
 * Obsidian's own DOM — wikilinks, callouts, embeds and all — which no test can
 * assert without the app; what a test can assert is that the surface handed it
 * the right Markdown, in the right element, with a component to hang the result
 * on. The stub writes the source text into the element synchronously so the
 * surrounding structure is still assertable.
 *
 * The shapes of output the surface reads back are real:
 *
 * - An ATX heading line becomes an `h1`–`h6` element, which is what the
 *   heading anchors are written onto (#118).
 * - A fenced block becomes `pre > code`, a code span `code`, and links become
 *   `a` elements the way Obsidian 1.13.7's renderer makes them (read from its
 *   `app.js`): a wikilink or a relative Markdown link is an `internal-link`
 *   with `data-href`; any other link is an `external-link` with `target` and
 *   `rel`, and an `aria-label` holding the URL when its text is not the URL.
 *   Of bare text only `http(s)` URLs become links; a bare `obsidian://` URI
 *   stays text, as it does in the app (#114).
 *
 * Everything else is the source text, so a block of prose with none of these
 * still says exactly what it was given.
 */
/** What the stub renderer needs of the element it was handed. */
interface StubElement {
	createEl(
		tag: string,
		info?: { text?: string; cls?: string; href?: string; attr?: Record<string, string> },
	): StubElement;
	appendText(text: string): void;
}

/** One line of prose into `el`, its inline shapes as elements. */
function stubInline(el: StubElement, line: string): void {
	let at = 0;
	for (const match of line.matchAll(STUB_INLINE)) {
		if (match.index > at) el.appendText(line.slice(at, match.index));
		at = match.index + match[0].length;
		const [, code, wikiTarget, wikiAlias, label, url, autolink, bare] = match;
		if (code !== undefined) {
			el.createEl('code', { text: code });
		} else if (wikiTarget !== undefined) {
			el.createEl('a', {
				cls: 'internal-link',
				text: wikiAlias ?? wikiTarget,
				href: wikiTarget,
				attr: { 'data-href': wikiTarget },
			});
		} else if (url !== undefined) {
			stubLink(el, label ?? '', url);
		} else {
			const href = autolink ?? bare ?? '';
			stubLink(el, href, href);
		}
	}
	if (at < line.length) el.appendText(line.slice(at));
}

function stubLink(el: StubElement, text: string, href: string): void {
	if (!/^[a-z][a-z0-9+.-]*:/i.test(href)) {
		el.createEl('a', { cls: 'internal-link', text, href, attr: { 'data-href': href } });
		return;
	}
	const attr: Record<string, string> = { target: '_blank', rel: 'noopener nofollow' };
	if (text !== href) {
		attr['aria-label'] = href;
		attr['data-tooltip-position'] = 'top';
	}
	el.createEl('a', { cls: 'external-link', text, href, attr });
}

export class MarkdownRenderer {
	/** Every `render` call, in order, across a test file. Cleared by `reset`. */
	static readonly calls: {
		markdown: string;
		el: unknown;
		sourcePath: string;
		component: Component;
	}[] = [];

	static reset(): void {
		MarkdownRenderer.calls.length = 0;
	}

	static async render(
		_app: unknown,
		markdown: string,
		el: unknown,
		sourcePath: string,
		component: Component,
	): Promise<void> {
		MarkdownRenderer.calls.push({ markdown, el, sourcePath, component });
		const rendered = (el as { createDiv(info: { cls: string }): StubElement }).createDiv({
			cls: 'markdown-rendered',
		});
		let first = true;
		let fence: string[] | null = null;
		for (const line of markdown.split('\n')) {
			if (STUB_FENCE.test(line)) {
				if (fence) {
					rendered.createEl('pre').createEl('code', { text: fence.join('\n') });
					fence = null;
				} else {
					fence = [];
				}
				first = false;
				continue;
			}
			if (fence) {
				fence.push(line);
				continue;
			}
			const heading = STUB_HEADING.exec(line);
			if (heading) {
				rendered.createEl(`h${(heading[1] ?? '').length}`, { text: (heading[2] ?? '').trim() });
				first = false;
				continue;
			}
			if (!first) rendered.appendText('\n');
			stubInline(rendered, line);
			first = false;
		}
	}
}

/** Modifier-click detection; a plain click is never a mod event. */
export const Keymap = {
	isModEvent(event?: unknown): boolean {
		const mouse = event as { ctrlKey?: boolean; metaKey?: boolean } | undefined;
		return Boolean(mouse?.ctrlKey || mouse?.metaKey);
	},
};

/**
 * The tests run the desktop half under node, so they are desktop: Node's
 * modules are behind `Platform.isDesktop` (`src/nodeOnDemand.ts`).
 */
export const Platform = {
	isDesktop: true,
	isDesktopApp: true,
	isMobile: false,
	isMobileApp: false,
};

export class View extends Component {
	setState(_state: unknown, _result: unknown): Promise<void> {
		return Promise.resolve();
	}

	onPaneMenu(_menu: unknown, _source: string): void {}
}

export class ItemView extends View {
	constructor(public leaf: unknown) {
		super();
	}
}

/** Only for `instanceof`, like {@link MarkdownView} (#67). */
export class TextFileView extends ItemView {}

/** Only for `instanceof`: a test builds a note's view on its prototype (#204). */
export class MarkdownView extends TextFileView {}

/**
 * Stand-in for the base class of the prompt box's autocomplete (#98). Only
 * loadable, like most of this fixture: the popover is Obsidian's own and what
 * it needs — a document, a scope, a focused field — no test here has.
 */
export class PopoverSuggest<T> {
	/**
	 * Obsidian's own suggest sets a plain `isOpen` field on every instance as it
	 * is created, so a subclass method of that name is hidden by it and calling
	 * it throws "isOpen is not a function". Kept here so a test catches that.
	 */
	isOpen = false;
	constructor(
		public app: unknown,
		public scope?: unknown,
	) {}
	open(): void {
		this.isOpen = true;
	}
	close(): void {
		this.isOpen = false;
	}
	selectSuggestion(_value: T): void {}
}

export class AbstractInputSuggest<T> extends PopoverSuggest<T> {
	limit = 100;
	constructor(
		app: unknown,
		public textInputEl: unknown,
	) {
		super(app);
	}
	getValue(): string {
		return '';
	}
	setValue(_value: string): void {}
	onSelect(_callback: (value: T, evt: unknown) => unknown): this {
		return this;
	}
}

export class Modal {
	/** What `setTitle` set; a test calls `onOpen` itself and reads the rows (`builtSettings(contentEl)`). */
	title = '';
	readonly contentEl = {
		paragraphs: [] as string[],
		createEl(_tag: string, options?: { text?: string }): unknown {
			this.paragraphs.push(options?.text ?? '');
			return {};
		},
		empty(): void {},
	};
	constructor(public app: unknown) {}
	setTitle(title: string): this {
		this.title = title;
		return this;
	}
}

/** Stand-in for the palette-style picker; only constructible here. */
export class FuzzySuggestModal<T> extends Modal {
	setPlaceholder(_placeholder: string): void {}
	open(): void {}
	getItems(): T[] {
		return [];
	}
}

/**
 * Stand-in for the suggest modal behind "Find in conversation" (#145). Every
 * opened modal is kept in {@link SuggestModal.opened}, so a test can type into
 * one (`getSuggestions`) and pick (`onChooseSuggestion`) as Obsidian would.
 */
export class SuggestModal<T> extends Modal {
	static readonly opened: SuggestModal<unknown>[] = [];
	emptyStateText = '';
	placeholder = '';
	setPlaceholder(placeholder: string): void {
		this.placeholder = placeholder;
	}
	open(): void {
		SuggestModal.opened.push(this);
	}
	close(): void {}
	getSuggestions(_query: string): T[] | Promise<T[]> {
		return [];
	}
	renderSuggestion(_value: T, _el: HTMLElement): void {}
	onChooseSuggestion(_item: T, _evt?: unknown): void {}
}

export class Notice {
	/** Every notice's message since a test cleared it. */
	static shown: string[] = [];
	constructor(public message: string) {
		Notice.shown.push(message);
	}
}

export class Plugin extends Component {}

/**
 * The declarative tab's base (Obsidian 1.13): the definitions are the
 * subclass's, and `update()` only counts, since nothing is rendered here.
 */
export class PluginSettingTab {
	updates = 0;
	constructor(
		public app: unknown,
		public plugin: unknown,
	) {}
	update(): void {
		this.updates++;
	}
	hide(): void {}
}

export class TAbstractFile {
	path = '';
}
export class TFile extends TAbstractFile {}

/** Obsidian's split of a link into the note and the `#heading` after it. */
export function parseLinktext(linktext: string): { path: string; subpath: string } {
	const at = linktext.indexOf('#');
	return at === -1
		? { path: linktext, subpath: '' }
		: { path: linktext.slice(0, at), subpath: linktext.slice(at) };
}
export class TFolder extends TAbstractFile {}
export class FileSystemAdapter {}
/**
 * Records what a menu was given and where it opened (the + button's catalog
 * menu, issue #125). `Menu.shown` holds every menu opened since a test reset it.
 */
export class Menu {
	static shown: Menu[] = [];
	readonly items: { title: string; disabled: boolean; checked: boolean; isLabel: boolean; click: (() => void) | null }[] = [];
	position: { x: number; y: number } | null = null;
	addItem(build: (item: MenuItemStub) => void): this {
		const item = new MenuItemStub();
		build(item);
		this.items.push({
			title: item.title,
			disabled: item.disabled,
			checked: item.checked,
			isLabel: item.isLabel,
			click: item.click,
		});
		return this;
	}
	addSeparator(): this {
		return this;
	}
	showAtPosition(position: { x: number; y: number }): void {
		this.position = position;
		Menu.shown.push(this);
	}
	showAtMouseEvent(event: { clientX?: number; clientY?: number }): void {
		this.showAtPosition({ x: event.clientX ?? 0, y: event.clientY ?? 0 });
	}
}

export class MenuItemStub {
	title = '';
	disabled = false;
	checked = false;
	isLabel = false;
	/** What a click on the item runs, so a test can pick it. */
	click: (() => void) | null = null;
	setTitle(title: string): this {
		this.title = title;
		return this;
	}
	setIcon(): this {
		return this;
	}
	setChecked(checked: boolean): this {
		this.checked = checked;
		return this;
	}
	setDisabled(disabled: boolean): this {
		this.disabled = disabled;
		return this;
	}
	/** Obsidian groups items by section; the stub keeps the order they were added in. */
	setSection(_section: string): this {
		return this;
	}

	setIsLabel(isLabel = true): this {
		this.isLabel = isLabel;
		return this;
	}
	onClick(handler?: () => void): this {
		this.click = handler ?? null;
		return this;
	}
}

/**
 * Stand-in for the `inputEl`/`selectEl`/`sliderEl` a real component exposes.
 * Nothing here reaches a DOM; it exists so code that adds a listener or selects
 * the text of a field still runs under node.
 */
export class FakeElement {
	readonly listeners: { type: string; handler: (event: unknown) => void }[] = [];
	addEventListener(type: string, handler: (event: unknown) => void): void {
		this.listeners.push({ type, handler });
	}
	removeEventListener(): void {}
	/** Classes toggled on, as `toggleClass` leaves them. */
	readonly classes = new Set<string>();
	toggleClass(cls: string, on: boolean): void {
		if (on) this.classes.add(cls);
		else this.classes.delete(cls);
	}
	select(): void {}
	focus(): void {}
	/** How many times `empty()` cleared it, for a `render` definition that takes the row over. */
	emptied = 0;
	empty(): void {
		this.emptied++;
		this.created.length = 0;
	}
	/** What `createEl` drew into it since it was last emptied. */
	readonly created: { tag: string; cls?: string | string[]; text?: string; el: FakeElement }[] = [];
	createEl(tag: string, options: { cls?: string | string[]; text?: string } = {}): FakeElement {
		const el = new FakeElement();
		this.created.push({ tag, ...options, el });
		return el;
	}
	createDiv(options: { cls?: string | string[]; text?: string } = {}): FakeElement {
		return this.createEl('div', options);
	}
	addClass(...classes: string[]): void {
		for (const cls of classes) this.classes.add(cls);
	}
	/** Fires every listener registered for `type`, in order. */
	dispatch(type: string, event: unknown = {}): void {
		for (const l of this.listeners) if (l.type === type) l.handler(event);
	}
}

class BaseComponent {
	disabled = false;
	tooltip = '';
	setDisabled(disabled: boolean): this {
		this.disabled = disabled;
		return this;
	}
	setTooltip(tooltip: string): this {
		this.tooltip = tooltip;
		return this;
	}
}

/** A control with a value and an `onChange` handler a test can invoke. */
class ValueComponent<T> extends BaseComponent {
	value: T;
	/** The handler last passed to `onChange`, or null while there is none. */
	changeHandler: ((value: T) => unknown) | null = null;

	constructor(initial: T) {
		super();
		this.value = initial;
	}

	setValue(value: T): this {
		this.value = value;
		return this;
	}

	getValue(): T {
		return this.value;
	}

	onChange(handler: (value: T) => unknown): this {
		this.changeHandler = handler;
		return this;
	}

	/**
	 * What the user doing something to this control does: records the new value
	 * and runs the handler. Returns whatever the handler returns, so a test can
	 * await an async one.
	 */
	change(value: T): unknown {
		this.value = value;
		return this.changeHandler?.(value);
	}
}

export class ToggleComponent extends ValueComponent<boolean> {
	readonly kind = 'toggle' as const;
	readonly toggleEl = new FakeElement();
	constructor() {
		super(false);
	}
}

export class TextComponent extends ValueComponent<string> {
	readonly kind = 'text' as const;
	readonly inputEl = new FakeElement();
	placeholder = '';
	constructor() {
		super('');
	}
	setPlaceholder(placeholder: string): this {
		this.placeholder = placeholder;
		return this;
	}
}

export class TextAreaComponent extends TextComponent {}

export class DropdownComponent extends ValueComponent<string> {
	readonly kind = 'dropdown' as const;
	readonly selectEl = new FakeElement();
	/** Options in the order they were added, as `[value, label]` pairs. */
	readonly options: [string, string][] = [];
	constructor() {
		super('');
	}
	addOption(value: string, label: string): this {
		this.options.push([value, label]);
		return this;
	}
	addOptions(options: Record<string, string>): this {
		for (const [value, label] of Object.entries(options)) this.addOption(value, label);
		return this;
	}
	/** The values offered, which is what a test usually asserts. */
	optionValues(): string[] {
		return this.options.map(([value]) => value);
	}
}

export class SliderComponent extends ValueComponent<number> {
	readonly kind = 'slider' as const;
	readonly sliderEl = new FakeElement();
	limits: { min: number; max: number; step: number } | null = null;
	dynamicTooltip = false;
	constructor() {
		super(0);
	}
	setLimits(min: number, max: number, step: number): this {
		this.limits = { min, max, step };
		return this;
	}
	setDynamicTooltip(): this {
		this.dynamicTooltip = true;
		return this;
	}
}

export class ButtonComponent extends BaseComponent {
	readonly kind = 'button' as const;
	readonly buttonEl = new FakeElement();
	text = '';
	icon = '';
	cta = false;
	warning = false;
	clickHandler: (() => unknown) | null = null;
	setButtonText(text: string): this {
		this.text = text;
		return this;
	}
	setIcon(icon: string): this {
		this.icon = icon;
		return this;
	}
	setCta(): this {
		this.cta = true;
		return this;
	}
	setWarning(): this {
		this.warning = true;
		return this;
	}
	/** Obsidian 1.13's name for the destructive style; recorded as `warning`. */
	setDestructive(): this {
		this.warning = true;
		return this;
	}
	onClick(handler: () => unknown): this {
		this.clickHandler = handler;
		return this;
	}
	/** What a click does; returns the handler's result. */
	click(): unknown {
		return this.clickHandler?.();
	}
}

export class ExtraButtonComponent extends ButtonComponent {}

/** Every control kind a {@link Setting} can hold. */
export type SettingComponent =
	| ToggleComponent
	| TextComponent
	| DropdownComponent
	| SliderComponent
	| ButtonComponent;

/** Settings built on a container, in construction order. */
const built = new WeakMap<object, Setting[]>();

/**
 * Recording stand-in for Obsidian's `Setting`. Chaining works the way the real
 * one does — every setter and every `add*` returns the setting — but nothing is
 * rendered: the container is only an identity to file this row under.
 */
export class Setting {
	name = '';
	desc = '';
	/** True once `setHeading()` was called: this row is a section heading. */
	heading = false;
	readonly classes: string[] = [];
	readonly components: SettingComponent[] = [];
	/** The description element, for code that marks it (`toggleClass`). */
	readonly descEl = new FakeElement();
	/** The row itself, which a `render` definition may empty and draw into. */
	readonly settingEl = new FakeElement();

	constructor(public readonly containerEl: unknown) {
		const key = containerEl as object;
		const rows = built.get(key);
		if (rows) rows.push(this);
		else built.set(key, [this]);
	}

	setName(name: string | DocumentFragment): this {
		this.name = typeof name === 'string' ? name : (name.textContent ?? '');
		return this;
	}

	setDesc(desc: string | DocumentFragment): this {
		this.desc = typeof desc === 'string' ? desc : (desc.textContent ?? '');
		return this;
	}

	setHeading(): this {
		this.heading = true;
		return this;
	}

	setClass(cls: string): this {
		this.classes.push(cls);
		return this;
	}

	setTooltip(): this {
		return this;
	}

	setDisabled(): this {
		return this;
	}

	private add<T extends SettingComponent>(component: T, cb: (component: T) => unknown): this {
		this.components.push(component);
		cb(component);
		return this;
	}

	addToggle(cb: (component: ToggleComponent) => unknown): this {
		return this.add(new ToggleComponent(), cb);
	}

	addText(cb: (component: TextComponent) => unknown): this {
		return this.add(new TextComponent(), cb);
	}

	addTextArea(cb: (component: TextAreaComponent) => unknown): this {
		return this.add(new TextAreaComponent(), cb);
	}

	addDropdown(cb: (component: DropdownComponent) => unknown): this {
		return this.add(new DropdownComponent(), cb);
	}

	addSlider(cb: (component: SliderComponent) => unknown): this {
		return this.add(new SliderComponent(), cb);
	}

	addButton(cb: (component: ButtonComponent) => unknown): this {
		return this.add(new ButtonComponent(), cb);
	}

	addExtraButton(cb: (component: ExtraButtonComponent) => unknown): this {
		return this.add(new ExtraButtonComponent(), cb);
	}

	/** The single control this row holds; throws when it holds none or several. */
	control(): SettingComponent {
		const [first] = this.components;
		if (!first || this.components.length !== 1) {
			throw new Error(`"${this.name}" has ${this.components.length} controls, expected 1`);
		}
		return first;
	}
}

/**
 * A bare container for a section builder. Any object identity does; this one
 * just says so at the call site.
 */
export function settingsContainer(): HTMLElement {
	return {} as HTMLElement;
}

/** Every `Setting` built on `container`, in construction order. */
export function builtSettings(container: unknown): Setting[] {
	return built.get(container as object) ?? [];
}

/** The names of every `Setting` built on `container`, headings included. */
export function settingNames(container: unknown): string[] {
	return builtSettings(container).map((setting) => setting.name);
}

/** The one setting named `name`; throws when there is not exactly one. */
export function settingNamed(container: unknown, name: string): Setting {
	const hits = builtSettings(container).filter((setting) => setting.name === name);
	const [first] = hits;
	if (!first || hits.length !== 1) {
		throw new Error(`expected one setting named "${name}", found ${hits.length}`);
	}
	return first;
}

/**
 * The icon `setIcon` last put on each element, and the tooltip `setTooltip`
 * last gave it, so a test can read what a button shows (#140).
 */
export const iconOf = new WeakMap<object, string>();
export const tooltipOf = new WeakMap<object, string>();

export function setIcon(el: object, icon: string): void {
	iconOf.set(el, icon);
}
export function setTooltip(el: object, tooltip: string): void {
	tooltipOf.set(el, tooltip);
}

/** Obsidian's secret picker (1.11.4): a value component over a secret id. */
export class SecretComponent extends ValueComponent<string> {
	readonly kind = 'secret' as const;
	constructor(_app?: unknown, _containerEl?: unknown) {
		super('');
	}
}

/** No network under test: a test hands the voice backend its own `http`. */
export function requestUrl(): Promise<never> {
	return Promise.reject(new Error('requestUrl is not available in tests'));
}
