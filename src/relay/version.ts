/**
 * The relay version this plugin expects (spec-relay-daemon, section 8,
 * "Decided at build start"): a constant, and an older relay is a warning,
 * never a refusal, as for an hc generation mismatch.
 *
 * Shared by both halves: the desktop setup flow labels the install step
 * "Update", and the phone says so in its connection settings.
 */

/** The oldest `gjetr-relay` this build was made against. */
export const MIN_RELAY_VERSION = '1.0.0';

/** The release numbers of a version (`v1.2.3-beta.1` reads as 1, 2, 3); null when it has none. */
function parts(version: string): number[] | null {
	const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(version.trim());
	if (!match) return null;
	return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)];
}

/**
 * The first relay whose `pair --wait` takes `--watch-stdin`, ending the wait
 * and cancelling the link when its stdin closes. 1.0.0-beta.2 refuses the
 * flag as bad usage, so it is passed only from this version on.
 */
export const WATCH_STDIN_RELAY_VERSION = '1.0.0-beta.3';

/** `1.2.3-beta.4` as its release numbers and its pre-release identifiers; null when unreadable. */
function semver(version: string): { release: number[]; pre: string[] } | null {
	const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(version.trim());
	if (!match) return null;
	return {
		release: [Number(match[1]), Number(match[2]), Number(match[3])],
		pre: match[4] ? match[4].split('.') : [],
	};
}

/** Semver order of two pre-release identifier lists; an empty list (a release) is the greatest. */
function comparePre(a: string[], b: string[]): number {
	if (a.length === 0) return b.length === 0 ? 0 : 1;
	if (b.length === 0) return -1;
	for (let i = 0; i < Math.max(a.length, b.length); i++) {
		const x = a[i];
		const y = b[i];
		if (x === undefined) return -1;
		if (y === undefined) return 1;
		const xn = /^\d+$/.test(x);
		const yn = /^\d+$/.test(y);
		if (xn && yn) {
			if (Number(x) !== Number(y)) return Number(x) - Number(y);
		} else if (xn !== yn) {
			return xn ? -1 : 1;
		} else if (x !== y) {
			return x < y ? -1 : 1;
		}
	}
	return 0;
}

/**
 * Whether `version` is `minimum` or newer, pre-releases in semver order. A
 * version that cannot be read (a development build) is not: this gates
 * what an older relay would refuse, so doubt means leave it out.
 */
export function relayVersionAtLeast(version: string, minimum: string): boolean {
	const have = semver(version);
	const need = semver(minimum);
	if (!have || !need) return false;
	for (let i = 0; i < 3; i++) {
		const a = have.release[i] ?? 0;
		const b = need.release[i] ?? 0;
		if (a !== b) return a > b;
	}
	return comparePre(have.pre, need.pre) >= 0;
}

/**
 * Whether `version` is older than {@link MIN_RELAY_VERSION} (or `minimum`).
 * A version that cannot be read is not called old: development builds
 * (`dev`) and unknown formats are given the benefit of the doubt.
 */
export function relayVersionOutdated(version: string, minimum: string = MIN_RELAY_VERSION): boolean {
	const have = parts(version);
	const need = parts(minimum);
	if (!have || !need) return false;
	for (let i = 0; i < 3; i++) {
		const a = have[i] ?? 0;
		const b = need[i] ?? 0;
		if (a !== b) return a < b;
	}
	return false;
}

/**
 * The first relay that speaks protocol 2 (spec-relay-v2), its pre-releases
 * included. A phone that last heard this version or a newer one expects one
 * socket for everything and lets its terminal link wait for it.
 */
export const PROTOCOL_2_RELAY_VERSION = '1.1.0-0';

/** The protocol a relay of `version` is expected to speak; null when the version says nothing sure. */
export function relayProtocolExpected(version: string | null | undefined): 2 | null {
	return version && relayVersionAtLeast(version, PROTOCOL_2_RELAY_VERSION) ? 2 : null;
}
