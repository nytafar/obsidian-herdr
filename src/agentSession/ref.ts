/**
 * Agent session primitives (spec 0.12.0, §6.2): which session an agent runs,
 * and how a request the agent sent is named. Small, serialisable data and
 * pure functions; no wire format, no runtime.
 *
 * Import rule 2 (§6.0): nothing here imports from `src/codex/`, `src/hc/`,
 * `src/claude/` or `src/voice/`. A lint rule and
 * `tests/codexBoundaries.test.ts` hold it.
 */

/** One agent session as a binding knows it. */
export interface AgentSessionRef {
	/** The catalog id: `codex`. */
	agent: string;
	/** The runtime, meaning the host. */
	endpointId: string;
	/** The scope key the binding was started in (§7). */
	scope: string;
	/** Minted at start, stable through a server restart and a terminal swap. */
	bindingId: string;
	/** The agent's own session id: Codex's thread id. */
	sessionId: string;
	/** Bumped when the agent's server is replaced; request ids restart with it. */
	generation: number;
}

/**
 * A request id as it came on the wire. Its type is kept: `0` and `"0"` are two
 * different ids, and an answer carries the id exactly as it came.
 */
export type WireId = string | number;

/** A request the agent sent, named across connections: which binding, which server, which id. */
export interface RequestKey {
	bindingId: string;
	generation: number;
	requestId: WireId;
}

/**
 * The id as a string that keeps its type: `n:0` for the number, `s:0` for the
 * string. Never `String(id)`, which makes the two the same.
 */
export function wireIdKey(id: WireId): string {
	return typeof id === 'number' ? `n:${id}` : `s:${id}`;
}

/** The inverse of {@link wireIdKey}; null for anything it did not make. */
export function parseWireIdKey(key: string): WireId | null {
	const body = key.slice(2);
	if (key.startsWith('s:')) return body;
	if (key.startsWith('n:')) {
		const id = Number(body);
		return body !== '' && Number.isFinite(id) && String(id) === body ? id : null;
	}
	return null;
}

/**
 * The opaque string a view gets as `PendingRequest.id`: binding, generation
 * and the typed wire id. The binding id is percent-encoded, so the first two
 * `:` are always the separators and the wire id may hold any character.
 */
export function requestKeyId(key: RequestKey): string {
	return `${encodeURIComponent(key.bindingId)}:${key.generation}:${wireIdKey(key.requestId)}`;
}

/** The {@link RequestKey} behind a {@link requestKeyId} string; null for any other string. */
export function parseRequestKeyId(id: string): RequestKey | null {
	const first = id.indexOf(':');
	if (first < 0) return null;
	const second = id.indexOf(':', first + 1);
	if (second < 0) return null;
	const generationText = id.slice(first + 1, second);
	const generation = Number(generationText);
	if (generationText === '' || !Number.isInteger(generation) || String(generation) !== generationText) return null;
	const requestId = parseWireIdKey(id.slice(second + 1));
	if (requestId === null) return null;
	let bindingId: string;
	try {
		bindingId = decodeURIComponent(id.slice(0, first));
	} catch {
		return null;
	}
	return { bindingId, generation, requestId };
}

/** Whether two keys name the same request: same binding, generation, and id of the same type. */
export function sameRequestKey(a: RequestKey, b: RequestKey): boolean {
	return a.bindingId === b.bindingId && a.generation === b.generation && a.requestId === b.requestId;
}

/** The key among `keys` that `id` (a {@link requestKeyId} string) names, if any. */
export function findRequestKey<K extends RequestKey>(id: string, keys: Iterable<K>): K | undefined {
	const wanted = parseRequestKeyId(id);
	if (!wanted) return undefined;
	for (const key of keys) if (sameRequestKey(key, wanted)) return key;
	return undefined;
}
