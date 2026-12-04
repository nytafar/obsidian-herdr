/**
 * herdr's pane wire, for `multiplexerControls` (`../native/agentControls.ts`):
 * the prompt over `agent.prompt` (`../native/promptSender.ts`), keys over
 * `agent.send_keys`, the screen over `pane.read` and the agent's status from
 * `pane.get` (`../native/screenAccess.ts`). No Node import at load.
 */

import type { PaneWire } from '../native/agentControls';
import { clientKeySender, clientPromptSender, type PromptClient } from '../native/promptSender';
import { herdrAgentStatus, herdrScreenAccess } from '../native/screenAccess';

export const HERDR_WIRE: PaneWire = Object.freeze({
	prompt: (client: () => PromptClient | null) => clientPromptSender(client),
	keys: clientKeySender,
	screen: herdrScreenAccess,
	status: herdrAgentStatus,
});
