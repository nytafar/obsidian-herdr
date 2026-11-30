/**
 * The shots, in order: desktop first, then the phone layout, which reloads
 * Obsidian as mobile and pairs it with the run's relay. Each one arranges the
 * workspace over CDP and saves `images/<name>.webp`.
 *
 * Desktop is 1920×1080 at scale 1. The phone is a 412×915 CSS px viewport at
 * scale 2.625, cropped without resampling to 1080×2400 (411.4×914.3 CSS px).
 */

import { AGENTS } from './scenario.mjs';

const DESKTOP = { width: 1920, height: 1080 };
const PHONE = { width: 412, height: 915, scale: 2.625 };
// The viewport is at the device scale already, so the clip adds none: 412×915 at 2.625 is 1082×2402, cropped.
const PHONE_CLIP = { x: 0, y: 0, width: PHONE.width, height: PHONE.height, scale: 1, crop: { w: 1080, h: 2400 } };

const HERO_NOTE = 'wiki/guilds/medicinal-understory-guild.md';
const TRIAL_NOTE = 'efforts/understory-guilds-2027/trial-plan.md';
const PHONE_NOTE = 'registry/plants/sea-buckthorn.md';

/**
 * What the shots type into a prompt box, each leaving its menu open. The
 * desktop's is a `/` (a command opens only at the very start of a prompt)
 * that only the demo vault's own skills (`.claude/skills/` in the vault)
 * match, so the menu shows none of the user's own. The phone's ends on an
 * `@`, which offers vault files anywhere in the text.
 */
const DRAFT_DESKTOP = '/guild';
/** The question card's own answer, half typed. */
const ANSWER_DESKTOP = 'B, but only on the upper half of the ridge until the drip line';
const DRAFT_PHONE = 'Good. Trim it to 90 words and cite the interview where it says so: @interview-m';

/** Notices, tooltips and menus left from setup or a click. */
const TIDY = `document.querySelectorAll('.notice, .tooltip, .menu').forEach((el) => el.remove())`;

/** Gives the working agent more work and waits until hc reports it working. */
async function keepWorking({ rpc, agent, sleep }) {
	const spec = AGENTS.find((candidate) => candidate.state === 'working');
	if (!spec) return;
	const { address } = agent(spec.name);
	const info = await rpc.request('terminal.get', { terminal: address });
	if (info?.status?.state === 'working') return;
	await rpc.request('terminal.send', { terminal: address, text: spec.more, force: true });
	for (let i = 0; i < 60; i++) {
		const now = await rpc.request('terminal.get', { terminal: address });
		if (now?.status?.state === 'working') {
			await sleep(1500);
			return;
		}
		await sleep(500);
	}
	throw new Error(`${spec.name} never started working`);
}

/**
 * The desktop layout every desktop shot starts from: `note` in reading view
 * in the main area, the file explorer with the agent list docked under it in
 * the left sidebar, revealed on `note`, and the outline in the right sidebar.
 */
function desktopLayout(note) {
	return `(async () => {
		const ws = app.workspace;
		const inRoot = (leaf) => leaf.getRoot() === ws.rootSplit;
		// One tab left in the main area. A layout Obsidian is still restoring
		// (after leaving the phone layout) can bring a leaf back, so repeat.
		let leaf = null;
		for (let round = 0; round < 10; round++) {
			const main = [];
			ws.iterateRootLeaves((candidate) => {
				main.push(candidate);
			});
			leaf = main.find((candidate) => candidate.getViewState().type === 'markdown') ?? main[0] ?? ws.getLeaf(true);
			if (main.length <= 1) break;
			for (const other of main) if (other !== leaf) other.detach();
			await new Promise((done) => setTimeout(done, 400));
		}
		await leaf.openFile(app.vault.getAbstractFileByPath(${JSON.stringify(note)}), { state: { mode: 'preview' } });

		// Left: the explorer, and the agent list in a split under it.
		ws.leftSplit.expand();
		ws.leftSplit.setSize(430);
		const explorer = ws.getLeavesOfType('file-explorer')[0];
		for (const other of ws.getLeavesOfType('herdr-agents')) other.detach();
		const list = ws.createLeafBySplit(explorer, 'horizontal');
		await list.setViewState({ type: 'herdr-agents', active: false });
		// No right sidebar: the agent's view needs the width.
		ws.rightSplit.collapse();

		const fe = explorer.view;
		for (const item of Object.values(fe.fileItems)) if (item.file?.children && item.setCollapsed) item.setCollapsed(true);
		fe.revealInFolder(app.vault.getAbstractFileByPath(${JSON.stringify(note)}));
		ws.setActiveLeaf(leaf, { focus: true });
		return true;
	})()`;
}

/**
 * Opens an agent from the desktop list (a row click opens it beside the note)
 * and waits for its view. The list re-sorts as statuses change, so a row can
 * move between finding it and clicking it: a wrong view is closed and the
 * click tried again.
 */
async function openFromList(page, name) {
	const views = `app.workspace.getLeavesOfType('herdr-terminal').filter((leaf) => leaf.getRoot() === app.workspace.rootSplit)`;
	await page.until(`[...document.querySelectorAll('.herdr-agent-row')].some((row) => row.innerText.includes(${JSON.stringify(name)}))`, `${name} in the agent list`);
	for (let attempt = 0; attempt < 4; attempt++) {
		await page.click('.herdr-agent-row', name);
		const opened = await page
			.until(`${views}.some((leaf) => leaf.getDisplayText().includes(${JSON.stringify(name)}))`, `${name}'s view`, 8000)
			.catch(() => false);
		if (opened) {
			await page.eval(`${views}.filter((leaf) => !leaf.getDisplayText().includes(${JSON.stringify(name)})).forEach((leaf) => leaf.detach()), true`);
			return;
		}
		await page.eval(`${views}.forEach((leaf) => leaf.detach()), true`);
	}
	throw new Error(`could not open ${name} from the agent list`);
}

/** The note and the agent's view side by side, the agent's wider. */
const SPLIT = `(() => {
	const ws = app.workspace;
	const note = ws.getLeavesOfType('markdown').find((leaf) => leaf.getRoot() === ws.rootSplit);
	const agent = ws.getLeavesOfType('herdr-terminal').find((leaf) => leaf.getRoot() === ws.rootSplit);
	note.setDimension(42);
	agent.setDimension(58);
	return true;
})()`;

/** Scrolls the agent's conversation so `selector`'s first match sits near the top. */
function scrollTo(selector, offset = 24, within = '.workspace-split.mod-root') {
	return `(() => {
		const scroller = document.querySelector('${within} .herdr-native-turns');
		const target = scroller?.querySelectorAll(${JSON.stringify(selector)});
		const el = target?.[0];
		if (!el) return false;
		scroller.scrollTop += el.getBoundingClientRect().top - scroller.getBoundingClientRect().top - ${offset};
		return true;
	})()`;
}

/** Empties the prompt box in `within` and closes its menu: a draft is kept, and would show in the next shot. */
function clearDraft(within) {
	return `(() => {
		const box = document.querySelector('${within} .herdr-native-prompt-card textarea');
		if (!box) return false;
		box.value = '';
		box.dispatchEvent(new Event('input', { bubbles: true }));
		box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
		box.blur();
		return true;
	})()`;
}

async function desktop(ctx) {
	const { page, sleep } = ctx;
	await page.viewport(DESKTOP.width, DESKTOP.height, 1, false);
	if (await page.eval('typeof app !== "undefined" && app.isMobile')) {
		await page.eval('app.emulateMobile(false), true').catch(() => undefined);
		await sleep(3000);
		await page.until('typeof app !== "undefined" && !app.isMobile && app.workspace.layoutReady && !!app.plugins.plugins.gjetr', 'the desktop layout', 60_000);
		ctx.phoneReady = false;
	}
}

export const SHOTS = [
	{
		name: 'desktop-1-agents-beside-note',
		async take(ctx) {
			const { page, sleep, save } = ctx;
			await desktop(ctx);
			await page.eval(desktopLayout(HERO_NOTE));
			await openFromList(page, 'guild-check');
			await page.eval(SPLIT);
			await keepWorking(ctx);
			await sleep(4000);
			await page.eval(scrollTo('table', 96));
			await page.eval(clearDraft('.workspace-split.mod-root'));
			await page.click('.workspace-split.mod-root .herdr-native-prompt-card textarea');
			await page.type(DRAFT_DESKTOP);
			await page.until(`document.querySelector('.herdr-prompt-suggestion')`, 'the skill menu');
			await sleep(800);
			await page.eval(TIDY);
			await save('desktop-1-agents-beside-note');
			await page.eval(clearDraft('.workspace-split.mod-root'));
		},
	},
	{
		name: 'desktop-3-question-card',
		async take(ctx) {
			const { page, sleep, save } = ctx;
			await desktop(ctx);
			await page.eval(desktopLayout(TRIAL_NOTE));
			await openFromList(page, 'understory-trial');
			await page.eval(SPLIT);
			const answer = `.workspace-split.mod-root input[placeholder^="Or type your own answer"]`;
			await page.until(`document.querySelector('${answer}')`, 'the question card');
			await page.eval(`(() => { const field = document.querySelector('${answer}'); field.value = ''; field.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
			await page.click(answer);
			await page.type(ANSWER_DESKTOP);
			await keepWorking(ctx);
			await sleep(3000);
			await page.eval(TIDY);
			await save('desktop-3-question-card');
			await page.eval(`(() => { const field = document.querySelector('${answer}'); field.value = ''; field.dispatchEvent(new Event('input', { bubbles: true })); field.blur(); return true; })()`);
		},
	},
];

// --- Phone ------------------------------------------------------------------

/**
 * Obsidian's phone layout, paired with the run's relay: the viewport first,
 * then `emulateMobile`, which reloads the app into the plugin's mobile half.
 */
async function phone(ctx) {
	const { page, sleep } = ctx;
	await page.viewport(PHONE.width, PHONE.height, PHONE.scale, true);
	if (ctx.phoneReady) return;
	const mobile = await page.eval('typeof app !== "undefined" && app.isMobile');
	if (!mobile) {
		await page.eval('app.emulateMobile(true), true').catch(() => undefined);
		await sleep(3000);
	}
	await page.until('typeof app !== "undefined" && app.isMobile && app.workspace.layoutReady && !!app.plugins.plugins.gjetr', 'the phone layout', 60_000);
	// Paired already (a --keep run): the agents button counts the agents.
	const counted = `/\\d/.test(document.querySelector('.herdr-navbar-agents [aria-label]')?.getAttribute('aria-label') ?? '')`;
	if (!(await page.eval(counted))) {
		const params = Object.fromEntries(new URL(ctx.pairLink()).searchParams);
		params.action = 'gjetr-pair';
		await page.eval(`app.workspace.protocolHandler.handlers.get('gjetr-pair')(${JSON.stringify(params)}), true`);
		await page.until(`document.querySelector('.modal-container .mod-cta')`, 'the pairing dialog');
		// A touch on the modal's button does not reach it under emulation; a DOM click does.
		await page.eval(`document.querySelector('.modal-container .mod-cta').click(), true`);
		await page.until(`!document.querySelector('.modal-container')`, 'pairing to finish', 30_000);
		await page.until(counted, 'the agents to arrive', 30_000);
	}
	ctx.phoneReady = true;
}

/** Opens `note` in reading view as the only tab. */
function phoneNote(note) {
	return `(async () => {
		const ws = app.workspace;
		const main = [];
		ws.iterateRootLeaves((leaf) => {
			main.push(leaf);
		});
		for (const leaf of main.slice(1)) leaf.detach();
		const leaf = main[0] ?? ws.getLeaf(true);
		await leaf.openFile(app.vault.getAbstractFileByPath(${JSON.stringify(note)}), { state: { mode: 'preview' } });
		ws.leftSplit?.collapse?.();
		ws.rightSplit?.collapse?.();
		return true;
	})()`;
}

async function openSheet(page) {
	if (!(await page.eval(`!!document.querySelector('.herdr-agent-sheet-row')`))) await page.tap('.herdr-navbar-agents');
	await page.until(`document.querySelectorAll('.herdr-agent-sheet-row').length >= ${AGENTS.length}`, 'every agent in the sheet');
	// The sheet slides up: a tap before it settles lands on the wrong row or none.
	await new Promise((done) => setTimeout(done, 900));
}

async function openOnPhone(page, name, sleep) {
	await openSheet(page);
	await page.tap('.herdr-agent-sheet-row', name);
	await page.until(`!document.querySelector('.herdr-agent-sheet-row') && document.querySelector('.herdr-mobile-session')`, `${name}'s tab`);
	await sleep(3000);
}

SHOTS.push(
	{
		name: 'mobile-1-agent-sheet',
		async take(ctx) {
			const { page, sleep, save } = ctx;
			await phone(ctx);
			await page.eval(phoneNote(PHONE_NOTE));
			await keepWorking(ctx);
			await openSheet(page);
			await sleep(2500);
			await page.eval(TIDY);
			await save('mobile-1-agent-sheet', PHONE_CLIP);
		},
	},
	{
		name: 'mobile-2-native-view',
		async take(ctx) {
			const { page, sleep, save } = ctx;
			await phone(ctx);
			await openOnPhone(page, 'buckthorn-draft', sleep);
			await page.eval(scrollTo('blockquote', 140, '.herdr-mobile-session'));
			await sleep(800);
			await page.eval(TIDY);
			await save('mobile-2-native-view', PHONE_CLIP);
		},
	},
	{
		name: 'mobile-3-prompt-expanded',
		async take(ctx) {
			const { page, sleep, save } = ctx;
			await phone(ctx);
			if (!(await page.eval(`!!document.querySelector('.herdr-mobile-session .herdr-native-prompt-card textarea')`))) {
				await openOnPhone(page, 'buckthorn-draft', sleep);
			}
			await page.eval(clearDraft('.herdr-mobile-session'));
			await page.tap('.herdr-mobile-session .herdr-native-prompt-card textarea');
			await page.type(DRAFT_PHONE);
			await page.until(`document.querySelector('.herdr-prompt-suggestion')`, 'the skill menu');
			await sleep(1200);
			await page.eval(TIDY);
			await save('mobile-3-prompt-expanded', PHONE_CLIP);
			// Leave no draft behind for the next shot.
			await page.eval(clearDraft('.herdr-mobile-session'));
		},
	},
	{
		name: 'mobile-4-terminal-keybar',
		async take(ctx) {
			const { page, sleep, save } = ctx;
			await phone(ctx);
			if (!(await page.eval(`!!document.querySelector('.herdr-mobile-session')`))) await openOnPhone(page, 'buckthorn-draft', sleep);
			await page.tap('.workspace-leaf.mod-active .view-action[aria-label="Show terminal"]');
			await page.until(`document.querySelector('.herdr-mobile-keybar')`, 'the key bar');
			await sleep(4000);
			await page.eval(TIDY);
			await save('mobile-4-terminal-keybar', PHONE_CLIP);
		},
	},
	{
		name: 'mobile-5-session-header',
		async take(ctx) {
			const { page, sleep, save } = ctx;
			await phone(ctx);
			await openOnPhone(page, 'vault-lint', sleep);
			// The whole session, scrolled to the top: the header scrolls with the conversation.
			const loadEarlier = `[...document.querySelectorAll('.herdr-mobile-session button')].find((b) => b.innerText.includes('Load earlier'))`;
			if (await page.eval(`!!${loadEarlier}`)) {
				await page.eval(`${loadEarlier}.click(), true`);
				await sleep(2500);
			}
			await page.eval(`(() => { for (const el of document.querySelectorAll('.herdr-mobile-session *')) if (el.scrollHeight > el.clientHeight + 10 && getComputedStyle(el).overflowY !== 'visible') el.scrollTop = 0; return true; })()`);
			await sleep(1500);
			await page.eval(TIDY);
			await save('mobile-5-session-header', PHONE_CLIP);
		},
	},
);
