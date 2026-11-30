# Gjetr on Windows

Gjetr runs on Windows since 0.8.0. herdr, herdr-core and Claude Code run
natively, and herdr-core also runs inside WSL. Windows is newer and less
tested than macOS and Linux. Reports are welcome in
[issue #121](https://github.com/nytafar/obsidian-herdr/issues/121).

## Pick a runtime

| Runtime | Good for | Native view for Claude | Keeps running when Obsidian closes |
|---|---|---|---|
| **herdr-core** (`hc`) | Most people: **Get started** installs it, and agents run in its terminals | yes, with the Claude session hook | yes |
| **herdr** | If you already use herdr's TUI (its Windows build is a beta) | yes, with herdr's Claude integration | yes |
| **Claude, run by Obsidian** | Trying Gjetr straight away, with nothing else installed | yes (no terminal view on Windows) | no |

## Set up

1. **Install Gjetr** from Obsidian's community plugins (**Settings →
   Community plugins → Browse**, search for **Gjetr**), and enable it.
2. **Run Gjetr: Show agents.** With no runtime, the agent list shows a
   **Get started** card. It finds what is installed and offers:
   - **Run in a PowerShell window**: opens a visible PowerShell window that
     runs the official herdr-core installer, so you can watch it;
   - **Ask Claude**: Claude Code installs it, and asks before every command;
   - **Start Claude in this vault**: Claude, run by Obsidian, if Claude
     Code is installed.

   After an install, press **Check again**. Gjetr reads the PATH from the
   registry, so you don't need to restart Obsidian.
3. **Add the runtime:** **Add herdr-core on this machine** makes it the
   active runtime. On first connect, Obsidian starts the core itself.

To install by hand instead, run these in an ordinary PowerShell window, not
"Run as administrator":

| Tool | Command |
|---|---|
| herdr-core | `irm https://releases.herdr.dev/core/install.ps1 \| iex` |
| Claude Code | `irm https://claude.ai/install.ps1 \| iex` |
| herdr | see [herdr's Windows docs](https://herdr.dev/docs/windows-beta/) |

## The native view for Claude

- **On herdr-core:** run **Install or remove the Claude session hook** from
  the command palette, or press **Review** on **Claude session hook** on the
  runtime's settings page. On Windows the hook is a PowerShell script in
  `%USERPROFILE%\.claude\hooks\`. Gjetr writes it only after you agree. From
  then on, a Claude terminal moves to the native view by itself a few
  seconds after it starts.
- **On herdr:** run `herdr integration install claude` once. Without it,
  herdr reports no Claude session and the native view has nothing to show.
- **Claude, run by Obsidian:** the native view works as it is.

## Agent CLIs

The **+** menu lists the agent CLIs installed on this machine. Gjetr looks on
the PATH, in the registry's current PATH, and in the usual install folders:
- Claude Code's `%USERPROFILE%\.local\bin`, which its installer leaves off
  the PATH;
- herdr and herdr-core under `%LOCALAPPDATA%\Programs`;
- npm's `%APPDATA%\npm`, pnpm, Volta, Scoop, Chocolatey and WinGet's links.

An npm install such as `codex.cmd` works: Gjetr runs the program the shim
points at, never through `cmd.exe`. Your own agent entries can name a full
path such as `C:\Tools\agent.exe`, and the path may contain spaces. Add
folders under **Extra PATH entries**, separated by `;`.

## herdr-core in WSL

Add a herdr-core runtime with the target **WSL on this machine**:
- **Distribution** is the name `wsl -l` shows. Leave it empty for the
  default one.
- hc is found inside WSL on the PATH, then in `~/.local/bin`.
- A vault on a Windows drive maps to `/mnt/c/…` by itself.
- For a vault inside a distribution (`\\wsl.localhost\Ubuntu\…`), name that
  distribution, or set **Vault path in WSL**.

## Phone access

A Windows machine can be the host Gjetr on a phone reaches, with herdr-core
installed natively; no WSL is needed. Open the checklist (the phone icon at
the top of the agent list, or **Gjetr: Set up phone access**) in Obsidian on
that machine, with herdr-core on this machine as the runtime:

1. **Relay installed**: **Run in a PowerShell window** runs the relay's
   installer,
   `irm https://raw.githubusercontent.com/nytafar/obsidian-herdr/main/relay/install.ps1 | iex`,
   which puts `gjetr-relay.exe` in `%USERPROFILE%\.local\bin`. No
   administrator rights.
2. **Service running**: **Start the relay** registers a Task Scheduler task
   that starts the relay when you log on, without a window, and starts it
   now. It runs while you are logged on, as a LaunchAgent does on a Mac.
3. The rest is as on any host: Tailscale must be installed and signed in, as
   you, with HTTPS certificates on for the tailnet. See
   [mobile.md](mobile.md#setting-it-up).

Windows binaries of the relay come with its first release after
1.0.0-beta.4.

## Over SSH

- **From Windows to a macOS or Linux machine:** use herdr-core over SSH.
  Windows' own `ssh` is enough; set up key login first. herdr over SSH is not
  available on Windows.
- **From a Mac or Linux machine to Windows:** a herdr-core runtime over SSH
  with the remote binary `hc.exe`. The core must already run on the Windows
  machine (see below). Agents start there through PowerShell.

## Troubleshooting

- **"Run as administrator":** don't start herdr or hc from an elevated
  window. An elevated herdr refuses an ordinary Obsidian, and hc won't start
  an elevated core over SSH. If the connection error says so, run
  `hc server start` in an ordinary PowerShell window.
- **An agent CLI installed after Obsidian started** is found without a
  restart. Its folder reaches new terminals within half a minute.
- **"Not found":** **Settings → Gjetr** shows where Gjetr looked. Set the
  binary's full path on the runtime's page, or add its folder under
  **Extra PATH entries**.

## Not on Windows

- herdr over SSH, and herdr inside WSL: their socket can't be reached from
  Windows. Use herdr-core instead.
- The terminal view and shell tabs of Claude, run by Obsidian: Windows has
  no `script(1)`.
- Against a herdr-core core on Windows, the check for installed agent CLIs
  and the `/` command list don't work: they need `sh`. Agents are listed as
  unverified and still start.
- "Always allow in this project" stays in the agent's own folder.
- Setting up phone access over SSH to a Windows machine: open the checklist
  in Obsidian on that machine instead, or run the relay's commands there.

More detail: [runtimes.md, Windows and WSL](runtimes.md#windows-and-wsl).
