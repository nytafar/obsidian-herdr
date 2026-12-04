# Settings

All under **Settings → Gjetr**, which needs Obsidian 1.14.4 or later. Sentence
case names match the UI.

Obsidian's settings search finds a setting by its name, its description or
the other words it is known by, but only while it is shown: a field hidden
because of another choice (a runtime's kind or target, a toggle that is off)
is found through the page or the row that holds it. "Permission mode" finds
the runtime pages, through their Kind, and "panes per herdr tab" finds
**Share a herdr tab between agents in the same folder**.

The tab opens on one line naming the active runtime, then one entry per
page: Runtimes, Agents, Views, Terminal, and Agent list and notifications. An
entry shows the page's main value where it has one: the default view, the
terminal engine.

Every fact is shown in one place, next to where you act on it, and state
lives with what it describes. The root says which runtime is active and
whether it is connected; that runtime's page says how, at its top; the
runtime list marks the active runtime and the ones with problems.

Gjetr keeps its settings in the vault, in `.obsidian/plugins/gjetr/data.json`.
When a vault sync replaces that file with another device's, Gjetr reads it
again at once and applies what changed, without a restart, and writes
nothing back; a synced rename does not reconnect.

What is about this machine stays on it, in Obsidian's local storage for the
vault, and never goes into `data.json` (ADR-0015): which runtime is active, a
local runtime's binary (**Herdr binary**, **Hc binary** or **Claude
binary**), **Socket path** and **Relay binary**, **Extra PATH entries**, Claude run by Obsidian's sessions and the
`/` commands used here. So another device switching runtimes does not switch
this one, and a synced vault does not carry one machine's paths to another.
Values saved by an earlier version carry over on the first load. Fields of
SSH runtimes, which name the remote machine, stay in `data.json` and are
shared. On a phone the settings are a
page of their own, kept on the phone only; see
[mobile.md](mobile.md#the-phones-settings).

## Active runtime

| Setting | Meaning |
|---|---|
| Active runtime | "Active runtime: Local · connected", or "connecting" or "not connected", as a warning while it is not connected or has an error, a protocol mismatch or a kind this build cannot run. Click it to open that runtime's page, where the Status group says why, or Problems where its setup is the cause. It follows the connection as it changes. |

## Runtimes

The herdr, or herdr-core, instances the plugin can connect to, on this machine
or over SSH, or Claude run by Obsidian on this machine, and which one is
active. Each runtime has its own binary, socket, remote vault path and
workspace. See [runtimes.md](runtimes.md) for adding, editing, removing and
switching, and for every field. The page's entry carries a warning mark
while any runtime has a problem, as that runtime's row does.

The **Runtimes** list has one row per runtime, in the switcher's order: its
name, what it is and where, **Active** on the active one, and a warning mark
when it has a problem. A row opens the runtime's own page. The + in the
list's header (**Add runtime**) adds a herdr runtime over SSH and opens its
page. With a row focused, Delete removes the runtime after asking and
Alt+Up or Alt+Down moves it; the same three are rows of the runtime's page.
A runtime added or made active elsewhere (**Get started**, the agent list's
switcher, **Gjetr: Switch runtime**) shows in the list at once.

A runtime's page shows the fields its kind and target use: changing **Kind**
or **Target** shows and hides them. Settings search finds the fields shown
now by their names, and finds every runtime page by "socket path", "SSH
host", "binary", "workspace", "permission mode" or "default agent", whatever
its kind.

### Status

The active runtime's page opens on its Status group; other runtimes' pages
have none, and say "Not active" by **Use this runtime**.

| Setting | Meaning |
|---|---|
| Connection | The live connection: which binary was found, which socket or connection answers (and the SSH tunnel), the server version and protocol, mismatches, which workspace or space matched the vault, and the last error. What the runtime's setup lacks is under **Problems** instead. [troubleshooting.md](troubleshooting.md) explains the messages. It follows the connection as it changes. |

### Fields

| Setting | Meaning |
|---|---|
| Name | What the switcher, the status bar and the list call it. Empty uses a name derived from kind and host, which the empty field shows greyed. |
| Kind | Herdr, herdr-core (hc), or Claude, run by Obsidian, which starts Claude Code itself with no multiplexer. |
| Target | This machine, an SSH host, or (herdr-core on Windows only) a WSL distribution on this machine. Not shown for Claude run by Obsidian, which is this machine only. herdr over SSH needs macOS or Linux on the Obsidian side. |
| Claude binary | Claude run by Obsidian only. An override for auto-discovery of `claude`, empty to search. |
| Permission mode | Claude run by Obsidian only. What its agents may do without asking; the default asks for every tool that needs a permission, on the native view's waiting card. |
| Terminal view | Claude run by Obsidian only. Not available yet: its agents open in the native view. |
| Socket path / Remote socket path | herdr only. The server's socket on the target. Default `~/.config/herdr/herdr.sock`; on Windows herdr's own `%APPDATA%\herdr\herdr.sock`, the file that names its pipe. |
| Herdr binary / Remote herdr binary | An override for discovery, empty to search: locally Homebrew, /usr/local/bin, ~/.local/bin, a login-shell PATH, then the other usual install folders (on Windows: the usual install folders, then the PATH in the registry); over SSH the remote PATH, then Homebrew, /usr/local/bin and ~/.local/bin on the remote host. |
| Hc binary / Remote hc binary | herdr-core only. The same for `hc`: locally the usual places and a login-shell PATH; over SSH `hc` or `herdr-core` on the remote PATH, then ~/.local/bin. |
| Relay binary / Remote relay binary | herdr-core only. Where `gjetr-relay` is, for phone access; empty searches the usual places locally, and `gjetr-relay` on the remote PATH, then ~/.local/bin, over SSH. |
| SSH host, Remote vault path | SSH targets only. The vault path is what folder actions, scoping and new agents use on the host. Empty searches the host for it: the folder whose `.gjetr` marker holds this vault's id, else the one vault or folder named like this one. See [runtimes.md](runtimes.md#the-vault-on-an-ssh-host). |
| Vault on the host | SSH targets only. What the search found, or for a typed path whether it exists and holds this vault's marker; a wrong path says where the vault is. **Search again** asks the host anew; **Use this path** writes a path found into Remote vault path. |
| Distribution, Hc binary in WSL, Vault path in WSL | WSL targets only (herdr-core, Obsidian on Windows). The distribution as `wsl -l` names it, empty for the default; hc inside it, empty for its PATH then ~/.local/bin; the vault's path inside it, empty for the WSL mount of the vault (`/mnt/c/…`). |
| Workspace ID / Space | Pins the workspace (herdr) or space (herdr-core). Empty resolves by the vault folder's name, then by working directories inside the vault. |
| Phone access | herdr-core on this machine or over SSH. **Set up** opens the phone access checklist: install `gjetr-relay` on the runtime's host, run it as a service, publish it on the tailnet, pair a phone and revoke devices. Also the phone icon at the top of the agent list and the command **Gjetr: Set up phone access**. See [runtimes.md](runtimes.md#phone-access). |
| Claude session hook | herdr-core only. Whether the hook that lets the native view follow Claude in its terminals is installed on the runtime's machine, and **Review** to install, update or remove it. The active runtime only. See [runtimes.md](runtimes.md#the-claude-session-hook). |
| Default agent | herdr and herdr-core only. What the + button and **Start agent here** start on this runtime. **First installed** (the default) is the first agent CLI of its catalog found on its machine; a choice it cannot start falls back to it. |
| Problems | What the runtime's setup lacks, such as an SSH host, or a kind this build cannot run; else "None.". Updated as you type. |
| Use this runtime / Reconnect | Makes the runtime active, as the switcher does; on the active one, connects again. |
| Order | Its place in the list and the switcher, with buttons to move it up or down. |
| Remove runtime | **Remove** takes it out after asking, and goes back to the list; on an Obsidian without a way to leave a page, the page says it was removed instead. Its pinned agents are forgotten. The last runtime stays. |
| Add runtime | The + in the list's header. Adds a herdr runtime over SSH and opens its page. |

Fields of the active runtime reconnect as you type, after a short pause;
fields of another runtime are only saved. Renaming never reconnects.

The agent list's toolbar switches runtimes once there are two or more, and
**Gjetr: Switch runtime** does from the palette. With more than one runtime the
status bar names the active one.

### Connection

| Setting | Meaning |
|---|---|
| Extra PATH entries | Colon-separated directories prepended to `PATH` for every process the plugin spawns, so your agents find their tools. |

## Agents

### Agent CLIs

| Setting | Meaning |
|---|---|
| Agent CLIs | The active runtime's agent catalog, in two lists below this row: the agent CLIs found on its machine, then your own entries. Every row says what it runs and which machines of your runtimes have it, "Found on this machine and lasse@mac. Not found on xl.", with "Checking …" until a machine answers, and the rows change in place as each one does; a machine that cannot be checked is named once, on this row. Machines, not runtimes: every local runtime is this machine, and runtimes on one SSH host are that host. The active runtime's machine reads its connection's check; any other is checked directly (this machine's binary search, or one `ssh` to the host from its remote vault path, the active runtime's where two runtimes on one host differ, else the first one set), once each time the settings open, when the Agents page is first shown. **Check again** looks again on every machine, after you install one; otherwise each connection checks once. See [runtimes.md](runtimes.md#starting-agents-the--button-and-the-agent-catalog). |

### Built-in agent CLIs

| Setting | Meaning |
|---|---|
| Built-in agent CLI row | One per agent CLI the active runtime offers: herdr's agent kinds found on its machine, and on herdr-core hc's templates. A built-in only another machine has is listed too, greyed: it is not in the active runtime's menu. The eye hides it from the + menu, or shows it again. |

### Your agent CLIs

| Setting | Meaning |
|---|---|
| Add agent CLI | The + in the list's heading adds an entry at the end of the list and opens its page to fill it in. |
| Your agent CLI row | One per entry, opening its page. It shows on every runtime, marked as needing attention (with the reason in its line) where it cannot start, and "not found" (still startable) where its command was not found. The Agents entry carries a warning mark while one needs attention. With the row focused, Delete or Backspace removes it, after asking. |
| Name | On an entry's page. What the menu calls it. Empty shows the command. |
| Agent | On an entry's page. Which agent it is: what herdr starts and detects, and the row's mark. |
| Command | On an entry's page. Empty runs the agent's own program; a name or a path, `~/` is the home of the machine it runs on. |
| Arguments | On an entry's page. Plain words, separated by spaces. |
| Hide from the menu | On an entry's page. Keeps it out of the + menu on every runtime, as the eye does for a built-in. |
| Where it starts | On an entry's page. The runtime kinds that can start it, and why the others cannot. |
| Remove agent CLI | On an entry's page. **Remove** takes it out, after asking, with every runtime's default that named it, and goes back to the list; on an Obsidian without a way to leave a page, the page says it was removed instead. |

Typing on an entry's page checks nothing; going back to the Agents page checks a command the machines were not asked about yet.

### Starting agents

| Setting | Meaning |
|---|---|
| Agent name pattern | Name for started agents. `{folder}`, `{vault}` and `{n}` are replaced; `{n}` counts past names already taken anywhere in herdr. |
| Open terminal after starting an agent | Opens the new agent's terminal tab at once. |
| Share a herdr tab between agents in the same folder | On: a second agent in a folder splits that folder's herdr tab. Off: every agent gets its own tab, matching how herdr is navigated. |
| Panes per herdr tab | Shown while sharing is on, and found by search through the row above. How many agents share a tab before the next opens a new one. 1 to 4, default 2. |

## Views

The page's entry shows the default view.

| Setting | Meaning |
|---|---|
| Default view | What a tab shows until it chooses for itself: the native view (default) or a terminal. Each tab keeps its own choice, switched from its header button, its tab menu or **Gjetr: Switch render mode**. Native is offered for panes of a local herdr, and for herdr-core terminals on this machine or over SSH once the Claude session hook labels them; an SSH herdr runtime shows terminals. Open tabs that never chose follow it. |

### Native view

| Setting | Meaning |
|---|---|
| Tool groups | Highlight vault changes and sources (default): the notes the agent changed and the sources it read stay in the text where they happened, the rest of a turn's tool calls fold into one line. Collapse everything: every call goes inside the group. |
| Prompt box style | Rounded (default): one rounded card, as in Claude's phone app, with the pickers as pills and round **+**, Stop and Send; empty and unfocused it folds to one row, and the conversation scrolls on under it. Divided: the strip with the pickers and buttons has its own background. Joined: one surface with the text. Floating: the box is raised over the conversation, with icon buttons. Every style has the **+** menu, holding Attach images and the permission mode, which has no pill of its own; images can also be pasted or dropped. Applies to open native views at once. A phone sets its own, from the same four. |
| Context readout | By style (default): the gauge in the rounded and floating boxes, the detail in divided and joined. Detail: the tokens, the window and the share. Gauge: a small ring with the share, the tokens in its tooltip. Detail or gauge holds in every style. Either opens Claude's context breakdown when clicked. A phone follows this unless it sets its own. |
| Trust new folders automatically | Answers Claude's workspace trust prompt for an agent open in a tab, on herdr and herdr-core, once the prompt is read on the screen and names the agent's own folder. Nothing else is answered for you: tool permissions, questions and plan approval stay yours, on the waiting card or in the terminal. Off by default. |

See [native-view.md](native-view.md).

## Terminal

The page's entry shows the terminal engine.

### Opening

| Setting | Meaning |
|---|---|
| Attach mode | Control (type, scroll, the pane follows the tab's size) or observe (read-only, never resizes). Switchable per tab with the eye button, or on herdr-core in the tab's menu. |
| Terminal placement | Where a new terminal opens when the active note is inside the agent's folder: split right (default), split left, or a plain tab. Unrelated notes always get a tab. |
| Terminal tab | Per agent (default): one tab per agent, reopening reveals it. Reuse: one tab, opening another agent switches it. Reuse saves roughly five megabytes per agent. |
| Terminal tab title | Agent name (default): the name the agent list shows. Herdr tab label: the label of the herdr tab the agent runs in, as in herdr's own tab bar. While "Share a herdr tab" is on and a tab holds two agents, the agent name is appended so the two terminals differ. A label herdr has not reported yet, or a herdr without `tab.list`, falls back to the agent name. Open terminals retitle at once. |

### Look

| Setting | Meaning |
|---|---|
| Theme | Follow Obsidian (default), or Ghostty dark, Ghostty light, Solarized dark, Solarized light, Gruvbox dark, Dracula, Nord, One dark. Applies to open terminals at once. On ghostty-web the terminal is rebuilt to repaint it, so colours from before the switch are replayed as plain text; the session is untouched, so nothing is reattached or taken over. |
| Terminal engine | ghostty-web (default) or xterm.js. Applies to every tab showing a terminal, whatever the default view is. ghostty-web parses faster and handles complex scripts better but keeps its memory until Obsidian restarts; xterm.js gives memory back when a tab closes and stops drawing when hidden. Switch if Obsidian feels heavy with several terminals open. Open terminals are rebuilt on change. |
| Cursor style | Shape of the terminal cursor: block (default), underline or bar. Applies to open terminals at once, on both engines. |
| Blinking cursor | Whether the terminal cursor blinks. On by default. Applies to open terminals at once, on both engines. |
| Font family, Font size | Override Obsidian's monospace font. Empty or 0 follows Obsidian. |
| Scrollback memory budget | Megabytes of memory each visible terminal may use for scrollback, roughly 600 lines per MB. Default 10, range 1 to 64. With ghostty-web this memory is kept until Obsidian restarts. Note that scrolling in a control terminal moves herdr's own scrollback, not this buffer. |

Hidden terminal tabs release their session and their renderer after thirty
seconds and rebuild when revealed, so only visible terminals pay for memory and
repaints. A control tab therefore hands control back to herdr while hidden.

## Agent list and notifications

### Agent list

| Setting | Meaning |
|---|---|
| Sort | Priority (herdr's own: blocked, done, working, idle, unknown, most recent change first among equals) or alphabetical. Also in the list's header menu. |
| Group by | Herdr tab, working directory, or nothing. Folder grouping keeps a folder's agents together whichever tab herdr put them in. |
| Clicking an agent row | Opens the terminal (default) or focuses the pane in herdr. The row's hover button does the other one; its tooltip says which. |
| Pinned panes | Not in the settings tab. Right-click a row and choose "Pin to top of group"; the pin is stored in `data.json` as `pinnedPanes`, a list of pane ids per runtime id, so a pin on one runtime never applies to another. Pinned rows lead their group whatever the sort, and unpin from the same menu. |

### File explorer

| Setting | Meaning |
|---|---|
| Folder hover button | The herdr button on folder rows (attach, start agent, copy path). It injects into Obsidian's explorer DOM, so it can be switched off if an update breaks it. The right-click menu is unaffected. |

### Notifications

| Setting | Meaning |
|---|---|
| Status bar counts | `N blocked · M done` for this vault's workspace; click reveals the list. |
| Blocked: notice, Blocked: system notification | Raised when an agent stops and wants you. System notifications only while Obsidian is unfocused. Defaults: both on. |
| Done: notice, Done: system notification | Raised when an agent finishes a turn. Defaults: notice on, system off. |

## Voice

To set it up, start with the [voice guide](voice.md). This is the reference.

Voice input (`docs/native-view.md`, "Voice input") and read aloud, in three
sections: **Providers**, **Voice input** and **Read aloud** (issue #205,
ADR-0018). The same rows on the desktop's **Voice** page and in the phone's
settings. They are drawn by one renderer for both (`src/voice/settings.ts`),
not by the declarative tab, so they are listed here rather than in a table.

A **provider** is a service, entered once: its API shape, base URL, key and,
for a Modal server, a warmup. A **profile** names a provider and a model and
has a kind: voice input (`stt`), read aloud (`tts`), or cleanup (stored only,
for #202). The path of each request comes from what the profile asks for and
the provider's API shape, never from the model: in the OpenAI-compatible
shape, transcription goes to `<base>/audio/transcriptions`, speech to
`<base>/audio/speech`, chat to `<base>/chat/completions` and the model list
to `<base>/models`. A profile whose provider cannot do what it asks for is
listed as not available, with the reason, and never used.

Where things are kept: a desktop keeps the providers and profiles it adds in
`data.json` as `speech` (`{providers, profiles}`, vault scope, ADR-0015); a
phone, which never writes `data.json`, keeps its own in local storage
(`gjetr-speech`). Both offer the vault's. The keys are in Obsidian's secret
storage on each device, and the active profile of each kind is per device
(`gjetr-voice-active` for voice input, as in 0.10, and
`gjetr-speech-active-tts` for read aloud).

**From 0.10.** The voice profiles are migrated without asking: each
becomes a voice-input profile with the same id (so the active profile and
the fallbacks still name it); profiles that share URL origin and
key share one provider, with the OpenAI-shaped base among them (Opper's
`/v3/compat` over the `/v3` a realtime profile had); two profiles on one
origin and key with different paths stay two providers; a provider warms up
if any of its profiles did, and profiles warmed at two different warmup URLs
keep a provider each; a second service on one host gets `-2` after its id,
in the order the profiles were listed. `voiceProfiles` in `data.json` and
`gjetr-voice-profiles` in local storage are left as they were, so a
downgrade to 0.10 still finds them. Changes made after the migration are not
written back to them. Loading never writes the vault's migration: until a
desktop adds, changes or removes a provider or profile, every device reads
`voiceProfiles` migrated, with the same ids each time, and that first change
writes `speech` with it. So a device that upgrades while offline cannot write
a migration that wins the sync later and drops what another device changed.
Choosing an active profile is not such a change. A device's own 0.10 profiles
are migrated into `gjetr-speech` on the first load, since local storage is
never synced. One on a service the vault already has a provider for (same
base URL, key and warmup) uses the vault's provider; the others get a
provider of this device's, labelled with `(this device)` after the host.

### Providers

- **Each provider**: its API shape and base URL, where it is kept, whether its key is set on this device, its warmup, and the profiles that use it. A provider kept in the vault's settings shows **Set key** on a phone, which cannot change it but needs the key once.
- **API shape**: **OpenAI-compatible** (OpenAI, Opper's `/v3/compat`, Mistral, Speaches, Kokoro-FastAPI, Parakeet, nb-whisper-api). **ElevenLabs** is ElevenLabs' own API: read aloud with an exact time for each word, Scribe for recordings (`scribe_v2`, `scribe_v3`) and for realtime (`scribe_v2_realtime`, `scribe_v3_live`, with **Live transcription** on **ElevenLabs realtime**). Its base URL may be left empty. A free ElevenLabs account cannot use voices from the voice library over the API.
- **Base URL**: The API's base, usually ending in `/v1`. **On a phone**, a base URL whose host is `localhost`, `127.0.0.1` or `::1` is reached at the paired relay's host (its tailnet name), keeping scheme, port and path, and the provider says so; the service must listen on an interface the tailnet reaches.
- **API key**: The id of a secret in Obsidian's secret storage, per vault and never synced: a shared provider needs its key set once on each device, under the same name. Sent as `Authorization: Bearer`, or `xi-api-key` to ElevenLabs.
- **Warm up a Modal server, Warmup URL**: Off by default. Built for a server deployed on Modal with a warmup route, such as nb-whisper-api, not something other services have. On, a post goes to the warmup URL when recording starts and every 5 seconds while it runs, so a sleeping server is awake when the recording is done; a recording stopped by the phone going to the background stops warming while it waits in the bar. The URL defaults to the base URL's origin with `/warmup` (nb-whisper-api: base `…/v1`, warmup at `…/warmup`); the field overrides it. It warms the server, so every profile on the provider is warmed.
- **Remove**: Refused while a profile uses the provider; the notice names those profiles. Only the profiles this device can see count: a profile kept on another device (a phone's own) can lose its provider, and that device then says the provider is gone and asks for another one to be picked for the profile.
- **Add a provider**: Kept in the vault's settings on a desktop, on the device on a phone.

**Claude** is built in and used until you choose another profile, where Claude Code can dictate. **Language for Claude** is what you speak on this device. Each take has a Claude of its own in a hidden terminal (`gjetr-dictation-…`); one is kept ready for the next take, for 10 minutes. What it needs is in the [voice guide](voice.md#claude-codes-own-dictation).

### Voice input

- **Voice profile on this device**: Which profile the mics in the prompt box and in notes use here. None hides them. A right click on the mic (desktop) or a long press (touch screen) opens a menu that switches it, or turns voice input off.
- **Profiles**: Each with its model and provider, where it is kept, and why it cannot be used if it cannot.
- **Provider, model**: The provider it sends to, and the `model` field. The model field suggests the provider's model list (`GET <base>/models`) where it answers one; any name can be typed. A model is always sent (`whisper-1` when empty).
- **Language, prompt**: Sent only when set. Write a prompt or a `hotwords` value as a sentence or a list: measured against nb-whisper-api on 2026-12-02, a single bare word (`innloggingen`) made the model read the recording as its continuation and replace the first word ("Hei," became "ute"), in WebM/Opus and WAV alike and with `vad_filter` on or off; `innloggingen.` or a comma list did not.
- **Live transcription**: **Off** (the default), **Cut at pauses**, **Opper realtime** or **OpenAI Realtime transcription**. **Cut at pauses** (issue #201): the recording is cut at pauses while it runs and each piece is sent at once, so the text appears in the box as you speak (`docs/native-view.md`, "Voice input"). A pause is 0.7 s under the level of speech after at least 1.5 s of recording, judged against the room's own noise; a piece is cut at 25 s whatever happens, and a piece with less than 0.25 s of speech is not sent, since Whisper invents text from silence. Pieces are 16 kHz mono WAV made from the live capture, so they neither overlap nor leave gaps. Each piece goes through the fallbacks the same way a whole recording does, one at a time: a fallback that is ready takes the early pieces while the chosen profile's warmup is still waiting, and the chosen profile the later ones once it answers. Each piece is sent with the profile's prompt and then the last 200 characters of the text so far, starting on a whole word, as its `prompt`; a tail shorter than four words is left out, because a single bare word makes Whisper drop the piece's first word. The whole recording runs beside the live capture: when a piece fails, when no live audio arrived, or when nothing was cut, Stop sends the whole recording instead, as without live mode, and Retry does too. Stored as `live` and `liveProtocol` (`pauses`, `opper`, `openai`) on the profile.
- **The realtime protocols**: **Opper realtime** (a provider with base URL `https://api.opper.ai/v3/compat`, the same one Opper's transcription and speech use; the adapter reaches Opper's own routes under `/v3` from it, and a base of `/v3` works too; a transcription model such as `mistral/voxtral-mini-transcribe-realtime-3-0`): a ticket from `POST <base>/realtime-sessions`, then `wss://…/v3/realtime` with the ticket as the subprotocol `opper-ticket.<ticket>` and a `session.start` with `modalities: ["text"]`, the language as `transcription_language_codes` and the prompt as `transcription_custom_vocabulary`. **OpenAI Realtime transcription** (a provider with base URL `https://api.openai.com/v1`, or a gateway that speaks the protocol, model such as `gpt-4o-mini-transcribe`): a client secret from `POST <base>/realtime/client_secrets`, then `wss://…/v1/realtime?intent=transcription` with the subprotocols `realtime` and `openai-insecure-api-key.<secret>`; with no API key set, no secret is minted and the socket opens with `realtime` alone, for a gateway on your own network. Obsidian's WebSocket cannot send headers, so the short-lived key is minted with the provider's key for every recording, and the provider's key never goes on the socket. Audio goes as base64 PCM16 at the rate the session asks for (16 kHz on Voxtral, 24 kHz on OpenAI). The same pause check commits the audio at each pause, so a segment's final text does not wait on the server's own turn detection; speech before the session has started is sent, and committed at its pauses and at Stop, once it has. When the socket fails, or a commit has no answer 4.5 s after the server last said anything (or 10 s after Stop), Stop sends the whole recording to the first ready fallback; with none, a new session gets the audio kept from the first, at once, which a realtime model reads at about the pace it was spoken (17 s for a 20 s take, measured on Voxtral), and if that fails too the take fails with the recording kept for Retry, never landing part of its text as the whole. When no live audio came at all (the device's capture tap did not load), the recording goes to the first ready fallback, and with none the take fails with the recording kept. The Opper protocol was tested live on 2026-12-02; the OpenAI one is built from its documentation and was not.
- **Route**: How the audio reaches the provider. **Direct from this device**. **Through the relay** is listed and not available yet.
- **Fallbacks**: Other profiles to try, in order, when this one is chosen (issue #200). A fallback must take the whole recording, so only OpenAI-compatible profiles serve as fallbacks; a realtime or Claude voice profile named as one is skipped. Each keeps its own provider, model, live mode and extra fields and takes the chosen profile's language and prompt; a fallback's own fallbacks are not followed, and one that cannot be used now (relay route, a provider with no base URL or no transcription) is skipped. When recording starts, every member whose provider has warmup on is warmed. When it stops, the recording goes to the first member that is ready (its provider's warmup has answered 200, or it has none), as one attempt; a connection error, 5xx or timeout moves on to the next ready member, any other failure ends the take. The chosen profile keeps being warmed while a fallback transcribes, so the next take can use it. With no member ready, or every ready one failed, the chosen profile is waited for under the retry rule below. When a fallback answered, the bar says `Transcribed by <name>.` for a moment.
- **Only as a fallback**: Leaves the profile out of the mic's menu (and, later, the play button's) (it still shows there while it is the active one). Other profiles can still fall back to it, and the **Voice profile on this device** dropdown still offers it. Stored as `fallbacks` (ids) and `hidden` on the profile.
- **Extra fields**: More form fields, one `name=value` per line (`hotwords`, `beam_size`), each sent only when it has a value.
- **Test microphone**: Also a command. Records four seconds and shows the format the recorder chose, the size, the length and, with a profile active, the transcript and the round trip.
- **Show the mic in notes**: A mic in each note's header in editing view (`docs/native-view.md`, "Dictation into notes"). On by default; kept in this device's local storage (`gjetr-voice-note-mic`). The **Start or stop dictation** command works with it off.
- **Dictating over selected text**: **Replace the selection** (the default) or **Insert after the selection**, for a take started in a note with text selected. Kept in this device's local storage (`gjetr-voice-note-selection`).

A request that gets a 503 or no connection is sent again after 0.5 s,
doubling to 4 s, for up to about a minute; another 5xx once more; a 401 or
403 says to check the key. **Retry** reads the profile, its provider and its
key again, and its fallbacks', so a key or base URL corrected after the
failure is used with the recording that was kept.

### Read aloud

The play button under an answer is #206; this section sets up what it will
use.

- **Read-aloud profile on this device**: Which profile reads aloud here. Each device chooses its own.
- **Profiles**: Each with its model, provider and voice, where it is kept, and why it cannot be used if it cannot (a provider that has no speech, or no model).
- **Provider, model**: As for voice input; a model is required.
- **Voice**: The `voice` field, such as `alloy` or a provider's voice id (`nb-NO-IselinNeural`). Empty sends none.
- **Speed**: From 0.25 to 4, sent as `speed`. Empty sends none.
- **Instructions**: How to speak, for models that take it, sent as `instructions`. Empty sends none.
- **Fallbacks, Only as a fallback**: Other read-aloud profiles, stored for the player (#206).
- **Test read aloud**: Speaks a short sentence through the profile on this device and says how long the audio took to arrive and its format. The request is `POST <base>/audio/speech` with a JSON body `{model, voice, input, response_format, speed, instructions}`, `response_format` `mp3` first. Some models take one format only: when the provider answers 400 naming the format it accepts (Opper: `format "mp3" is not supported by this model; it accepts: wav`), the request is sent once more in that format.
