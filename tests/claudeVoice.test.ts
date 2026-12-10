import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { atPrompt, claudeLanguage, claudeVoiceBackend, claudeVoiceLacks, dictatedText, NO_CLAUDE_AGAIN, NO_DICTATION_HOST, type DictationHost } from '../src/voice/claudeVoice';
import { HcError } from '../src/hc/connection';
import { inHcScope, LABEL_DICTATION, LABEL_SPACE, type HcTerminal } from '../src/hc/model';
import { pasteBytes } from '../src/voice/terminalDictation';
import type { VoiceProfile } from '../src/voice/types';

const IDLE = '──────────────\n❯ \n──────────────\n  ⏵⏵ auto mode on (shift+tab to cycle)';
const REC = '──────────────\n❯ ▅\n──────────────\n  ⏵⏵ auto mode on (shift+tab to cycle)  ● REC · tap to send';
const TRUST = ' Quick safety check\n ❯ No, exit\n   Yes, I trust this folder';

/** A host whose Claude hears `heard`; `submits` is whether it sends the text by itself. */
function fakeHost(heard: string, { submits = true, trust = false, lacks = '' } = {}) {
	const keys: string[] = [];
	let running = false;
	let recording = false;
	let input = '';
	let hook = '';
	let pushed = 0;
	const out = (text: string, code = 0) => ({ code, stdout: Buffer.from(text).toString('base64') });
	const host: DictationHost = {
		id: 'host',
		cwd: '/vault',
		request: async <T>(method: string, params?: unknown): Promise<T> => {
			const given = params as { argv?: string[]; keys?: string[]; input?: string };
			let result: unknown = {};
			if (method === 'terminal.run') running = true;
			else if (method === 'terminal.kill') running = false;
			else if (method === 'terminal.read') result = { text: trust ? TRUST : recording ? REC : input ? IDLE.replace('❯ ', `❯ ${input}`) : IDLE };
			else if (method === 'terminal.keys') {
				for (const key of given.keys ?? []) {
					keys.push(key);
					if (key === 'ctrl+u') input = '';
					if (key === 'enter' && input) hook = input;
					if (key === 'space') {
						recording = !recording;
						if (!recording) {
							input = heard;
							if (submits) hook = heard;
						}
					}
				}
			} else if (method === 'machine.exec') {
				const script = given.argv?.[2] ?? '';
				if (given.input !== undefined) pushed += atob(given.input).length / 2;
				if (script.includes('RUNNING')) result = out('yes');
				else if (script.includes('echo pipewire')) result = out(lacks);
				else if (script.includes('cat text')) result = out(hook ? JSON.stringify({ prompt: hook }) : '');
				else result = out('');
			}
			return result as T;
		},
	};
	return { host, keys, pushed: () => pushed, running: () => running };
}

/** The script a PowerShell argv carries. */
function decodePowershell(argv: string[]): string {
	const bytes = atob(argv[argv.length - 1] ?? '');
	let text = '';
	for (let index = 0; index < bytes.length; index += 2) text += String.fromCharCode(bytes.charCodeAt(index) | (bytes.charCodeAt(index + 1) << 8));
	return text;
}

/** A Windows host whose Claude records the microphone and hears `heard`. */
function windowsHost(heard: string) {
	const keys: string[] = [];
	const scripts: string[] = [];
	const argv0 = new Set<string>();
	let recording = false;
	let hook = '';
	const host: DictationHost = {
		id: 'windows',
		cwd: 'C:\\vault',
		windows: true,
		request: async <T>(method: string, params?: unknown): Promise<T> => {
			const given = params as { argv?: string[]; keys?: string[] };
			let result: unknown = {};
			if (given.argv) {
				argv0.add(given.argv[0] ?? '');
				scripts.push(decodePowershell(given.argv));
			}
			if (method === 'terminal.read') result = { text: recording ? REC : IDLE };
			else if (method === 'terminal.keys') {
				for (const key of given.keys ?? []) {
					keys.push(key);
					if (key === 'space') {
						recording = !recording;
						if (!recording) hook = JSON.stringify({ prompt: heard });
					}
				}
			} else if (method === 'machine.exec') {
				const script = scripts[scripts.length - 1] ?? '';
				const text = script.includes("Join-Path $dir 'text'") && hook ? Buffer.from(hook).toString('base64') : '';
				result = { code: 0, stdout: Buffer.from(text).toString('base64') };
			}
			return result as T;
		},
	};
	return {
		host,
		keys,
		scripts,
		get argv0() {
			return [...argv0];
		},
		/** Claude stops listening by itself, as after a minute without words. */
		stopListening: () => {
			recording = false;
		},
	};
}

const profile = { language: 'no' } as VoiceProfile;
const quick = async (): Promise<void> => {
	await new Promise((resolve) => setTimeout(resolve, 0));
};

function start(host: DictationHost | null) {
	const backend = claudeVoiceBackend({ host: () => host, sleep: quick });
	return backend.start({ takeId: 1, profile, secret: null, report: { readiness: () => undefined, partial: () => undefined } });
}

describe('Claude voice (#199)', () => {
	it('gives the text Claude heard back, and presses nothing but its dictation key', async () => {
		const fake = fakeHost('Se på feilen i innloggingen');
		const take = start(fake.host);
		take.pcm?.(new Float32Array(16_000).fill(0.1), 16_000);
		expect(await take.finish(null)).toEqual({ kind: 'text', text: 'Se på feilen i innloggingen' });
		// The audio, and a little silence on each side of it.
		expect(fake.pushed()).toBeGreaterThan(16_000);
		expect(fake.keys).toEqual(['space', 'space']);
	});

	it('presses enter for a short take, which Claude leaves unsent', async () => {
		const fake = fakeHost('Hei', { submits: false });
		const take = start(fake.host);
		take.pcm?.(new Float32Array(8000).fill(0.1), 16_000);
		expect(await take.finish(null)).toEqual({ kind: 'text', text: 'Hei' });
		expect(fake.keys).toContain('enter');
	});

	it('never presses a key at the trust question, and ends the terminal', async () => {
		const fake = fakeHost('x', { trust: true });
		await expect(start(fake.host).finish(null)).rejects.toThrow('trust /vault');
		await expect(start({ ...fakeHost('x', { trust: true }).host, cwd: '' }).finish(null)).rejects.toThrow('Vault folder on the host');
		expect(fake.keys).toEqual([]);
		expect(fake.running()).toBe(false);
	});

	it('fails so that a fallback can take over when the host lacks PipeWire, or nothing is connected', async () => {
		await expect(start(fakeHost('x', { lacks: 'pipewire' }).host).finish(null)).rejects.toMatchObject({ transient: true });
		await expect(start(null).finish(null)).rejects.toMatchObject({ transient: true, message: NO_DICTATION_HOST });
	});

	it('on Windows, starts and stops Claude on the microphone, and reads the hook’s text', async () => {
		const fake = windowsHost('Hei fra Windows, æøå');
		const states: string[] = [];
		const take = claudeVoiceBackend({ host: () => fake.host, sleep: quick }).start({
			takeId: 1,
			profile,
			secret: null,
			report: { readiness: (state) => void states.push(state), partial: () => undefined },
		});
		take.pcm?.(new Float32Array(16_000).fill(0.1), 16_000);
		expect(await take.finish(null)).toEqual({ kind: 'text', text: 'Hei fra Windows, æøå' });
		expect(fake.keys).toEqual(['space', 'space']);
		// Started through PowerShell, never sh; nothing was sent as audio.
		expect(fake.argv0).toEqual(['powershell']);
		expect(fake.scripts.some((script) => script.includes('Start-Process -FilePath claude') && script.includes("language = 'norwegian'"))).toBe(true);
		expect(fake.scripts.every((script) => !script.includes('cat > pipe'))).toBe(true);
		expect(states).toEqual(['waiting', 'ready']);
	});

	it('on Windows, says why a take broke off instead of playing it again', async () => {
		const fake = windowsHost('x');
		const take = claudeVoiceBackend({ host: () => fake.host, sleep: quick }).start({
			takeId: 1,
			profile,
			secret: null,
			report: { readiness: () => undefined, partial: () => undefined },
		});
		take.pcm?.(new Float32Array(16_000).fill(0.1), 16_000);
		while (fake.keys.length === 0) await quick();
		fake.stopListening();
		const finished = take.finish(null);
		await expect(finished).rejects.toThrow('stopped listening');
		await expect(finished).rejects.not.toThrow(NO_CLAUDE_AGAIN);
		expect(fake.keys).toEqual(['space']);
	});

	it('asks a Windows machine through PowerShell whether it can', async () => {
		const asked: string[] = [];
		const host: DictationHost = {
			id: 'w',
			cwd: 'C:\\v',
			windows: true,
			request: async <T>(_method: string, params?: unknown): Promise<T> => {
				const argv = (params as { argv: string[] }).argv;
				asked.push(decodePowershell(argv));
				return { code: 0, stdout: btoa('signin\r\n') } as T;
			},
		};
		await expect(claudeVoiceLacks(host)).resolves.toMatch('not signed in');
		expect(asked[0]).toContain('claude auth status');
	});

	it('says a machine without sh, as Windows is, cannot dictate, instead of waiting for an answer', async () => {
		const failing = (error: Error): DictationHost => ({
			id: 'windows',
			cwd: 'C:\\vault',
			request: () => Promise.reject(error),
		});
		const noShell = new HcError('machine.exec', { code: -32000, message: 'cannot start sh: program not found', data: { kind: 'spawn_failed' } });
		await expect(claudeVoiceLacks(failing(noShell))).resolves.toMatch('Obsidian on the machine the agents run on');
		const take = start(failing(noShell)).finish(null);
		await expect(take).rejects.toThrow('Claude voice on Windows');
		await expect(take).rejects.toMatchObject({ transient: true });
		// A machine that did not answer is still asked again.
		await expect(claudeVoiceLacks(failing(new Error('timed out')))).rejects.toThrow('timed out');
	});

	it('reads the words so far from the input, wrapped or not, without the level meter', () => {
		expect(dictatedText('● old\n❯ Hei, kan du\n  se på ▅\n──────────────\n  ⏵⏵ auto')).toBe('Hei, kan du se på');
		expect(dictatedText(IDLE)).toBe('');
	});

	it('knows Claude’s input in every permission mode, and no dialog for one', () => {
		const screen = (name: string): string => readFileSync(`tests/fixtures/screens/claude-2.1.318/${name}.txt`, 'utf8');
		for (const mode of ['manual', 'auto', 'plan', 'accept-edits']) expect(atPrompt(screen(`hc-60-footer-${mode}`)), mode).toBe(true);
		expect(atPrompt(screen('hc-footer-manual'))).toBe(true);
		expect(dictatedText(screen('hc-footer-manual'))).toBe('');
		for (const dialog of ['trust', 'bash-permission', 'model-picker-back', 'ask-single']) expect(atPrompt(screen(`hc-60-${dialog}`)), dialog).toBe(false);
	});

	it('names the language as Claude does', () => {
		expect(claudeLanguage('nb-NO')).toBe('norwegian');
		expect(claudeLanguage('en')).toBe('english');
		expect(claudeLanguage('')).toBe('');
	});

	it('keeps the dictating terminal out of the agent list', () => {
		const terminal = { address: 't1', labels: { [LABEL_SPACE]: 's1' } } as unknown as HcTerminal;
		const space = { kind: 'space', id: 's1', name: 'x', method: 'label' } as const;
		expect(inHcScope(terminal, space)).toBe(true);
		expect(inHcScope({ ...terminal, labels: { ...terminal.labels, [LABEL_DICTATION]: 'auto' } }, space)).toBe(false);
	});
});

describe('dictation into a terminal', () => {
	it('pastes as the program asks, and never submits', () => {
		expect(pasteBytes('Hei\ndu\u001b', true)).toBe('\u001b[200~Hei\ndu\u001b[201~');
		expect(pasteBytes('Hei\ndu', false)).toBe('Hei du');
	});
});
