/**
 * An agent's controls: everything the native view sends to a pane's agent,
 * over its runtime's client, in one record. The prompt box's sender, the
 * waiting card's keys and answers, the screen a dialog is answered on
 * (ADR-0009), the session bar's pickers (#161) and the context readout's
 * breakdown (#171).
 *
 * A kind builds them over the client it is given
 * (`RuntimeKindAdapter.controls`, `../runtime/kind.ts`); a multiplexer kind
 * (herdr, herdr-core, and the phone's herdr-core connection) builds them
 * with {@link multiplexerControls} from its {@link PaneWire}, so the
 * assembly is written once:
 *
 * - the views' prompt goes behind the pane gate (review of #169), so nothing
 *   is typed into a picker the session bar opened;
 * - the session settings driver's prompt does not: the driver holds the pane
 *   in the gate itself for the whole change;
 * - the driver's gate owner is the client object the views' gate keys on.
 *
 * No Node import, and none in what it imports: the mobile half builds its
 * controls here too (ADR-0012). What needs Node, such as reading Claude's
 * settings on this machine, a caller injects ({@link
 * MultiplexerControlsOptions.startDefaults}).
 */

import type { AgentFormat } from '../agents/format';
import type { ContextUsageReader } from './contextBreakdown';
import { gatePromptSender } from './paneGate';
import type { WaitingResponder } from './pendingRequest';
import type { KeySender, PromptClient, PromptSender } from './promptSender';
import type { ScreenAccess } from './screenAccess';
import { screenSettingsSender, type ScreenSettingsDeps } from './screenSettings';
import type { SessionSettingsSender } from './sessionSettings';

/** Who has a managed agent's input, as this client's local copy has it (spec 0.12.0, §10.1). */
export interface InputState {
	/** `unknown` while the lease cannot be read, or has no entry (E8). */
	owner: 'native' | 'terminal' | 'unknown';
	/** Whether this client is the native view's holder. */
	mine: boolean;
	/** Whether a send from a native view is not settled (E4). */
	pending: boolean;
	/** What moved the owner without this client asking, for the strip (E10); null otherwise. */
	note: string | null;
}

/**
 * Input ownership for panes whose agent has one (managed Codex, spec 0.12.0,
 * §10.1): the local copy, to draw from, and the explicit switch (E6). The
 * core decides every send; this only says who it last said has input.
 */
export interface InputOwnership {
	/** The local copy for the pane, or null for a pane whose agent has no input owner. */
	state(paneId: string): InputState | null;
	/** E6: this client's explicit switch. Resolves once the core took the write; rejects with why it did not. */
	take(paneId: string, surface: 'native' | 'terminal'): Promise<void>;
	/** Hears a pane whose input state may have moved. */
	on(listener: (paneId: string) => void): () => void;
	/** Why the pane's queue waits, or null when its rows may go (E7). */
	queuePaused?(paneId: string): string | null;
}

/** What the native view sends to a pane's agent, over one runtime's client. */
export interface AgentControls {
	/**
	 * The prompt box's sender (#97); on a multiplexer, behind the pane gate.
	 * Its `interrupt` (Stop) is there only for a kind that has one.
	 */
	prompt: PromptSender;
	/** The waiting card's key presses. */
	keys: KeySender;
	/**
	 * The waiting card's answers to a request the runtime itself is waiting
	 * on; only a kind that reports such requests (`PaneSnapshot.request`,
	 * ADR-0007) has one.
	 */
	responder?: WaitingResponder;
	/**
	 * Reading a pane's screen, pressing one key, typing text (#164,
	 * ADR-0009): how a dialog in a multiplexer pane is answered. Absent for a
	 * kind with no screen to answer on (`claude`).
	 */
	screen?: ScreenAccess;
	/**
	 * The session bar's model, effort and mode changes (#161) for an agent of
	 * `format`: control requests on the `claude` kind (#162), which reads no
	 * format; on herdr and herdr-core the agent's own pickers on its screen
	 * (#169, #170), so null for an agent whose format reads none; by control
	 * request for `paneId` when it is a herdr-core controlled agent
	 * (ADR-0021). Built per call: a caller that wants one per format keeps it.
	 */
	sessionSettings?(format: AgentFormat | null, paneId?: string): SessionSettingsSender | null;
	/**
	 * The context readout's breakdown (#171) for `paneId`, asked of the agent
	 * without writing to the conversation; absent, or null for the pane, where
	 * the readout sends the format's `contextCommand` instead.
	 */
	contextUsage?(paneId: string): ContextUsageReader | null;
	/** Who has the input of a pane whose agent has an owner (spec 0.12.0, §10.1); absent on kinds with none. */
	input?: InputOwnership;
}

/** How a multiplexer reaches one pane, each over the client read per call. */
export interface PaneWire {
	/** The runtime's own prompt path, ungated. */
	prompt(client: () => PromptClient | null): PromptSender;
	keys(client: () => PromptClient | null): KeySender;
	screen(client: () => PromptClient | null): ScreenAccess;
	/** The agent's status as the runtime reports it now, or null for none. */
	status(client: () => PromptClient | null): (paneId: string) => Promise<string | null>;
}

/** What a caller wrapping the views' prompt sender may use. */
export interface PromptWrapParts {
	/** The wire's prompt sender, to be built over a client of the caller's. */
	typer: (client: () => PromptClient | null) => PromptSender;
	keys: KeySender;
	status: (paneId: string) => Promise<string | null>;
}

/**
 * What keeps keys off panes that must not be typed into (herdr-core's
 * controlled agents, ADR-0021): applied to the keys, the screen and the
 * session settings driver's prompt. The views' prompt is the caller's to
 * route, since it may go another way altogether.
 */
export interface WireGuard {
	keys(inner: KeySender): KeySender;
	screen(inner: ScreenAccess): ScreenAccess;
	prompt(inner: PromptSender): PromptSender;
}

/** The per-caller parts of {@link multiplexerControls}. */
export interface MultiplexerControlsOptions {
	/** Guards on the keys, the screen and the driver's prompt; none by default. */
	guard?: WireGuard;
	/**
	 * The views' prompt sender before it goes behind the pane gate; left out,
	 * the wire's own. The phone's guards against typing a prompt twice and
	 * adds Stop (`../mobile/nativeSurface.ts`).
	 */
	prompt?(parts: PromptWrapParts): PromptSender;
	/**
	 * What the agent's user settings say a session starts with, for the
	 * session settings driver of an agent of `format`, or undefined where they
	 * cannot be read (`../runtime/claudeDefaults.ts`). Asked each time a
	 * driver is built.
	 */
	startDefaults?(format: AgentFormat): ScreenSettingsDeps['startDefaults'] | undefined;
}

/**
 * A multiplexer pane's controls over `client`: the wire's prompt behind the
 * pane gate, its keys and screen, and the screen settings driver for an
 * agent whose format reads its pickers. No responder and no context
 * breakdown: a multiplexer's dialogs are on its screen, and its readout
 * sends `/context`.
 */
export function multiplexerControls(
	wire: PaneWire,
	client: () => PromptClient | null,
	options: MultiplexerControlsOptions = {},
): AgentControls {
	const guard = options.guard;
	const keys = guard ? guard.keys(wire.keys(client)) : wire.keys(client);
	const screen = guard ? guard.screen(wire.screen(client)) : wire.screen(client);
	const status = wire.status(client);
	const owner = (): PromptClient | null => client();
	const views = options.prompt ? options.prompt({ typer: (over) => wire.prompt(over), keys, status }) : wire.prompt(client);
	return {
		prompt: gatePromptSender(views, owner),
		keys,
		screen,
		sessionSettings: (format) => {
			const reader = format?.screenSettings;
			if (!format || !reader) return null;
			const startDefaults = options.startDefaults?.(format);
			return screenSettingsSender({
				screen,
				prompt: guard ? guard.prompt(wire.prompt(client)) : wire.prompt(client),
				reader,
				status,
				owner,
				...(format.models ? { models: format.models } : {}),
				...(format.modeLabels ? { modeLabels: format.modeLabels } : {}),
				...(startDefaults ? { startDefaults } : {}),
			});
		},
	};
}
