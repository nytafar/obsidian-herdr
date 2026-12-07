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

The findings and decisions drawn from these are in the vault docs root,
`findings/codex-app-server.md`.
