# Gjetr: Herdr for Obsidian

Obsidian as an agentic workspace for knowledge work. Your agents work in your
vault, next to your notes: open any one as a live terminal tab, or, for Claude
Code and Codex, as a native view that renders the session as Markdown.

The plugin doesn't own the harness. Agents run in
[herdr-core](https://github.com/herdrdev/herdr-core) or
[herdr](https://github.com/herdrdev/herdr) with your own CLIs, flags and
config, and keep running when Obsidian closes.

No herdr yet? Run Claude Code directly from Obsidian to get up and running
straight away.

New in 0.9.0, on your phone and iPad: Obsidian shows the same agents and the
same sessions, live. Read what an agent did, answer what it asks, and send it
the next prompt, from Android or iOS. See
[On your phone and tablet](#on-your-phone-and-tablet).

**Get it:** [Gjetr in Obsidian's community plugins](https://community.obsidian.md/plugins/gjetr).

![Obsidian with the vault's file tree in the left sidebar and the agent list docked under it: seven Claude Code agents grouped under four tab names, each with its task and folder, one blocked and one working. In the centre, a note on a medicinal guild: a table of six plants with their traditional uses, sources and site needs. Beside it, one agent's session in the native view: a table that checks each plant's use against the source notes and its site against the soil sensor readings, with a verdict per row. In its prompt box, /guild is typed, and a menu lists three of the vault's own skills.](images/desktop-1-agents-beside-note.webp)

**Remote:** run agents on another machine over SSH, with the vault kept in sync
there. See the [remote guide](docs/runtimes.md#the-vault-must-exist-on-both-machines).

## What you get

- **Terminals**: any agent's live terminal as an Obsidian tab, to type in or
  watch read-only, beside the note you are working on.
- **Native view**: a Claude Code session as Obsidian Markdown, with wikilinks,
  callouts and your theme, a session header as Claude Code's own, tool calls
  folded into one line per turn, the notes it changed as links, and its
  to-do list and subagents as they run. Answer its questions, permissions
  and plans from a card in the view. The prompt box has `/` and `@`
  completion, images, queued prompts you can send now, edit or discard, and
  model, effort and permission mode pickers with the context used beside
  them. Codex gets the same view on herdr-core: start it as **Codex
  (managed)**, and the view and Codex's own terminal share the thread.

![An agent waiting on a question in the native view, beside the note it read: a trial plan comparing three candidate guilds by place, water, light, first harvest and labour. Under the session header and the prompt, a card headed "Claude asked a question" asks which guild should go first, offers three choices, each with a one-line trade-off, and has an answer of your own half typed in its field, with Send, Cancel and Open in terminal. In the agent list under the file tree, that agent's row is marked blocked.](images/desktop-3-question-card.webp)

- **Agent list** in the sidebar: the vault's agents with their status and
  current task, live.
- **Starting agents**: the **+** in the list starts your default agent, and a
  right click offers every agent CLI installed on that machine plus your own
  entries. Any folder in the file explorer can start one too.
- **Notifications** when an agent is blocked on you, or done.
- **Voice**, on desktop and phone: dictate into the prompt box, a note or any
  agent's terminal, and have an agent's answer read aloud. Dictation uses Claude
  Code's own where that is available, with nothing to set up, or a service you
  choose: OpenAI, ElevenLabs or a server of your own. Nothing is recorded until
  you press the mic. See the [voice guide](docs/voice.md).
- **On your phone and tablet**: the same agents, sessions and terminals,
  [below](#on-your-phone-and-tablet).

## On your phone and tablet

Gjetr runs in Obsidian on Android and iOS, phones and iPads alike. The agents
stay on your machine with herdr-core; the phone is a window onto them.

<p>
  <img src="images/mobile-1-agent-sheet.webp" width="31%" alt="The agent sheet slid up over a note on a phone: a New agent button with sort and settings beside it, the runtime's and the space's names, and seven agents grouped under four tab names, each with its task and folder and marked Blocked, Done, Working or Idle.">
  <img src="images/mobile-2-native-view.webp" width="31%" alt="An agent's answer in the native view on a phone: a drafted section for a plant note, quoted, with links to the interview, plants and sensor notes it rests on, follow-up suggestions under it, a one-line message box, and the agents button in the navigation bar showing a count of three.">
  <img src="images/mobile-4-terminal-keybar.webp" width="31%" alt="The same agent's terminal on a phone: Claude Code's own screen with the draft, its follow-ups and its input line, above a key bar with Esc, Tab, Ctrl, the arrow keys and a keyboard toggle.">
</p>

- **The agent sheet**: the vault's agents in a sheet over whatever you are
  reading, from the agents button in the navigation bar, which counts the
  ones blocked or done. On a tablet the list sits in the right sidebar
  instead, as on the desktop.
- **The native view**, with its prompt box, `/` and `@` completion, images
  from the phone's picker, the pickers, queued prompts kept on the phone,
  and the waiting card that answers Claude's questions, permissions and
  plans.
- **Terminal tabs** for any agent, with a key bar for what a phone keyboard
  lacks: the way in for Pi, plain Codex or any agent without a native view.
- **Starting agents** from the sheet or from a note's or folder's menu, and
  notices when an agent is blocked or done.
- **Its own settings**, kept on the phone, over the desktop's when your vault
  sync carries them.

<p>
  <img src="images/mobile-3-prompt-expanded.webp" width="31%" alt="The native view's prompt box in focus and expanded on a phone: a reply being typed that ends in an @ mention, with a menu offering the matching note from the vault, the context used and the send button.">
  <img src="images/mobile-5-session-header.webp" width="31%" alt="The top of a session on a phone: the header with Claude Code's version, model, effort and working folder, the prompt, folded lines of work with progress notes between them, and the start of the lint report.">
</p>

A phone cannot run agents or open SSH connections, so it reaches herdr-core
through `gjetr-relay`, a small program on the machine the agents run on,
published to your Tailscale network only and paired with each phone. The
desktop sets it up and pairs the phone with a QR code. Android and iOS stop
Obsidian in the background, so the phone is connected while Obsidian is on
screen and reconnects when you come back; the agents keep working either
way. The [mobile guide](docs/mobile.md) has what it needs and how to set it
up.

## Where agents run

| Runtime | Machine | Terminal | Native view | Keeps running when Obsidian closes | From your phone |
|---|---|---|---|---|---|
| herdr-core (`hc`) | this machine or over SSH | yes | yes, with the Claude session hook | yes | yes, through the relay |
| herdr | this machine | yes | yes | yes | no |
| herdr | over SSH | yes | no | yes | no |
| Claude, run by Obsidian | this machine | Linux only | yes | no | no |

The native view is for Claude Code, and on herdr-core for Codex started as
**Codex (managed)**; every other agent CLI gets the terminal.
You can add several runtimes and switch between them; one is active at a time,
and each device remembers its own.
Details per runtime are in [docs/runtimes.md](docs/runtimes.md).

## Platforms

Obsidian desktop 1.14.4 or newer, and one of: herdr-core; herdr 0.8.0 or
newer, already running; or just Claude Code for starters. Over SSH: key-based
login that does not prompt.

| | herdr-core | herdr | Claude Code alone |
|---|---|---|---|
| macOS | this machine or over SSH | this machine or over SSH | native view |
| Linux | this machine or over SSH | this machine or over SSH | native view and terminal |
| Windows | this machine, over SSH, or in WSL | this machine | native view |
| iOS and Android | through `gjetr-relay` on a macOS, Linux or Windows herdr-core machine, over Tailscale | no | no |

Windows is new in 0.8.0. Its setup differs in a few places: ordinary rather
than elevated windows, PowerShell, WSL. See the
[Windows guide](docs/windows.md).

Phones and tablets are new in 0.9.0. They need Obsidian mobile 1.14.4 or
newer; a macOS, Linux or Windows machine with herdr-core and `gjetr-relay`, the
relay's own download; Tailscale on that machine and the phone, with HTTPS
certificates on for the tailnet; and Gjetr on a desktop that has the machine
as a herdr-core runtime, for the setup and the pairing. Tested on an Android
phone and an iPad. See the [mobile guide](docs/mobile.md).

## Install

Gjetr is in Obsidian's community plugins: open **Settings → Community
plugins → Browse**, search for **Gjetr**, then install and enable it, or start
from [its page in the directory](https://community.obsidian.md/plugins/gjetr).
Obsidian keeps it updated from there. The plugin id was `herdr` through 0.5;
settings saved under that id carry over on the first load as `gjetr`.

On a phone or tablet it is the same plugin, in Obsidian mobile's community
plugins. Installed there, Gjetr shows an agents button (on a tablet, the
agent list in the right sidebar) whose first screen starts the pairing: you
click the phone icon in Gjetr on the desktop and scan the code it shows.
[docs/mobile.md](docs/mobile.md#setting-it-up) walks through it.

For beta builds before they reach the directory, add `nytafar/obsidian-herdr`
to [BRAT](https://github.com/TfTHacker/obsidian42-brat) as a beta plugin, on
the desktop and on the phone alike.

Or let your coding agent do it, BRAT included
([docs/agent-install.md](docs/agent-install.md)):

```text
Install the Obsidian plugin Gjetr for me: read
https://raw.githubusercontent.com/nytafar/obsidian-herdr/main/docs/agent-install.md
and follow it.
```

Manual: put `main.js`, `manifest.json` and `styles.css` from a
[release](https://github.com/nytafar/obsidian-herdr/releases) into
`<vault>/.obsidian/plugins/gjetr/` and reload Obsidian.

## Get started

Run **Gjetr: Show agents**. While no runtime connects, the list shows a **Get
started** card: start Claude Code run by Obsidian at once, install herdr-core
with its official installer where you can watch it, or go to herdr's install
docs. **Settings → Gjetr** shows what the plugin found.

## For power users

- Your own agent CLI entries (extra arguments on herdr and herdr-core,
  wrappers on herdr-core), and a default agent per runtime:
  [docs/runtimes.md](docs/runtimes.md#starting-agents-the--button-and-the-agent-catalog).
- Remote runtimes, binaries, and pinning a herdr workspace or herdr-core space:
  [docs/runtimes.md](docs/runtimes.md).
- Terminal modes, placement, engines and themes:
  [docs/usage.md](docs/usage.md) and [docs/settings.md](docs/settings.md).
- The relay by hand on a headless host, its devices and revoking one:
  [docs/mobile.md](docs/mobile.md#by-hand-without-the-checklist).

## What it won't do

- Change how herdr or herdr-core behave outside Obsidian. All scoping to your
  vault happens in the plugin.
- Download, install or update anything by itself. That includes the phone
  relay: you see its install command and run it.
- Put your machine on the internet. The relay listens on the machine itself
  and is published to your tailnet only.
- Answer an agent's questions or permission prompts for you.
- Touch an agent's config without asking: the Claude session hook is installed
  only after you agree.

## What it uses on your machine

On desktop, agents run outside Obsidian, so the plugin reaches outside it:

- **Programs**: it starts `herdr`, `hc`, `ssh`, `claude` and the agent CLIs you
  pick as child processes, and `gjetr-relay`'s own commands in the phone
  setup, and asks your login shell for its `PATH` to find them. On Windows it reads the `Path` from the registry instead, starts
  agents on herdr-core through `powershell.exe`, and reaches WSL through
  `wsl.exe`.
- **Files outside the vault**: it reads herdr's socket and Claude Code's
  session transcripts, checks which agent CLIs are installed, and keeps
  short-lived SSH forwarding sockets in `/tmp`. Outside the vault it writes only
  the Claude session hook and its entry in Claude's settings, after you agree.
- **The vault's file list**: for `@` completion in the native view's prompt
  box.
- **The clipboard**: it writes to it when you press a copy button, and when
  dictated text has nowhere left to land. It never reads it.
- **The microphone**: only while you record with a mic, the dictation command
  or **Test microphone**. Nothing is recorded otherwise.
- **For dictation through Claude**, the default where it is available: once per
  connection it asks whether the machine can do it, which includes
  `claude auth status`. While you dictate, a hidden Claude and a virtual
  microphone run there, with a few small files in the machine's runtime folder.
  All of it is removed when the hidden Claude ends. On Linux, desktop Obsidian
  keeps a connection to the local herdr-core for this, and `hc` starts the core
  if it is not running.

On desktop the plugin itself sends nothing over the network, except SSH to
the hosts you add, in the phone setup one status request to the relay's
address on your tailnet, and, when you record with a voice profile set up,
the recording to that profile's transcription endpoints (and a warmup request
to them, if you turned warmup on), or, by default, through Claude Code to
Anthropic. Editing a voice profile asks its provider
for its model list, and **Test read aloud** sends a short test sentence to the
read-aloud profile's provider. The agents it starts reach whatever their
own CLIs reach.

On a phone the plugin starts nothing and reads no files outside the vault. It
opens WebSocket connections to the relay address it was paired with, and
everything it shows comes from there. The one exception is speech: when
you record with a voice profile set up, the recording goes to that profile's
transcription endpoints, or through the relay to Claude Code, and editing a
profile or testing read aloud reaches its provider as on desktop. It keeps on the device, in Obsidian's local storage
for that vault and never in the synced settings: the relay's address and the
pairing keys, which runtime is active, how the sheet is sorted, the phone's
own settings, the phone's own speech providers and profiles and which ones are active, and
prompts queued for an agent. Voice API keys are in Obsidian's secret storage,
per vault and never synced. Other
plugins in the same vault on that phone can read that storage, the keys
included.

## Docs

- [docs/usage.md](docs/usage.md): the list, terminals, the native view, starting
  agents, notifications.
- [docs/native-view.md](docs/native-view.md): what the native view shows, the
  prompt box, the waiting card, and its limits.
- [docs/runtimes.md](docs/runtimes.md): adding and switching runtimes, SSH,
  herdr-core, Claude run by Obsidian.
- [docs/windows.md](docs/windows.md): setting up on Windows, WSL included.
- [docs/mobile.md](docs/mobile.md): Gjetr on your phone: what it does, what it
  needs, setting up the relay and pairing, and troubleshooting.
- [docs/voice.md](docs/voice.md): dictation and read aloud: choosing a service,
  setting it up, and Claude Code's own dictation.
- [docs/settings.md](docs/settings.md): every setting on one line.
- [docs/troubleshooting.md](docs/troubleshooting.md): the messages you may see.
- [docs/architecture.md](docs/architecture.md) and
  [docs/development.md](docs/development.md): how it talks to herdr, and how to
  build it.

## License

MIT. See `LICENSE`.
