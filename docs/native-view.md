# The native view

The native view shows a Claude Code session, or a managed Codex thread
([below](#codex-managed)), as Obsidian Markdown instead of a terminal screen. It is the default view for every tab since 0.4.0, and the
plugin's answer to a simple observation: an agent doing knowledge work in a
vault writes prose, links and callouts, and a terminal is the wrong place to
read those. Coding work keeps the terminal; it is one click away on every tab.

## What you see

- **The agent's prose, rendered as a note.** Every assistant block goes
  through Obsidian's own Markdown renderer, so wikilinks resolve, callouts and
  embeds work, code blocks highlight, and your theme, fonts and readable line
  length apply. Relative links resolve from the agent's folder when it is
  inside the vault.
- **Your prompts** as plain text with wikilinks made clickable, so pasted
  snippets and `@` paths are not mangled. A long prompt (more than 12 lines
  or 900 characters) shows its first lines and **Show full prompt**; the tab
  remembers what you unfolded, and a find that lands in the prompt unfolds
  it. Copy prompt always copies the whole text.
- **Links open beside the view.** Clicking a wikilink opens the note next to
  the transcript, in the split beside it or in a leaf already showing that
  note, and never in place of the view. Ctrl-click (Cmd-click on macOS) opens
  a new tab, as in a note. Hold the same key while hovering for a page
  preview.
- **`obsidian://` links as note paths.** A link to a note in this vault, such
  as `obsidian://open?vault=…&file=…`, shows as the note's path from the vault
  root and opens inside the vault the same way, in prose (bare, in inline code
  or as a Markdown link, which keeps its label) and in your prompts. A link to
  another vault stays an ordinary external link.
- **Tool calls collapsed into one line per run**, such as "Read 4 files, ran 2
  commands", which expands to the individual calls. Two kinds stay visible in
  the text at the point they happened: vault edits, shown as "Updated
  [[note]]" with a live link, and web search and fetch results, shown as
  source links. The **Tool groups** setting folds those into the group too.
- **Thinking** as a collapsed "Thought" disclosure.
- **Subagents**: a delegated task's report reads like the agent's own prose,
  and its internals fold into the tool group of the call that launched it.
- **Steers**, prompts you sent while the agent was working, appear inline where
  the agent picked them up, so the transcript reads in order.
- **The full session history** on open, scrolled to the bottom, following new
  content as it arrives. Long sessions stay light: only turns near the
  viewport are laid out.

## The prompt box

A multi-line chat input sits under the transcript. The button reads **Send**
while the agent is idle and **Queue** while it is working; a queued prompt is
picked up mid-turn and shown inline once the agent takes it. Shift+Enter
inserts a line break. On a touch screen Return is the line break and the
Send button sends (a hardware keyboard's Ctrl+Enter or Cmd+Enter still
does), until a hardware keyboard is used, as on an iPad: from then on
Return sends. A press on Send, Stop, **+** or the box's pickers leaves the keyboard
up. The box is disabled with a reason when the pane has no
agent, and while the agent is blocked on a question the card handles. On
Claude run by Obsidian a **Stop** button sits beside it while a turn runs:
it interrupts the turn, keeps what Claude had written so far, and leaves the
agent ready for the next prompt.

Under the text sit the model and effort pickers and the context readout, and
a **+** whose menu has **Attach images** and the permission mode, so the mode
has no pill of its own. Images can also be pasted or dropped on the box. The
**+** is the same in every style the setting **Prompt box style** offers
(rounded, divided, joined, floating), on desktop and phone; rounded alone
folds to one row while empty and lets the conversation scroll on under it.
The **Context readout** is by style unless set: a ring with the share in the
rounded and floating boxes, the token counts in divided and joined.

Typing `/` completes slash commands and skills from the user, project and
plugin scopes, with their descriptions; project scope wins, and discovery stops
at the repository or worktree root. They are the commands of the machine the
agent runs on: on an SSH herdr-core runtime, the remote's, from its home (or
`CLAUDE_CONFIG_DIR`), its plugins and the pane's remote folder. Typing `@` completes vault files and sends
the mention the way Claude expects: relative to the pane's working directory
when the file is inside it, absolute otherwise.

The very first prompt to a freshly started Claude can be sent from here. A
send that fails shows a notice.

### Voice input

With a voice profile active on the device (settings, **Voice**), a mic sits
beside Send. A tap records. The mic turns red, and the bar shows its red dot, only once the microphone is really capturing (the recorder's `start` event, then the first sample that is not digital silence, at most 1.5 s after the tap); until then the bar says it is starting, since speech before that is not recorded. There is no pre-roll: no audio exists before the microphone opens, and holding it open between takes would keep the system's mic indicator on. A bar at the top of the box shows the time and a
level meter, with **Cancel** and **Stop**. Stop puts the transcript in the
box, after whatever is there; **Send** while recording transcribes and sends.
Nothing is sent unasked. The text in the box is never touched until the
transcript lands, so recording, cancelling, a failure or a retry lose
nothing typed before or during the recording. A failure stays in the bar with
**Retry** and **Discard**, and the recording is kept until its text has
landed. Retry reads the profile and its key again, so a key or base URL
corrected after the failure is used, on the fallbacks too. On a phone,
going to the background stops the recording and keeps it, also when the
microphone was still starting; the bar offers to transcribe it on return,
and the endpoint's warmup stops while it waits. Escape cancels a running
recording. A right click on the mic, or a long press on a touch screen, switches
the device's voice profile; profiles marked **Only as a fallback** are left out of that menu. A profile with fallbacks sends to the first of them that is ready when it is not, and the bar names the fallback that answered (`Transcribed by <name>.`). The mic, the bar and their states are the same on every backend
and device (`src/voice/`); the box only says where the text goes.

One take runs at a time across Obsidian, in any prompt box or note: while
one records or waits in its bar, the other mics are disabled. **Start or
stop dictation** and **Cancel dictation** are commands, with no default
hotkeys (issue #196). Start or stop stops a running take wherever focus is
(or transcribes one kept on a phone); with none running, it starts in the
prompt box that has focus or whose view is active, else in the active note
("Dictation into notes" below). On desktop, Escape also cancels from the
mic or the bar, focus stays on the mic while recording (Enter or Space
stops), and after a take ended from the mic or the bar focus goes back to
the box. A window losing focus does not stop a take.

**Live transcription** (issue #201). With a profile in live mode (an
OpenAI-compatible profile with **Live transcription** on, cut at pauses and
sent piece by piece) or a realtime profile (words over a WebSocket), the
text appears in the box while you speak. It is written as a pending span
after whatever the box holds, with a space before it where needed; each
update replaces that span and nothing else, and text typed before or after
it during the take is left alone. **Stop** finalises the span in place,
with the take's final text; **Cancel** removes only the span; a failure
keeps it in the box, **Retry** replaces it with the retried text and
**Discard** removes it; a take that ends with nothing heard removes it. The
span is tracked by where it is, following each edit made before or after
it, never by its words, so the same words in the draft are never taken for
it. If the span itself was edited during the take, it is left as edited and
later text starts a new span at the end, so no words are lost. Pieces land in
the order they were spoken, whatever order their answers come in. The bar,
the mic and their states are the ones every take has; the bar says
"Waking the endpoint" while a realtime session connects. The whole
recording is made beside the live capture, so a live take that fails is
sent whole at Stop (`docs/settings.md`, "Voice"). The live capture is an
`AudioWorklet` on the microphone's stream; where it cannot load, a live
profile behaves as one without live mode, and a realtime profile sends the
whole recording to its fallback, or fails with the recording kept. Measured from a script on
2026-12-02, from the end of speech to the text in the take (the plugin's
own segmenter, pause-split and backends; a synthetic Norwegian or English
clip fed at speaking pace): a 9 s piece cut at a 0.7 s pause lands
1.7–3.3 s after its speech ends on Modal NB-Whisper warm (0.7 s of that is
the pause itself; 2–4 s pieces took 0.5–0.6 s once cut) and 1.0–1.8 s on
Parakeet; with Stop pressed 0.3 s after the last word, the final text is
there 0.5–2.0 s after speech ends on Modal and 0.7–0.8 s on Parakeet; on Opper's Voxtral realtime the first
words show about 1.3 s into the take and the final text 1.6 s after speech
ends.

A seam for a final text stage runs once over the whole take at Stop,
before its text is final (issue #202, not built): it is given the take's
text, its whole recording, the profile and its key, and its answer
replaces the span. Meanwhile the bar shows the stage's label; if it fails,
answers nothing or takes over 20 s, the transcribed text stays and the bar
says so. It is also told where the text goes: `prompt`, or `note` with the
note's title and up to 1000 characters before the landing place (#204).

### Dictation into notes

The same mic, bar and backends work in a note's Markdown editor (issue
#204). Each note in editing view has a mic in its header: on desktop the
first of the tab's header actions, on a phone in the floating pill left of
the reading/editing toggle. It is hidden in reading view, while no usable
voice profile is active on the device, and with **Show the mic in notes**
off (settings, **Voice**). A tap starts a take and a second stops it; a
right click or long press opens the profile menu. On desktop, **Dictate
here** in the editor's right-click menu starts one at the place clicked.
**Start or stop dictation** starts one in the active note; on a phone, put
it in the mobile toolbar (Settings, Interface, "Configure mobile toolbar")
or make it the pull-down Quick Action, since Obsidian hides the header
while a note scrolls.

The bar sits at the bottom of the note's tab, with the same buttons and
words as in the prompt box; on a phone above the navigation bar, or above
the mobile toolbar while that is open. While the take runs, its text so far
shows faint at the landing place, and a thin mark shows the place from the
start; the note itself is not changed until the take is final, so nothing
half-said is saved or synced, and undo never holds partial text. Then the
text is inserted in one step, and one undo removes exactly the take. With a
final text stage that changed the text, it is two steps: the first undo
gives back the text as transcribed, the second removes the take.

Where the text lands is fixed when the take starts: over a selection,
which shows struck through and is replaced (or, with **Dictating over
selected text** set so, the text goes after it; edited inside during the
take, nothing is replaced and the text goes after it); at a caret you
placed; or, when the editor never had focus in the tab, at the end of the
note as a new paragraph. The transcript is trimmed, a space goes before it
unless it starts a line or follows whitespace or an opening bracket or
quote, and one after it when a letter or digit follows; nothing else is
changed. Typing during the take, also at the landing place, moves the place
with it (text typed at the place stays before the take's text). A change
from outside (Sync, another program) that rewrites the stretch around the
place moves it to the end of that stretch. After landing, the caret goes
after the text if it was still at the place.

Escape does not cancel a take in a note, since Vim users press it all the
time: use the bar's **Cancel** or **Cancel dictation**. Moving focus
elsewhere, or switching between reading view, live preview and source mode,
changes nothing. When the tab opens another note, or closes, the take stops
as Stop would and its text lands in the note it started in through the
vault, at its place when the note is as the editor left it, otherwise as a
new paragraph at the end, with a notice (`Dictation added to <note>.`); the
bar says which note (`Into <note>`), and when the tab closed it moves to
the note tab in front. If that note was deleted, the words go to the
clipboard and stay in a notice. On a phone, going to the background holds
the take as in the prompt box. Disabling the plugin cancels the take and
removes the mark, the bar and every mic.

Nothing runs in an editor without a take: no editor extension is
registered; the take's field and decorations are added to the one editor
that has it and taken out when it ends, and the code for them is loaded on
the first take. Only a note's main editor is a target; table cells, canvas
cards and embedded editors are not.

## Read aloud

Under an agent's answer, beside the copy buttons, a play button reads the
answer aloud (issue #206, ADR-0017) through the active read-aloud profile
(settings, **Voice**, **Read aloud**). It is hidden while no read-aloud
profile on the device can be used, and while the turn has no answer yet. The
answer is the turn's prose after its last tool call: no tool rows, thoughts
or prose from between the calls. Code blocks and tables are not read; a
short phrase ("Code block.", "Table.", in Norwegian for a voice named
`nb-NO-…`) stands in. Links read as their text, a bare URL as "link".

The answer is sent a sentence at a time, one request each, the next asked
for only once the one before is playing, so audio starts after the first
sentence (kept short) and stopping early stops the requests and the
spending. While it reads, the button is pause, then resume; stop sits beside
it, and a thin bar under them shows how far the reading is. The sentence
being read is marked in the answer, and the word in it: exactly with an
ElevenLabs provider, which times every character, and estimated by its
share of characters with any other. It uses the CSS Custom Highlight API, so the rendered
Markdown is never changed; where that API is missing, nothing is marked.

One reading at a time across Obsidian: a play anywhere stops the one before.
An answer's audio is kept in memory for the session, so playing it again
makes no request. Once its first sentence has played, an answer stays on
the profile that spoke it: a fallback in the profile's chain is tried only
before then, so the voice never changes mid-answer. A sentence that fails
lets what came before it play out, then the reading ends with a notice.
Closing the view, or a rewind removing the turn, stops the reading;
**Stop reading aloud** stops it from anywhere (no default hotkey). On a
phone, Obsidian going to the background pauses the reading at its place;
press play to go on.

The pieces, in `src/readAloud/`: the source (what to read and where it is
shown; a turn's answer is the first, a note or a voice mode's updates
later), the script (sentences with their place in the shown text), the
synthesis chain (the one part that knows providers), the reading (fetching
ahead, scheduling, pause, stop, the cache), the Web Audio player, and the
follower (time to sentence and word, and the highlight).

## The waiting card

When the runtime reports the agent as **blocked**, the view shows a card naming
the block: the workspace trust prompt at startup, a sign-in, a question the
agent asked with its options, a plan awaiting approval, or a tool waiting for
permission. Every card has **Open in terminal**, which switches the tab to the
terminal so you can answer anything the view does not.

Which block it is comes from the runtime when the runtime says. herdr only says
"blocked", so on herdr the card reads it off the transcript instead: no
transcript yet is taken to be the trust prompt, and a call waiting for its
result is the tool asking for permission.

The trust prompt is the one block the view can answer for you: the card offers
**Trust this folder**, and the **Trust new folders automatically** setting
would press it without asking, but only when the runtime itself identified the
block as the trust prompt. No runtime does today, so the setting currently
does nothing and the button is the way. herdr reports no kind of block, and a
block before the session exists looks the same at the trust prompt as at a
sign-in or another startup dialog, so a guessed one is never answered unasked;
on herdr the card keeps its button and tells you to check the terminal first.
On herdr-core Claude shows the trust prompt before its `SessionStart` hook
runs, so the terminal has no session label yet and the tab shows the terminal,
where you answer it. Nothing else is answered on your behalf. Tool
permissions are Claude's own to ask; questions and plan approvals are yours.

### Cards that answer, on herdr and herdr-core

On a herdr or herdr-core pane a press on the card is your answer, sent as
keys (ADR-0009): questions with their options or a typed answer,
permissions, plans and a numbered start-up choice. Before any key the view
reads the terminal screen and checks that it shows the very dialog the card
describes; after the keys it reads again until the dialog has moved on, and
never presses twice. When the screen does not match, the card says so and
**Open in terminal** takes you there.

### Cards that answer, on Claude run by Obsidian

On Claude run by Obsidian the agent's dialogs come to the plugin as requests
Claude itself waits on, so the card is the dialog and answers it directly.
There is no terminal there, and no **Open in terminal**. Nothing is pressed
for you and nothing times out: an unanswered card waits, and its row shows
the agent as blocked. Stopping the agent denies whatever it was waiting on;
until it has stopped, the card says so and takes no answer.

- **A tool permission** names the tool and what it acts on, with Claude's
  reason when it gives one (a path outside the folder). **Allow** and
  **Deny** answer this one call. When Claude suggests them, two more:
  - **Allow for this session**, with what it grants on the line beside it
    (accept file edits, access to a folder), until the agent stops.
  - **Always allow in this project**, with the rule, the exact file Claude
    writes it to, and how far it reaches. Claude keeps these rules per
    repository, not per folder: for an agent anywhere inside a git
    repository the file is `<repository root>/.claude/settings.local.json`,
    and the rule then applies to every agent in that repository and its
    worktrees. If your vault is a git repository, that is the vault's root,
    whatever folder the agent started in. A linked worktree writes to its
    main checkout. Outside git, and where the repository root is your home
    folder or not yours, the file is `<folder>/.claude/settings.local.json`
    and the rule applies to agents started in that folder. Where the file
    cannot be told for sure (a `.git` that is a link, a worktree of a bare
    repository), the button is not offered.
  A grant for your user-wide settings is never offered, and the tool's input
  is never changed: what Claude asked to run is what runs.
- **A question** shows its options as buttons. One question with one answer
  is answered by its button; several questions, or one that takes more than
  one answer, are sent with **Send answers** once each has one. **Dismiss**
  declines to answer.
- **A plan** is shown as Markdown with **Approve plan**, or **Reject** with
  what should change typed above it; Claude revises the plan and asks again.
- When Claude withdraws a request, as an interrupt does, its card goes.

## Table of contents

**Gjetr: Show table of contents** opens a sidebar listing the session's turns
with their headings nested underneath, where Obsidian's outline lives. It
follows whichever native view is active, and a click scrolls to that heading.

## Switching views

Each tab shows either the native view or a terminal, and remembers its choice.

- The **header button** on a tab toggles between the two. The tab menu offers
  the same, plus the terminal engine, and **Rename agent**, which names the
  session without a message to the model
  ([usage.md](usage.md#agent-names)). The header shows the same name as the
  agent list.
- **Gjetr: Switch render mode** in the command palette does it for the active
  tab.
- **Settings → Gjetr → Views → Default view** sets what a tab shows until it chooses
  for itself. Native is the default; pick Terminal to make every new tab a
  terminal and switch to native per tab instead.

A tab switched to the terminal keeps the terminal engine it had when it comes
back, and a vault that had chosen an engine before 0.4.0 keeps its terminals.

## How it works

The view never reads the terminal screen. It tails the session's transcript
file, which Claude Code writes under its projects folder: the path the runtime
reports, or one derived from the pane's working directory and the agent
session id, which is what herdr gives. Prompts go out through the runtime, on
herdr as an agent prompt. The view follows the pane's agent session: `/clear`
empties it, `--resume` refills it, and a transcript replaced or truncated
under it is read again from the start. Two tabs on the same pane and the table
of contents share one session model, so a transcript is tailed once; the same
pane id on another runtime is another pane with a model of its own. Unknown
transcript line types are kept and render nothing, so a Claude Code update does
not break the view. Details and the verified facts are in
[architecture.md](architecture.md).

What the view reads comes through the runtime's kind: a session watcher for
the pane's session, cwd and status, and a transcript source for the files.
herdr supplies local ones. herdr-core reads the session from the label the
Claude session hook writes on the terminal, and its transcripts from this
machine's files or, over SSH, through the runtime's connection (ADR-0006).

## On herdr-core

A Claude in a herdr-core terminal opens in the native view once the Claude
session hook is installed on the runtime's machine (**Install or remove the
Claude session hook**, see [runtimes.md](runtimes.md)), on this machine and
over SSH alike. Everything above works the same: `/clear` and `--resume` are
followed, prompts are sent or queued, `/` commands and keys go through hc,
and the waiting card names the block hc reports (a permission, a question, a
sign-in). A block hc gives no kind for, such as a startup dialog, is only
described; nothing on herdr-core is ever answered for you.

A terminal without the hook's label stays a terminal, and the view switch says
why and names the install command. A label that names another process than
the terminal's foreground one, as a wrapper that forks Claude instead of
exec'ing it leaves, is not taken either, and the switch says so instead. The tab moves to the native view by itself
once Claude labels the terminal, and back to the terminal when Claude exits or
hands the terminal to another program, such as an editor.

On an SSH runtime, `@` mentions name the file in the remote vault, and the
transcript is read with hc's `file.read` when the agent's status changes and
every 2 s while it works, so new content can take a moment longer than
locally. The `/` list is read from the remote machine in one call over the
runtime's connection and kept for a few seconds. A remote that
does not answer within 3 seconds, or cannot be read, offers only Claude's
built-in commands until it does; it never offers this machine's commands.

## On mobile

On a phone or tablet, tapping an agent in the agent sheet opens its session
in the native view, the same renderer as on desktop, over the relay
(ADR-0012; [mobile.md](mobile.md) has the setup). As on an SSH herdr-core runtime, the session comes from the
Claude session hook's label and the transcript is read on the host with
`file.read`; `/clear` and `--resume` are followed, and a reconnect after the
app was in the background reads the session again. An agent whose terminal
carries no session label, or that runs no Claude, shows why, with **Show
terminal**.

The prompt box sends with `terminal.send`, as on desktop, and a prompt typed
while the agent works is queued as on desktop, a row above the box with
Send now, Edit and Discard, sent once the turn ends. The rows are kept on
the device (Obsidian's local storage, never `data.json`), so they survive
Obsidian being ended in the background; they come back when the agent's
tab is next opened. A row that was going out when Obsidian ended, or when
the connection dropped under it, comes back failed and waits for you to
check the conversation: it is never sent twice by itself. While the
connection is down a row waits, and goes once it is back. Images are kept
with their rows up to about 2 MB per agent; a row whose images did not fit
comes back without them, failed, to be edited. The queue is kept per host:
rows queued for a relay the phone has since replaced come back held, and are
never sent to the new host by themselves. A prompt being written, images
included, is kept through a switch to the terminal and back. On a touch
screen Return is a line break and **Send** sends, until a hardware keyboard
is used: from its first key, Return sends and Shift+Return is a line break.
The phone setting **Return key** fixes it either way.

The box's **+** has **Attach images**, which opens the device's image picker (one or
several images), and the permission mode. A photo is drawn again at most 2048 px a side and sent as
JPEG, which also drops its location, device and date; a screenshot (a PNG
within that size and 5 MB) goes as it is, and a GIF is never redrawn. The
same applies to an image pasted on the phone. Images go as pasted ones do on
herdr-core, with `terminal.put`. When the connection drops while a prompt is going out, the core may
have typed it or not, so the box keeps it and the notice says it may have
arrived; sending the same text again to the same agent first looks in the
conversation, and if the prompt is there it is not typed twice.

The waiting card answers questions, permissions, plans and the trust prompt
from the screen, as on desktop (ADR-0009), with the same checks before any
key. **Stop**, shown while a turn runs, presses Esc, Claude's own interrupt
key, and only after the core says the agent is working: on a dialog Esc
would be an answer. "Trust new folders automatically" is always off on
mobile.

The `/` and `@` suggestions work as on desktop, from the host's commands and
skills and this vault's files.

**Table of contents**, in the session tab's menu, lists the turns and their
headings as the desktop sidebar does, in a modal over the tab; tapping one
closes it and brings that turn or heading into view. The same list is in the
sidebar: with an agent in front, a sidebar left on Obsidian's outline shows
the agent's contents instead, and the outline again once a note is in front.
**Gjetr: Show table of contents** opens it from anywhere, on the side the
files are not on.

A long session opens at its newest turns: only the end of the transcript is
read over the connection at first (about 256 KB), the first turn shown may
have begun earlier, and **Load earlier turns** reads the rest. A tab
switched to the terminal and back, or closed and opened again within 30
seconds, reads nothing again. A tab nobody looks at (behind another tab, or
the app in the background) stops reading its transcript after 30 seconds,
and catches up the moment it is shown.

## On Claude run by Obsidian

Agents of this runtime are Claude processes the plugin runs itself
([runtimes.md](runtimes.md)). The transcript is still the content, read from
this machine's files as on herdr. The session, the status and the block come
from Claude's own stream instead of a multiplexer: working from a prompt to
the end of its turn, done when the turn ended (until you look at it), blocked
while a card waits. A stopped agent's tab shows its conversation and keeps its
prompt box: sending resumes it.

**Switching to the terminal and back moves the agent.** An agent runs one
Claude at a time: the headless one this view talks to, or Claude's own
terminal interface in the terminal view. Switching the tab's view stops the
one and starts the other on the same conversation (`--resume`), about a
second for the switch, then a few more while Claude draws its screen.

- **Only between turns.** While the agent works, or a card waits for your
  answer, a switch to the terminal waits for the turn to end and the tab says
  so; answer the card in the native view (switch back to it) and the switch
  follows. A switch to native waits the same way for a turn running in the
  terminal. Nothing is interrupted and nothing is asked.
- **In the terminal view** everything is answered in the terminal, since
  Claude asks there and not over its stream. The list shows the status Claude
  reports to the terminal; a native view of the same agent shows a blocked
  card with **Open in terminal**.
- **A prompt from a native view** while the agent runs in its terminal moves
  it back to the headless process first, if the terminal is idle, and is sent
  there; while the terminal is busy it is refused with a notice. **Stop** in
  the prompt box sends Esc to the terminal, Claude's own interrupt key.
- **Closing the terminal tab** does not move the agent: Claude keeps running
  there, and the tab opened again shows the same screen. Another tab still on
  the terminal when the agent moves says so, and **Reconnect** brings it back.
- On Windows there is no terminal view (no `script(1)`), and the view switch
  shows the terminal disabled, with the reason.

Hook output and banners in Claude's stream are never shown, since content
comes from the transcript.

## Codex (managed)

On a herdr-core runtime the + menu has **Codex (managed)**. Gjetr starts a
private Codex App Server for the agent, and the native view and Codex's own
terminal are two windows on one thread. Plain **Codex** is unchanged: it runs
in a terminal, and the view switch says "this pane runs Codex outside managed
mode; start it as Codex (managed) for the native view".

**The first message is the start.** The tab opens in the native view with an
empty conversation. Nothing exists in Codex yet, and the terminal says "The
terminal opens when the first message is sent". When you send the first
message, the thread is made, Gjetr records it in Herdr Core, then the message
runs and the terminal opens. If Herdr Core cannot record the thread, nothing
is sent and nothing is started. If Codex refuses
the thread or says it has no turn, you read "Codex did not confirm the new
thread. Nothing was started." and your draft stays. If the answer was lost
and Codex cannot be asked, the agent is kept and the message is "Not
confirmed as sent", as below. Until Codex says the thread has the message,
no other window sees the agent and the terminal does not open; Gjetr asks
Codex again as Herdr Core reports changes. If Obsidian closes before Herdr
Core recorded the new agent, the next Gjetr that lists it as an unfinished
start asks Codex, and records it once Codex shows the turn.

**Shared input.** Nobody owns the input. The native view, the terminal and
any other Obsidian on the same agent are equal clients of one thread, as the
native view and the terminal are for Claude: each one sends, steers, stops
and answers whenever it is connected, and Codex orders the turns. Typing in
the terminal is just conversation; the view shows it and goes on sending.
Two prompts sent at the same moment from two places both run, in the order
Codex receives them.

A prompt sent while a turn runs joins that turn: the box says "Added to the
running turn". A queued prompt never does: if a turn starts in the terminal
just as it is about to go, it waits for the next one.

**Nothing is sent twice by itself.** A message whose answer was lost is "Not
confirmed as sent. Check the conversation before sending again." in the
window that sent it, with **Try again** and **Send anyway**. It is confirmed
when Codex shows it in the thread, and the line goes then. **Try again**
asks Codex now, connecting again first if the connection is down. **Send
anyway** sends what is in the box again and says "This may send the message
twice."; the line goes once it is sent. The line is this window's own:
other windows never see it, and it blocks nothing. A first message Codex
could not be asked about offers no Send anyway; Gjetr asks Codex until it
answers. A steer is confirmed only while the connection that sent it is
open: after a reconnect it stays unconfirmed.

**The waiting card** answers command approvals through Codex's protocol,
never by keys on the screen. **Deny** is offered on the tested versions
(0.172.0 and 0.174.0) or when Codex lists it. When the connection drops after
an answer and Codex asks again, the card reads "Codex is still asking. Your
earlier answer may still arrive.", and you can answer again; the same holds
after the tab was closed. The answer buttons show in every window: the first
answer wins, and Codex closes the card in the others. An answer whose command finished
while Obsidian was closed is settled by what the thread shows when it opens
again. Other requests are shown and answered in the terminal.

**The session bar** shows and changes what the thread runs with, as Codex's
own `/model` and `/permissions` do. The model picker lists the models Codex
offers, by the names Codex shows; the effort picker lists the efforts of the
thread's model; the mode picker has Codex's presets: **Ask for approval**,
**Approve for me**, **Full access** (asked first, in Codex's words) and
**Read only**. Settings no preset makes, such as an approval policy from
`config.toml`, show in words and nothing is checked. A pick changes the
thread for its next turns, in the terminal too, and shows once Codex says it
changed; a change made in the terminal shows the same way. Any window
changes them, though not while a turn runs. They work before the first
message too: the bar shows what the first turn will run with, from your
picks over Codex's own config, and the first message starts the thread with
them. The readout is the context of Codex's latest model call against the
model's window, what Codex's `/status` calls used; a click shows that call's
input, cached input and output. Codex reports usage only after a model call,
so Gjetr remembers each thread's last one while Obsidian runs: a tab closed
and opened again shows it at once. Nothing of it is written to disk, and
after Obsidian starts the readout waits for the next call.

**Typing `/`** lists the thread's skills, read from the agent's own App Server
for its folder (Codex's `skills/list`: the repository's, your own in the
Codex home, and the ones Codex bundles; turned-off skills are left out), and
three of Codex's commands, **/compact**, **/rename** and **/review**.
Ranking and the use counts are as for Claude. A skill is sent the way Codex's own composer sends
one picked with `$`: `/name rest` goes as `$name rest` with the skill beside
the text, and Codex gives the model the skill's `SKILL.md`. **/compact** and
**/review** send no text: they run Codex's own calls, and the conversation
shows what Codex makes of them, "Context compacted", or "Code review started:
…", the review and "Code review finished". `/review` alone reviews the
uncommitted changes; with words after it, it reviews what they ask. Both wait
for a running turn to end and the first message to have started the thread.
**/rename** names the thread, as Rename agent does, and never reaches the
model, even where a skill has that name.
Codex's other slash commands are its terminal's: the model and the
permissions are the session bar's. Plain Codex has no `/` list.

**Recovery.** The agent outlives Obsidian; reopening reads the thread again.

- **Terminal closed**: the App Server runs, the terminal does not. The
  native view keeps working, and **Open in terminal** starts the terminal
  again on the same thread. The agent list cannot see into the App Server
  without the terminal, so its row reads idle even while Codex waits for
  an approval; the native view shows the card.
- **App Server stopped**: "Codex's App Server has stopped. Restart it, or
  terminate the agent." **Restart** starts a new server on the same thread
  and a new terminal; Gjetr never restarts it without you. Answers and
  sends from before the restart are ended, not resent.
- **Codex updated** under a running server: the terminal does not open until
  you restart the App Server; from then on the row's menu offers **Restart**
  while the old server still runs.
- "Codex could not reopen this thread": Gjetr never starts a new thread in
  its place.
- "The terminal moved to another thread. This view shows the thread the
  agent was started with." Measured for `/new` only; `/resume` and
  sub-agents in the terminal are not detected yet.
- **Terminate agent** stops a running turn and ends the terminal and the App
  Server. The thread stays in Codex's history.

**Where.** A local herdr-core on Linux or macOS, from Obsidian on the same
machine; a Linux host over SSH from Obsidian on Linux or macOS (Codex's
`app-server proxy` carries the connection); and a phone through a relay
that carries managed Codex ([mobile.md](mobile.md)). From Windows, in WSL
or to a Mac over SSH, managed Codex is "not available from this device
yet"; plain Codex still runs there. Codex 0.172.0 or newer;
another version than the two tested starts with "not tested with this Codex
version".

## Switching runtimes

A native tab belongs to the runtime it was opened on. When you switch the
active runtime, a tab on the other one keeps what it shows, its status line
says the runtime is not connected, and its prompt box is disabled; it never
shows a pane of the newly active runtime that happens to have the same id. It
picks up again when its runtime is active once more. On a phone a session
tab keeps to the host it was opened on in the same way, and offers **Switch
to it** ([mobile.md](mobile.md#limits-to-know-about)).

## Limits

- **Local panes only, on herdr.** A remote herdr keeps the terminal view; the
  setting says so. herdr-core reads its transcripts over its connection, so
  its SSH runtimes have the view.
- **herdr-core over SSH, and on a phone:** a transcript over 64 MB cannot be
  read (hc's `file.read` limit), and a single transcript line over 8 MB is
  skipped, also by **Load earlier turns**. When
  the file is over 64 MB, or its first line is over 8 MB, nothing can be read
  and the view says so where it would say "No turns in this session yet."; the
  terminal view still follows the agent. The remote needs `sh`, `awk` and `tr`
  for its `/` list, as the session hook does.
- **A prompt to a herdr-core terminal less than 10 seconds old** may be
  refused while its screen is still settling; send it again.
- **Claude Code and managed Codex only.** Other agent kinds, plain Codex
  included, show a terminal.
- On herdr and herdr-core the card answers by reading the terminal screen
  and pressing keys (ADR-0009), and refuses when the screen is not the
  dialog the card shows: **Open in terminal** is then the way. Claude run by
  Obsidian answers on the card directly.
- **Claude run by Obsidian has no terminal view** yet, and its live text is
  not drawn as it streams: turns appear block by block, as everywhere else.
- Content blocks appear when complete, not streamed token by token.
- No diffs: an edit shows as a link to the changed note, not what changed.
