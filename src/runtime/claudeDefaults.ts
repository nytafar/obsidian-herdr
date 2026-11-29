/**
 * Claude's user settings read on the machine a runtime's agents run on, for
 * what a session starts with before its transcript says
 * (`../agents/claude/startInfo.ts`, `claudeUserDefaults`): the effort default
 * per model, and the model the `claude` kind starts.
 *
 * - **herdr-core:** the core's own `machine.exec` and `file.read`, as the
 *   session hook installer reads the same file (`../sessionHook/installer.ts`):
 *   `$CLAUDE_CONFIG_DIR/settings.json` as hc terminals inherit it, else
 *   `~/.claude/settings.json`. Local and SSH runtimes alike.
 * - **Local herdr and the `claude` kind:** this machine's file, through Node's
 *   `fs` on first use (`../nodeOnDemand.ts`), with Obsidian's own
 *   `CLAUDE_CONFIG_DIR`.
 *
 * Read afresh every time: the user may change a default between sessions.
 * A file that cannot be read says nothing; it never fails a view.
 */

import { claudeUserDefaults } from '../agents/claude/startInfo';
import type { SessionInfo } from '../native/conversation';
import { nodeFsPromises, nodeOs, nodePath } from '../nodeOnDemand';
import { claudePathsFor, hcHookMachine, type HcRequest } from '../sessionHook/installer';

/** What a session's start values take from Claude's user settings, for the model the screen named (or none). */
export type StartDefaults = (model: SessionInfo['model'] | null) => Promise<SessionInfo | null>;

/** This machine's Claude user settings. */
export function localClaudeDefaults(): StartDefaults {
	return async (model) => {
		const path = nodePath();
		const dir = process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(nodeOs().homedir(), '.claude');
		let text: string | null = null;
		try {
			text = await nodeFsPromises().readFile(path.join(dir, 'settings.json'), 'utf8');
		} catch {
			text = null;
		}
		return claudeUserDefaults(text, model);
	};
}

/** The Claude user settings on the machine a herdr-core connection reaches. */
export function hcClaudeDefaults(request: HcRequest): StartDefaults {
	const machine = hcHookMachine(request);
	return async (model) => {
		try {
			const env = await machine.environment();
			const paths = claudePathsFor(env.home, env.claudeConfigDir);
			return claudeUserDefaults(await machine.read(paths.settingsPath), model);
		} catch {
			return null;
		}
	};
}
