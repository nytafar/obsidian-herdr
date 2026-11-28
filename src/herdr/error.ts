/**
 * herdr's error, apart from its client (`./client.ts`), which needs Node:
 * code both halves load (ADR-0012) tells one apart by class.
 */

/** An error carrying herdr's own `error.code`, or a locally minted one. */
export class HerdrError extends Error {
	readonly code: string;
	readonly method?: string;

	constructor(code: string, message: string, method?: string) {
		super(message);
		this.name = 'HerdrError';
		this.code = code;
		this.method = method;
	}

	/**
	 * herdr rejects an unknown method at deserialisation time, as
	 * `invalid_request` with "unknown variant `x`, expected one of …". PRD M3
	 * wants that to disable one action, not the connection.
	 */
	get isUnsupportedMethod(): boolean {
		// 0.9.2+ answers a method it has removed (`pane.graphics.*`) with its own
		// code, `unknown_method`, verified against herdr 0.9.5.
		if (this.code === 'unknown_method') return true;
		return this.code === 'invalid_request' && this.message.includes('unknown variant');
	}
}
