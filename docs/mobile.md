# Gjetr on your phone

Obsidian on a phone or tablet cannot run an agent, start a program or open an
SSH connection. So in mobile mode the agents stay where they are, on a
computer of yours running [herdr-core](https://github.com/herdrdev/herdr-core),
and Gjetr on the phone shows them live: the same agent list, the same native
view of a Claude Code session, the same terminals, in the vault you carry with
you.

The phone reaches that computer, the **host**, through **`gjetr-relay`**, a
small program you install on the host. It listens on the host only and is
published to your [Tailscale](https://tailscale.com) network, never to the
internet. Each phone is paired with it once, from Gjetr on the desktop.

<p>
  <img src="../images/mobile-1-agent-sheet.webp" width="31%" alt="The agent sheet slid up over a note on a phone: a New agent button with sort and settings beside it, the runtime's and the space's names, and seven agents grouped under four tab names, each with its task and folder and marked Blocked, Done, Working or Idle.">
  <img src="../images/mobile-2-native-view.webp" width="31%" alt="An agent's answer in the native view on a phone: a drafted section for a plant note, quoted, with links to the interview, plants and sensor notes it rests on, follow-up suggestions under it, a one-line message box, and the agents button in the navigation bar showing a count of three.">
  <img src="../images/mobile-4-terminal-keybar.webp" width="31%" alt="The same agent's terminal on a phone: Claude Code's own screen with the draft, its follow-ups and its input line, above a key bar with Esc, Tab, Ctrl, the arrow keys and a keyboard toggle.">
</p>

## What you can do

- **The agent sheet**: the vault's agents in a sheet that slides up over
  whatever is on screen, with status, current task and folder on each row, as
  in the desktop list. It opens from the agents button in Obsidian's
  navigation bar, which also counts the agents that are blocked or done, and
  from **Gjetr: Show agents**; swipe its handle down to close it. Beside
  **New agent** are the sort menu, whose choice is kept per device, and the
  gear for [the phone's settings](#the-phones-settings). The status line at
  the bottom names the runtime and switches between runtimes when the phone
  knows several. A long press on a row offers the native view, the terminal,
  pin, rename and terminate; rename names the session as on desktop
  ([usage.md](usage.md#agent-names)). A phone can keep the list in the left or right sidebar
  instead (**Agent list** in the phone's settings): swipe it in, or tap the
  agents button, which opens that sidebar on the agents whatever it showed
  before. On a tablet the list always sits in a sidebar, the
  right one unless you choose the left in the phone's settings: a tablet's
  sidebar shows one view at a time, so on the right it leaves the files
  their own. It opens once the first time Gjetr loads on the tablet; after
  that **Gjetr: Show agents** and the agents button on a session tab reveal
  it, and the sidebar's pin keeps it open.
- **The native view**: tap an agent and its Claude Code session opens as
  Markdown, the same renderer as on desktop: wikilinks into your vault, tool
  calls folded, the to-do list, the table of contents, find, and turn by turn
  navigation. A long session opens at its newest turns and **Load earlier
  turns** reads the rest. [native-view.md](native-view.md#on-mobile) has the
  details.
- **Prompts and answers**: the prompt box sends to the agent, with `/` and
  `@` completion, and a **+** for images from the phone's picker and the
  permission mode, beside the model and effort picker. A prompt typed while the agent works is queued,
  and the queue is kept on the phone. The waiting card answers Claude's
  questions, permissions and plans, and **Stop** interrupts a running turn.
- **Terminal tabs**: the header button switches the tab to the agent's live
  terminal, for plain Codex, Pi, Copilot or anything else without a native view,
  and for Claude when you want its own screen. A key bar gives what a phone
  keyboard lacks (Esc, Tab, Ctrl, the arrows, and more behind **More keys**);
  hold to select text, then **Copy**. A prompt you were writing in the
  native view, images included, is still there when you switch back.
- **Starting agents**: **New agent** in the sheet starts your default agent
  at the vault root, and its chevron lists every agent CLI found on the host,
  with **Claude Code (controlled)** after Claude Code; it opens in the
  native view.
  A long press on a note or folder offers **Gjetr: start agent here**, and
  the empty tab behind the navigation bar's **+** has **New agent** too.
- **Notices**: while Obsidian is in front, an agent that becomes blocked or
  done raises a notice; tap it to open the agent. Each kind can be turned off
  for this phone alone in its settings.

<p>
  <img src="../images/mobile-3-prompt-expanded.webp" width="31%" alt="The native view's prompt box in focus and expanded on a phone: a reply being typed that ends in an @ mention, with a menu offering the matching note from the vault, the context used and the send button.">
  <img src="../images/mobile-5-session-header.webp" width="31%" alt="The top of a session on a phone: the header with Claude Code's version, model, effort and working folder, the prompt, folded lines of work with progress notes between them, and the start of the lint report.">
</p>

## What it needs

- **A host**: a Linux, macOS or Windows computer that stays on, with
  herdr-core (`hc`) installed. Agents run there. For the native view, the Claude session hook
  is installed on it ([runtimes.md](runtimes.md#the-claude-session-hook)).
- **Tailscale** on the host and on the phone, both in the same tailnet, with
  [HTTPS certificates](https://tailscale.com/kb/1153/enabling-https) turned
  on for the tailnet.
- **Gjetr 0.9 or newer** in Obsidian on the phone, and in Obsidian on a
  desktop that has the host as a herdr-core runtime, on that machine or over
  SSH. The desktop runs the setup and shows the pairing code; after that the
  phone does not need it.
- **Your vault on the phone**, synced however you sync it. Gjetr syncs
  nothing itself. Note links and `@` mentions in a session name files in the
  host's copy of the vault, so they work best when the host and the phone
  hold the same vault.

Mobile mode is for herdr-core. A herdr runtime and Claude run by Obsidian
both need processes on the device, so the phone lists them as unavailable.
A Windows host is set up from Obsidian on that machine; over SSH the
checklist expects a Linux or macOS host ([windows.md](windows.md#phone-access)).

Built and tested on an Android phone, pairing from its camera app included,
and on an iPad, with the agent list in its sidebar and a hardware keyboard.
An iPhone runs the same code and has had less testing.

## How it fits together

```text
phone (Gjetr)  ──wss, inside your tailnet──▶  tailscale serve on the host
                                                     │
                                              gjetr-relay (127.0.0.1 only)
                                                     │
                                                 hc connect ──▶ herdr-core
```

The relay runs `hc connect` for the phone and passes the bytes through
untouched; it never reads what you or the agent write. A phone and relay that
both speak protocol 2 (Gjetr 0.12, `gjetr-relay` 1.1) share one connection
for the agent list and every terminal; an older relay gets a connection per
terminal, as before. Managed Codex agents ("Codex (managed)") need the 1.1
relay: their native view on the phone talks to the agent's App Server
through it, and the relay checks on the host that the agent is a managed one
before it connects. With an older relay the phone shows them as terminals. The
phone and the relay hold a key each from the pairing, and everything between
them is encrypted with those keys, inside Tailscale's own encryption.

## Setting it up

Steps 1 and 3 happen at the desktop, step 2 on the phone, and step 4 with
both in front of you.

### 1. Have the host as a herdr-core runtime on the desktop

If your desktop already lists the host's agents through a herdr-core runtime,
skip this. Otherwise add one in **Settings → Gjetr → Runtimes**
([runtimes.md](runtimes.md#herdr-core)): on this machine when the desktop is
the host, or over SSH with the host's name and the **Remote vault path**.
Install the Claude session hook when it asks.

### 2. Install Gjetr on the phone

In Obsidian on the phone: **Settings → Community plugins → Browse**, search
for **Gjetr**, install and enable it. An agents button appears in the
navigation bar. Until the phone is paired, its sheet says **Use your agents
from this phone**, with the two steps and the buttons
[step 4](#4-pair-the-phone) uses: **Scan with camera** and **Paste pairing
link**.

### 3. Open Phone access on the desktop

With the host's runtime active, click the phone icon at the top of Gjetr's
agent list, beside the runtime switch. **Set up** beside **Phone access** on
the runtime's page in settings opens the same, and so does **Gjetr: Set up
phone access** from the command palette. It is a checklist that works on the
host, directly or over the runtime's SSH connection. Each step shows where it
stands, and only the first unfinished one asks anything of you. You can close
it and open it again at any point.

1. **Relay installed.** Not found: the checklist shows the install command,
   with **Copy**, **Run in a terminal tab** and **Ask Claude**, the same three
   ways as for herdr-core. Gjetr never downloads it by itself. The command:

   ```bash
   curl -fsSL https://raw.githubusercontent.com/nytafar/obsidian-herdr/main/relay/install.sh | sh
   ```

   On Windows it is the PowerShell installer, run in a PowerShell window:

   ```powershell
   irm https://raw.githubusercontent.com/nytafar/obsidian-herdr/main/relay/install.ps1 | iex
   ```

   It puts one binary in `~/.local/bin/gjetr-relay` (`gjetr-relay.exe` on
   Windows), without sudo or administrator rights, after checking its
   checksum. The relay is released on its own, apart from the
   plugin, as `relay-v*` pre-releases on GitHub, and the command takes the
   newest; running it again updates the relay.
2. **Service running.** **Start the relay** installs it as a user service
   (systemd on Linux, a LaunchAgent on macOS, a Task Scheduler task at logon
   on Windows) and starts it. On Linux, a user
   service stops when you log out unless lingering is on; the checklist shows
   `sudo loginctl enable-linger $USER` for you to run if the host is a server.
   After an update the service keeps running the old binary; the step says
   so and offers **Restart the relay**.
3. **herdr-core found.** The relay has found `hc` and names its version.
4. **Published on the tailnet.** The relay is published with `tailscale
   serve`, on its own HTTPS port (18765 unless you change it), and the step
   then shows its address, such as `wss://myhost.tailnet-name.ts.net:18765/`.
   What can stop it, each shown with its fix:
   - Tailscale is not installed or not logged in on the host.
   - HTTPS certificates are off for the tailnet: the tailnet's admin turns
     them on once, in the admin console.
   - On Linux, your user may not run `tailscale serve`: run
     `sudo tailscale set --operator=$USER` once.
   - The port is taken by something else you serve: run the suggested
     `gjetr-relay tailscale setup --https <port>` on the host, then **Check
     again**; the relay finds its publication on that port.
5. **Reachable from here.** The desktop fetches the relay's status over the
   tailnet. With the host on another machine this proves the publication;
   with the host on this machine it proves less, and the step says so.
6. **Pair a device.** Name the phone, press **Show pairing code**, and go on
   to [Pair the phone](#4-pair-the-phone) below. The checklist shows the code,
   its link with **Copy link**, the relay's key as a short fingerprint, and
   how long the code has left: ten minutes, for one phone. Closing the
   checklist or pairing again cancels the code (with a relay older than
   1.0.0-beta.3 over SSH, the code stays usable until it expires). The link also
   carries the vault's folder on the host and the runtime's space, so the
   phone knows them without synced settings.
7. **Devices.** Every paired device with when it paired and when it was last
   seen, and **Revoke** for each.

### 4. Pair the phone

Any of three ways gets the code to the phone:

- **The phone's camera app.** Point it at the code and tap the link it
  shows. On Android this opens Obsidian directly.
- **Scan with camera**, in Gjetr's sheet on the phone. It opens the phone's
  own camera app; take a photo of the code, and Gjetr reads the code in it.
  This also works where the camera app does not open the link, as on an
  iPhone.
- **Paste pairing link.** Press **Copy link** on the desktop, get the link to
  the phone, and paste it there. Treat it like a password for its ten
  minutes.

Gjetr then asks **Pair this phone with myhost?**, and shows the host, the
phone's name, the relay's address and key, and the vault's folder on the host
and the space. Check that the key matches the one on the desktop, and press
**Pair**. The phone makes its own key, exchanges keys with the relay, and
connects; the desktop shows **Paired** with the phone's name.

Open the agent sheet. The agents on the host are there.

### When the phone has no synced settings

Pairing attaches to the desktop's runtime entry when your vault sync carries
Gjetr's settings to the phone. Many syncs leave plugin settings out, and then
the phone makes a runtime of its own from the pairing link, named **herdr-core
on myhost**. The link gives it what it needs: the vault's folder on the host,
for starting agents, and the space, for listing the vault's agents.

A link made by hand without them (see below) leaves the phone to guess. It
lists the agents of the herdr-core space named like the vault, and **New
agent** stays greyed out, with **Set vault folder**, until the folder is set
under **Connection** in [the phone's settings](#the-phones-settings).

### By hand, without the checklist

The checklist only runs the relay's own commands, so a host you would rather
set up in a shell works the same way:

```bash
curl -fsSL https://raw.githubusercontent.com/nytafar/obsidian-herdr/main/relay/install.sh | sh
gjetr-relay service install     # user service, started now and at login
gjetr-relay tailscale setup     # publish on the tailnet, with its checks
gjetr-relay pair --name Phone --vault-path ~/vault --space myvault
                                # prints the pairing link, good for ten minutes
gjetr-relay doctor              # every check in one list, each with its fix
```

On Windows the first line is
`irm https://raw.githubusercontent.com/nytafar/obsidian-herdr/main/relay/install.ps1 | iex`
in PowerShell; the rest is the same, as `gjetr-relay.exe` from
`%USERPROFILE%\.local\bin` when that folder is not on your PATH.

`gjetr-relay devices` lists the paired devices, `gjetr-relay revoke <id>`
removes one, and `gjetr-relay tailscale remove` takes the relay off the
tailnet again without touching anything else you serve. `--vault-path` and
`--space` are optional; the desktop's checklist fills them in.

## The phone's settings

The gear beside **New agent** in the sheet opens them, and they are also in
Obsidian's own **Settings → Gjetr** on the phone. Everything on this page is
kept on this phone only; the phone never writes Gjetr's settings file.

**Connection**, for the runtime the phone is on:

- Paired: **Paired with myhost**, as which phone and since when, and
  **Forget this relay**, which deletes this phone's keys for it.
- Not paired: **Paste pairing link**. The phone reaches a relay only once
  it is paired with it; until then it connects to nothing.
- **Vault folder on the host**, when the runtime does not name one: where the
  vault is on the host, for starting agents. **Use …** fills in what the
  agents' folders suggest.

**This phone** holds how the phone shows things, each a choice of its own or
the value it would have anyway:

| Setting | What it changes |
|---|---|
| Notify when an agent is blocked | A notice when an agent waits for an answer. |
| Notify when an agent is done | A notice when an agent finished its turn. |
| Open agents in | What a tapped agent shows first: the native view or the terminal. |
| Tool groups | How a turn's tool calls look in the native view. |
| Prompt box | Rounded, divided, joined or floating, as on the desktop. Divided and joined are a low strip that leaves more room. Each has the **+** for images and the permission mode. |
| Context readout | By style (a ring in the rounded and floating boxes, the token counts in the others), or detail or gauge in every style. Follows the desktop unless set here. |
| Return key | Automatic: a new line on the on-screen keyboard; with a hardware keyboard (an iPad's), Return sends and Shift+Return is a new line. Or always Sends, or always New line. |
| Terminal font size | 11 to 18 px. Larger gives fewer columns. |
| Terminal theme | The terminal tab's colours. |
| Agent list | Where the agents button opens the list: a sheet (the default), the left sidebar or the right. Phones only. |
| Agent list on a tablet | The right sidebar (the default) or the left. Tablets only. |

Each list's first choice keeps the phone on the value it would have anyway,
and names it. **Same as desktop (…)** follows the desktop's setting, when
your vault sync carries Gjetr's settings to the phone; **Default (…)** is the
built-in value when it does not. Prompt box and terminal font size start
from **Phone default (…)** instead, since a desktop's choice there is wrong on
a small screen. When the sync brings a changed settings file, the phone
reads it again, without a restart.

## Limits to know about

- **Foreground only.** Android and iOS stop Obsidian when it is not on
  screen. The connection drops then and comes back when you return; nothing
  reaches the phone in between, and there are no system notifications. The
  agents themselves are on the host and keep working.
- **The terminal takes the size.** Opening an agent's terminal on the phone
  sets the terminal to the phone's size, as a desktop tab does. Whoever opens
  it next takes it back.
- **One relay, one host.** A phone pairs with each host separately, and shows
  one runtime at a time; the sheet has a switch when it knows several. A
  session tab belongs to the host its agent is on: after a switch, a tab of
  the other host's agent says where that agent is, with **Switch to it**
  while the phone still reaches that host, and shows nothing of this one.
  Queued prompts are kept per host too.
- **A queued prompt is never sent twice by itself.** A prompt that was going
  out when the connection dropped comes back marked failed, for you to check
  against the conversation.

## Security

herdr-core authenticates nobody: whoever reaches it can start programs on the
host as you. The relay is what stands in front of it, so:

- **Keep it on the tailnet.** The relay listens on `127.0.0.1` and is
  published with `tailscale serve`. Never publish it with `tailscale funnel`
  or any other public tunnel.
- **Only paired devices get through.** The relay refuses every connection
  that does not prove a key it paired. Your tailnet's access rules are the
  outer gate, the paired keys the inner one.
- **Revoke a phone you no longer have.** **Revoke** in the checklist's
  device list, or `gjetr-relay revoke <id>`, ends its sessions at once.
- **The phone's key is in Obsidian's local storage** for that vault, which
  other plugins in the same vault on that phone can read. Install plugins on
  the phone with that in mind.
- **The host's key** is `~/.config/gjetr-relay/relay.key`. If it is lost,
  every device pairs again.

## Troubleshooting

**"This phone is not paired with myhost."** The relay does not know this
phone's key: the phone was never paired with this host, the relay's own key
was replaced, or Obsidian's local storage on the phone was cleared. Press
**Pair again** and scan a new code from the desktop.

**"This phone was revoked on myhost."** The device was revoked on the host,
and the phone has deleted its keys for that relay. Pair again if that was a
mistake.

**"The pairing link has expired. Ask for a new one."** A code works once, for
ten minutes, and restarting the relay drops it. Press **Show a new pairing
code** on the desktop.

**"Not connected." or "Reconnecting…" that does not pass: the phone cannot
reach the relay.** In order:

1. Tailscale on the phone: is it on, and in the same tailnet as the host?
2. The host: is it awake and online? `tailscale status` on another device
   shows it.
3. The relay: open **Phone access** on the desktop. Steps 2, 4 and 5
   say whether the service runs, whether it is published and whether it
   answers. On the host, `gjetr-relay doctor` says the same.
4. The address: after a host is renamed in Tailscale, its address changes.
   Pair again to give the phone the new one.

**"herdr-core is not running on myhost."** The relay answered but could not
start `hc`. Check step 3 of the checklist; if `hc` is somewhere unusual, set
`hc_path` in `~/.config/gjetr-relay/config.toml`.

**"Too many open sessions. Trying again in 10 seconds."** The relay allows
four connections per device and eight in all; every terminal tab is one.
Close terminal tabs you are not using. A terminal tab that met the limit
says so in its status line and tries again by itself.

**"The relay on myhost did not answer as expected."** The phone and the relay
did not understand each other, most often because one of them is much older.
Update the older of the two: the plugin from Obsidian, the relay by running
its install command again.

**It said "Reconnecting…" when I came back to Obsidian.** Expected: the app
was in the background and the connection went with it. It redials at once on
return and reads the agents and the open session again. The rows stay on
screen meanwhile and may be a little out of date.

**The sheet says "No agents are running here." but agents run on the host.**
The list is scoped to this vault: the herdr-core space named like the vault,
or the terminals inside the vault's folder on the host. Check the runtime's
**Space** on the desktop, or **Vault folder on the host** under
**Connection** in the phone's settings.

**New agent is greyed out.** The phone does not know the vault's folder on
the host. Press **Set vault folder**.

**An agent opens in the terminal, not the native view.** The native view is
for Claude Code, and needs the Claude session hook on the host. The tab says
which of the two is missing; see
[runtimes.md](runtimes.md#the-claude-session-hook).

**The camera does not open Obsidian from the QR code.** Press **Scan with
camera** in Gjetr's sheet and take a photo of the code, or press **Copy link**
on the desktop and **Paste pairing link** on the phone.

**The terminal on my desktop changed size.** The phone's terminal tab took
it. Click into the desktop tab to take it back.
