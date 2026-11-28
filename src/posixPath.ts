/**
 * POSIX path rules, as `node:path`'s `posix` has them, for code both halves
 * load (ADR-0012): a transcript path on the agent's machine is read on a
 * phone too, and Obsidian mobile has no `node:path`. Paths here are always
 * the agent's machine's, which is Linux or macOS. `tests/posixPath.test.ts`
 * holds these to Node's own on a table of inputs.
 */

/** `posix.normalize`: `.` and empty names dropped, `..` taken back, a trailing `/` kept. */
export function normalize(path: string): string {
	if (path.length === 0) return '.';
	const absolute = path.startsWith('/');
	const trailing = path.endsWith('/');
	const names: string[] = [];
	for (const name of path.split('/')) {
		if (name === '' || name === '.') continue;
		if (name === '..') {
			if (names.length > 0 && names[names.length - 1] !== '..') names.pop();
			else if (!absolute) names.push('..');
			continue;
		}
		names.push(name);
	}
	let joined = names.join('/');
	if (joined.length === 0) {
		if (absolute) return '/';
		return trailing ? './' : '.';
	}
	if (trailing) joined += '/';
	return absolute ? `/${joined}` : joined;
}

/** `posix.join`: the non-empty parts joined with `/`, normalized. */
export function join(...parts: string[]): string {
	const joined = parts.filter((part) => part.length > 0).join('/');
	return joined.length === 0 ? '.' : normalize(joined);
}

/** `posix.dirname`: everything before the last name, trailing slashes aside. */
export function dirname(path: string): string {
	if (path.length === 0) return '.';
	const rooted = path.startsWith('/');
	let end = -1;
	let inSlashes = true;
	for (let at = path.length - 1; at >= 1; at--) {
		if (path[at] === '/') {
			if (!inSlashes) {
				end = at;
				break;
			}
		} else {
			inSlashes = false;
		}
	}
	if (end === -1) return rooted ? '/' : '.';
	if (rooted && end === 1) return '//';
	return path.slice(0, end);
}
