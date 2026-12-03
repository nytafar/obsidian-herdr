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
 * Reads the `herdr-app` document into the scope. A core without the document,
 * or too old for `doc.get`, has no spaces, which leaves the cwd rule; only a
 * lost connection is an error.
 */
export async function loadSpaces(
	client: Pick<HcClient, 'request'>,
	scope: Pick<HcScope, 'setSpaces'>,
	retired: () => boolean,
): Promise<void> {
	let value: unknown = null;
	try {
		const doc = await client.request<{ value?: unknown } | null>(SPACES_REQUEST.method, SPACES_REQUEST.params);
		value = doc?.value ?? null;
	} catch (error) {
		if (!(error instanceof HcError)) throw error;
	}
	if (retired()) return;
	scope.setSpaces(parseSpaces(value));
}
