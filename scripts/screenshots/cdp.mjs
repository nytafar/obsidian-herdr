/**
 * A small Chrome DevTools Protocol client for the headless Obsidian the
 * screenshot run starts: evaluate in the page, click, tap, type, and capture.
 */

import { writeFileSync } from 'node:fs';

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** The Obsidian window's page on `port`, once Electron answers. */
export async function connectPage(port, { timeoutMs = 60_000 } = {}) {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		try {
			const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
			const page = list.find((target) => target.type === 'page' && target.url.endsWith('index.html'));
			if (page) return await Page.open(page.webSocketDebuggerUrl, port, page.id);
		} catch {
			// Not listening yet.
		}
		if (Date.now() > deadline) throw new Error(`no Obsidian page on CDP port ${port}`);
		await sleep(500);
	}
}

export class Page {
	static async open(url, port, targetId) {
		const ws = new WebSocket(url);
		await new Promise((resolve, reject) => {
			ws.addEventListener('open', resolve, { once: true });
			ws.addEventListener('error', reject, { once: true });
		});
		return new Page(ws, port, targetId);
	}

	constructor(ws, port, targetId) {
		this.ws = ws;
		this.port = port;
		this.targetId = targetId;
		this.nextId = 1;
		this.pending = new Map();
		ws.addEventListener('message', (event) => {
			const message = JSON.parse(event.data);
			const done = message.id && this.pending.get(message.id);
			if (!done) return;
			this.pending.delete(message.id);
			if (message.error) done.reject(new Error(`${done.method}: ${message.error.message}`));
			else done.resolve(message.result);
		});
		ws.addEventListener('close', () => {
			for (const { reject, method } of this.pending.values()) reject(new Error(`${method}: CDP closed`));
			this.pending.clear();
		});
	}

	call(method, params = {}) {
		return new Promise((resolve, reject) => {
			const id = this.nextId++;
			this.pending.set(id, { resolve, reject, method });
			this.ws.send(JSON.stringify({ id, method, params }));
		});
	}

	/** Evaluates `expression` (awaiting a promise) and returns its JSON value. */
	async eval(expression) {
		const result = await this.call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
		if (result.exceptionDetails) {
			const detail = result.exceptionDetails.exception?.description ?? result.exceptionDetails.text;
			throw new Error(`in page: ${detail}`);
		}
		return result.result?.value;
	}

	/** Polls `expression` until it is truthy; returns its value. */
	async until(expression, what, timeoutMs = 30_000) {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			let value = null;
			try {
				value = await this.eval(expression);
			} catch {
				// The page may be reloading.
			}
			if (value) return value;
			if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
			await sleep(300);
		}
	}

	/** The centre of the first visible element matching `selector` whose text includes `text`. */
	async centre(selector, text = '') {
		const point = await this.eval(`(() => {
			const all = [...document.querySelectorAll(${JSON.stringify(selector)})]
				.filter((el) => el.offsetParent !== null || el.getClientRects().length > 0)
				.filter((el) => el.innerText.includes(${JSON.stringify(text)}));
			const el = all[0];
			if (!el) return null;
			el.scrollIntoView({ block: 'nearest' });
			const r = el.getBoundingClientRect();
			return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
		})()`);
		if (!point) throw new Error(`nothing matches ${selector}${text ? ` with "${text}"` : ''}`);
		return point;
	}

	async click(selector, text = '') {
		const { x, y } = await this.centre(selector, text);
		await this.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
		await this.call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
		await this.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
	}

	async tap(selector, text = '') {
		const { x, y } = await this.centre(selector, text);
		await this.call('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
		await sleep(40);
		await this.call('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
	}

	/** Inserts text into the focused element, as an IME would. */
	async type(text) {
		await this.call('Input.insertText', { text });
	}

	async key(key, code = key, keyCode = 0) {
		await this.call('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code, windowsVirtualKeyCode: keyCode });
		await this.call('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode });
	}

	/** The window at `width`×`height` CSS px, device scale `scale`. */
	async viewport(width, height, scale, mobile) {
		await this.call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile });
		await this.call('Emulation.setTouchEmulationEnabled', mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false });
	}

	/** Saves the viewport as PNG, clipped to `clip` CSS px at `scale` when given. */
	async capture(file, clip) {
		const params = { format: 'png', captureBeyondViewport: false };
		if (clip) params.clip = clip;
		const result = await this.call('Page.captureScreenshot', params);
		writeFileSync(file, Buffer.from(result.data, 'base64'));
	}

	close() {
		this.ws.close();
	}
}
