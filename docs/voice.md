# Voice

Gjetr can write what you say and read an agent's answers aloud, on desktop and
on your phone. Where Claude Code can dictate, the mic is simply there and uses it.
You can choose another service instead.

- [What you can do](#what-you-can-do)
- [Set it up](#set-it-up)
- [Which service](#which-service)
- [Claude Code's own dictation](#claude-codes-own-dictation)
- [Read aloud](#read-aloud)
- [On your phone](#on-your-phone)
- [When something is wrong](#when-something-is-wrong)
- [Where your voice goes](#where-your-voice-goes)

## What you can do

| Where | How to start | Where the text goes |
|---|---|---|
| The native view's prompt box | The mic beside Send | Into the box, after what you had written. **Send** while recording stops and sends. |
| A note, in editing view | The mic in the note's header | At the cursor, over the selection, or at the end of the note |
| A terminal tab | The mic in the tab's header; beside the keys on a phone | Pasted into the program's input when you stop. You press Enter yourself. |
| An agent's answer | The play button under it | Read aloud, with the sentence marked as it is read |

Press the mic again, or **Stop** in the bar, when you are done. **Cancel**
throws the recording away. If something fails, the recording is kept and the
bar offers **Retry**.

The command **Start or stop dictation** does the same as the mic. Give it a
hotkey on desktop, or add it to the mobile toolbar on a phone. To switch
profile, right-click the mic, or long-press it on a touch screen.

## Set it up

**With Claude, there is nothing to set up**, as long as
[your machine can do it](#claude-codes-own-dictation). Check **Language for
Claude** in **Settings → Gjetr → Voice**, and press the mic.

For another service, everything is in **Settings → Gjetr → Voice**. A *provider* is a service, with
its address and key. A *profile* is one way to use it: a provider, a model and
a language. You enter the provider once and make as many profiles as you like.

1. Under **Providers**, press **Add**. Choose the **API shape**, and fill in the
   **Base URL** and **API key** from the table below.
2. Under **Voice input**, press **Add**. Choose the provider, type the model,
   and set the language (`en`, `no`).
3. Choose it under **Voice profile on this device**; each device has its own.
4. Press **Test** beside **Test microphone**. It records four seconds and shows
   what was heard.

Keys are kept in Obsidian's secret storage and never synced, so each device
needs the key once.

## Which service

| Service | API shape | Base URL | A model to start with |
|---|---|---|---|
| OpenAI | OpenAI-compatible | `https://api.openai.com/v1` | `gpt-4o-mini-transcribe` |
| Opper | OpenAI-compatible | `https://api.opper.ai/v3/compat` | `mistral/voxtral-mini-transcribe-realtime-3-0`, with **Opper realtime** |
| ElevenLabs | ElevenLabs | leave empty | `scribe_v2` |
| A server of your own (Speaches, Parakeet, faster-whisper) | OpenAI-compatible | its address, ending in `/v1` | the one it serves |

**To see the words as you speak**, set **Live transcription** on the profile.
**Cut at pauses** works with any OpenAI-compatible service. The realtime
choices are faster and need a service and a model made for it. Claude Code is
always live.

**If a service sleeps or fails**, add **Fallbacks** to the profile. The
recording goes to the first one that is ready. A fallback must take a whole
recording, so realtime and Claude Code profiles cannot be one. They can have
fallbacks themselves.

## Claude Code's own dictation

Claude Code can dictate in its terminal (`/voice`). Gjetr can use the same
dictation everywhere: in the prompt box, in notes and in any agent's terminal,
also from your phone. It needs no key, and no model is called.

It is used by itself, on every device, until you choose another profile or turn
voice input off.

**It needs a machine with:**

- Linux with PipeWire, its `pactl` command, and a sound card, or Windows
  with a virtual audio cable (see below)
- Claude Code, signed in with a claude.ai account
- herdr-core (`hc`)

On desktop, that is the machine Obsidian runs on, whatever runtime you are
connected to. If it cannot, and on a phone, it is the machine of the connected
herdr-core runtime. Gjetr asks the machine once when it connects. macOS machines
cannot do this yet. Your phone can be any phone, paired through
[the relay](mobile.md).

**On Windows** Claude Code only records from the default microphone, so the
take reaches it through a virtual audio cable: Gjetr plays your recording into
the cable, and Gjetr's dictating Claude is the only program Gjetr sends to it.
Your own Claude Code, and every other program, keep your real microphone. This is the way to
dictate from your phone, or from Obsidian on another machine, to a Windows
machine. Set it up once, on the Windows machine:

1. Install [VB-CABLE](https://vb-audio.com/Cable/) (free, donationware) and
   restart Windows if it asks. Its installer may make the cable your default
   microphone and speakers: set your own back under **Settings → System →
   Sound**. Gjetr does not need the cable to be the default.
2. Claude Code must be its native install (`claude.exe`), signed in with a
   claude.ai account.

If Steam has streamed a game on that machine, its "Steam Streaming
Microphone" works as a cable too, and nothing needs installing.

The first recording takes a few seconds more: Gjetr puts a small helper in
`%LOCALAPPDATA%\Gjetr\dictation`, links `claude.exe` there, and asks Windows
to give that link the cable as its microphone. Windows remembers this for that
program, as it does for a device you choose per app under
**Settings → System → Sound → Volume mixer**. If you reset the devices there,
the next recording sets it again.

Without a cable, Claude voice still works in Obsidian on the Windows machine
itself: Claude records that machine's microphone, and Gjetr starts and stops
it. Wait until the bar stops saying "Wait, Claude is not listening yet" before
you speak; what you say before that is not heard, and a take cannot be sent
again.

If you have never opened Claude in your vault's folder, do that once and answer
whether you trust it: Gjetr does not answer that for you.

**How it works.** Each recording has a separate Claude in a hidden
terminal named `gjetr-dictation-…`. It listens to a virtual microphone that only
Gjetr writes to (a PipeWire source on Linux, the cable on Windows), so your
real microphone settings are not touched. Before any of your recording is sent,
Gjetr checks that this Claude records from Gjetr, and stops it if not. Gjetr takes
the text before it is sent to a model. One is kept ready for the next recording and ends
after 10 minutes without use.

**Good to know**

- Choose what you speak under **Language for Claude**. Each device has its own;
  it starts as the language Obsidian's system uses.
- It does not change the language your agents answer in.
- It relies on how Claude Code works today, and an update may break it. Add a
  fallback if you depend on it.

## Read aloud

1. Add a provider that has speech: OpenAI, Opper, ElevenLabs, or a server of
   your own such as Kokoro-FastAPI.
2. Under **Read aloud**, press **Add**. Choose the provider, a model and a voice.
3. Press **Test** beside **Test read aloud**.

A play button now sits under each agent's answer. It reads the answer itself,
not the tool calls, code blocks or tables. ElevenLabs marks each word exactly;
with the others the marked word is an estimate. **Stop reading aloud** stops it
from anywhere.

## On your phone

Providers and profiles from the desktop follow if your vault sync carries
Gjetr's settings. Press **Set key** on the provider once on the phone.

- Obsidian cannot record in the background. If you leave it, the recording
  stops and waits, and the bar offers to transcribe it when you return.
- A provider on `localhost` is reached on the paired machine instead. The
  server must listen on its Tailscale address.

## When something is wrong

| What you see | What to do |
|---|---|
| No mic | Open **Settings → Gjetr → Voice**. **Language for Claude** says why Claude cannot be used, and you can choose another profile. |
| The mic is grey | A recording runs or waits somewhere else in Obsidian. Finish or discard it. |
| It says to check the key | Set the provider's key on this device. |
| "Claude voice needs a connected herdr-core runtime." | This machine cannot dictate by itself. Switch to your herdr-core runtime, or wait until it has connected. |
| "Claude voice needs Linux with PipeWire …" | The machine your agents run on must be Linux with PipeWire and `pactl`. |
| "Claude voice from another device to Windows needs a virtual audio cable …" | Install VB-CABLE on the Windows machine, as above. |
| "… needs Claude Code's native install (claude.exe) …" | Install Claude Code on the Windows machine with its native installer. |
| "Claude voice could not start on that machine: …" | The rest of the message says what the Windows machine found in the way, such as a muted cable. |
| "Claude does not record from Gjetr on that machine …" | Windows did not give Gjetr's Claude the cable. Try again: the next recording sets it once more. |
| "Claude asks whether to trust …" | Open Claude in that folder once and answer. |
| "Claude voice does not know the vault's folder …" | On the phone, set **Vault folder on the host** in Gjetr's connection settings. |
| "Claude did not start recording." | Run `/voice` in Claude Code on that machine and see what it says. |

## Where your voice goes

The microphone is on only while you record. The recording goes to the profile's
provider, and to its fallbacks if it fails; with Claude, the default, to
Anthropic through your own Claude sign-in. Text read aloud goes to the read-aloud
provider. Gjetr itself stores no audio after the text has landed.

Every setting, and the details of each protocol, are in
[settings.md](settings.md#voice). How the mic behaves in the prompt box and in
notes is in [native-view.md](native-view.md#voice-input).
