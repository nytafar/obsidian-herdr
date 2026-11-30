/**
 * Prompts from a phone, over a connection that drops under them (ADR-0012,
 * the finding `ovis-native-view-android`): Obsidian freezes in the
 * background, and the relay's socket goes with it.
 *
 * A prompt is typed with `terminal.send`, which carries no idempotency key.
 * When the socket drops with that call in flight, the core may have typed
 * the prompt or not, and nothing says which. So such a failure is never
 * retried here, and says that it may have arrived; the prompt box keeps the
 * text. Sending the same text again to the same agent first asks the
 * transcript, the one record of what Claude took in: if the prompt is there
 * more often than when the call failed (a new turn, a steer, or a queued
 * prompt), it arrived, and it is not typed a second time.
 *
 * A send while the client is not connected never reaches the core: it fails
 * at once with {@link OFFLINE}, which says so in words for a phone, and the
 * text stays in the box. One the core refused (an `HcError`) was not typed:
 * it fails as it is.
 */
import { HcError } from '../hc/connection';
import type { HcClientState } from '../hc/client';
import type { HcImageClient } from '../hc/actions';
import type { PromptClient, PromptSender } from '../native/promptSender';
import type { ConversationState } from '../native/conversation';

/** What the delivery needs of the connection's client. */
export interface DeliveryClient extends PromptClient {
	readonly state: HcClientState;
}

/** Why a failed send may still have reached the agent. */
export const MAYBE_SENT =
	'the connection dropped while it was going out, so Claude may have it already. It is still in the box: check the conversation before you send it again';

/** Why a send made while the connection is down did not go. */
export const OFFLINE = 'this device is not connected to the host now, so nothing was sent';

/** Why a resend is not typed: the transcript shows the first one arrived. */
export const ALREADY_SENT = 'Claude has this prompt already: it arrived before the connection dropped';

/** Every prompt text the transcript holds: each turn's, each steer, and those queued. */
export function promptTexts(state: Pick<ConversationState, 'turns' | 'pendingQueue'>): string[] {
	const texts: string[] = [];
	for (const turn of state.turns) {
		if (turn.prompt) texts.push(turn.prompt);
		for (const entry of turn.entries) if (entry.kind === 'steer') texts.push(entry.text);
	}
	texts.push(...(state.pendingQueue ?? []));
	return texts;
}

/** How Claude writes a prompt back: as typed, give or take the whitespace around it. */
function same(a: string, b: string): boolean {
	return a.trim() === b.trim();
}

function occurrences(texts: readonly string[], text: string): number {
	return texts.filter((each) => same(each, text)).length;
}

export interface DeliveryOptions {
	/** The connection's client, read per send. */
	client: () => DeliveryClient | null;
	/** The sender that types, built over the client it is given (`hcPromptSender`). */
	inner: (client: () => PromptClient | null) => PromptSender;
	/** The prompt texts the pane's transcript holds now ({@link promptTexts}). */
	texts: (paneId: string) => readonly string[];
}

/** A prompt that failed in flight, and how often its text was in the transcript then. */
interface Unsure {
	text: string;
	seen: number;
}

/** {@link DeliveryOptions.inner}, with a send that failed in flight never typed twice. */
export function deliveringSender(options: DeliveryOptions): PromptSender {
	const unsure = new Map<string, Unsure>();
	const typer = options.inner(() => options.client());
	const sender: PromptSender = {
		async send(paneId, text, images, sendOptions) {
			const client = options.client();
			// Before the resend check, which would forget a prompt it never asked about.
			if (client?.state !== 'connected') throw new Error(OFFLINE);
			const earlier = unsure.get(paneId);
			if (earlier && same(earlier.text, text)) {
				unsure.delete(paneId);
				if (occurrences(options.texts(paneId), text) > earlier.seen) throw new Error(ALREADY_SENT);
			}
			// Whether a call of this send went out on a live connection and then
			// failed with no answer from the core.
			let lost = false;
			const watch = <T,>(call: () => Promise<T>): Promise<T> => {
				const live = client?.state === 'connected';
				return call().catch((error: unknown) => {
					if (live && !(error instanceof HcError)) lost = true;
					throw error;
				});
			};
			const watched: PromptClient | null = client
				? {
						request: <T,>(method: string, params: unknown) => watch(() => client.request<T>(method, params)),
						// Images are typed over a short attach (`HcImageClient`), which the
						// inner sender finds by shape: passed on, the typing watched too.
						...typingOf(client, watch),
					}
				: null;
			const seen = occurrences(options.texts(paneId), text);
			try {
				await options.inner(() => watched).send(paneId, text, images, sendOptions);
			} catch (error) {
				if (!lost) throw error;
				unsure.set(paneId, { text, seen });
				throw new Error(MAYBE_SENT);
			}
		},
		blocked: (paneId) => typer.blocked?.(paneId) ?? null,
	};
	if (typer.imagesUnavailable) sender.imagesUnavailable = (paneId) => typer.imagesUnavailable?.(paneId) ?? null;
	return sender;
}

/** The parts of an hc client beyond `request` that image sends look for (`HcImageClient`), bound to it. */
function typingOf(
	client: PromptClient,
	watch: (call: () => Promise<void>) => Promise<void>,
): Partial<Pick<HcImageClient, 'input' | 'hasMethod'>> {
	const candidate = client as Partial<HcImageClient>;
	const { input, hasMethod } = candidate;
	if (typeof input !== 'function' || typeof hasMethod !== 'function') return {};
	return {
		input: (terminal, text) => watch(() => input.call(client, terminal, text)),
		hasMethod: (method) => hasMethod.call(client, method),
	};
}
