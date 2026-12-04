/**
 * What the remote program launchers (herdr's terminal bridge, hc's connect,
 * the relay CLI, the agent probe and the session hook) truly share: quoting
 * one word for a POSIX shell, the `~/` path word, the `sh -c` wrapping and
 * the "no SSH host" message. Each launcher keeps its own search script and
 * ssh options. No Node here: both halves load it.
 */

/** What a runtime that runs over SSH says when its host is empty. */
export const NO_SSH_HOST = 'the runtime has no SSH host';

/** The trimmed SSH host, or a plain Error saying there is none. */
export function sshHost(host: string): string {
	const trimmed = host.trim();
	if (!trimmed) throw new Error(NO_SSH_HOST);
	return trimmed;
}

/** POSIX single-quoting for one word of a remote command line. */
export function shellQuote(word: string): string {
	if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(word)) return word;
	return `'${word.replace(/'/g, `'\\''`)}'`;
}

/** A remote path as one shell word: a leading `~/` is the remote home (`"$HOME"/…`), anything else is quoted. */
export function remotePathWord(path: string): string {
	return path.startsWith('~/') ? `"$HOME"/${shellQuote(path.slice(2))}` : shellQuote(path);
}

/**
 * `sh -c '<script>'`, so a fish or nu login shell parses the script the same
 * way a POSIX one would.
 */
export function shCommand(script: string): string {
	return `sh -c ${shellQuote(script)}`;
}
