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
