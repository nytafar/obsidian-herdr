# Gjetr on your phone

<!--
CHECK BEFORE RELEASE. Two kinds of marker in this file, both HTML comments,
neither shown to a reader:
  CHECK BEFORE RELEASE (relay): a name, command, message or step taken from
    the relay daemon's spec before the daemon was built. Compare it with what
    landed on branch gjetr-relay, then delete the marker.
  SCREENSHOT: where an image goes once the screenshots exist.
`grep -n "CHECK BEFORE RELEASE\|SCREENSHOT" docs/mobile.md README.md` lists
them all.
-->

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
  <img src="../images/mobile-1-agent-sheet.webp" width="31%" alt="The agent sheet slid up over a note on a phone: the runtime's name, a New agent button, the space's name, and seven agents grouped under four tab names, each with its task and folder and marked Blocked, Done, Idle or Working.">
  <img src="../images/mobile-2-native-view.webp" width="31%" alt="An agent's answer in the native view on a phone: a drafted paragraph as formatted text with links to its sources, a one-line message box under it, and the agents button in the navigation bar showing a count of three.">
  <img src="../images/mobile-4-terminal-keybar.webp" width="31%" alt="The same agent's terminal on a phone: Claude Code's own screen with the draft, its follow-ups and its input line, above a key bar with Esc, Tab, Ctrl, the arrow keys and a keyboard toggle.">
</p>

## What you can do

- **The agent sheet**: the vault's agents in a sheet that slides up over
  whatever is on screen, with status, current task and folder on each row, as
  in the desktop list. It opens from the agents button in Obsidian's
  navigation bar, which also counts the agents that are blocked or done, and
  from **Gjetr: Show agents**. Sort and group it from the sheet's own menu;
  the choice is kept per device. A long press on a row offers the native
  view, the terminal, pin and terminate.
- **The native view**: tap an agent and its Claude Code session opens as
  Markdown, the same renderer as on desktop: wikilinks into your vault, tool
  calls folded, the to-do list, the table of contents, find, and turn by turn
  navigation. A long session opens at its newest turns and **Load earlier
  turns** reads the rest. [native-view.md](native-view.md#on-mobile) has the
  details.
- **Prompts and answers**: the prompt box sends to the agent, with `/` and
  `@` completion, images from the phone's picker, and the model, effort and
  permission mode pickers. A prompt typed while the agent works is queued,
  and the queue is kept on the phone. The waiting card answers Claude's
  questions, permissions and plans, and **Stop** interrupts a running turn.
- **Terminal tabs**: the header button switches the tab to the agent's live
  terminal, for Codex, Pi, Copilot or anything else that is not Claude Code,
  and for Claude when you want its own screen. A key bar gives what a phone
  keyboard lacks (Esc, Tab, Ctrl, the arrows, and more behind **More keys**);
  hold to select text, then **Copy**.
- **Starting agents**: **New agent** in the sheet starts your default agent
  at the vault root, and its chevron lists every agent CLI found on the host.
  A long press on a note or folder offers **Gjetr: start agent here**, and
  the empty tab behind the navigation bar's **+** has **New agent** too.
- **Notices**: while Obsidian is in front, an agent that becomes blocked or
  done raises a notice; tap it to open the agent.

<p>
  <img src="../images/mobile-3-prompt-expanded.webp" width="31%" alt="The native view's prompt box in focus and expanded on a phone: a drafted reply, the attach button, a pill reading Sonnet 5.5 medium, the context used and the send button.">
  <img src="../images/mobile-5-session-header.webp" width="31%" alt="The top of a session on a phone: the header with Claude Code's version, model, effort, working folder and branch, the prompt, three folded lines of work with progress notes between them, and the start of the report.">
</p>

## What it needs

- **A host**: a Linux or macOS computer that stays on, with herdr-core (`hc`)
  installed. Agents run there. For the native view, the Claude session hook
  is installed on it ([runtimes.md](runtimes.md#the-claude-session-hook)).
- **Tailscale** on the host and on the phone, both in the same tailnet, with
  [HTTPS certificates](https://tailscale.com/kb/1153/enabling-https) turned
  on for the tailnet.
- **Gjetr 0.8 or newer** in Obsidian on the phone, and in Obsidian on a
  desktop that has the host as a herdr-core runtime, on that machine or over
  SSH. The desktop runs the setup and shows the pairing code; after that the
  phone does not need it.
- **Your vault on the phone**, synced however you sync it. Gjetr syncs
  nothing itself. Note links and `@` mentions in a session name files in the
  host's copy of the vault, so they work best when the host and the phone
  hold the same vault.

Mobile mode is for herdr-core. A herdr runtime and Claude run by Obsidian
both need processes on the device, so the phone lists them as unavailable.
Windows hosts are not supported.

Built and tested on an Android phone. Tablets and iOS run the same code and
have had less testing.
<!-- CHECK BEFORE RELEASE: say what was actually tested on iOS, or keep this. -->

## How it fits together

```text
phone (Gjetr)  ──wss, inside your tailnet──▶  tailscale serve on the host
                                                     │
                                              gjetr-relay (127.0.0.1 only)
                                                     │
                                                 hc connect ──▶ herdr-core
```

The relay runs one `hc connect` per connection from the phone and passes the
bytes through untouched; it never reads what you or the agent write. The
phone and the relay hold a key each from the pairing, and everything between
them is encrypted with those keys, inside Tailscale's own encryption.

## Setting it up

<!-- CHECK BEFORE RELEASE (relay): this whole section is written from the
spec. Nothing of the daemon or the setup flow existed on branch gjetr-relay
when it was written (2026-11-29). Check every label, command and step. -->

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
navigation bar. Its sheet says "Not connected." until the phone is paired.

### 3. Run "Set up phone access" on the desktop

Run **Gjetr: Set up phone access** from the command palette, or press **Set
up** beside **Phone access** on the runtime's page in settings. It opens a
checklist that works on the host, directly or over the runtime's SSH
connection. Each step shows where it stands, and only the first unfinished one
asks anything of you. You can close it and open it again at any point.
<!-- CHECK BEFORE RELEASE (relay): command name, the "Phone access" row and
its "Set up" button, and the seven step titles below. -->

1. **Relay installed.** Not found: the checklist shows the install command,
   with **Copy**, **Run in a terminal tab** and **Ask Claude**, the same three
   ways as for herdr-core. Gjetr never downloads it by itself. The command:

   ```bash
   curl -fsSL https://raw.githubusercontent.com/nytafar/obsidian-herdr/main/relay/install.sh | sh
   ```

   It puts one binary in `~/.local/bin/gjetr-relay`, without sudo, after
   checking its checksum.
   <!-- CHECK BEFORE RELEASE (relay): the install URL, the install path, and
   that relay/install.sh is on main when 0.8.0 ships. -->
2. **Service running.** **Start the relay** installs it as a user service
   (systemd on Linux, a LaunchAgent on macOS) and starts it. On Linux, a user
   service stops when you log out unless lingering is on; the checklist shows
   `sudo loginctl enable-linger $USER` for you to run if the host is a server.
3. **hc reachable.** The relay has found `hc` and names its version.
4. **Published on the tailnet.** The relay is published with `tailscale
   serve`, on its own HTTPS port (18765 unless you change it), and the step
   then shows its address, such as `wss://myhost.tailnet-name.ts.net:18765/`.
   What can stop it, each shown with its fix:
   - Tailscale is not installed or not logged in on the host.
   - HTTPS certificates are off for the tailnet: the tailnet's admin turns
     them on once, in the admin console.
   - On Linux, your user may not run `tailscale serve`: run
     `sudo tailscale set --operator=$USER` once.
   - The port is taken by something else you serve: pick another.
   <!-- CHECK BEFORE RELEASE (relay): default port, the address form, and
   the macOS behaviour (the spec left open whether serve needs sudo there). -->
5. **Reachable from here.** The desktop fetches the relay's status over the
   tailnet. With the host on another machine this proves the publication;
   with the host on this machine it proves less, and the step says so.
6. **Pair a device.** Name the phone, press **Show pairing code**, and go on
   to [Pair the phone](#4-pair-the-phone) below. The code is good for ten
   minutes and for one phone.
7. **Devices.** Every paired device with when it paired and when it was last
   seen, and **Revoke** for each.

### 4. Pair the phone

Point the phone's camera at the QR code. It holds a link that opens Obsidian,
where Gjetr asks **Pair this phone with myhost?** Say yes. The phone makes its
own key, exchanges keys with the relay, and connects; the desktop shows
**Paired** with the phone's name.
<!-- CHECK BEFORE RELEASE (relay): the question's wording, and whether the
iOS camera opens obsidian:// links from a QR code (open in the spec). -->

If the camera does not offer to open the link, copy the link shown under the
code, send it to the phone, and open it there. Treat it like a password for
its ten minutes.

Open the agent sheet. The agents on the host are there.

<!-- SCREENSHOT: the desktop checklist at "Pair a device", QR code shown.
The QR in the image must be a dummy or blurred. -->

### When the phone has no synced settings

Pairing attaches to the desktop's runtime entry when your vault sync carries
Gjetr's settings to the phone. Many syncs leave plugin settings out, and then
the phone makes a runtime of its own from the pairing link. That runtime
lists the agents of the herdr-core space named like the vault. To start
agents from the phone it also needs to know where the vault is on the host:
the gear in the agent sheet opens **Connection settings**, with **Vault
folder on the host**, prefilled from where the agents run. Until it is set,
**New agent** is greyed out and says why.
<!-- CHECK BEFORE RELEASE (relay): whether the pairing link ends up carrying
the vault folder, which would make this field unnecessary after pairing. -->

### By hand, without the checklist

The checklist only runs the relay's own commands, so a host you would rather
set up in a shell works the same way:

```bash
curl -fsSL https://raw.githubusercontent.com/nytafar/obsidian-herdr/main/relay/install.sh | sh
gjetr-relay service install     # user service, started now and at login
gjetr-relay tailscale setup     # publish on the tailnet, with its checks
gjetr-relay pair --name Phone   # prints the pairing link, good for ten minutes
gjetr-relay doctor              # every check in one list, each with its fix
```

`gjetr-relay devices` lists the paired devices, `gjetr-relay revoke <id>`
removes one, and `gjetr-relay tailscale remove` takes the relay off the
tailnet again without touching anything else you serve.
<!-- CHECK BEFORE RELEASE (relay): every subcommand and flag above. -->

## Limits to know about

- **Foreground only.** Android and iOS stop Obsidian when it is not on
  screen. The connection drops then and comes back when you return; nothing
  reaches the phone in between, and there are no system notifications. The
  agents themselves are on the host and keep working.
- **The terminal takes the size.** Opening an agent's terminal on the phone
  sets the terminal to the phone's size, as a desktop tab does. Whoever opens
  it next takes it back.
- **One relay, one host.** A phone pairs with each host separately, and shows
  one runtime at a time; the sheet has a switch when it knows several.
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
<!-- CHECK BEFORE RELEASE (relay): the key's path. -->

## Troubleshooting

<!-- CHECK BEFORE RELEASE (relay): the quoted messages below are the spec's.
Replace each with what the phone actually shows. "Not connected.",
"Reconnecting… What is shown may be out of date." and "Connecting…" exist in
0.8.0-beta.11. -->

**"This phone is not paired with myhost".** The relay does not know this
phone's key: the phone was never paired with this host, the relay's own key
was replaced, or Obsidian's local storage on the phone was cleared. Press
**Pair again** and scan a new code from the desktop.

**The same, saying "revoked".** The device was revoked on the host. The phone
has deleted its keys for that relay. Pair again if that was a mistake.

**"The pairing link has expired".** A code works once, for ten minutes, and
restarting the relay drops it. Press **Show pairing code** again.

**"Not connected." or "Reconnecting…" that does not pass: the phone cannot
reach the relay.** In order:

1. Tailscale on the phone: is it on, and in the same tailnet as the host?
2. The host: is it awake and online? `tailscale status` on another device
   shows it.
3. The relay: open **Set up phone access** on the desktop. Steps 2, 4 and 5
   say whether the service runs, whether it is published and whether it
   answers. On the host, `gjetr-relay doctor` says the same.
4. The address: after a host is renamed in Tailscale, its address changes.
   Pair again to give the phone the new one.

**"herdr-core is not running on myhost".** The relay answered but could not
start `hc`. Check step 3 of the checklist; if `hc` is somewhere unusual, set
`hc_path` in `~/.config/gjetr-relay/config.toml`.

**"Too many open sessions".** The relay allows a few connections per device;
every terminal tab is one. Close terminal tabs you are not using.

**The relay is too old, or too new.** The phone and the relay did not agree
on a protocol version. Update the older of the two: the plugin from Obsidian,
the relay by running its install command again.

**It said "Reconnecting…" when I came back to Obsidian.** Expected: the app
was in the background and the connection went with it. It redials at once on
return and reads the agents and the open session again. The rows stay on
screen meanwhile and may be a little out of date.

**The sheet says "No agents are running here." but agents run on the host.**
The list is scoped to this vault: the herdr-core space named like the vault,
or the terminals inside the vault's folder on the host. Check the runtime's
**Space** on the desktop, or **Vault folder on the host** in the sheet's
connection settings.

**New agent is greyed out.** The phone does not know the vault's folder on
the host. Press **Set vault folder**.

**An agent opens in the terminal, not the native view.** The native view is
for Claude Code, and needs the Claude session hook on the host. The tab says
which of the two is missing; see
[runtimes.md](runtimes.md#the-claude-session-hook).

**The camera does not open Obsidian from the QR code.** Copy the link under
the code on the desktop and open it on the phone.

**The terminal on my desktop changed size.** The phone's terminal tab took
it. Click into the desktop tab to take it back.
