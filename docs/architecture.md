# How the plugin talks to herdr

Two seams, both read from herdr's own CLI and never from its internals.

## Workspace state and actions: the JSON API

herdr's Unix socket serves newline-delimited JSON, one request per connection.
Every call opens its own connection; only `events.subscribe` holds one open, and
it reconnects with backoff when the server restarts. On the connected edge the
plugin loads `session.snapshot` (workspaces, panes, agent names) and then keeps
the picture current from events. Reads: `ping`, `workspace.list`, `pane.list`,
`tab.list`, `agent.list`, `session.snapshot`, `events.subscribe`. Writes only on
your action: `pane.focus`, `tab.create`, `pane.split`, `agent.start`,
`agent.prompt`, `agent.send_keys`. The last takes `{target, keys}` and nothing
else, checked against the schema the installed 0.8.2 prints (`herdr api schema
--json`, protocol 20), where both fields are required. The generated types
(`src/herdr/types.gen.ts`) are read from herdr 0.9.5's schema; none of these
methods changed between 0.8.2 and 0.9.5.

Everything is filtered to one workspace on the plugin side. The list reacts to
agent status transitions, never to the raw `pane.updated` stream, which is about
ten events per second across a busy session; the scope collapses it to the
handful of changes a row can show.

### What the event stream does not say

Measured on 2026-09-15 against herdr 0.8.2, protocol 20, on scratch panes of
their own.

- **A status change has no event a workspace can subscribe to.** A whole turn
  (idle → working → done → idle) on a scoped pane produced three
  `pane.agent_status_changed` events and not one `pane.updated`. `pane.updated`
  fires on a `PaneInfo` revision bump, and a status change alone is not one, so
  the `agent_status` the stream carries stays at whatever it was when a
  renderable field last moved: the pane sat at `working`, revision 3, in every
  event while `pane.list` answered `done` and then `idle`. The same on a pane
  that had never been moved, and the same with a `terminal session observe`
  client attached. `pane.agent_status_changed` is subscribed **per pane id** —
  `*`, `""` and `w2:*` all come back `pane_not_found`, and one id that no longer
  exists fails the whole `events.subscribe` — so the plugin's single stream
  cannot cover a workspace with it. Hence the one poll in the plugin: the scope
  re-reads `pane.list` for the scoped workspace every two seconds
  (`PANE_REFRESH_MS` in `src/main.ts`, `WorkspaceScope.refresh`), 4.6 KB against
  56 KB for `session.snapshot` here and about 11 ms. Nothing downstream learns
  that it is a poll — the scope still diffs, so a refresh that finds nothing
  emits nothing and the rule above holds.
- **A freshly opened stream replays the inventory**, `pane.created` and
  `pane.updated` for every pane herdr holds, at its stored revision, before any
  live event. That replay is how the stale `agent_status` above was read back.
- **The replay is per event type, not one timeline, and it outlives the pane.**
  194 events over 8.5 s in one measurement, at about ten a second, then
  silence — which is also where the "about ten events per second" above comes
  from. Within a pane, its `pane.created` and all four of its
  `pane.agent_detected` events arrived before any of its ten `pane.updated`
  frames, which is not the order they happened in. And a pane whose tab had
  been closed while its agent was running, for which `pane.get` now answers
  `pane_not_found`, was still replayed as `pane.created`, an agent detection
  and `pane.updated` frames carrying `agent: "claude"`, with no `pane.closed`,
  no `pane.exited` and no release anywhere in the stream. So a row raised from
  a `pane.updated` frame can be a corpse that no later event will ever take
  down: membership in the scoped list comes from `session.snapshot`, from the
  poll above and from transitions, and `pane.updated` only refreshes a pane the
  list already holds (`WorkspaceScope.upsert`).
- **A replayed transition raises corpses too, and whether one ever comes down
  is luck.** Measured again on 2026-09-15 on workspace `w2`: opening a stream
  replayed `pane.moved` for `w2:pK` — the whole `PaneInfo`, `agent: "claude"`,
  `agent_status: "idle"`, an `agent_session` — for a pane `pane.list` does not
  carry and whose tab had been closed. `pane.moved` and `pane.created` are
  transitions, so the scope admitted it, exactly as a live move should. What
  took it down again, half a second later, was the replayed `tab.closed` for its
  old tab happening to arrive after it; in the same capture another pane's
  `tab.closed` arrived *before* its frames, and that one would have stayed on
  screen for good. That is the ghost row of issue #90: a pane herdr does not
  have, shown as working, that nothing on the stream will ever remove.
  So `pane.list` decides who is in the list, not only what they are doing: a row
  the answer has stopped carrying is taken down after **two consecutive**
  answers without it (`POLL_MISSES_BEFORE_REMOVAL`, `WorkspaceScope.reap`),
  counted only for rows that were already there when the question went out —
  a pane admitted while the answer was in flight is missing from it through no
  fault of its own. It leaves as an ordinary `removed` transition, so nothing
  downstream learns that a poll was involved. Verified against the live session:
  a corpse raised from a replayed `pane.moved` survived one answer and was gone
  on the second, about four seconds.
- **Closing a tab announces the tab, not its panes**: `tab.closed` and no
  `pane.closed` for what was in it. Closing a pane does emit `pane.closed`.
  Nor is the agent in such a pane released: no `pane.agent_detected` with
  `released` follows, and `pane.list` simply stops carrying the pane. The scope
  therefore drops a tab's panes on `tab.closed` itself, which is the only
  notice it gets.
- **An agent that stops on its own *is* announced as a release, whatever
  stopped it.** Both `/exit` inside Claude and `kill -9` of the `claude`
  process produced `pane.agent_detected` with `released: true`,
  `final_status: "idle"` and `agent: "claude"` — the kind, not null — followed
  by a status change to `unknown`; `pane.updated` frames for the pane then stop
  carrying the `agent` field, and `pane.get` and `agent.list` drop the agent at
  once. The order of the release and the first agentless frame differs by
  cause: `/exit` released first, the kill sent the frame first. So a listener
  must take either order, and must read `released`, not `agent === null`.
- **There is no `agent.stop`.** The CLI has no such subcommand and the schema
  no such method; terminating an agent is `pane.close` on its pane. For a pane
  id herdr does not have, that answers
  `{"code":"pane_not_found","message":"pane w2:pZZ not found"}`, while
  `agent.get` and `agent.focus` for a pane whose agent has been released answer
  `agent_not_found`. The plugin treats `pane_not_found` from a close as the
  outcome asked for, not as a failure, and takes the row with it.

### What `pane move` emits

A pane id carries its workspace, so moving a pane across workspaces renames it:
`w1:pF` became `w2:pK`. herdr emits one `pane.moved` holding the whole new
`PaneInfo` — `agent_status` current, `agent_session` unchanged — plus
`previous_pane_id`, `previous_tab_id`, `previous_workspace_id`, and
`created_tab` / `closed_tab_id` when the move made or emptied a tab, followed by
`pane.focused`, `tab.created` and `tab.closed`. To the scope that is one pane
leaving under its old id and another arriving under the new one, which is why
`ingest` forgets `previous_pane_id` before it upserts. A view pointed at the old
id is pointed at a pane that no longer exists; there is no rename to follow.

### Versions and protocol

Measured on 2026-11-05: `herdr api schema --json` on 0.9.0, 0.9.1, 0.9.3 and
0.9.5 (and the 2026-10-14 preview, which reports `0.9.4-preview`) all print
**protocol 22**, schema version 1, yet the schemas differ: 0.9.2 removed
`pane.graphics.info|set|clear` and added `pane.clear`, `pane.link.resolve`,
`server.ssh_agent.register` and a few optional fields (`PaneInfo.restore_error`,
`AgentInfo.completion_seq`, `resume_argv`, `ServerCapabilities.ssh_agent_registration`).
0.9.4 was not run. 0.8.x is protocol 20. So the protocol number cannot tell
the 0.9 releases apart, and the client keeps the `version` string of the last
`ping` next to the protocol it compares (`HerdrClient.serverInfo`). A feature
that needs a newer build gates on `HerdrClient.supportsVersion("0.9.2")`
(`src/herdr/version.ts`); only the numeric core is compared, so a preview
counts as the release it names, and an unknown version gates off. A protocol
mismatch still only warns.

**Agent kinds per release.** `agent.start`'s `kind` is checked against a
fixed list, the `--kind` possible values of `herdr agent start --help`. Read
from the release binaries on 2026-11-06: 0.8.2 accepts pi, claude, codex,
gemini, cursor, devin, agy, cline, omp, mastracode, opencode, copilot, kimi,
kiro, droid, amp, grok, hermes, kilo, qodercli, qwen and maki; 0.9.0 adds
`muse`; 0.9.1 adds `letta`; 0.9.5 is the same as 0.9.1. The agent catalog
(`src/agents/catalog.ts`, issue #125) records the release a kind arrived in
and leaves it out of a herdr runtime's + menu on an older or unknown server
version. The version is the one the connection's first `ping` answered, and
the plugin publishes a connection before that ping returns, so the catalog's
probe waits for it (`src/agents/catalogs.ts`); herdr-core's client likewise
refuses every request until its `hello`. herdr calls the kind its "canonical executable": `agent.start` runs
that program in the pane and passes `args` after it, so herdr cannot start a
user's own wrapper; herdr-core's `terminal.run` can.

The catalog's probe (`src/agents/probe.ts`) does not count a version-manager
shim for a tool that is not active where agents start. Measured on this Linux
machine 2026-11-06: the file-only probe found 16 of 24 programs, most of them
in `~/.local/share/mise/shims/` (106 executable stubs, each a symlink to
`/usr/bin/mise`), and `mise which kimi` (likewise qwen, muse, devin, agy, omp,
kilo, cursor-agent, amp, opencode) answered `mise ERROR kimi is a mise bin
however it is not currently active` with exit 1. Activeness depends on the
working directory, so a shim (a path in `…/mise/shims/` or resolving to
`mise`, or in `~/.asdf/shims/`) is asked `mise which <name>` / `asdf which
<name>` from the runtime's vault root (local vault path, `remoteVaultPath` on
SSH and herdr-core `machine.exec`, where the script takes it as `$1`). Exit 0
counts; any other answer does not; a manager that is missing, cannot run or
times out leaves the file counted. With that, the same machine reports claude,
codex and pi from `~/hvelv`, locally and through the remote script.

The 0.9.5 pong, verbatim from the running server:
`{"type":"pong","version":"0.9.5","protocol":22,"capabilities":{"live_handoff":true,"detached_server_daemon":true,"endpoint_protocol_generation":1,"surface_interest":true,"health_check":true,"ssh_agent_registration":true}}`.

An unknown method comes back two ways on 0.9.5, and both count as unsupported
(`HerdrError.isUnsupportedMethod`): a name herdr never had fails
deserialisation as `invalid_request` with "unknown variant `x`, expected one
of …", while a removed one answers `{"code":"unknown_method","message":"unknown
method: pane.graphics.info"}`.

### When the stream loses events

herdr 0.9.2 and later keep the last 512 events per server (`EventHub::MAX_EVENTS`
in `src/api/event_hub.rs`, source at `ee5bfb5`). A subscriber whose position has
fallen out of that window no longer skips silently: the server writes one error
response carrying the `events.subscribe` request's id and closes the
connection (`src/api/server.rs`, the subscription loop):

`{"id":"<subscribe id>","error":{"code":"events_lost","message":"event subscription fell behind retained history; resubscribe and resync with session.snapshot"}}`

The same path carries `server_unavailable` ("event history is unavailable").
The message string is in the installed 0.9.5 binary and absent from 0.9.1;
the error itself was not provoked against the live server, because that takes
a burst of more than 512 events while the reader stalls. The client treats any
error line on an acknowledged stream as the end of it. For `events_lost` it
emits `eventsLost`, reports the disconnect without an error and resubscribes
at once instead of after backoff; the new subscription's `connected` edge is
where the connection re-primes from `session.snapshot`, as after any reconnect,
so the scope never carries on with the gap. Other codes are reported as errors
and reconnect with the usual backoff. Up to 0.9.1 a lagging reader just missed
events, which the two-second `pane.list` poll above papers over.

## Pane terminals: the session bridge

A terminal tab spawns `herdr terminal session control|observe <pane> --cols N
--rows M` as a child process and speaks newline-delimited JSON on its pipes:
frames out (`terminal.frame`, base64 ANSI), input, resize and scroll in. Not a
PTY, and not the API socket. Remote terminals run the same command through
`ssh -T`.

Three facts about that seam, measured against herdr 0.8.0, shape what the plugin
can do:

- **Frames are cell repaints.** herdr sends cursor moves and attribute changes,
  never line scrolls, so the terminal in Obsidian holds one screen and history
  stays in herdr. Scrolling therefore goes to herdr as `terminal.scroll` with
  the cell under the pointer, and herdr decides whether that scrolls the
  viewport or becomes a mouse report for an application that asked for one.
- **Modes are not relayed.** Whether an application enabled mouse reporting or
  a keyboard protocol is known to herdr but not sent to session clients. That is
  why shift+enter uses the legacy `ESC CR` encoding and why clicks are not yet
  forwarded.
- **Input bytes reach the PTY raw**, so what the plugin encodes is what the agent
  sees.

## Renderers

The terminal view depends on one small renderer interface. Two implementations
ship: ghostty-web (libghostty's VT in WebAssembly, canvas output) and xterm.js.
ghostty-web is the default; its WebAssembly memory is shared and only grows, so
hidden tabs are torn down after thirty seconds to cap it. The benchmark that
compares them is `scripts/bench-renderers.mjs`.

What a settings change does to an open terminal is a table, not a call path:
`TERMINAL_SETTING_EFFECTS` in `src/views/paneTerminal.ts` maps each setting to
one named effect — `theme`, `cursor`, `engine`, `view`, `title`, `next-mount` —
and the plugin calls one entry point per terminal leaf with the setting that
moved. Theme and cursor refresh the renderer, in place when the engine can and
by remount otherwise; the session is preserved either way, so a palette change
can never reclaim a pane another controller took over. `view` is the vault's
default view (#104), which reaches only a tab that is following it into a view
it is not already showing, and swaps that tab's surface without touching the
lifecycle. Only an engine change restarts the bridge. A hidden leaf holds every effect the renderer would show
until it is revealed, except the title, whose tab header is on screen anyway.

## Runtimes and the kind seam

Since ADR-0004 the plugin connects to one **runtime** of a registry at a time
(`src/runtimes.ts`): a kind (`herdr`, `herdr-core`, `claude`) on a target
(`local`, `ssh`; `claude` is `local` only), with a stable id. The id is what everything downstream keys on: the
connection's endpoint carries the runtime snapshot under it, terminal tabs
persist it as `endpointId`, and `pinnedPanes` is keyed by it. The local herdr
is `local` and a migrated remote keeps `ssh:<host>:<socket>`; a runtime added
later gets a generated `rt-…` id that never follows an edit. Loading never
erases a stored runtime (`migrateRuntimes`): an entry with an id and a kind or
target this build does not know is kept aside, never shown or connected, and
written back after the known ones by every save; a legacy `remote` block
beside the registry (an older build writes it again after a downgrade) is
imported as an extra, inactive runtime unless its `ssh:` id is already listed.

Everything that differs by kind sits behind `RuntimeKindAdapter`
(`src/runtime/kind.ts`): the connection driver the coordinator runs (discovery,
transport, client, scope, and how the scope is primed and fed), the terminal
tab's argv and bridge, the folder and row actions, the native view's prompt and
key senders and its session inputs (`native`, below), the tab-label source,
the settings status lines, and the capabilities the UI reads to leave out what
a kind cannot do. The herdr kind
(`src/runtime/herdrKind.ts`) is the two seams above; the herdr-core kind
(`src/runtime/herdrCoreKind.ts`) is the next section, and the `claude` kind
(`src/runtime/claudeKind.ts`) has a section of its own after the herdr-core
ones.

A terminal tab is spawned from its pinned runtime, not from whatever is
active, so each kind finds its own local binary: the runtime's override with
a leading `~` expanded (the bridge spawns without a shell), else what that
kind's own last discovery of that runtime found, else a discovery run when
the tab starts (`resolveCommand` on the herdr bridge, an argv thunk on the hc
session). The active connection's discovery is never borrowed: it may be the
other kind's binary, or none at all for an SSH runtime. Over SSH each kind
wraps its remote command in `sh -c`, so a fish or nu login shell parses it
the same way: a binary the runtime names is used as given, a leading `~/`
being the remote `$HOME`, and an empty one is searched for on the remote
host. herdr's search (`remoteHerdrCommand`, `src/herdr/ssh.ts`) is `command
-v herdr`, then `/opt/homebrew/bin`, `/usr/local/bin` and `~/.local/bin`, the
local search's directories in its order, because non-interactive SSH rarely
has the login PATH (`~/.local/bin` is not on it on `xl`); nothing found exits
127 with a message on stderr. The bridge's own arguments follow the script as
its positional parameters, so the NDJSON seam is unchanged. A stored SSH
herdr binary equal to the old default `~/.local/bin/herdr` loads as empty.

What the coordinator, the sessions and the views hold is the shared slice:
`ConnectionClient` (ping, request, the `connected`/`disconnected` edges,
dispose) and `ConnectionScope` (the rows, `get`, `list`, the four scope
events, `forget`, `refresh`, the taken names), both in `src/connection.ts`.
What only herdr has stays behind its driver: `session.snapshot` priming and the
coalesced `agent.list` refresh live in `src/herdr/connect.ts`, the `pane.list`
lookup is the herdr scope's own, and so is herdr's session watcher (next
paragraph). Pins follow `capabilities.sharedPins`: herdr's stay in the plugin's
`pinnedPanes`, herdr-core's are the runtime's own `herdr.pinned` label.

The native view's inputs are kind-neutral (ADR-0006). A kind with a native
view sets `capabilities.nativeView` and supplies `RuntimeKindAdapter.native`, a
`NativeSessionAdapter` with three calls:

- `transcriptAccess(endpoint)`: `local` (this machine's files), `rpc` (over the
  runtime's own connection) or null (out of reach). The view is offered on
  capability plus access, not on the target: null on an `ssh` target reads
  "local panes only", as herdr over SSH always has, and `rpc` on one would be
  offered.
- `watcher(connection)`: a `SessionWatcher` over one live connection
  (`src/native/sessionWatcher.ts`). Its snapshot of a pane is cwd, agent
  session, an optional transcript path, status and an optional block kind
  (`trust`, `permission`, `question`, `auth`); it pushes a pane's session on
  every report (the model deduplicates by value and re-reads the snapshot only
  when the session or its path moved), status transitions with their block
  kind, and scope membership.
- `transcripts(endpoint, connection)`: the `TranscriptSource` for that
  endpoint, given the published connection when it is that endpoint's. A
  `local` source needs no connection; the same object is returned for as long
  as it stays usable, because a model reopens its tail whenever its source
  changes.

herdr's watcher is `src/herdr/sessionWatcher.ts`: cwd and status from the
scope, `agent_session` from the raw `PaneInfo`, and rotation read off
`pane.updated` one microtask after the client's dispatch, so the scope has
ingested the update first. It reports no block kind, and the waiting card
guesses the block from the transcript. On a local herdr it works out the
transcript path of a Claude pane from the pane's Claude process (next
section), and of no other agent's pane: a path the runtime reports wins over
the format's, and this one is a Claude transcript's. Until that is known, over
SSH, and for any other agent, the model asks the agent's format for the path,
which for Claude is cwd and session under `~/.claude`. A session whose
`agent_session.agent` is not the pane's agent is not followed: the watcher
reports no session for the pane (Codex's shared daemon writes its thread id
onto the pane that started it, which may run Claude now; finding
`agent-codex` §2). herdr-core's watcher and
sources are in "herdr-core: the native view" below.

### The agent seam: formats and session bindings (issue #137, ADR-0010)

What a pane's session *means* is the agent's, not the runtime's. The
snapshot names the pane's agent (`PaneSnapshot.agent`: herdr's
`PaneInfo.agent`; `claude` for an hc terminal whose Claude hook label was
accepted, and on the `claude` kind; absent reads as the catalog's default
agent), and the session model reads the session with that agent's
`AgentFormat` (`src/agents/format.ts`). A format supplies the parser into
the neutral model (`src/native/conversation.ts`), the transcript path when
the runtime names none, images, the call a block is about, background
reports, the plan file, tool names, the `/` catalogue and session info.
Claude Code's is `src/agents/claude/`. Above the seam nothing imports it.

The native view is offered for a pane only when a format exists for its
agent **and** the runtime's session binding for that agent is `trusted`
(`AGENT_SESSIONS` in `src/runtime/kind.ts`: herdr `{claude: trusted, codex:
hint}`, herdr-core and the `claude` kind `{claude: trusted}`, anything
unlisted `absent`), on a runtime whose transcripts this machine can reach
(`transcriptAccess`, above). herdr's and herdr-core's watchers word a
refusal through `nativeAgentReason` (`src/native/agentSupport.ts`). The
catalog's `native` flag is `offersNativeView` for the runtime's kind and the
runtime's reach (`nativeAdapterFor`, which the plugin answers as
`nativeReachable` for the + menu and the settings), so all three agree:
Claude on herdr over SSH has no native view in any of them. A runtime that
knows session info sooner than the transcript puts it in
`PaneSnapshot.sessionInfo`; the model lays it over the format's reading per
field.

Two cases are kept apart wherever a format is picked: an agent the runtime
does not name is the catalog's default agent (Claude), and an agent without
a format gets nothing (no `/` list, no name on a waiting card, every call
`other`). The `/` catalogue the runtime reads (`NativeSessionAdapter
.commandCatalog`) is asked per agent: herdr's pane-Claude reader and
herdr-core's `machine.exec` reader are Claude's directory layout and answer
only for Claude; any other agent gets its own format's list (this machine's
on a local runtime, its built-ins on herdr-core over SSH). What a tool call is
shown as is looked up in the session's own format's tool table, not across
the registry.

### A pane's Claude process: config dir and real cwd (issue #132)

Claude files a session under its configuration folder (`CLAUDE_CONFIG_DIR`,
else `~/.claude`) and the real cwd: a session started in a symlinked folder is
filed under the link's target (measured 2026-11-06, the `claude` kind's table
below). What herdr 0.9.5 gives towards that, verified 2026-11-06 against the
running server and the herdr source (`herdrdev/herdr` master):

- **No transcript path.** The Claude hook (integration v10, installed here)
  sends `agent_session_path` (the hook's `transcript_path`) with every
  `pane.report_agent_session`, and herdr drops it: `session_ref_from_report`
  (`src/agent_resume.rs`) keeps a path only for `pi` and `omp`, and every
  other agent's `agent_session` is `{"kind":"id","value":<uuid>}`. All 36
  `agent_session` values in `pane list` on this machine were `kind: "id"`.
  `AgentSessionInfo.kind` can be `"path"`, but not for Claude.
- **The pane's `cwd` is the shell's report.** `Pane::cwd` (`src/pane.rs`)
  returns the cwd the shell last reported in its prompt (an OSC sequence) when
  there is one, and only otherwise the shell process's cwd read from the OS.
  A shell reports its logical `$PWD`, so a pane started in a link can report
  the link. `foreground_cwd` (`Pane::foreground_cwd`) is the foreground
  group leader's cwd read from the OS. Read from the source, not measured in
  a symlinked pane: no pane here sits in a link, and none was made.
- **The pid and a resolved cwd, from `pane.process_info`** (present in 0.9.1
  and 0.9.5): `{shell_pid, foreground_process_group_id, tty?,
  foreground_processes: [{pid, name, argv, argv0?, cmdline, cwd}]}`. For a
  Claude pane the list holds `claude` (name `claude`, pid equal to the
  foreground group id) and its MCP servers. The process `cwd` is read from the
  OS (`/proc/<pid>/cwd` on Linux), which is the resolved path.
- **No environment.** Neither `pane.get`, `pane.list` nor `pane.process_info`
  carries one. On Linux `/proc/<pid>/environ` of the same user's Claude is
  readable (59 variables for pane `w1:p1A`'s Claude, `HERDR_PANE_ID` among
  them). No Claude on this machine had `CLAUDE_CONFIG_DIR` set when measured.

So for a local herdr (`src/herdr/paneClaude.ts`): `pane.process_info`, the
process called `claude` (by name or program file name; else the foreground
group's leader), its `cwd` as the real cwd, and its `CLAUDE_CONFIG_DIR` from
`/proc/<pid>/environ` (Linux) or `ps -wwE -o command= -p <pid>` (macOS, parsed
for the last `CLAUDE_CONFIG_DIR=` assignment, up to the next `NAME=`); a
relative value is taken from Claude's cwd. No process: the pane's `cwd`
through `realpath` here. No environment read: `~/.claude`. An
answer is kept per pane and agent session, 30 s when the environment was read
and 2 s when anything fell back, and refreshed on that pane's updates only
while a session model follows it. The watcher pushes the path as soon as it is
known, and every later `pane.updated` carries it, so the model's dedupe holds.
The `/` list's user scope and plugins come from the same configuration folder.

**herdr over SSH is unchanged:** its panes have no transcript adapter and stay
terminals (ADR-0002), and nothing here reads a remote process. Its prompt box
is not offered either, so the `/` list question does not arise.

Session models are keyed by runtime id and pane id (`SessionModelRegistry`).
Each model asks for its own runtime's watcher and source on every connection
change and never for the published runtime's on its behalf, so one pane id on
two runtimes is two models. While another runtime is active a model holds no
watcher: it keeps its turns, reports `connected: false` and status `unknown`
(which disables the prompt box), and its tab's status line says the runtime is
not connected. A `local` tail keeps following meanwhile; one whose source went
with the connection is closed and read again whole when the runtime is back.
The native surface and the table of contents compare the runtime as well as
the pane.

The local tail (`LocalTranscriptSource`) reads from a byte offset in pieces of
1 MB, and treats anything but growth as another file: a new inode, a size below
its offset, or a first kilobyte that differs from what it read. Any of them
restarts it at the beginning, and its next batch carries `restart`, on which
the model drops the turns it held. A `rename` event rebuilds the `fs.watch`:
measured 2026-11-05 on Linux (`tests/transcriptSource.test.ts`), a watch on a
file that is renamed over hears nothing of the replacement afterwards, and
only the 2 s poll would have found it.

## herdr-core: the framed `hc connect` seam

ADR-0005 records the seam; the API reference it rests on is the finding
`herdr-core-api` in the docs root (`findings/herdr-core-api.md`). The facts the
code relies on, and what was measured building it against `hc` 0.1.18 on this
machine and 0.1.17 on `asher` on 2026-11-05:

- **Transport.** A child process with plain pipes on both targets:
  `hc connect` locally (the binary is searched for like herdr's, by the name
  `hc`), `ssh -T -o BatchMode=yes -o ConnectTimeout=10 -o
  ServerAliveInterval=15 -o ServerAliveCountMax=4 <host> sh -c '…'` remotely,
  where the script is the runtime's binary or herdr-core's own lookup (`hc` or
  `herdr-core` on the PATH, then `~/.local/bin/herdr-core`), as the core dials
  machines itself. Measured: asher's non-interactive SSH PATH has no `hc`, so
  the fallback is what finds it. `hc connect` starts the core if none runs.
- **Framed mode** (`src/hc/frames.ts`, `src/hc/connection.ts`). `hello
  {generation: 1, framed: true}` goes as one plain line; its reply is the last
  plain line and the decoder switches to frames inside the same chunk. Frames
  are `[channel u32 LE][kind u8][len u32 LE][payload]`, at most 16 MiB; channel
  0 is JSON-RPC, concurrent. `unsupported_generation` is retried without a
  generation and, like any generation other than 1, reported as a mismatch
  (a notice and a status line), never refused.
- **Calls behind the `hello`.** Framed calls written right after the `hello`
  line, before its reply, are honoured: the core reads the line, answers it
  and reads the rest as frames. Measured 2026-12-03 with the `hello` line and
  three framed calls (`server.status`, `doc.get herdr-app`, `server.status`)
  in one write, and again with the frames in a second write: all three
  answered, in order, right behind the plain reply, on hc 0.1.21 (`oma`,
  local) and 0.1.22 (`pakkesel`, Windows 11 over SSH, three runs). A refused
  `hello` (`generation: 2`, measured on 0.1.21) leaves the core in plain mode
  and the frames unanswered, so a connection with calls behind a refused line
  is dropped and dialled again with `hello` alone (`HcPipelineRefused`),
  which then asks again without a generation and warns, as before. The
  runtime's client sends `events.subscribe` and the prime's `doc.get
  herdr-app` this way (`HcClient` `subscribeEagerly`, `primeRequests`), so
  connect costs one round trip after the transport is up instead of three;
  the prime on the `connected` edge takes the `doc.get` answer, and an answer
  nobody took then is dropped rather than served stale later. `subscribe` is
  written first, so a `doc` change after it is announced; the core runs calls
  concurrently, so a change landing between the two being read (microseconds)
  could still be missed until the next one.
- **Early frames.** The core can put a channel's first frame right behind the
  reply that names it; frames for an unregistered channel are buffered and
  handed over on registration, so neither an attach's first paint nor the
  first event is lost.
- **Events** (`src/hc/streams.ts`). `events.subscribe {}` answers with `{seq,
  terminals, channel}`; the channel carries JSON lines, several per DATA frame
  and split across frames, so it goes through the line splitter. Credit is 1
  MiB up front, then each frame's length once handled. `missed` replaces the
  whole state. Measured: a heartbeat came 15002 ms after subscribing, and the
  client treats 50 s of silence as a dropped stream.
- **Reconnect** (`src/hc/client.ts`). When the process exits, the event channel
  closes or the watchdog fires, the client redials, at once when the
  connection had been up for a second or more and from then on with a backoff
  (1 s, doubling to 30 s), says `hello` again, resubscribes and emits
  `connected`, which re-primes. A connection that drops within a second of
  coming up waits the backoff, so a flapping core is not redialled in a loop.
  seq restarts per core process, so the new snapshot replaces everything.
  Measured (before the immediate first redial): killing the `hc connect` child
  redialled after 1 s and the row came back from the new snapshot.
  Liveness on desktop: window focus, the window becoming visible and the
  `online` event (`src/runtime/wake.ts`, at most once per 10 s, `online`
  always) ask the kind to check its line; herdr-core cuts a waiting redial's
  backoff (`retryNow`) and sends `server.status` on the runtime's connection
  and on every terminal link, dropping any that does not answer within 3 s.
  Before, desktop found a dead SSH line only after the 50 s heartbeat window
  and then waited 1 s more; mobile already checked on coming back.
- **Scope** (`src/hc/scope.ts`, `src/hc/model.ts`). Spaces come from `doc.get
  {name: "herdr-app"}` (live: `{value: {spaces: [{id, name, folder, tabs:
  [{id, name, root}]}]}, version}`), re-read on its `doc` event; a core without
  the document has no spaces. Order: the runtime's space (id or name), the
  space named like the vault, an unnamed space whose first terminal runs in
  the vault, then terminals whose cwd (`foreground.cwd`, else `cwd`) is under
  the vault root. Members of a space carry `herdr.space=<id>`. Measured on the
  Mac's hc 0.1.18, 2026-11-06: all three spaces had `name: ""` and `folder:
  "/Users/lasse"`, and Herdr UI still showed one as "hvelv", because
  herdr-app names an unnamed space after its first terminal (`space_name` in
  herdr-app `src/model.rs`): the first `content.terminal` block of its tabs'
  `root` trees, walked tab by tab, node before children (`Node::walk`,
  floating blocks not walked), then that terminal's git top, else the
  space's `folder`, shown by last path segment. The plugin has no git top,
  so it takes the first terminal's cwd (`foreground.cwd`, else `cwd`), or
  the space's `folder` when there is no first terminal or the core does not
  list it, and matches when that is the vault root or inside it. That is an
  approximation: a first terminal in a vault subfolder matches here, while
  Herdr UI names it after the repository top, which is the vault for a vault
  under git. The match moves with that cwd, as Herdr UI's name does. When
  several unnamed spaces qualify, the first in document order wins, which is
  Herdr UI's sidebar order. The plugin writes no labels to existing
  terminals: it labels only agents it starts.
  The scope stays unresolved until the document has been read once. Terminals
  addressed `machine/tN` (federated) are left out on both targets, and so are
  finished ones. Rows group by the tab that holds the terminal in
  herdr-app's layout (`tabs[].root`, nested `children` down to
  `content.terminal`), falling back to the `herdr.tab` label only for a
  terminal the layout does not place: herdr-app writes no `herdr.tab` on the
  terminals it places (measured on oma 2026-12-07, none of the terminals in
  a space had it). Groups are labelled with the space's tab names, or the
  tab's 1-based position when unnamed, as herdr-app writes `where`
  ("sysadmin / 1").
- **Agents and status.** A terminal is an agent when it reported `status.app`
  (`claude-code` is shown as `claude`) or its foreground program is a known
  agent, looking through `node`/`bun`/`python`/`env`. Measured on asher: `t7`
  and `t8` never reported (`status: null`), have `env …` in `argv` and
  `claude` in the foreground, and show as claude with status unknown. The
  foreground's `argv[0]` is the process title and is read too: measured on the
  Mac's hc 2026-11-06, pi reports `foreground: {name: "node", argv: ["pi",
  ""]}` (node retitles itself), which the interpreter scan of `argv[1…]`
  missed, so the row vanished. herdr's own detection (`src/detect/mod.rs`,
  `normalized_process_name`) reads argv0 first, so herdr panes have no such
  gap, and the plugin does not classify herdr panes itself. Last resort: the
  label `obsidian-herdr.agent=<kind>`, which the plugin's own `terminal.run`
  sets (not for an hc template, which names no kind); the terminal ends with
  the agent (the launch line leaves the shell when the agent exits), so the
  label never outlives what it describes. Status
  is ADR-0005's mapping: `working`; `blocked`/`error` as blocked; `done`/`idle`
  as done when `turn > herdr.seen`, else idle, and as reported without the
  label; never reported as unknown. Measured: asher `t1` reports `done` at turn
  17 with `herdr.seen=17`, so it shows idle, as herdr-app shows it.
- **Actions** (`src/hc/actions.ts`). Start agent is `terminal.run {line, cwd,
  name, labels}` with `herdr.seen=0` and `herdr.space` when a space resolved;
  the line runs the agent in the user's own interactive shell and leaves that
  shell when it exits (`SHELL="${SHELL:-/bin/sh}"; export SHELL; exec "$SHELL"
  -ic '<agent>; exec "$SHELL" -i'`). Measured with `true` as the program: the
  terminal's foreground became `/usr/bin/bash -i` in the asked cwd. Close is
  `terminal.kill` then `terminal.rm`; `not_found` counts as closed. Pins write
  `herdr.pinned=1` and remove it with an empty value: measured, the `labels`
  event came back and the row repainted pinned, then unpinned. Prompts are
  `terminal.send {terminal, text}`; keys are `terminal.keys` with hc's names
  (`Down` becomes `down`, `C-c` becomes `ctrl+c`); both live in
  `src/hc/wire.ts`.
- **Terminal tabs** (`src/hc/terminalSession.ts`, behind `PaneSession`, on
  the runtime's terminal link `src/hc/terminalLink.ts`, ADR-0020). Every tab
  of a runtime attaches on one framed `hc connect` of its own (`ssh -T …` on
  an `ssh` target, one relay socket on mobile), apart from the runtime's
  connection: one `terminal.attach {terminal, cols, rows, history: 2000}`
  per tab, plus `observe: true, resize_notifications: true` in observe mode,
  and one `events.subscribe {terminal: <address>}` per tab on the same link
  for the record (turn, labels, size, restarts). The kind dials the link in
  the background on the runtime's `connected` edge and holds it while the
  runtime is active; each tab holds it while open; with no holder it closes
  after 60 s (`LINK_IDLE_MS`). A tab that goes sends CLOSE on its attach and
  on its subscription. A link that ends tells its tabs, which redial through
  it (one dial for all) and attach `resumed`; the runtime's `connected` edge
  asks the link `server.status` with 3 s to answer and aborts it otherwise.
  A local runtime's link uses its override (`~` expanded), else the binary
  its last discovery found, else searches for `hc` when it dials, so a tab
  pinned to an hc runtime opens whichever runtime is active. Measured
  2026-12-03 (`scripts/bench/hc-bench.mjs --only attach`), attach to first
  paint: against `pakkesel` (Windows 11, hc 0.1.22, LAN, 3 ms round trip)
  411 ms with a child per tab, 414 ms for a tab that dials the link itself,
  4.4 ms for the first tab on the warm link, 2.4 ms for a second tab beside
  it and 4.4 ms for a tab closed and opened again; locally (hc 0.1.21) 2.2 ms
  before, 0.4–0.7 ms on the link. Two facts the shared link rests on,
  measured on hc 0.1.21 (local) and 0.1.22 (Windows over SSH) with throwaway
  `oh-test-stall-*` terminals: **credit is per channel** — of two observers
  on one connection while a third attach typed a flood, the one that never
  credited stopped at 261,756 (261,708) bytes, the crediting one got
  1,488,997 (1,120,188), and `server.status` answered meanwhile; and **CLOSE
  ends an event subscription** — the core answers an empty CLOSE on the
  channel and sends nothing on it afterwards, not even the 15 s heartbeat.
  The
  native view follows the Claude session hook's label (ADR-0006; "herdr-core:
  the native view" below).
  Measured against `hc` 0.1.18 on 2026-11-05 with throwaway `oh-test-*`
  terminals running `sh`, driving the session class from a script, and
  rendering the bytes into `@xterm/headless` and the ghostty-web WASM terminal:
  - **First paint.** The paint arrives in the first DATA frame (CAN, reset,
    screen, history) and both engines showed the shell's earlier output and
    prompt from it. The session prefixes the first paint of every attach with
    `ESC[3J`, so the core's history, colours included, replaces any text the
    tab replayed from before a suspend; every frame starting with CAN is a
    `full` frame, which drops bytes still buffered behind it.
  - **Input and replies.** Typing is DATA (`echo hi-$((6*7))` echoed `hi-42`
    on both engines). Emulator replies go through `reply`: AUTOMATIC_INPUT
    when both `hello.features` and the attach result say `automatic_input`
    (0.1.18 here), DATA otherwise (asher's 0.1.17 has no `automatic_input`).
    The renderers tell replies from typing (`TerminalRenderer.onReply`,
    `src/views/renderer/replies.ts`): ghostty-web answers synchronously
    inside `write()`, xterm.js fires its internal `coreService.onUserInput`
    before every `onData` a person caused and not before a reply (checked
    against the real xterm core: DA and DSR came without it, `input(…, true)`
    with it). herdr sessions have no `reply`, so their replies still go as
    input.
  - **Focus.** ghostty-web never emits focus reports (`ESC[I`/`ESC[O`): its
    bundle only has `hasFocusEvents()`, nothing writes the sequences. xterm.js
    does, for a program with mode 1004, and they arrive as replies. So the
    view tells the session itself (`focusin`/`focusout` on the host; a
    `focusout` with no related target is the window losing the foreground),
    the session sends FOCUS `1`/`0`, and the reply path drops xterm.js's own
    reports so the program does not hear them twice. In the core
    (`viewers.rs` `viewer_focus`) FOCUS `1` is activity and takes the size;
    `0` is not; either goes to the program as `CSI I`/`CSI O` only when it
    enabled 1004. Measured: a program with 1004 set read `ESC[I` then `ESC[O`
    from one tab's FOCUS 1 and 0, and FOCUS 1 took the size from a second
    controller (70x20 to 90x25) while FOCUS 0 left it there. A tab focused
    while `hc connect` is still dialling (the view focuses the renderer on
    every start) owes the program that focus: it is sent as FOCUS 1 right
    after the first attach that takes the size, which already made the tab
    the leader, so it costs no size; on a placeholder grid it is sent with the
    first real RESIZE instead. A focus lost again before then is not owed.
    Nothing is sent on a `resumed` attach (a redial, a restart, a repaint),
    so those never take the size.
  - **Size ownership.** A control attach at 80x24 resized the terminal from
    its headless 200x120 to 80x24 at once; RESIZE 100x30 made it 100x30. A
    second controller at 90x25 took the size (last active viewer wins); the
    first tab then gets `grid 90x25` from the `size` event and draws at it,
    and its next RESIZE (101x31) took the size back and ended the foreign
    grid. Cell size goes as FACTS `{cell: [w, h]}` and with the attach as
    `display`. A `resumed` attach is not the size leader (no `active_at`
    until it types, resizes or gains focus, `viewers.rs`), and a `size` event
    missed while the tab was disconnected never comes again, so a controller
    also follows the attach record's `cols`/`rows` (read after the attach
    took effect) and the subscribe snapshot's record. Measured: a tab at
    100x30 whose `hc connect` was killed while another controller took 60x15
    reattached resumed and drew at 60x15 at once. A control tab whose host
    has no box yet (fit 0x0) starts with the 80x24 placeholder but marks it
    `provisionalSize`: it attaches `resumed`, follows the shared grid, sends
    no RESIZE and no FOCUS `1`, and takes the size with its first measured
    fit, even one equal to the placeholder. herdr's bridge ignores the flag.
  - **Observe.** The observer got RESIZE 100x30 before its paint and follows
    every later one (90x25, 101x31, 200x120 when the controller's process was
    killed, back to 101x31 on its redial); its renderer draws at that grid and
    it never sends RESIZE, DATA or AUTOMATIC_INPUT (input sent anyway was
    verified dropped by the core in the finding). Without confirmed
    notifications it follows the attach record's `cols`/`rows` and `size`
    events. asher 0.1.17 over SSH, observe-only on an existing terminal:
    features `framed,attach,events,status,shell,resize_notifications`, RESIZE
    191x42 then the paint (first byte CAN, 7.6 KB), rendered on both engines.
  - **Credit.** Bytes are credited back once written into the renderer (and
    when a full repaint drops buffered ones), never more than was delivered. A
    3,000,000-byte burst arrived whole (3,000,103 bytes, no repaint) through
    the crediting tab; an observer that credited nothing received exactly
    262,148 bytes (256 KiB plus the 4-byte `ESC[3J`) and stopped, then caught
    up once it credited.
  - **Ends.** `exit 3` gave CLOSE `{reason: "exited", exit_code: 3}` on both
    tabs, shown as "the program exited with code 3", then the `finished` event
    ended the session; attaching to the finished terminal answered `finished`
    ("t13 has finished"), shown as a final close. A CLOSE with a loss reason
    shows "waiting for herdr-core to restart it" and the `restarted` event
    attaches again with `resumed: true` (fake core only; not provoked live).
    `finished` (events channel) can come before output still queued on the
    attach stream for credit, and a CLOSE of ours would drop that output
    (`wire.rs`), while the core's own CLOSE follows it; so on `finished` the
    session lets the stream drain to the core's CLOSE, for at most 3 s, then
    ends. Measured: `seq 1 120000; echo LAST-LINE-MARKER; exit 4` into a tab
    crediting 150 ms late got 262,517 bytes and no marker when ending on
    `finished`, and all 849,282 bytes with the marker when draining.
    Killing the tab's `hc connect` child showed "herdr-core connection lost …;
    trying again", redialled after 1 s (backoff to 30 s), attached with
    `resumed: true` and took typing again. A redial that fails before or
    during the attach (ssh down, the child gone) is reported and retried on
    the same backoff, as is a passing error on the very first attach
    (`unavailable` while a kept terminal waits for its new shell,
    `unreachable`, `busy`) or a timeout; any other failure before the first
    attach (no `hc`, ENOENT reported by the spawn, an unreachable host)
    shows its reason and ends the tab. `hello` has a 20 s deadline and
    `terminal.attach` 15 s; either passing aborts the connection, which then
    fails like a dead process. Plain lines before the `hello` reply that are
    not JSON (a login banner) are skipped, and a reply sharing a line with a
    banner's unterminated tail is found at the first `{` it parses from. A theme rebuild under a live
    session asks for a fresh paint the same way (attach resumed, then let the
    old channel go). The tab detaches (CLOSE) on close; since ADR-0020 the
    first try after losing a link it was attached on goes at once, and the
    backoff (1 s doubling to 30 s) counts from the next failure.
  - **Scrolling.** hc has no scroll method, so the wheel is the renderer's own
    (local scrollback, or the engine's mouse reports to a program that asked).
- **`herdr.seen`** (`src/hc/seen.ts`). A tab writes `terminal.label
  {herdr.seen: <turn>}` while a person is in front of it: the view says so
  when its window has the focus and is visible, the terminal is the surface
  shown and its host has a box. Once per turn while it stays on screen, only
  to raise it (or when the label is missing), never for a terminal that has
  not reported a status, decided on the `turn` event (herdr-app
  `docs/labels.md`, `share_seen`). Measured: a fake 7501 report (working, then
  done) moved turn 0 to 1 and the looking tab wrote `herdr.seen=1`; a mark
  unread (`hc label … herdr.seen=0`) while it stayed on screen was left at 0;
  looking away and back raised it to 1 again. The agent list reads the label
  through the scope, so the done row clears; herdr rows are unchanged.
  A native view of an hc terminal counts the same way, under the same rules:
  its window focused and visible and its host with a box. It has no attach
  connection, so the write goes over the plugin's own `hc connect`: the
  session watcher (`src/hc/sessionWatcher.ts`) keeps one tracker per terminal
  some native view is in front of, fed from the scope's ingested events, and
  the view says when it looks and when it looks away
  (`SessionWatcher.looking`). Two views of one terminal look once; herdr's
  watcher has no such method, so a herdr tab is untouched.

## herdr-core: the Claude session hook

ADR-0006 puts a herdr-core terminal's Claude session on a label written by a
Claude Code `SessionStart` hook. This section is the label and the installer;
the native view that reads it is the next section. Code is in
`src/sessionHook/`: `hookScript.ts` (the script and its one entry),
`claudeSettings.ts` (merge, unmerge, status), `installer.ts` (paths, plan,
apply over hc), `label.ts` (the parser), `modal.ts` (the consent step).

- **The label.** Key `obsidian-herdr.session`, value one JSON object
  `{"v":1,"session":"<id>","pid":<Claude's pid>,"transcript":"<absolute path>"}`.
  `parseSessionLabel(value)` / `sessionLabelOf(labels)` return
  `{sessionId, pid, transcriptPath}` or null. They ignore unknown fields,
  read any integer `v` ≥ 1, and require a positive integer pid and an
  absolute transcript path. Parsing does not mean trusting: the caller still
  compares `pid` with the terminal's `foreground.pid`.
- **Measured inside the hook** (Claude Code 2.1.318, hc 0.1.18, a throwaway
  `oh-test-*` terminal running bash, then `CLAUDE_CONFIG_DIR=<tmp> claude`):
  - `HC_TERMINAL_ID` (`t1d`) and `HC_TERMINAL_SOCKET` reach the hook.
  - `CLAUDE_PID` was 2385349: Claude's pid, equal to `$PPID` there and to
    hc's `foreground.pid` for the terminal.
  - `CLAUDE_CODE_SESSION_ID` equals the input's `session_id`.
  - `CLAUDE_CODE_CHILD_SESSION=1` is set in **every** hook's environment, a
    top-level Claude's included: Claude sets it for its children, and the
    hook is one. Claude's own initial environment (`/proc/<pid>/environ`)
    does not have it. hc terminals do not inherit it from the caller of
    `hc run` (the core's environment is the base), but they would if the core
    itself had been started from inside a Claude.
  - Claude's tool shells run in a session of their own with no terminal
    (`TPGID -1`, `TT ?`). The top-level Claude leads the terminal's
    foreground process group (`PGID == TPGID`).
  - The hook input for a start is flat: `session_id`, `transcript_path`,
    `cwd`, `hook_event_name: "SessionStart"`, `source`, `model`.
- **The child rule, as measured.** Because of the above, the hook cannot use
  `CLAUDE_CODE_CHILD_SESSION`, which would skip every session. It skips a
  Claude that is not in the terminal's foreground process group instead
  (`/proc/<pid>/stat` fields pgrp and tpgid, else `ps -o pgid= -o tpgid=`),
  which is what a Claude started from another one's tool shell is. Measured:
  `HC_TERMINAL_ID=t1d claude -p` from a tty-less shell started a session (its
  transcript appeared) and left t1d's label alone. The same `claude -p` in the
  foreground of a second `oh-test-*` terminal labelled that terminal. When the
  group cannot be read, the hook writes the label, and the plugin's pid check
  still decides. Subagents (`agent_id` non-empty, as herdr checks it) are
  skipped too.
- **Live, end to end.** The installer, run over `hc connect` into a throwaway
  `CLAUDE_CONFIG_DIR` seeded with this machine's real `hooks` section
  (herdr's entry, repowise's, the PreToolUse and PostToolUse ones), added
  exactly one `SessionStart` group, and a second install wrote nothing.
  `claude` in the terminal then gave `hc get`:
  `obsidian-herdr.session={"v":1,"session":"3dd92716-…","pid":2467640,"transcript":"…/3dd92716-….jsonl"}`,
  with pid equal to `foreground.pid`. `hc send … /clear` rotated it to
  `f540889b-…` with the same pid. Remove left the settings byte-identical to
  the pre-install copy, which was already in standard formatting, and
  deleted the script.
- **The script** is POSIX `sh` plus `awk`: no python3 or jq. It reads the
  input with a small JSON reader, not regexes over the raw text: top-level
  string fields only, `\"` `\\` `\/` decoded, nested values skipped whole,
  and a value with a control character or a `\u` escape refused. Claude's
  JSON writes non-ASCII raw, so only control characters would be escaped. It
  was checked with gawk (also `--posix` and `--traditional`) and with
  busybox ash and awk (alpine:3). busybox `ps` has no `tpgid`, but Linux
  reads `/proc` first. It writes through `hc label` (found as `hc`, then
  `herdr-core`, then `~/.local/bin/herdr-core`) and prints nothing: a
  `SessionStart` hook's stdout becomes model context.
- **The entry** is one group, `{"matcher":"^(startup|resume|clear|compact|fork)$","hooks":[{"type":"command","command":"sh <absolute script path>","timeout":10}]}`.
  Run by `sh`, so no exec bit is needed (`file.write` creates 0644). The
  path is absolute, so a cswap session dir works: there `settings.json` is a
  symlink to `~/.claude/settings.json`, but `hooks/` is not shared. cswap
  `execvpe`s Claude, so the pid check holds under it.
- **Install and remove.**
  - Both go over the active herdr-core runtime's own connection, local and
    SSH alike: `machine.exec sh -c 'printf … "$HOME" "${CLAUDE_CONFIG_DIR:-}"'`
    for the paths (the core's environment, the one its terminals inherit),
    and `file.read`/`file.write` for the files. `file.write` swaps atomically,
    keeps the mode and follows a symlinked settings file (measured: a write
    through a symlink kept the link and the target's 0600). Deleting the
    script is `machine.exec rm -f --`, and only while it carries the
    `OBSIDIAN_HERDR_HOOK_VERSION` marker.
  - Ours is any command hook whose command names `obsidian-herdr-session.sh`.
    Install replaces our group where it stands, or appends one, and never
    joins another group. It is idempotent. It creates a missing or blank
    file, and refuses text it cannot parse, a non-object root, a non-object
    `hooks` or a non-list `SessionStart`. Remove takes out only our hooks,
    other hooks in a group shared with ours included, plus a group,
    `SessionStart` list or `hooks` object that this leaves empty.
  - Both rewrite the whole file with `JSON.parse` and `JSON.stringify`, as
    Claude does: the file's indentation, final newline and line endings
    (CRLF) stay, but inline arrays and objects come out expanded and
    integer-like keys move first in their object. Only a file already in
    that formatting comes back byte for byte after install and remove. A
    rewrite that would change a value is refused with the reason, checked
    over the original text (`rewriteIssue`): a number the double cannot
    hold as written (`12345678901234567890` would become
    `12345678901234567000`, `1e400` would become `null`), or a key that
    appears twice in one object. Spellings of the same number (`1.0`,
    `1e2`, `-0`) are not a change.
  - The modal shows the plan built from what it read. Applying reads both
    files again and refuses if either changed. Install writes the script
    before the entry, remove takes out the entry before the script.
  - Status: absent, installed (our exact entry and script), outdated (an
    older marker, a missing or edited script, a different entry), or
    unreadable settings.

## herdr-core: the native view

The hc kind's `NativeSessionAdapter` (ADR-0006), in `src/runtime/herdrCoreKind.ts`:
transcript access is `local` on this machine and `rpc` over SSH, with one
watcher and one transcript source per connection (keyed by its scope), so a
session model never reopens a tail for a source that did not change.

- **The watcher** (`src/hc/sessionWatcher.ts`) reads the scope after it has
  ingested each event: `HcScope.onIngested(address, type)` fires once the
  store holds the event and the rows are reconciled, with a null address
  after a snapshot (subscribe, `missed`, a redial).
  - The session is the `obsidian-herdr.session` label, **accepted only while
    its pid equals `foreground.pid`** (the foreground process group's
    leader). A label that lands before the 2/s foreground poll has seen
    Claude is taken when `foreground` arrives; when Claude exits, is
    suspended or hands the terminal to an editor (Ctrl-G), the pid no longer
    matches and the session clears; `lost` and `finished` clear it too. The
    label's transcript path is the model's path, so nothing is derived from
    the cwd. `onSession` and `onStatus` fire only when the value moved.
  - Status is the row's (herdr.seen over `turn`), except that `error` reads
    as `done`/`idle`: Claude is back at its prompt and there is no dialog to
    name. Block kinds are hc's `permission`, `question`, `auth`; anything
    else, `trust` included, is no kind, so the waiting card never answers an
    hc block by itself.
  - `unavailable(paneId)` is the per-pane gate the contract gained: null for
    an accepted session and for a terminal the core has not reported (not
    connected yet), `no Claude session label; run "Install or remove the
    Claude session hook"` for a terminal whose program is Claude
    (`status.app` or the foreground), `no Claude session in this terminal`
    otherwise. `onAvailability` fires when that answer moved, and the tab
    mounts the surface it can show now; the stored view is kept, as on a
    remote endpoint.
- **The RPC transcript source** (`src/hc/transcriptSource.ts`) reads with
  `file.read {path, offset, limit}` over the runtime's own connection.
  `file.read`'s rules, from hc's `files.rs` and measured live:
  - The core reads the whole file (refusing one over **64 MB** with
    `invalid_params`) and answers lines `offset..`, at most `limit` and at
    most **8 MB as JSON** of them, whole lines only, with `lines` the file's
    count. A trailing line with no newline counts and is sent as it stands.
  - An offset past the end is `invalid_params` ("offset 9: the file has 3
    lines"), not an empty answer, except offset 1 on an empty file; so is a
    single line over the 8 MB.
  - The tail delivers only complete lines and counts them. A look is one
    round trip and, usually, one whole-file read on the core. When the last
    delivered line (the anchor) is up to 4 KB, the look starts at it, which
    keeps the offset valid and checks the file still says it, and line 1 (the
    head) goes beside it once in 16 looks. A longer anchor is sent again only
    once in 16 looks; the others start after it, with line 1 beside them in
    the same round trip for the line count (an offset past the end is
    refused, so the count tells "nothing new" from "shorter"). A shorter
    count, a different anchor or a different head restarts it with
    `restart: true`; a file rewritten in place under the same head and a
    long anchor is caught on the next anchor check. An `invalid_params` is diagnosed
    with a one-line read of line 1: shorter or another head restarts, an
    offset past the count is "nothing new", and a line that exists but
    cannot be sent is skipped and counted. When that one-line read of line 1
    is itself `invalid_params` (the file over 64 MB, or line 1 over 8 MB),
    nothing can be read or told apart: the tail says so through
    `TailOptions.onProblem`, the session model keeps it as `readProblem`, and
    the native view shows it in the empty line, above any turns already read.
    The next successful read clears it.
  - Pages follow `last` to `lines`, 4000 lines at most per read.
  - **The session's own tail opens at the end** (`TailOptions.startNearEnd`,
    set by the session model; since 0.11.0 the local source also opens at
    the end, from the last line start at or before 256 KB from the end,
    counting every newline before it, blank lines included). The connection
    source: one read of line 1
    (head and line count), then a page of 160 lines back from the end, and
    while that holds less than 256 KB, pages sized from the characters per
    line read so far (with a margin of a quarter, at most 320 lines), until
    they hold 256 KB or reach line 2, delivered with `skipped`, the lines
    before them (blank lines among them counted too). When the newest answer's
    line count is what was delivered, the look ends there; otherwise it
    follows on as an ordinary anchored tail. Two round trips for 82% of the
    394 sessions over 256 KB on this machine (2026-12-03; 125 lines hold
    256 KB at the median, 175 at p90), where pages of 32 took five at the
    median; it costs bytes, 333 KB at the median against 299 KB, and in the
    worst case the first page's 160 lines whatever their size (one session's
    last 160 here are 10.7 MB, which hc's 8 MB cap cuts into two reads). The model folds
    that suffix with its line count starting at `skipped`, marks the window
    `unread`, and "Load earlier turns" reads from line 1 into one page:
    only the lines before what the cache holds (below), in one request as
    far as hc's 8 MB cap allows, then the held lines from memory, checked by
    line 1 and the line count, and on from there as the tail. The
    first turn shown may have begun before the cut (no prompt, an id of its
    assistant message); the load brings it whole. Measured on this machine's
    transcripts through the fake `file.read` (`tests/fixtures/fakeHc.ts`),
    characters sent on open with 32-line pages, against the whole file:
    1,099,898 to 299,778 (t8v's session, 8 reads), 7,460,488 to 1,461,679
    (one 1.3 MB line among the last 64), 33,419,164 to 1,496,729. One line
    can be over a megabyte, so pages never double; `tests/hcTranscriptCost.test.ts`
    pins the round trips and characters of each look.
  - **Remembered in memory** (`src/hc/transcriptCache.ts`): what a session's
    tail delivered is kept per runtime and path, its newest lines up to 1 MB
    an entry, 16 entries and 4 MB in all, least recently used first out, one
    cache for the kind on desktop and one for the device on mobile, so it
    outlives the 30 s grace of a released model and a reconnect. The next
    tail opened at the end of that file paints it at once, before any round
    trip, then looks from its anchor as any tail does; a file that no longer
    says it restarts the tail at its end, which drops the entry. Never on
    disk: transcript text does not go under `.obsidian`. Before, a view
    opened again after the grace read the file as on a first open.
  - **A paused tail** (`TranscriptStream.pause`, the registry once every
    holder of the model said it looks away) clears its timers, ignores kicks
    and reads once at once on `resume`. Only the mobile native view pauses,
    30 s after its tab lost its box or the app went to the background.
  - **Cost, not redesigned:** the core reads the whole file for every
    `file.read`, whatever `offset` and `limit` say. Each poll and each kick is
    at least one whole-file read on the remote host (two under a long
    anchor, sent together; more for a multi-page catch-up). Measured on hc
    0.1.22 (2026-12): 3.5 ms on 1 MB, 17 ms on 10 MB, 71-137 ms on 50 MB,
    against 1.7 ms for a round trip on a LAN. So the working poll is paced on
    the last look's duration, 25 times it (about 4 % of the core; ten times
    cost a 50 MB session about 10 %), from 500 ms up to 2 s: twice a
    second on a small session, every 2 s on 50 MB. Fine for the sizes sessions reach; a cheaper seam (a byte offset,
    a stat) would need hc to offer one.
  - Reads are kicked by `status` and `turn` of the terminal whose label
    names the file (debounced 50 ms, and again 1 s later for what Claude
    writes after reporting) and by every snapshot; a poll runs every 500 ms
    to 2 s (paced as above) while that agent is `working` or never reported,
    every 15 s otherwise.
  - `read(path)` (a subagent's `outputFile`, `subagents/agent-<id>.jsonl`)
    pages the whole file.
  - `readLine(path, n)` is one line: from the cache when it holds it, else
    `file.read {offset: n, limit: 1}`. An image's bytes (#144) are read
    this way: the session model notes the line each image's record was
    folded from (`"uuid":` and its id, the batch's line numbers being the
    file's), and reads the whole file as before only when that line is not
    the record (a blank line in the same batch shifts the count). Before, a
    thumbnail read the whole transcript; now none for an image in the tail
    the cache holds, one line otherwise.
  - A subagent followed while it works (#147) is a tail of its own, with
    `pollMs` (1 s) in place of the working/idle poll and `budgetBytes`: a
    look stops after the page that crosses the budget. There is no listing,
    so a synchronous subagent is followed only once its answer names it,
    which is when it ends.
- **Senders** are the kind's `terminal.send` / `terminal.keys` over the tab's
  own runtime's client (`plugin.endpoints.client`, the endpoint resolver of #182), as before.
- **On SSH**, `@` mentions use the runtime's remote vault path (the agent opens
  the file on its machine), and relative links map a remote cwd inside the
  remote vault onto this vault.
- **The `/` catalog** is the machine the agent runs on (`native.commandCatalog`,
  `src/hc/commandCatalog.ts`): this machine's files on a local runtime, read
  synchronously as on herdr; over SSH, one `machine.exec {argv: ["sh", "-c",
  <script>, "sh", <cwd>], timeout: 30}` on the runtime's connection. hc has no
  list method, so the script walks the three scopes itself (the cwd up to the
  `.git`, `$CLAUDE_CONFIG_DIR` or `$HOME/.claude`, and every `installPath` in
  its `plugins/installed_plugins.json`) and prints a snapshot: NUL-terminated
  fields, which no path contains, and each Markdown file cut to its
  frontmatter by `awk`. The plugin serves the snapshot as a `CatalogFs` and
  runs the same walk over it as over local files. The script needs `sh`,
  `awk` and `tr`; `realpath` or `readlink -f` only for a symlinked file. The
  catalog is cached per connection and cwd for 5 s, one read in flight per
  cwd; a read that has not answered in 3 s offers what the cwd had before or
  the built-ins, and a failed or cut-short one offers the built-ins for the
  TTL. Without the runtime's connection, the built-ins: never this machine's
  commands.

Measured 2026-11-06 against `hc` 0.1.18 and Claude Code 2.1.318, with the
plugin's own modules driven from a script outside the repo, a throwaway
`CLAUDE_CONFIG_DIR` (credentials copied in, `settings.json` `{"model":
"haiku"}`) and Claude started with the plugin's own launch line in
`oh-test-*` terminals:

- Without the hook, a Claude terminal had no session and the gate gave the
  install command. After installing into the throwaway dir, a new Claude was
  picked up within a second: `pid` equal to `foreground.pid` under the
  launch line's `bash -ic`, transcript under the throwaway config dir.
- A prompt arrived and its turn rendered from the transcript; a prompt sent
  while working was queued (two `queue-operation` lines) and rendered inline.
- `/clear` rotated the label and the model followed with a reset. The new
  session's file starts with Claude's own `/clear` local-command lines, which
  the view shows as a turn, as it does on herdr (since #134 the `/clear` echo
  is read as a reset and opens no turn, in a new file or the same one). `/exit` cleared the session
  and the gate said no Claude; `claude --resume <first id>` in the same
  terminal brought the first session back with its turns.
- Blocks on the wire: a Bash permission prompt reported `{"state":"blocked",
  "kind":"permission"}`; Claude's "Make auto mode your default?" startup
  dialog reported `blocked` with `msg: "dialog open"` and **no kind**, so it
  shows as a block the card only describes. `terminal.keys` `Down Enter` and
  `Escape` answered them.
- hc refuses `terminal.send` to a terminal younger than 10 s whose screen has
  not settled within 5 s (`unavailable`, "still starting: its output has not
  settled"); the prompt box shows that error.
- The RPC source over the local core (connection given explicitly) delivered
  a live transcript line for line in pages of 3, `read` returned it
  byte-identical, a model over it rendered the same turns, and it followed a
  live turn through the status and turn kicks. On a scratch file: a partial
  last line held and then delivered, an idle read past the end delivering
  nothing, truncation and a rename-replace both restarting.

Measured 2026-11-06, the `/` catalog's `machine.exec` over a real `HcClient`
with the remote path forced (read-only, from a script outside the repo):

- Over the local core (bash as `sh`, gawk), the catalog equalled the local walk
  of the same home entry for entry, paths included, from five cwds (a
  worktree, the vault with 19 project entries, `~`, `/`, a repository with
  project skills); 42 of the user skills are symlinked directories. One
  round trip took 77–102 ms.
- Through federation, `on: "asher"` (hc 0.1.17, dash as `sh`, gawk), the
  script exited 0 with nothing on stderr: 87 entries beyond the built-ins
  (37 user, 50 plugin; from `/root` the same 37 are project, since
  `/root/.claude` is both), 68–91 KB of snapshot, in 183–305 ms.
- `tests/hcCommandCatalog.test.ts` runs the script with `sh` over a temp tree
  with spaces, quotes and a newline in names, a dangling link, a link cycle,
  CRLF, NUL and unclosed frontmatter, and a plugin path with `"` in it, and
  checks it against the local walk.
- asher (0.1.17, read only, through the local core's federation with `on`):
  an 11 MB, 951-line transcript paged to the same 951 lines; with a large
  limit hc's 8 MB cap ended the first page at line 609 and the second
  continued at 610.

## herdr-core: controlled Claude, the stream wrapper (#216)

ADR-0021's start mode, on the spike's measurements (finding
`stream-json-in-hc`). Built: the wrapper (`src/claude/streamWrapper.ts`), the
process behind `ClaudeProcess` (`src/claude/hcStreamChild.ts`), the native
view's controller, and the start, rows and view switch (both below). Measured on 2026-12-05
against the local core (hc 0.1.23, `oma`), once through `hc connect` and once
through the plugin's SSH command (`ssh -T … sh -c '… connect'`) to this
machine, Claude Code with `--model haiku`, terminals `oh-test-sj*`, removed
after:

- **The wrapper's shape.** `sh -c 'eval "$1"' gjetr-claude <script> <gate>
  <reporter> <--session-id|--resume> <id> claude <args…>`, about 4 KB in
  all since the review fixes below (1,937 bytes before); its OSC 7577 report
  is about 5.5 KB of the 8,192 hc takes. The script
  reads its own text as `$1`, so the report names the same argv with
  `--resume`, and a resumed wrapper reports that argv again: a second loss
  (11 s after the first resume) resumed on the same session too. hc runs a
  report's argv directly (`resume/launch.rs`, `run_resume`), so no shell
  re-reads it.
- **The gate cannot be a foreground pipeline member.** sh waits for every
  member, and the gate, blocked reading the tty, would keep the terminal open
  after Claude exits until the next line arrives. The pipeline runs in the
  background with `wait $!` on the reporter, the gate reading `</dev/tty`
  (a background list's stdin is `/dev/null` otherwise); Claude's stage puts
  back SIGINT and SIGQUIT, which a background list starts ignored. sh's exit
  ends the gate through the tty's hangup.
- **The paint holds whole JSON lines.** Rows shorter than the grid are
  complete lines on screen, so a reattach that read the paint would deliver
  old events again. The paint is not one frame: hc cuts the stream into DATA
  frames of at most 16 KiB (`wire.rs`, `CHUNK`) and live bytes can follow the
  paint in the same frame. Its end is the `ESC[?9001l` (or `h`) that
  `paint_state` writes after the screen, in every core since 0.1.11; only
  the status records and an unfinished escape follow it. The cursor position
  just before it says whether the paint ended inside a line (measured:
  `ESC[7;8H` after a 7-character partial line), whose rest is then dropped.
  Over the live runs, no event came from a paint (0 of 0 on every reattach).
- **Writes are AUTOMATIC_INPUT, not DATA.** hc counts DATA as a person
  typing (`input.rs`, `Gate`): it takes the terminal's size, and a line
  ending in LF never "sends" the draft hc tracks, so an `hc send` to the
  agent waited out the 60 s draft timeout (measured: 65 s). With the same
  lines as AUTOMATIC_INPUT, which reaches the program the same way and is
  not human activity, the send took 6.0 s, its usual quiet wait.
- **A rapid loss becomes a shell.** A kept terminal lost again within 10 s
  of a resume restarts as the login shell (`resume.rs`, `RAPID_LOSS_MS`), and
  a JSON line typed into a shell is a command line. So the child writes
  nothing on an attach until that attach's bytes show the wrapper's own
  7501 record, `id=gjetr:app=gjetr-stream` (the paint repeats it; hc clears
  it on a loss, and the reporter writes it as it starts), and exits after
  10 s without one. Claude's own `app=claude-code` is not enough: a Claude
  TUI someone starts in that shell reports it too (below). Measured: SIGTERM 3 s after a resume brought back `bash` with
  no status; the child exited with "the terminal no longer runs the agent",
  and a prompt holding `$(touch …)` sent meanwhile never reached the shell.
- **Live, both transports:** `system:init` carried the given session id; a
  typed `hello there` and ctrl+c (`terminal.send`, `terminal.keys`) left
  Claude answering; a `can_use_tool` request survived the child detaching,
  was found in the `terminal.read` tail (50–53 lines, `complete: true`) by a
  new child and answered from it; the link dropped (`link.drop`, which over
  SSH ends the ssh child) and the child came back resumed and answered the
  next prompt; SIGTERM to the root (local) resumed in 3 s on the same session
  and address; stop sent `interrupt` mid-turn (`error_during_execution`),
  then `terminal.kill`, and the stream closed `killed`.

**Review fixes** (2026-12-05, after two reviews of the branch). Measured
against the local core (0.1.23), Claude Code with `--model haiku` in
permission mode `manual`, through the plugin's own `HcTerminalLink`,
`HcStreamChild` and `ControlledClaude`, terminals `oh-test-216*`, removed
after; and on a tty through util-linux `script` in
`tests/claudeStreamWrapper.test.ts`:

- **Working while an answered tool runs.** Claude writes nothing between
  taking an answer and the tool's `tool_result`, and the answer goes into
  stdin, which the reporter never sees; so hc said `blocked` for a whole
  `Bash` run. The gate now tells the reporter each `control_response`'s
  request id before passing it on: on its stderr, which the script points at
  the reporter's input (fd 4), as `RS a <id> RS` (byte 30, never raw in JSON;
  the reporter joins a line of Claude's it landed inside). The reporter keeps
  the ids of the `can_use_tool` requests it saw; for one still waiting it
  writes `{"type":"gjetr_wrapper","event":"answered","request_id":…}` and,
  once none waits, `working`. A second answer to the same id writes nothing.
  Content lines no longer move it out of `blocked` while a request waits. As
  the gate holds the reporter's pipe open, the reporter exits on the script's
  `claude exited with code N` line, now written for every exit. Measured: a
  `sleep 20 && touch …` tool answered `allow` read `working` at every
  one-second poll from 1 s to 21 s, then `done`; the only `blocked` was the
  poll in the same millisecond as the answer.
- **The answer survives a reload.** The answered line is in the
  `terminal.read` tail, and the ledger drops a request at it
  (`wrapper-answered` in `parseStreamLine`). A second client attaching 5 s
  into that tool run found no card.
- **A resume clears what the dead process asked.** The reporter writes
  `{"type":"gjetr_wrapper","event":"start","session_id":…}` as it starts;
  the ledger clears its requests there (`wrapper-start`). Measured: a `Bash`
  request pending, SIGTERM to the root; the attached client lost the card
  3 s later from the resumed wrapper's start line, and a new client reading
  the tail showed none.
- **A new session is resumed, not the old one.** An `init` naming another
  session makes the reporter publish its 7577 report again with that id (the
  sh script hands it the argv in base64 on either side of the session word;
  the reporter fills in the session, `date`, the base64 and the mac through
  `getline`). Measured: `/clear` sent as a prompt moved the session (init
  with a new id); SIGTERM to the root then resumed on the new session (the
  resumed wrapper's start line named it, and the next client's ledger took
  it). The current session is `ControlledClaude.sessionId`.
- **Claude off the tty.** Anything Claude runs that opens `/dev/tty` (sudo,
  ssh and git prompts, `read </dev/tty`) shared the gate's controlling tty
  and could take the plugin's next line. Claude now runs in a session of its
  own: perl's `POSIX::setsid` where there is perl (macOS ships it, and has
  no setsid program), putting back SIGINT and SIGQUIT, which a background
  command starts ignored; else util-linux `setsid` (those two stay ignored);
  with neither, as before. hc ends a terminal by signalling its session
  (`runtime.rs` `kill`: HUP, TERM, KILL to the session's group and the
  foreground group), which no longer reaches Claude, so Claude's stage runs
  it in the background and passes HUP or TERM to Claude's process group.
  Claude gets no `OSC7577_TOKEN`; the reporter keeps it. Measured: a tool
  `read -t 15 x </dev/tty; echo "rc=$? … token=${OSC7577_TOKEN:-none}"` gave
  `rc=1 got=[] token=none` at once, and a `get_context_usage` request written
  meanwhile was answered; after `terminal.kill`, no process named the
  session.
- **The wrapper's own mark.** The reporter writes a 7501 child record,
  `state=idle:id=gjetr:app=gjetr-stream`, as it starts. hc keeps it in the
  terminal's `records` (in `terminal.get`, the snapshot and `status`
  events), repeats it in the paint, and drops it when the program ends;
  child records change no turn or status. `streamWrapperRuns` (`hc/model.ts`)
  and the child's check read it. Measured: a plain `claude --model haiku`
  terminal reported `{"state":"idle","app":"claude-code"}` and no records;
  an `HcStreamChild` on it exited with "the terminal no longer runs the
  agent" after 10 s, and the `$(touch …)` prompt queued meanwhile was never
  written.
- **Windows.** The PowerShell pump does the same: the record, the start
  line, the answered line and `working` (written by the gate thread under the
  pump's lock before the answer goes in), a new 7577 report on an `init`
  naming another session, and `OSC7577_TOKEN` removed from Claude's
  environment. Its C# now travels as a single-quoted PowerShell string (`"`
  written as a backtick and put back with `.Replace`) instead of base64,
  which brings the 7577 frame from about 8.9 KB, over hc's 8192, to about
  6.9 KB. Claude there already runs on a hidden console of its own
  (`CreateNoWindow`), so its tools never reach the wrapper's ConPTY.
  Measured on pakkesel (hc 0.1.22) with a node stand-in for Claude over an
  `ssh … hc connect` link: the pump compiled, the record was listed, the
  stand-in saw no token, a 4 s "tool" after the answer read `working`
  throughout, and two 7577 reports named `--resume` with the first session
  and then the one the second `init` named. Run with real Claude there,
  in Obsidian, below ("Measured in Obsidian").

### Start, rows and the view switch (#216 slices 3 and 5)

- **Start.** A catalog entry, "Claude Code (controlled)"
  (`claude-controlled`, `src/agents/catalog.ts`), listed on herdr-core right
  after Claude Code wherever Claude Code was found, the phone's catalog
  included (`src/mobile/agentMenus.ts`; the mobile connection keeps
  `HcScope.coreVersion` from each `hello` as desktop's kind does). It is
  a start mode, not a kind: the + menu picks it per start and a runtime's
  default agent can be it. `HcActions.startAgentHere` runs the wrapper
  (`src/hc/controlled.ts`: the sh one, or the PowerShell one on a core
  `hcCoreIsWindows` says is Windows) with `terminal.run {argv, cwd, name,
  labels}`, labelled `gjetr.stream=<session id>`, `gjetr.stream.view=stream`,
  `obsidian-herdr.agent=claude`, `herdr.seen=0` and the space, plus `keep`
  only where `coreTakesResumeReport(hello.version)` (the scope carries the
  version, `HcScope.coreVersion`). A Windows argv whose report would not fit
  hc's frame starts without `keep`. Permission mode `manual`. The tab opens
  in the native view.
- **Rows.** `toHcPaneState` makes a stream-face terminal a Claude row by its
  label, whatever the foreground (`sh`, `powershell.exe` or `claude.exe`
  measured on Windows), and sets `PaneState.controlled = {sessionId, view}`;
  the TUI face is read like any Claude terminal and keeps `controlled`. The
  status is the wrapper's 7501 through the usual mapping. The Windows wrapper
  wrote no report until its first turn; it now writes `idle` as it starts,
  as the sh reporter does, without which the row read unknown and
  `HcStreamChild` would have given up after 10 s.
- **View switch** (`HcActions.switchControlledView`): refused while the
  status is working or blocked; else `terminal.kill`, `terminal.rm` (retried
  while `live`), `terminal.run` under the same name and cwd with the labels
  copied, `gjetr.stream.view` flipped and the session hook's
  `obsidian-herdr.session` dropped (it names the old process's pid). The TUI
  runs as any agent start (`agentLaunchLine`, or `windowsAgentArgv` on
  Windows) with `claude --permission-mode <mode> --resume <id>`, no `keep`;
  the way back is the wrapper with `--resume`, kept as at start. A session
  Claude has written no transcript for yet (no prompt sent) is started with
  `--session-id <id>` in either direction instead: `--resume` of it prints
  "No conversation found with session ID: <id>" and exits, which left the
  TUI face a bare shell (seen on oma, 2026-12-07). Whether the file is there
  is one `file.read` of line 1 (`not_found`, or not), at the hook label's
  path when it names the session, else at the path the core's machine gives
  (below); unknown keeps `--resume`. The session
  and mode are the conversation as it is now, not as it started
  (`currentControlledSession`, `controlledMode` in `src/hc/controlled.ts`):
  on the stream face the attached controller's own session and mode, else
  the hook label's session (a `/clear` in the TUI moves it) before
  `gjetr.stream`, and the `gjetr.stream.mode` label (`manual` at start). A
  session id that is not Claude's UUID shape refuses the switch. When the
  session differs from `gjetr.stream`, the old terminal is labelled with it
  before the kill, so another client's follower pairs the move. A `kept`
  result from the kill (the old terminal would not go) runs nothing and says
  which session the conversation is on. The TUI tab opens only after the
  retarget's `setViewState`s have settled, so one tab, not two.
- **Labels kept current.** The controller writes `gjetr.stream` and
  `gjetr.stream.mode` (Claude's `default` written as `manual`) from each
  `init` and each settings change, once per value (`HcControlledAgents`,
  `writeLabels`).
- **Tabs follow the session.** The switch points every terminal leaf on the
  old address at the new one (native view on the stream face, terminal on the
  TUI), and `ControlledFollower` in `main.ts`'s `wireScope` does the same for
  a switch made elsewhere, pairing a controlled row that left the scope with
  one that came under the same session within 60 s. A terminal tab on a
  stream face attaches nothing (`PaneTerminalHost.attachRefusal`) and offers
  "Open as TUI"; a tab that never chose a view opens such a row native. The
  refusal reads the scope's record (`HcScope.controlledFace`), not the row,
  and is asked again on every ingest (`onIngested`, `recheckRefusal`): a tab
  restored before the first snapshot does not attach and type into the
  protocol screen. Behind it, `HcTerminalSession.input` and `reply` drop
  everything for a stream face, and the herdr-core kind's key sender, screen
  keys and typed prompts refuse a terminal labelled stream face, whatever its
  foreground (after a rapid loss it is a login shell).
- **Keys never reach a controlled terminal** (`src/hc/controlledSenders.ts`).
  A prompt for a stream face waits up to 10 s for the controller to know the
  terminal and for the wrapper's report (`CONTROLLED_READY_MS`), then goes by
  protocol or fails with "not attached", typing nothing. The phone runs the
  same controller over its relay terminal link (`src/mobile/nativeSurface.ts`)
  and refuses a terminal tab on a stream face.
- **No screen card.** A controlled pane's snapshot says `answeredByProtocol`;
  the waiting card then never reads the screen or presses keys, and while hc
  says blocked before the request's line has arrived it shows "Claude is
  waiting" with no actions.
- **Row Stop interrupts first.** `closePane` on a stream face asks the
  controller to stop (an `interrupt` control request, then stdin's end), and
  only then `terminal.kill` and `terminal.rm`.
- **The hook never labels a POSIX controlled terminal.** The session hook
  writes its label only for a Claude in the terminal's foreground process
  group (`PGID == TPGID`), and the wrapper runs Claude in a session of its
  own, with no controlling tty: measured on oma (hc 0.1.23, Claude Code
  2.1.337), the stream Claude had pgrp = its pid and tpgid -1 while the
  wrapper's `sh` and both `awk`s were the foreground group; `SessionStart`
  fires at start, before any prompt (measured with `claude -p` and no
  input: `hook_started`/`hook_response` lines, no transcript file), and the
  hook exits without a label. The PowerShell wrapper does not detach, so a
  Windows terminal does get the label.
- **Another machine finds the transcript by asking it**
  (`src/hc/controlledTranscript.ts`). A local runtime finds it under this
  home from cwd and session (`localTranscripts`). On any other, and on the
  phone over its relay (`src/mobile/nativeSurface.ts`), the snapshot
  takes the hook label's path when it names the session, else one
  `machine.exec` per cwd and connection, `sh -c 'cd -P -- "$1" && pwd -P;
  printf … "${CLAUDE_CONFIG_DIR:-$HOME/.claude}"'`, gives the cwd's real
  path and Claude's config folder in the core's environment, and the path
  is Claude's layout (`encodeProjectDir`). Only while neither is known (a
  core with no `sh`, or the answer still on its way) does the view give
  `NATIVE_NO_LABEL_REASON`. The tail kicks such a file on any agent's
  status (no label names it), so a turn's end reads it; its working poll
  keys on labelled terminals and does not run for it.
- **Measured over SSH**, 2026-12-07: the real herdr-core kind (client,
  link, watcher, transcript source, senders, actions) on oma dialled `ssh
  -T … mac sh -c 'exec <hop> connect'`, the hop going back over SSH to an
  isolated hc 0.1.23 on oma (own `HC_SESSION` and XDG dirs, real `HOME`);
  Claude Code 2.1.337 on haiku, terminals `oh-test-ctl*`, removed after.
  Before the fix: the started agent's labels had no `obsidian-herdr.session`,
  `unavailable` was `NATIVE_NO_LABEL_REASON`; Open as TUI on a second
  agent with no prompt ran `--resume`, its screen said "No conversation
  found" and `bash -i` was in front. After: `unavailable` null, the
  transcript path the core's machine gave, a prompt from the prompt box
  answered "pong" in the model read over the connection; Open as TUI on the
  agent with no prompt ran `--session-id` and `claude` stayed in front; on
  the one with a turn it ran `--resume` and showed "pong".
- **Measured** 2026-12-05 through the plugin's own `HcClient`, `HcScope` and
  `HcActions`, Claude Code 2.1.334 with `--model haiku`, terminals
  `oh-test-ctl*`, removed after. Local core 0.1.23: started kept with the
  labels above; the row was Claude, idle, then working, done over a prompt
  whose `result` carried the given session id; Open as TUI went `t1f8` →
  `t1f9`, foreground `claude`, status idle, the earlier "pong" on screen; back
  went `t1f9` → `t1fb`, kept, and a second prompt answered from the same
  session; the follower paired both moves. pakkesel over SSH (Windows, core
  0.1.22, so no `keep`): the same sequence through PowerShell; the resumed
  TUI first showed a notice dialog, which Claude reports as `blocked`
  (`msg: dialog open`), and the way back was refused until it was dismissed.
- **Measured after the review**, 2026-12-05, local core 0.1.23, haiku,
  terminal `oh-test-216v`, removed after: a prompt and `setModel haiku` sent
  right after `terminal.run` waited for the wrapper and went by protocol;
  Open as TUI, then `/clear` in the TUI moved the hook label to a new
  session, a prompt there ("kiwi"), and Run controlled again started with
  `gjetr.stream` and the `init` on the cleared session and answered "kiwi"
  from it; `gjetr.stream.mode` was `manual` throughout. Stop from the row,
  mid-turn: the `interrupt` was answered (`success`), the turn ended
  `error_during_execution`, then the terminal was killed and removed.
- **Measured in Obsidian**, 2026-12-05, on pakkesel (Windows 11, Obsidian
  1.15.1 started unelevated in the desk session and driven over CDP; local
  Windows core, hc 0.1.22, so no `keep`; Claude Code 2.1.334, which updated
  itself to 2.1.337 during the run; terminals `oh-test-gjetrtest*`, removed
  after), every step through the UI's own elements: the + button's right-click
  menu listed Claude Code, Claude Code (controlled), Codex; the controlled
  start opened one tab in the native view ("No turns in this session yet")
  and a Claude row; a prompt went working, done in 2 s. The model pill's
  menu (Opus, Sonnet, Haiku, Fable) moved it to Haiku; the `+` menu's
  permission mode (the mode pill is hidden by design) set Accept edits,
  and `gjetr.stream.mode` read `acceptEdits`. A Write outside the cwd put
  its card up (Allow, Deny, Allow for this session); Obsidian was closed
  with it pending and started again over a minute later, and the card was
  there, from the tail; Allow went working, then done 1 s later, and the
  file was written. A `PowerShell` tool (`Start-Sleep -Seconds 15; Set-Content
  …`) allowed from its card read `working` in the row and "Working…" in the
  view from 0.5 s to 16.3 s, then done; never "Waiting". Open as TUI from the
  row menu: `t35` → `t36`, one tab, terminal view, the conversation on
  screen in manual mode. `/clear` and a "kiwi" turn there (by `hc send`)
  moved the hook label; Run controlled again: `t36` → `t37`, one tab, native,
  `controlled.sessionId` the cleared session, and a prompt asking for the
  last reply answered "kiwi". Terminate agent from the row mid-tool (after
  its confirm): the `interrupt` was answered `success`, the tool's task
  `stopped` and its `tool_result` an error, the transcript got
  "[Request interrupted…]", and the terminal and its tab were gone 2.3 s
  after the confirm.
- **A settings change between turns is not a turn.** Claude answers a
  `set_model` by writing the `/model` command back as a `user` line with
  `"isReplay":true` (and `local_command_run`), before the control response,
  and no `result` follows (measured on 2.1.334, on pakkesel in Obsidian and
  on `oma` with `claude -p` directly). Both reporters counted it as a content
  line, so the row and the view read working until the next turn ended; they
  now skip a `user` line carrying `"isReplay":true`. In Obsidian on the
  fixed build, the row stayed done through the same model change.
  `set_permission_mode` writes no such line, only a `system` `status` line
  with the new `permissionMode`.

**The native view's controller** (slice 4, `src/claude/controlledAgent.ts`,
`src/hc/controlledAgents.ts`, `src/hc/controlledWatcher.ts`). The `claude`
kind's machinery, not a fork of it: a `ClaudeProcess` over the
`HcStreamChild`, and the same senders (`src/claude/nativeSenders.ts`) over a
client that answers the `claude` kind's `agent.*` methods. herdr-core's
watcher is laid over for a terminal with `gjetr.stream` (not on its `tui`
face): Claude, the stream's session (else the label's), the pending request
as the card (`PaneSnapshot.request`, answered by `control_response`, never by
screen keys), the session's settings from `init`; every other pane reads as
before. A session model following the pane holds the agent
(`SessionWatcher.follow`), which attaches; the last hold let go detaches after
30 s, and so do a retired connection and unload: nothing is stopped or denied.
A request leaves the card when this client answers it, when Claude cancels
it, when a `user` line carries the `tool_result` of its `tool_use_id` (which is
also what moves the wrapper's 7501 out of `blocked`), and at the turn's
`result` or a new `init`; these are in the stream's own order, so a status
event on the other connection never clears a newer request, and a parallel
request outlives its sibling's answer. When hc's status leaves `blocked` while
a request is still held, the `terminal.read` tail is read again; every tail
read is applied with the live events that came meanwhile on top. Control
request ids carry a per-client prefix (`oh-<6 base-36>-<kind>-<n>`). Measured
on 2026-12-05 against the local core (0.1.23), two and then three plugin
instances (each its own `hc connect` and terminal link), Claude haiku,
terminals `oh-test-216a`, removed after:

- **Another client's answer clears the card.** A allowed a Write; B, which
  had the same request on its card and answered nothing, lost the card 200 ms
  later (three runs: 199–201 ms), with B's status `working`.
- **First answer wins.** A (deny) and B (allow) answered the same request in
  the same tick, both lines written: the `tool_result` was "The user denied
  permission to use Write.", no file was written, both cards cleared, and the
  later answer brought no error line. Answered 50 ms apart instead, B's card
  had already cleared and B wrote nothing.
- **Per-client ids.** A and B asked `get_context_usage` at once; each settled
  on its own answer.
- **Detach, then reattach from the tail.** With a Write request pending, A
  and B unloaded: the terminal stayed `live`, hc still `blocked/permission`.
  A third instance attached, found the same request id in the tail 100 ms
  after attaching, with the session id from the tail's `init`, and its allow
  wrote the file.

## Claude run by Obsidian: the `claude` kind

ADR-0007's simple mode: Claude Code processes the plugin starts itself,
over plain child-process pipes, with no multiplexer and no native code. D1
is the headless process and the native view; D2 adds the terminal view and
shell tabs on a pty from `script(1)`, ADR-0007's recorded exception to "not a
PTY", for this kind only (below). Every protocol fact below is from the finding `direct-claude-spike`
(Claude Code 2.1.318, measured 2026-11-06) and was checked again live against
the same build on 2026-11-06 (start, prompt, a Write allowed and denied, an
`AskUserQuestion`, interrupt, stop idle, stop while blocked and mid-turn,
resume, `/clear`, unload).

**The process** (`src/claude/process.ts`, `protocol.ts`). One child per
running agent, spawned without a shell in the agent's cwd:

```
claude -p --input-format stream-json --output-format stream-json --verbose \
  --include-partial-messages --permission-prompt-tool stdio \
  --permission-mode <runtime's mode> (--session-id <uuid> | --resume <uuid>)
```

The asking mode is passed as `manual`, the choice `claude --help` lists
(`acceptEdits, auto, bypassPermissions, manual, dontAsk, plan`); `default`
is not listed. Measured on 2.1.318 (2026-11-06): `manual` is an alias, the
`init` reports `permissionMode:"default"` for it, and Write and Bash block on
`can_use_tool` with the same suggestions as under `default`. Every installed
build back to 2.1.270 lists it. A runtime stored with `default` reads as
`manual`.

A row can pin what its runtime would decide, stored with it: Get started's
"Ask Claude" row (ADR-0008) pins `permissionMode: 'manual'`, passed to every
headless and TUI spawn and to a graduation, and `allowOnceOnly`, which takes
the session and project grants off its cards and refuses those answers, so
no Bash rule for the installer's `curl` and `sh` is ever written to the
vault's `settings.local.json`. Such a row has no terminal view
(`paneTerminalReason`): Claude's own dialog there offers "don't ask again".

The session id is generated by the plugin, so it is known before the first
prompt (`system:init` only comes once a prompt arrives). `--resume` is used
once the session has **started**: the row records `started` at its first
`init` or successful `result`, after which Claude has written the transcript
(also true of the new id after a bare `/clear`, measured 2026-11-06). A
session that never had a turn is started again with `--session-id`, since
there is nothing to resume. A row stored before `started` existed looks for
the transcript where Claude files it: `$CLAUDE_CONFIG_DIR` (else
`~/.claude`) `/projects/<encoded real cwd>/<id>.jsonl`, the cwd's real path
because Claude's cwd, its `init`'s `cwd` and its project folder are all the
symlink-resolved path. If the guess is wrong, Claude refuses at startup,
before it reads stdin (measured on 2.1.318): `--session-id` of a session with
a transcript exits 1 with `Error: Session ID … is already in use.`, and
`--resume` of one without says `No conversation found with session ID: …` on
stderr and in an error `result`, then exits 1. Either refusal starts the
process once more the other way, with the prompts the refused one never read,
and records the answer. The native view reads the transcript at that same
path, with the cwd `init` reports once it has come. The
environment is the plugin's, with the binary's folder first on PATH and the
variables a parent Claude or herdr pane sets for its children removed
(`CLAUDECODE`, `CLAUDE_CODE_SESSION_ID`, `HERDR_PANE_ID` and the like); user
configuration (`CLAUDE_CODE_USE_BEDROCK`, …) is kept. Every stdin line goes
through `encodeLine`: one `JSON.stringify`d object and a newline, nothing
else, because one malformed line kills the process. stdout is split into
lines with no size limit and parsed; unknown types are dropped and nothing is
logged, so the `initialize` response (never requested anyway), which would
carry the account email, cannot be either. stderr is kept as a 2 KB tail for
the one line an unexpected exit is reported with.

**Stop order**, for Stop agent, graduation, removing the runtime and unload:
every pending `can_use_tool` is denied, an `interrupt` control request goes
out while a turn runs and the stop waits up to 1.5 s for its `result`, stdin
is closed and the stop waits 2 s for the exit, then SIGTERM and 5 s, then
SIGKILL. Measured live: an idle stop takes about 0.8 s, a stop while blocked
or mid-turn about 0.9–1 s, and the partial text and the interrupt marker are
in the transcript. A runtime switch retires only the connection; the
processes belong to the kind's table, not to it.

**The agent table** (`src/claude/agents.ts`), one per plugin lifetime,
per runtime: the stored row (`claudeSessions[runtimeId]` in `data.json`: a
stable `cl-…` row id that tabs and pins key on, the session id, cwd, name and
whether the session has `started`)
and, while it runs, its process. Status is the stream's:

| Row | When |
|---|---|
| working | a prompt was written and Claude has not answered it: every prompt goes with its own `uuid`, and is answered by a `result` naming it in `user_message_uuids` (one `result` names a prompt and the queued one absorbed into its turn, "Queued prompts" below) or by its `command_lifecycle` ending (`completed`, `cancelled`, `discarded`, `refused`; a cancelled queued prompt gets no `result`); a `result` that names nothing answers the oldest (#158) |
| blocked | a `can_use_tool` request waits; kind `question` for `AskUserQuestion`, `permission` for the rest; never `trust` |
| done | the last turn's `result` came, until a native view of it is looked at or it is prompted; a turn that ends while a view is being looked at (its window focused and visible, the view drawn) is seen at once, counted per viewer as herdr-core's `herdr.seen` is |
| idle | the process runs and nothing is pending |
| stopped | no process: `idle` with `PaneState.stopped`, which the row shows as **Stopped** |

`/clear` rotates the session in the same process (`conversation_reset`'s
`new_conversation_id` is not the session); the next `system:init`'s
`session_id` is stored at once and pushed to the watcher. `result` errors are
keyed on `is_error` with `terminal_reason`, never on `subtype`, and shown as a
notice; an interrupt's own `aborted_*` result is not. A control request of a
subtype nothing declared is answered with the CLI's own error shape, and
`control_cancel_request` withdraws a pending one (its card closes). Once a
stop has begun, its denials are already on their way, so the pending request
is shown with `PendingRequest.stopping` (the card says the agent is stopping
and disables its buttons) and an answer is refused with "the agent is
stopping"; before, `alive` still held and the answer was written after the
denial (measured live).

**The connection** has no transport. Discovery finds `claude` like the other
binaries (override, the usual directories, extra PATH, the login shell's
PATH); the client answers `ping` at once and its one `connected` edge primes
the scope (`src/claude/scope.ts`) from the stored rows. The client's
`request` takes no method: the native view's controls (prompt, interrupt,
the waiting card's answers, and the session bar's model, effort and
permission mode, #162, "Model, effort, permission mode and context") call
the agent table directly for the connection's runtime
(`RuntimeKindAdapter.controls` in `src/runtime/claudeKind.ts`). Its tab
labels are empty; there are no tabs.

**The native view.** The transcript stays the content (ADR-0003), from this
machine's files, path derived from cwd and session. Measured 2026-11-06: a
prompt sent over stream-json is written as a `queue-operation` enqueue, a
dequeue, then its `user` line with `promptSource: "sdk"` and `entrypoint:
"sdk-cli"`, where a prompt typed in a terminal has no enqueue. The parser
takes such a line for a prompt (`sentByHuman`, with the TUI's `typed` and
`queued` lines, #157); an enqueued line that names no human source, or any
task notification, is still injected content. A prompt written while a turn
runs and taken in mid-turn is a `queued_command` attachment with no
`origin`, `commandMode: "prompt"` and `entrypoint: "sdk-cli"` (measured
2026-11-06, 2.1.318), which the parser shows as a steer. The watcher
(`src/claude/sessionWatcher.ts`) reports session, status, block kind and,
new in the contract, `PaneSnapshot.request`: the pending request as a
kind-neutral `PendingRequest` (`src/native/pendingRequest.ts`). The session
model carries it, the waiting card is built from it (`requestCard`), and the
surface answers it through the kind's optional `responder` with a
`WaitingAnswer`, which the kind turns into the `control_response`:

| Answer | `response` |
|---|---|
| Allow, Approve plan | `{behavior:"allow", updatedInput:<input as sent>}` |
| Allow for this session | the same plus `updatedPermissions`: the suggestions with `destination:"session"` |
| Always allow in this project | the same plus the `destination:"localSettings"` suggestions, which Claude writes to `<root>/.claude/settings.local.json` (below) |
| Deny, Dismiss, Reject | `{behavior:"deny", message}`, a reject carrying the feedback |
| A question's answers | `{behavior:"allow", updatedInput:{...input, answers:{<question>:<label>}}}` |

`updatedInput` is never altered beyond the answers (the model is not told of
a change), `userSettings` and `projectSettings` suggestions are never sent,
and no request times out. The prompt sender has an optional `interrupt`, and
the prompt box shows **Stop** for a sender that has one. On Windows the kind's
`terminalUnavailable` is set ("not available on Windows, which has no
script(1)"), and `PaneWhere.terminalReason` makes a tab there show the native
view whatever its stored view or the default says; elsewhere both are null.

**Where a project rule is written** (`src/claude/projectRoot.ts`). Claude Code
canonicalises `localSettings` to the repository, so the file is
`<root>/.claude/settings.local.json`, and the card names that file and its
reach. Read from the 2.1.318 bundle and measured with real Claude on haiku
under `/tmp/oh-d1f-*` on 2026-11-06:

| Agent's cwd | File written (measured) |
|---|---|
| a subfolder of a git repository | the git root's (`/tmp/x/sub` wrote `/tmp/x/.claude/…`) |
| a linked worktree | the main checkout's: a rule granted in the main repository needed no prompt in the worktree, and a new one landed in the main repository's file |
| a repository nested in another | the innermost repository's |
| outside git | the cwd's own |
| a symlink to a folder | the real folder's (Claude's cwd, the init's `cwd` and the transcript folder are all the real path) |
| a subfolder of a git repository whose root is the home directory | the cwd's own |

From the bundle, not measured: the root is used only on a platform with uids,
and only when the root, its `.git` and its `.claude` (when present) belong to
the current user; otherwise the cwd's file. A `.git` file with no `commondir`
(a submodule) keeps its own folder. `projectSettings` (`settings.json`) stays
in the cwd. The plugin resolves this once per process start and returns no
file, and so offers no button, for a `.git` that is a link or a worktree of a
bare repository, which Claude reads with checks not mirrored here.

**Row actions.** `capabilities.resumable` turns close into **Stop agent**
(the row stays), adds **Forget agent** for a stopped row, and graduation:
**Continue in herdr / herdr-core** for every local runtime of those kinds,
offered only for a row whose session has `started` (`PaneState.started`),
since `claude --resume` of a session with no transcript says "No conversation
found". Graduation stops the process, switches to the target, waits for its
scope to resolve, and calls that runtime's own `startAgentHere(cwd, {kind:
'claude', args: ['--permission-mode', <runtime's mode>, '--resume',
<session>]})` (`graduationArgs`), so the pane keeps the mode the row ran in
rather than the user's own default: `agent.start`'s `args` on herdr, the
launch line on herdr-core (plain words only, since it is a single-quoted
shell line; every mode is one).
The row is forgotten once the agent runs there, so one conversation is never
resumed in two places. Until then the row is held (`ClaudeAgents.release`):
nothing in this plugin starts its session, and the target starts only once
the process here has exited; when the move fails the row is given back
(`reclaim`), stopped. SSH runtimes are not offered: the transcript is this
machine's.

**The terminal view** (D2; `src/claude/pty.ts`, `sharedPty.ts`,
`terminalSession.ts`, `viewSwitch.ts`). Measured on this machine (Linux,
util-linux `script` 2.42.4, Claude Code 2.1.318, haiku) on 2026-11-06, with
the plugin's own code driving real processes and `@xterm/headless` as the
renderer:

- **Spawn.** `/bin/sh -c WATCHDOG oh-pty script -qfec <line> /dev/null`, four
  pipes, its own process group. The watchdog runs `script` in the
  foreground without fd 3, and a subshell `cat`s fd 3, which the plugin
  never writes, and sends the group SIGTERM at EOF; the shell traps TERM
  with a no-op so it exits only after `script`, with its status. `script`
  itself ignores stdin EOF. `script` must not be an asynchronous list: in a
  non-interactive shell one starts with SIGINT and SIGQUIT ignored, and the
  D2 review measured `SigIgn: 0x6` on the program, where Ctrl-C did
  nothing. Measured after the change (bash as `/bin/sh`): `SigIgn` 0 on
  `script`, on a shell tab's initial command and on what its shell runs,
  and Ctrl-C ended a `sleep` in each. busybox ash as `/bin/sh` (python:3.13-alpine,
  2026-11-06, `--network none`): the shell ignores SIGQUIT in itself, as
  bash does, so a shell's own `/proc/<pid>/status` reads `SigIgn: 0x4`
  (what the final review saw, reading `$$` of an `sh -c`); what it runs
  starts with SIGQUIT at its default (`SigIgn` without bit 3 on the
  watchdog's foreground program). Through a pty below the watchdog (Python's
  `pty.fork` standing in for `script`, which the image lacks), Ctrl-\ ended
  an `exec`'d `sleep` with signal 3 and a `sleep` under a further `sh -c`
  ("Quit (core dumped)"), under ash and under dash alike, and the watchdog
  still reaped on EOF. A `trap - QUIT` changed none of it, so the watchdog
  has none. The line is `stty rows R cols C; SHELL=<user's>; export
  SHELL; exec claude --permission-mode <mode> (--resume|--session-id) <id>`,
  every word single-quoted; `script` gets `SHELL=/bin/sh` so that line is
  parsed by a known shell, and the TUI gets `TERM=xterm-256color`,
  `COLORTERM=truecolor`, no `TERM_PROGRAM`. The permission mode is always
  passed: without it the TUI comes up in the user's own default.
- **The TUI** draws in the alternate screen (`CSI ? 1049 h`), sends the OSC
  7501 probe `ESC ] 7501 ; ? ST` within a second, and asks `CSI ? u` (kitty
  keyboard) and `CSI c` (DA1). It also works with nobody answering those.
  Once the plugin answers the probe (as herdr-core does), Claude reports
  `state=idle` at start, `working` and `done` around a turn, and `clear`
  three times on exit; that is the row's status in TUI mode
  (`programStatus.ts`), and a `working` marks the session started. Before
  its first report, and for good on a Claude older than 2.1.295, the row is
  `unknown`, never idle: a switch to the headless process (a tab switched
  to native, a native prompt) then asks the user before it stops the TUI,
  unless no key was ever typed into it, since only typing starts a turn
  there. A blocked
  TUI is answered in the terminal: there is no `can_use_tool` in TUI mode,
  and the card offers "Open in terminal". An unprompted TUI writes no
  transcript, so a later `--session-id` of the same id still works. Its
  startup refusals are the stream's words on the pty, coloured, exit 1:
  `Error: Session ID … is already in use.` and `No conversation found with
  session ID: …`; the same fallback applies.
- **Resize** from outside: the slave is `/proc/<script's child>/fd/0`
  (`/dev/pts/97`), and `stty -F <slave> rows 40 cols 132` gave SIGWINCH: the
  TUI redrew the whole screen (a `CSI 2 J`) at 132 columns, and `stty -F …
  size` read `40 132`. A same-size `stty` sends no SIGWINCH, so a forced
  repaint passes through one row less first. Resizes wait for the first
  output byte, so the line's own `stty` cannot undo them.
- **Stop**: SIGTERM to the TUI ended it in 0.79 s (exit 143, a `state=clear`),
  measured again as 0.76 s for Stop and 0.79 s for unload with a TUI and a
  shell running; then fd 3 closed (`script` prints "Session terminated,
  killing shell...", gives its child 2 s, kills it: 2.0 s); then SIGKILL to
  the group. A shell gets SIGHUP first, since an interactive shell ignores
  SIGTERM. After Stop, unload, or the shell's last tab closing, `ps` showed
  no watchdog, `script`, `claude` or shell left.
- **Plugin killed**: with a TUI and a shell running, SIGKILL of the plugin's
  process left nothing 1 s later: the TUI, `script`, both watchdogs and
  `cat`s, the shell's `bash` and Claude's MCP server child were all gone.
  `setpriv --pdeathsig` is not used: Linux only.
- **One process per agent** (`viewSwitch.ts`). A terminal that attaches asks
  for the TUI, a tab switched to native or a native prompt for the headless
  process; the switch happens only between turns, and waits otherwise (the
  tab says why). Measured: headless to TUI 0.86 s to the TUI's spawn and
  3.2–3.4 s to its first full paint with `--resume` (Claude's own startup);
  TUI to headless 0.80 s. A native turn, then a TUI turn, then a native
  question about both answered "HERON PELICAN": the conversation carried
  across both switches. A switch keeps the target it started with: a native
  prompt that set it off is written to the headless process it starts, and
  `agent.prompt` settles only then (or rejects when a stop overtook it); a
  tab that attaches meanwhile waits, then follows whatever runs.
- **Stops hold the row** (the D2 review). Stop, Forget, graduation, a
  removed runtime and unload mark the row before the process is told to
  end, and nothing that comes during the stop (a tab attaching, a turn
  ending, the runtime connecting) starts it: before this, a tab opened
  during Forget left an untracked TUI running past unload, and one opened
  during graduation ran a second Claude on the session. Unload also stops
  every process and shell the kind started, in a row or not. Only an
  explicit act lifts a Stop's hold: a prompt, Resume, opening a tab, or a
  Reconnect click. A tab hidden past its grace period has given its session
  up, so Stop's close never reached it; shown again, its start carries
  `revealed` (`TerminalSessionOptions`), and the agent table answers it with
  "the agent stopped; reconnect to resume it here" instead of starting the
  TUI. A reveal onto a TUI that still runs attaches as before.
- **Reattach.** The TUI belongs to the agent, not to the tab. A tab's session
  only attaches and detaches; a reopened tab got the same TUI pid and
  repainted from a replay of the raw output (`replay.ts`): at most 1 MiB, cut
  at a line end, with the DEC modes and kitty keyboard flags in effect where
  the kept bytes start put back first, and a SIGWINCH when anything was
  dropped. Claude's output for a few turns was under 5 KB. Several tabs can
  show one TUI; the last controller to resize or type owns the grid, the
  others get `grid`, and one tab answers the program's queries. A replay
  leaves out every query a renderer answers by itself (device attributes,
  cursor and status reports, mode requests, colour queries, the 7501
  probe): measured before that, a reopened shell tab's xterm answered the
  old DA1, DA2 and cursor queries, and `1;2c0;276;0c1R` landed on the
  shell's command line. Live queries are answered as before, by one tab.
- **Not seen in TUI mode:** a `/clear` typed there (no stream, no `init`):
  the row keeps the session from before it.
- **macOS**: written, not verified, so **off** (`ptyPlatformOf('darwin')`
  is null and the kind says `CLAUDE_TERMINAL_UNVERIFIED`) until it is: BSD
  `script -q /dev/null /bin/sh -c <line>`, the slave from
  `ps -A -o pid=,ppid=,tty=,comm=` (`ttys004` → `/dev/ttys004`), `stty -f`.
  A host can pass `ptyPlatform: 'darwin'` to `createClaudeKind` to run it
  for that verification. **Windows**: no terminal view, no shells.

**Shell tabs** (`src/claude/shells.ts`, ADR-0008). A pane id `sh-…` that no
scope lists: a plain `$SHELL` (else `/bin/sh`) on the same pty, started when
its first tab attaches. An initial command runs first through `/bin/sh -c`,
printed in bold before it runs, while the line's shell traps SIGINT and
SIGQUIT, so Ctrl-C ends the command and not the tab; then the shell starts. It survives a hidden
or closed tab, and ends a second after its last tab is gone, also when its
runtime was removed while the tab was open
(`HerdrPlugin.terminalTabReleased`, deferred so a tab moved to another
window keeps it). Measured: `echo hi` ran and printed `hi`, and a typed
`echo typed-$((40+2))` printed `typed-42`. Shells are not stored.

## Agent names and rename (finding `agent-names`, 0.12.0)

What an agent is called is resolved in `src/agentName.ts`, the same for the
desktop list, the phone list, the native view's header and the terminal tab
(the resolved name is the row's `name`). The highest layer that exists wins:

1. **The Herdr app tab's name**, only for an agent in a Herdr space that is
   alone in its tab and whose tab the user named. Gjetr reads it from the
   layout document and never writes it: it no longer names a tab after the
   folder at start (#176's `nameAdoptedTab` is gone), because herdr-app
   shows an unnamed tab with the agent's session name and stops following it
   once the tab has a name.
2. **The session name the agent owns**: Claude's `custom-title` or
   `ai-title`, Codex's thread name. Read off the terminal title where the
   agent's TUI sets it, else from the label `gjetr.session.name` that Gjetr
   keeps where no title carries it (a controlled Claude's stream face, a
   managed Codex App Server), or from `data.json` for the claude kind.
3. **The terminal name** from the name pattern, fixed for the terminal's
   life (herdr-core has no rename; `name` is set by `terminal.run`).

Measured on oma, 2026-12-07 (Claude Code 2.1.337, Codex 0.174.0, hc 0.1.23,
`oh-test-*` terminals and the isolated rig in `scripts/codex/`):

- **Claude Code's TUI title** is `Claude Code` until the session has a
  name, then the name: `ai-title` from Claude itself after a model turn, or
  `custom-title` from `/rename`. `/rename <name>` typed into an idle TUI
  answers "Session renamed to: <name>" locally (no model request), writes
  `custom-title` and `agent-name` to the transcript, and the title follows
  within 300 ms. hc counts it as a turn: `turn` went 0 to 1 and the status
  went working then idle. A named session shows its name in the prompt's
  top rule (`─── name ─`), which the screen parser takes as the prompt.
  `claude --resume <id>` starts with the session's name as its title;
  `--name <n>` on resume names the session as `/rename` does.
- **`hc send` from inside an hc terminal** wraps the text as
  `<hc from="tN">…</hc>`, which Claude takes as a message from another
  agent: a model turn, not a command. Gjetr's own `terminal.send` from the
  plugin carries no sender and arrives as typed.
- **Headless Claude** (controlled, claude kind) names nothing by itself:
  no `ai-title` 25 s after the first answer, and its terminal title is
  empty. `/rename <name>` as a stream-json user message gives
  `system/session_title_changed {title}`, a synthetic assistant reply
  "Session renamed to: <name>" and a `result` of `num_turns: 0` and no
  tokens; the transcript gets `custom-title`.
- **Codex**: `thread/name/set {threadId, name}` answers `{}` and sends
  `thread/name/updated {threadId, threadName}` to every client; a connected
  TUI's title becomes `<name> | <folder>` within 5 ms and its status line
  ends `· <name>`. The TUI's own `/rename <name>` reaches the App Server's
  other clients as the same notification, makes no model request (the
  Responses stub counted none), and a fresh TUI on the thread starts with
  the name in its title. Before a name the title is the folder alone. An
  App Server with no TUI does not name the thread after its first turn.
- **Codex's composer** on screen: the last line starting `›`, followed by
  the status line (`  model · folder[ · name]`). Empty it shows a grey
  suggestion (`› Ask Codex to do anything`); a draft shows its text, and
  `ctrl+u` clears it. A text read cannot tell the suggestion from the same
  words typed (`src/agents/codex/composer.ts`).

**Rename** writes layer 2 through the agent, never as a model turn:

| Agent | How |
| --- | --- |
| Managed Codex | the App Server's thread name call; `/rename` in the native view does the same |
| Controlled Claude (stream face), claude kind | `/rename <name>` as a stream-json user message, refused mid-turn |
| Claude Code or plain Codex in an hc terminal | `/rename <name>` typed by `terminal.send` (with `if: idle` when idle), only when the status is idle or done and a fresh screen read shows the input empty or holding the suggestion; otherwise nothing is typed and the notice says to run `/rename` in the terminal |
| herdr kind | `agent.rename`, as before |

The claude kind refuses while the agent shows its TUI (the user runs
`/rename` there). The TUI rename watches the title for 3 s and, when Claude
counted the command as a turn the user had seen before, moves `herdr.seen`
on so the row does not light up as done and unseen. On the view switch a
controlled Claude's TUI title is carried to the stream face's
`gjetr.session.name`.

## The settings tab

The tab is declarative (Obsidian 1.13's settings API, ADR-0011, issue #156).
`settingDefinitions` in `src/settingsTab/tab.ts` is the whole tab: the
active runtime's line on the root, then one page per area, each from its
own module in `src/settingsTab/` (runtimes, agents, views, terminal, agent list
and notifications). A control names a key, the stored `data.json` name, dotted
when nested (`notifications.blocked.notice`); `getControlValue` and
`setControlValue` both go to `src/settingsTab/effects.ts`, whose key→effect
table normalises the value, saves, and then runs the key's one effect:
reconnect, refresh the agent list or the folder hover buttons, hand the
setting to the open terminals, or redraw the native views. The table's type is
total over the keys, and only a terminal setting may have the terminal effect.

Every fact is shown in one place, next to where it is acted on, and state
lives with what it describes. The root has one line, "Active runtime: <name>
· connected" (or connecting, not connected), a warning when the connection is
down or has an error, a mismatch or an unavailable kind, which opens that
runtime's page; the active runtime's page opens on a Status group with the
live connection's full lines, and its Problems row holds what the setup lacks
or the build cannot run (a missing remote vault path, an unavailable kind),
which Status does not repeat; the runtime list marks the active runtime and
the runtimes with problems, and the Runtimes entry carries the same warning,
as the Agents entry does while a user agent CLI needs attention.
`connectionSummary` and `connectionDetails` in `src/settings.ts` word the two,
pure over the plugin's `ConnectionStatus`; the Status group's lines are the
runtime's kind's own (`RuntimeKindAdapter.statusLines`, herdr's in
`src/herdr/status.ts` since #185), with herdr's discovery layout still shown
for a kind that has no connection of its own yet; both draw again when the plugin's
`ConnectionStatusSource` says the connection changed (a published or retired
connection, a primed scope, an error set or cleared, a scope event).

The runtimes are a `list` with one `page` per runtime (#178,
`src/settingsTab/runtimes.ts`), each page's `id` the runtime's id. Their
controls are keyed `runtimes.<id>.<field>` and written by
`src/settingsTab/runtimeKeys.ts` through the same `writeSetting`; a write
also tells the page's `render` rows (Problems), and a kind or target change
calls `update()`, because sibling groups switched by `visible` hold the same
field under other names. The list's ids are taken when the definitions are
built, so whatever changes the set of runtimes or the active one from
outside the tab (Get started, the agent list's switcher, the Switch runtime
command, all through `main.ts`) calls the tab's `update()` too; a Name
keystroke does not. A runtime with no name shows its derived name as the Name
field's placeholder, a getter read when the row is drawn; a host typed into
such a runtime calls `update()` once typing pauses.

Removing a runtime or a user agent CLI is the same in both lists: a
destructive **Remove** on the item's page, after a confirm, then back to the
list with `openPagePath`; where the build has none, a hidden "Removed" page
under the item's id stays until the settings close. Adding opens the new
item's page with `openPagePath`, where it exists.

The agent CLI catalog (#179, `src/settingsTab/agentCatalog.ts`) is two
`list`s on the Agents page: the built-ins as `render` rows that add the eye,
and the user's entries as pages, one each, with `id` set to the entry's id.
Its keys are the stored names with the entry's id, `hiddenAgents.<id>` and
`agentProfiles.<id>.<field>`; the tab's `getControlValue`/`setControlValue`
hand them to that module, whose effect is always save and repaint the agent
lists, and then call `update()`, since a value shows in its row's line. The
machine probes of one opening of the settings start when the catalog's first
row is drawn and end when the settings close; each answer calls `update()`.
`openPagePath` calls the tab's `hide()` while it re-opens the tab, so `hide()`
ends the opening only if, a microtask later, the modal's `activeTab` is no
longer the tab: `openTab` sets it back synchronously after `hide()`, and
`closeActiveTab` sets it to null. `activeTab` is private; where it cannot be
read, the opening ends.

What the framework does, read from Obsidian 1.14.5's `app.js`:

- `getSettingDefinitions()` runs when the tab is added and on `update()`, not
  on every opening; the result is cached in `settingItems`. Values that change
  must be read in functions (`visible`, `displayValue`, `render`) or through
  `getControlValue`, which every render calls.
- A control's change awaits `setControlValue`, then calls `refreshDomState()`,
  which re-evaluates every `visible` and `disabled`; nothing else redraws.
- `update()` re-reads the definitions, re-indexes search and redraws the page
  that is open, whichever it is. A `render` callback's DOM, focus included, is
  rebuilt.
- Pages are found by `id ?? name` along their path, so that is a page's
  identity. `id` is not in the 1.14.4 typings, but the framework reads it and
  its duplicate-page error asks for it. Going back to a page redraws it, so a root `displayValue` function is read
  fresh without an `update()`.
- `display()` is only called for a tab whose definitions are empty; with
  definitions the tab is rendered from them directly.
- `update()` reconciles each group's rows by key: a page's `id ?? name`, else
  a definition's control key, else its name. A kept row is cleared and drawn
  again into the same element, except a control row that holds the focus,
  which is left alone; so `update()` while a field is typed in keeps the
  field, its caret and its value, and a dropdown whose change called it
  keeps its focus. It redraws only when the tab is the open one, and only a
  declarative page or the root. A `render` callback's returned cleanup runs
  before its row is drawn again.
- A `render` row is handed its `Setting` with the definition's name and
  description already set.
- A row's name and description are read from the definition each time the
  row is drawn, and search reads a page's `name` when it searches, so a
  getter on the definition object stays current without an `update()`. The
  cached definitions only need `update()` when their shape changes.
- Rows with the same control key in one group are reported as duplicates
  (`duplicate setting key`); keys are checked per group, so one field may
  appear under different names in sibling groups that `visible` switches
  between. Such rows show the value read when they were drawn.
- `visible` is honoured by search too: a hidden group or row is not indexed
  while hidden, so a field found only on another kind's rows is found
  through an alias on a row that is always shown.
- A `list`'s `onDelete` adds a delete button to every row except a page,
  which gets none: only Delete or Backspace on the focused row reaches it.
  `onReorder`'s drag handle likewise skips pages; Alt+Up or Alt+Down on the
  focused row still calls it. A page row has no slot for a button of the
  plugin's. `addItem` is a + button in the list's heading on desktop, a row
  below the list on mobile.
- A page whose definition is gone after `update()` draws empty, and there is
  no public call that leaves a page; `visible: false` hides a page's entry and
  keeps the page itself findable.
- There is no public call that opens a page either. The settings modal's
  `openPagePath(tabId, path)` (`app.setting`, not in the typings) is what
  search results use; it re-opens the tab, which calls the tab's `hide()`,
  then pushes each page of the path. Both lists use it to open a new item's
  page and to leave the page of an item just removed.
- `visible` hides a row from search as well as from view, and `aliases`
  are searched, so a field hidden by another choice is made findable by an
  alias on a row that is always shown (the runtime's Kind carries "permission
  mode"; the sharing toggle carries "panes per herdr tab").

Against 1.13.4, the `minAppVersion` first chosen (read 2026-11-11 from the release's
`obsidian-1.13.4.asar.gz`: gunzip, then `app.js` from the asar archive, whose
header is a JSON index after a 16-byte prefix): the settings modal has no
`openPagePath`, and pages are keyed by `name` only, their duplicate check
saying "Page names must be unique among siblings" with no `id`. 1.13.6 and
1.13.7 are the same (1.13.8 shipped for Android only). 1.14.4 is the first
desktop release with both: its page key is `id ?? name` and it has
`openPagePath`, as 1.14.5 does. On 1.13.x the tab still loads: the root line
is plain text, adding leaves the new row in the list, removing leaves the
"Removed" page, and a runtime or agent CLI page is keyed by its name, so
two with one name are reported as duplicate pages (not checked live). So
`minAppVersion` is 1.14.4 (ADR-0011, amended 2026-11-11).

## Agent prompts and session identity

Measured on 2026-09-14 against herdr 0.8.2 and Claude Code 2.1.266, in a
scratch pane created with `tab create` and `agent start`.

- **`agent prompt` delivers text and Enter in one operation, and the text
  arrives intact.** A three-line argument with a blank line became one `user`
  transcript line whose content was the exact string, newlines included. No
  bracketed-paste or Enter-delay workaround is needed.
- **A leading `/command` is executed as a command**, not typed as text. `/help`
  opened Claude's help overlay and `/clear`, `/exit` did what they do at the
  keyboard. Local commands that change no agent status make `--wait` fail with
  `agent_prompt_stalled` even though the command ran, so a caller must not
  read that error as "not delivered". Overlays such as `/help` stay open until
  an `esc` is sent with `agent send-keys`.
- **A prompt sent while the agent is `working` is accepted, not rejected.**
  Claude queues it and consumes it inside the running turn. The transcript
  records this as a `queue-operation` line (`operation: enqueue`, then
  `remove`) and a `queued_command` attachment, never as a `user` line, so a
  reducer that only starts turns at `user` lines never shows the queued
  prompt. The `--wait` result of the second prompt is the end of the turn
  already in flight. Only `blocked` rejects, with `agent_blocked`. (On
  2.1.318 a queued prompt that finds no further tool boundary runs as a turn
  of its own instead: "Queued prompts" below.)
- **`agent_session` appears after the first prompt, not at startup.** A freshly
  started Claude sits `idle` with no `agent_session` field until the first
  turn begins; the transcript file is created at that moment. (herdr 0.9.5
  reports it at `agent start` already; "Model, effort, permission mode and
  context" below.)
- **A new directory blocks at startup** with the workspace trust prompt:
  `agent start` returns `agent_not_ready` and the status is `blocked` with
  `launch_pending: true`. `send-keys Down Enter` clears it.
- **`/clear` rotates the session id and herdr follows within seconds.** Each
  `/clear` produced a new uuid, a new transcript file in the same project
  folder, and a new `agent_session.value`, observed before the next prompt.
- **`--resume <id>` restores the original id and appends to the original
  file.** herdr reported the resumed uuid as soon as Claude was detected,
  briefly with status `unknown`, then `idle` a few seconds later.
- **Session rotation has no event of its own.** It shows as `pane.updated`
  events carrying the new `agent_session`, bracketed by two
  `pane.agent_detected` events, one with `released: true` and `final_status`,
  then a fresh detection. A view that follows a pane must therefore watch the
  `agent_session` field on `pane.updated` for its own pane, which is the one
  exception to reacting only to status transitions.
- **Transcript line types seen in one short session:** `user`, `assistant`,
  `system` (subtype `turn_duration`), `attachment`, `queue-operation`,
  `last-prompt`, `ai-title`, `mode`, `permission-mode`, `atis-latch`,
  `file-history-snapshot`. Across all transcripts on this machine the `system`
  subtypes are `turn_duration`, `away_summary`, `local_command`,
  `informational`, `bridge_status` and `scheduled_task_fire`. No
  `compact_boundary` line exists on this machine, so its shape is unverified.
  (Since measured, 2026-11-06, 2.1.286 and 2.1.318: `compact_boundary` has
  `parentUuid: null` and names the record it continues in
  `logicalParentUuid`; the summary after it is a string `user` line with
  `isCompactSummary: true`. `informational` carries the runtime's notices —
  "Unknown command: …", "Usage limit reached · …", "Compacted while idle …".)
- **Not every string-content `user` line is a human prompt.** A background
  subagent's completion arrives as a `queue-operation` enqueue followed by a
  `user` line whose string content is a `<task-notification>` block, with
  `isMeta` unset. The human steer above, by contrast, never became a `user`
  line at all. A human prompt is therefore recognised by the
  `queued_command` attachment with `origin.kind: "human"`, or by being a
  string `user` line that is not preceded by a queue enqueue of the same
  content, not by `isMeta` alone. (Since 2.1.263 a human's line says so
  itself, `origin.kind: "human"` and a `promptSource`, and that wins over a
  pending enqueue: see "Queued prompts", #157.) The launch `tool_result` of an async
  `Agent` call holds only a "launched" notice; the report lives in the
  notification's `<output-file>` under `/tmp/claude-<uid>/…/tasks/` and in
  `<session>/subagents/agent-<id>.jsonl`. A synchronous `Agent` call puts the
  report straight into its `tool_result`. Measured 2026-09-15: all 137 async
  agent output files still on this machine are symlinks to that same
  `subagents/agent-<id>.jsonl`, so the output file is a JSONL transcript and
  its report is the last assistant text, not plain text. A background shell
  task's output file, by contrast, is a plain file holding its stdout.
- **A notification comes in any of three records, and sometimes only one**
  (measured 2026-11-06 over every transcript on this machine, 2.1.263 to
  2.1.318): its queue enqueue always; then a `user` line, or a
  `queued_command` attachment with `commandMode: "task-notification"` when it
  is taken in mid-turn (526 of 1,171), or nothing more at all (238, enqueue
  and `remove` only). Its `<summary>` says whose it is: `Agent "…" finished`
  for a subagent (also on a `SendMessage` call that resumed one), `Background
  command "…" completed (exit code 0)` / `failed with exit code N` / `was
  stopped …` for a shell command, `Monitor …` for a monitor. A background
  command's launch result opens `Command running in background with ID:`.
- **A subagent at work, and where to read it** (#147, measured 2026-11-06
  over every transcript on this machine, 693 subagents, 2.1.263 to 2.1.318).
  Each subagent keeps `<session>/subagents/agent-<id>.jsonl` (every line
  `isSidechain: true`, its own `agentId` and `timestamp`; the first a string
  `user` line holding the call's prompt) and `agent-<id>.meta.json` beside it
  (`toolUseId` = the `Agent` call, `requestShape` `background` (667) or
  `foreground` (4), `description`, `agentType`). A background call's
  `tool_result` is answered at once: `Async agent launched successfully.` …
  `agentId: <id>` …, and `toolUseResult` carries `{isAsync: true, status:
  "async_launched", agentId}`; it works until its notification. A synchronous
  call's answer comes when the subagent ends, and is the first record in the
  session to name the id, so until then its file is found only by its meta
  file (a folder listing: the local source can, herdr-core's `file.read`
  cannot). `SendMessage {to: <id>}` is answered at once, `{"success":true,
  "message":"Message queued for delivery to <id> at its next tool round."}`
  (99), `"Resuming agent …", resumedAgentId` (90), or a refusal or error
  (91); 165 notifications
  name a `SendMessage` call as their `<tool-use-id>`, so a stopped subagent a
  message reached works again with nothing in the session's records until it
  stops. Its note says so: "A task-notification fires each time this agent
  stops … the same task-id may notify more than once." No `progress` record
  is written into the session's transcript for a subagent at work.
- **Following one** (`src/native/subagents.ts`): only while a visible view
  shows the session (`SessionModelView.showSubagents`, kept 10 s after the
  last view goes) or its transcript is open; at most 8 files, working first,
  then the newest; one tail each on the session's own source, at most 1 MB per
  look (`TailOptions.budgetBytes`; herdr-core stops after the page that
  crosses it) and a look every second (`TailOptions.pollMs`, which herdr-core
  also honours: no label names a subagent's file). A subagent is working
  while its call is unanswered or launched and not notified, or when its own
  file has a line written after its latest notification.
- **The shapes a tool call's outcome comes in.** Measured 2026-09-15 over every
  transcript on this machine. A steer's queue enqueue always precedes its
  `queued_command` attachment and carries the identical string, so the two pair
  by content. An async `Agent` call's launch notice always opens with `Async
  agent launched successfully.`, which is the only thing that tells it from a
  synchronous call's report before the notification arrives. A task
  notification's `<status>` is `completed`, `failed` or `killed`. A failed call
  and one the user refused both arrive as a `tool_result` block with
  `is_error: true`. A `WebSearch` result is a string that opens `Web search
  results for query: "…"`, then one line `Links: [{"title":…,"url":…}, …]`, then
  the model's prose: the sources are there and nowhere in the call's input.
- **A process started by Claude Code can find its own transcript.** Every
  child gets `CLAUDE_CODE_SESSION_ID`, and its value matched the uuid of the
  live transcript of the session that ran the check, at
  `~/.claude/projects/<encoded cwd>/<id>.jsonl`. A test run from inside a
  session can therefore parse a real, current transcript; the file does not
  grow during the run, because the tool result that spawned it lands after
  it exits.
- **The project folder is the session's cwd with every character that is not a
  letter or a digit replaced by a dash.** Measured 2026-09-15 on all 24 project
  folders under `~/.claude/projects`, each compared with the `cwd` its own
  transcript records: `/home/lasse/.claude` is `-home-lasse--claude`, case and
  existing dashes survive. Claude Code 2.1.266 caps the name at 200 characters
  and appends `-<hash>`, the hash being `h = h * 31 + c` over the whole path,
  wrapped to int32, `Math.abs(...).toString(36)`. The cwd is the session's, not
  the process's: an agent started from one directory and working in another
  writes under the first.
- **What a bare Enter selects on each of Claude's blocking dialogs.** Measured
  2026-09-15 against herdr 0.8.2 and Claude Code 2.1.266, in a scratch pane
  started with `--permission-mode default` (this machine's Claude defaults to
  auto mode, which shows no permission dialog at all, so Bash `echo` and other
  allowlisted commands never block either). The cursor sits on the first option
  in every variant, and `agent send-keys <pane> Enter` picks it:
  - **Workspace trust prompt** (startup, `launch_pending`): first option is
    "No, exit". Enter quits Claude. Never send a bare Enter here; `Down Enter`
    trusts the folder.
  - **Write and Edit permission** ("Do you want to create b.txt?"): options
    "1. Yes", "2. Yes, and switch to accept edits …", "3. No". Enter allowed
    the write and the status went `blocked` → `done`.
  - **Bash permission** ("Do you want to proceed?"): "1. Yes", "2. Yes, and
    don't ask again for … in <cwd>", "3. Yes, and switch to auto mode",
    "4. No". Enter ran the command once, without changing any mode.
  - **`AskUserQuestion`**: the options are the question's own answers,
    "1. Tea", "2. Coffee", "3. Type something.", "4. Chat about this". Enter
    chose the first answer. Answering a question is never "Allow".
  - **Plan approval** (`ExitPlanMode`, "Ready to code?"): "1. Yes, and use
    auto mode", "2. Yes, manually approve edits", "3. Tell Claude what to
    change". Enter switches the session to auto mode, a lasting side effect.
    Never send a bare Enter here.
  So the trust prompt is the one dialog the plugin answers, with `Down Enter`
  and never a bare Enter. Tool permissions are Claude's own, decided by its
  permission mode, and a question and plan approval are the user's; the native
  view shows those three and leaves them to the terminal (the "Allow" button
  and the auto-accept setting of #99 were withdrawn on 2026-09-15 for that
  reason). The transcript shows a permission block as a dangling `tool_use`;
  plan approval as a dangling `ExitPlanMode` call; the trust prompt as no
  transcript at all. `agent_status` is `blocked` in all of them.
- **A pending question is not in the transcript.** Re-measured 2026-09-24
  against herdr 0.8.2 and Claude Code 2.1.281 (2.1.266 above read otherwise):
  the `AskUserQuestion` `tool_use` line is written only once the question is
  answered, together with its `tool_result`, whose `toolUseResult.answers`
  holds the choices. A Write or Bash permission and `ExitPlanMode` are still
  dangling `tool_use` lines written before their dialog (`ExitPlanMode` no
  longer is on 2.1.286, next item). So a `blocked` agent
  with no dangling call, past startup, is showing a question, and the
  question's text and options are only on screen (`pane.read`). The dialog
  takes keys: a digit selects an answer (toggles one, on a multi-select), and
  on a dialog with more than one question `right` then `1` submits; a
  one-question single-select dialog submits on the digit. Details and the
  probe in the docs root, `findings/native-view-session-chrome.md` and
  `findings/native-view-control-channels.md`. On 2.1.318 the question is
  dangling again ("Answering Claude's dialogs from the screen" below), and the digits-in-one-call reading
  does not hold on herdr.
- **Plan approval and the plan file (issue #148).** Read 2026-11-06 from
  this machine's transcripts. On Claude Code 2.1.286 `ExitPlanMode` is no
  longer dangling: in session `363fde6f` the call (timestamped at the
  dialog) is written after the `queue-operation` lines of the wait, together
  with its `tool_result`, so the transcript at the block ends on the landed
  `Write` of the plan file. The 2.1.266 probe (`/tmp/herdr-perm-FJK7`) still
  wrote it dangling. So a blocked agent with no dangling call may be at a
  question or at plan approval. What the transcript does give:
  - **The slug.** Once Claude names one, every message and attachment line
    carries a top-level `"slug"` (lowercase words and hyphens, e.g.
    `wondrous-roaming-charm`; one began with words from the prompt,
    `use-the-askuserquestion-tool-cozy-liskov`). 30 local transcripts have
    one, most of them sessions that never planned, so a slug is not plan
    mode. Each held a single slug; a slug change is handled by taking the
    last.
  - **The plan file** is `<config dir>/plans/<slug>.md`, written with
    `Write` before the dialog. The plan-mode reminder names it ("create your
    plan at /home/lasse/.claude/plans/wondrous-roaming-charm.md"), and the
    `plan_mode` and `plan_mode_exit` attachments carry it as `planFilePath`
    with `planExists`. Only the two plans of this machine's `~/.claude/plans`
    exist, both matching their session's slug. Claude's `plansDirectory`
    setting, unset here, would move it; that is not followed.
  - **Plan mode.** The `plan_mode` attachment on entering (after an
    `EnterPlanMode` call, or after a prompt sent in plan mode, whose user
    line carries `"permissionMode":"plan"`), `plan_mode_exit` on leaving
    after approval, and the `permission-mode` lines Claude writes at each
    flush with the mode then. A rejected plan leaves the mode at `plan`.

  The session model (`src/agents/claude/planFile.ts`) follows the last slug and the
  last word on the mode from the lines it reads, and while the pane is
  `blocked` in plan mode, on no runtime request and no kind other than
  `permission`, reads the plan file three levels above the transcript
  (`CLAUDE_CONFIG_DIR` included, #132) through the transcript's own source:
  a slug of any other shape is never read. The card shows it as Markdown
  when no call dangles. herdr names no block kind, so a question asked in
  plan mode after a plan was written shows that plan; the card says to
  answer in the terminal either way. herdr over SSH has no transcript source
  and reads nothing; herdr-core over SSH reads the file with `file.read` on
  its own machine, as it reads the transcript.

## Images in prompts

Measured 2026-11-06 (#144) against herdr 0.9.5, hc 0.1.18 and Claude Code
2.1.318, in `oh-test-*` panes in a `/tmp` folder with 64x64 one-colour PNGs
and one-word prompts, checked against Claude's answers and the transcript.

- **A terminal Claude attaches an image when a bracketed paste is exactly
  paths to image files.** `ESC[200~/tmp/x/blue.png ESC[201~` became
  `[Image #1]` in the input within a second. Two paths separated by a space
  in one paste became two images; a path with a space in it attached when
  the space was escaped with a backslash (`/tmp/x/sp\ ace/x.png`), the way a
  terminal writes a dropped file. A paste of a path followed by words stayed
  text.
- **A path in an ordinary prompt is not an attachment.** `herdr agent prompt`
  with "… this image: /tmp/x/red.png" was typed as text; Claude read the file
  with its `Read` tool and the image arrived as a `tool_result`, not in the
  prompt.
- **The text after the paste lands in the same input, and its Enter sends
  both as one prompt.** herdr: `pane.send_text` with the paste, then
  `agent.prompt` with the text, back to back with no wait (the second call
  took about 400 ms). `agent.prompt` with empty text is refused
  (`empty_agent_prompt`, "agent prompt must not be empty"); a picture alone is
  sent with `agent.send_keys ["Enter"]`. While Claude worked, the same pair
  was queued: the enqueue's `content` is the text block as written
  (`[Image #5]Queued: …`), and the steer arrives as a `queued_command`
  attachment whose `prompt` is an array of blocks, the image among them.
- **Claude reads the file when the paste lands.** A file removed right after
  `agent.prompt` returned was in the transcript all the same. The plugin
  writes herdr's images to `<tmpdir>/gjetr-images/` (mode 0600) and
  removes them a minute after the send. Only a local herdr shows the native
  view, so that folder is the agent's machine.
- **herdr-core has no raw-input method, and `terminal.send` cannot carry the
  paste**: it presses the submit key itself and strips an embedded
  `ESC[201~` (finding `herdr-core-api`). What worked: `terminal.put
  {terminal, name, data}` writes the image beside the terminal on its own
  machine and answers `{path, bytes}`
  (`~/.local/state/herdr-core/default/files/<terminal>/<name>`, removed with
  the terminal by `terminal.rm`); one `terminal.attach {cols, rows, history:
  0, resumed: true}` at the terminal's own grid, an AUTOMATIC_INPUT frame
  with the bracketed paste of the paths, CLOSE; then `terminal.send {text}`.
  That CLOSE puts a terminal started at another size than 200x120 back to
  200x120 when nothing else holds it, so the paste is refused there before
  anything is typed or sent (#172, "Screen access, as built").
  Back to back with no waits the images still attached, though Claude placed
  their `[Image #N]` after the text (it resolves a paste asynchronously).
  `terminal.send` with empty text pastes nothing and presses Enter, which sent
  the picture alone. A core whose `hello` lacks `automatic_input` (0.1.17)
  gets the paste as DATA, which counts as a person typing, so hc holds the
  following `terminal.send` for its 3 s quiet period; not measured there, and
  whether 0.1.17 has `terminal.put` is not known (the plugin asks `hello`'s
  `methods` and says why not when it is missing).
- **`claude -p` in stream-json takes image content blocks** in the user
  message, `[{type: "text", text}, {type: "image", source: {type: "base64",
  media_type, data}}]`; the answer named the colour.
- **What the transcript holds.** The prompt is a `user` line of blocks: the
  text (with the `[Image #N]` stand-ins where the TUI showed them; none for
  stream-json), then one `image` block each, base64 with `media_type`. The
  next line is an `isMeta` `user` line of `[Image: source: <path>]` text
  blocks, one per image (stream-json: a path under
  `/tmp/claude-<uid>/<project>/<session>/images/`). The reducer drops the
  stand-ins from the prompt it shows, and an image entry records only the
  line's uuid and the image's index there; the view reads the bytes from the
  file when the thumbnail comes into view (`transcriptImage`).

## Queued prompts

Measured 2026-11-06 (#150) against herdr 0.9.5, hc 0.1.18 and Claude Code
2.1.318 on haiku: a TUI Claude in an `oh-test-*` herdr tab and hc terminal
(cwd under `/tmp`), and `claude -p` in stream-json, each running a long
foreground Bash call while prompts were sent behind it. Details and the
probes are in the docs root, `findings/queued-prompts.md`.

- **herdr and herdr-core have no queue.** A prompt sent while Claude works
  (`agent.prompt`, `terminal.send`) is typed into the TUI at once, and from
  then on it is Claude's. Neither has a method to list, cancel or reorder
  input. herdr's `agent.prompt` has no idle guard; hc's `terminal.send` takes
  `if: "idle"`, which refuses a working terminal with `status_mismatch` and
  types nothing.
- **The TUI shows what it has queued.** Each queued prompt is a `❯ <text>`
  row above the spinner, followed by `ctrl+enter to send now`; the empty
  input reads `Press up to edit queued messages`.
- **Up takes every queued prompt back into the input**, joined by newlines,
  and the transcript writes one `queue-operation` `popAll` per prompt with
  its content. There is no way to take back one. Enter queues the input again
  as a single prompt.
- **Clearing the input is no discard while Claude works.** Esc, and Ctrl+C,
  interrupt the turn even with text in the input; `Esc Esc` in one
  `send-keys` call clears the input only at idle (and on an empty input opens
  the rewind menu); two separate `esc` calls are not a double Esc. `ctrl+u`
  deletes to the start of the current line only.
- **Esc does not take a queued prompt back.** It interrupts the turn, and the
  queued prompt runs next as a turn of its own.
- **Ctrl+Enter sends the queue in now**, through `agent.send_keys
  ["ctrl+enter"]` and `terminal.keys ["ctrl+enter"]` alike. It does not
  interrupt: a running foreground Bash call was moved to the background (its
  `tool_result`: "Command was moved to the background … so that a message
  that arrived while it was running can reach you; it was not interrupted")
  and the prompt taken in at once.
- **Where a queued prompt goes.** Taken in at the next tool boundary: a
  `remove` with `reason: "absorbed_mid_turn"` and a `queued_command`
  attachment, the steer. When the turn ends with no further tool call (a
  tool-less answer, an interrupt) it runs as a turn of its own: `enqueue`,
  `dequeue` (no content), then a string `user` line with `promptSource:
  "queued"` and `origin.kind: "human"`, and no attachment. Over all
  transcripts on this machine (2.1.263–2.1.318): 331 such lines; `remove`
  reasons `absorbed_mid_turn` (996), `delivered_to_agent` (26),
  `agent_stopped` (1); `popAll` 9. A prompt typed at an idle TUI has
  `promptSource: "typed"`, a stream-json one `"sdk"`. Until #157 the
  parser dropped the `"queued"` line, because its enqueue was pending, and
  kept the enqueues of a `popAll`, so the same words typed later were
  dropped too. Now a line that says a human sent it (`origin.kind: "human"`,
  or `promptSource` `typed`, `queued`, `sdk`) is a prompt and spends its
  enqueue whatever is pending; `remove` and `popAll` spend the entry they
  name; and dequeues, which name none, spend the pending entries once they
  are as many as the entries (a `dequeue` is not always the oldest entry: 47
  of 1,434 on this machine took another). Over every transcript here this
  shows 329 more prompts and loses none (three turns that had
  no prompt now show theirs), and a line-by-line read agrees with
  a whole-file one. Fixtures: `queued-own-turn`, `queue-pull-back`,
  `queue-cancel` under `tests/fixtures/transcripts/`.
- **Stream-json addresses queued messages by uuid.** `system:init` lists
  `interrupt_receipt_v1`, `interrupt_cancel_queued_v1`,
  `interrupt_send_now_v1`, `interrupt_requeue_taken_v1` and
  `msg_lifecycle_v1`. A user line carrying `uuid` gets `command_lifecycle`
  lines with `command_uuid` and `state` `queued`, `started`, `completed` or
  `cancelled`; a `result` names what it answers in `user_message_uuids`.
  The CLI's schema (2.1.318) adds the terminal states `discarded` and
  `refused`, gives exactly one terminal state per message, and sends the
  stopped turn's `cancelled` lines after its `result`. The `claude` kind
  sends every prompt with a uuid and follows these (#158).
  - A message absorbed into the running turn shares its `result`: prompts A
    and B gave one `result` with `user_message_uuids: [A, B]`, so results
    are not one per message.
  - `control_request {subtype: "cancel_async_message", message_uuid}`
    answered `{cancelled: true}` and a `cancelled` lifecycle, and the message
    never ran; asked again, `{cancelled: false}`. The transcript records the
    cancel as a bare `dequeue`.
  - `control_request {subtype: "interrupt", send_now: true, message_uuid}`
    answered `{still_queued: [B], send_now: "stopped"}`: the running turn was
    aborted (`aborted_tools`, the Bash call killed) and B started as its own
    turn.
  - A plain `interrupt` answered `{still_queued: [B]}`, and B ran next.
  - Edit has no operation: cancel, then write the new text, which joins the
    back. User lines also take `priority: 'now' | 'next' | 'later'` (SDK
    0.3.318 types; not measured).

So Edit and Discard of a prompt already handed over exist only on the
`claude` kind. On herdr and herdr-core a queue the user can act on has to be
held by the plugin, sent when the agent leaves `working`, with Send now as
the one act that hands a prompt over during a turn.

- **hc's `if: "idle"` refuses a `done` terminal.** `terminal.send {if:
  "idle"}` matches the program's own state exactly, and `if` takes only
  `idle` or `working`. Claude reports `done` after a turn and stays `done`
  until it is prompted again (20 s later still `done`), so a guarded send
  right after a turn answered `status_mismatch` "t48 is done, not idle",
  "nothing was typed" (measured 2026-11-06, hc 0.1.18, Claude Code 2.1.318).
  The plugin's `idle` on herdr-core may be the program's `done` with the
  turn seen (`hcAgentStatus`), so the guard is chosen from the program's
  state, read with `terminal.get`, not from the view's.

### Queued prompts, as built (#159)

The plugin holds the queue for every kind (`src/native/promptQueue.ts`), and
the native view draws it above the prompt box (`src/native/queueRows.ts`).

- **Holding.** A prompt typed while the agent is `working`, or behind rows
  already waiting, becomes a row and is not sent. Edit puts its text (before
  any draft) and images back in the box; Discard drops it. Both are local.
- **Delivery.** Oldest first, when the status is `idle` or `done`, one per
  turn: a row handed over waits for the `working` its turn brings, and only
  that turn's end lets the next one go. One that starts no turn (a local
  `/command`) lets the next go after 10 s. `blocked` (a dialog, or Claude's
  pickers, #169) and `unknown` send nothing, and the session bar suspends
  the queue while it drives a picker. The sender is told the row is held
  (`PromptSendOptions.held`):
  - herdr: `agent.prompt` as always; `agent_blocked` keeps the row.
  - herdr-core: `terminal.get` first; `working` or `blocked` keeps the row
    with nothing typed; `idle` sends with `if: "idle"`, whose
    `status_mismatch` keeps the row; `done` sends unguarded (above). A row
    with images is never guarded, since its paste goes before the send.
  - `claude`: the stdin line under its uuid, as any prompt (#158).
  A refusal of that kind is silent and waits for the next transition; any
  other failure stays on the row with its error and a notice, out of the
  automatic order, and the rows behind it go from the next transition.
- **Send now** hands the row over at once, mid-turn too, with
  `SEND_NOW`: `agent.prompt`, `terminal.send` unguarded, or the stdin line.
  Claude takes it in at its next tool boundary; it does not break into a
  running tool. Disabled while `blocked`. A break-in variant is one field on
  `PromptSendOptions` (`breakIn`) set in `SEND_NOW`, and one branch per
  sender: `ctrl+enter` keys after the prompt on herdr and herdr-core, or the
  `interrupt {send_now, message_uuid}` control request on the `claude` kind.
- **Queued in Claude.** What Claude holds itself (typed in the terminal, or
  sent now) is drawn from the parser's pending enqueues
  (`ConversationState.pendingQueue`, #157) as "Queued in Claude.", with no
  actions, while the agent is `working` or `blocked` only: at rest Claude's
  queue has run, and an entry still pending is a record the parser could
  not pair.
- **Lifetime.** Per runtime and pane, in memory (`PromptQueues` in
  `src/main.ts`). Rows outlive a view's detach and a reconnect; while a
  queue has rows it holds the pane's session model, so they go out with no
  view open. A rotation (`/clear`) keeps them, and so does a pane whose
  agent has gone: they wait, and the user can edit or discard them. A plugin
  reload drops them, as it drops the draft in the box: decided for #159,
  since what was not sent is a draft.

## Turn times, and work Claude resumes on its own

Measured 2026-11-06 for #139 with Claude Code 2.1.318 (`claude -p --model
haiku` in `/tmp/oh-test-stophook`, a project Stop hook that blocks once;
recorded as `tests/fixtures/transcripts/resume-*.jsonl`), and a scan of
this machine's 2.1.286 to 2.1.318 transcripts for replies after an
`end_turn` with no prompt between.

- **Every record carries `timestamp`.** A turn's `ts` is its opening
  record's (the prompt); `endTs` its newest main-chain reply before any
  resumed work. The duration shown is `endTs - ts`, wall time, so it
  includes time blocked on the user, unlike `turn_duration.durationMs`
  (session chrome finding §4). `claude -p` writes no `turn_duration`.
- **An answer ends with `stop_reason: "end_turn"`**; every line of one
  message carries it. A main-chain reply with another message id after it,
  with no prompt, steer or `/clear` between, is work resumed on its own.
- **A blocking Stop hook** writes an `isMeta` `user` line `Stop hook
  feedback:\n<reason>`, a `hook_blocking_error` attachment (`hookEvent:
  "Stop"`, `blockingError.blockingError` the reason), then
  `stop_hook_summary` with `preventedContinuation: false`; the next reply is
  the hook's work.
- **A task notification** after the answer is an `enqueue` (its time is when
  it reached Claude), a `dequeue`, and a `user` line with `origin.kind:
  "task-notification"`, `promptSource: "system"`; the reply follows.
- **Another session's message** (a subagent's hand-back) is an `isMeta`
  `user` line with `origin.kind: "peer"` and `origin.name`; "Background
  command … failed with exit code …" is an `isMeta` line too (seen on
  2.1.286). The scan found no hook context after an answer.

The parser keeps the turn the prompt's: a `ResumeEntry` (`cause` `hook`,
`notification`, `meta` or `other`, the cause's first line, its own `ts` and
`endTs`) marks where the resumed work starts (`src/agents/claude/resume.ts`),
so turn ids and heading indexes do not move. The turn draws its prompt time
and the answer's duration in one line over the prompt, and each resume a
divider with its cause, time and duration; a duration shows once that work
is over.

## Answering Claude's dialogs from the screen

Measured 2026-11-06 for issue #151 against Claude Code 2.1.318, herdr 0.9.5
and hc 0.1.18, in `oh-test-*` panes running `claude --permission-mode default`
in `/tmp` folders. The measurements, key by key, are the finding
`answering-on-screen` in the docs root; the proposed design is ADR-0009. The
screens are recorded in `tests/fixtures/screens/claude-2.1.318/` with an
index. The waiting card answers them on herdr and herdr-core (#166, below);
these are the facts it relies on.

- **What is in the transcript while a dialog is up.** `AskUserQuestion`:
  a dangling `tool_use` with the full `input.questions` (checked while the
  dialog was up; 2.1.281 wrote it only when answered). Bash and Write
  permissions: dangling, as before. `ExitPlanMode`: not written until
  answered, then call and result together (as on 2.1.286). Trust: no
  transcript. So on 2.1.318 a blocked pane with no dangling call past
  startup is plan approval or an unknown dialog, never a question.
- **What hc reports.** Claude's OSC 7501 status carries the request in
  `msg`: question `kind: question`, `msg: "answer: <question> (A · B · C)"`;
  Bash `kind: permission`, `msg: "approve Bash: <command>"`; plan approval
  `kind: permission`, `msg: "approve plan"`. At the trust prompt the status is
  `null`: Claude reports nothing before trust, so hc never says `trust`.
- **Reading the screen.** herdr `pane.read {source: visible, format: text}`
  and hc `terminal.read {lines: 0}` both show the dialog with its cursor
  (`❯`) and ticks (`[✔]`, `☒` in the tab bar) as text; colour is not needed.
  herdr's `revision` in the read result did not change while a text row was
  typed into, so it is not a screen version; hc's read has none. A
  dialog's identity is its content.
- **Telling the dialogs apart.** Question: hint `Enter to select · ↑/↓ to
  navigate` (`Tab/Arrow keys to navigate` with several questions), rows
  `N. label` with the description on the next line, then `Type something.`
  and, under a rule, `Chat about this`; multi-select adds a tab bar
  `←  ☐ header  ✔ Submit  →`, `[ ]` boxes and an unnumbered `Submit` row.
  Review: `Review your answers`, ` ● question` / `   → answer`, `1. Submit
  answers`. Permission: `Do you want to proceed?` (Bash) or `Do you want to
  create <file>?` (Write), hint `Esc to cancel · Tab to amend`. Plan:
  `Ready to code?`, `Would you like to proceed?`, the hint ending in
  `~/.claude/plans/<slug>.md`. Trust: `Accessing workspace:`, the folder,
  `No, exit` / `Yes, I trust this folder`, hint `Enter to confirm`.
- **Option 2 of a permission is not one thing.** Bash `python3 …`: "Yes, and
  don’t ask again for: python3 *", which wrote `Bash(python3 *)` to the
  folder's `.claude/settings.local.json`. Bash `touch one.txt`: "Yes, and
  always allow access to <folder> from this project", which wrote no settings
  file. Write: "Yes, and switch to accept edits … for this session
  (shift+tab)". Option 3 on Bash switches to auto mode.
- **Keys.** Single-choice question: a digit, or `down`s and `enter`, answers
  at once. Multi-select: `enter` toggles the row under the cursor and leaves
  the cursor; `right`, or `down` `enter` on `Submit`, opens the review, where
  `enter` submits. Several questions: a digit per tab, then the review. Own
  answer: move to `Type something.`, type, `enter` (single) or `down` `enter`
  (multi; typing ticks the row). Permission: digit, or move and `enter`; deny
  with `esc`; deny with feedback is `No`, `tab` (the row becomes "No, and tell
  Claude what to do differently"), text, `enter`. Plan: `2` approves with
  manual edits, `1` with auto mode; row 3, text, `enter` rejects with
  feedback and Claude replans; row 3, text, `shift+tab` approves **and
  switches the session to auto mode**. Trust: `down` `enter`. `esc` on a
  question or permission writes a rejected `tool_result`.
- **Text goes only onto a text row.** Text sent with the cursor on an option,
  or on the Bash `No` row before `tab`, was ignored; a single digit there
  would answer. herdr `pane.send_text` types exactly. hc `terminal.keys`
  lowercases letters (`A` → `a`; capitals need `shift+a`, space is `space`),
  and `terminal.send --force` pastes and presses Enter after about 5 s, which
  on a multi-select text row unticked it. One AUTOMATIC_INPUT frame on a
  `terminal.attach {cols, rows, history: 0, resumed: true}` at the terminal's
  own grid typed `Mango, Ripe 2` exactly and left the size at 200x120.
  `ctrl+u` empties a text row.
- **herdr merges printable keys in one `agent.send_keys`.** `["1", "3"]` on a
  multi-select toggled nothing, the same digits in two calls toggled both,
  `["4", "Down"]` did both. hc's `terminal.keys` spaces keys 30 ms apart and
  `["1", "3"]` toggled both.
- **Confirmation.** Every answer cleared its dialog from the screen within
  about a second. The next dialog can look the same: after a deny with
  feedback a new Bash permission with the same options came up within
  seconds, differing only in the command. The transcript is the authority: a
  question's `toolUseResult.answers` (multi-select joined with `, `, a typed
  answer containing a comma quoted), a permission's `tool_result`
  (`is_error: true` with the user's words for a denial), the `ExitPlanMode`
  call and result. hc's `terminal.keys` replies at once with the status from
  before the key (`{status: "blocked", turn}`); `msg` names the next request
  1-3 s later, and `turn` advances on every status change.
- **Screen access, as built (#164).** `ScreenAccess` (`src/native/screenAccess.ts`):
  `read`, `press` one key, `type` text; the herdr and herdr-core kinds supply
  it through `RuntimeKindAdapter.screen`, the `claude` kind has none. Keys
  are one spelling for both runtimes: `up down left right tab shift+tab enter
  esc ctrl+u` and the digits 1-9, and one letter, `s`, which only the
  session settings driver presses (#169; herdr's `agent.send_keys ["s"]` and
  hc's `terminal.keys` both delivered it to Claude's pickers, 2026-11-06).
  The answer driver presses no letter. Measured 2026-11-06 (herdr
  0.9.5, hc 0.1.18, `oh-test-screen*` in `/tmp`): herdr takes these
  lowercase names (`pane.send_keys` into `cat -v` gave `^[[B ^[[A ^[[D ^[[C`,
  `^[[Z` for `shift+tab`, `^[` for `esc`; `agent.send_keys ctrl+u` emptied
  Claude's composer); `agent.send_keys` on a pane with no agent detected
  answers `agent_not_found`; `pane.read` answers `{type: "pane_read", read:
  {text, revision, …}}`. hc's `terminal.keys` gave the same bytes for the
  same names. Typing `Mango, Ripe 2 — ✔` through the built code arrived
  exactly on both (herdr `pane.send_text` into Claude's composer; hc the
  resumed attach into `cat -v`), the hc terminal stayed 200x120 and the herdr
  pane's viewport 62 rows. `HcClient.input` refuses, attaching nothing, when
  `terminal.get` gives no `cols`/`rows`: on a core without AUTOMATIC_INPUT
  the bytes go as DATA, which makes the attach the size leader at whatever
  grid it named. Text with a line break or any C0, DEL or C1 character is
  refused before anything is sent. Remote (herdr over SSH, hc on another
  machine) is the same calls over the runtime's own client; not run live.
  **The typing attach does not keep a size the terminal was started at.**
  Found by `npm run record-screens` (#168): a terminal started with
  `terminal.run {size: 60x40}` read 60 columns wide until the first
  `HcClient.input`, and 200 wide from then on. Measured 2026-11-06 (#172, hc
  0.1.18, `cat -v` and `od` in `oh-test-172*` terminals in `/tmp`, sizes read
  with `terminal.get`): **it is the close, not the input.** A terminal
  started at 60x40 or 90x30 went to 200x120 when any attach closed with no
  other viewer that is not an observer left on it: a resumed attach at its
  own grid that sent nothing, one that sent AUTOMATIC_INPUT, one that sent
  DATA, and an observer. While open, a resumed attach that sent
  AUTOMATIC_INPUT kept 60x40 (and 90x30 for 2 s); one naming 50x20 made it
  50x20. A viewer that is not an observer held across the typing attach kept
  the size through its close: a control attach at 70x20 (the plugin's tab),
  a resumed one at 60x40, and a real `hc attach` in a 90x30 pty; each put the
  terminal back to 200x120 when it closed in turn. A held observer did not
  (60x40 went to 200x120 on the typing attach's close). `terminal.keys`
  never changed the size. A terminal at 200x120 is unaffected. So hc puts a
  terminal back to its headless size when the last viewer that is not an
  observer leaves, and the size `terminal.run` started it at is not its
  headless size. The 0.1.18 source says the same (`viewers.rs`: `detach`
  calls `apply_size`, whose leader is the viewer that is not an observer
  with the latest `active_at`, a resumed one that never acted included, and
  with none the config's `headless = "COLSxROWS"`, default 200x120; that is
  also why a lone resumed attach naming 50x20 resized). There is no method
  that sets a size without a viewer, so
  nothing can restore it (recorded as an hc bug in the finding
  `herdr-core-api`). Every viewer of a terminal started at another size,
  this plugin's observe tabs included, ends with the same reset; #172 keeps
  only typing from causing it.
  **What typing does about it (#172).** `hcScreenAccess.type` sends text
  whose every character has a key name as one `terminal.keys` call
  (`hcTextKeys`), which never touches the size. hc 0.1.18 names only the
  unshifted keys of a US layout: ``a-z 0-9 , . ; - / \ ' [ ] = ` ``, a capital
  as `shift+<letter>`, a space as `space`; `:`, `_`, `!`, `?`, `"`, `(`,
  `)`, `{`, `<`, `@`, `#`, `+`, `~`, `|`, `æ`, `é`, `—`, `✔`, `€` and emoji
  are `unknown key`, and `shift+1`, `shift+;`, `shift+/` type `1`, `;`, `/`
  (`od` on a raw tty). ``Mango, Ripe 2; a-b/c\d 'e' [f] = `g`.`` arrived
  exactly in Claude 2.1.318's composer at 60x40, which stayed 60x40. The call
  answers once its keys are in (20 keys in about 620 ms), so an `enter`
  pressed after it lands after the text. Other text, and an image's
  bracketed paste, go through `HcClient.input`, which refuses, attaching
  nothing, a terminal not at 200x120 unless one of this plugin's own
  attaches that is not an observer is open on it (`holdsViewer` in
  `src/hc/streams.ts`, by core id and terminal address; each terminal tab
  dials its own connection). A viewer outside the plugin keeps the size too,
  but cannot be seen, so a terminal only it holds is refused; and a core
  whose headless size is configured otherwise than 200x120 is not known
  either. Measured live with the built code: on 60x40 and 90x30 with nothing
  attached, a keyable answer typed and `Ripe — ✔` and an image with text
  were refused, the size unchanged; at 90x30 with a control attach held both
  went through, the paste and the text arriving, the size unchanged; at
  200x120 both went through.
- **Narrow screens (#163).** Measured 2026-11-06 at 60 and 90 columns
  (herdr 0.9.5 pane held at size by a `terminal session control` client, hc
  0.1.18 terminals started with `terminal.run {size}`; fixtures `*-60-*`,
  `*-90-*`). Every part of every dialog wraps, by words, or mid-word in a
  path (`…/a-ra` / `ther-long-name`, the plan file `~/.claude/pl` /
  `ans/<slug>.md`). Continuation lines sit at the column the row's text
  starts at: question options and typed answers at 5 (single) or 9
  (multi-select, behind the box), **so a wrapped label and the description
  under it share one indent** and only the request can say where one ends;
  permission rows at 6, the amended `No, …` row at 10; plan row 3 at 8,
  where its `shift+tab to approve with this feedback` line also sits. A
  wrapped question, and a wrapped Bash command, get a `│ ` gutter; so does a
  wrapped question on the review, though one at 60 columns wrapped without
  it. The plan hint breaks after `·`, leaving the path on a line of its own.
  `tab` on a permission's `No` shows the placeholder `No, and tell Claude
  what to do differently` and the hint loses `· Tab to amend`; typed words
  replace the placeholder after `No, `. **A torn repaint stays on screen:**
  with a two-line typed answer on the multi-select's own-answer row, moving
  down to `Submit` left `❯    Submitrden` (herdr at 90, hc at 60), the
  answer's last line dropped and its end written after `Submit`; the same
  step at the other two sizes drew cleanly. Reached through `right` instead,
  the review is what states the answer. Write and Edit show the file
  relative to the session's folder (`b.txt` for a `file_path` inside it).
- **The parser, as built (#163).** `parseClaudeScreen`
  (`src/agents/claude/screenDialog.ts`, behind `AgentFormat.screenDialog`)
  reads a screen into `question`, `review`, `permission`, `plan`, `trust`
  or `unknown` (`src/agents/screenDialog.ts`). A dialog is the region under
  a `─` rule down to the last line; rules are tried from the bottom up and
  only a region that is wholly one dialog counts, every line accounted for,
  one cursor, rows numbered from 1. Text is kept per screen line and
  compared with `wrappedEquals`, which allows a run of spaces and one line
  break, or nothing, at each wrap point and nothing else.
- **The answer driver, as built (#165).** `ScreenAnswerer`
  (`src/native/screenAnswer.ts`) takes a runtime's `ScreenAccess` and an
  agent format's reader. Every read is matched against the request
  (`matchScreen`) and, before keys, hc's status `msg` (`statusAgrees`);
  moves go one key per call, then reads every 100 ms until the screen shows
  the intended state (3 s, never repeated); a commit key goes alone after a
  read that showed it; the final key is followed by reads for 1.5 s and the
  transcript's result (`receiptAgrees`). No digit is pressed, and no lone
  digit is typed. A plan is matched by its slug and by the plan lines the
  card's read showed, a Write or Edit by its file and the lines between the
  dotted rules (`withShown` completes the card's request from
  `ScreenAnswerer.inspect`). A key that has not shown keeps the pane locked
  and the transcript watched until the screen has been unchanged for 4.5 s
  since the key and its last change (hc's 3 s hold plus the time a key takes
  to show), at most 15 s, and the outcome says whether it may still land; a
  request gone after a move or typed words is judged by the transcript too.
  Any commit key, a toggle or a tab's answer included, ends cancelling. These
  bounds are design (ADR-0009 §4), not measured: hc's hold was not provoked
  live. Run live
  2026-11-06 through the built code on herdr 0.9.5 and hc 0.1.18
  (`oh-test-ans*` in `/tmp`, Claude Code 2.1.318, haiku), each answered
  and judged against the transcript in 0.3-1.7 s: a single choice (`down`
  `enter`), a multi-select with two ticks and the typed `Mango, Ripe 2`
  through the review, Bash allow once (`enter`), Bash deny with feedback
  (`down`×3 `tab`, the words, `enter`), plan reject with feedback (`down`
  `down`, the words, `enter`; Claude replanned under the same slug), plan
  approve with manual edits (herdr and hc); a Bash request matched against
  another command was refused with nothing sent, on both.
- **Re-checked after the review fixes (#165), 2026-11-06**, through the
  built driver on herdr 0.9.5 and hc 0.1.18 (`oh-test-fix165*` in `/tmp`,
  Claude Code 2.1.318, plan mode, haiku), each outcome against the
  transcript: feedback `2` refused before any read, nothing sent; an answer
  without the plan's lines refused; reject with feedback typed and sent; on
  the replanned dialog (same slug, `c.txt` became `d.txt`) the card that
  showed the first plan was refused, "the plan shown is not the plan the card
  showed", nothing pressed, and a card from a fresh `inspect` approved it;
  the Write that followed, under its titled rule, was refused for other
  content and allowed as read, and `d.txt` held `plan`. Two transcript facts
  from it: on herdr the rejected `ExitPlanMode` and its result were written
  only when the replanned dialog was answered, about 15 s later, so the
  driver reported `moved-on` (on hc they were written at once and it reported
  `answered`); and in one of three runs the Write call was not in the
  transcript while its dialog was up, for over a minute, so a Write card may
  have no call to take its id and input from, as a question's often has not.
- **The arrows on a question's own-answer row move within the words.** With
  the cursor on the multi-select's text row (typed or not), `right` did not
  change tab on either runtime; `up` to an option row and then `right`
  opened the review, the typed words kept. So the driver leaves the text row
  upwards before `left`/`right`, and never goes down onto `Submit`.
- **The dangling `AskUserQuestion` is not reliably there.** In four of five
  questions asked live (both runtimes), the transcript had no `assistant`
  line with the call while the dialog was up, for over a minute; the call
  and its result were written together on the answer, as on 2.1.281. A Bash
  call was written about half a second after its dialog showed. A card that
  builds a question's request from the transcript has none to offer most of
  the time; hc's `msg` names the question and labels, not headers,
  descriptions or `multiSelect`.
- **What the transcript says after an answer**, as the driver judges it:
  `The user answered: "<question>"="<answer>". …` or `Your questions have
  been answered: …` (both seen on 2.1.318), with `toolUseResult.answers`; a
  typed answer with a comma is quoted inside unescaped,
  `"Which fruits do you like?"="Apple, Cherry, "Mango, Ripe 2""`. A denial
  or rejected plan starts `The user doesn't want to proceed with this tool
  use.` and carries `the user said:\n<words>`; an approved plan starts
  `User has approved your plan`.
- **After a plan is approved, a titled rule sits under the next dialog.** The
  Write permission that followed showed, below its hint line, a rule ending
  in a name (`──── create-d-txt-file ─` on herdr, `──── create-d-txt-plan ─`
  on hc, the same run's two sessions), as the screen's last line. The parser
  drops a rule of that shape, a lowercase hyphenated title, only as the last
  line; anywhere else, or with another title, the screen stays `unknown`
  (fixtures `*-write-after-plan`).
- **The waiting card, as built (#166).** On a herdr or herdr-core pane whose
  agent's format reads its screen, a blocked card reads the screen once per
  block (`src/native/screenCard.ts`, `WaitingCardView`): which dialog is up
  decides the card, whatever the runtime's status said (herdr cannot tell a
  question from plan approval; the screen can). The request is the dangling
  call when the screen matches it, else the one the screen shows (a question
  with one tab, a Bash command, a Write or Edit file), then
  `ScreenAnswerer.inspect` and `withShown`; that read is what the card shows
  and what every answer must find again. Labels are the screen's; permission
  row 2 is offered unless it switches to auto mode, plan rows 1 and 2 carry
  their labels into the answer. The plan file (#148) is shown as Markdown only
  when its letters and digits are the screen's plan lines; otherwise the card
  shows the screen's lines. hc's status `msg` reaches the card as
  `PaneSnapshot.blockMessage`. A press runs through one driver per runtime
  and agent, shared by every tab (`ScreenAnswerers`); its receipt is the
  session model's transcript: the card's call by id, else the first call
  with the same request written after the press, or open at it
  (`transcriptMark`: the newest turn and its entry count at the press, a
  position, since the model holds a page of turns and an older identical
  call can enter it later). A label read off a question's screen is counted
  in cells by xterm.js's Unicode 11 table, raised for later wide ranges
  (`src/native/cellWidth.ts`); one with an emoji sequence is not read. The
  card's reads and timers are window timers, cancelled with the card, and a
  view that detaches drops the card, so the next attach reads afresh.
- **The trust prompt's folder, measured 2026-11-06** (Claude Code 2.1.318,
  herdr 0.9.5, hc 0.1.18): the prompt names the folder absolute, never with
  `~` (a folder in the home directory read `/home/lasse/oh-test-…`), and with
  symlinks resolved (started in `/var/tmp/oh-test-…-link`, a link to
  `…-real`, it named `…-real`). hc's `terminal.get` gave that resolved path as
  `foreground.cwd` (its `cwd` kept the link), and herdr's `pane.get` gave it
  as `cwd`. `/tmp` itself is trusted on this machine (no prompt there), so
  trust checks run in `/var/tmp`.
- **On hc Claude draws the trust prompt twice.** Read every 200 ms from start,
  the prompt showed about 0.3 s after `terminal.run`; a `down` sent at once
  showed (`❯ Yes, I trust this folder`) and 0.2 s later the prompt was drawn
  again with the cursor back on `❯ No, exit`, where it stayed. A `down` sent
  0.3, 0.6, 1 or 2 s after the prompt showed stayed. An `enter` meant for
  "Yes" can land on "No, exit", which exits Claude, so the trust answer waits
  until the prompt has been read on reads at least 1.5 s apart.
- **Trust through the driver, as built (#167).** "Trust new folders
  automatically" is the tab's (`src/native/trustWatch.ts`): while the pane
  runs Claude, has no session and is `blocked` (herdr) or reports nothing
  (hc), the tab reads its screen once a second, at most 60 times per start of
  the agent, and answers `down` `enter` through the shared driver when
  `inspect` found the prompt for the pane's folder, exactly, as above. It
  reads the pane by `SessionWatcher.glance`, what the runtime last reported
  and nothing else: herdr's `snapshot` reads the Claude process
  (`pane.process_info`, then its environment) of a pane with a session,
  which only a followed pane may cost. With the setting off it reads nothing.
  The agent is the one running now: on hc the foreground program (a shell
  once Claude exits, whatever status hc kept), else the row's kind; a pane
  with none is not read and starts the next count. One press per prompt,
  claimed plugin-wide (`ScreenAnswerers.claimTrust`) by the watch or a
  card's button, whichever presses first; the claim goes back only when
  nothing was sent, the session starts, or the agent is gone. The receipt is
  the session starting (a session, or `idle`, `working`, `done`); a key that
  did not take is a notice, never a second press from either. The waiting
  card's trust button is offered only once its reads found the prompt for the
  pane's folder on two reads 1.5 s apart, with none between that did not.
- **Run live through the card's own code (#166, #167), 2026-11-06**, herdr
  0.9.5 and hc 0.1.18, Claude Code 2.1.318 (haiku), the native surface and
  its waiting card driven by a session model read from the real transcript:
  a single-choice question (`Coffee`), a multi-select with two ticks and
  `Mango, Ripe 2` through "Send answers" (herdr read off the screen, no call;
  hc from the dangling call), Bash allow once, Bash deny with words (Claude
  asked again with `mkdir`), a stale card (the model held while the terminal
  moved on to another Bash request) refused with nothing pressed, plan reject
  with words, the replanned plan approved with manual edits, and the Write
  that followed allowed with no call in the transcript (found by its file);
  every outcome `answered` against the transcript. The plan file was shown
  as Markdown on both (its words were the screen's). Trust: unasked on both
  runtimes (about 2.5 s after start on hc, 4 s on herdr), a watch given
  another folder than the prompt's pressed nothing over five reads, and the
  herdr card's button trusted a fresh folder. Unlike the spike, the dangling
  `AskUserQuestion` was there in both hc questions and missing in both herdr
  ones.
- **A numbered start-up choice (2026-11-29).** Claude 2.1.332 asks "Try
  the new fullscreen renderer?" at start-up where `tui` is unset in its user
  settings and the upsell has been shown fewer times than its cap
  (`fullscreenUpsellSeenCount` in `~/.claude.json`, as the 2.1.332 binary
  reads them); `CLAUDE_CODE_FORCE_FULLSCREEN_UPSELL=1` forces it. Read live on
  hc 0.1.21 (fixture `claude-2.1.332/hc-renderer-choice.txt`): under the
  banner, a rule of `─`, then two-space indented the question, an empty row,
  three `· ` lines, an empty row, `❯ 1. Yes, try it` / `  2. Not now`, an
  empty row and `Enter to confirm · Esc to cancel`; Lasse's Windows screen
  showed the same words. hc reported it `blocked` with the message `dialog
  open`. A `down` moved the cursor to row 2 on the next read. Read as a
  `choice` (`ChoiceDialog`) only when no other dialog parses: the hint as the
  last line, rows one line each, numbered from 1, one cursor; the question and
  body from a rule of `─` above, or else only the lines directly above the
  rows. A list under a settings picker's `▔` rule ("Switch model?") is never
  one. The card offers every row in Claude's words; a press moves to the row
  with `up`/`down`, reads the cursor there and the screen still showing the
  same question, body and rows, and presses `enter` once. Nothing in a
  transcript answers it, so the screen moving on is the outcome ("Sent. The
  terminal moved on."); the `enter` was not pressed live.

## Model, effort, permission mode and context

Measured 2026-11-06 for issues #110 and #111 against Claude Code 2.1.318,
herdr 0.9.5 and hc 0.1.18, in `oh-test-*` panes and `claude -p` stream-json
processes under `/tmp`. The finding `native-view-session-settings` in the
docs root has the measurements; `native-view-header` the context and
placement.

**What is read (#160).** Claude's agent format fills `SessionInfo` from the
main chain, the newest record winning in file order
(`src/agents/claude/sessionInfo.ts`): the `model` attachment (id and
`marketingName`), each reply's `message.model`, `effort` and usage
(`contextUsed`), the prompt's `permissionMode`, the `/model` and `/effort`
stdout (as a `user` line or a `system` `local_command` line), and `/context`'s
window for the model its output names, shown while that model is the
session's (source `context-command`). `/model`'s stdout names the model by
its display name; the id is the one this session's attachments gave that
name, '' until one has; the `claude` kind's echo `` `sonnet
(claude-sonnet-5-5)` `` gives the id. "Kept model as …", "Model '…' not
found" and "Invalid argument" change nothing. The `claude` kind overlays
`PaneSnapshot.sessionInfo` from its process (`src/claude/sessionInfo.ts`):
`system:init`'s `model` (the id: `claude-haiku-5-5` with `--model haiku`)
and `permissionMode`, `system:status`'s mode, `result.modelUsage[<model>]
.contextWindow` (source `runtime`), and a control response's `model` or
`mode`. Its watcher tells the model through `onSessionInfo`, not as a status.
The overlay wins per field, except that a model it knows by id only keeps the
transcript's name for the same id.

**What is shown and set (#161).** The native view's session bar, one row
under the prompt box (`src/native/sessionBar.ts`): model, effort and mode
pickers that show the current value (`—` while nothing has stated it) and
the context readout, `23k / 1M · 2%`, or `23k` with no window, amber from
80% of the window. It is updated in place on every session model change and
stays, disabled, while the waiting card hides the prompt box. The tab header
keeps icons only. A picker's menu lists the format's vocabulary
(`AgentFormat.models`, `efforts`, `modes`, `modeLabels`; Claude's offers no
`bypassPermissions`) and a pick goes to the runtime kind's
`SessionSettingsSender` (`RuntimeKindAdapter.sessionSettings`,
`src/native/sessionSettings.ts`): `setModel`, `setEffort` (both with a scope,
`session` or `default`) and `setMode`, with the scopes, settings and whether
it works mid-turn as its capabilities. A kind without one shows the values
disabled, with the reason. Nothing is shown as changed until the runtime or
the transcript says it is; a refusal is a notice with the runtime's words.

**Before the first turn (2026-11-29).** Claude writes no transcript until the
first prompt, so the pickers showed `—` until then. The session's start values
now sit under its own info, field by field (`src/native/sessionStart.ts`,
`withStartInfo`): whatever the transcript or the runtime states replaces them,
a start effort goes once the session names another model, and the bar labels a
start value "as the session started". The surface reads them through the
settings sender's `readStart` when it binds a session and on every status
change, while model, effort or mode is missing, four reads 1.5 s apart per
status. herdr and herdr-core read the screen: the banner (`Claude Code
v2.1.332`, then `Opus 5.5 with high effort · …` on Linux, `Opus 5.5 · …` on
Lasse's Windows screen: the model is the text before the first ` · `, without
"with … effort"), and the footer's mode, a prompt with no mode word being the
default mode (`claudeScreenStart`). Under the banner's model, the effort
Claude's user settings give it (`modelSettings.<id>.effortLevel`, then
`effortLevel`), read from `$CLAUDE_CONFIG_DIR/settings.json` or
`~/.claude/settings.json` on the runtime's machine: hc's `machine.exec` and
`file.read` on herdr-core, this machine's file on local herdr, nothing on herdr
over SSH (`src/runtime/claudeDefaults.ts`). The `claude` kind has no screen: the
mode its process starts with (read from the agent table), and the model and effort the
settings give a new session (an alias as the alias, its effort the newest
model of that family the settings name). Read live on hc 0.1.21 with 2.1.332
(fixture `claude-2.1.332/hc-fresh-session.txt`): version, Opus 5.5, high and
auto mode before any prompt.

**herdr and herdr-core's sender (#169, #170)** drives Claude's own pickers on
the pane's screen (`src/native/screenSettings.ts`), with the screens read by
the format (`AgentFormat.screenSettings`, `parseClaudeSettingsScreen` in
`src/agents/claude/screenDialog.ts`, fixtures `*-model-picker*`,
`*-effort-picker*`, `*-switch-model`, `*-footer-*` in
`tests/fixtures/screens/claude-2.1.318/`). Idle or done only, and only from
a screen that shows the prompt with nothing over it. This session only: the
bare `/model` or `/effort` through the prompt path, the picker read, the
cursor moved one key per call to the row by its name (a choice's row is
`<Family> <version>` with the highest version, never "Default
(recommended)") or the slider to the level, each move read back, a fresh
read showing the target, then `s`; confirmed by the line Claude prints under
the echo ("… for this session only"), and a line that says the default was
saved is a notice saying so. "Use for new sessions too": `/model <alias>` or
`/effort <level>`, confirmed the same way. "Switch model?" is put to the user
in Claude's words (a confirm modal); yes is `enter` after a read showed the
cursor on "Yes, switch to <the row picked>", no is `esc` back to the picker
and `esc` out of it ("Kept model as …"), and the bar stays. Any mismatch
inside a picker the run opened ends with `esc` and a notice; on any other
screen nothing is pressed. The mode: `shift+tab` one press per call, the
footer read after each, stopping on the target, refusing once the footer is
back at its start; the menu lists only what the cycle reaches (manual,
accept edits, plan, auto; auto only as its own item, and a cycle that passes
it, plan to manual, stops there for no longer than one press while Claude is
idle). The bar shows the footer's mode, read when the
mode menu opens and after every change, until the transcript's next prompt
says a mode; before that the transcript's mode carries "(at the last
prompt)" in its tooltip. One change per pane at a time, plugin-wide.

**Claude 2.1.332 redrew the pickers** (measured 2026-11-28 over hc 0.1.21, in
an `oh-test-*` terminal; fixtures in `tests/fixtures/screens/claude-2.1.332/`).
Every picker line is indented two spaces, not three. The model picker's hint
is `s to use this session only · Enter to save · Esc to cancel` and the
effort picker's `←/→ to adjust · s to use this session only · Enter to save ·
Esc to cancel`: `s` is still this session only and Enter still the default.
The model list shows five rows and then `▸   More models`, a menu of its own,
instead of scrolling; the reader takes the five as the whole list and never
moves onto that row. "Switch model?" ends in `Enter to confirm · Esc to
cancel`. The line under the echo is `⎿`, a space and a no-break space, where
2.1.318 had two spaces; its words are unchanged. The footer and the effort
indicator (now a line of its own above the prompt) read as before. The reader
holds a screen to one release's indent and hints together
(`PICKER_LAYOUTS` in `src/agents/claude/screenDialog.ts`), so a mix is no
picker. Not measured at a narrow width.

**Claude 2.1.337 reworded the model picker's hint** (measured 2026-12-07 over
herdr 0.9.5 and hc 0.1.23, `oh-test-pick*`, fresh sessions before any prompt;
fixtures in `tests/fixtures/screens/claude-2.1.337/`): it is now `↑/↓ to
navigate · s to use this session only · Enter to save · Esc to cancel`.
Everything else reads as 2.1.332 (indent, rows, `▸ More models`, the effort
picker, the line under the echo). Without its own layout every model pick
failed with "the model picker did not open after /model". With it, a model
and an effort picked on a fresh session (herdr: Sonnet 5.5 and low; hc:
Sonnet 5.5, low and plan) were the first turn's: the transcript's first reply
was `claude-sonnet-5-5` with effort `low`. A fresh session needs nothing
else: herdr reports `idle` and the `agent_session` at `agent start`, hc
reports `idle` (OSC 7501) and the hook label at once, the input holds only
Claude's suggestion (dim on herdr's styled read), and `/model` creates the
transcript, so the session's own info names the model from then on. On hc
0.1.23 with 2.1.337 the transcript's `permissionMode` read `default` on
every prompt, in auto and in plan alike (a `plan_mode` attachment showed plan
was on), where herdr's said `auto` and `plan`; not explained yet.

**A pick before the first message (2026-12-07), on every kind.** The bar
(`src/native/sessionBar.ts`) keeps what a sender took, per pane and session,
and shows it where the session's own info states nothing for that field, over
the start values and without "as the session started"; the session's own value
replaces it field by field, as it replaces a start value. A refusal keeps
nothing and is the usual notice, and a "no" to the agent's question on the way
keeps nothing either. Status `unknown` (nothing heard yet) disables the
pickers only for a sender that waits for idle or done (`midTurn: false`, the
screen drivers); a sender that changes settings at any status (the `claude`
kind's, a controlled agent's) takes the pick and refuses in its own words
when it cannot. Over stream-json, measured on 2.1.337 with a `claude -p` that
had no prompt yet: `set_model haiku` was answered at once, and the first
turn's `system:init` and reply were `claude-haiku-5-5`; `set_permission_mode
plan` with it made the init say `plan`, but Claude ran that plan-mode turn on
`claude-sonnet-5-5` (Claude's own choice for Haiku in plan mode, not the
plugin's). Not carried across a process restart before the first message: a
new process (the view switch to the TUI and back) starts with the session's
defaults again, with no `--model` or `--effort`, while an open bar still
shows its picks until the first turn's `system:init` says otherwise. A
reloaded view keeps no picks.

Since the safety review of #169 and #170:

- **The pane gate** (`src/native/paneGate.ts`). A change claims its pane for
  its whole run, and every prompt the views type into a herdr or hc pane
  waits on the same gate: the kinds' prompt senders are wrapped
  (`gatePromptSender`), so the prompt box, the readout's `/context`, the
  queue's automatic delivery and its Send now (#159), and an image prompt
  all refuse with the gate's words, and a change does not start while one of
  them is on its way. The driver sends its own command through the
  unwrapped sender. No status could do this: hc's `terminal.send` of the
  driver's `/model` is pending about 5 s while hc reports `done`, and herdr
  says `blocked` only once the picker is drawn. A change that touched the
  terminal and ended on anything but the plain prompt (`s` not taking,
  Claude's line never coming, a picker that would not close) keeps the pane
  shut, whatever it reported: the driver reads every second (every 5 s after
  a minute) and opens it when a read shows the prompt, or when the
  connection is another. The bar says why under the pickers; the box's Send
  is disabled with the same words; a queued row waits silently and goes
  when the gate opens. While a change runs, and 2 s after one that touched
  the terminal, the waiting card neither reads nor draws (herdr's `blocked`
  for the picker); a pane shut after a failure is not held, so the card
  sends the user to the terminal.
- **Nothing is sent after a draft.** A command goes only into an input that
  holds nothing (`❯` alone) or Claude's suggestion: one line `❯` + no-break
  space + `Try "…"`. Anything else, a second line included, is a draft, and
  the change refuses ("…holds a draft…; nothing was changed"); the mode,
  which sends no text, goes ahead. On a text read a draft typed to read
  exactly like the suggestion cannot be told from it, so on herdr the
  driver also reads the screen with its styles (`pane.read {format:
  ansi}`, `ScreenAccess.readStyled`) and takes the suggestion only when it
  is drawn dim (`placeholderStyled`). hc reads text only; there the
  look-alike draft is the one case taken for the suggestion. A picker that
  never opened after the command, or a turn the command started, is
  reported as such with "look in the terminal", never "nothing was
  changed".
- **A model is chosen from the whole list.** When the picker shows rows
  hidden above (`↑ N.`, a first row past 1) or below (`↓ N.`, `… +N
  models`), the driver moves the cursor up to the top and down to the end,
  one key and one read at a time, before it picks; the choice is the newest
  `<Family> <version>` of all rows, and Claude's line must name that model,
  not merely the row moved to. Moves change nothing Claude acts on (ADR-0009
  §2).
- **The mode cycle** reads the agent's status before every `shift+tab` and
  stops on anything but `idle` or `done`, naming the mode the footer last
  showed. "Already current" exits that could not close the picker say so.

**The `claude` kind's sender (#162)** is control requests over the agent's
headless process (`ClaudeProcess.sessionControl`, built by
`sessionControlRequest` and written through `encodeLine`): `set_model`,
`apply_flag_settings {settings: {effortLevel}}` and `set_permission_mode`,
session scope only, at any status but while stopping (the bar itself waits
out a block), a stopped agent resumed for it as a prompt resumes it. Each
settles with Claude's answer to its own request id, or after 10 s without
one. `set_model`'s and `set_permission_mode`'s answers go into the overlay
through the stream; `apply_flag_settings` answers bare, so the effort is
recorded from the request. `manual` goes as `default`. Refused here before
Claude is asked: an effort Claude does not list (it answers success to
`bogus`), a mode change on a row pinned to Allow once (ADR-0008), and an agent
in its terminal view or between views. Measured on 2.1.318 against a
`claude -p` that had no prompt: refusals are `{subtype: "error", request_id,
error, error_code}`, `invalid_mode` "Cannot set permission mode: must be one
of acceptEdits, auto, bypassPermissions, default, dontAsk, plan" and
`not_found` "Model 'nosuchmodel' not found" (that one also carrying the
current `model`); answers came out of order (`set_model` last); a request
before any prompt is answered. `initialize` and `get_settings` are never
sent.

**The context breakdown (#171).** A click on the readout shows Claude's
context breakdown in a popover over the bar: the headline (model, used /
window, share) and the category table (`src/native/contextBreakdown.ts`).
On herdr and herdr-core the bar sends the format's `contextCommand`
(`/context`) through the prompt sender, only while the agent is `idle` or
`done`, and waits up to 20 s for a `/context` report newer than the one the
session already held: Claude's format reads the `isMeta` output after a
`local_command` for `context` into `SessionInfo.contextReport` (id: the
line's `uuid`), the same line that gives the window (#160). None of these
lines is a turn; a `<command-name>/context` written as a `user` line would
not be one either. On the `claude` kind the reader is `get_context_usage`
(the `contextUsage` of its `RuntimeKindAdapter.controls`, straight to the agent table),
at any status but a block, which writes nothing to the conversation; its
`maxTokens` goes in the overlay as the runtime's window, and a stopped
agent is resumed for it as for a setting. Measured 2026-11-06 on 2.1.318,
herdr 0.9.5 and hc 0.1.18 (`oh-test-ctx*` in `/tmp`, haiku, no prompt
before it, so no model call):

- `herdr agent prompt <pane> /context` and `hc send <t> /context` wrote the
  same three lines and nothing else of the conversation: `system`
  `local_command` with the `<command-name>/context</command-name>`
  envelope, `system` `local_command` with `commandRun: {command: "context"}`
  and the TUI's coloured stdout, then the `isMeta` `user` Markdown ("##
  Context Usage", "**Model:** claude-haiku-5-5", "**Tokens:** 17.4k / 1m
  (2%)", "### Estimated usage by category" and its table, then the MCP
  tools, agents, memory files and skills tables). The transcript file
  appeared with it. herdr went from `idle` to `done`.
- `get_context_usage` to a `claude -p` stream-json process that had no
  prompt answered at once with `categories` (`id`, `name`, `tokens`,
  `color`, `kind`: `used`, `deferred`, `buffer` for the autocompact buffer,
  `free`), `totalTokens`, `maxTokens`, `rawMaxTokens`, `autocompactSource`,
  `percentage`, `gridRows`, `model` (the id), `memoryFiles` (with paths),
  `mcpTools`, `mcpInstructions`, `agents`, `slashCommands`, `skills`,
  `autoCompactThreshold`, `isAutoCompactEnabled`, `messageBreakdown` and
  `apiUsage` (null). Only the categories, the totals, the share and the
  model are read; the rest is dropped where the line is parsed.

- **What the transcript says.** Every `assistant` line: `message.model`
  and top-level `effort` (and `perTurnEffort`). A `model` attachment
  (`identity.modelId`, `marketingName`) before the first reply and before
  the first reply after a switch. `/model` and `/effort` run from the prompt
  leave three `user` lines: the local-command caveat,
  `<command-name>/model</command-name>` with `<command-args>`, and
  `<local-command-stdout>` "Set model to \`Haiku 5.5\` and saved as your
  default for new sessions" (or "… for this session only", optionally
  "… with \`medium\` effort"), "Set effort level to low (saved as your
  default for new sessions): …" (or "(this session only)"). An invalid
  argument is written as `system` `local_command` instead ("Model 'bogus'
  not found"; "Invalid argument: bogus. Valid options are: low, medium,
  high, xhigh, max, auto"). New record types in 2.1.318: `api-request`
  (`params.model`, `params.output_config.effort`, `betas`),
  `api-request-shape`, `api-request-blob`, `session-owner`, and
  `prompt_snapshot` and `session_context` attachments; the last holds the
  account email, so nothing may log attachments whole.
- **The window size is not in a herdr or hc transcript.** With
  `opus[1m]` set, the attachment said `claude-opus-5-5` / "Opus 5.5", the
  `api-request` had no 1M beta, and `/context` said `1m`; Haiku 5.5 and
  Sonnet 5.5 were `1m` too on this account. The `[1m]` suffix is no signal.
  `/context` writes "**Tokens:** 22.6k / 1m (2%)" in an `isMeta` `user`
  line after a `local_command` with `commandRun.command: "context"`.
- **Context in use** is `input_tokens + cache_creation_input_tokens +
  cache_read_input_tokens` of the newest main-chain reply: 22,550 against
  `/context`'s 22.6k, 26,922 against 26.9k.
- **`/model <alias>` and `/effort <level>` save the default.** The first
  writes `model` in `~/.claude/settings.json`, the second
  `modelSettings.<model id>.effortLevel` (per model). Aliases accepted:
  `opus`, `opus[1m]`, `sonnet`, `sonnet[1m]`, `haiku`, `fable`, `best`,
  `default`, `opusplan`, a full id such as `claude-opus-4-8`.
- **Session only goes through the pickers.** `/model` with no argument
  lists `N.  <Display name> [✔]` rows, cursor `❯` on the current one, and
  says "Enter to set as default · s to use this session only · Esc to
  cancel"; ←/→ there sets the effort. `/effort` with no argument is a
  `low medium high xhigh max` slider, "←/→ to adjust · Enter to confirm · s
  for this session only · Esc to cancel". Arrow, then `s`: settings
  untouched (herdr and hc). A digit in the model picker selects and saves
  as the default.
- **Switching model in a conversation with replies asks first**, with an
  argument too: "Switch model? … ❯ 1. Yes, switch to Haiku 5.5 / 2. No, go
  back". `2` or `esc` prints "Kept model as …" and writes nothing. Not shown
  before the first reply or for the same model under another name. herdr
  stays `done` or `working` (`agent explain`: `osc_title_idle`) and hc's
  status has no `msg`: only the screen shows it.
- **Mid-turn**, `/effort high` ran at once and applied from the next reply,
  and **wrote nothing to the transcript**; `/model` put up the confirm while
  the turn streamed on. Neither is queued or typed as text.
- **The `claude` kind's control requests** (stream-json, all answered at
  once, also mid-turn, applying from the next turn): `set_model {model}` →
  `{model: "claude-sonnet-5-5"}` plus a replayed "Set model to \`sonnet
  (claude-sonnet-5-5)\`" stdout line, settings untouched;
  `apply_flag_settings {settings: {effortLevel}}` → bare success, session
  only, no record; `set_permission_mode {mode}` → `{mode}`, an unknown mode
  `error_code: "invalid_mode"` listing `acceptEdits, auto,
  bypassPermissions, default, dontAsk, plan`; `get_context_usage` →
  `categories`, `totalTokens`, `maxTokens`, `percentage`,
  `autocompactSource`. Every `result` has `modelUsage[<model>].contextWindow`
  (1000000 here); `system:init` has `model` and `permissionMode`.
  `get_settings` answers with the account email: never call it.
- **Permission mode** on 2.1.318: `shift+tab` cycled manual, accept edits,
  plan, auto, manual (footer through `pane.read`); the next `user` line had
  the new `permissionMode`, the `permission-mode` line lagged, as on 2.1.281.
- **The pickers on screen, measured 2026-11-06 for #169 and #170** (Claude
  Code 2.1.318, herdr 0.9.5, hc 0.1.18, `oh-test-settings-*`,
  `oh-test-live169-*` in `/tmp`, haiku; recorded by `npm run record-screens`
  at 233x62, 200x120 and 60x40). A picker sits under a rule of `▔` (sometimes
  carrying `◐ medium · /effort` near its end) in place of the prompt and
  footer. Model rows are `❯ N.  <Name> [✔]  <description>`, the description
  wrapping under its own column; past row 10 the list scrolls with `↑ 2.` /
  `↓ 10.` in the cursor column and `… +N models` under it; an effort row
  (`◐ Medium effort (default) ←/→ to adjust`) shows the effort the picked row
  would run with. The effort slider is `Faster … Smarter`, a `─` line with
  `▲` over the level, `low medium high xhigh max` (no `auto`), one line on the
  cost, the hint. The footer: `⏸ manual mode on` (`· ← for agents` after it
  on a fresh session), `⏵⏵ accept edits on (shift+tab to cycle)`, `⏸ plan
  mode on …`, `⏵⏵ auto mode on …`, with the user's own statusline between it
  and the prompt's lower rule. Under the echo `❯ /model` the result is `⎿
  Set model to Sonnet 5.5 for this session only` (no backticks on screen;
  the transcript has them).
- **`esc` on "Switch model?" goes back to the picker**, its cursor on the
  current model; a second `esc` leaves it with "Kept model as …". (After
  `/model <alias>` the spike saw `esc` leave at once; the driver presses
  `esc` while a read shows the picker or the confirm, either way.)
- **A command sent while a picker is open is typed into the picker, and its
  Enter saves the default.** Measured by accident: `/model` sent through
  `agent.prompt` while the model picker was up set "Haiku 5.5 and saved as
  your default for new sessions" and wrote `model` in `settings.json`
  (restored from the backup). The driver therefore sends nothing unless the
  screen shows the prompt, and the prompt box is no safer: a picker left
  open in the terminal turns the next prompt into a saved default.
- **herdr calls a picker `blocked`** (`agent explain`: screen rules) and goes
  back to `done` about a second after it closes; a change right after
  another waits up to 5 s for that. The native view's waiting card may show
  for that second.
- **hc's prompt path takes about 5 s per command** (`terminal.send`): a
  session-only switch took 5.4-6.7 s on hc against 0.8-1.1 s on herdr, the
  mode 130-530 ms on hc and 200-710 ms on herdr. `settings.json` stayed
  byte-identical through every session-only change on both runtimes, and the
  transcript had "Set model to \`Sonnet 5.5\` for this session only" and
  "Set effort level to low (this session only): …".
- **herdr 0.9.5 reports `agent_session` at `agent start`**, before any
  prompt (source `herdr:claude`), unlike 0.8.2 below; the transcript file
  appears with the first prompt or slash command.
- **The input's suggestion and a draft, measured 2026-11-06** (2.1.318,
  herdr 0.9.5, hc 0.1.18, `oh-test-fix169-*` in `/tmp`, haiku). A fresh
  session shows `❯` + no-break space + `Try "edit <filepath> to..."` (the
  words vary per session); the same words typed read the same on
  `format: text` and on hc's `terminal.read`. herdr's `format: ansi` draws
  the suggestion `ESC[0mESC[2m…ESC[0m` (dim) and typed text plain
  (fixtures `herdr-prompt-placeholder.ansi`, `herdr-prompt-draft.ansi`).
  The suggestion comes back when the input is cleared (`ctrl+u`) and is gone
  after a command has run (`❯` alone). `· ← for agents` after the footer's
  mode shows on a fresh session only and is no signal for either.
- **A model that takes no effort** draws its effort row as `○ Effort not
  supported for Haiku 4.5` while the cursor is on it (fixture
  `herdr-model-picker-no-effort`); the list is the same on another account
  but for its last row (row 13 was Sonnet 4.6 on one, Opus 4.5 on the
  other), and `… +1 model` is singular. Reading the whole 13-row list and
  switching from row 13 to Opus 5.5 for this session took 2.2 s on herdr
  and 7.0 s on hc (5 s of it the `/model` send). With the pane gate live, a
  prompt sent while a change ran, and while a picker was left open (`s`
  withheld by the check), was refused with the gate's words on both
  runtimes, and the gate opened within a second of `esc` in the terminal;
  `settings.json` stayed byte-identical through all of it.

## A second agent: Codex

Measured on 2026-11-06 for issue #136, against herdr 0.9.5 and Codex 0.163.0
(the standalone TUI at `~/.local/bin/codex`), 0.166.0 (the shared app-server
daemon) and 0.167.0 (the mise install), in a scratch herdr tab on
`/tmp/oh-codex-live` with one-word prompts. The discussion, a cross-check
against another reader of Codex's files and what the agent-neutral model
needs are in the docs root, `findings/agent-codex.md`. Scrubbed recordings
are in `tests/fixtures/codex/`,
and `tests/codexFixtures.test.ts` pins the facts below that rest on them.

- **Which agent a pane runs.** herdr names it in `PaneInfo.agent`
  (`"codex"`), and the session it reports names it again in
  `agent_session.agent`, with `source: "herdr:codex"`. herdr-core has no
  field for it: the plugin's `agentKindOf` (`src/hc/model.ts`) reads
  `status.app`, then the foreground program (a Codex TUI runs as a native
  process named `codex`), then the `obsidian-herdr.agent` label. The `claude`
  kind runs only Claude. Until #155 no code path read the pane's agent before
  it offered the native view, so a Codex pane on herdr was offered a view that
  derived a Claude transcript path from Codex's thread id. Now herdr's and
  herdr-core's session watchers refuse a pane whose agent has no format or
  no trusted session binding (`src/native/agentSupport.ts`, the agent seam
  above), through the pane-reason path, and the pane stays a terminal that
  names its agent. herdr's Codex binding is a `hint` (next item).
- **The session is a thread id, and the transcript is a rollout file.**
  `~/.codex/sessions/YYYY/MM/DD/rollout-<local start time>-<thread id>.jsonl`
  (`$CODEX_HOME` moves `~/.codex`). It is created at the first prompt, not at
  start, and the thread id ends its name, so a known id finds its file by
  name. Codex's store `state_5.sqlite` holds the same path in
  `threads.rollout_path`, with `source` (`cli`, `vscode`, `exec`); a reader
  with `immutable=1` saw none of the day's threads, which were still in the
  WAL.
- **herdr reports a Codex session only when the TUI runs without the shared
  daemon.** herdr's Codex integration is a `SessionStart` hook
  (`~/.codex/hooks.json`, `herdr-agent-state.sh`) that sends
  `pane.report_agent_session` with the thread id (`kind: "id"`, never the
  path) to the pane named by `HERDR_PANE_ID` in its own environment. By
  default the Codex TUI is a client of one app-server daemon per user
  (`codex app-server`, here started on 2026-11-04 from herdr pane `wS:p3`),
  and the hook runs in the daemon, with the daemon's environment. Measured:
  a TUI in `w14:p8` ran a turn, `w14:p8` got no `agent_session`, and `wS:p3`,
  a pane in another workspace with no agent, got the new thread's id. The daemon,
  not the TUI, held the rollout open (`/proc/<pid>/fd`). Started with
  `--no-daemon`, the same pane got `agent_session` at its first prompt, and
  `/new` rotated it to the next thread's id at that thread's first prompt,
  as `/clear` does for Claude. Quitting a daemon TUI prints "Disconnected
  from this task. Any running work continues." and `codex resume <id>`.
- **The record format.** Every line is `{timestamp, ordinal, type,
  payload}`, `ordinal` counting 0, 1, 2, … in the file. Types: `session_meta`
  (first line: `id`, `cwd`, `originator: "codex-tui"`, `cli_version` of the
  process that writes, which is the daemon's version under the daemon,
  `source`), `turn_context` (per turn: `model`, `effort`, `summary`,
  `approval_policy`, `sandbox_policy`, `collaboration_mode`), `world_state`,
  `token_usage_record`, `compacted`, `response_item` (what the model saw and
  said) and `event_msg` (lifecycle). A turn opens with `event_msg/task_started`
  and closes with `task_complete` (`last_agent_message`, `duration_ms`) or
  `turn_aborted` (`reason: "interrupted"`).
- **Every prompt and every reply is written twice,** within a few
  milliseconds: as a `response_item` `message` and as an
  `event_msg/item_completed` item (`UserMessage` with a `client_id`,
  `AgentMessage` with `phase` `commentary` or `final_answer`). The
  `response_item` user messages also carry the AGENTS.md text and the
  environment context; only the ones whose
  `internal_chat_message_metadata_passthrough.content_item_kinds` is
  `["user.text"]`, or the `UserMessage` items, are prompts. No
  `event_msg/user_message` or `agent_message` was written by 0.163.0–0.167.0.
- **Tool calls are scripts, and no record flags a failure.** The model calls
  one code-mode tool, `exec` (`response_item/custom_tool_call`, its `input` a
  JavaScript cell calling `tools.exec_command(…)` and others), or `wait` on a
  yielded cell (`function_call`); outputs pair by `call_id`. The call's own
  `status` is `completed` even when it was refused. The outcome is text: a
  completed script's output opens `Script completed`, and a command inside it
  that failed shows only as `"exit_code":1` in the JSON block after; a
  yielded one says `Script running with cell ID <n>`; a call the user
  declined is answered by the plain string `aborted by user after <s>s` and
  the turn ends `turn_aborted`. A `CommandExecution` item (`status`
  `completed`/`failed`, `exit_code`, `command`) is written only for a command
  that outlives its script (a yielded cell) and for review runs, not for one a
  script ran to the end. Reasoning items carry no text here: reasoning
  summaries are off (`turn_context.summary: "none"`).
- **Approvals.** With `-a on-request`, a command the sandbox refused was
  retried with `sandbox_permissions: "require_escalated"` and a
  `justification` in the cell's input; that `custom_tool_call` is written
  before the dialog and stays unanswered while herdr shows the agent
  `blocked`, as a Claude permission leaves a dangling `tool_use`. The dialog
  is on screen only: "1. Yes, proceed (y)", "2. Yes, and don't ask again for
  commands that start with `…` (p)", "3. No, and tell Codex what to do
  differently (esc)", Enter confirms the highlighted first. `esc` declined.
  Under this machine's default policy (`granular`, `sandbox_approval: false`)
  Codex asks nothing and the model reports the refusal itself.
- **Steering.** A prompt herdr delivers while a turn runs joins that turn: a
  second `UserMessage` under the running turn's id, with no new
  `task_started`, and the reply answers both. herdr types the prompt into the
  composer and presses Enter, so a draft left there is sent in front of it
  (a `/` left by a key press turned `/new` into the text `//new`).
- **Slash commands** sent with `agent prompt` run: `/compact`, `/new`.
  `/compact` is a turn of its own with no prompt: `task_started`, a
  `compacted` record whose `message` is empty and whose summary is opaque, a
  `ContextCompaction` item, and `task_complete` with
  `last_agent_message: null`. The TUI's `/` list is compiled in (`/model`,
  `/fast`, `/presets`, `/permissions`, `/review`, …); no file lists it.
- **Model, effort and usage** are in the rollout: `turn_context.model` and
  `effort` per turn, `event_msg/token_count` with `total_token_usage`,
  `last_token_usage` and `model_context_window`.
- **Spawned directly**, Codex has two machine interfaces besides the TUI.
  `codex exec --json` prints a stream of its own (`thread.started`,
  `turn.started`, `item.completed` with snake-case item types,
  `turn.completed` with usage) and writes a rollout too (`source: "exec"`).
  `codex app-server` speaks JSON-RPC over stdio (`codex app-server
  generate-json-schema` prints it): `thread/start|resume`, `turn/start`,
  `turn/steer`, `turn/interrupt`, `thread/compact/start`, `model/list`;
  approvals and questions arrive as server requests
  (`item/commandExecution/requestApproval`, `item/fileChange/requestApproval`,
  `item/tool/requestUserInput`); its `ThreadItem` statuses include
  `declined`, and `TurnStatus` is `completed|interrupted|failed|inProgress`.
  The app-server was read from its schema, not run.

## Codex: managed App Server

Measured on 2026-12-06 for 0.12.0, against Codex 0.172.0 and 0.174.0 in an
isolated herdr-core 0.1.23 (its own `HC_SESSION` and XDG paths, loopback
only, a stub model endpoint, a scratch `CODEX_HOME`), plus one real turn on
the user's account beside the running `app-server --managed-daemon`. The
rig and the recordings are in `scripts/codex/` and
`tests/fixtures/codex-app-server/`. The discussion and the numbers are in
the docs root, `findings/codex-app-server.md`; the decision is ADR-0022.
Plain Codex (the section above) is unchanged: a terminal, never the native
view.

A managed Codex agent is one private App Server per agent, in a hidden hc
terminal, and one thread. The official TUI and Gjetr's native view are two
clients of that one thread.

- **The server.** `sh -c 'umask 077; mkdir -p "$1" && exec "$2" app-server
  --listen "unix://$1/$3"'` in an hc terminal named `gjetr-codex-<id8>`, or
  `gjetr-codex-<id8>-g<gen>` from the second generation on: a restart runs
  the new server before it removes the old, ended one, so a server that
  does not start leaves the row and its Restart, and two restarts still
  meet on `name_taken`. A restart ends only its own generation and older
  ones: one that finds a newer generation once its preflight answered
  stops nothing and follows it. The newest generation's server is the
  binding's, and the old ones are removed once it runs (herdr-core can
  answer `terminal.kill` after its timeout with the process still
  running). No TUI of another generation is ever taken for this one. The
  socket is
  `<binding>.<generation>.sock` under
  `${XDG_RUNTIME_DIR:-$HOME/.cache}/gjetr/codex`, and answered after
  0.1–0.4 s. It speaks WebSocket (HTTP upgrade) on the socket. Never
  `ws://`.
- **The TUI.** `<codex> resume --remote unix://<socket> <thread>`, the same
  absolute program path as the server, in a terminal named from the name
  pattern as every other agent (`<folder>-n`), chosen at the first start and
  kept as `gjetr.codex.name` on the server's terminal. hc's `name_taken`
  keeps two clients from starting two: a TUI of the binding under the name
  is the one; another terminal holding it moves the TUI to `<name>-2`,
  `-3`, … (the same list on every client) and the label follows. A binding
  from before has no label and keeps `gjetr-codex-<id8>-t`.
- **The transport.** On the agent's machine, the Unix socket. From another
  machine, `ssh -T -o BatchMode=yes <host> <codex> app-server proxy --sock
  <path>` over child_process pipes, no shell and no PTY on the client side;
  the proxy passes the socket's bytes, and the WebSocket upgrade runs through
  it. From a Mac to `oma`: upgrade and `initialize` 285–360 ms, an RPC round
  trip p50 13–14 ms. `ssh -L` is not needed. A Linux client over SSH was not
  run.
- **A thread with no turns cannot be resumed.** `codex resume --remote` on
  it starts, then exits with code 1 once the first turn writes the rollout
  ("no rollout found for thread id"). `thread/resume` from our own client
  gives `-32600 no rollout found` until the first turn. A new connection can
  `thread/read` it (0 turns) and can send `turn/start` without resuming, but
  then gets no events. A `thread/start` with no turn leaves no rollout file.
  So the first message is the start: `thread/start` and `turn/start` on one
  connection, the TUI only after `turn/started`. Then both resume and the
  TUI work.
- **Ephemeral threads.** The App Server makes its own ephemeral thread for
  the title call. It is listed by `thread/loaded/list`, and its
  `thread/started` (`ephemeral: true`) reaches every client. A binding never
  finds its thread through `thread/loaded/list`.
- **Replay to our client.** After a break and a new `thread/resume`, a
  pending server request is sent again with the same id and the same id type
  (a number), 0.1–0.2 ms after the resume answer, with or without
  `experimentalApi`. An answer from the new connection is taken: one run, and
  the TUI's dialog closes. A request answered before the break is not
  replayed.
- **The snapshot.** `thread/resume` with `initialTurnsPage` (experimental)
  answers with the newest turns and a `backwardsCursor`, which pages towards
  newer turns; older turns come by the page's `nextCursor`. Snapshot plus the
  epoch's events, merged monotonically, gives the same end state as a fresh
  `thread/read`. An agent message still streaming is missing from the
  snapshot, and the new connection gets its deltas but never its
  `item/started`. What an in-progress item looks like in the snapshot
  differs: 0.174.0 had `commandExecution:inProgress`, 0.172.0 only the
  `userMessage`. `turn/completed` has `itemsView: "summary"`: it is not the
  full item list.
- **Answers from two clients.** With the TUI showing a command approval, an
  answer from our client runs the command once (`accept`) or not at all
  (`decline`, item `declined`), and the TUI's dialog closes on its own. The
  server takes the first answer per id and drops the rest.
  `availableDecisions` for a command was `accept`,
  `acceptWithExecpolicyAmendment` and `cancel`: `decline` is not listed but
  is taken, and `acceptForSession` was not offered. A file change asks with
  `item/fileChange/requestApproval`; the change is on the `fileChange` item
  and `turn/diff/updated` follows.
- **Client message ids come back.** `turn/start` and `turn/steer` with
  `clientUserMessageId` give a `userMessage` whose `clientId` is that id, in
  `item/started` and `item/completed`. The thread's history keeps the
  `clientId` of the first prompt only, so a steer's echo is evidence live
  and not after a reconnect. A prompt typed in the TUI carries the TUI's own
  UUID as `clientId`, never `null`.
- **Turns.** `turn/start` while a turn runs starts no turn: it answers with
  the running turn's id and the text joins it, as a steer would.
  `turn/steer` answers `{turnId}`; after the turn ended it is `-32600 no
  active turn to steer`. `turn/interrupt` answers `{}`, then
  `turn/completed` with `interrupted`; a second interrupt is `-32600 no
  active turn to interrupt`. `thread/status/changed` to `active` comes
  before `turn/started`, and to `idle` before `turn/completed`
  (`tests/fixtures/codex-app-server/0.174.0/messages.jsonl`), so neither the
  status nor the newest turn alone says whether a turn runs.
- **A thread switch in the TUI.** `/new` gives our client a `thread/started`
  for a new thread with `ephemeral: false` and no `parentThreadId` or
  `agentRole`; the server keeps both threads loaded. `/resume` and sub-agents
  were not measured.
- **A server restart.** A new server on a new socket
  (`<binding>.2.sock`) resumes the same thread. Its first request has id 0
  again: numeric ids are reused, so a request is named by binding,
  generation and id.
- **Beside the user's daemon.** A private server on the same `~/.codex`
  answers `account/read` without a new sign-in, runs the user's hooks, and
  makes the title call. The daemon kept its pid and start time.
- **The input lease document** (measured for ADR-0022, unused since
  ADR-0023). Herdr Core's `doc.set` at a version is the one arbiter between
  Gjetr clients: 1000 of 1000 local races and 200 of 200
  over SSH had exactly one winner. A `doc` event reaches the other client
  p50 11 ms, p95 35 ms, max about 100 ms over SSH; it carries no value, so
  the store reads the document again. Not measured: a core restart in the
  middle of a write, a document that cannot be saved, more than two clients.

Built on those facts (`src/codex/`, `src/agentSession/`,
`src/hc/managedCodex.ts`, `managedAgents.ts`, `managedWatcher.ts`):

- **Labels are the binding.** The server terminal carries `gjetr.codex`
  (binding id), `gjetr.codex.role=server`, `.scope` (`space:<id>` or
  `cwd:<root>`), `.gen`, `.sock`, `.bin`, `.ver` and `.started`, and no
  `herdr.space`, so herdr-app leaves it out. `gjetr.codex.thread` is written
  on it after `turn/started` of the first message: the commit point. Before
  that only the starting client knows the start; another client lists a
  server without a thread as an unfinished start only after two minutes.
  Before the first `turn/start`, `gjetr.codex.first` names the thread it
  goes to, and the turn is sent only once the core took it: a core outage
  after `thread/start` then starts nothing, rather than a turn no window
  could find once Obsidian closed. It is not the commit point: it is what a
  later read commits from once the starting client is gone with the commit
  it owed (Obsidian closed before the label landed). Any client that lists
  the start as unfinished asks Codex with `thread/resume` and commits only
  when it answers; a client the platform rule refuses lists none, and so
  never publishes a binding or starts a TUI. A thread with no rollout is asked again 30 s later (the
  first ask may have come between the mark and the turn), and stays
  unfinished for Remove after the second. A first turn whose fate no probe
  could tell is published nowhere, not even by the client that sent it,
  until a probe finds the turn or another window commits it; the starting
  client asks again every 15 s on its own timer, and at once on Try again.
  A start still in its grace and a rest over are read again on a timer,
  since a quiet core sends nothing then. Remove reads the server's labels from the core right
  before it kills it. The TUI carries binding, role `tui`, scope, thread
  and generation. Every call the bootstrap makes waits
  15 s for its answer (the preflight's `machine.exec` its own 40 s on top),
  then counts as a lost answer: a mark the core never answers ends the start
  with "could not record the new thread", and a server whose cleanup failed
  is listed as unfinished once its grace is over.
- **Preflight.** One `sh` script once per connection, as it comes up, and
  again per start of a server or a TUI (only the connection's, from the
  vault's folder, decides whether "Codex (managed)" is offered; a start's
  own check, in its own folder, refuses that start alone): Linux host,
  the program resolved to one absolute path (a mise or asdf shim resolved
  with `which`, never run), version at least 0.172.0, `app-server` takes
  `unix://`, `resume` takes `--remote`, an absolute socket folder under 100
  bytes. A version outside 0.172.0 and 0.174.0 starts with "not tested with
  this Codex version".
- **Where it is offered** is one table in `src/codex/managed.ts`: a local
  core from a desktop on the same machine (Linux, macOS), a Linux host over
  SSH from a Linux or macOS desktop (`codex app-server proxy`, on for
  everyone since 0.12.0; the betas' hidden `codexManagedRemotePreview` is
  gone and a stored value is dropped on load), and a phone whose relay
  carries App Server streams. A Windows desktop, WSL and a Mac host over
  SSH are not offered. The + menu offers "Codex (managed)" only once the
  connection's preflight passed too; until it answered, and when it failed,
  only plain Codex is there. An agent's own check of its program, for its
  TUI or a restart, never stands for the connection's.
- **No input owner** (ADR-0023, replacing ADR-0022's lease). The native
  view, the TUI and every other Gjetr window are equal clients of the
  thread: each prompts, steers, stops and answers whenever it is connected,
  and Gjetr writes no hc document for it. A lost `turn/start` answer on the
  first message counts a `turn/started` already seen, then a resume that
  finds the turn, as proof; a resume Codex refuses with `-32600 no rollout
  found` is the only "no turn", and any other refusal is unknown. A prompt
  whose answer was lost is unconfirmed in the window that sent it only,
  until a `userMessage` with its id shows in the thread. Two answers to one
  request from two windows: Codex takes the first, and the other's card
  closes on `serverRequest/resolved`. A queued prompt is held back while
  the status is `active` or the newest turn has no outcome.
- **Message ids** are `gjetr:<client>:<intent>`: the evidence a prompt or
  steer arrived. A `userMessage` with another `clientId` is the TUI's, and
  is conversation only.

## Windows, WSL and where programs are (issue #121)

Measured on `pakkesel`, Windows 11 26H2 (build 26300), 2026-11-29, with
herdr 0.9.5 (`install.ps1`), hc 0.1.22 (`install.ps1`), Claude Code 2.1.332
(native `install.ps1`), Codex 0.172.0 (npm), Node 26.13.1 and Obsidian
1.15.1 (winget), over an elevated OpenSSH session. Sources for the install
paths of every tool and method are in the vault finding `platform-paths`.
`src/platform.ts` holds what follows; nothing else asks `process.platform`
about paths, PATH or executables.

**herdr on Windows**

- `herdr status server --json` reports `"socket":
  "C:\\Users\\marti\\AppData\\Roaming\\herdr\\herdr.sock"`. That file is a
  marker (its content is `<pid>:<nanos>`), not a socket: `net.connect` to it
  fails with `ENOTSOCK`. The API listens on the named pipe `\\.\pipe\` + that
  exact path, `\\.\pipe\C:\Users\marti\AppData\Roaming\herdr\herdr.sock`,
  which answers `ping` (`{"type":"pong","version":"0.9.5","protocol":22,…}`),
  `workspace.create`, `pane.list` and `workspace.close` one request per
  connection, as on Unix. A client pipe `…\herdr-client.sock` sits beside it.
  `ipcPath()` turns the path into the pipe at `net.connect` only; the default
  socket on Windows is `%APPDATA%\herdr\herdr.sock` (`XDG_CONFIG_HOME` wins),
  and the settings' stored POSIX default counts as "the default" there.
- The terminal seam works unchanged: `herdr terminal session observe|control
  <pane> --cols 80 --rows 24` streams `{"bytes":…}` frames, and control input
  (`terminal.input`) reaches the pane's PowerShell. (`herdr terminal attach`
  is the one documented as unsupported on Windows; the plugin never uses it.)
- A pane's `cwd` is reported with a trailing backslash: `C:\Users\marti\`.
  A cwd sent as `C:/Users/marti/Documents` is accepted and reported back as
  `C:\Users\marti\Documents\`. The default pane shell is PowerShell.
- `herdr server --help` has `--allow-unelevated-clients`: a server started
  elevated refuses ordinary clients of the same account unless told
  otherwise. Obsidian runs unelevated, so a herdr started from an elevated
  console will not let the plugin in.

**hc on Windows**

- `hc.exe` and `herdr-core.exe` in `%LOCALAPPDATA%\Programs\herdr-core`
  (put on the user's Path by the installer). Its pipe is
  `\\.\pipe\herdr-core-marti-default.sock`; the plugin never dials it,
  since `hc connect` over stdio is the seam (ADR-0005), and that works
  unchanged: hello, `events.subscribe` with its snapshot, `terminal.run`,
  `terminal.kill`, `terminal.rm`.
- A cwd sent as `C:/Users/marti/Documents` is kept as sent; one started from
  `C:\Users\marti` is reported as `C:\Users\marti` (no trailing backslash).
- `hc connect` with no core running, from an elevated SSH session, exits 5
  with `{"error":{"hint":"open Herdr on that Windows machine, or run 'hc
  server start' there in a normal desktop terminal; then reconnect",
  "kind":"unavailable","message":"refusing to start an elevated Windows
  core over SSH while this user has a desktop session: …"}}`. The plugin
  shows that line as its message and hint (`hcErrorText`). From Obsidian
  itself, unelevated, `hc connect` does start the core: connected in 1.5 s
  with no core running before (measured in Obsidian 1.15.1, 2026-11-29). The
  core outlives Obsidian, and an elevated SSH client (`ssh host hc.exe
  connect`) attaches to a core the desktop started.
- hc runs a `terminal.run` `line` with `cmd.exe /d /s /c` on Windows (its
  schema says so; the POSIX launch line failed with "'SHELL' is not
  recognized"). The plugin starts agents on a Windows core with
  `powershell.exe -NoLogo -NoExit -ExecutionPolicy Bypass -Command <…>` as
  argv instead (`windowsAgentArgv`): the PATH is set to the registry's
  machine and user Path plus `%USERPROFILE%\.local\bin`, then `& '<program>'
  '<arg>'…`. It knows the core is Windows from `process.platform` for a local
  core, and asks an SSH core once per connection with `machine.exec {line:
  "echo %OS%"}`, which prints `Windows_NT` only from `cmd.exe`. hc's hello
  has no OS field.
- Over SSH, a runtime whose remote hc binary is `hc.exe` or a `C:\` path
  sends `hc.exe connect` with no `sh -c` (Windows OpenSSH runs commands in
  `cmd.exe`): snapshot in 0.44 s from Linux and from macOS.
- `machine.exec` runs `sh`, which a Windows core does not have (`spawn_failed:
  cannot start sh`), so the remote `/` catalog does not work against a
  Windows core; a local Windows runtime probes this machine's files instead.
  The agent probe over hc falls back on that error to `machine.exec
  {argv: ["where.exe", <names>…]}` (`src/agents/hcProbe.ts`), measured
  2026-12-03 on pakkesel, hc 0.1.22: exit 0 with one full path per line for
  the names found and `INFO: Could not find "x".` on stderr for the rest,
  182–346 ms; npm's extensionless `codex` comes beside `codex.cmd`, so a bare
  name counts only with an extension Windows runs (`.exe .cmd .bat .com
  .ps1`). A `C:\` path is asked `where.exe /Q <dir>:<file>`, exit 0 or 1
  (122 ms). The probe now answers, so the catalog does not ask again on every
  reconnect, as it did while the probe failed. When the prime's `echo %OS%`
  check (`primeCoreIsWindows`) has answered already the probe skips `sh`; it
  never waits for it, because on pakkesel the check, sent at prime, answered
  at 604 ms from connect while the failing `sh` sent at 465 ms came back at
  528 ms, so waiting would start `where.exe` later. With the catalog's full
  program list (24 names) one `where.exe` takes about 1.3 s there; its time
  grows with names times folders. Measured 2026-12-04 on pakkesel (4 CPUs):
  the names go in groups of six, sent together, 0.65–0.85 s each side by
  side; beside them one `machine.exec {line: …}` (`WINDOWS_PATH_FACTS_LINE`,
  `src/hc/windowsPath.ts`: `chcp 65001`, `set`, and `reg query` of the
  machine's and the user's `Path`; the quotes in it reach `reg` intact)
  gives the folders `windowsAgentArgv` launches with that hc's PATH lacks,
  here only `C:\Users\marti\.local\bin`, which holds `claude.exe`; those
  are searched with one `where.exe "<dir>;<dir>:<name>"…` (117 ms; a folder
  that does not exist is skipped, not an error). The probe then finds
  `claude` there, and takes 0.75–0.8 s on an idle connection, about 1.45 s
  from connect against 1.85 s before (hc-bench `--only connect`). A
  PowerShell for the same folders took 1.3 s beside the groups, and cmd's
  own `%~$PATH:n` lookup answers all 24 names with five extensions in
  about 0.1 s, should the probe need to be faster still.

**Claude's hooks and the native view on Windows** (measured in Obsidian 1.15.1
on pakkesel, Claude Code 2.1.332, hc 0.1.22, herdr 0.9.5, 2026-11-29)

- Claude runs a hook's `command` in Windows PowerShell:
  `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command
  "<command>; if (-not $?) { … }"`. In an hc terminal the hook sees
  `HC_TERMINAL_ID`, `HC_TERMINAL_SOCKET` (`\\.\pipe\herdr-core-<user>-default.sock`)
  and `CLAUDE_PID`, which equals hc's `foreground.pid` for the terminal.
  SessionStart runs after the folder-trust question, not before it, and
  before the "Try the new fullscreen renderer?" question.
- The plugin's session hook (ADR-0006) has a PowerShell twin,
  `%USERPROFILE%\.claude\hooks\obsidian-herdr-session.ps1`, with the entry
  `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File
  'C:/Users/<user>/.claude/hooks/obsidian-herdr-session.ps1'`, the path in
  single quotes with any `'` doubled: Claude's own `powershell -Command`
  would expand a `$` or a backtick inside double quotes. Measured on
  pakkesel (2026-11-29) by spawning `powershell.exe -Command "<entry>; if
  (-not $?) { exit 1 }"` from Node as Claude does: scripts under
  `Claude$Data`, ``a`b c`` and `it's $(calc) ${x}` each ran, and
  `$PSCommandPath` was the written path. In Obsidian with Claude Code
  2.1.332 the single-quoted entry replaced the old double-quoted one through
  the plugin's Update, and the hook labelled an hc terminal as before. With no
  process groups, it asks `hc get` for the foreground pid to skip a Claude
  started from another one's tool shell. Measured: the label carries the
  Windows transcript path, the pid matches, and the tab moves to the native
  view on its own and reads the transcript.
- herdr's own Claude integration on Windows is PowerShell too:
  `herdr integration install claude` writes
  `~\.claude\hooks\herdr-agent-state.ps1` and the entry `powershell
  -NoProfile -ExecutionPolicy Bypass -File "…\herdr-agent-state.ps1"
  session`. Without it, a herdr pane reports no `agent_session`, so the
  native view has no session to show. With it, `agent_session` is
  `{source: "herdr:claude", kind: "id", value: <uuid>}`.
- "Run in a PowerShell window": a `powershell.exe` spawned from Obsidian,
  detached or not, gets NUL for stdin and exits at once, `-NoExit` or not.
  `cmd.exe /d /c start "Gjetr" "<powershell>" -NoExit -NoProfile
  -EncodedCommand <base64>` opens a window (Windows Terminal, titled
  "Gjetr", visible) that runs the installer; `cmd.exe` exits 0 once it is
  open.

**Finding programs**

- Claude's Windows installer puts `claude.exe` in
  `%USERPROFILE%\.local\bin` and does **not** add it to the PATH ("Native
  installation exists but C:\Users\marti\.local\bin is not in your PATH").
  So an agent's own shell does not find `claude` either: herdr's pane typed
  `& claude` and got "not recognized". A pane the plugin creates on a local
  Windows herdr gets `env.Path` = the extra PATH, that folder, the
  registry's current machine and user Path (one read serves 30 s, waited
  for at most 3 s; left out when it cannot be read), then Obsidian's Path
  (`tab.create`/`pane.split` take `env`; `agent.start` takes no program). With it Claude starts, herdr detects it (`agent: claude`,
  `blocked` on its folder-trust question) and the native view shows that
  question as a card.
  herdr, hc and npm add their folders to the user's Path in the registry,
  which a running Obsidian does not see until it restarts.
  Measured in Obsidian on pakkesel, herdr 0.9.5, 2026-11-29: a pane created
  with `env.Path` gets exactly that Path. A user-Path entry added to the
  registry after Obsidian and the herdr server started reached the pane
  (tab and split) only through the plugin's read, and an npm `codex` started
  there as `node.exe …\npm\node_modules\@openai\codex\bin\codex.js`. The
  first new tab took 577 ms with the cold PowerShell read; a split and an
  agent start within 30 s took 71 and 109 ms. herdr reports a split pane's cwd
  with a trailing backslash and a new tab's root pane without one.
- The search on Windows: the settings' extra PATH (`;`-separated), then the
  install folders (`.local\bin`, herdr-core, herdr's `Programs\Herdr\bin`
  junction and `.herdr\…\current`, Codex, WinGet links, npm, pnpm, Volta,
  Scoop, Chocolatey, `Program Files\nodejs`), then Obsidian's own PATH and
  the registry's current one (`reg.exe query` of HKLM's Session Manager and
  HKCU's `Environment`, `%VAR%` expanded) in place of the login shell. File
  names are tried as `.exe`, `.com`, `.cmd`, `.bat`; `.ps1` and the
  extensionless sh script npm writes are never candidates. Measured with the
  PATH cut to `C:\WINDOWS\system32;C:\WINDOWS`: herdr, hc, claude and codex
  are all found from the folders alone.
- A copied environment is a plain object, so the PATH key is whatever is
  there (`Path`), and a child gets exactly one.
- Every child is spawned with `windowsHide: true`; without it each console
  program started from Obsidian opens a console window.

**Spawning a `.cmd`**

- `execFile` of `codex.cmd` throws `EINVAL` (Node 26.13.1; since the April
  2024 security release Node refuses `.bat`/`.cmd` without `shell`), and
  `execFile('codex')` is `ENOENT` (libuv tries `.com` and `.exe` only).
- npm 12's shim ends `"%_prog%"  "%dp0%\node_modules\@openai\codex\bin\codex.js" %*`,
  `_prog` being the `node.exe` beside it or `node`. `spawnCommand()` reads it
  and runs `node.exe <script>` directly (measured: `codex-cli 0.172.0`); a
  shim whose target is an `.exe` (`@anthropic-ai/claude-code`) runs that exe;
  Volta's `volta run %~n0 %*` runs `volta run <tool>`; anything else is an
  error naming the `.exe` to set. Only the `claude` kind spawns an agent
  CLI itself; herdr and hc start agents in their own shells, where `.cmd`
  is fine.
- Obsidian 1.15.1's Electron has the RunAsNode fuse off
  (`ELECTRON_RUN_AS_NODE=1 Obsidian.exe -e …` ran nothing), so a Node script
  needs a real `node.exe`.

**Paths**

- A path that starts with a drive letter or `\\` is a Windows path, whatever
  machine it came from; `src/paths.ts` compares it canonical (`/`,
  upper-case drive, trailing separators trimmed, the root as `C:`), case
  insensitively. POSIX paths are untouched. Folder actions send canonical
  cwds (`C:/Users/me/Vault/Folder`), which herdr and hc accept as above.

**Not on Windows**

- herdr over SSH: its API is forwarded as a Unix socket (`ssh -L` into
  `/tmp`). The runtime says so and points to herdr-core over SSH, whose
  transport is `ssh.exe`'s own pipes (`C:\Windows\System32\OpenSSH\ssh.exe`
  is on the PATH by default).
- The `claude` kind's terminal view and shell tabs (no `script(1)`); Get
  started offers "Run in a PowerShell window" instead, through `cmd.exe /d
  /c start` as described above.
- Claude's "always allow in this project" leaves the folder only where there
  are uids (`projectRoot.ts`), so on Windows the rule stays in the cwd.

**WSL (ADR-0016, not measured: pakkesel has no WSL)**

- A WSL 2 Unix socket is not reachable from Windows, so herdr in WSL is not
  offered. herdr-core is: the `wsl` target runs `%SystemRoot%\System32\wsl.exe
  [-d <distro>] --exec sh -c '<remoteConnectScript>'`, the same script as
  over SSH, with no shell on either side, and everything above the
  connection follows the SSH path. The vault path in the distribution
  defaults to the drive mount (`C:\Users\me\Vault` → `/mnt/c/Users/me/Vault`)
  or the distro path of a `\\wsl.localhost\<distro>\…` vault when the
  runtime names that distribution. With the distribution left empty such a
  vault is refused (`wsl.exe` would use the default distribution, which the
  plugin cannot tell, and the same folder there is other files): name the
  distribution or set the vault path in WSL.

## The phone relay (`gjetr-relay`): hosts measured

The daemon, its wire and its CLI are specified in `relay/README.md`. These are
the facts measured on real hosts with real Tailscale, beyond what the Go tests
and the cross-language test (`tests/relayCross.test.ts`) cover.

**Linux** (Arch, systemd, `tailscaled`, 2026-11-29)

- `service install` writes a systemd user unit and starts it. Without linger
  the relay stops at logout; with it, the unit runs from boot.
- `hc` is found on the PATH first. Where an older `/usr/bin/hc` comes before
  `~/.local/bin/hc`, `hc_path` in `config.toml` pins the right one.
- `tailscale setup` needs the user to be the tailscale operator. The relay is
  then reached as `wss://<host>.<tailnet>.ts.net:<port>/`. A live session
  through `tailscale serve` carried a 69,185-byte `rpc.discover` intact, and
  the relay logged the connection under the tailnet node's address and login.
- Not measured: whether the relay and the `serve` publication come back after
  a reboot.

**macOS** (macOS 26.6, Apple silicon, standalone Tailscale 1.104.6, 2026-11-29)

- `install.sh` from the branch, run over SSH: picked the newest `relay-v*`
  release (`darwin-arm64`), checked its SHA-256 and installed to
  `~/.local/bin`. The binary carries no quarantine attribute (fetched by
  `curl`) and Go's ad-hoc signature, and it runs.
- `service install` writes `~/Library/LaunchAgents/com.github.nytafar.gjetr-relay.plist`
  (`RunAtLoad`, `KeepAlive` on failure, log `~/Library/Logs/gjetr-relay.log`)
  and runs `launchctl bootstrap gui/<uid>`. `bootstrap` returns before the job
  runs: a status read straight after it said not running, and the job was up
  a moment later. `Install` therefore waits up to 3 s for launchd to report it
  running. `bootout` returns before the old job is gone too: run over a
  running 1.0.0-beta.2 daemon (after an update to beta.3), the `bootstrap`
  right after it failed with `Bootstrap failed: 5: Input/output error` and
  left the relay stopped. `Install` now waits for the job to leave launchd
  (up to the plist's 10 s `ExitTimeOut`) and tries `bootstrap` up to three
  times; replacing a running daemon then took 0.6 s. The control socket is
  `~/.config/gjetr-relay/control.sock`.
- launchd's PATH has no `~/.local/bin`; the relay's own search found
  `~/.local/bin/hc` anyway.
- There was no `tailscale` on the PATH. The relay ran
  `/Applications/Tailscale.app/Contents/MacOS/Tailscale` (bundle id
  `io.tailscale.ipn.macsys`, the standalone variant). `serve --bg` worked
  without sudo and without an operator setting (`doctor` reports the
  operator check as not applicable on darwin). The Mac App Store variant and
  open-source `tailscaled` on macOS are not measured.
- `doctor` passed every check. An invite made with `pair --vault-path
  --space` carried both in the link (`p`, `w`). A device paired with it
  through `tailscale serve` from another tailnet machine, then opened a
  session: hc 0.1.22's `hello` and a 74,487-byte `rpc.discover` came through.
  `revoke` marked it revoked.
- Cancel over SSH (`pair --wait --watch-stdin`, 1.0.0-beta.3): with `ssh -T`
  and its stdin held open, the invite stayed live; killing the local `ssh`
  (SIGKILL) ended the remote `pair` and cancelled the invite 18 ms later, and
  its code was then refused with 4003. Without the flag (beta.2) the remote
  `pair` kept waiting, so a photographed code paired until it expired.
- Not measured: logout, reboot and sleep. A LaunchAgent in the `gui` domain
  runs while the user is logged in.

**Windows** (Windows 11 Home 26H2, build 26300, x64, Norwegian locale; hc
0.1.22 with its core running; no Tailscale; driven over an elevated OpenSSH
session as an administrator, and unelevated in the desktop session through
scheduled tasks; 2026-11-30, relay built from this branch as 1.0.0-win.1 to
.3 and served from a local fake release)

- The relay's Windows test binaries (pipe, DACLs, job, task, sessions)
  passed there as in CI, and so did `install.ps1`'s tests and the plugin's
  cross-language test, run with Node 26 from the prebuilt relay and fake hc
  (`GJETR_RELAY_CROSS_BIN`, `_HC`; no Go on the machine).
- `irm …/install.ps1 | iex` (the script piped to `Invoke-Expression`)
  installed `%USERPROFILE%\.local\bin\gjetr-relay.exe` and said the folder
  is not on the PATH. `service install` from the SSH session took 648 ms:
  the relay ran in the desktop session (1), **unelevated**, as the child of
  `"C:\WINDOWS\System32\conhost.exe" --headless <exe> serve --log …`, whose
  parent is Task Scheduler's `svchost.exe`. The desktop's visible top-level
  windows, listed from inside that session, had none for either process.
  (A test task's `powershell.exe -WindowStyle Hidden` did open a Windows
  Terminal window there: Terminal, the default console host, ignores it.)
- The config folder and `relay.key` came out as `<user>:(F)` and
  `SYSTEM:(F)` only (the folder with `(OI)(CI)`). The control pipe was
  `\\.\pipe\gjetr-relay-<user SID>`. The elevated SSH CLI and an
  unelevated one in the desktop session both reached the unelevated daemon:
  identification-level impersonation reads a high-integrity client's SID
  from a medium-integrity server.
- **Another local user** (a temporary account, run through Task Scheduler):
  opening the pipe was denied (`UnauthorizedAccessException`), the CLI's
  `status` and `revoke` with that pipe named got "Access is denied", and
  `relay.key` and `devices.json` could not be read. With the relay stopped,
  that user created a pipe of the relay's name first: the owner's CLI refused it
  ("the control pipe is owned by another user"), and the relay started by
  `service install` exited instead of listening; once that user let go,
  `service install` started it. (Its refusal reached no log, since serve
  wrote it to stderr; `--log` now takes it.)
- A device paired over loopback from `pair --url ws://127.0.0.1:18765/`, and
  a session through hc 0.1.22 carried its hello and a 74,487-byte
  `rpc.discover`. `hc connect` ran as the relay's child, unelevated, in a
  job; the relay itself runs inside Task Scheduler's job, and creating and
  joining the session's job inside it works. A client killed without a
  close frame: `hc connect` gone in 86 ms, the running core untouched.
  `revoke` during a session: 4002 at once, `hc connect` gone in 94 ms, and the
  revoked key refused with 4002 at the next handshake. The relay killed
  outright (`Stop-Process -Force`): `hc connect` gone in 82 ms, the job closing
  with the process.
- **hc's core started by a session**: a second relay, started by a scheduled
  task as the service is, with `HC_SESSION` naming an isolated core that was
  not running. The first session's `hc connect` started that core
  (unelevated, in session 1), and it kept running after the session ended,
  after that relay was killed, and after `schtasks /End` on its task: it
  left the session's job and is not ended with Task Scheduler's.
- `schtasks /End` ends the task's own process, conhost, and **leaves the
  relay running**, holding its port and pipe. `service install` and
  `uninstall` therefore stop it over the control socket's `stop` (the
  session closed with 4020, the daemon gone before `/Run`), and fail if it
  will not stop. A relay killed outright is **not** started again by the
  task's restart-on-failure: the task went back to Ready with result 0.
- An update over a running relay with a live session: `install.ps1` renamed
  the running binary to `gjetr-relay.exe.old` and installed the new one;
  `status` said binary 1.0.0-win.2, daemon 1.0.0-win.1, and `doctor` failed
  `daemon_version`; `service install` (569 ms) closed the session with 4020,
  started 1.0.0-win.2 with the same key, and deleted the `.old`.
- **Elevated, then unelevated**: a task registered from the elevated session
  is owned by Administrators with read only for the user, and an unelevated
  `service install` (as Gjetr's checklist runs it) was refused by `schtasks
  /Create … /F` ("Access denied"), after it had stopped the relay. The task
  XML now carries `RegistrationInfo/SecurityDescriptor` with full control for
  the user, Administrators and SYSTEM, and registers before it stops
  anything; with that, an unelevated install replaced an elevated one. The
  descriptor is applied when a task is created, not when `/F` replaces one.
  An unelevated process may create a task with this logon trigger for its own
  user.
- Not measured there: a logon (the desktop session was in use, so nobody
  logged off and on), Tailscale (not installed; left so), a phone, and the
  checklist in Obsidian (its CLI calls were measured directly).

**Windows, in CI** (GitHub's `windows-2025` runner image, Windows Server
2025, as its elevated administrator, 2026-11-30; `relay.yml`'s Windows job
and `TestWindowsServiceLive`)

- `service install` registered `\gjetr-relay` from its UTF-16 definition
  with `schtasks /Create /TN gjetr-relay /XML <file> /F`, and `schtasks /Run`
  started it: the daemon answered on its control pipe within Install's 5 s.
  `status` reported it running with its version, `doctor`'s service check
  passed, the log reached `%LOCALAPPDATA%\gjetr-relay\gjetr-relay.log`
  through `serve --log`, a second `service install` over the running daemon
  stopped it over the control pipe and started the task again, and
  `uninstall` deleted the task.
- `schtasks /Query /TN gjetr-relay /XML` prints the definition without its
  defaults: no `<RunLevel>` for `LeastPrivilege`, no `<Enabled>true`, and the
  logon trigger's `UserId`, given as a SID, comes back as `DOMAIN\user`.
  `service status` reads "enabled" as no `<Enabled>false</Enabled>`.
- The control pipe has the owner and the one protected allow entry it was
  made with. SDDL prints the built-in Administrator's SID as the alias `LA`,
  so the tests compare SIDs, not text. A pipe of the name made first, owned
  by Administrators: `Listen` refused to start on it and the CLI's `Dial`
  refused it as another user's.
- `CreateDirectory` and `CreateFile` with an owner of the user's SID and a
  protected DACL for the user and SYSTEM work from the elevated process (its
  default owner is Administrators otherwise). A file made inside such a
  folder inherits the two entries.
- A child that hc's session started with `CREATE_BREAKAWAY_FROM_JOB` left
  the session's job and outlived the session; the session's own process
  ended with it. A child started without it (the grandchild that holds hc's
  stdout) ended when hc exited and the job's handle closed.
- `install.ps1` under Windows PowerShell 5.1 took the newest `relay-v*`, a
  pin, refused a wrong checksum, and upgraded over a binary held open the way
  the loader holds a running program (read and delete shared): the old one
  was renamed to `gjetr-relay.exe.old` and the new one took its name.
- Pairing under the race detector took over 300 ms there (every new
  `devices.json` is written, flushed and scanned), past the handshake limit
  two tests had set for the step after it.


## The phone relay, protocol 2: what hc was measured to do

Protocol 2 of the relay (`gjetr-relay.2`: one socket, a control channel, up
to four pipes, the relay's own read-only calls) is specified in
`spec-relay-v2.md` in the docs root and decided in ADR-0019. As shipped in
0.12.0 (Lasse, 2026-12-07) it carries pipes only: the relay reads no files
for the phone (no `tail`, `file.read` or `file.list`; the transcript reader
is not in the binary), and the phone sends no early block. A pipe is an
`hc connect` (`pipe.open`) or, with the `codex` capability, a managed Codex
App Server's socket (`codex.open`, below). The relay's side is `relay/internal/relay/session2.go`. It rests on
these facts about `hc connect`, measured against hc 0.1.21 on this machine on
2026-12-03 with 64 to 69 terminals and three federated machines:

- **A frame may ride with `hello`.** `hello {generation: 1, framed: true}` and
  the frames of the first calls (`server.status`, `events.subscribe`,
  `doc.get`), written to `hc connect`'s stdin in one write, are all answered:
  the hello reply comes as the plain line it always is, then the calls'
  frames, then events. So the phone may send `pipe.open` and the pipe's first
  bytes in one flight, and the relay hands them to the child as they come.
  The relay's baseline run measured the same on 0.1.22.
- **Spawn to ready.** From starting `hc connect` to its hello reply: 1.5 ms
  median (1.4 to 4.1) with the core running. Starting a child ahead of the
  phone's `pipe.open` would save nothing a phone can see, so the relay starts
  each child when its pipe is opened.
- **Plain mode serves the relay's own calls.** Without a hello, `hc connect`
  answers JSON-RPC lines, one line each, in the order they were written. The
  relay keeps one such child for `terminal.list`, `doc.get` and
  `server.status` (`relay/internal/corecall`, one call at a time, 5 s limit,
  started again when it dies). Five calls ran on one child; a `doc.get` of a
  name that does not exist is a result, not an error. The live check is
  `GJETR_LIVE_HC=~/.local/bin/hc go test ./internal/corecall -run TestLiveHC -v`.
- **`terminal.list {all: true}` is the subscribe snapshot.** It returned the
  same 64 terminals as `events.subscribe`'s reply, each with the same 28 keys;
  `terminal.list {}` returned 53, without the finished ones. The result's
  other keys are `hidden_finished` and `machines` where the snapshot has
  `channel` and `seq`: the list has no sequence number, so a phone that shows
  it first still takes `events.subscribe`'s snapshot as the truth when it
  arrives. One call took about 20 ms on the idle machine and 40 to 140 ms
  while it was busy.
- **Sizes.** That list was 75,841 bytes as JSON and 10,191 deflated (80,916
  bytes with 69 terminals); `doc.get {name: "herdr-app"}` 5.9 KB and 1.8 KB.
  The relay deflates a body of 256 bytes or more when the phone named
  `z.deflate-raw` and the result is smaller, each message on its own.

### Codex pipes: the phone's way to a managed App Server

The phone reaches a managed Codex agent's App Server (see "Codex: managed
App Server") through a pipe on its protocol 2 socket whose far end is the
App Server's Unix socket on the host. The phone names the agent by
`{bindingId, generation}` only (`src/relay/codexStreams.ts`,
`RelayMux.openCodex`); the relay finds the live, local, newest-generation
server terminal of that binding with its own `terminal.list`, builds the
path `<dir>/<binding>.<gen>.sock` from its own environment (`gjetr/codex`
under `$XDG_RUNTIME_DIR`, `/run/user/<uid>` or `~/.cache`), requires the
`gjetr.codex.sock` label to name it, checks ownership and permissions, and
dials it in Go (`relay/internal/relay/codex.go`). The rules and refusal kinds
are in `relay/README.md`, "Codex pipes". Dialling in Go, not a
`codex app-server proxy --sock` child, keeps the relay free of the Codex
binary and its PATH, and costs one file descriptor per pipe instead of a
process.

Verified on 2026-12-07 on this machine (Codex 0.174.0, an isolated
herdr-core 0.1.23, the relay built from this branch on port 18799, the
phone's own code bundled for Node):

- **Codex makes the listen path a link.** `codex app-server --listen
  unix://<dir>/<binding>.1.sock` leaves a symbolic link at that path to a
  socket `/tmp/codex-daemon-<uid>/<64 hex>`, a folder of mode 0700. Node's
  `net.connect` follows it, so the desktop never noticed. The relay follows
  exactly one link, to a socket in a folder only the user can write.
- **Through the relay.** `codex.open` to `pipe.opened` took 14 ms; the
  WebSocket upgrade, `initialize`, `thread/start`, `turn/start` against the
  Responses stub, `turn/completed` and `thread/read` (one turn, the
  `userMessage` and the `agentMessage`) all went through the pipe unchanged.
  An unknown binding was refused `not_found`, generation 2 of a binding at 1
  `stale`, a terminal with the binding label but no server role
  `not_found`. Closing the WebSocket ended the pipe and left the App Server
  running.
