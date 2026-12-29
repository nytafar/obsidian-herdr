/**
 * Package entry: the turn model and the reducers that build it. No Obsidian,
 * no Node. See `./README.md` for what a package is here.
 *
 * The model's own names are exported flat, and the answer of a turn
 * (`answerEntries`, `answerMarkdown`: what read aloud reads). The two reducers each have a
 * `reduce`-shaped surface of their own, so each is a namespace: `claude` for
 * Claude's transcript lines (`claude.claudeParser`), `codex` for a Codex
 * thread's events (`codex.reduceEvent`).
 *
 * What feeds the Codex reducer is namespaced the same way: `codexWire`, the
 * App Server's messages with their parsers and the params Gjetr sends
 * (`codexWire.parseNotification` gives the events `codex.reduceEvent` takes,
 * `codexWire.parseTurnsPageResult` the turns `codex.reduceSnapshot` takes);
 * `codexWireContract`, the method names (`codexWireContract.CODEX_METHOD`)
 * and every field relied on; `codexVocabulary`, Codex's tool names and
 * permission modes (`codexVocabulary.CODEX_VOCABULARY`).
 */
export * from '../native/conversation';
export * from '../native/answer';
export * from '../native/backgroundJobs';
export * as claude from '../agents/claude/transcript';
export * as codex from '../codex/threadReducer';
export * as codexWire from '../codex/wire';
export * as codexWireContract from '../codex/wireContract';
export * as codexVocabulary from '../agents/codex/vocabulary';
