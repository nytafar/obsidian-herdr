/**
 * One answer driver per runtime and agent format, for the whole plugin
 * (ADR-0009 §5): the driver's one-answer-per-pane guard is per instance, and
 * two tabs on one pane, or a tab and the trust watch, must share it. Also the
 * claim that makes the trust prompt pressed at most once per prompt, by the
 * trust watch or a waiting card's button, whichever comes first (#167).
 */

import type { ScreenDialog } from '../agents/screenDialog';
import type { ScreenAccess } from './screenAccess';
import { ScreenAnswerer } from './screenAnswer';
import type { PaneGlance } from './sessionWatcher';
import { runningFormat } from '../agents/catalog';

/** What the waiting card and the trust watch need to read a pane's screen and answer on it. */
export interface ScreenAnswering {
	/** The shared driver for the pane's runtime and agent. */
	answerer: ScreenAnswerer;
	/** The runtime's screen, for the read that says which dialog is up. */
	screen: ScreenAccess;
	/** The agent format's reader (`AgentFormat.screenDialog`). */
	parse: (screen: string) => ScreenDialog;
	/** The runtime's own word on the request (hc's status `msg`), or null. */
	statusMessage: () => string | null;
	/** The pane's working directory, as its runtime reports it. */
	cwd: () => string;
	/**
	 * Claims the pane's trust prompt before a press on it, plugin-wide
	 * ({@link ScreenAnswerers.claimTrust}): true for the first caller only, so
	 * the card's button and the trust watch press once per prompt between them.
	 */
	claimTrust: () => boolean;
	/** Gives the claim back after a press that sent nothing. */
	releaseTrust: () => void;
	/** The pane as its runtime last reported it, or null once it is not reported: the trust prompt's receipt. */
	pane: () => PaneGlance | null;
	/** Between reads of a screen that shows no dialog yet; tests shorten it. */
	retryMs?: number;
	/** How long the trust prompt must have shown before it is offered; tests shorten it. */
	settleMs?: number;
	/** After an answer went, before the card reads what is up next; tests shorten it. */
	nextReadMs?: number;
}

/** A pane whose screen may be read and answered on. */
export interface PaneScreen {
	endpointId: string;
	/** The runtime's kind: with the endpoint and the agent, which driver answers. */
	kind: string;
	paneId: string;
	/** The runtime's screen, which must read its client per call; absent for a kind with none. */
	screen: ScreenAccess | null | undefined;
	/** The pane as its runtime reports it now, or null. */
	glance(): PaneGlance | null;
	/** The agent running there, when the caller knows it (else the glance's, else the default). */
	agent?: string;
}

export class ScreenAnswerers {
	private readonly answerers = new Map<string, ScreenAnswerer>();
	private readonly trustClaims = new Set<string>();

	/**
	 * Reading and answering a pane's dialog on its screen (ADR-0009), or null
	 * for a kind with no screen or an agent whose format reads none. The driver
	 * is the one for the pane's runtime, kind and agent, so every tab on the
	 * pane shares its one-answer guard; the trust claim is the pane's, plugin-
	 * wide (#167). The pane is the one given here for good: a tab pointed at
	 * another pane while an answer runs must not judge it by, or give back the
	 * trust claim of, the other.
	 */
	forPane(pane: PaneScreen): ScreenAnswering | null {
		const { endpointId, paneId, screen } = pane;
		const format = runningFormat(pane.agent ?? pane.glance()?.agent ?? undefined);
		const parse = format?.screenDialog;
		if (!screen || !format || !parse) return null;
		const answerer = this.answerer(`${endpointId}\n${pane.kind}\n${format.agent}`, () => new ScreenAnswerer({ screen, parse }));
		return {
			answerer,
			screen,
			parse,
			statusMessage: () => pane.glance()?.blockMessage ?? null,
			cwd: () => pane.glance()?.cwd ?? '',
			pane: () => pane.glance(),
			claimTrust: () => this.claimTrust(endpointId, paneId),
			releaseTrust: () => this.releaseTrust(endpointId, paneId),
		};
	}

	/** Claims a pane's trust prompt for a press: true for the first caller only. */
	claimTrust(endpointId: string, paneId: string): boolean {
		const key = trustKey(endpointId, paneId);
		if (this.trustClaims.has(key)) return false;
		this.trustClaims.add(key);
		return true;
	}

	/** Whether a press on the pane's trust prompt holds the claim. */
	trustClaimed(endpointId: string, paneId: string): boolean {
		return this.trustClaims.has(trustKey(endpointId, paneId));
	}

	/** Lets the pane's next trust prompt be claimed: its session started, its agent is gone, or nothing was sent. */
	releaseTrust(endpointId: string, paneId: string): void {
		this.trustClaims.delete(trustKey(endpointId, paneId));
	}

	/**
	 * The driver for `key` (runtime, kind and agent), made by `make` the first
	 * time. The screen access it is made with must read its runtime's client
	 * per call, since a reconnect replaces it.
	 */
	private answerer(key: string, make: () => ScreenAnswerer): ScreenAnswerer {
		let answerer = this.answerers.get(key);
		if (!answerer) {
			answerer = make();
			this.answerers.set(key, answerer);
		}
		return answerer;
	}
}

/** A pane, plugin-wide: the same pane id on two runtimes is two panes (#54). */
function trustKey(endpointId: string, paneId: string): string {
	return `${endpointId}\n${paneId}`;
}
