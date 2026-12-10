# Changelog

All notable changes to Gjetr (Herdr for Obsidian). Versions are the bare
`manifest.json` version, which is also the release tag.

## 0.12.2 — 2026-12-10

### Added

- **Claude voice from your phone to Windows.** A Windows machine running
  herdr-core can now take Claude voice from the phone over the relay, or
  from Obsidian on another machine, as Linux with PipeWire does. It needs a
  virtual audio cable there, installed once: VB-CABLE, or Steam's Streaming
  Microphone where Steam has streamed. Gjetr plays your recording into the
  cable, and Windows sends its own dictating Claude, run from a link to
  `claude.exe` under `%LOCALAPPDATA%\Gjetr\dictation`, to record from it:
  your own Claude Code and every other program keep the real microphone. A
  recording that broke off is sent again, as on Linux. Obsidian on the
  Windows machine uses the cable too when there is one, so you can speak
  before Claude records, and keeps the microphone mode without one. A
  machine without a cable says what to install.

## 0.12.1 — 2026-12-10

Not released on its own: it ships in 0.12.2.

### Fixed

- **Claude voice works on Windows.** In Obsidian on the Windows machine that
  runs herdr-core, Claude voice now dictates: the hidden Claude records the
  microphone itself, and Gjetr starts and stops it and takes the text, with
  æøå and other letters intact. The bar says "Wait, Claude is not listening
  yet" until Claude records. Before, Claude voice stayed "not available" on
  Windows, saying Gjetr was still asking the machine whether it could: the
  question was asked with `sh`, which Windows does not have, and that answer
  was taken for no answer. A Windows machine that cannot dictate, such as
  one reached from a phone or from Obsidian on another machine, now says so.

## 0.12.0 — 2026-12-07 — "the Codex release"

Codex gets first-class treatment. On herdr-core Gjetr runs Codex's App
Server itself, so the native view drives a Codex thread directly, side by
side with Codex's own terminal, and the conversational features to come can
build on the same connection. The phone gets managed Codex and controlled
Claude too, over relay protocol 2.

### Added

- **Codex in the native view.** On a herdr-core runtime the + menu has
  **Codex (managed)**: Gjetr runs a private Codex App Server for the agent,
  and the native view and Codex's own terminal show and drive the same
  thread. Approvals are answered on the card through Codex's protocol, from
  either side. The first message you send starts the thread and opens the
  terminal. Plain Codex stays a terminal, as before.
- **Model, effort and mode pickers and the context readout for managed
  Codex**, as for Claude: the models and efforts Codex offers, Codex's
  permission presets, and the context of its latest call. A change reaches
  the terminal too, and one made there shows in the view. They work before
  the first message too: the bar shows what the first turn will run with,
  from your Codex config, and what you pick goes with the first message. If
  Codex refuses the picked settings, nothing is sent and the draft stays.
- **The `/` list for managed Codex.** Typing `/` offers the thread's skills,
  read from the agent's own Codex, and `/compact` and `/review`. A skill goes
  as Codex sends one picked with `$`; `/compact` and `/review` run Codex's
  own calls, and the conversation shows the compaction and the review.
- **The context readout of a reopened Codex tab** shows the thread's last
  usage at once, remembered while Obsidian runs, instead of waiting for the
  next model call.
- **Shared input, as for Claude.** The native view, the terminal and any
  other Obsidian on the agent are equal: each sends, steers, stops and
  answers whenever it is connected, and Codex orders the turns.
- **Nothing is sent twice on its own.** A message whose delivery is not
  confirmed says so in the window that sent it, with **Try again** and
  **Send anyway**, until it shows up in the thread. It blocks nothing.
- **Recovery.** A managed agent outlives Obsidian. A closed terminal opens
  again on the same thread; a stopped App Server is restarted only when you
  choose **Restart**, never as a new thread.
- **Start Claude Code (controlled) from the phone.** The phone's agent
  menus offer it on a herdr-core runtime as desktop's + menu does, and it
  opens in the native view.
- **Open as TUI from the phone.** A controlled Claude agent's terminal tab
  on the phone has an "Open as TUI" button, and its row menu offers "Open
  as TUI" and "Run controlled again", as desktop does; the phone's tabs
  follow the agent to its new terminal.
- **Why Codex (managed) is or is not offered** shows in the herdr-core
  runtime's status in the settings: offered with the Codex it runs, being
  checked, or the reason it is not (this device, or the check of Codex on
  the agent host and what it found).
- **One relay connection for the phone, and managed Codex through it**
  (`gjetr-relay` 1.1.0, relay protocol 2). The agent list and every terminal
  tab share one connection to the relay, and a new connection from the same
  phone replaces a stale one at once. The phone reaches a managed Codex
  agent's App Server through the relay, which checks on the host that the
  agent is a live managed one before it connects; the phone never names a
  path. A phone with an older relay works as before, without managed Codex.

- **Agents show the best name they have**, the same in the list, on the
  phone, in the native view and on the terminal tab: the name you gave the
  agent's tab in the Herdr app when it is alone there, else the name of the
  session (what Claude or Codex named it, or you did), else the name it
  started with from the name pattern.
- **Rename agent names the session** on herdr-core and Claude run by
  Obsidian, from the row menu on desktop and phone, the native view's and
  the terminal's tab menu, so the name follows the session into Claude's and
  Codex's own session lists, a resume, and the Herdr app wherever the agent's
  own screen titles its terminal (a controlled Claude shows it there once
  opened as a TUI). It never sends the model a message: managed Codex names
  its thread (also with `/rename` in the native view, even where a skill is
  called `rename`), a Claude that Gjetr runs gets `/rename`, and a Claude or
  Codex in its own terminal gets `/rename` typed only while it is idle with
  an empty input; otherwise the notice says to run it there. A `/rename`
  typed in Claude's own terminal shows in Gjetr too, and a new session after
  `/clear` starts without the old one's name.

Managed Codex needs Codex 0.172.0 or newer (tested: 0.172.0, 0.174.0), on
a Linux or macOS host with Obsidian on that machine, or on a Linux host over
SSH from Obsidian on Linux or macOS. The betas' hidden
`codexManagedRemotePreview` setting is gone; over SSH is on for everyone.

### Changed

- **Gjetr no longer names Herdr tabs.** A tab Gjetr made for an agent was
  named after its folder, so the Herdr app stopped showing the session's
  name on it. Tabs you named are read, never written.
- **A managed Codex agent's terminal is named from the name pattern** like
  every other agent, instead of `gjetr-codex-…-t`. Agents started before
  keep their old name.
- **Agents in the list are grouped by the Herdr tab they are in** as the
  Herdr app lays them out; terminals the app placed were not grouped before.

### Fixed

- **Claude Code (controlled) works on a herdr-core reached over SSH.** Its
  native view said "no Claude session label" and never opened, so nothing
  could be sent: Claude's session hook does not label a controlled
  terminal on Linux or macOS. Gjetr now asks the agent's machine where the
  conversation is kept. The same holds on the phone.
- **Open as TUI on a controlled agent that has had no message yet** starts
  Claude on that session instead of failing with "No conversation found"
  and leaving a shell, from the phone's agent list too. The way back does
  the same. On Windows, where only the Claude session hook tells, Gjetr
  says so instead of switching an agent it cannot check.
- **The phone starts agents on a Windows host with Windows' own command.**
  It took every host for macOS or Linux, so an agent started, or opened as
  a TUI, from the phone on a Windows host did not start. It now asks the
  host, as the desktop does over SSH.
- **A prompt being written on the phone stays** when the tab moves to the
  agent's other terminal, such as a controlled Claude opened as a TUI and
  back.
- **The model picker works again for Claude in a herdr or herdr-core
  terminal on Claude Code 2.1.337**, before the first message and after:
  Claude reworded its model picker's hint, and every pick ended in "the
  model picker did not open after /model".
- **A model, effort or mode picked before the first message shows at once**
  as what the first turn runs with, until the agent says its own. Where
  Gjetr talks to Claude over its protocol (Claude run by Obsidian, Claude
  Code controlled), the pickers no longer wait for a first status from the
  agent.

## 0.11.3 — 2026-12-06

### Fixed

- **A space set for a herdr-core runtime that is not there no longer makes a
  new one.** A space named in the runtime's settings that herdr-app's
  document does not have, because it was renamed, removed or mistyped, was
  taken for an id, and agents started from Obsidian were labelled with it.
  herdr-app turns a space it does not know into a new one, so a second,
  unnamed space appeared in Herdr while the agent list stayed empty. Now the
  list and the runtime's status say which space is not there, and starting an
  agent says so instead, until the space is back or the setting changes. A
  space set by its id keeps working when it is renamed. Starting an agent
  also waits until the spaces have been read, so none starts outside every
  space just after connecting.
- **A failed read of herdr-app's spaces is not taken for no spaces.** The
  list keeps the spaces it had, or waits, instead of falling back to the
  terminals under the vault and starting agents outside any space; the
  runtime's status says why, and the spaces are read again shortly after.
- **A herdr workspace set in the settings that herdr does not have is
  reported**, as for herdr-core, instead of an empty list that looked like no
  agents. That covers an id from another herdr server and a workspace since
  closed, which binds again when it comes back. A workspace name typed into
  the field finds its workspace.

Agents already running are never moved or relabelled.

## 0.11.2 — 2026-12-05

### Added

- **Start Claude controlled on herdr-core** (#216). A herdr-core runtime's
  agent menu (right-click on the + button) lists **Claude Code (controlled)**
  beside Claude Code, and a runtime's **Default agent** can be either, so the
  + button and the folder menus start whichever you chose. A controlled agent
  runs Claude in its stream-json mode inside an hc terminal, on this machine
  or over SSH (a Windows host included): it keeps running when Obsidian
  closes, herdr-app and the phone see it with its status, and its row in the
  agent list is a Claude row with real working, blocked and done states. Its
  tab opens in the native view, which drives it as it drives Claude run by
  Obsidian: permission and question cards answered over Claude's own
  protocol, the model, effort and mode pickers, the context breakdown. A
  request still waiting when Obsidian was closed is on its card when the view
  opens again, and when several Obsidian windows or machines show the same
  agent, the first answer wins and the other cards clear. On another machine
  the conversation is found through the Claude session hook, as for any
  herdr-core agent there; without it the view says so. On a phone the native
  view drives a controlled agent the same way, over the relay. Nothing is
  ever typed into a controlled agent's terminal, from Obsidian or the phone.
  Stopping one from its row interrupts its turn before it ends the agent. On
  herdr-core 0.1.23 and newer the terminal is kept, so one that is lost comes
  back on the conversation it was started or last switched on (measured on
  Linux; a Windows host also needs PowerShell as herdr-core's shell, and that
  is not measured yet).
- **Open as TUI, and back** (#216). A controlled agent's row menu and tab menu
  offer **Open as TUI**: between turns, the agent's process is replaced by
  Claude's own terminal screen on the same conversation (the one a `/clear`
  moved to, if any) and in the same permission mode, under the same name, and
  its tabs follow it. **Run controlled again** goes the other way. A terminal
  tab on a controlled agent never types into its protocol screen; it offers
  **Open as TUI** instead.

### Fixed

- **Finding the vault on a remote Mac** works again. The search stopped on a
  syntax error in the shell macOS ships, so the vault's path on that machine
  had to be typed by hand.
- **A terminal tab's controls stay on its own runtime** (#54). The prompt box,
  the waiting card and the session bar's pickers of a tab pinned to one
  runtime could reach the agent list's runtime once the list had switched to
  another; they now always go to the tab's.
- A remote vault path typed with a space before or after it is trimmed for
  the folder buttons in the file explorer, as it already was for the rest.

### Changed

- Under the hood, the plugin's code is split into smaller parts, each with its
  own tests, so later changes are safer. Nothing you use should look or work
  differently.

## 0.11.1 — 2026-12-05

### Added

- **An open note follows what an agent writes to it** (#67). Obsidian's file
  watcher misses some writes made beside it, on macOS and iCloud above all,
  and a note an agent had just edited could go on showing its old text. While
  an agent working in the vault (or in a folder holding it) is busy, and for a
  few seconds after, Gjetr compares each open note with the disk about once a
  second and has Obsidian reload any it missed. It never opens a note or moves
  focus. A note with unsaved edits is left as it is, with one notice that the
  file changed on disk. Desktop only; covers herdr, herdr-core and Claude run
  by Obsidian on this machine, and a remote agent's writes only once a sync
  tool has brought them here while it still works.
- **SSH runtimes find the vault on their host** (#124), herdr and herdr-core
  alike, on macOS, Linux and Windows hosts. Leave **Remote vault path** empty
  and the first connection searches the host once for this vault: by an id
  the plugin writes to a `.gjetr` file at the vault root and to its own
  settings, so whichever your sync carries, git, Syncthing or Obsidian Sync,
  the copy is recognised; failing that, by the vault's folder name. The
  runtime's page shows what was found under **Vault on the host**, with
  **Use this path** and **Search again**. Measured at about 0.1 s on a Linux
  home and 1 to 1.3 s to a Windows host, SSH included; later connections reuse
  the answer.

### Fixed

- **A wrong remote vault path is reported, not an empty agent list.** A typed
  path that does not exist on the host, or that holds another vault's
  `.gjetr`, now gives a notice and a warning on the runtime's page with where
  this vault is, checked in the background so connecting waits no longer. On
  2026-11-06 a Linux home path typed for a Mac left herdr-core over SSH with
  no agents and nowhere to start one.

## 0.11.0 — 2026-12-04

The performance release: Gjetr answers sooner on a phone, over SSH and in the
native view. 0.11.0-beta.1 (2026-12-04) is the first beta. Times below were
measured on an Android phone on mobile data through the relay, and on a
Windows herdr-core over SSH on a local network.

### Changed

- **Phone: a cold start is about 10 s faster.** Gjetr connects to the relay as
  soon as it loads, from what the phone already holds, instead of waiting for
  its settings file behind Obsidian's own startup. The agent list was live
  after 16 s and is now live after 5, before Obsidian has finished opening, and
  the open conversation shows its latest turns with the workspace (17 s to 6 s).
- **Phone: last time's agents and turns show at once.** While it connects, the
  list shows the agents from last time ("Connecting. These agents are from
  last time."), and a conversation shows the turns it had, dimmed until the
  relay confirms them. Opening a conversation for the first time since
  Obsidian started takes about 60 ms instead of half a second.
- **Phone: coming back shows what is new.** Returning to Obsidian, or to a
  conversation's tab, reads the transcript at once: new turns show in about
  0.2 s, where they could take up to 15 s.
- **Phone: a terminal tab paints in about 0.15 s** instead of 0.5 s.
- **Remote herdr-core over SSH: terminal tabs open without a new SSH
  connection.** Every tab on a runtime shares one link, so a second tab, or a
  tab opened again, paints in a few milliseconds instead of about 0.4 s. The
  first tab on a runtime still waits for SSH.
- **Remote herdr-core: long conversations open at their end.** The native view
  reads the last turns in two round trips: a 50 MB transcript opens in 0.16 s
  instead of 0.4 s, and a view opened again paints at once. New lines arrive
  sooner (0.2 s to 0.13 s on 50 MB), and a busy agent's transcript costs the
  core less to follow (about 4 % of its time instead of 10 % on 50 MB).
  Gjetr notices a dead line when Obsidian is focused or the network comes back.
- **Native view on this machine: long conversations open at their end** and
  follow from there. A 50 MB transcript settles in about 50 ms instead of
  6.5 s, a 10 MB one in about 30 ms instead of 1.7 s.
- **Native view: a prompt you send shows at once**, as a row under the turns
  ("Sending…", then "Sent. Not in the transcript yet.") until the agent's
  transcript has it. If it has not shown up after 20 s, a notice says so.
- **Agent list: the list shows last time's agents while connecting**
  ("Connecting to {runtime}. These agents are from last time.", or
  "Connecting to {runtime}…" when there are none). Opening one waits for the
  connection; Gjetr says so when the agent is gone ("Gjetr: that agent is no
  longer running.") or the connection does not come ("Gjetr: still not
  connected, so the agent was not opened.").
- **Agent list: Close and Pin act on the row at once** and put it back if the
  runtime refuses.
- **Remote herdr-core: a prompt's images are sent together**, and an image is
  read from its own line of the transcript, not the whole file.

### Added

- **Keep recent turns on this phone** (phone settings, on by default): the last
  turns of your six most recent conversations, up to 256 KB each, are kept in
  Obsidian's own storage on the phone, so a conversation shows at once when
  Obsidian starts again. They may hold tool output and file contents. They are
  never written to the vault or its settings and never synced. Turning the
  setting off deletes them, and so does forgetting the relay. The agent rows
  and reading positions the phone keeps go when you forget or revoke the relay.

### Fixed

- **Closing a pinned herdr-core agent no longer reports that it could not be
  unpinned.**
- **The agent check works on a Windows herdr-core.** It finds the agents where
  they are started from, Claude Code in your user folder included, instead of
  failing and showing every agent as unchecked.

## 0.10.4 — 2026-12-03

### Changed

- **The rounded prompt box gives its text more room at the sides**, so it follows
  the corners and lines up with the +.
- **While you dictate, Cancel and Stop are a round ✕ and ✓**, the size of + and
  Send, at each end of the bar, on desktop too. The level bars between them are
  all one height.
- **A terminal on herdr-core has fewer buttons**: the observe eye and Reconnect
  are in the tab's menu, and show under the terminal when you need them. It
  connects again by itself.

## 0.10.3 — 2026-12-03

### Changed

- **Claude dictation needs no setup.** Where Claude Code can dictate, the mic is
  there and uses it, until you choose another voice profile or turn voice input
  off. There is no provider or profile to make; one you made in 0.10.2 becomes
  the built-in one and keeps its language. If you had turned voice
  input off before this version, turn it off once more.
- **On desktop it works whatever runtime you are connected to**, if this machine
  has herdr-core and can dictate.

## 0.10.2 — 2026-12-03

Claude Code's own dictation as a voice provider, and dictation in the terminal
view. See the [voice guide](docs/voice.md).

### Added

- **Claude Code as a voice provider** (#199): its own dictation (`/voice`) on
  the machine your herdr-core runtime runs on, into the prompt box, a note or
  a terminal, with the words so far as you speak. From a phone it goes through
  the relay as it is. No URL or key; it needs Claude Code signed in with a
  claude.ai account, and PipeWire with a sound card, on that machine. No model
  is called.
- **Dictation in the terminal view**, on desktop and phone, with any voice
  profile: the mic in the header, or beside the keys on a phone. The text is
  pasted into the program's input and nothing is sent.

### Fixed

- **Mics no longer stay greyed out after a failed recording.** Closing the view
  it was in left every mic unusable until a restart, and choosing another voice
  profile did not help.

## 0.10.1 — 2026-12-03

Dictation into notes, answers read aloud, and speech services entered once as
providers. See [docs/settings.md](docs/settings.md) ("Voice") and
[docs/native-view.md](docs/native-view.md). The betas 0.10.1-beta.1 to
0.10.1-beta.4 led here.

### Added

- **Dictation into notes** (#204). A mic in each note's header, in editing
  view, records and puts the text where you were writing: over a selection,
  at the cursor, or at the end of the note when you had not clicked into it.
  The text so far shows faint in place and the note is changed only once,
  when the take is done, so one undo removes it (two once a cleanup
  stage, #202, is on: the first gives back the raw transcript). The recording bar sits at
  the bottom of the note's tab. On desktop, **Dictate here** is in the
  editor's right-click menu. Switching the tab to another note or closing it
  stops the take and still lands its text in the note it started in.
  Settings, **Voice**: **Show the mic in notes** (on by default) and
  **Dictating over selected text**.
- **Start or stop dictation** and **Cancel dictation** commands (#196,
  #204), with no default hotkeys: they act on the running take, else the
  focused prompt box, else the active note. On a phone, add Start or stop to
  the mobile toolbar.
- **Providers** (#205). A speech service is entered once, with its base
  URL, key and API shape (OpenAI-compatible first), and every profile names
  one: change Opper's key or URL in one place. Settings, **Voice**, has three
  sections: **Providers**, **Voice input** and **Read aloud**. A profile's
  model field suggests the provider's model list; any name still works.
- **Read-aloud profiles** (#205): a provider, a model, a voice, speed and
  instructions, one active per device, and **Test read aloud**, which speaks
  a short sentence through it.
- **Read aloud** (#206). A play button under an agent's answer, with the
  copy buttons, reads the answer (its prose after the last tool call)
  through the active read-aloud profile, a sentence at a time as the audio
  comes. Pause and resume keep the place; stop beside it, and a thin
  progress bar. The sentence being read is highlighted in the answer. Code
  blocks and tables are not read. One reading at a time across Obsidian; an
  answer played again comes from memory; an answer keeps one voice once it
  has started. On a phone, going to the background pauses it. **Stop
  reading aloud** command, with no default hotkey.
- **ElevenLabs** as a provider's API shape: read aloud with an exact time for
  each word, and Scribe for recordings and for realtime.
- On a phone, a provider on `localhost` is reached at the paired relay's
  host, so a model server on the relay machine works from the phone too.
- A phone can keep the agent list in a sidebar instead of the sheet, and the
  table of contents of the agent in front has a place in a sidebar on mobile.

### Changed

- One take at a time across Obsidian: while one runs, the other mics are
  disabled.
- Voice profiles from 0.10 are migrated once, by themselves: profiles that
  share a service and key now share a provider, and the warmup is the
  provider's. Warmup is for a Modal server and stays off for everything
  else. Voice input works as before; the old settings are left in place, so
  going back to 0.10 still finds them.
- A provider that profiles use cannot be removed; the notice names them.
- On desktop, Escape also cancels from the prompt box's mic and bar, and
  focus goes back to the box after a take ended from the mic or the bar.
- On a phone or tablet, the recording bar's buttons are icons in every bar,
  not only in the session view.
- The waiting card's answer to Claude's folder trust prompt follows the same
  rules as the automatic one (#186), so its button shows a moment later.

### Fixed

- herdr-core and Claude runtimes no longer show herdr's socket and workspace
  lines while they are not connected (#187).
- A tab moved to another agent while an answer was being pressed could let
  that agent's trust prompt be answered twice (#186).

## 0.10.0 — 2026-12-02

Voice input. A mic in the native view's prompt box records what you say and
puts the text in the box, on desktop and on phones, from a transcription
endpoint you choose: in the cloud, on your own machine, or a realtime one that
writes the words as you speak. See [docs/native-view.md](docs/native-view.md)
("Voice input") and [docs/settings.md](docs/settings.md) ("Voice"). The betas
0.10.0-beta.1 to 0.10.0-beta.5 led here.

### Added

- **Voice input in the native view's prompt box** (#192, #193, #195). A mic
  beside Send records and adds the transcript after what the box holds;
  nothing typed is ever lost, and nothing is sent unless you press Send. The
  mic turns red only once the microphone is really capturing. A failed
  transcription keeps the recording for **Retry** and **Discard** in the bar.
  On a phone, a recording stopped by the app going to the background is kept
  and offered for transcription when you come back.
- **Voice profiles**, under **Voice** in the settings on desktop and phone:
  any OpenAI-compatible transcription endpoint, cloud or local, with its base
  URL, model, language, prompt and extra form fields such as `hotwords`. Keys
  live in Obsidian's secret storage, per vault and never synced. The active
  profile is chosen per device, and a right click (desktop) or long press
  (phone) on the mic switches it.
- **Warmup**, per profile and off by default: for an endpoint that sleeps
  between uses, a warmup request when recording starts and every 5 seconds
  while it runs, so the cold start hides behind your speaking.
- **Fallbacks** (#200): a profile can fall back to others in order. The
  recording goes to the first one that is ready and moves on when one fails,
  while the preferred one keeps warming for next time. Profiles used only as
  fallbacks can stay out of the mic's menu.
- **Live transcription** (#201): text streams into the box while you speak.
  With **Live transcription** on, the recording is cut at pauses and each
  piece is sent at once, through the fallbacks; a **Realtime** profile sends
  the audio over a WebSocket and the words come back as they are recognised
  (Opper's realtime protocol, tested; OpenAI's, built from its documentation).
  The caret follows the live text. The whole recording is kept beside the
  live audio, so a failed piece or a dropped socket falls back to it.
- **Test microphone**, a command and a button in the settings: records four
  seconds and shows the format, the size, and what the endpoint made of it.

### Changed

- **The plugin now uses the microphone and the network for voice input**,
  only while you record and only to the endpoints in your voice profiles. The
  README's "What it uses on your machine" says so.

## 0.9.1 — 2026-11-30

A fix release for the community directory's review of 0.9.0. Nothing changes
in how Gjetr looks or works.

### Fixed

- **Node's modules are reached only behind a desktop check.** Every use goes
  through one module that opens with `Platform.isDesktop`, so the review's
  `no-nodejs-modules` rule passes for the whole plugin, not only the mobile
  half.
- **The hc protocol's timers** are called through a local binding instead of
  the bare global, which the review's `prefer-window-timers` rule asked for.
- **The rounded prompt box** no longer uses `display: contents` or `:has`,
  which the review's browser check flags. The box sets a class while it is
  empty, and the text area and the + sit in the strip in that style; it
  folds, opens and holds open exactly as before, on desktop, phone and iPad.
- **The phone's session tab** follows the soft keyboard's own events to drop
  the navigation bar's room, instead of `:has` on the bar.

### Notes

- The terminal's underline styles (double, wavy, dotted, dashed, and with an
  overline) keep `text-decoration-line` and `text-decoration-style`, which the
  browser check still reports: no other form draws them.

## 0.9.0 — 2026-11-30

Gjetr on phones and tablets. Obsidian on Android, iPhone and iPad shows the
agents of a herdr-core machine live: the agent list, the native view and the
terminals, to read, answer and send the next prompt. The phone reaches the
machine through `gjetr-relay`, a small program on it, published to your
Tailscale network only and paired with each phone. See
[docs/mobile.md](docs/mobile.md). The betas 0.8.0-beta.1 to 0.8.0-beta.13 and
0.9.0-beta.1 to 0.9.0-beta.4 led here.

### Added

- **Gjetr on phones and tablets** (ADR-0012): the same plugin, in Obsidian
  mobile's community plugins. The agents run on the host with herdr-core;
  the phone is a window onto them.
  - **The agent sheet**: the vault's agents in a sheet that slides up over
    whatever is on screen, with the desktop list's rows (status, task,
    folder, pin, the cache countdown), grouped and sorted as on the desktop,
    with a sort menu kept per device. It opens from an agents button in the
    navigation bar, which counts the agents blocked or done, and from
    **Gjetr: Show agents**; swipe its handle down to close it. Its status
    line names the runtime and switches between runtimes. A long press on a
    row opens the native view or the terminal, pins, or terminates.
  - **On a tablet** the agent list is in a sidebar, the right one by default
    (the phone setting **Agent list on a tablet** moves it to the left). It
    opens once on the tablet's first load, so a new user finds it and the
    pairing steps; after that **Gjetr: Show agents** and a session tab's
    agents button reveal it.
  - **The native view** over the relay: Claude's session as Markdown, live,
    with the to-do list, find, next and previous turn, and the table of
    contents in a modal from the session tab's menu. A long session opens at
    its newest turns, with **Load earlier turns** for the rest; a tab keeps
    its reading position when you leave it and come back, and a tab nobody
    looks at stops reading after 30 seconds and catches up when shown.
  - **The prompt box** on the phone: `/` and `@` suggestions, the model,
    effort and permission mode pickers in one, images from the phone's
    picker (photos scaled to 2048 px and sent without their location), and
    the waiting card for Claude's questions, permissions and plans, with
    **Stop**. A prompt typed while the agent works is queued, and the queue
    is kept on the device. The tab says when the connection is down, and a
    send then keeps the text. Any of the desktop's four prompt box styles,
    rounded like Claude's phone app by default.
  - **Terminal tabs**: an agent's live terminal, for Codex, Pi or anything
    that is not Claude Code, typed into and scrolled with a finger. A key bar
    gives what a phone keyboard lacks (Esc, Tab, Ctrl, Alt, the arrows, page
    keys and more); hold to select text, then **Copy**.
  - **Starting agents**: **New agent** in the sheet starts your default agent
    at the vault root, and its chevron lists the agent CLIs found on the
    host. A long press on a note or folder offers **Gjetr: start agent
    here**, and the empty tab behind the navigation bar's **+** has **New
    agent** too.
  - **Notices** while Obsidian is in front, when an agent becomes blocked or
    done; tap one to open the agent.
- **`gjetr-relay`**, the phone's way in: a single binary for Linux, macOS and Windows
  that listens on the host's loopback, is published with `tailscale serve`
  (never funnel), and runs one `hc connect` per phone connection. Every
  connection proves a paired key (Noise), inside Tailscale's own encryption;
  the relay passes the bytes through without reading them. It is a separate
  download, released on its own `relay-v*` tags as pre-releases:
  `relay-v1.0.0` at this release. Install it with
  `curl -fsSL https://raw.githubusercontent.com/nytafar/obsidian-herdr/main/relay/install.sh | sh`,
  which checks the checksum and needs no sudo. `doctor`, `devices`,
  `revoke` and `tailscale remove` work by hand too; see
  [relay/README.md](relay/README.md).
- **Windows hosts for phones**: `gjetr-relay` runs on Windows with herdr-core
  installed natively, no WSL. `install.ps1` installs it from PowerShell
  without administrator rights, the service is a Task Scheduler task at
  logon with no window, and the control socket is a named pipe only your
  account can open, checked from both ends; the key and device list are
  kept to your account by their DACL. The checklist offers the PowerShell
  installer for herdr-core on this machine. Windows binaries come with
  relay 1.0.0 and later. See
  [docs/windows.md](docs/windows.md#phone-access).
- **Phone access on the desktop**: a checklist that installs, starts,
  publishes and pairs the relay on a herdr-core runtime's host, on this
  machine or over SSH. It opens from a phone icon at the top of the agent
  list, **Set up** on the runtime's page, the command **Gjetr: Set up phone
  access**, or Get started. Each step shows where it stands and its fix:
  relay installed (Copy, Run in a terminal tab, Ask Claude), service running
  (a systemd user service or a LaunchAgent, with the linger hint on Linux,
  and **Restart the relay** when the service still runs the binary from
  before an update), herdr-core found, published on the tailnet (Tailscale,
  HTTPS certificates, the operator, a port already taken, with the suggested
  alternate HTTPS port found afterwards), reachable from here, pair a
  device, and the device list with **Revoke**, which ends that phone's
  sessions at once.
- **Pairing**: **Show pairing code** shows a QR code, its link with **Copy
  link** and the relay's key as a fingerprint, for one phone and ten minutes.
  The phone takes it from its camera app, from **Scan with camera** in
  Gjetr's sheet (a photo from the phone's own camera, read in Gjetr, for an
  iPhone whose camera app does not open the link), or from **Paste pairing
  link**. It asks before pairing, with the host, the relay's address and key,
  the vault's folder on the host and the space, which the link carries so a
  phone without synced settings knows them, and warns before replacing a
  pairing. A phone that is no longer paired offers **Pair again**.
- **The phone's own settings** (ADR-0015), from the gear in the sheet or
  Obsidian's settings tab on the phone, kept on the phone: **Connection**
  (the pairing, **Forget this relay**, the vault folder on the host), and
  **This phone**: notices, the view an agent opens in, tool groups, the
  prompt box, the context readout, the Return key, the terminal's font size
  and theme, and the tablet's sidebar. Each follows the desktop's value unless the phone sets
  its own; the prompt box and the font size start from phone defaults.
- **Session header** in the native view, as Claude Code's TUI draws it:
  version, model and effort, folder and branch. It and the session bar are
  filled before the first turn, from what the session starts with.
- **Long prompts fold** to their first 12 lines, with **Show full prompt**.
- **Claude Code 2.1.332**: its model and effort pickers are read, and the `/`
  list has its built-ins and bundled skills, with their aliases (`/rc`,
  `/bg`) and a chip saying what each is.
- **A numbered start-up choice** on herdr and herdr-core, such as Claude's
  "Try the new fullscreen renderer?", shows on the waiting card in Claude's
  words.

### Changed

- **Settings in scopes** (ADR-0015): what is about the vault stays in
  `data.json` and is shared; what is about this machine (a local runtime's
  binary, socket and relay binary, Extra PATH entries, Claude run by
  Obsidian's sessions, `/` usage, the active runtime) is kept on the device
  and never written to `data.json`, so a synced vault no longer carries a
  Mac's paths to Linux; how you like to see things is shared, and a phone can
  set its own. Existing values carry over by themselves.
- **Settings reload when `data.json` syncs**: when a vault sync replaces the
  file, the desktop and the phone read it again at once and apply what
  changed, without a restart, and keep this device's own choices. The
  reload writes nothing back. A synced rename never reconnects.
- **The rounded prompt box is the default** on desktop as on the phone: one
  rounded card, the pickers as pills, the permission mode and Attach images
  in its **+** menu. A stored choice of another style stays.
- **The four prompt box styles match**, on desktop and phone: each has the
  **+** menu with Attach images and the permission mode, so the mode's pill
  and the desktop's missing attach button are gone from divided, joined and
  floating. The context readout's new default, **By style**, is the gauge in
  the rounded and floating boxes and the detail in the others; Detail or
  Gauge, once chosen, holds in every style, and the phone follows it
  unless it sets its own. A Detail saved before 0.9.0 was the old default,
  not a choice, so it becomes By style once.
- **The pane strip hides when all is well**: a native view following its
  session, or a terminal in control with nothing to report. Warnings,
  waiting and read-only still show.
- **Reopening is cheaper**: a native tab switched to the terminal and back,
  or reopened within 30 seconds, reads nothing again, and a herdr-core
  transcript opens at its tail, which also speeds up SSH runtimes on the
  desktop.
- **On a touch screen** Return in the prompt box is a new line and **Send**
  sends, keeping the keyboard up.
- **A herdr-core agent that exited to a shell prompt** leaves the agent list,
  instead of staying listed as the agent it started as.

### Fixed

- **iPad**: with a hardware keyboard Return sends and Shift+Return is a new
  line, from its first key; the phone setting **Return key** fixes it
  either way. A press on the prompt box's pickers, **+**, attach, Send or
  Stop keeps the text area's focus, so the empty rounded card no longer
  folds away under the finger and the model, effort and mode menus open.
  The settings page in a tablet's sidebar stacks each setting over its
  control.
- **Older iPhones and iPads**: the build is checked against Safari 15.6, the
  oldest WebKit Obsidian iOS runs on, so newer syntax or built-ins can no
  longer stop the plugin loading there. A connection that hangs after iOS
  brings Obsidian back gives up after 10 seconds and dials again.
- **Phone, from the pre-release review**:
  - A session tab keeps to the host it was opened on: after switching
    runtime or relay, a tab of another host's agent says where its agent
    is, with **Switch to it**, and never shows a pane of the new host that
    has the same id.
  - Queued prompts are kept per host. Those from a relay you replaced come
    back held, never sent to the new host by themselves, and a queued
    prompt is not sent twice when Obsidian was ended while it went out.
  - A prompt being written, images included, survives a switch to the
    terminal and back, and a settings change.
  - A terminal over the relay's session limit says so and tries again in 10
    seconds, instead of ending.
  - Agent CLI entries that arrive by sync reach the phone's **New agent**
    menu; the desktop's terminal font follows to the phone; synced
    notification settings that are partial no longer stop the phone's
    settings from loading.
  - Pairing with another relay clears the vault folder and space the old
    one gave. An hc generation mismatch shows a notice, as on the desktop.
  - Nothing reconnects, and no pairing modal or camera scan stays open,
    after the plugin is turned off or updated.
- **Relay and phone access, from the pre-release review**:
  - Cancelling a pairing (closing the checklist or pairing again) cancels
    the code on an SSH host too, with relay 1.0.0-beta.3 or newer; with an
    older relay over SSH the code stays usable until it expires. Closing the
    checklist while a pairing starts cancels it too.
  - A session that ended, or a phone that went away, always frees its slot,
    and what the phone sent just before it closed still reaches hc.
  - A relay published on the suggested alternate HTTPS port is found there
    by the checklist, `pair` and `doctor`, and publishing uses the port the
    running relay listens on.
  - After an update the checklist sees the service still on the old binary
    (`status` reports `daemon_version`, and `doctor` checks it) and offers
    **Restart the relay**.
  - On macOS, installing the service over a running relay, as after an
    update, no longer leaves it stopped.
  - On Windows, **Run in a terminal tab** runs the relay's install command
    for an SSH host instead of the local herdr-core installer.
  - A **Relay binary** of `~/…` is expanded, and the checklist closes when
    the plugin unloads.
- **Settings, from the pre-release review**: an upgraded desktop keeps its
  machine values on the device from the first load, so a sync before its
  first save no longer replaces them; a new local runtime's paths stay out
  of `data.json`.
- **Native view on herdr-core**: **Load earlier turns** no longer stops
  behind a transcript line too long for hc to send, and the connection's
  deadlines keep time while Obsidian's window is hidden.

### Removed

- **The unpaired relay trial** ("plain mode"): the early betas' setting for
  an unpaired relay address, over a plain WebSocket, is gone. The phone
  connects only through a relay it paired with; a runtime it holds no keys
  for shows the pairing steps and dials nothing.

### Notes

- **Requirements for phones**: Obsidian mobile 1.14.4 or newer; a Linux,
  macOS or Windows host with herdr-core and `gjetr-relay`; Tailscale on the host and
  the phone, with HTTPS certificates on for the tailnet; and Gjetr 0.9 on a
  desktop with the host as a herdr-core runtime, for the setup and pairing.
  herdr and Claude run by Obsidian need processes on the device, so a phone
  lists them as unavailable. A Windows host is set up from Obsidian on that
  machine; over SSH the checklist expects Linux or macOS.
- **Tested** on an Android phone and an iPad.
- **Phone foreground only**: Android and iOS stop Obsidian in the background;
  the connection comes back when you return, and the agents keep working.
- `npm run screenshots` retakes the README's and the mobile guide's
  screenshots on a demo vault, with real agents; see
  [docs/development.md](docs/development.md#screenshots).

## 0.8.0 — 2026-11-29

Gjetr runs on Windows. herdr, herdr-core and Claude, run by Obsidian work
natively, and herdr-core also inside WSL.

### Added

- **Windows** (#121): Obsidian desktop on Windows, tested on Windows 11.
  - **herdr** runs natively; the plugin reaches it over its named pipe. Start
    herdr from an ordinary window, not "Run as administrator".
  - **herdr-core** runs natively. Agents start through PowerShell with the
    PATH a new terminal gets. If Obsidian cannot start the core, hc's own
    hint is shown.
  - **Claude, run by Obsidian** has the native view. Its terminal view needs
    `script(1)`, which Windows does not have.
  - **The Claude session hook** has a PowerShell version, so herdr-core
    terminals on Windows move to the native view by themselves.
  - **Finding programs**: the PATH is read again from the registry, so a CLI
    installed while Obsidian runs is found without a restart. The usual
    install folders are searched too: Claude Code's `.local\bin`, herdr,
    herdr-core, npm, pnpm, Volta, Scoop, Chocolatey and WinGet. npm and Volta
    `.cmd` shims run as the program they point at, never through a shell.
  - **Get started** runs the herdr-core installer in a visible PowerShell
    window.
  - **Paths**: `C:\…` and `\\server\share\…` paths are compared
    case-insensitively whatever their slashes, for scope, folder buttons,
    mentions, note links and tool calls.
- **WSL target for herdr-core** (ADR-0016): run hc inside a WSL
  distribution, the default one or one you name. A vault on a Windows drive
  maps to `/mnt/<drive>/…`. Set **Vault path in WSL** when it lives elsewhere.
- **herdr-core over SSH to a Windows host**: agents start through PowerShell
  there. Set the remote binary to `hc.exe`.
- **More install folders on macOS and Linux**: herdr, hc, Claude and agent
  CLIs are also found in the folders their installers use, after the login
  shell's PATH, so what was found before still wins.

### Fixed

- **With one reused terminal tab**, a reload brings back the agent it showed
  last, not the first one it ever showed.
- **A tab on a runtime other than the first local one** binds to that runtime
  as soon as it knows it. Its title follows its pane, and a herdr-core
  terminal moves to the native view when the session hook labels it, without
  waiting for a reconnect.
- **The native view was built for herdr's kind** in a tab whose runtime was
  only known later. On herdr-core and Claude, run by Obsidian that meant no
  answer card and no Stop until the tab was reopened.

### Not on Windows

- herdr over SSH: its socket is forwarded as a Unix socket. Use herdr-core
  over SSH instead, which needs only Windows' own `ssh`.
- herdr inside WSL: Windows cannot reach its socket.
- A herdr-core core on Windows has no `sh`, so the check for installed agent
  CLIs and the `/` command list don't work against it. Agents are listed as
  unverified and still start.
- "Always allow in this project" stays in the agent's own folder.

## 0.7.3 — 2026-11-13

### Fixed

- **A terminal tab whose runtime cannot start says why.** A tab on an SSH
  runtime with no host, or on a runtime that has been removed, shows that
  reason at once instead of "waiting for herdr" until a connection that
  could never cure it.

### Notes

- Architecture batch (#181): one endpoint resolver answers what is behind an
  endpoint id (#182); the terminal seam is one call on the kind adapter
  (#183); the native surface's wiring moves out of the terminal view into a
  pane context (#184); the plugin root no longer names a runtime kind, with
  Claude lifecycle, graduation and herdr status behind the adapters (#185).
  No other behaviour change.

## 0.7.2 — 2026-11-11

### Changed

- **Requires Obsidian 1.14.4 or later.** Older Obsidian keeps 0.7.1, the last
  release for it.
- **Settings are searchable**: Obsidian's settings search finds a Gjetr
  setting by name, "terminal engine" or "status bar counts" for example. A
  field hidden by another choice is found through the row or page holding
  it: "permission mode" finds the runtime pages.
- **Settings in pages**: the tab opens on one line, "Active runtime: Local ·
  connected", then one page each for Runtimes, Agents, Views, Terminal, and
  Agent list and notifications. The entries show the default view and the
  terminal engine. Every setting keeps its stored value and what it does.
- **The connection's details moved to the active runtime's page**, at its
  top, next to the fields they are about; the root line opens that page and
  warns while the runtime is not connected. The Status group holds the live
  connection only; a missing remote vault path or a kind this build cannot
  run is under the page's Problems, once.
- **Runtimes and agent CLIs are lists with a page each**: + adds a runtime and
  opens its page, which shows only the fields its kind and target use, and
  holds use or reconnect, order and remove; your agent CLIs get a page each
  beside the built-in list. Adding opens the new page in both lists; a red
  **Remove** on the page, or Delete on the focused row, removes after
  asking, and the page goes back to the list. The Agents entry carries a
  warning mark while one of your agent CLIs needs attention, as Runtimes does
  for a runtime. A runtime added by **Get started** or made active from the
  agent list shows in the list at once.
- **The agent list opens when you turn the plugin on**, so a new user finds
  it without the command palette. It opens only then, not on every start, so
  a list you closed stays closed.

## 0.7.1 — 2026-11-11

### Added

- **Tabs named after their folder on herdr-core**: an agent started from a
  folder gets a tab named after that folder in Herdr, as on herdr. A tab that
  already has a name keeps it.

### Fixed

- **Native view after the terminal**: a tab that had shown the terminal
  (ghostty-web) before switching to the native view could not be typed in or
  scrolled. The terminal engine no longer leaves its listeners behind.
- **Wheel in full-screen agents on herdr-core and Claude run by Obsidian**:
  the wheel scrolls the agent's own view (Claude Code's `"tui":
  "fullscreen"`, for one) instead of stepping through its prompt history.

## 0.7.0 — 2026-11-07

The native view catches up with Claude Code's own: answer it, steer it and
read it without switching to the terminal. Gjetr is now in Obsidian's
community plugins.

### Added

- **Answer from the view on herdr and herdr-core**: questions (with typed
  answers, option descriptions and the recommended one marked), permissions,
  plans and the folder trust prompt, from the waiting card. The card says when
  it is sending, shows errors inline, folds, and works from the keyboard.
- **Session bar** in the prompt box: model, effort and permission mode
  pickers, and the context used; a click on it shows Claude's context
  breakdown. Works on herdr, herdr-core and Claude run by Obsidian.
- **Prompt box**: one box with a toolbar strip. New settings **Prompt box
  style** (Divided, Joined, Floating) and **Context readout** (Detail, or a
  gauge with the tokens in its tooltip).
- **Queued prompts** held by the plugin, with Send now, Edit and Discard.
- **Images** in prompts: shown in the conversation, pasted or dropped into the
  prompt box.
- **To-do list** rendered and kept in view; **subagents** followed while they
  run; the **plan** on herdr and herdr-core read from Claude's plan file.
- **Copy** a reply as Markdown or plain text, and a prompt.
- **Timestamps and turn durations**, and work Claude resumes on its own after
  an answer.
- **Commands** to focus the prompt, jump between turns and find in the
  conversation; a jump-to-latest button.
- Long sessions load a page of turns at a time, with earlier ones on request.

### Changed

- Tool groups stay open while Claude writes, and their header says working,
  needs you or done, with failed calls counted. Only changed items redraw.
- Narrow sidebar and reduced-motion layouts; a failed read retries.
- A pane running another agent than Claude stays a terminal instead of
  opening an empty native view.
- README: install from the community plugins directory.

### Fixed

- Enter in the prompt box threw "isOpen is not a function" when deciding
  between picking a `/` or `@` suggestion and sending.
- Prompts with a pasted image or block no longer vanish; compaction shows as a
  divider; turns abandoned by a rewind or cancelled re-send go away; a `/clear`
  inside the same file no longer keeps stale tool calls; Claude's own notices
  show; background command notifications are told from subagents', and running
  work is marked lost when Claude exits.
- herdr panes find their transcript under `CLAUDE_CONFIG_DIR` and in symlinked
  folders.
- A queued prompt that runs as its own turn is no longer dropped; Claude run by
  Obsidian no longer stays working after its turn ends.
- Typing into a herdr-core terminal no longer resizes it to 200×120.

## 0.6.1 — 2026-11-06

For the community directory's review.

### Changed

- **Description**: "Run persistent agents in your vault locally or remotely
  using herdr or herdr-core."
- **Release assets carry build provenance attestations**, so a download can be
  checked against the workflow that built it from this repository.
- **README** says what the plugin uses on your machine: the programs it starts,
  the files it reads and writes outside the vault, the vault's file list, the
  clipboard, and that it sends nothing over the network except SSH to your
  hosts.

### Fixed

- Terminal underline and overline styles use `text-decoration-line` and
  `text-decoration-style`, which every supported Obsidian build has; the dim
  rule and the prompt box's height no longer need `!important` or a duplicate
  declaration.
- The connection and terminal modules time with Node's timers instead of
  `globalThis`, and the element check uses Obsidian's cross-window
  `instanceOf`.

## 0.6.0 — 2026-11-06

### Changed

- **The plugin is now Gjetr, id `gjetr`.** Commands
  read **Gjetr: Show agents** and so on, the settings tab is **Settings →
  Gjetr**, and the plugin folder is `.obsidian/plugins/gjetr/`. The GitHub
  repository stays `nytafar/obsidian-herdr`, so BRAT keeps working.
- Settings carry over: on the first load as `gjetr`, the plugin copies
  `.obsidian/plugins/herdr/data.json` when that folder is this plugin's (its
  manifest is ours, or, without one, the file has this plugin's own settings
  keys), saves it once and says so in a notice. Another plugin's data in that
  folder is never read in, and the old folder is never changed or removed.
  Hotkeys bound to the old `herdr:` command ids have to be set again.
- The old install is turned off: when this plugin's `herdr` copy is still
  enabled beside Gjetr (BRAT and a manual update leave it enabled), Gjetr
  disables it at load, before registering its views, and says so. Another
  plugin with the `herdr` id is never touched.

## 0.5.0 — 2026-11-06

Runtimes. The plugin now works with herdr-core (`hc`), herdrdev's headless
runtime, next to the herdr TUI, and the local/remote pair has become a list of
runtimes you add and switch between. See [docs/runtimes.md](docs/runtimes.md).

### Added

- **Runtimes**: each one is a kind (herdr or herdr-core) on a target (this
  machine or an SSH host), with its own binary, socket, remote vault path and
  workspace. One runtime is active at a time. With two runtimes the agent
  list's toolbar button toggles between them; with three or more it opens a
  menu. A `Switch runtime` command works for any number of runtimes.
- **herdr-core**: agents and their status from `hc`, locally and over SSH,
  scoped to the herdr-app space named like the vault, or else to terminals
  under the vault. Terminal tabs attach through one `hc connect` per tab, in
  observe or control mode. Pins use herdr-app's shared `herdr.pinned` label,
  and looking at a terminal tab writes `herdr.seen`, so "done" clears on every
  herdr client. You can start and terminate agents from the plugin. Tabs,
  splits, rename and focus don't exist in hc and are hidden.
- **Claude session hook** for herdr-core: a command and a button in the
  runtime's settings install, update or remove a Claude Code `SessionStart`
  hook on the runtime's machine, local or over SSH. It labels each hc
  terminal with its Claude session (`obsidian-herdr.session`). The modal shows
  the exact script and settings entry first. Every other Claude setting keeps
  its value; the file is rewritten in standard JSON formatting, and a rewrite
  that would change a value is refused.
- **Native view on herdr-core**, on this machine and over SSH: a Claude in an
  hc terminal labelled by the session hook opens in the native view. The
  label counts only while its pid is the terminal's foreground process, so a
  Claude that exited or a child Claude never takes over the tab. It follows
  `/clear` and `--resume`, sends and queues prompts, `/` commands and keys
  through hc, and the waiting card names hc's blocked kinds. Over SSH the
  transcript and subagent reports are read with hc's `file.read` on the
  runtime's connection, paged, restarted when the file is replaced or
  truncated, and read when the agent's status changes and every 2 s while it
  works. A terminal without the label stays a terminal and its view switch
  names the install command; one whose label names another process (a
  wrapper that forks Claude) says that instead. Reading an agent in the
  native view marks it seen in `herdr.seen`, as a terminal tab does. A
  transcript hc's `file.read` refuses outright (over 64 MB, or a first line
  over 8 MB) is named in the view instead of leaving it empty. `@` mentions
  on an SSH runtime name the remote vault's file, and its `/` list offers the
  remote machine's commands and skills (user, plugin and the pane's project),
  read over the runtime's connection; while they cannot be read it offers
  only the built-ins.
- **Claude, run by Obsidian**: a third runtime kind and a simple mode that
  needs no multiplexer. The plugin starts Claude Code itself on this machine,
  in Claude's own stream-json mode, and its agents open in the native view.
  Status comes straight from Claude: working, done, or blocked with what it
  waits for. Done clears once you look at the agent in the native view,
  including a turn that ends while you are watching it. After a restart the agents come back as **stopped** rows;
  opening one or sending it a prompt resumes the conversation, in a symlinked
  folder and with `CLAUDE_CONFIG_DIR` set too. The waiting
  card answers Claude's dialogs itself: Allow, Deny, **Allow for this
  session**, and **Always allow in this project**, which names the exact
  `.claude/settings.local.json` Claude writes, at the root of the agent's git
  repository rather than in its folder, and says the rule then covers every
  agent in that repository; it is left out where that file cannot be told for
  sure; a question's options; a plan's
  approval, or its rejection with feedback. Nothing is answered for you and
  nothing times out; while an agent stops, its card says so and takes no
  answer, since stopping denies what waits. A **Stop** button interrupts the running turn. The row
  menu has **Stop agent**, **Forget agent** for a stopped row, and **Continue
  in herdr** or **Continue in herdr-core** once the session has had a turn,
  which hands the conversation to such a runtime with `claude --resume`, in
  the same permission mode. The permission mode is a runtime
  setting (default: ask, passed as Claude's documented `manual`). Agents end when Obsidian closes or the plugin
  unloads. See [docs/runtimes.md](docs/runtimes.md).
- **Terminal view for Claude, run by Obsidian** (Linux only for now: off on
  macOS until its written path is verified there, which the settings status
  and the view switch say; not on Windows): the tab's view switch shows Claude's own
  terminal interface, on a real terminal from `script(1)`, in the runtime's
  permission mode. An agent runs one Claude at a time, so switching the view
  moves it between the headless process and the terminal with
  `claude --resume`, between turns only; while it works, the switch waits and
  the tab says why. A prompt sent from the native view to an agent in its
  terminal moves it back first and is delivered there, or the send fails
  with the reason (a Stop came first); it is never sent later. A tab opened
  while a switch runs waits for it. Stop, Forget, Continue in and unloading
  hold the agent while they end it, so nothing (a tab opening, a turn
  ending) starts it again behind them, and Continue in starts the session on
  the other runtime only once the process here is gone. A stopped agent's
  terminal tab that was hidden says the agent stopped when you show it again,
  and starts it only when you click Reconnect. Permissions asked in the terminal are answered there,
  and the agent list follows the status Claude reports to the terminal; a
  terminal that reports none (Claude before 2.1.295) shows as unknown, and
  moving it to the native view asks first, since a turn may be running.
  Closing the tab keeps Claude running, and opening it again in the same
  session shows the same screen, replayed without the terminal queries in
  it, so the reopened tab types no answers into the program. Resizing reaches Claude. A watchdog beside
  each terminal ends it within a second if Obsidian is killed.
- **Open shell here** for Claude, run by Obsidian (Linux only, as the
  terminal view): a plain shell in a
  folder, in a terminal tab of its own, from the folder menu or the command.
  It lives while a tab shows it. Ctrl-C interrupts what runs in it, the
  command it was opened with included (Get started's installer).
- **Get started** (ADR-0008): while no runtime connects, the agent list
  shows a guided start, also behind a `Get started` command. Start at once in
  Claude, run by Obsidian (the runtime is added, made active, and an agent
  starts in the vault), or install herdr-core with its official command:
  copy it, run it in a terminal tab, or ask Claude to run it. Ask Claude
  always starts in the asking permission mode, whatever the runtime's mode,
  so the command waits on a permission card, which offers only Allow once
  and Deny: no session or project rule for the installer is ever saved, and
  that agent has no terminal view, where Claude's own dialog could save one. **Check again** finds `hc`
  afterwards and adds herdr-core on this machine in one click, then offers
  the Claude session hook. A link covers herdr instead. The plugin never
  downloads or installs anything itself.
- **herdr 0.9.5**: the types are regenerated from it. The client records the
  server's version so features can be gated on it, and it recovers from the
  `events_lost` subscription error (0.9.2+) by resubscribing and taking a
  fresh snapshot.
- **Agent catalog** (#125): the + button and its menu list the agent CLIs
  installed on the active runtime's machine, checked once per connection
  (this machine's binary search, one `ssh` to an SSH herdr host, one
  `machine.exec` on herdr-core over SSH), plus hc's templates on herdr-core
  and your own entries from **Settings → Herdr → Agents**: a wrapper, another
  command or extra arguments. An entry that cannot start on the runtime is
  greyed with the reason; one of your own whose command was not found is
  marked so and still starts. On an SSH host the check uses the PATH of your
  own shell there, the one agents start in. On herdr, kinds the server's version does not
  accept are left out. Entries can be hidden from the menu, and **Check
  again** looks again after an install.
- **Agent CLIs on every machine** (#125): each agent CLI row in
  **Settings → Herdr → Agents** says which machines of your configured
  runtimes have it ("Found on this machine and lasse@mac. Not found on
  xl."), not only the active runtime's. Machines other than the active
  runtime's are checked when the section draws, once per opening of the
  settings and in parallel, and again on **Check again**; a machine that
  cannot be checked is named once. The active runtime's catalog still decides
  the menu and the default.

### Changed

- **The + button** sits at the far right of the agent list's toolbar. A left
  click starts the runtime's default agent at the vault root, a right click
  opens the agent catalog. The default is per runtime (**Default agent** in
  the runtime's form) and falls back to the first installed entry; if nothing
  is found, + says so instead of starting anything.
- **Default agent kind** is gone: it migrates to every herdr and herdr-core
  runtime's own default on first load, so the agent you chose keeps starting.

- The remote profile and the global socket, binary and workspace settings
  have moved into runtimes. They migrate on first load, and pins and saved
  terminal tabs keep their runtime. **Downgrading below this version loses
  the remote profile**, because the old keys are no longer written. A remote
  set up again in the older build comes back as an extra, inactive runtime
  on the next upgrade, and a runtime of a kind this build does not know (a
  newer build's) is kept in `data.json` rather than erased.
- A runtime keeps its id when you edit its host, so pins and saved tabs
  survive the edit.
- An SSH herdr runtime finds herdr on the remote host by itself when **Remote
  herdr binary** is empty, the new default: the remote PATH, then
  `/opt/homebrew/bin`, `/usr/local/bin` and `~/.local/bin`. A Mac remote with
  Homebrew's herdr works without typing its path. A binary left at the old
  default `~/.local/bin/herdr` becomes the search; a path you chose is kept.
- `unknown_method` errors now count as unsupported methods. herdr 0.9.5
  answers removed methods that way.
- **Trust new folders automatically** only answers a trust prompt the runtime
  itself identified. herdr reports no kind of block, so on herdr the setting no
  longer presses anything: a block before the session exists looks the same at
  the trust prompt as at a sign-in, and `Down Enter` would land on the wrong
  dialog. herdr-core reports no trust kind either, and Claude asks there
  before its session hook labels the terminal, so today the setting does
  nothing on any runtime and says so. The waiting card's **Trust this
  folder** button still answers it.

### Fixed

- herdr-core: a vault now finds its herdr-app space when that space has no
  stored name and Herdr UI shows it under its first terminal's folder, as on
  the Mac, where every space had `name: ""`. Such a space matches when its
  first terminal's working directory is the vault or inside it (the plugin
  has no git top to compare, as Herdr UI does). If several match, the first
  in Herdr UI's order wins. Agents started from the plugin then get the space
  label again and show up in Herdr UI. Existing terminals are not relabelled.
- After a runtime switch, a native tab on the other runtime keeps what it
  showed and says its runtime is not connected, instead of showing the newly
  active runtime's pane with the same id. The table of contents follows the
  same runtime-and-pane pair.
- A transcript replaced or truncated under the native view is read again from
  the start instead of being appended to the old session's turns, and a file
  renamed over the transcript is followed at once rather than after the next
  2 s poll. A long transcript's first read is taken 1 MB at a time.
- The agent catalog no longer lists a CLI whose only trace is a mise or asdf
  shim for a tool that is not active in the vault. The check asks `mise
  which` (or `asdf which`) from the vault root, on this machine and on SSH
  and herdr-core hosts (from the remote vault path); if the manager cannot
  answer, the shim counts as before.
- pi started on herdr-core no longer drops out of the agent list once hc sees
  its foreground (`node`, titled `pi`): the process title is read too. Agents
  the plugin starts on herdr-core also carry an `obsidian-herdr.agent` label
  with their kind, so an unrecognised foreground never drops their row.

## 0.4.0 — 2026-09-15

The native view. A Claude Code session rendered as Obsidian Markdown, made for
knowledge work in the vault and kept apart from coding work, which stays in the
terminal. The native view is now the default for every tab; the terminal is one
click away on the tab's header. See [docs/native-view.md](docs/native-view.md).

### Added

- **Native view** (#91, #92–#101): the agent's prose through Obsidian's own
  renderer, so wikilinks, callouts, embeds, theme, fonts and readable line
  length all apply. Full history on open, scrolled to the bottom and following
  new content. Long sessions lay out only what is near the viewport.
- **Tool groups**: a turn's tool calls fold into one line that expands to the
  calls. Vault edits stay in the text as "Updated [[note]]" links and web
  search and fetch results as source links; a setting collapses those too.
  Thinking is a collapsed disclosure. A subagent's report reads as prose, its
  internals fold into the launching call.
- **Prompt box**: a chat input under the transcript. Send when the agent is
  idle, Queue while it works, with the queued prompt shown inline where the
  agent picked it up. `/` completes commands and skills from user, project and
  plugin scopes; `@` completes vault files and sends the mention the way Claude
  expects. The first prompt to a fresh Claude works from here.
- **Waiting card**: when the agent is blocked, a card names the block, shows
  the question, options or plan when the transcript has them, and offers
  **Open in terminal**. The workspace trust prompt can be answered from the
  card; **Trust new folders automatically** does it unasked. Nothing else is
  answered for you (#99).
- **Table of contents**: **Herdr: Show table of contents** lists turns and
  their headings where Obsidian's outline lives, follows the active native
  view, and scrolls to the heading you click (#100, #119).
- **Session following** (ADR-0003): the view follows the pane's agent session,
  so `/clear` empties it and `--resume` refills it. Two tabs on one pane share
  a model.
- **View switching**: a header button and a tab menu entry toggle a tab
  between the native view and the terminal (#105); each tab remembers its
  choice, and the terminal keeps its engine across the round trip (#104).
  **Herdr: Switch render mode** does the same from the palette.
- **Settings**: **Default view** (native or terminal, native by default),
  **Tool groups**, **Trust new folders automatically**. A vault that had chosen
  a terminal engine before this release keeps its terminals.
- Agent status is now polled from herdr, so status changes it never announces
  still reach the list and the notifications.
- `eslint-plugin-obsidianmd` runs in lint, with the real warnings fixed.

### Changed

- The default view for a tab is the native view. Set **Default view** to
  Terminal for the previous behaviour.
- A new terminal splits beside the note even when a terminal is the most
  recent leaf (#106).
- A just-started agent's terminal gets the working directory the scope lacks.
- The agent list drops rows for panes herdr no longer lists, for closed tabs,
  and after terminate clears a gone pane.

### Notes

- The native view is local panes only and Claude Code only; other agent kinds
  and remote panes show a terminal. Questions and plan approvals are answered
  in the terminal.
- Next up: the settings refactor (#120).

## 0.3.0 — 2026-09-13

- Architecture deepening (#80): endpoint session per connection generation,
  agent list row dispatch, pane terminal lifecycle module, terminal
  settings-effect matrix, settings section builders (#81–#85).
- herdr 0.9.0 protocol parity (protocol 22): types regenerated, `qwen` and
  `muse` kinds added.
- Binary discovery prefers the binary matching the running server's protocol
  (#87).

## 0.2.0 — 2026-09-06

- First public release (#13): agent list, terminals as tabs on two engines,
  notifications, start agents from folders, remote herdr over SSH.
