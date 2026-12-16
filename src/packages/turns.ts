/**
 * Package entry: the turn model and the reducers that build it. No Obsidian,
 * no Node. See `./README.md` for what a package is here.
 *
 * The model's own names are exported flat. The two reducers each have a
 * `reduce`-shaped surface of their own, so each is a namespace: `claude` for
 * Claude's transcript lines (`claude.claudeParser`), `codex` for a Codex
 * thread's events (`codex.reduceEvent`).
 */
export * from '../native/conversation';
export * as claude from '../agents/claude/transcript';
export * as codex from '../codex/threadReducer';
