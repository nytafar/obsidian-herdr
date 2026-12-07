# Runtimes: which herdr, on which machine

A **runtime** is something the plugin can connect to: a **kind** on a
**target**. The kind is **herdr**, the terminal multiplexer this plugin has
always supported, **herdr-core**, the headless `hc` runtime, or **Claude, run
by Obsidian**, the simple mode that needs no multiplexer at all. The target is
**this machine** or an **SSH host**; Claude run by Obsidian is this machine
only. Settings → Gjetr → Runtimes lists them.

One runtime is **active** at a time. The agent list, the folder actions, the
notifications and the status bar counts are all for the active runtime;
switching tears the connection down and opens the next one.

## Getting started

With no runtime that connects (the default local herdr is not installed, or
the active runtime fails), the agent list shows **Get started** instead of
"Not connected"; the **Get started** command opens the same card in a modal
whenever you want it. It scans this machine for `claude` and `hc` once when
it first shows, and again on **Check again**. It offers (ADR-0008):

- **Start now with Claude, run by Obsidian**, when `claude` is found: adds a
  Claude, run by Obsidian runtime unless there is one, makes it active, and
  starts an agent at the vault root. When `claude` is missing, the card links
  Claude Code's setup guide and shows its official install command; it never
  runs it.
- **Install herdr-core**, with its official command for this platform:
  `curl -fsSL https://releases.herdr.dev/core/install.sh | sh`, or on Windows
  `irm https://releases.herdr.dev/core/install.ps1 | iex`.
  - **Copy** puts it on the clipboard, on every platform.
  - **Run in a terminal tab** opens a shell tab in the vault that prints the
    command, runs it while you watch (Ctrl+C stops it), then leaves you at
    your shell. Shell tabs
    belong to Claude, run by Obsidian, so a runtime of that kind is added
    (not made active) when `claude` is found; without either, the button is
    disabled with the reason.
  - **Run in a PowerShell window**, on Windows instead: Windows' own
    PowerShell window opens in the vault with the command, and stays open
    when it has finished. **Check again** then finds `hc` without restarting
    Obsidian.
  - **Ask Claude** makes the Claude, run by Obsidian runtime active and starts
    an agent named "Install herdr-core" in the vault, prompted to run exactly
    that command and then `hc --version`. That agent always runs in the
    asking permission mode (`manual`), whatever the runtime's **Permission
    mode** says, and keeps it after a resume, so the installer arrives on the
    native view's waiting card with the full command, and nothing runs until
    you press Allow. Its card offers only **Allow** (once) and **Deny**, never
    "Allow for this session" or "Always allow in this project", which would
    save a lasting rule for `curl` and `sh` in the vault's settings; for the
    same reason that agent has no terminal view, where Claude's own dialog
    offers one.
- **After the install**: once `hc` is found, **Add herdr-core on this
  machine** (or **Use herdr-core on this machine** when such a runtime exists)
  adds the runtime, makes it active, and once it connects opens the Claude
  session hook's consent modal ([below](#the-claude-session-hook)); closing
  it leaves the hook out.
- **Prefer the herdr terminal app?** links herdr's install docs.

The plugin itself never downloads or installs anything: the installer runs
only where you see it, in a terminal tab or as a tool call you allow.

## Starting agents: the + button and the agent catalog

The **+** at the far right of the agent list's toolbar starts an agent at the
vault root: a **left click** starts the active runtime's default agent, a
**right click** (or the context-menu key) opens its **agent catalog**, the
default first and checked. **Start agent here** in a folder's menus and the
command palette starts the default too.

The catalog is per runtime, worked out once the runtime's connection is up
(after its first answer, so herdr's version and hc's handshake are known)
and kept for that connection, never looked up per start or per repaint:

- **What is installed.** On this machine, the same search as for the herdr
  binary: Homebrew, `/usr/local/bin`, `~/.local/bin`, the extra PATH entries,
  then your login shell's PATH. On an SSH herdr runtime, one
  `ssh -T <host> sh -c '…'` that asks your own shell there for its PATH
  (`$SHELL -l -i -c 'printenv PATH'`, the shell agents start in, so nvm,
  bun and npm-global installs count), then looks on that PATH, the
  non-interactive one, and the same three directories. On an SSH herdr-core
  runtime, the same script in one `machine.exec` over its connection. Only
  the built-in agent CLIs found are listed.
- **herdr** starts an agent kind with `agent.start`, which runs that kind's
  own program; kinds the server's version does not accept are left out
  (`muse` needs 0.9.0, `letta` 0.9.1).
- **herdr-core** also lists hc's own templates (`~/.config/herdr-core/templates`
  on its machine), started as hc runs them.
- **Claude, run by Obsidian** offers Claude Code only.
- **Your own entries** (Settings → Gjetr → Agents, the + of **Your agent
  CLIs**, then the entry's own page) show on every runtime: a wrapper,
  another command, or an agent with extra arguments. One that cannot start
  on the active runtime is marked in settings, with the reason: herdr cannot start a command of your own (herdr-core can), or the
  runtime is Claude, run by Obsidian. One whose command was not found is
  marked "not found" and still starts, in case the check looked on another
  PATH than the one it runs on. A command is a name or a path; on a Windows
  herdr-core it may be a Windows path (`C:\Program Files\Agent\agent.exe`,
  either separator), which a POSIX machine refuses at start.
- **Hidden** entries (the eye on a built-in's row in settings, **Hide from
  the menu** on your own entry's page) stay out of the menu.

The **default** is per runtime, set on the runtime's page (**Default agent**),
and falls back to the first installed entry. A left click right after
connecting starts a default of the runtime's own at once; finding the first
installed one waits for the check, and says so when that takes a moment. Upgrading keeps the old
**Default agent kind**: every herdr and herdr-core runtime starts with it as
its default (Claude, the old default, needs none: it leads the catalog
wherever it is installed). If nothing is found, + says so instead of starting anything.

**Check again** in the Agents settings looks again after you install an agent
CLI, without reconnecting.

## Adding, editing and removing

**Settings → Gjetr → Runtimes** lists the runtimes in the switcher's order.
A row says what the runtime is and where, marks the active one **Active**,
and carries a warning mark while it has a problem. A row opens that
runtime's page.

- **Add runtime**, the + in the list's header, creates a herdr runtime over
  SSH and opens its page. Change **Kind** and **Target** first; the fields
  below them follow.
- Fields of the active runtime reconnect as you type (after a short pause);
  fields of another runtime are only saved. Renaming never reconnects.
- **Problems** on the page names anything still missing, such as an SSH host,
  as you type.
- **Use this runtime** on the page makes it active; on the active one the
  same row is **Reconnect**.
- **Order** moves it up or down the list, which is the order the switcher
  shows. With a row of the list focused, Alt+Up and Alt+Down do the same.
- **Remove runtime** removes it after asking, as does Delete with its row
  focused. Its pinned agents are forgotten, and terminal tabs opened on it
  say the runtime is no longer configured. The last runtime cannot be
  removed.

A runtime keeps its identity when you edit it: terminal tabs and pins stay
attached to it whatever you change, the host included.

## Switching

- **One runtime**: nothing to switch, no button.
- **Two**: the agent list's toolbar has a button (laptop for this machine,
  server for an SSH host) that switches to the other one.
- **Three or more**: the same button opens a menu of all of them, the active one
  checked.
- **Gjetr: Switch runtime** in the command palette works for any count, and has
  no default hotkey.

With more than one runtime the status bar shows the active one's name beside
the counts; its tooltip always does. Renaming a runtime is display only: the
status bar and the settings' active runtime line follow the new name at once, without a
reconnect.

Terminals are pinned to the runtime they were opened on: a local terminal keeps
running, keeps its title, and reconnects, toggles mode and rebuilds against its
own herdr after the list has switched to another runtime, and the other way
round. Its status line says where it runs. Pane ids repeat across servers, so a
remote `w4:p1` row opens its own terminal rather than revealing the local
`w4:p1`.

## herdr on this machine

The runtime a fresh install starts with, named **Local**.

- **Socket path**: the herdr server's socket. The plugin also asks
  `herdr status server --json` and prefers its answer.
- **Herdr binary**: empty means auto-discovery in `/opt/homebrew/bin`,
  `/usr/local/bin`, `~/.local/bin`, the extra PATH entries, then your login
  shell's PATH. Set it when Obsidian was launched from the Dock. A leading
  `~` is expanded. Terminal tabs on this runtime find the binary the same way
  even while another runtime is active.
- **Workspace ID**: pins the herdr workspace. Empty means the workspace labelled
  like the vault folder, then the one with the most panes inside the vault.

## herdr over SSH

Run agents on another machine and see them here. The plugin forwards herdr's API
socket over SSH for the list and the actions, and runs herdr's terminal bridge on
the far side for terminals.

### The vault must exist on both machines

Everything the plugin does is relative to the vault: which workspace matches,
which folder an agent starts in, which note a terminal opens beside. The remote
host therefore needs a copy of this vault at **Remote vault path**, kept in sync
by whatever you already use, such as Obsidian Sync, Self-hosted LiveSync,
Syncthing or a git remote. The plugin does not sync anything itself. Tested with
a mirrored vault on 2026-09-06; it works. The same holds for herdr-core over
SSH: its **Remote vault path** must point at a synced copy too.

### The vault on an SSH host

Leave **Remote vault path** empty and the plugin finds the copy itself, for
herdr and herdr-core over SSH alike. It gives the vault an id and writes it in
two places, because no one place travels with every kind of sync:

- **`.gjetr`** at the vault root, a small text file. git, Syncthing, rsync,
  Dropbox, iCloud and Nextcloud copy it with the notes. Obsidian Sync does not:
  it never syncs dotfiles outside the config folder.
- **`vaultId`** in the plugin's `data.json`. Obsidian Sync carries it when
  **Installed community plugins** is on, as does anything that copies the
  config folder. A vault in git often ignores the config folder, which is why
  this cannot be the only place.

Both are written the first time an SSH runtime needs them; let them sync.

When the runtime connects, one `ssh` searches the host. On macOS and Linux
that is a `sh` script, on a Windows host (a herdr-core runtime whose remote
hc is `hc.exe` or a `C:\…` path) PowerShell. It looks under `~/Vaults`,
`~/vaults`, `~/Obsidian`, `~/Documents`, iCloud's Obsidian folder, the cloud
storage folders, `~/Dropbox` (on Windows `OneDrive` and `iCloudDrive`), then
the home folder, three folders deep (two in the home folder). It skips hidden
folders, `node_modules`, `Library` (`AppData` on Windows) and symlinks, and
gives up after 8 seconds. It stops at the first folder whose marker holds this
vault's id. A host the marker has not reached yet gets the one vault (a folder
with a config folder) named like this one, else the one folder with that name.
Several of them is left to you.

The search runs once per runtime while Obsidian runs: later connections reuse
what it found. The runtime's page shows the result under **Vault on the
host**. **Use this path** writes it into the field, and **Search again** asks
the host anew. A search that found nothing, or got no answer, runs again at
the next connection.

A path you type wins and is never replaced. Connecting does not wait for it:
the same search checks it in the background. A folder that does not exist,
or one whose `.gjetr` holds another vault's id, is a notice and a warning on
the page, with where this vault is if the search found it, instead of an
empty agent list.

For an always-on vault on Android, there is
[livesync-native](https://github.com/nytafar/livesync-native), our native client
for Self-hosted LiveSync, coming to other platforms.

### Fields

- **SSH host**: `user@host` or an alias from `~/.ssh/config`. Login must succeed
  without a prompt; the plugin runs `ssh` non-interactively.
- **Remote socket path**: the herdr server's socket on the remote host, usually
  `~/.config/herdr/herdr.sock`. A `~` is fine here (see below).
- **Remote herdr binary**: leave it empty to have the plugin find herdr on the
  remote host: the non-interactive SSH `PATH` first, then `/opt/homebrew/bin`,
  `/usr/local/bin` and `~/.local/bin`, since non-interactive SSH usually has a
  minimal `PATH`. Set a path, such as `/home/you/bin/herdr` or `~/bin/herdr`
  (`~/` is the remote home), only when herdr lives somewhere else.
- **Remote vault path**: where the mirror lives on the remote host. Leave it
  empty to search the host for it (see above). With neither a path nor a
  search result, the folder actions refuse rather than send a local path to
  the remote host.
- **Workspace ID**: as for a local runtime, on the remote server.

The Status group on the runtime's settings page shows the tunnel state; a dropped link reconnects
with backoff. The native view is for local panes only on herdr; an SSH herdr
runtime's tabs show the terminal. (herdr-core reads transcripts over its
connection, so its SSH runtimes have the native view; see below.)

### Two caveats

**The tilde.** `ssh -L local:~/x` does not expand `~` on the remote side; the
forward binds and then every connection through it dies silently. The plugin asks
the remote host for `$HOME` and expands the path itself, so `~` in **Remote
socket path** is safe even though it would not be in a hand-typed command.

**Terminals do not use the forward.** herdr's terminal bridge talks to a
different socket inside the CLI process, so remote terminals run the CLI on the
far side: `ssh -T <host> sh -c '…' herdr terminal session control|observe …`,
where the script runs the remote binary or searches for it. That is why herdr
must be findable on the remote host even when the tunnel is healthy.

### Checking by hand

```bash
ssh <host> <remote binary> status server --json
```

With the binary field empty, `ssh <host> 'command -v herdr; ls
/opt/homebrew/bin/herdr /usr/local/bin/herdr ~/.local/bin/herdr'` shows where
the search will look.

proves the server is up and prints its socket path. Nothing is created on the
remote host by the plugin unless you start an agent.

## herdr-core

A herdr-core runtime connects to `hc`, the headless herdr runtime, through
`hc connect`: on this machine directly, on another over `ssh -T`. There is no
socket to set and nothing to forward.

It is also the runtime Obsidian on a phone can reach: there the same entry is
connected through a relay on the host, not over SSH. See
[mobile.md](mobile.md).

### Setting one up

1. In **Settings → Gjetr → Runtimes**, add a runtime and set **Kind** to
   herdr-core (hc).
2. **This machine:** leave **Hc binary** empty to search Homebrew,
   `/usr/local/bin`, `~/.local/bin` and the login shell's PATH, or give the
   full path. `hc connect` starts the core if none runs.
3. **SSH host:** set the host (key login without a prompt; the plugin uses
   `BatchMode=yes`), the **Remote vault path** or nothing to have it found
   ([The vault on an SSH host](#the-vault-on-an-ssh-host)), and leave **Remote hc binary**
   empty unless hc lives somewhere unusual: the plugin then looks for `hc` or
   `herdr-core` on the non-interactive PATH and in `~/.local/bin`, as the core
   does when it adds a machine. hc must be installed on the host; nothing is
   needed locally but `ssh`.
4. **Space** is optional. Empty matches the herdr-app space named like the
   vault folder, then an unnamed space whose first terminal runs inside the
   vault (Herdr UI names such a space after that folder), else every terminal
   whose working directory is inside the vault. Agents the plugin starts are
   labelled for the matched space, so Herdr UI shows them there. Set it to a
   space's name or id to pin the runtime to that space.
5. Make it active from the list, the agent list's switcher or **Switch
   runtime**.

The runtime page's Status group shows the transport, the core's name, version and
generation, and which space or folder the list is scoped to. A core that
speaks another protocol generation is reported there and in a notice, and the
plugin connects anyway. A missing binary or an unreachable host is reported
the same way as for herdr.

### What works

- The agent list shows the space's (or the vault's) agent terminals with live
  status: a terminal counts as an agent when the program reports its status
  (`claude-code`, `codex`, …) or a known agent runs in it. Done and idle follow
  herdr-app's shared `herdr.seen` label, so an agent seen in herdr-app is not
  "done" here either.
- Pins are the shared `herdr.pinned` label: pinning in Obsidian pins in
  herdr-app and on the phone, and the other way round.
- **Start agent here** runs the runtime's default agent in the folder, in
  your own shell, labelled for herdr-app's space when one matched; the +
  menu also lists hc's templates (see
  [Starting agents](#starting-agents-the--button-and-the-agent-catalog)). **Terminate agent** kills
  and removes the terminal.
- The connection comes back on its own after the core restarts or the SSH
  line drops.

- **Terminal tabs** work as on herdr: control types and sets the terminal's
  size, observe only watches. hc has no single controller: whoever typed,
  resized or clicked into the tab last sets the size, and a tab whose size
  another viewer took draws at that size until you type, resize or focus it.
  A tab that opens hidden leaves the size alone until it is shown. A tab
  follows the program across a restart of a kept terminal and a lost
  connection on its own, keeps trying while the connection or the terminal
  is away, shows the program's last output, and says so when it exits.
- Looking at an agent's tab (window in front, tab on screen), in the terminal
  or the native view, marks it seen in herdr-app's shared `herdr.seen` label,
  so its "done" clears here, in herdr-app and on the phone.

herdr-core has no tabs, splits or pane focus, so those are left out rather
than offered and refused. Rename names the agent's session rather than the
terminal, whose name is fixed ([usage.md](usage.md#agent-names)).

- **The native view** works on herdr-core, on this machine and over SSH,
  for a Claude whose terminal carries the session hook's label (below). It
  follows `/clear` and `--resume` like on herdr, prompts go through
  `terminal.send` (queued while the agent works), keys through
  `terminal.keys`, and the waiting card names hc's blocked kinds (permission,
  question, sign-in). On an SSH runtime the transcript is read over the
  runtime's connection with hc's `file.read`, so nothing needs mounting.
- A terminal without the label stays a terminal: the view switch says
  `no Claude session label; run "Install or remove the Claude session hook"`
  (or `no Claude session in this terminal` when Claude is not running in it),
  and switches to the native view by itself once Claude labels it. A label
  whose pid is not the terminal's foreground process is not taken either,
  and the switch says the label belongs to another process: a wrapper that
  forks Claude instead of exec'ing it does that, and so does a label an
  earlier Claude left behind. Start Claude with `exec` in the wrapper. When
  Claude exits, or hands the terminal to an editor, the tab shows the
  terminal again.

### Codex (managed)

On a herdr-core runtime the + menu offers Codex twice:

- **Codex** is plain Codex in a terminal, as before. Gjetr reads its status
  but has no native view for it.
- **Codex (managed)** starts a private Codex App Server for the agent in a
  hidden terminal, and Codex's own TUI as a client of it. The native view is
  a second client of the same thread, so you can switch between them and
  answer from either. See [native-view.md](native-view.md#codex-managed)
  for shared input and recovery.

Managed Codex needs Codex 0.172.0 or newer found in the agent's folder (a
mise or asdf shim is resolved to the program it runs), and one of: Obsidian
on the same machine as the core (Linux or macOS), a Linux host reached over
SSH from Obsidian on Linux or macOS, or a phone through a `gjetr-relay` on a
Linux or macOS host that carries the App Server (see
[mobile.md](mobile.md)). Every other combination, Windows and WSL included,
says "managed Codex is not available from this device yet". A
check runs on the host before each start, and a failed check says why in the
agent table and on the refused start.

The agent shows as one row. While its terminal is closed the row is the App
Server ("Terminal closed"); once the server has ended it says "App Server
stopped", and **Restart** in the row's menu starts a new one on the same
thread. A start another Obsidian began but never finished appears after two
minutes as "Unfinished managed start" in the settings, with **Remove**.
**Terminate agent** ends both terminals; the thread stays in Codex's history.

Nobody owns the input: the native view and the terminal are equal clients of
the thread, in every Obsidian connected to the core, and either can send at
any time.

### The Claude session hook

A Claude Code `SessionStart` hook labels the hc terminal Claude runs in with
its session (ADR-0006). It runs at every start, resume, `/clear`, compact and
fork. It is installed on the machine the runtime runs on, through the
runtime's own connection: for an SSH runtime, on the remote host.

1. Make the herdr-core runtime active.
2. Run **Install or remove the Claude session hook** from the command palette,
   or press **Review** on **Claude session hook** on the runtime's page,
   which also shows whether it is installed, outdated or absent.
3. The modal shows the exact script and the exact `SessionStart` entry, and
   where they go: `$CLAUDE_CONFIG_DIR` as the core's environment has it, else
   `~/.claude`. Nothing is written until you press **Install** (or
   **Update**).

Start Claude again after installing: Claude Code reads its hooks when a
session starts up, and a Claude already running may not pick a new one up.

It writes `hooks/obsidian-herdr-session.sh` and one entry in `settings.json`.
Every other setting in that file keeps its value: herdr's own hook and every
other hook stay as they are. The file is rewritten in standard JSON
formatting, as Claude itself writes it, so a hand-formatted file comes out
reformatted (its indentation and line endings are kept). If the rewrite would
change a value, the plugin refuses and says why: a number JavaScript cannot
hold exactly, or a key that appears twice. Then add or remove the entry by
hand. **Remove** takes out that entry and deletes the script. A
settings file that is not valid JSON is refused, not repaired. If the file
changes between the modal opening and the click, nothing is written.

The hook needs only `sh` and `awk`. It does nothing outside an hc terminal,
for subagents, and for a Claude started by another Claude.

Check by hand from inside an hc terminal running Claude:
`hc get "$HC_TERMINAL_ID" --json` shows `labels["obsidian-herdr.session"]`.


A herdr-core runtime shows only its own machine's terminals, never the
`machine/tN` ones the core federates from elsewhere. To see hc on another
machine, add an SSH runtime for it.

### Phone access

Gjetr on a phone reaches a herdr-core runtime through `gjetr-relay`, a small
daemon on the runtime's host (`relay/README.md` in this repository). The
relay listens on loopback, Tailscale publishes it on your tailnet with
`tailscale serve`, and each phone pairs with its own key.

The phone icon at the top of the agent list, **Set up** on the runtime's
page, the command **Gjetr: Set up phone access**, or the line in Get started
opens a checklist. It is offered for herdr-core on this machine or over SSH,
not through WSL. Over SSH the host must be Linux or macOS; a Windows host is
set up from Obsidian on that machine. Each step runs the
installed `gjetr-relay` CLI on the runtime's host (directly, or over SSH
with the same options as the hc connection) and only the first unfinished
step can be acted on:

1. **Relay installed.** If not, its official install command, with Copy,
   Run in a terminal tab (`ssh -t <host> '…'` for an SSH runtime) and Ask
   Claude. For a local runtime on Windows it is `install.ps1`, run in a
   PowerShell window. The plugin never downloads or runs the installer itself.
2. **Service running.** **Start the relay** runs `gjetr-relay service
   install`: a systemd user unit, a LaunchAgent, or on Windows a Task
   Scheduler task at logon. On Linux without lingering the relay stops at logout; the
   checklist shows `sudo loginctl enable-linger $USER` to copy. A service
   still on the old binary after an update (its `status` reports a
   `daemon_version` other than the installed binary's) gets **Restart the
   relay**, the same command.
3. **herdr-core found** by the relay.
4. **Published on the tailnet.** Each failed Tailscale check with its fix;
   with every check passed, **Publish** runs `gjetr-relay tailscale setup`.
   When its HTTPS port already serves something else, the fix is the
   suggested `gjetr-relay tailscale setup --https <port>` on the host; the
   relay's commands find the publication on that port afterwards.
5. **Reachable from here**: this machine fetches the relay's `/status`.
6. **Pair a device**: a name, then a QR code and the link. Scan it with the
   phone's camera app or with **Scan with camera** in Gjetr on the phone, or
   copy the link and use **Paste pairing link** there. The link carries the
   runtime's id, the vault's folder on the host (the remote vault path, or
   this vault's folder for a local runtime) and the space, so a phone
   without synced settings knows them. The code expires after ten minutes;
   closing the checklist or pairing again cancels it before that. Over SSH
   the cancel reaches the host with relay 1.0.0-beta.3 or newer
   (`pair --wait --watch-stdin`); with an older relay the code stays
   usable until it expires.
7. **Devices**, each with **Revoke**. A revoked phone is dropped at once,
   deletes its keys and offers to pair again.

On the phone, **Connection** in its settings (the gear in the agent sheet)
shows the paired relay and **Forget this relay**. A runtime the phone holds
no keys for does not connect: the phone shows how to pair instead. The rest
is in [mobile.md](mobile.md).

### Checking by hand

```bash
hc ls                      # this machine
ssh -T <host> hc connect   # should wait silently; Ctrl-D to leave
gjetr-relay doctor         # the relay's checks, each failure with its fix
```

## Claude, run by Obsidian

The simple mode: the plugin starts Claude Code itself, as its own child
process, with no herdr or hc to install. It is for getting started; the
multiplexers are where agents outlive Obsidian or run on other machines
(ADR-0007).

### Setting one up

**Add runtime**, then **Kind** → **Claude, run by Obsidian**. The target is
this machine and cannot be changed. Two fields:

- **Claude binary**: empty means the `claude` found in `/opt/homebrew/bin`,
  `/usr/local/bin`, `~/.local/bin`, the extra PATH entries, then your login
  shell's PATH. Set it when Obsidian cannot find Claude.
- **Permission mode**: what new and resumed agents may do without asking:
  **Ask (default)**, **Accept edits**, **Plan**, **Auto** or **Don't ask**.
  It is passed to every process with `--permission-mode`, so your own Claude
  default never decides it. **Ask** is passed as `manual`, the name
  `claude --help` lists for Claude's asking mode; in it every tool that needs
  a permission waits for you on the native view's waiting card.

Make it active with the plug, or with the switcher, like any other runtime.
The runtime page's Status group names the binary, the permission mode and how many agents
run and how many are stopped.

### What works

- **Start agent here** from a folder's menu, the command, or the + in the
  agent list starts one in that folder (the catalog here is Claude Code
  alone). Its process starts at once, so the
  first prompt does not wait for it, and its tab opens in the native view.
- **The agent list** shows every session the plugin started in this vault.
  Running ones show their live status from Claude's own stream: working,
  done, or blocked with what it waits for. After Obsidian restarts, or the
  plugin reloads, every row comes back **stopped**. Opening a stopped row, or
  sending it a prompt, resumes the conversation (`claude --resume`). This
  works in a symlinked folder and with `CLAUDE_CONFIG_DIR` set, since the row
  records that its session started rather than guessing where Claude put the
  file.
- **The native view**: prompts, queued prompts, `/` commands and **Stop**
  (which interrupts the running turn) go straight to the process, and the
  waiting card answers permissions, questions and plans itself
  ([native-view.md](native-view.md)). `/clear` is followed, and the row keeps
  the new session, so a later resume reopens the conversation after the
  clear.
- **The terminal view** (Linux only for now): the tab's
  view switch shows Claude's own terminal interface, running as
  `claude --resume <session> --permission-mode <mode>` in the agent's folder
  on a real terminal that `script(1)` provides. You type in it as in any
  terminal; a permission it asks for is answered there too. An agent runs
  one process at a time, either the headless one the native view talks to or
  this one, so switching the view moves the agent: its current process stops
  and the other starts with the same conversation, about a second for the
  switch and two or three more while Claude draws its screen. While the agent
  is working, or waiting for an answer in the native view, the switch waits
  for the turn to end and the tab says so. A prompt from the native view to
  an agent in its terminal moves the agent back first and goes to it there;
  the send waits for that, and fails with the reason if a Stop comes first.
  A tab opened while a switch runs waits for it and then shows whatever
  runs. Closing the tab leaves Claude
  running; opening the row again, in the same Obsidian session, shows the
  same screen. The list shows its status as Claude reports it to the
  terminal (working, done, blocked), and **unknown** until it reports one;
  a Claude older than 2.1.295 never does. Since such an agent may be in the
  middle of a turn, moving it to the native view, or prompting it there,
  asks you before it is stopped (unless nothing was ever typed into it), and
  a prompt you decline to move it for is not sent. A `/clear` typed in the terminal is not
  seen, so a later resume reopens the conversation from before it.
- **Open shell here** from a folder's menu or the command opens a plain shell
  (your `SHELL`) in that folder, in a tab of its own; Ctrl-C interrupts
  what runs in it, a command it was opened with included. It is not an agent and
  has no row. It lives while a tab shows it: hiding the tab keeps it, closing
  its last tab ends it (also once its runtime has been removed), and `exit`
  ends it until the tab reconnects, which
  starts a new one in the same folder.
- **The row menu** has **Stop agent** for a running row: the turn is
  interrupted, the process ends, and the row stays as a stopped session.
  Nothing starts the agent again behind a stop: a tab opened while it stops
  says so, and opening it once it has stopped resumes it. A tab that was
  hidden through the stop says the agent stopped when you show it again;
  **Reconnect** resumes it there.
  **Forget agent** removes a stopped row; Claude keeps its transcript in
  `~/.claude/projects` (or under `$CLAUDE_CONFIG_DIR`). **Continue in
  herdr** or **Continue in herdr-core** appears when such a runtime is
  configured on this machine and the session has had a turn (before that
  there is no conversation to continue): it stops the process and, once it
  is gone, starts
  `claude --permission-mode <mode> --resume <session>` in the same folder on
  that runtime, in this runtime's permission mode rather than your own
  default, switches the list there, and removes the row here. Until then the
  row cannot be started here; if the other runtime does not take it, the row
  stays stopped here, to resume as before.
- Pins work as on herdr, stored in the plugin's settings.

### Limits

- **No terminal view or shell on Windows**, which has no `script(1)`, and
  **none on macOS yet**: the code for macOS's `script` is written but has not
  been checked on a Mac, so it stays off until it is. The view switch shows
  the terminal disabled with the reason, and agents stay in the native view.
- **Agents end with Obsidian.** Closing Obsidian, unloading or reloading the
  plugin, or removing the runtime stops every agent in order: what is waiting
  for an answer is denied, a running turn is interrupted, then the process
  gets end of input, then SIGTERM, then SIGKILL. An agent in its terminal
  view, and a shell, get their own signal first (SIGTERM for Claude, a hangup
  for a shell), then `script` is ended, then everything is killed. Shells
  are not kept across restarts: a restored shell tab says so. If Obsidian
  crashes, or is killed, a watchdog beside every terminal ends it within a
  second. Switching to another runtime
  does not stop them: their rows come back live when you switch back, and an
  agent left waiting on a permission waits for you.
- **This machine only.** Over SSH, use herdr or herdr-core.
- **No tabs, splits or focus.** The row name is the folder's, made unique
  like herdr's agent names, until the session has a name: **Rename agent**
  sends Claude `/rename` (not while it works, and not while it shows its
  terminal view, where you run `/rename` yourself).
- **"Always allow in this project"** writes to the `.claude/settings.local.json`
  of the agent's git repository, not of its folder: in a vault that is a git
  repository, that is the vault's root, and the rule applies to every agent
  in the vault. Outside git it is the folder's own file. The card names the
  exact file and says how far the rule reaches before you press it, and the
  button is left out where the file cannot be told for sure.
- Sign-in, API key and model errors show as a notice with Claude's own words
  and its reason, such as `api_error`; the agent stays usable after them.

### Checking by hand

```bash
which claude && claude --version
script --version            # util-linux on Linux; BSD script on macOS
# While a terminal view or shell tab is open, its processes:
ps -eo pid,ppid,args | grep -E 'oh-pty|script -q' | grep -v grep
```

## Windows and WSL

Newer and less tested than macOS and Linux (issue #121). For setting up step
by step, see [windows.md](windows.md).

- **Finding programs.** Besides the PATH Obsidian started with, the plugin
  reads the PATH from the registry, so a program installed while Obsidian
  runs is found without a restart, and it looks in the usual install
  folders: `%USERPROFILE%\.local\bin` (Claude Code's installer does not put
  it on the PATH), `%LOCALAPPDATA%\Programs\herdr-core`, herdr's
  `%LOCALAPPDATA%\Programs\Herdr\bin`, Codex's, WinGet's links, npm's
  `%APPDATA%\npm`, pnpm, Volta, Scoop and Chocolatey. **Extra PATH
  entries** are separated by `;` here.
- **herdr** runs natively. The plugin talks to it over its named pipe, found
  from the socket path herdr reports; leave **Socket path** at its default.
  Start herdr from an ordinary (not "Run as administrator") window: an
  elevated herdr refuses an ordinary Obsidian.
- **herdr-core** runs natively and also inside WSL. If Obsidian cannot start
  the core, the connection error shows hc's own hint, which is usually to run
  `hc server start` in a terminal.
- **herdr-core in WSL**: add a herdr-core runtime with the target **WSL on
  this machine**. **Distribution** is the name `wsl -l` shows, empty for the
  default one; hc is found there on the PATH, then in `~/.local/bin`. The
  vault's path inside WSL defaults to its drive mount (`/mnt/c/…`); set
  **Vault path in WSL** when the distribution mounts drives elsewhere. A
  vault opened from `\\wsl.localhost\<distribution>\…` maps to its path there
  only when **Distribution** names that distribution; left empty, set one
  or the other. herdr in WSL is not offered: its socket
  cannot be reached from Windows. Claude, run by Obsidian runs on Windows
  itself, not in WSL.
- **Claude, run by Obsidian** has the native view only: Windows has no
  `script(1)` for its terminal view and shell tabs. An npm install
  (`claude.cmd`) works: the plugin runs the program it points at.
- **Not on Windows:** herdr over SSH (its socket is forwarded as a Unix
  socket); use herdr-core over SSH, which needs only Windows' own `ssh`.
- **The Claude session hook** for herdr-core has a PowerShell version, which
  the plugin installs on a Windows core the same way, after you agree. On
  Windows, herdr's native view needs herdr's own Claude integration
  (`herdr integration install claude`).

## Upgrading from the local/remote settings

Versions up to 0.4.0 had a local herdr and one remote profile. On first load the
plugin turns them into runtimes and saves once:

- the local herdr becomes **Local**, with your socket path, binary and
  workspace ID;
- a remote profile with an SSH host becomes a runtime named after the host, with
  its socket, binary and vault path, whether it was switched on or not;
- the workspace ID goes to both, since it applied to whichever was connected;
- whichever of the two was in use stays active.

Pinned agents and open terminal tabs stay attached to the same herdr.
