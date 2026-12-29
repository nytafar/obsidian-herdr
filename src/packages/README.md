# Packages

The layers of this plugin that run outside Obsidian too: in a Node server that
parses transcripts and runs the prompt queue with this code, or in a plain web
page. A package here is a boundary, an entry point and a lint rule, nothing
more. There are no npm workspaces and nothing is published; the files stay
where they were, the plugin imports them as before, and `main.js` is unchanged.

| Entry | What it gives |
|---|---|
| `turns.ts` | The turn model (`native/conversation.ts`), the answer of a turn read aloud reads (`native/answer.ts`), the reducers as `claude` and `codex`, and what feeds the Codex one: its wire parsers as `codexWire`, the wire contract (method names) as `codexWireContract`, its vocabulary as `codexVocabulary` |
| `transcripts.ts` | A transcript read through hc, newest lines first, with its cache |
| `transcripts-node.ts` | A transcript read from this machine's disk, tail first. **Node only** |
| `hc.ts` | The hc client: frames, connection, client, streams |
| `queue.ts` | The prompt queue, with its `QueueStore` seam |
| `session.ts` | Source and parser joined into a conversation that pages; the session model |
| `settings.ts` | A session's model, effort and mode in a terminal: the driver of Claude's own pickers (`screenSettingsSender`), over a screen and a prompt path passed in, and what a session runs with before its transcript says (`SessionStartReads`) |
| `commands.ts` | What a `/` may offer: Claude's commands and skills read from its machine's files through hc, Codex's from its App Server, matching what is typed, and what a Codex prompt that names a skill is sent as. `codexDollarCatalog` lists skills after a `$` and commands after a `/`, as Codex does |
| `voice.ts` | Claude Code dictation through hc (`claudeVoiceBackend`, `claudeVoiceLacks`), the backend contract and the PCM helpers, for a server that records for a device |

Rules, held by `eslint.config.mts` and `tests/packages.test.ts`:

- Nothing an entry pulls in at run time imports `obsidian`, `electron` or a
  Node built-in, and none of it uses Obsidian's DOM helpers.
- Node is reached only through `src/nodeOnDemand.ts`, on first use, from the
  host that was installed. `transcripts-node.ts` installs plain Node
  (`nodeHost.ts`) as its first import; outside it, install one with
  `useNodeHost` before calling anything that needs Node.
- Timers come from `src/hostTimers.ts`, the global ones unless a host
  installed others.

A consumer bundles the entries it needs in **one** build, so the installed
hosts (`nodeOnDemand`, `hostTimers`) are shared between them, and takes the
types from `tsc -p tsconfig.packages.json`.
