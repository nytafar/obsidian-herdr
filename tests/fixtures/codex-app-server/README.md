# Codex App Server recordings (phase S of the 0.12.0 spec)

Recorded 2026-12-06 on Oma by `scripts/codex/run-isolated.sh scripts/codex/s-codex.mjs`
against Codex 0.172.0 (standalone) and 0.174.0 (system), App Server and TUI each
in a terminal of an isolated herdr-core 0.1.23, Responses stub on loopback in
the rig's own network namespace. No account; synthetic data only. Scratch paths
are rewritten to `/rig`, the home directory to `/home/user`.

- `<version>/messages.jsonl`: every App Server message in and out, one per line:
  `{ t, client, epoch, dir, msg }` (`dir` is `in`, `out` or `close`; `client`
  names the connection, a new one per reconnect).
- `<version>/results.json`: the facts per scenario; `run.log`: the run log.
- `lease/run.log`: S5, two clients racing versioned `doc.set` on one core (for the input lease of ADR-0022, unused since ADR-0023).
- `darwin-0.174.0/`: the same run on macOS (Mac host and client, Darwin arm64,
  Codex 0.174.0 from Homebrew, hc 0.1.23, Node 26), recorded 2026-12-07 with
  `node scripts/codex/s-codex.mjs --codex /opt/homebrew/bin/codex`. macOS has
  no network namespace, so the rig ran without one: own hc session, scratch
  XDG paths and HOME, and a scratch Codex home whose only provider is the stub.
  `network.log` samples, every 0.5 s, the internet sockets of the rig's Codex
  processes: Codex reached raw.githubusercontent.com (the TUI's announcement
  tip) and a chatgpt.com address (App Server remote control, which logged that
  it needs ChatGPT authentication) at start; every model request went to the
  stub. The host name is rewritten to `mac.local`, the LAN address to `<lan>`.

- `parity-<version>/`: the `parity` scenario (with `g1-reserve1-tui-after-first-turn`
  before it), recorded 2026-12-07 on Oma against 0.174.0 (`/usr/bin/codex`) and
  0.172.0 (the standalone release, `~/.codex/packages/standalone/releases/0.172.0-*`:
  `~/.local/bin/codex` had updated itself to 0.174.0). What the native view's
  model, effort and mode pickers and its context readout stand on, the same on
  both versions:
  - `model/list` answers the built-in catalogue even with the stub as the only
    provider: 11 models (14 with `includeHidden`), each with `isDefault`,
    `defaultReasoningEffort` and its own `supportedReasoningEfforts`.
  - `turn/start` overrides (`model`, `effort`, `approvalPolicy`, `sandboxPolicy`)
    stay for the next turn, `thread/read` and `thread/resume`; the server says
    so with `thread/settings/updated` before `turn/started`. Overrides on a
    `thread/resume` of a loaded thread are ignored.
  - The experimental `thread/settings/update` (the TUI's own call) changes them
    at once, answers `{}`, emits `thread/settings/updated`, and the attached
    TUI's footer and `/permissions` follow. It takes a model `model/list` does
    not list without complaint.
  - The TUI's `/permissions` presets (there is no `/approvals`), picked there:
    Ask for approval = `on-request`, reviewer `user`, profile `:workspace`
    (workspace-write); Approve for me = the same with reviewer `auto_review`;
    Read Only = `on-request`, `:read-only`; Full Access = `never`,
    `:danger-full-access`, after a confirmation.
  - `thread/tokenUsage/updated` after each turn: `last.totalTokens` is what the
    TUI's `/status` calls used ("18.5K used / 258K"), `modelContextWindow` the
    window. The `thread/resume` answer carries no usage.
  The stub now reports input usage of about a quarter of the request's length
  and records the model and reasoning each request asked for.

- `slash-<version>/`: the `slash` scenario (with `g1-reserve1-tui-after-first-turn`
  before it), recorded 2026-12-07 on Oma against 0.174.0 (`~/.local/bin/codex`)
  and 0.172.0 (the standalone release), what the native view's `/` menu stands
  on. The work folder is a git repo with a skill in `.agents/skills/rig-skill`,
  one in `.codex/skills/rig-codex-dir` and a user skill in the Codex home. The
  stub now records, with `stub.capture`, the input items after the last
  assistant message: the new turn as the model sees it. The same on both
  versions:
  - `skills/list {cwds:[work]}` answers `data: [{cwd, errors, skills}]`, one
    entry per cwd (no `cwds` answers the thread's cwd). Each skill has `name`,
    `description`, `path` (the absolute path of its `SKILL.md`), `scope`
    (`repo`, `user`, `system`), `enabled`, `pluginId`, and `interface` only when
    the skill has one (the system skills `imagegen` and the like). Six system
    skills come with every Codex home. Writing a skill emits `skills/changed`
    (no params) once, and the next `skills/list` already has it.
  - A `$rig-skill` in plain text and a `{type:"skill", name, path}` item send the
    model the same thing: the user text, then a second user message
    `<skill><name>…</name><path>…</path>` with the `SKILL.md` contents. Both
    together inject it once. A skill item alone sends an empty user message
    before it. A `{type:"mention"}` item with a skill's path injects nothing.
    The thread keeps the items as sent: `userMessage.content` holds the text and
    the skill item, in `item/started`, `item/completed` and `thread/read`.
    `.codex/skills` skills are listed but not offered to the model in its skill
    roots; `.agents/skills` and the Codex home's are.
  - `thread/compact/start` answers `{}` and runs a turn of its own:
    `turn/started`, `item/started` and `item/completed` of a `contextCompaction`
    item, `thread/tokenUsage/updated`, `turn/completed`. The model is sent a
    "CONTEXT CHECKPOINT COMPACTION" prompt; the TUI prints "Context compacted".
  - `review/start {threadId, target}` (`uncommittedChanges`, `custom`, …;
    `delivery` defaults to inline) answers `{turn, reviewThreadId}` with the
    thread's own id and an `inProgress` turn. There is no `turn/started` for
    that turn: `item/*` of `enteredReviewMode` (`review`: "current changes" or
    the instructions) come under its id, then a `turn/started` of a second turn
    whose `rootTurnId` is the first, a `userMessage` with the review prompt and
    an `exitedReviewMode` whose `review` is the model's answer, all still under
    the first turn's id, then `turn/completed` of the first turn only.
    `thread/read` keeps the inner turn as `interrupted` with the prompt and the
    outer one with the review items. The TUI prints ">> Code review started:
    current changes <<" and "<< Code review finished >>".

The findings and decisions drawn from these are in the vault docs root,
`findings/codex-app-server.md`.

- `pickers-<version>/`: the `pickers` scenario alone, recorded 2026-12-07 on Oma
  against 0.174.0 (`~/.local/bin/codex`) and 0.172.0 (the standalone release),
  what the session bar's pickers stand on before the first message. Each case
  on a fresh App Server with no thread, its config written before it started.
  The same on both versions:
  - `model/list`'s `isDefault` (`gpt-6.2-sol`) is the thread's model only when
    the config names none: with `model = "mock-model"` (unlisted) or
    `model = "gpt-6.1-terra"` in the config, `thread/start` answers that model.
  - `config/read {cwd}` answers `{config, origins}` (no layers unless asked)
    with the user's `model`, `model_reasoning_effort`, `approval_policy`,
    `approvals_reviewer`, `sandbox_mode`, `default_permissions` and `projects`
    (trust per folder), each null where the config is silent. It needs no
    thread, and `thread/start` with no overrides answers what it says.
  - Effort: `thread/start` answers the config's `model_reasoning_effort`, else
    null; a null effort runs the model's `defaultReasoningEffort` (the stub saw
    `low` for `gpt-6.2-sol`).
  - Mode with nothing in the config: `on-request`, reviewer `user`, and
    `workspaceWrite` (`:workspace`) in a trusted folder, `readOnly`
    (`:read-only`) in one the config does not trust.
  - `thread/settings/update` right after `thread/start` and before
    `turn/start` answers `{}`, emits `thread/settings/updated` before
    `turn/started`, and the first turn runs with it (model, effort; `ultra`
    reaches the model as `xhigh`); a TUI started on the thread afterwards
    shows the pick in its footer. It takes an unknown effort (`bogus`)
    without complaint; an unknown thread is `-32600 thread not found`.
  - `thread/start` takes `model`, `approvalPolicy`, `approvalsReviewer` and
    `permissions` itself, and an effort only as a config override
    (`config: {model_reasoning_effort}`); its answer carries them, with no
    `thread/settings/updated`.
- `delegation-0.174.0/item-completed.json`: one `item/completed` notification's params, taken from
  gjetr-live's `fixtures/codex-0.174/s4-mediated.jsonl` (a voice call handing a thread its prompt,
  recorded on 0.174): the user message Codex's realtime delegation wraps the spoken words in.
