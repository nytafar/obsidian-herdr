/**
 * The two path questions this plugin keeps asking: what is the last segment,
 * and what does this path look like without its trailing slashes.
 *
 * They were written four times over — `folderName` in `actions.ts`, `basename`
 * in `herdr/scope.ts`, `lastSegment` in `views/rowModel.ts`, `trimTrailingSlash`
 * in `explorerButtons.ts` — each identical and each one more place for the two
 * spellings of a directory to stop comparing equal.
 *
 * A module of its own rather than a corner of `actions.ts`, because
 * `herdr/scope.ts` is one of the callers and must stay free of Obsidian:
 * `actions.ts` imports `settings.ts`, which imports `obsidian`. This file
 * imports nothing.
 *
 * Paths are POSIX unless they say otherwise: a path that starts with a drive
 * letter (`C:\`, `C:/`), `\\` or a canonical UNC `//server/share` is a Windows path (issue #121), whichever
 * machine it came from, and is compared in its canonical form
 * ({@link canonicalPath}): forward slashes, an upper-case drive letter, and
 * case ignored. A POSIX path is never touched. Under a remote runtime paths
 * belong to another machine's filesystem (PRD S5), so the style is read off
 * the path itself rather than this machine's `node:path`.
 */

/**
 * Whether a path is a Windows one: a drive letter, or a UNC `\\server\share`.
 * A UNC path's canonical spelling, `//server/share` ({@link canonicalPath}),
 * counts too, or a canonical vault root would read as POSIX and lose its
 * share once joined and normalised (review F1). A POSIX path starting with
 * exactly `//` and two segments is the price: POSIX leaves `//` to the
 * implementation, and no herdr, hc or vault path on Linux or macOS has one.
 */
export function isWindowsPath(path: string): boolean {
	return /^[A-Za-z]:(?:[\\/]|$)/.test(path) || path.startsWith('\\\\') || /^\/\/[^/\\]+[/\\][^/\\]/.test(path);
}

/**
 * A Windows path in the one spelling this plugin compares: `\` as `/`, the
 * drive letter upper-case (`c:\Users\me\` → `C:/Users/me/`). Windows accepts
 * it back as a cwd or file path. Anything else is returned as it is.
 */
export function canonicalPath(path: string): string {
	if (!isWindowsPath(path)) return path;
	const slashed = path.replace(/\\/g, '/');
	return /^[a-z]:/.test(slashed) ? `${slashed.charAt(0).toUpperCase()}${slashed.slice(1)}` : slashed;
}

/** The key two paths are equal by: canonical, trimmed, and lower-case for a Windows path. */
function comparable(path: string): string {
	const trimmed = trimTrailingSlashes(path);
	return isWindowsPath(path) ? trimmed.toLowerCase() : trimmed;
}

/** Whether two paths name the same folder or file, trailing slashes aside. */
export function samePath(a: string, b: string): boolean {
	return comparable(a) === comparable(b);
}

/**
 * `path` relative to `root` when it lies strictly inside it, else null. Not a
 * string prefix: `/a/bc` is not inside `/a/b`. The answer keeps `path`'s own
 * case and uses `/`.
 */
export function pathInside(path: string, root: string): string | null {
	const base = trimTrailingSlashes(root);
	if (!path || (base === '' && !root.startsWith('/'))) return null;
	const full = canonicalPath(path);
	const prefix = `${base}/`;
	const matches = isWindowsPath(root) || isWindowsPath(path)
		? full.toLowerCase().startsWith(prefix.toLowerCase())
		: full.startsWith(prefix);
	if (!matches) return null;
	const rest = full.slice(prefix.length);
	return rest === '' ? null : rest;
}

/** Whether `path` is `root` itself or lies below it. */
export function isUnderPath(path: string, root: string): boolean {
	if (!path || !root) return false;
	return samePath(path, root) || pathInside(path, root) !== null;
}

/**
 * The path without its trailing slashes, so `/a/b/` and `/a/b` compare equal.
 * `/` becomes the empty string, which is what every caller wants: it is used to
 * build `${root}/${rest}` or to compare against another trimmed path. A
 * Windows path comes back canonical, its root as `C:`.
 */
export function trimTrailingSlashes(path: string): string {
	return canonicalPath(path).replace(/\/+$/, '');
}

/**
 * The last segment of a path: `/Users/lasse/hvelv` → `hvelv`, with trailing
 * slashes ignored. A path with no slash is its own last segment, and the root
 * (or an empty path) has none, so the answer is empty — callers that need a
 * label decide what to show instead.
 */
export function lastPathSegment(path: string): string {
	const trimmed = trimTrailingSlashes(path);
	const slash = trimmed.lastIndexOf('/');
	return slash === -1 ? trimmed : trimmed.slice(slash + 1);
}
