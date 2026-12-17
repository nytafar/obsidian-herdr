/**
 * Claude voice (issue #199): Claude Code's own `/voice` dictation as a
 * transcription backend like any other, whose text comes back to the box.
 *
 * Each take has a Claude of its own in a hidden hc terminal on the host,
 * recording from a PipeWire pipe source made for it, or on Windows from a
 * virtual audio cable that only Gjetr's Claude records from
 * (`windowsAudio.ts`). The take presses its
 * dictation key, writes 16 kHz PCM into the pipe, and presses the key again.
 * Claude submits what it heard; a `UserPromptSubmit` hook keeps the text and
 * blocks the prompt, so no model is called (`findings/claude-voice-dictator.md`).
 * Then the terminal ends and takes the source with it. Nothing is shared
 * between takes or devices: a reused Claude kept the last take's text, audio
 * and toggle state. A fresh one is made ready for the next take instead,
 * since a start costs a second or more.
 *
 * Everything goes through hc's ordinary API (`machine.exec`, `terminal.*`),
 * which a phone already has over the relay. Shared by both halves
 * (ADR-0012): nothing here needs Node.
 */

import { base64Bytes, utf8Bytes, utf8Text } from '../bytes';
import { LABEL_DICTATION } from '../hc/dictationLabel';
import { setTimer } from '../hostTimers';
import { floatToInt16, int16Base64, joinInt16, PCM_RATE, Resampler } from './pcm';
import { VoiceError, type BackendTake, type FinishMode, type TakeContext, type VoiceAudio, type VoiceBackend, type VoiceResult } from './types';
import { WIN_AUDIO_VERSION, WIN_CHECK_SCRIPT, winAudioFiles } from './windowsAudio';

/** The connected hc, on this machine or through SSH or the relay. */
export interface DictationHost {
	/** Which machine it is, so what it can do is asked once. */
	id: string;
	/**
	 * The vault's folder there, where Claude runs: the user has trusted it
	 * for agents already, and the trust question is theirs to answer. Empty
	 * for hc's own default.
	 */
	cwd: string;
	request<T>(method: string, params?: unknown): Promise<T>;
	/**
	 * A Windows machine that Obsidian itself runs on. Without a virtual
	 * audio cable to hand Claude the take, Claude records this machine's
	 * microphone itself and Gjetr only starts and stops it, through
	 * PowerShell. Set only where the person dictating sits at that machine;
	 * any other Windows host is known by having no `sh`, and needs the cable.
	 */
	windows?: boolean;
}

export interface ClaudeVoiceOptions {
	/** The herdr-core connection now; null when there is none. */
	host?: () => DictationHost | null;
	sleep?: (ms: number) => Promise<void>;
	/** What the hidden terminals' names start with; live checks name their own. */
	terminal?: string;
}

export const NO_DICTATION_HOST = 'Claude voice needs a connected herdr-core runtime.';
export const NO_CLAUDE_AUDIO = 'No live audio reached Claude voice on this device.';
export const NO_CLAUDE_TEXT = 'Claude gave no text back. The recording is kept; try again.';
export const NO_CLAUDE_AGAIN = 'On Windows without an audio cable Claude voice hears the microphone as you speak, and cannot take a recording again.';
export const NOT_FROM_CABLE = 'Claude does not record from Gjetr on that machine, so it was stopped.';

/** What the hidden terminals' names start with. */
export const DICTATION_TERMINAL = 'gjetr-dictation';

/** Audio goes to the host in pieces of about this length. */
const PUSH_MS = 150;
/** A Claude made ready and not used ends by itself after this long. */
const IDLE_MIN = 10;
/** How far ahead of Claude's hearing audio is written: PipeWire drops what piles up in the pipe. */
const AHEAD_MS = 300;
/**
 * How much later than written a cable plays: the feeder's look for files,
 * Windows' buffers and the cable's own. Stopped before its last word
 * arrives, Claude keeps the text in its input instead of sending it.
 */
const CABLE_LAG_MS = 600;
/** How long a take with sound in it waits for its text: Claude asks once more by itself when its service is slow. */
const TEXT_WAIT_MS = 8000;
/** How long a silent one does. */
const QUIET_WAIT_MS = 1500;
/** Samples kept from the silence before the first word. */
const LEAD = PCM_RATE * 0.3;
/** A tenth of a second under this level, of 1, is silence on any microphone. */
const QUIET = 0.003;

/** `$1` is the take's id in every script. */
const DIR = 'run="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"; dir="$run/gjetr-dictation-$1"; PATH="$HOME/.local/bin:$PATH"; export PATH';

/** Says what the host lacks, one word, or nothing. Only PipeWire routes one program's recording to the pipe. */
const CHECK_SCRIPT = `${DIR}
case "$(uname -s 2>/dev/null)" in MINGW*|MSYS*|CYGWIN*) echo windows; exit 0;; esac
command -v pactl >/dev/null && LC_ALL=C pactl info 2>/dev/null | grep -q PipeWire || { echo pipewire; exit 0; }
command -v claude >/dev/null || { echo claude; exit 0; }`;

/** The same, and what a take cannot tell in time: a sound card, which Claude's recorder wants, and the sign-in its dictation needs. */
const PROBE_SCRIPT = `${CHECK_SCRIPT}
grep -q '^ *[0-9]' /proc/asound/cards 2>/dev/null || { echo sound; exit 0; }
claude auth status 2>/dev/null | grep -q '"authMethod": *"claude.ai"' || { echo signin; exit 0; }`;

const LACKS: Readonly<Record<string, string>> = {
	pipewire: 'Claude voice needs Linux with PipeWire, and its pactl, on the machine the agents run on.',
	claude: 'Claude Code was not found on the machine the agents run on.',
	sound: 'Claude voice needs a sound card on the machine the agents run on.',
	signin: 'Claude Code is not signed in with a claude.ai account on the machine the agents run on.',
	cable: 'Claude voice from another device to Windows needs a virtual audio cable on the machine the agents run on: install VB-CABLE (vb-audio.com/Cable) there once.',
	native: 'Claude voice from another device to Windows needs Claude Code’s native install (claude.exe) on the machine the agents run on.',
};

/**
 * How a take reaches Claude: `pipe`, a PipeWire pipe source on Linux;
 * `cable`, a virtual audio cable on Windows; `mic`, Windows without one,
 * where Claude hears the microphone of the machine Obsidian runs on.
 */
export type DictationMode = 'pipe' | 'cable' | 'mic';

/** What the Windows check's first line says, for a host that can dictate or why not. */
function windowsLacks(state: string, local: boolean): string | null {
	if (state === 'cable') return null;
	// Without a cable, only the machine's own Obsidian can dictate, from its microphone.
	if (state === 'nocable' || state === 'native') return local ? null : (LACKS[state === 'native' ? 'native' : 'cable'] ?? null);
	return LACKS[state] ?? null;
}

/** What a Windows host's check found, kept a while: PowerShell takes a second or two to ask. */
interface WindowsCheck {
	state: string;
	local: string;
	temp: string;
	at: number;
}
const windowsChecks = new Map<string, WindowsCheck>();
const WINDOWS_CHECK_MS = 10 * 60_000;

/** Text as base64, for `file.write`. */
function textBase64(text: string): string {
	let binary = '';
	for (const byte of utf8Bytes(text)) binary += String.fromCharCode(byte);
	return btoa(binary);
}

/**
 * The hidden terminal's program: the pipe source, Claude on it, and both
 * gone when Claude ends. `$2` is the dictation language, or empty. Only this
 * Claude records from the pipe, and it never falls back to the machine's own
 * microphone; the default source and the user's Claude settings are not
 * touched. A take that stops sending (a lost phone) ends by itself, and what
 * a killed one left behind is taken down by the next.
 */
const RUN_SCRIPT = `${DIR}
umask 077
for old in "$run"/gjetr-dictation-*; do
	[ -d "$old" ] && ! kill -0 "$(cat "$old/pid" 2>/dev/null)" 2>/dev/null && [ -n "$(find "$old" -maxdepth 0 -mmin +1)" ] || continue
	pactl unload-module "$(cat "$old/module" 2>/dev/null)" 2>/dev/null
	rm -rf "$old"
done
mkdir "$dir" || exit 1
echo $$ > "$dir/pid"
watch=
trap 'kill $watch 2>/dev/null; pactl list short modules | grep "source_name=gjetr_$1 " | cut -f1 | while read -r module; do pactl unload-module "$module"; done; rm -rf "$dir"' EXIT
trap 'exit 1' HUP INT TERM
cat > "$dir/hook.sh" <<'END'
cat > "$1/text.new" && mv "$1/text.new" "$1/text"
exit 2
END
language=; [ -n "$2" ] && language="\\"language\\":\\"$2\\","
printf '{%s"voice":{"enabled":true,"mode":"tap"},"hooks":{"UserPromptSubmit":[{"hooks":[{"type":"command","command":"sh %s/hook.sh %s"}]}]}}' "$language" "$dir" "$dir" > "$dir/settings.json"
module=$(pactl load-module module-pipe-source source_name="gjetr_$1" file="$dir/pipe" format=s16le rate=${PCM_RATE} channels=1 source_properties=device.description=Gjetr-dictation) || exit 1
echo "$module" > "$dir/module"
touch "$dir/used"
(while sleep 20; do
	idle=${IDLE_MIN}; [ -e "$dir/begun" ] && idle=1
	[ -n "$(find "$dir/used" -mmin +$idle)" ] && kill -TERM 0
done) &
watch=$!
PIPEWIRE_NODE="gjetr_$1" PULSE_SOURCE="gjetr_$1" PIPEWIRE_ALSA='{ node.dont-fallback = true node.dont-reconnect = true }' claude --settings "$dir/settings.json" --setting-sources "" --strict-mcp-config --tools ""`;

/** Whether Claude records from the pipe, waited for a second and a half: `yes`, or nothing. */
const LISTENS_SCRIPT = `${DIR}
touch "$dir/begun" "$dir/used"
i=0; while [ $i -lt 15 ]; do
	pactl list short sources | grep "gjetr_$1" | grep -q RUNNING && { echo yes; exit 0; }
	sleep 0.1; i=$((i+1))
done`;

/** One piece of audio, from stdin into the pipe; never into a file where the pipe is gone. */
const PUSH_SCRIPT = `${DIR}
cd "$dir" && [ -p pipe ] && touch used && exec cat > pipe`;

/** The hook's text, once it is there; nothing after half a second. */
const TEXT_SCRIPT = `${DIR}
cd "$dir" || exit 3
i=0; while [ ! -s text ] && [ $i -lt 10 ]; do sleep 0.05; i=$((i+1)); done
cat text 2>/dev/null; exit 0`;

/**
 * PowerShell's argv for a script, passed as `-EncodedCommand` (UTF-16LE in
 * base64): no quoting on the way through hc and Windows can break it.
 */
export function powershellArgv(script: string): string[] {
	const full = `$ProgressPreference = 'SilentlyContinue'\n${script}`;
	let binary = '';
	for (let index = 0; index < full.length; index++) {
		const code = full.charCodeAt(index);
		binary += String.fromCharCode(code & 0xff, code >> 8);
	}
	return ['powershell', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', btoa(binary)];
}

/** The take's folder on Windows; the id is `[a-z0-9]`, safe in quotes. */
const winDir = (id: string): string => `$dir = Join-Path $env:TEMP 'gjetr-dictation-${id}'`;

/**
 * On Windows, what the machine lacks, or what it has: the sign-in first,
 * then {@link WIN_CHECK_SCRIPT}'s first line. Claude says itself when there
 * is no microphone.
 */
const WIN_PROBE_SCRIPT = `$ErrorActionPreference = 'SilentlyContinue'
if (-not (Get-Command claude)) { 'claude'; exit 0 }
if (-not ((claude auth status 2>$null | Out-String) -match '"authMethod":\\s*"claude\\.ai"')) { 'signin'; exit 0 }
${WIN_CHECK_SCRIPT}`;

/**
 * The hidden terminal's program on Windows: the take's folder, its hook and
 * settings, and Claude, recording from the default microphone. The folder
 * goes with Claude; what a killed one left behind is taken down by the next.
 * The user's own Claude settings are not touched.
 */
function winRunScript(id: string, language: string): string {
	return `${winDir(id)}
Get-ChildItem $env:TEMP -Directory -Filter 'gjetr-dictation-*' | ForEach-Object {
	$old = [int](Get-Content (Join-Path $_.FullName 'pid') -ErrorAction SilentlyContinue | Select-Object -First 1)
	if ($_.LastWriteTime -lt (Get-Date).AddMinutes(-1) -and -not ($old -and (Get-Process -Id $old -ErrorAction SilentlyContinue))) { Remove-Item -Recurse -Force $_.FullName -ErrorAction SilentlyContinue }
}
New-Item -ItemType Directory -Force $dir | Out-Null
Set-Content (Join-Path $dir 'pid') $PID
Set-Content -Encoding UTF8 (Join-Path $dir 'hook.ps1') @'
$reader = New-Object IO.StreamReader([Console]::OpenStandardInput(), (New-Object Text.UTF8Encoding $false))
[IO.File]::WriteAllText((Join-Path $args[0] 'text.new'), $reader.ReadToEnd())
Move-Item -Force (Join-Path $args[0] 'text.new') (Join-Path $args[0] 'text')
exit 2
'@
$slash = $dir -replace '\\\\', '/'
$hook = "powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File \`"$slash/hook.ps1\`" \`"$slash\`""
$settings = @{ voice = @{ enabled = $true; mode = 'tap' }; hooks = @{ UserPromptSubmit = @(@{ hooks = @(@{ type = 'command'; command = $hook }) }) } }
${language ? `$settings.language = '${language}'` : ''}
[IO.File]::WriteAllText((Join-Path $dir 'settings.json'), (ConvertTo-Json $settings -Depth 8))
New-Item -ItemType File -Force (Join-Path $dir 'used') | Out-Null
$claude = Start-Process -FilePath claude -ArgumentList @('--settings', "\`"$dir\\settings.json\`"", '--setting-sources', '""', '--strict-mcp-config', '--tools', '""') -NoNewWindow -PassThru
try {
	while (-not $claude.HasExited) {
		Start-Sleep -Seconds 2
		if (((Get-Date) - (Get-Item (Join-Path $dir 'used')).LastWriteTime).TotalMinutes -gt ${IDLE_MIN}) { break }
	}
} finally {
	if (-not $claude.HasExited) { taskkill /T /F /PID $claude.Id | Out-Null }
	Remove-Item -Recurse -Force $dir -ErrorAction SilentlyContinue
}`;
}

/** Keeps a recording Claude from ending as unused. */
const winUsedScript = (id: string): string => `${winDir(id)}
(Get-Item (Join-Path $dir 'used')).LastWriteTime = Get-Date`;

/** The hook's text in base64, once it is there; nothing after half a second. */
const winTextScript = (id: string): string => `${winDir(id)}
$file = Join-Path $dir 'text'
for ($i = 0; $i -lt 10 -and -not (Test-Path $file); $i++) { Start-Sleep -Milliseconds 50 }
if (Test-Path $file) { [Convert]::ToBase64String([IO.File]::ReadAllBytes($file)) }`;

/** What a killed Claude left behind. */
const winCleanScript = (id: string): string => `${winDir(id)}
Start-Sleep -Milliseconds 500
Remove-Item -Recurse -Force $dir -ErrorAction SilentlyContinue`;

interface ExecResult {
	code?: number | null;
	stdout?: string;
	timed_out?: boolean;
}

/**
 * Whether hc could not start `sh` at all: a Windows machine has none. hc
 * says so with `spawn_failed`; that is an answer, not a machine that did not
 * reply.
 */
function hasNoShell(error: unknown): boolean {
	return typeof error === 'object' && error !== null && (error as { kind?: unknown }).kind === 'spawn_failed';
}

/** Why the connected machine cannot dictate through Claude; null when it can. Rejects when it did not answer. */
export async function claudeVoiceLacks(host: DictationHost): Promise<string | null> {
	const ask = async (argv: string[]): Promise<string> => {
		const result = await host.request<ExecResult>('machine.exec', { argv, timeout: 20 });
		if (result.timed_out) throw new Error('timed out');
		return utf8Text(base64Bytes(result.stdout ?? '')).trim();
	};
	if (!host.windows) {
		try {
			const lacks = await ask(['sh', '-c', PROBE_SCRIPT, 'sh', 'probe']);
			// Git's or MSYS2's sh on a Windows machine: asked as Windows.
			if (lacks !== 'windows') return LACKS[lacks] ?? null;
		} catch (error) {
			if (!hasNoShell(error)) throw error;
		}
	}
	const state = (await ask(powershellArgv(WIN_PROBE_SCRIPT))).split(/\r?\n/)[0]?.trim() ?? '';
	return windowsLacks(state, host.windows === true);
}

/** The languages Claude Code's dictation knows; any other is heard as English. */
export const CLAUDE_LANGUAGES: Readonly<Record<string, string>> = {
	cs: 'Czech',
	da: 'Danish',
	nl: 'Dutch',
	en: 'English',
	fr: 'French',
	de: 'German',
	el: 'Greek',
	hi: 'Hindi',
	id: 'Indonesian',
	it: 'Italian',
	ja: 'Japanese',
	ko: 'Korean',
	no: 'Norwegian',
	pl: 'Polish',
	pt: 'Portuguese',
	ru: 'Russian',
	es: 'Spanish',
	sv: 'Swedish',
	tr: 'Turkish',
	uk: 'Ukrainian',
};

/** The one of {@link CLAUDE_LANGUAGES} a language code means; null for none. */
export function claudeLanguageCode(code: string): string | null {
	const base = code.trim().toLowerCase().split(/[-_]/)[0] ?? '';
	const known = base === 'nb' || base === 'nn' ? 'no' : base;
	return known in CLAUDE_LANGUAGES ? known : null;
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

/**
 * What the dictating Claude's input holds: the words so far, without the
 * prompt sign, the level meter, and the example an empty input shows.
 */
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
	const text = words.filter((line) => line !== '').join(' ');
	return /^Try "/.test(text) ? '' : text;
}

/** Whether Claude stands at its input, under its rule, and not at a dialog, where a key would answer it. */
export function atPrompt(screen: string): boolean {
	return /^─{10}.*\n❯(?!\s*\d+\.)/m.test(screen);
}

const records = (screen: string): boolean => screen.includes('REC');

/** Level of each tenth of a second. */
function levels(samples: Int16Array): number[] {
	const step = PCM_RATE / 10;
	const found: number[] = [];
	for (let at = 0; at < samples.length; at += step) {
		let sum = 0;
		const end = Math.min(samples.length, at + step);
		for (let index = at; index < end; index++) sum += ((samples[index] ?? 0) / 0x8000) ** 2;
		found.push(Math.sqrt(sum / (end - at)));
	}
	return found;
}

/**
 * A take to play again, with pauses cut to a second: it plays at the speed
 * of speech, and Claude stops listening after a minute without words.
 */
export function withoutPauses(samples: Int16Array): Int16Array {
	const level = levels(samples);
	const floor = [...level].sort((a, b) => a - b)[Math.floor(level.length / 10)] ?? 0;
	const quiet = Math.max(QUIET, Math.min(0.02, floor * 3));
	const step = PCM_RATE / 10;
	const kept: Int16Array[] = [];
	let silent = 0;
	level.forEach((value, index) => {
		silent = value < quiet ? silent + 1 : 0;
		if (silent <= 10) kept.push(samples.subarray(index * step, (index + 1) * step));
	});
	return joinInt16(kept);
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimer(resolve, ms));

/** A failure the take's fallbacks, or a Retry, can mend. */
const failure = (message: string): VoiceError => new VoiceError(message, true, true);

/** One take's Claude on the host. */
class Dictation {
	private readonly id = Math.random().toString(36).slice(2, 10).padEnd(8, '0');
	private readonly terminal: string;
	private started = false;
	/** The take was cancelled: nothing is waited for any more. */
	dropped = false;
	/**
	 * When the pipe has played what was written to it. A write returns once
	 * the pipe holds the audio, up to two seconds before Claude hears it.
	 */
	private playedAt = 0;

	constructor(
		private readonly host: DictationHost,
		private readonly language: string,
		private readonly sleep: (ms: number) => Promise<void>,
		prefix: string,
	) {
		this.terminal = `${prefix}-${this.id}`;
	}

	/** How the take reaches Claude; known once {@link check} has run. */
	mode: DictationMode | null = null;
	/** `%LOCALAPPDATA%` on a Windows host with a cable. */
	private local = '';
	/** The take's folder on a Windows host with a cable. */
	private folder = '';
	/** The next piece of audio's number in the folder. */
	private piece = 0;

	private async exec(script: string, input?: string, timeout = 10): Promise<{ code: number; out: string }> {
		const result = await this.host.request<ExecResult>('machine.exec', {
			argv: ['sh', '-c', script, 'sh', this.id],
			...(input === undefined ? {} : { input }),
			timeout,
		});
		if (result.timed_out) throw failure('Claude voice stopped taking audio.');
		return { code: result.code ?? 0, out: utf8Text(base64Bytes(result.stdout ?? '')) };
	}

	/** A PowerShell script on a Windows host; what it printed. */
	private async execWindows(script: string, timeout = 10): Promise<string> {
		const result = await this.host.request<ExecResult>('machine.exec', { argv: powershellArgv(script), timeout });
		if (result.timed_out) throw failure('Claude voice on Windows did not answer.');
		return utf8Text(base64Bytes(result.stdout ?? ''));
	}

	/** A file in the take's folder on a Windows host with a cable; '' while there is none. */
	private async readFile(name: string): Promise<string> {
		const read = await this.host.request<{ text?: unknown } | null>('file.read', { path: `${this.folder}\\${name}` }).catch(() => null);
		return typeof read?.text === 'string' ? read.text : '';
	}

	private writeFile(path: string, text: string): Promise<unknown> {
		return this.host.request('file.write', { path, data: textBase64(text) });
	}

	/** The hook's text, on any kind of host; '' while there is none. */
	private async heard(): Promise<string> {
		if (this.mode === 'pipe') return (await this.exec(TEXT_SCRIPT)).out;
		if (this.mode === 'cable') {
			// Half a second at most, as the scripts wait: the caller counts its rounds as that.
			const until = Date.now() + 500;
			for (;;) {
				const text = (await this.readFile('text')).trim();
				if (text || Date.now() + 50 >= until || this.dropped) return text;
				await this.sleep(50);
			}
		}
		const encoded = (await this.execWindows(winTextScript(this.id))).trim();
		return encoded ? utf8Text(base64Bytes(encoded)) : '';
	}

	private key(key: string): Promise<unknown> {
		return this.host.request('terminal.keys', { terminal: this.terminal, keys: [key] });
	}

	async screen(): Promise<string> {
		const read = await this.host.request<{ text?: unknown } | null>('terminal.read', { terminal: this.terminal });
		return typeof read?.text === 'string' ? read.text : '';
	}

	/** Waits until the screen passes `test`; the last screen either way. */
	private async until(test: (screen: string) => boolean, ms: number): Promise<string> {
		let screen = '';
		for (let waited = 0; waited < ms; waited += 100) {
			screen = await this.screen().catch(() => '');
			if (test(screen) || this.dropped) break;
			await this.sleep(100);
		}
		return screen;
	}

	/** Whether it can serve a take now, as one made ready earlier. */
	async ready(language: string): Promise<boolean> {
		return this.started && this.language === language && atPrompt(await this.screen().catch(() => ''));
	}

	/**
	 * Finds how the take can reach Claude, or says what is in the way. A
	 * machine without `sh` is Windows; there the cable's helper is put in
	 * place the first time this version of it is needed.
	 */
	async check(): Promise<void> {
		if (this.mode) return;
		if (!this.host.windows) {
			let lacks: string | null = null;
			try {
				lacks = (await this.exec(CHECK_SCRIPT)).out.trim();
			} catch (error) {
				if (!hasNoShell(error)) throw error;
			}
			if (lacks !== null && lacks !== 'windows') {
				const why = LACKS[lacks];
				if (why) throw failure(why);
				this.mode = 'pipe';
				return;
			}
		}
		let known = windowsChecks.get(this.host.id);
		if (!known || Date.now() - known.at > WINDOWS_CHECK_MS) {
			const [state = '', local = '', temp = '', installed = ''] = (await this.execWindows(WIN_CHECK_SCRIPT, 20)).split(/\r?\n/).map((line) => line.trim());
			if (state === 'cable' && installed !== 'installed') {
				for (const [name, text] of Object.entries(winAudioFiles(IDLE_MIN))) await this.writeFile(`${local}\\Gjetr\\dictation\\${name}`, text);
			}
			known = { state, local, temp, at: Date.now() };
			windowsChecks.set(this.host.id, known);
		}
		const lacks = windowsLacks(known.state, this.host.windows === true);
		if (lacks) {
			this.forget();
			throw failure(lacks);
		}
		if (known.state !== 'cable') {
			this.mode = 'mic';
			return;
		}
		this.local = known.local;
		this.folder = `${known.temp}\\gjetr-dictation-${this.id}`;
		this.mode = 'cable';
	}

	/** Has the next take ask a Windows host again, after something went wrong there. */
	private forget(): void {
		windowsChecks.delete(this.host.id);
	}

	/** The hidden terminal's program for the mode. */
	private program(): string[] {
		if (this.mode === 'pipe') return ['sh', '-c', RUN_SCRIPT, 'sh', this.id, this.language];
		if (this.mode === 'mic') return powershellArgv(winRunScript(this.id, this.language));
		const script = `${this.local}\\Gjetr\\dictation\\run-${WIN_AUDIO_VERSION}.ps1`;
		return ['powershell', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, this.id, this.language || '-'];
	}

	/** Starts Claude, or says what is in the way. */
	async prepare(): Promise<void> {
		await this.check();
		this.started = true;
		await this.host.request('terminal.run', {
			argv: this.program(),
			name: this.terminal,
			labels: { [LABEL_DICTATION]: this.language || 'auto' },
			...(this.host.cwd ? { cwd: this.host.cwd } : {}),
			no_parent: true,
			no_notify: true,
			rm: true,
		});
		const asksTrust = (screen: string): boolean => screen.includes('trust this folder');
		// What the cable's script found in the way, which it says on a line of its own.
		const blocked = (screen: string): string => (/^Gjetr: ([\s\S]+)/m.exec(screen)?.[1] ?? '').replace(/\s+/g, ' ').trim();
		// Linking and routing Claude the first time takes a few seconds more.
		const up = await this.until((screen) => atPrompt(screen) || asksTrust(screen) || blocked(screen) !== '', this.mode === 'cable' ? 30_000 : 15_000);
		if (blocked(up)) {
			this.forget();
			throw failure(`Claude voice could not start on that machine: ${blocked(up)}`);
		}
		if (asksTrust(up)) {
			throw failure(
				this.host.cwd
					? `Claude asks whether to trust ${this.host.cwd}. Open Claude there once and answer, then try again.`
					: 'Claude voice does not know the vault’s folder on that machine. Set “Vault folder on the host” in Gjetr’s connection settings, then try again.',
			);
		}
		if (!atPrompt(up)) {
			this.forget();
			throw failure('Claude did not start for dictation. Open Claude in a terminal there once, and check that it is signed in.');
		}
	}

	/** Starts its recording. Audio written before it hears is lost, and the first word with it. */
	async begin(): Promise<void> {
		await this.key('space');
		if (!records(await this.until(records, 3000))) throw failure('Claude did not start recording. Check that /voice works in Claude Code on the machine the agents run on.');
		// Without a cable Claude hears the microphone itself: nothing to check.
		if (this.mode === 'mic') return;
		if (this.mode === 'pipe') {
			if ((await this.exec(LISTENS_SCRIPT)).out.trim() !== 'yes') throw failure(NOT_FROM_CABLE);
			return;
		}
		// Used now, so the script's watch does not end a Claude that was ready a while.
		await this.writeFile(`${this.folder}\\used`, '');
		// The feeder looks for Claude's recording on the cable once this is there.
		await this.writeFile(`${this.folder}\\begun`, '');
		let listens = '';
		// By the clock: over the relay each read takes a while, and until this says yes Claude may hear the wrong microphone.
		const until = Date.now() + 1500;
		while (!listens && !this.dropped && Date.now() < until) {
			listens = (await this.readFile('listens')).trim();
			if (!listens) await this.sleep(100);
		}
		if (listens === 'yes') return;
		// Cancelled: nothing is known about the route.
		if (this.dropped) throw new VoiceError('Cancelled.', false);
		// Windows forgot the route, say: the next take sets it again.
		this.forget();
		await this.writeFile(`${this.local}\\Gjetr\\dictation\\routed`, '').catch(() => undefined);
		throw failure(listens.startsWith('error: ') ? `Claude voice on Windows could not play into the cable: ${listens.slice(7)}` : NOT_FROM_CABLE);
	}

	async push(samples: Int16Array): Promise<void> {
		const ahead = this.playedAt - Date.now() - AHEAD_MS;
		if (ahead > 0) await this.sleep(ahead);
		this.playedAt = Math.max(this.playedAt, Date.now()) + (samples.length / PCM_RATE) * 1000;
		if (this.mode === 'cable') {
			// A file per piece, written whole: no program starts for it.
			await this.host.request('file.write', { path: `${this.folder}\\in\\${this.piece++}.pcm`, data: int16Base64(samples) });
			return;
		}
		const { code } = await this.exec(PUSH_SCRIPT, int16Base64(samples), 5);
		if (code !== 0) throw failure('Claude voice stopped taking audio.');
	}

	/** Stops the recording and waits for its text; '' only for a take that was silent. */
	async end(quiet: boolean): Promise<string> {
		await this.sleep(Math.max(0, this.playedAt - Date.now()) + (this.mode === 'cable' ? CABLE_LAG_MS : 50));
		// Claude stops by itself after a minute without words; the key would start it again.
		if (!records(await this.screen())) throw failure('Claude stopped listening before the recording ended.');
		await this.key('space');
		let before = '';
		for (let waited = 0; waited < (quiet ? QUIET_WAIT_MS : TEXT_WAIT_MS); waited += 500) {
			const heard = await this.heard();
			if (heard) {
				const prompt = (JSON.parse(heard) as { prompt?: unknown }).prompt;
				return typeof prompt === 'string' ? prompt.trim() : '';
			}
			// Under three words, Claude leaves the text in its input.
			const text = dictatedText(await this.screen());
			if (text !== '' && text === before && (text.split(/\s+/).length < 3 || waited >= 4000)) await this.key('enter');
			before = text;
		}
		if (quiet && before === '') return '';
		throw failure(NO_CLAUDE_TEXT);
	}

	/** Ends Claude, and with it the source, whatever the take came to. */
	async close(): Promise<void> {
		this.dropped = true;
		if (!this.started) return;
		this.started = false;
		await this.host.request('terminal.kill', { terminal: this.terminal }).catch(() => undefined);
		if (this.mode === 'mic' || this.mode === 'cable') await this.execWindows(winCleanScript(this.id)).catch(() => undefined);
	}

	/** Keeps a Claude on the microphone from ending as unused; the audio's writes do it elsewhere. */
	async touch(): Promise<void> {
		if (this.mode === 'mic') await this.execWindows(winUsedScript(this.id)).catch(() => undefined);
	}
}

/** The Claude made ready for the next take, one per device. */
interface Spare {
	dictation: Promise<Dictation | null> | null;
}

class ClaudeVoiceTake implements BackendTake {
	/** The whole take as 16 kHz samples, to play again. */
	private readonly samples: Int16Array[] = [];
	private resampler: Resampler | null = null;
	private stopped = false;
	private cancelled = false;
	/** The live run; null once a finish has used it. */
	private live: Promise<string> | null;
	private dictation: Dictation | null = null;
	/** Claude was recording and then stopped hearing the take: the connection, or a long pause. */
	private broke = false;

	constructor(
		private readonly context: TakeContext,
		private readonly options: ClaudeVoiceOptions,
		private readonly spare: Spare,
	) {
		this.live = this.dictate(false);
		// Reported by finish; never an unhandled rejection before it.
		this.live.catch(() => undefined);
	}

	pcm(samples: Float32Array, sampleRate: number): void {
		if (this.stopped || this.cancelled) return;
		if (this.resampler?.fromRate !== sampleRate) this.resampler = new Resampler(sampleRate, PCM_RATE);
		this.samples.push(floatToInt16(this.resampler.process(samples)));
	}

	/** One run of Claude over the take: as it is spoken, or `again`, from what was kept. */
	private async dictate(again: boolean): Promise<string> {
		const sleep = this.options.sleep ?? pause;
		let host = this.options.host?.() ?? null;
		// Back from the background, a phone is still reconnecting.
		for (let waited = 0; again && !host && waited < 10_000 && !this.cancelled; waited += 250) {
			await sleep(250);
			host = this.options.host?.() ?? null;
		}
		if (!host) throw failure(NO_DICTATION_HOST);
		const kept = again ? withoutPauses(joinInt16(this.samples)) : null;
		if (kept?.length === 0) throw failure(NO_CLAUDE_AUDIO);
		const language = claudeLanguage(this.context.profile.language);
		const fresh = (): Dictation => new Dictation(host, language, sleep, this.options.terminal ?? DICTATION_TERMINAL);
		const waiting = this.spare.dictation;
		this.spare.dictation = null;
		const made = (await waiting) ?? null;
		const usable = (await made?.ready(language)) ?? false;
		if (made && !usable) void made.close();
		let begun = false;
		const attempt = async (dictation: Dictation, prepared: boolean): Promise<string> => {
			this.dictation = dictation;
			dictation.dropped = this.cancelled;
			let recording = true;
			try {
				// On the microphone what is said before Claude records is lost: the bar says to
				// wait from the start, while asking which way the take goes.
				const local = host.windows === true && !again && dictation.mode !== 'cable' && dictation.mode !== 'pipe';
				if (local) this.context.report.readiness('waiting');
				await dictation.check();
				const mic = dictation.mode === 'mic';
				// Claude heard the microphone itself: there is nothing of the take to play it again.
				if (again && mic) throw failure(NO_CLAUDE_AGAIN);
				// The cable keeps what is said before Claude records.
				if (local && !mic) this.context.report.readiness('ready');
				if (!prepared) await dictation.prepare();
				await dictation.begin();
				begun = true;
				if (mic) this.context.report.readiness('ready');
				void this.watch(dictation, sleep, () => recording);
				if (mic) await this.hold(dictation, sleep);
				else await this.pump(dictation, kept, sleep);
				recording = false;
				if (this.cancelled) return '';
				const all = joinInt16(this.samples);
				if (all.length === 0) throw failure(NO_CLAUDE_AUDIO);
				return await dictation.end(levels(all).every((level) => level < QUIET));
			} finally {
				recording = false;
				// Not waited for: the text is ready.
				void dictation.close();
			}
		};
		try {
			if (made && usable) {
				try {
					return await attempt(made, true);
				} catch (error) {
					// Made ready earlier and gone stale since: a new one, from the first word.
					if (begun || this.cancelled) throw error;
				}
			}
			return await attempt(fresh(), false);
		} catch (error) {
			const cause = error instanceof VoiceError ? error : failure(`Claude voice failed: ${error instanceof Error ? error.message : String(error)}`);
			// Claude heard all of it and gave nothing: playing it again unasked would only take longer.
			if (begun) this.broke = cause.message !== NO_CLAUDE_TEXT && this.dictation?.mode !== 'mic';
			// Nothing is listening: say so now, not once the user has spoken.
			else if (!again && !this.stopped && !this.cancelled) this.context.report.failed?.(cause.message);
			throw cause;
		} finally {
			if (begun && !this.spare.dictation) {
				const next = fresh();
				this.spare.dictation = next.prepare().then(
					() => next,
					async () => {
						await next.close();
						return null;
					},
				);
			}
		}
	}

	/** Sends the take to Claude: as it is spoken, until the stop, or `kept` whole. */
	private async pump(dictation: Dictation, kept: Int16Array | null, sleep: (ms: number) => Promise<void>): Promise<void> {
		const silence = new Int16Array(PCM_RATE / 10);
		// The first moments are lost where the source starts: silence, not a word.
		await dictation.push(silence);
		await dictation.push(silence);
		let sent = 0;
		let spoken = false;
		let lead = new Int16Array(0);
		let last = false;
		while (!dictation.dropped && !last) {
			// Read before the samples: what came in before the stop is always sent.
			last = kept !== null || this.stopped;
			let chunk = kept ?? joinInt16(this.samples.slice(sent));
			sent = this.samples.length;
			if (!spoken) {
				// Silence before the first word would only put the text behind,
				// but for the last of it: a word may begin below the level.
				chunk = joinInt16([lead, chunk]);
				const first = levels(chunk).findIndex((level) => level >= QUIET);
				spoken = first >= 0;
				const from = spoken ? first * (PCM_RATE / 10) : chunk.length;
				lead = chunk.slice(Math.max(0, from - LEAD));
				chunk = spoken ? lead : new Int16Array(0);
			}
			for (let at = 0; at < chunk.length && !dictation.dropped; at += PCM_RATE / 4) await dictation.push(chunk.subarray(at, at + PCM_RATE / 4));
			if (!last) await sleep(PUSH_MS);
		}
		// So the last word is not cut where the pipe ends.
		if (!dictation.dropped) await dictation.push(silence);
	}

	/** On the microphone, which Claude hears itself: waits for the stop. */
	private async hold(dictation: Dictation, sleep: (ms: number) => Promise<void>): Promise<void> {
		for (let waited = 0; !dictation.dropped && !this.stopped; waited += PUSH_MS) {
			if (waited % 60_000 < PUSH_MS) void dictation.touch();
			await sleep(PUSH_MS);
		}
	}

	/** Reports the words as Claude shows them, while recording runs. */
	private async watch(dictation: Dictation, sleep: (ms: number) => Promise<void>, on: () => boolean): Promise<void> {
		let shown = '';
		while (on()) {
			const text = dictatedText(await dictation.screen().catch(() => ''));
			if (on() && !this.cancelled && text !== '' && text !== shown) {
				shown = text;
				this.context.report.partial(text);
			}
			await sleep(400);
		}
	}

	suspend(): void {
		this.stopped = true;
	}

	async finish(_audio: VoiceAudio | null, mode: FinishMode = 'wait'): Promise<VoiceResult> {
		this.stopped = true;
		const live = this.live;
		this.live = null;
		let text: string;
		try {
			text = await (live ?? this.dictate(true));
		} catch (error) {
			// Broken off while speaking: the whole take once more, unless a fallback can have it.
			if (!live || !this.broke || mode === 'once' || this.cancelled) throw error;
			text = await this.dictate(true);
		}
		if (this.cancelled) throw new VoiceError('Cancelled.', false);
		return { kind: 'text', text };
	}

	cancel(): void {
		this.cancelled = true;
		if (this.dictation) this.dictation.dropped = true;
	}
}

/** Claude Code's dictation, as a backend whose text comes back to the box. */
export function claudeVoiceBackend(options: ClaudeVoiceOptions = {}): VoiceBackend {
	const spare: Spare = { dictation: null };
	return {
		id: 'claude-voice',
		label: 'Claude voice (dictation in Claude Code)',
		audio: 'pcm-stream',
		delivers: 'composer',
		livePcm: true,
		unavailable: () => (options.host?.() ? null : NO_DICTATION_HOST),
		start: (context) => new ClaudeVoiceTake(context, options, spare),
	};
}
