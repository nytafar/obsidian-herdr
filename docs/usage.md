# Using Gjetr (Herdr for Obsidian)

The day-to-day: the agent list, terminals, the native view, starting agents
and notifications. Where something works on one runtime only, it says so;
[runtimes.md](runtimes.md) has the full picture per runtime. This page is
about the desktop; [mobile.md](mobile.md) covers Obsidian on a phone.

## The agent list

It opens in the left sidebar when you turn the plugin on, and **Gjetr: Show
agents** opens it again after you close it; it stays wherever you drag it. Only agents are listed: plain shells stay out.

Each row is one agent: a kind icon coloured by status (orange blocked, green
done, blue working, faint idle), the agent's name, its current task from the
terminal title, a prompt-cache countdown while one is running, and its folder.

The toolbar at the top of the list switches runtime, sets sort (herdr's own
priority order, or alphabetical) and grouping (herdr tab, working directory,
or none), opens quick settings, and ends with the **+**. While a herdr-core
runtime on this machine or over SSH is active, a phone icon beside the
runtime switch opens **Phone access**, the checklist that sets up the relay
and pairs a phone ([mobile.md](mobile.md#setting-it-up)).

Clicking a row opens the agent. On herdr, the button that appears on hover
jumps to the pane in the herdr TUI, and a setting swaps the two.

### Agent names

On herdr-core and Claude run by Obsidian an agent shows the best name it
has, the same in the list, on the phone, in the native view and on the
terminal tab:

1. the name you gave its tab in the Herdr app, when the agent is alone in
   that tab;
2. else the session's own name: what Claude or Codex named the
   conversation, or what you named it;
3. else the name it started with, from **Agent name pattern** (the folder
   and a number).

**Rename agent** (row menu, the native view's tab menu, the terminal tab's
menu) names the session itself, so the name also shows in Claude's and
Codex's own session lists and when the session is resumed, and in the Herdr
app wherever the agent's own screen titles its terminal. It never sends the model a message: managed Codex names its thread, a Claude
that Gjetr runs gets `/rename`, and a Claude or Codex in its own terminal
gets `/rename` typed only while it is idle and its input is empty. If the
agent is working, wait for the turn to end; if there is text in its input,
the notice tells you to run `/rename <name>` in the terminal yourself.
Gjetr does not name Herdr tabs.

A Claude Code (controlled) agent in the native view has no screen of its
own to title: the Herdr app shows its name once you open it as a TUI. A new
session after `/clear` starts without a name, and a `/rename` you type in an
agent's own terminal shows in Gjetr too.

## Terminals

A terminal tab attaches to the agent's pane in one of two modes, switchable
with the eye button, or on herdr-core with **Observe only** in the tab's menu:

- **Control** (default): you type, you scroll, and the pane follows the
  Obsidian tab's size while the tab is visible. herdr allows one controller
  per pane, so attaching takes over. A control tab left hidden for thirty
  seconds hands control back and takes it again when you return.
- **Observe**: read-only, never resizes, any number of watchers.

Shift+Enter inserts a line break in the agent's composer instead of
submitting. Scrolling moves the pane's own scrollback, so what you see is
what the TUI sees. Text selection works as usual; mouse clicks are not
forwarded to the agent yet.

By default a terminal opens beside the note when the note lies in the
agent's folder, otherwise as a tab; **Terminal placement** and **Terminal
tab** change that, including a mode that reuses one tab for whichever agent
you pick. Colours follow Obsidian or one of eight built-in palettes. Two
terminal engines are available; see [settings.md](settings.md) for when to
switch.

## The native view

For Claude Code, a tab can show the session as Markdown instead: the prose
reads like a note, each turn's tool calls collapse into one line, "Updated
[[note]]" links to what the agent changed, and the prompt box under the
transcript sends or queues your next prompt. When the agent stops to ask
something, a card names the block and offers to open the terminal. The
header button on the tab switches between terminal and native view, and
**Default view** in settings sets which one a new tab opens in. See
[native-view.md](native-view.md).

## Dictation

With a voice profile set up (settings, **Voice**), a mic in the native
view's prompt box, in each note's header and in terminal tabs turns speech
into text. The **Start or stop dictation** command does the same from a hotkey
you assign, or from the mobile toolbar on a phone. Setting it up is in the
[voice guide](voice.md).

## Starting agents

- **The +** in the agent list's toolbar: a left click starts the runtime's
  default agent at the vault root; a right click lists the agent CLIs
  installed on the runtime's machine, plus your own entries. See
  [runtimes.md](runtimes.md#starting-agents-the--button-and-the-agent-catalog).
- **Folders**: hover a folder in the file explorer for the herdr button, or
  right-click it for **Start agent here**. Either starts the default agent
  in that folder, named from the pattern in settings.
- **The command palette** has the same actions for the active note's folder.

On herdr, a second agent in the same folder splits that folder's herdr tab
rather than opening another, up to a cap; turn **Share a herdr tab** off to
give every agent its own tab. On herdr-core, agents land in the vault's
Herdr UI space.

## Notifications

Only two transitions interrupt you: an agent becoming **blocked** (it wants
you) and becoming **done**. Each can raise an in-app notice and, while
Obsidian is unfocused, a system notification. A pane whose terminal you have
open never notifies.

What marks an agent seen depends on the runtime: on herdr, focusing its pane
in herdr; on herdr-core, looking at it in a terminal tab here, which every
herdr client shares.

## When something is off

**Settings → Gjetr** opens on a line naming the active runtime and whether
it is connected; click it for that runtime's page, whose Status group says
which binary was found, which socket or connection answers, the server
version, and which workspace or space matched your vault. What the
runtime's setup still lacks is under Problems on the same page;
[troubleshooting.md](troubleshooting.md) explains the messages.
