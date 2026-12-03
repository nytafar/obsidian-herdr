/**
 * Claude voice (issue #199): Claude Code's own `/voice` dictation as a
 * transcription backend like any other, whose text comes back to the box.
 *
 * A Claude that does nothing but dictate runs in a hidden hc terminal on the
 * host, recording from a PipeWire pipe source. A take presses its dictation
 * key, writes 16 kHz PCM into the pipe, and presses the key again. Claude
 * submits what it heard; a `UserPromptSubmit` hook keeps the text and blocks
 * the prompt, so no model is called (`findings/claude-voice-dictator.md`).
 *
 * Everything goes through hc's ordinary API (`machine.exec`, `terminal.*`),
 * which a phone already has over the relay. Shared by both halves
 * (ADR-0012): nothing here needs Node.
 */

import { base64Bytes, utf8Text } from '../bytes';
import { LABEL_DICTATION } from '../hc/model';
import { setTimer } from '../hostTimers';
import { floatToInt16, int16Base64, joinInt16, PCM_RATE, Resampler } from './pcm';
import { VoiceError, type BackendTake, type TakeContext, type VoiceAudio, type VoiceBackend, type VoiceResult } from './types';

/** The connected hc, on this machine or through SSH or the relay. */
export interface DictationHost {
	/**
	 * The vault's folder there, where Claude runs: the user has trusted it
	 * for agents already, and the trust question is theirs to answer. Empty
	 * for hc's own default.
	 */
	cwd: string;
	request<T>(method: string, params?: unknown): Promise<T>;
}

export interface ClaudeVoiceOptions {
	/** The herdr-core connection now; null when there is none. */
	host?: () => DictationHost | null;
	sleep?: (ms: number) => Promise<void>;
	/** The hidden terminal's name; live checks name their own. */
	terminal?: string;
}

export const NO_DICTATION_HOST = 'Claude voice needs a connected herdr-core runtime.';
export const NO_CLAUDE_AUDIO = 'No live audio reached Claude voice on this device.';

/** The hidden terminal's name, one per host. */
export const DICTATION_TERMINAL = 'gjetr-dictation';

/** Audio goes to the host in pieces of about this length. */
const PUSH_MS = 250;
/** A take left without audio this long (a lost phone) no longer holds the dictation. */
const STALE_LOCK_MIN = 1;
/** An unused dictating Claude ends itself after this long. */
const IDLE_MIN = 15;

const DIR = 'dir="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/gjetr-dictation"; PATH="$HOME/.local/bin:$PATH"; export PATH';

/** Says what the host lacks, one word, or nothing. */
const CHECK_SCRIPT = `${DIR}
command -v pactl >/dev/null || { echo pactl; exit 0; }
command -v claude >/dev/null || { echo claude; exit 0; }`;

/**
 * The hidden terminal's program: the pipe source, Claude on it, and both
 * gone when Claude ends. `$1` is the dictation language, or empty. Only
 * this Claude records from the pipe; the machine's default microphone and
 * the user's Claude settings are not touched.
 */
const RUN_SCRIPT = `${DIR}
umask 077
rm -rf "$dir"; mkdir -p "$dir" || exit 1
cat > "$dir/hook.sh" <<'END'
cat > "$1/text.new" && mv "$1/text.new" "$1/text"
exit 2
END
language=; [ -n "$1" ] && language="\\"language\\":\\"$1\\","
printf '{%s"voice":{"enabled":true,"mode":"tap"},"hooks":{"UserPromptSubmit":[{"hooks":[{"type":"command","command":"sh %s/hook.sh %s"}]}]}}' "$language" "$dir" "$dir" > "$dir/settings.json"
pactl list short modules | grep 'source_name=gjetr_dictation' | cut -f1 | while read -r old; do pactl unload-module "$old"; done
module=$(pactl load-module module-pipe-source source_name=gjetr_dictation file="$dir/pipe" format=s16le rate=${PCM_RATE} channels=1 source_properties=device.description=Gjetr-dictation) || exit 1
touch "$dir/used"
(while sleep 30; do [ -n "$(find "$dir/used" -mmin +${IDLE_MIN})" ] && pkill -P $$ -x claude; done) &
watch=$!
trap 'kill $watch; pactl unload-module "$module"; rm -rf "$dir"' EXIT
trap 'exit 1' HUP INT TERM
PIPEWIRE_NODE=gjetr_dictation claude --settings "$dir/settings.json" --setting-sources "" --strict-mcp-config --tools ""`;

/** Takes the dictation for one take and empties what an earlier one left in the pipe. Exit 4: another take has it. */
const BEGIN_SCRIPT = `${DIR}
cd "$dir" || exit 3
[ -n "$(find lock -maxdepth 0 -mmin +${STALE_LOCK_MIN} 2>/dev/null)" ] && rmdir lock
mkdir lock 2>/dev/null || exit 4
touch used; rm -f text
timeout 1 dd if=pipe of=/dev/null iflag=nonblock bs=65536 2>/dev/null
exit 0`;

/** One piece of audio, from stdin into the pipe. */
const PUSH_SCRIPT = `${DIR}
cd "$dir" && touch lock used && exec cat > pipe`;

/** The hook's text, once it is there; nothing after `$1` twentieths of a second. */
const TEXT_SCRIPT = `${DIR}
cd "$dir" || exit 3
i=0; while [ ! -s text ] && [ "$i" -lt "$1" ]; do sleep 0.05; i=$((i+1)); done
cat text 2>/dev/null; exit 0`;

const END_SCRIPT = `${DIR}
rmdir "$dir/lock" 2>/dev/null; exit 0`;

interface ExecResult {
	code?: number | null;
	stdout?: string;
	timed_out?: boolean;
}

/** Claude's `language` setting for an ISO 639-1 code: the English name, lowercase. */
export function claudeLanguage(code: string): string {
	const base = code.trim().toLowerCase().split(/[-_]/)[0] ?? '';
	if (!/^[a-z]{2,3}$/.test(base)) return '';
	if (base === 'nb' || base === 'nn' || base === 'no') return 'norwegian';
	try {
		const name = new Intl.DisplayNames(['en'], { type: 'language' }).of(base) ?? '';
		return /^[A-Za-z]+$/.test(name) && name.toLowerCase() !== base ? name.toLowerCase() : '';
	} catch {
		return '';
	}
}

/** What the dictating Claude's input holds: the words so far, without the prompt sign and the level meter. */
export function dictatedText(screen: string): string {
	const lines = screen.split('\n');
	let start = -1;
	lines.forEach((line, index) => {
		if (/^❯/.test(line)) start = index;
	});
	if (start < 0) return '';
	const words: string[] = [];
	for (const line of lines.slice(start)) {
		if (/^─{10}/.test(line)) break;
		words.push(line.replace(/^❯/, '').replace(/[▁-█]/g, '').trim());
	}
	return words.filter((line) => line !== '').join(' ');
}

/** Whether Claude stands at its empty or filled prompt, not at a dialog, where keys would answer it. */
function atPrompt(screen: string): boolean {
	return /^❯/m.test(screen) && screen.includes('shift+tab');
}

function asksTrust(screen: string): boolean {
	return screen.includes('trust this folder');
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimer(resolve, ms));

/** The dictating Claude on one host, as one take drives it. */
class Dictation {
	private locked = false;
	private recording = false;
	/**
	 * When the pipe has played what was written to it. A write returns once
	 * the pipe holds the audio, up to two seconds before Claude hears it, and
	 * what is left there at the stop is lost from this take and heard in the next.
	 */
	private playedAt = 0;

	constructor(
		private readonly host: DictationHost,
		private readonly language: string,
		private readonly sleep: (ms: number) => Promise<void>,
		private readonly terminal: string,
	) {}

	private async exec(script: string, args: string[] = [], input?: string, timeout = 10): Promise<{ code: number; out: string }> {
		const result = await this.host.request<ExecResult>('machine.exec', {
			argv: ['sh', '-c', script, 'sh', ...args],
			...(input === undefined ? {} : { input }),
			timeout,
		});
		if (result.timed_out) throw new VoiceError('Claude voice stopped taking audio.', true, true);
		return { code: result.code ?? 0, out: utf8Text(base64Bytes(result.stdout ?? '')) };
	}

	private keys(...keys: string[]): Promise<unknown> {
		return this.host.request('terminal.keys', { terminal: this.terminal, keys });
	}

	async screen(): Promise<string> {
		const read = await this.host.request<{ text?: unknown } | null>('terminal.read', { terminal: this.terminal });
		return typeof read?.text === 'string' ? read.text : '';
	}

	/** Waits until the screen passes `test`; false after `ms`. */
	private async shows(test: (screen: string) => boolean, ms: number): Promise<boolean> {
		for (let waited = 0; waited < ms; waited += 100) {
			const screen = await this.screen().catch(() => '');
			if (test(screen)) return true;
			await this.sleep(100);
		}
		return false;
	}

	/** Starts the hidden terminal, unless one runs with this language. */
	private async ensure(): Promise<void> {
		const label = this.language || 'auto';
		const running = await this.host
			.request<{ state?: unknown; labels?: Record<string, string> } | null>('terminal.get', { terminal: this.terminal })
			.catch(() => null);
		if (running?.state === 'live') {
			if (running.labels?.[LABEL_DICTATION] === label && atPrompt(await this.screen())) return;
			await this.kill();
		}
		const lacks = (await this.exec(CHECK_SCRIPT)).out.trim();
		if (lacks === 'pactl') throw new VoiceError('Claude voice needs PipeWire on the host, with pactl.', true, true);
		if (lacks === 'claude') throw new VoiceError('Claude Code was not found on the host.', true, true);
		await this.host.request('terminal.run', {
			argv: ['sh', '-c', RUN_SCRIPT, 'sh', this.language],
			name: this.terminal,
			labels: { [LABEL_DICTATION]: label },
			...(this.host.cwd ? { cwd: this.host.cwd } : {}),
			no_parent: true,
			no_notify: true,
			rm: true,
		});
		if (await this.shows((screen) => atPrompt(screen) || asksTrust(screen), 15_000)) {
			if (atPrompt(await this.screen())) return;
			await this.kill();
			throw new VoiceError(`Claude asks whether to trust ${this.host.cwd || 'its folder'}. Open Claude there once and answer, then try again.`, true, true);
		}
		await this.kill();
		throw new VoiceError('Claude did not start for dictation. Open Claude in a terminal on the host once, and check that it is signed in.', true, true);
	}

	/** Ends the hidden terminal and waits for its program to take the pipe down. */
	private async kill(): Promise<void> {
		await this.host.request('terminal.kill', { terminal: this.terminal }).catch(() => undefined);
		await this.sleep(700);
	}

	async begin(): Promise<void> {
		await this.ensure();
		const begun = await this.exec(BEGIN_SCRIPT);
		if (begun.code === 4) throw new VoiceError('Another device is dictating through Claude voice.', true, true);
		if (begun.code !== 0) throw new VoiceError('Claude voice is not ready on the host.', true, true);
		this.locked = true;
		// Tap mode records only from an empty input.
		await this.keys('ctrl+u');
		await this.keys('space');
		this.recording = true;
		if (!(await this.shows((screen) => screen.includes('REC'), 3000))) {
			throw new VoiceError('Claude did not start recording. Check that voice works in Claude Code on the host (/voice).', true, true);
		}
	}

	async push(samples: Int16Array): Promise<void> {
		this.playedAt = Math.max(this.playedAt, Date.now()) + (samples.length / PCM_RATE) * 1000;
		const { code } = await this.exec(PUSH_SCRIPT, [], int16Base64(samples), 30);
		if (code !== 0) throw new VoiceError('Claude voice stopped taking audio.', true, true);
	}

	async end(): Promise<string> {
		await this.sleep(Math.max(0, this.playedAt - Date.now()) + 100);
		await this.keys('space');
		this.recording = false;
		let heard = (await this.exec(TEXT_SCRIPT, ['30'])).out;
		if (!heard) {
			// Under three words Claude leaves the text in its input, unsent.
			if (dictatedText(await this.screen()) === '') return '';
			await this.keys('enter');
			heard = (await this.exec(TEXT_SCRIPT, ['100'])).out;
		}
		if (!heard) throw new VoiceError('Claude did not give the text back in time.', true, true);
		const prompt = (JSON.parse(heard) as { prompt?: unknown }).prompt;
		return typeof prompt === 'string' ? prompt.trim() : '';
	}

	/** Leaves the dictation ready for the next take, whatever happened to this one. */
	async release(): Promise<void> {
		if (!this.locked) return;
		this.locked = false;
		try {
			if (this.recording) {
				this.recording = false;
				await this.keys('space');
				await this.sleep(1000);
			}
			// A blocked prompt is put back in the input.
			await this.keys('ctrl+u');
		} finally {
			await this.exec(END_SCRIPT);
		}
	}
}

class ClaudeVoiceTake implements BackendTake {
	/** The whole take as 16 kHz samples: a Retry plays it again. */
	private readonly samples: Int16Array[] = [];
	private resampler: Resampler | null = null;
	private stopped = false;
	private cancelled = false;
	/** The live run over the samples; a Retry starts another. */
	private run: Promise<string> | null;

	constructor(
		private readonly context: TakeContext,
		private readonly options: ClaudeVoiceOptions,
	) {
		this.run = this.dictate();
		// Reported by finish; never an unhandled rejection before it.
		this.run.catch(() => undefined);
	}

	pcm(samples: Float32Array, sampleRate: number): void {
		if (this.stopped || this.cancelled) return;
		if (this.resampler?.fromRate !== sampleRate) this.resampler = new Resampler(sampleRate, PCM_RATE);
		this.samples.push(floatToInt16(this.resampler.process(samples)));
	}

	private async dictate(): Promise<string> {
		const sleep = this.options.sleep ?? pause;
		const host = this.options.host?.() ?? null;
		if (!host) throw new VoiceError(NO_DICTATION_HOST, true, true);
		const dictation = new Dictation(host, claudeLanguage(this.context.profile.language), sleep, this.options.terminal ?? DICTATION_TERMINAL);
		let watching = true;
		try {
			await dictation.begin();
			void this.watch(dictation, sleep, () => watching);
			let sent = 0;
			// Recording's first moments are lost where the source starts; they are silence, not a word.
			await dictation.push(new Int16Array(PCM_RATE / 5));
			while (!this.cancelled) {
				// Read before the samples: what came in before the stop is always sent.
				const last = this.stopped;
				const chunk = joinInt16(this.samples.slice(sent));
				sent = this.samples.length;
				// In pieces the pipe takes at once or nearly: it plays at the speed of speech.
				const step = PCM_RATE;
				for (let at = 0; at < chunk.length && !this.cancelled; at += step) await dictation.push(chunk.subarray(at, at + step));
				if (last) break;
				await sleep(PUSH_MS);
			}
			watching = false;
			if (this.cancelled) return '';
			if (sent === 0) throw new VoiceError(NO_CLAUDE_AUDIO, true, true);
			// A little silence, so the last word is not cut where the pipe ends.
			await dictation.push(new Int16Array(PCM_RATE / 5));
			return await dictation.end();
		} finally {
			watching = false;
			await dictation.release().catch(() => undefined);
		}
	}

	/** Reports the words as Claude shows them, while recording runs. */
	private async watch(dictation: Dictation, sleep: (ms: number) => Promise<void>, on: () => boolean): Promise<void> {
		let shown = '';
		while (on()) {
			const text = dictatedText(await dictation.screen().catch(() => ''));
			if (on() && text !== '' && text !== shown) {
				shown = text;
				this.context.report.partial(text);
			}
			await sleep(400);
		}
	}

	suspend(): void {
		this.stopped = true;
	}

	async finish(_audio: VoiceAudio | null): Promise<VoiceResult> {
		this.stopped = true;
		const run = this.run ?? this.dictate();
		this.run = null;
		try {
			const text = await run;
			if (this.cancelled) throw new VoiceError('Cancelled.', false);
			return { kind: 'text', text };
		} catch (error) {
			if (error instanceof VoiceError) throw error;
			throw new VoiceError(`Claude voice failed: ${error instanceof Error ? error.message : String(error)}`, true, true);
		}
	}

	cancel(): void {
		this.cancelled = true;
	}
}

/** Claude Code's dictation, as a backend whose text comes back to the box. */
export function claudeVoiceBackend(options: ClaudeVoiceOptions = {}): VoiceBackend {
	return {
		id: 'claude-voice',
		label: 'Claude voice (dictation in Claude Code)',
		audio: 'pcm-stream',
		delivers: 'composer',
		livePcm: true,
		unavailable: () => (options.host ? null : NO_DICTATION_HOST),
		start: (context) => new ClaudeVoiceTake(context, options),
	};
}
