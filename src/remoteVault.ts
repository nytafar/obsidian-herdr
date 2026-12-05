/**
 * Finding this vault on an SSH runtime's host (issue #124).
 *
 * The vault carries an id. It is written in two places, because no single
 * place travels with every way a vault is synced:
 *
 * - `.gjetr` at the vault root ({@link VAULT_MARKER_FILE}): git, Syncthing,
 *   rsync, Dropbox, iCloud and Nextcloud copy it with the notes. Obsidian
 *   Sync does not: it never syncs a dotfile outside the config folder.
 * - `vaultId` in the plugin's `data.json`: Obsidian Sync carries that file
 *   when "Installed community plugins" is on, and so does anything that
 *   copies the config folder. A vault in git often ignores that folder, which is
 *   why it cannot be the only place.
 *
 * The search runs on the remote host in one `ssh -T` (`sh -c` on macOS and
 * Linux, PowerShell with `-EncodedCommand` on a Windows host): it checks the
 * path the user typed, if any, and otherwise, or when that path is wrong,
 * walks the usual vault roots to a bounded depth and stops at the first
 * folder whose marker holds this vault's id. A folder named like the vault is
 * remembered on the way, for a host the marker has not reached yet.
 *
 * This module only builds the command and reads its answer; nothing here
 * needs Node, and nothing here runs ssh (`runtime/remoteVaults.ts` does).
 */

import { shellQuote } from './remoteLaunch';

/** The marker at the vault root: a dotfile, so Obsidian does not list it. */
export const VAULT_MARKER_FILE = '.gjetr';

/** How long the search may walk on the remote host, in seconds, where it can tell. */
export const VAULT_SEARCH_WALK_S = 8;

/** A vault id: `gv-` and 16 base-36 characters, safe in every shell's quoting. */
const VAULT_ID = /^gv-[a-z0-9]{16}$/;

/** True for an id this module wrote. */
export function isVaultId(value: unknown): value is string {
	return typeof value === 'string' && VAULT_ID.test(value);
}

/** A fresh vault id. */
export function newVaultId(random: () => number = Math.random): string {
	let id = '';
	while (id.length < 16) id += Math.floor(random() * 36).toString(36);
	return `gv-${id}`;
}

/** The marker file's text: the id on a line of its own, with a word on what it is. */
export function vaultMarkerText(id: string): string {
	return (
		'# Gjetr: this vault\'s id. An SSH runtime finds the vault on its host by it.\n' +
		'# Let it sync with the vault; deleting it is harmless, Gjetr writes it again.\n' +
		`${id}\n`
	);
}

/** The id a marker file holds, or null when it holds none. */
export function readVaultMarker(text: string): string | null {
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (isVaultId(trimmed)) return trimmed;
	}
	return null;
}

/**
 * The vault id to use, from the marker file's and the settings' (either may
 * be missing), and what has to be written so both hold it. The file wins: it
 * is what travels with the notes, so two machines that each made an id
 * settle on the one the notes carry.
 */
export function settleVaultId(
	fileId: string | null,
	settingsId: string | null,
	random?: () => number,
): { id: string; writeFile: boolean; writeSettings: boolean } {
	const id = fileId ?? settingsId ?? newVaultId(random);
	return { id, writeFile: fileId !== id, writeSettings: settingsId !== id };
}

/** Whether a runtime's host is Windows: its remote hc is a Windows program (`hc.exe`, `C:\…`). */
export function isWindowsHostBinary(binary: string): boolean {
	const trimmed = binary.trim();
	return /\.exe$/i.test(trimmed) || /^[A-Za-z]:[\\/]/.test(trimmed);
}

/** What the search is asked. */
export interface VaultSearchInput {
	/** This vault's id. */
	id: string;
	/** The path the user typed, or empty to search. A leading `~/` is the remote home. */
	path: string;
	/** This vault's folder name, for a host the marker has not reached yet. */
	name: string;
	/**
	 * The vault's config folder name (`Vault#configDir`, usually
	 * `.obsidian`): a folder holding one is a vault, and the plugin's
	 * `plugins/gjetr/data.json` inside it may hold the id.
	 */
	configDir: string;
}

/**
 * Where the search looks, in order. The vault roots people use first, the
 * home folder last and one level shallower. On a case-insensitive disk (macOS)
 * `~/Vaults` and `~/vaults` are one folder, walked once: a root that is the
 * one before it is skipped. macOS's `~/Library` is skipped in
 * the walk of the home folder, so the iCloud and cloud storage folders inside
 * it are roots of their own.
 */
export const POSIX_VAULT_ROOTS = [
	'Vaults',
	'vaults',
	'Obsidian',
	'Documents',
	'Library/Mobile Documents/iCloud~md~obsidian/Documents',
	'Library/CloudStorage',
	'Dropbox',
	'',
];

/** The same on Windows, under `$HOME`. */
export const WINDOWS_VAULT_ROOTS = [
	'Vaults',
	'Obsidian',
	'Documents',
	'OneDrive\\Documents',
	'OneDrive',
	'iCloudDrive\\iCloud~md~obsidian',
	'Dropbox',
	'',
];

/**
 * The POSIX search, as `sh -c` runs it with the id as `$1`, the typed path as
 * `$2`, the vault's name as `$3`, the name as a `find -name` pattern as `$4`
 * (empty when the name holds a pattern character) and the config folder's
 * name as `$5`. It prints, a line each:
 *
 * - `check missing|id|other|none` for a typed path: no such folder, its
 *   marker holds this id, another id, or it has no marker;
 * - `id <path>` for the first folder whose marker holds the id, and stops;
 * - `vault <path>` for a vault (a config folder or a marker) named like this
 *   one, `name <path>` for any other folder named like it, at most 16;
 * - `end` when it is done.
 *
 * A typed path that holds this id, or exists with no marker, is not searched
 * further. Each root is walked by one `find` that prunes hidden folders,
 * `node_modules`, `Library` and `snap` and follows no symlink (find's
 * default), under `timeout` where the host has one; where it has none
 * (macOS), the caller's own timeout ends the search. Like every remote script
 * here it holds no single quote or backslash, so a fish or nu login shell
 * reads it the way `sh` does.
 */
export const POSIX_VAULT_SEARCH_SCRIPT =
	'id=$1; w=$2; n=$3; q=${4:-.gjetr}; c=$5; ' +
	'case $w in ("~") w=$HOME ;; ("~/"*) w=$HOME/${w#??} ;; esac; ' +
	'm() { grep -qsF "$id" "$1/.gjetr" || grep -qsF "$id" "$1/$c/plugins/gjetr/data.json"; }; ' +
	'if [ -n "$w" ]; then ' +
	'if [ ! -d "$w" ]; then echo "check missing"; ' +
	'elif m "$w"; then echo "check id"; echo end; exit 0; ' +
	'elif [ -f "$w/.gjetr" ]; then echo "check other"; ' +
	'else echo "check none"; echo end; exit 0; fi; fi; ' +
	't=; if command -v timeout >/dev/null 2>&1; then t="timeout ' +
	String(VAULT_SEARCH_WALK_S) +
	'"; fi; ' +
	'exec 3>&1; for r in ' +
	POSIX_VAULT_ROOTS.map((root) => (root ? `"$HOME/${root}"` : '"$HOME"')).join(' ') +
	'; do [ -d "$r" ] || continue; [ -n "$o" ] && [ "$r" -ef "$o" ] && continue; o=$r; d=4; [ "$r" = "$HOME" ] && d=3; ' +
	'h=$($t find "$r" -maxdepth $d ' +
	'"(" -type d "(" -name node_modules -o -name Library -o -name snap ")" -prune ")" ' +
	'-o "(" -type f -name .gjetr -print ")" ' +
	'-o "(" -type d -name "$c" -print -prune ")" ' +
	'-o "(" -type d -name ".?*" -prune ")" ' +
	'-o "(" -type d -name "$q" -print ")" 2>/dev/null | { k=0; while IFS= read -r p; do ' +
	'y=vault; v=${p%/*}; case ${p##*/} in (.gjetr) ;; ("$c") ;; (*) v=$p; y=name ;; esac; ' +
	'if [ $y = vault ] && m "$v"; then echo "$v"; exit 0; fi; ' +
	'if [ "${v##*/}" = "$n" ] && [ $k -lt 16 ]; then k=$((k+1)); echo "$y $v" >&3; fi; ' +
	'done; }); ' +
	'if [ -n "$h" ]; then echo "id $h"; echo end; exit 0; fi; done; echo end';

/** A vault name as a `find -name` pattern, or empty when it holds a pattern character. */
function findPattern(name: string): string {
	return /[*?[\]\\]/.test(name) ? '' : name;
}

/** `sh -c '<script>' sh <id> <path> <name> <pattern> <config dir>`, quoted for the remote login shell. */
export function posixVaultSearchCommand(input: VaultSearchInput): string {
	return [
		'sh',
		'-c',
		POSIX_VAULT_SEARCH_SCRIPT,
		'sh',
		input.id,
		input.path.trim(),
		input.name,
		findPattern(input.name),
		input.configDir,
	]
		.map((word) => shellQuote(word))
		.join(' ');
}

/** A PowerShell single-quoted literal; PowerShell takes the typographic quotes for quotes too. */
function psLiteral(value: string): string {
	return `'${value.replace(/['\u2018\u2019\u201a\u201b]/g, (quote) => quote + quote)}'`;
}

/**
 * The Windows search, the same answer as {@link POSIX_VAULT_SEARCH_SCRIPT}:
 * PowerShell, since a Windows host's OpenSSH runs the command in `cmd.exe`
 * (or PowerShell) and has no `sh`. The walk goes three levels below a root
 * and two below the home folder, skips hidden folders, `node_modules`,
 * `AppData` and reparse points (junctions, OneDrive placeholders), and stops
 * after {@link VAULT_SEARCH_WALK_S} seconds.
 */
export function windowsVaultSearchScript(input: VaultSearchInput): string {
	return [
		'$ErrorActionPreference="SilentlyContinue"; $ProgressPreference="SilentlyContinue"',
		'[Console]::OutputEncoding=[Text.Encoding]::UTF8',
		`$id=${psLiteral(input.id)}; $w=${psLiteral(input.path.trim())}; $n=${psLiteral(input.name)}; $c=${psLiteral(input.configDir)}`,
		'function M($d){foreach($f in @("$d\\.gjetr","$d\\$c\\plugins\\gjetr\\data.json")){if((Test-Path -LiteralPath $f -PathType Leaf) -and ((Get-Content -LiteralPath $f -Raw) -like "*$id*")){return $true}};return $false}',
		'if($w -eq "~"){$w=$HOME}elseif($w.StartsWith("~/") -or $w.StartsWith("~\\")){$w=Join-Path $HOME $w.Substring(2)}',
		'if($w){if(-not(Test-Path -LiteralPath $w -PathType Container)){"check missing"}elseif(M $w){"check id";"end";exit 0}elseif(Test-Path -LiteralPath "$w\\.gjetr" -PathType Leaf){"check other"}else{"check none";"end";exit 0}}',
		`$sw=[Diagnostics.Stopwatch]::StartNew(); $script:k=0`,
		`function W($d,$l){if($sw.Elapsed.TotalSeconds -gt ${VAULT_SEARCH_WALK_S}){return};$y="name";if((Test-Path -LiteralPath "$d\\.gjetr") -or (Test-Path -LiteralPath "$d\\$c")){$y="vault";if(M $d){"id $d";"end";exit 0}};if(((Split-Path $d -Leaf) -eq $n) -and ($script:k -lt 16)){$script:k++;"$y $d"};if($l -le 0){return};foreach($e in (Get-ChildItem -LiteralPath $d -Directory -Force)){if(($e.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $e.Name.StartsWith(".") -or ($e.Name -eq "node_modules") -or ($e.Name -eq "AppData")){continue};W $e.FullName ($l-1)}}`,
		`foreach($r in @(${WINDOWS_VAULT_ROOTS.map((root) => (root ? `(Join-Path $HOME ${psLiteral(root)})` : '$HOME')).join(',')})){if(Test-Path -LiteralPath $r -PathType Container){if($r -eq $HOME){W $r 2}else{W $r 3}}}`,
		'"end"',
	].join('\n');
}

/** UTF-16LE in base64, which is what `powershell -EncodedCommand` takes; `btoa`, not `Buffer`. */
export function powershellEncoded(script: string): string {
	let binary = '';
	for (let i = 0; i < script.length; i++) {
		const code = script.charCodeAt(i);
		binary += String.fromCharCode(code & 0xff, code >> 8);
	}
	return btoa(binary);
}

/**
 * The Windows search as one command line: cmd.exe and PowerShell both run
 * it, and the script travels as base64, so neither shell reads any of it.
 */
export function windowsVaultSearchCommand(input: VaultSearchInput): string {
	return `powershell -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${powershellEncoded(windowsVaultSearchScript(input))}`;
}

/** The search's argv for `ssh`, non-interactive like every other ssh here. */
export function vaultSearchArgs(host: string, input: VaultSearchInput, windows: boolean): string[] {
	const command = windows ? windowsVaultSearchCommand(input) : posixVaultSearchCommand(input);
	return ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', host.trim(), command];
}

/** What the search printed. */
export interface VaultSearchAnswer {
	/** The typed path's verdict, or null when none was typed. */
	check: 'missing' | 'id' | 'other' | 'none' | null;
	/** The folder whose marker holds this vault's id, or null. */
	marked: string | null;
	/** Vaults (a config folder or a marker) named like this one, without its id. */
	vaults: string[];
	/** Other folders named like the vault. */
	named: string[];
}

/**
 * The search's answer from its output, or null when it was cut off before
 * saying anything that counts: no `end`, and no marked folder either.
 */
export function parseVaultSearch(stdout: string): VaultSearchAnswer | null {
	const answer: VaultSearchAnswer = { check: null, marked: null, vaults: [], named: [] };
	let ended = false;
	const add = (list: string[], path: string): void => {
		if (path && !list.includes(path)) list.push(path);
	};
	for (const raw of stdout.split(/\r?\n/)) {
		const line = raw.replace(/\s+$/, '');
		if (line === 'end') ended = true;
		else if (line.startsWith('check ')) {
			const verdict = line.slice(6).trim();
			if (verdict === 'missing' || verdict === 'id' || verdict === 'other' || verdict === 'none') answer.check = verdict;
		} else if (line.startsWith('id ') && answer.marked === null && line.length > 3) answer.marked = line.slice(3);
		else if (line.startsWith('vault ')) add(answer.vaults, line.slice(6));
		else if (line.startsWith('name ')) add(answer.named, line.slice(5));
	}
	answer.named = answer.named.filter((path) => !answer.vaults.includes(path));
	return ended || answer.marked !== null ? answer : null;
}

/** The folders a name match may pick from: the vaults named like this one, else the folders. */
function nameCandidates(answer: VaultSearchAnswer): string[] {
	return answer.vaults.length > 0 ? answer.vaults : answer.named;
}

/**
 * Where a runtime's vault is on its host, as the plugin knows it. An empty
 * path field is `found`, `ambiguous`, `not-found` or `failed`; a typed one is
 * `checked` or `wrong`.
 */
export type RemoteVaultState =
	| { kind: 'searching' }
	| { kind: 'found'; path: string; by: 'marker' | 'name' }
	| { kind: 'ambiguous'; paths: string[] }
	| { kind: 'not-found' }
	| { kind: 'failed'; error: string }
	| { kind: 'checked'; path: string; marker: boolean }
	| { kind: 'wrong'; path: string; reason: 'missing' | 'other'; suggestion: string | null };

/** The suggestion a search offers: the marked folder, else the one folder named like the vault. */
function suggestionOf(answer: VaultSearchAnswer): { path: string; by: 'marker' | 'name' } | null {
	if (answer.marked) return { path: answer.marked, by: 'marker' };
	const candidates = nameCandidates(answer);
	if (candidates.length === 1 && candidates[0]) return { path: candidates[0], by: 'name' };
	return null;
}

/** The state an answer (or none, when ssh did not answer) leaves for the path that was asked. */
export function vaultStateOf(path: string, answer: VaultSearchAnswer | null, host: string): RemoteVaultState {
	const typed = path.trim();
	if (!answer) return { kind: 'failed', error: `ssh ${host.trim()} did not answer` };
	const suggestion = suggestionOf(answer);
	if (typed) {
		if (answer.check === 'id') return { kind: 'checked', path: typed, marker: true };
		if (answer.check === 'none') return { kind: 'checked', path: typed, marker: false };
		if (answer.check === 'missing' || answer.check === 'other') {
			return { kind: 'wrong', path: typed, reason: answer.check, suggestion: suggestion?.path ?? null };
		}
		return { kind: 'failed', error: `the search on ${host.trim()} did not check the path` };
	}
	if (suggestion) return { kind: 'found', ...suggestion };
	if (nameCandidates(answer).length > 1) return { kind: 'ambiguous', paths: nameCandidates(answer) };
	return { kind: 'not-found' };
}

/** The path a state lets the runtime use while its field is empty, or null. */
export function foundPathOf(state: RemoteVaultState | null): string | null {
	return state?.kind === 'found' ? state.path : null;
}

/** The path a state offers to pin into the field, or null. */
export function pinnablePathOf(state: RemoteVaultState | null): string | null {
	if (state?.kind === 'found') return state.path;
	if (state?.kind === 'wrong') return state.suggestion;
	return null;
}

/** One sentence for the settings tab and the runtime's status, and whether it warns. */
export function vaultStateLine(state: RemoteVaultState, host: string): { text: string; warning: boolean } {
	const where = host.trim() || 'the host';
	switch (state.kind) {
		case 'searching':
			return { text: `Remote vault: searching ${where}…`, warning: false };
		case 'found':
			return state.by === 'marker'
				? { text: `Remote vault: found at ${state.path}.`, warning: false }
				: {
						text: `Remote vault: found at ${state.path} by its folder name; the vault's ${VAULT_MARKER_FILE} marker has not reached it yet.`,
						warning: false,
					};
		case 'ambiguous':
			return {
				text: `Remote vault: several folders on ${where} are named like this vault (${state.paths.join(', ')}). Enter the right one as the remote vault path.`,
				warning: true,
			};
		case 'not-found':
			return {
				text: `Remote vault: not found on ${where}. Enter its path as the remote vault path; once the vault's ${VAULT_MARKER_FILE} file has synced there, it is found by itself.`,
				warning: true,
			};
		case 'failed':
			return { text: `Remote vault: could not search, ${state.error}.`, warning: true };
		case 'checked':
			return state.marker
				? { text: `Remote vault path checked: it holds this vault's marker.`, warning: false }
				: { text: `Remote vault path exists; this vault's ${VAULT_MARKER_FILE} marker has not reached it yet.`, warning: false };
		case 'wrong': {
			const problem =
				state.reason === 'missing'
					? `Remote vault path ${state.path} does not exist on ${where}.`
					: `Remote vault path ${state.path} on ${where} is another vault: its ${VAULT_MARKER_FILE} marker holds another id.`;
			return { text: state.suggestion ? `${problem} This vault is at ${state.suggestion}.` : problem, warning: true };
		}
	}
}
