/**
 * Reading the `herdr-app` document's spaces into a scope. Its own module, with
 * no Node in it, because both halves of the plugin prime a scope this way
 * (ADR-0012): the herdr-core kind on desktop and the mobile connection.
 */
import type { HcClient } from './client';
import { HcError } from './connection';
import { HERDR_APP_DOC, parseSpaces } from './model';
import type { HcScope } from './scope';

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
		const doc = await client.request<{ value?: unknown } | null>('doc.get', { name: HERDR_APP_DOC });
		value = doc?.value ?? null;
	} catch (error) {
		if (!(error instanceof HcError)) throw error;
	}
	if (retired()) return;
	scope.setSpaces(parseSpaces(value));
}
