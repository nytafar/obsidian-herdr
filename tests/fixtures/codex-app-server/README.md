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
- `lease/run.log`: S5, two clients racing versioned `doc.set` on one core.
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

The findings and decisions drawn from these are in the vault docs root,
`findings/codex-app-server.md`.
