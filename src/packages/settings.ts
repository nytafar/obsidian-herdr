/**
 * Package entry: a session's model, effort and mode where the agent runs in a
 * multiplexer's terminal. No Obsidian, no Node. See `./README.md` for what a
 * package is here.
 *
 * `screenSettingsSender` changes them by driving the agent's own pickers on
 * its screen (`../native/screenSettings.ts`), over a `ScreenAccess` and a
 * prompt path passed in; `SessionStartReads` reads what a session runs with
 * before its transcript says. The pane gate, which a consumer's own prompts
 * must go through too, is in `./queue.ts`.
 */
export * from '../native/screenSettings';
export * from '../native/sessionStart';
export { claudePlace, NOT_MAIN, toMainView, type ClaudePlace } from '../agents/claude/mainView';
export { checkScreenKey, SCREEN_KEYS, type ScreenAccess, type ScreenKey } from '../native/screenAccess';
export { isCurrentModel, type SessionSettingsSender, type SettingChoice, type SettingQuestion } from '../native/sessionSettings';
