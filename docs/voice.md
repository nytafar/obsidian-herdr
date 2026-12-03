# Voice

Gjetr can write what you say and read an agent's answers aloud, on desktop and
on your phone. You choose which service does it. Until you set one up, there
is no mic and nothing is recorded.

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

Everything is in **Settings → Gjetr → Voice**. A *provider* is a service, with
its address and key. A *profile* is one way to use it: a provider, a model and
a language. You enter the provider once and make as many profiles as you like.

1. Under **Providers**, press **Add**. Choose the **API shape**, and fill in the
   **Base URL** and **API key** from the table below.
2. Under **Voice input**, press **Add**. Choose the provider, type the model,
   and set the language (`en`, `no`).
3. The first profile you add becomes the active one. Change it under **Voice
   profile on this device**; each device has its own.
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
| Claude Code | Claude Code | leave empty | leave empty |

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

**It needs, on the machine your agents run on:**

- Linux with PipeWire, its `pactl` command, and a sound card
- Claude Code, signed in with a claude.ai account
- that machine as a connected herdr-core runtime in Gjetr

macOS and Windows machines cannot do this yet. Your phone can be any phone,
paired through [the relay](mobile.md), which needs no change.

**To set it up**, add a provider with the API shape **Claude Code**, then a
profile on it with your language. If you have never opened Claude in your
vault's folder, do that once and answer whether you trust it: Gjetr does not
answer that for you.

**How it works.** Each recording has a separate Claude in a hidden
terminal named `gjetr-dictation-…`. It listens to a virtual microphone that only
Gjetr writes to, so your real microphone settings are not touched. Gjetr takes
the text before it is sent to a model. One is kept ready for the next recording and ends
after 10 minutes without use.

**Good to know**

- Set a language on the profile. Without one, Claude expects English.
- The profile's language does not change the language your agents answer in.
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
| No mic | Choose a profile under **Voice profile on this device**. One marked "not available" says why in the list. |
| The mic is grey | A recording runs or waits somewhere else in Obsidian. Finish or discard it. |
| It says to check the key | Set the provider's key on this device. |
| "Claude voice needs a connected herdr-core runtime." | Switch to your herdr-core runtime, or wait until it has connected. |
| "Claude voice needs Linux with PipeWire …" | The machine your agents run on must be Linux with PipeWire and `pactl`. |
| "Claude asks whether to trust …" | Open Claude in that folder once and answer. |
| "Claude voice does not know the vault's folder …" | On the phone, set **Vault folder on the host** in Gjetr's connection settings. |
| "Claude did not start recording." | Run `/voice` in Claude Code on that machine and see what it says. |

## Where your voice goes

The microphone is on only while you record. The recording goes to the profile's
provider, and to its fallbacks if it fails; with Claude Code, to Anthropic
through your own Claude sign-in. Text read aloud goes to the read-aloud
provider. Gjetr itself stores no audio after the text has landed.

Every setting, and the details of each protocol, are in
[settings.md](settings.md#voice). How the mic behaves in the prompt box and in
notes is in [native-view.md](native-view.md#voice-input).
