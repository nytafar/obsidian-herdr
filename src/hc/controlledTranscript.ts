/**
 * Where a controlled Claude agent's transcript is on its core's machine
 * (ADR-0021), and whether Claude has written it yet.
 *
 * The stream wrapper takes Claude off the terminal's tty (`setsid`, so no
 * tool can read the plugin's lines from `/dev/tty`), and the Claude session
 * hook labels only a Claude in the terminal's foreground process group: a
 * controlled terminal never gets the hook's label. On this machine the
 * format finds the transcript under this home; on another one nothing named
 * it, so the native view of a controlled agent over SSH never opened.
 *
 * So the core's machine is asked, once per cwd and connection, with one
 * `machine.exec` of POSIX `sh`: the cwd's real path (Claude files a session
 * by it, a symlink resolved) and Claude's configuration folder
 * (`CLAUDE_CONFIG_DIR`, else `~/.claude`) in the core's environment, which
 * its terminals inherit. The path is then Claude's layout
 * (`../agents/claude/paths.ts`). A core with no `sh` (Windows) answers with
 * an error, and the hook's label, which a Windows wrapper does get, stays
 * the only way.
 *
 * Whether the file is there is one `file.read` of its first line: Claude
 * writes nothing until the first prompt, and a view switch to the TUI must
 * then start the session (`--session-id`), since `--resume` of a session
 * with no transcript ends with "No conversation found".
 *
 * Pure: no Node, no Obsidian; the requester is the connection's client.
 */

import { encodeProjectDir } from '../agents/claude/paths';
import { base64Bytes, utf8Text } from '../bytes';
import { HcError } from './connection';

/** One call over the core's connection. */
export type ControlledTranscriptRequest = <T>(method: string, params: unknown) => Promise<T>;

/** `$1` is the cwd: its real path, or itself when it cannot be entered, then Claude's config folder. */
export const LOCATE_SCRIPT =
	'unset CDPATH; d=$(cd -P -- "$1" 2>/dev/null && pwd -P) || d=$1; ' +
	'printf "%s\\n%s\\n" "$d" "${CLAUDE_CONFIG_DIR:-$HOME/.claude}"';

/** Seconds hc gives the script. */
const LOCATE_TIMEOUT_S = 10;

/** How long a lookup that failed is not asked again. */
export const LOCATE_RETRY_MS = 30_000;

/** Where Claude files the sessions started in one cwd on the core's machine. */
export interface ControlledTranscriptPlace {
	/** The cwd's real path. */
	realCwd: string;
	/** `CLAUDE_CONFIG_DIR`, else `$HOME/.claude`. */
	configDir: string;
}

/** The transcript of `session` under a place. */
export function controlledTranscriptPath(place: ControlledTranscriptPlace, session: string): string {
	const config = place.configDir.replace(/\/+$/, '') || '/';
	return `${config === '/' ? '' : config}/projects/${encodeProjectDir(place.realCwd)}/${session}.jsonl`;
}

/** `machine.exec`'s answer, as far as this reads it. */
interface ExecResult {
	code?: number | null;
	stdout?: unknown;
	timed_out?: boolean;
}

/** The script's two lines, or null for anything else. */
export function parseLocateOutput(stdout: string): ControlledTranscriptPlace | null {
	const [realCwd = '', configDir = ''] = stdout.replace(/\r/g, '').split('\n');
	if (!realCwd.startsWith('/') || !configDir.startsWith('/')) return null;
	return { realCwd, configDir };
}

interface Lookup {
	place: ControlledTranscriptPlace | null;
	pending: Promise<ControlledTranscriptPlace | null> | null;
	/** When a failed lookup ended. */
	failedAt: number | null;
}

/**
 * The places of one connection's controlled agents, by cwd. {@link path}
 * answers at once from what is known and asks for the rest in the
 * background, calling {@link onChange} listeners when an answer lands.
 */
export class ControlledTranscripts {
	private readonly lookups = new Map<string, Lookup>();
	private readonly listeners = new Set<() => void>();

	constructor(
		private readonly request: ControlledTranscriptRequest,
		private readonly now: () => number = () => Date.now(),
	) {}

	/** The transcript's path once the cwd's place is known; null meanwhile, asking for it. */
	path(cwd: string, session: string): string | null {
		if (!cwd || !session) return null;
		const lookup = this.lookups.get(cwd);
		if (lookup?.place) return controlledTranscriptPath(lookup.place, session);
		void this.place(cwd);
		return null;
	}

	/** The cwd's place, asked for when not known; null when the core cannot tell. */
	async place(cwd: string): Promise<ControlledTranscriptPlace | null> {
		let lookup = this.lookups.get(cwd);
		if (lookup?.place) return lookup.place;
		if (lookup?.pending) return lookup.pending;
		if (lookup?.failedAt != null && this.now() - lookup.failedAt < LOCATE_RETRY_MS) return null;
		lookup ??= { place: null, pending: null, failedAt: null };
		this.lookups.set(cwd, lookup);
		const entry = lookup;
		entry.pending = this.locate(cwd).then(
			(place) => {
				entry.pending = null;
				entry.place = place;
				entry.failedAt = place ? null : this.now();
				if (place) this.changed();
				return place;
			},
			() => {
				entry.pending = null;
				entry.failedAt = this.now();
				return null;
			},
		);
		return entry.pending;
	}

	/**
	 * Whether Claude has written the transcript at `path`: false when the core
	 * has no such file, null when that cannot be told.
	 */
	async exists(path: string): Promise<boolean | null> {
		try {
			await this.request('file.read', { path, offset: 1, limit: 1 });
			return true;
		} catch (error) {
			if (error instanceof HcError && error.kind === 'not_found') return false;
			return null;
		}
	}

	/** Calls `listener` whenever a place becomes known; returns the release. */
	onChange(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private async locate(cwd: string): Promise<ControlledTranscriptPlace | null> {
		const result = await this.request<ExecResult | null>('machine.exec', {
			argv: ['sh', '-c', LOCATE_SCRIPT, 'sh', cwd],
			timeout: LOCATE_TIMEOUT_S,
		});
		if (!result || result.code !== 0 || result.timed_out || typeof result.stdout !== 'string') return null;
		return parseLocateOutput(utf8Text(base64Bytes(result.stdout)));
	}

	private changed(): void {
		for (const listener of [...this.listeners]) {
			try {
				listener();
			} catch {
				// One bad listener must not stop the others.
			}
		}
	}
}
