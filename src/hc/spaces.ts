/**
 * Reading the `herdr-app` document's spaces into a scope. Its own module, with
 * no Node in it, because both halves of the plugin prime a scope this way
 * (ADR-0012): the herdr-core kind on desktop and the mobile connection.
 */
import type { HcClient, HcPrimeRequest } from './client';
import { HcError } from './connection';
import { HERDR_APP_DOC, parseSpaces } from './model';
import type { HcScope } from './scope';

/**
 * The call {@link loadSpaces} makes, for `HcClient`'s `primeRequests`: sent
 * with `events.subscribe` on every connection, so the prime on the
 * `connected` edge finds its answer there instead of asking afterwards.
 */
export const SPACES_REQUEST: HcPrimeRequest = { method: 'doc.get', params: { name: HERDR_APP_DOC } };

/**
 * Reads the `herdr-app` document into the scope; true when it was read.
 *
 * A core without the document answers `{value: null}` (herdr-core
 * `api/doc.rs`), and a core too old for `doc.get` says the method is unknown:
 * both have no spaces, which leaves the cwd rule. Any other error is not "no
 * spaces" (G2): the scope keeps what it read before, or stays unresolved, and
 * the caller tries again. A lost connection still throws.
 */
export async function loadSpaces(
	client: Pick<HcClient, 'request'>,
	scope: Pick<HcScope, 'setSpaces' | 'setSpacesError'>,
	retired: () => boolean,
): Promise<boolean> {
	let value: unknown = null;
	try {
		const doc = await client.request<{ value?: unknown } | null>(SPACES_REQUEST.method, SPACES_REQUEST.params);
		value = doc?.value ?? null;
	} catch (error) {
		if (!(error instanceof HcError)) throw error;
		if (!error.isUnknownMethod) {
			if (!retired()) scope.setSpacesError(error.message);
			return false;
		}
	}
	if (retired()) return false;
	scope.setSpaces(parseSpaces(value));
	return true;
}
