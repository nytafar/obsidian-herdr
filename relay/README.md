# gjetr-relay

`gjetr-relay` lets Gjetr on a phone reach herdr-core (`hc`) on a host. It
listens on loopback for WebSockets. For each one that completes a Noise
handshake with a paired device key, it runs one `hc connect` and passes the
bytes through unchanged, encrypted on the WebSocket. Tailscale publishes the
loopback listener on your tailnet with `tailscale serve`.

hc authenticates nobody: anyone who gets a session can run code on the host
as you. So the relay is a security boundary, and it has two gates:

- **Tailscale** (the outer gate). The listener binds `127.0.0.1` only and is
  published with `tailscale serve`, so only your tailnet can reach it. Your
  tailnet ACLs decide which nodes can. The relay never uses `tailscale funnel`.
- **Noise keys** (the inner gate). A session needs a device key that was
  paired with this relay and has not been revoked
  (`Noise_IK_25519_ChaChaPoly_SHA256`). Pairing needs a one-time invite from
  `gjetr-relay pair`, which lasts ten minutes and works once
  (`Noise_IKpsk2_25519_ChaChaPoly_SHA256`, with the invite secret as the PSK).

The relay checks no `Origin` header: the Noise handshake is the gate.

A session starts `hc connect` only when the phone's first encrypted message
arrives. That message must come within the same 10 s as the handshake. hc's
protocol has the client speak first, so a real phone always sends one at
once. IK cannot tell a replayed first handshake message from a fresh one, so
someone who replays a captured one gets an answer but cannot start hc: they
have no keys to write that first message with.

## Protocol 2: one socket for everything

A phone running Gjetr 0.12 or later offers `gjetr-relay.2` beside
`gjetr-relay.1`, and the relay picks 2. An older phone offers only 1 and is
served exactly as before. The Noise prologue names the version, so neither
side can be talked down to the other protocol after the upgrade. The wire is
specified in `spec-relay-v2.md` in the project's docs; in short:

- **One socket per device**, with a control channel and up to four pipes.
  Each pipe is one `hc connect`, its bytes untouched, started when the phone
  opens it. A pipe's end closes the pipe, not the socket.
- **A newer socket replaces the device's older one**, which is closed with
  4030, once the newer one has sent its first encrypted message. A phone that
  froze with a socket open can never lock itself out.
- **Pings.** The relay pings every socket of either protocol every 20 s and
  drops one that has not answered within 10 s, so a phone that lost its
  network stops holding hc.
- **Reads the relay does itself.** Three core calls (`terminal.list`,
  `doc.get`, `server.status`) on a connection to hc of the relay's own. The
  relay reads no files for the phone: transcripts go through hc as under
  protocol 1. (The wire has room for tails, `tail.*`, `file.read` and
  `file.list`, behind the `tail` capability; this relay never offers it.)
- **Early reads.** The phone's first handshake message may ask for those
  calls, and the answers follow the relay's reply before the phone has sent
  anything more. That message can be replayed, so it carries a counter the
  relay accepts once per device, and nothing in it has an effect beyond
  reading; the answers are encrypted to the phone's keys either way. hc still
  starts only for a phone that has proved it holds them. Gjetr 0.12 sends no
  early block.
- **Codex pipes** (capability `codex`, Linux and macOS hosts). A pipe whose
  far end is the App Server of a managed Codex agent (Gjetr's "Codex
  (managed)"), not an `hc connect`; see below.
- **Deflate**, a message at a time and only for bodies it makes smaller,
  when the phone asks for it.

### Codex pipes

`{"t": "codex.open", "pipe": n, "binding": "<binding id>", "gen": <generation>}`
asks for a pipe to the App Server socket of one managed Codex agent. The
phone names the agent by its binding id and its App Server's generation,
never by a path or a terminal. The relay then, off the socket's reader:

1. asks its own core for `terminal.list {"all": true}` and takes the
   terminals labelled `gjetr.codex = <binding>` and
   `gjetr.codex.role = server`. One on another machine (`machine/t7`) does
   not count: its socket is not here.
2. requires `gen` to be the newest generation among them, exactly one of
   them to carry it, and that one to be `live`;
3. builds the socket path itself, `<dir>/<binding>.<gen>.sock`, where `<dir>`
   is `gjetr/codex` under `$XDG_RUNTIME_DIR`, `/run/user/<uid>` (Linux) or
   `~/.cache`, as the relay's own environment says (the plugin's preflight
   picks one of these on the host), and requires the terminal's
   `gjetr.codex.sock` label to name exactly that path;
4. checks the folder is yours and nobody else can write to it, and that the
   path is a socket of yours, or a link to one: Codex 0.174.0 makes the path
   it listens on a link to a socket under `/tmp/codex-daemon-<uid>/`. One
   link is followed, to an absolute path that is a socket, not another link,
   in a folder of yours that nobody else can write to;
5. dials that socket, with a 5 s limit, and answers `pipe.opened`.

From there the pipe carries the socket's bytes both ways untouched: the
phone speaks the WebSocket upgrade and the JSON-RPC itself, as it would
through `codex app-server proxy`. A refusal is `pipe.closed` with code 4013
and a `kind`: `bad_target` (the binding or generation is malformed),
`not_found`, `remote`, `stale` (another generation is newest, or the App
Server has ended), `not_managed` (the labels or the socket break a rule
above), `unavailable` (the relay could not ask its core), `unreachable` (the
socket is missing or does not answer). The App Server closing the connection
or not reading it for 2 s closes the pipe with 4012. A Codex pipe counts
toward the socket's four pipes, `pipe.close` and revoking end it as they end
any pipe, and its bytes are never logged; the binding and generation are.

## Install

```sh
curl -fsSL https://raw.githubusercontent.com/nytafar/obsidian-herdr/main/relay/install.sh | sh
```

On Windows, in PowerShell:

```powershell
irm https://raw.githubusercontent.com/nytafar/obsidian-herdr/main/relay/install.ps1 | iex
```

The script finds the newest `relay-v*` release on GitHub, downloads the binary
for your OS (Linux, macOS or Windows) and CPU (amd64 or arm64) together with
`checksums.txt`, and checks the SHA-256. It installs to
`~/.local/bin/gjetr-relay` (on Windows `%USERPROFILE%\.local\bin\gjetr-relay.exe`)
and needs no sudo or administrator rights. Neither script changes your PATH;
each says when that folder is not on it. `GJETR_RELAY_VERSION=1.0.0` (in PowerShell
`$env:GJETR_RELAY_VERSION = '1.0.0'`) pins a version. Run the script again to
upgrade, then run `gjetr-relay service install` to restart the service on
the new binary. Windows will not overwrite a running program, but it lets one
be renamed: `install.ps1` moves a running relay's binary aside to
`gjetr-relay.exe.old`, and `service install` deletes that once the old relay
has stopped.
Until then `status` reports the running daemon's version as
`daemon_version` beside the binary's `version`, and `doctor` fails its
`daemon_version` check.

Relay releases are pre-releases and are never marked "latest". The repository's
latest release is the Obsidian plugin's, and Obsidian and BRAT read it. Each
release carries build provenance:
`gh attestation verify gjetr-relay-linux-amd64 -R nytafar/obsidian-herdr`.

From source (Go 1.27): `cd relay && CGO_ENABLED=0 go build -o ~/.local/bin/gjetr-relay ./cmd/gjetr-relay`
(on Windows, `-o $HOME\.local\bin\gjetr-relay.exe`). Windows binaries come
with relay 1.0.0 and later.

## Set up

Gjetr's desktop setup flow runs these commands over SSH. Done by hand:

```sh
gjetr-relay service install     # systemd user unit (Linux), LaunchAgent (macOS) or logon task (Windows), enabled and started
gjetr-relay tailscale setup     # tailscale serve --bg --https=<port> http://127.0.0.1:<port>
gjetr-relay pair --name Pixel --wait
gjetr-relay doctor              # every check, each failure with its fix
```

On Linux, without lingering the relay stops at logout and does not start at
boot. `doctor` warns about this; the fix is `sudo loginctl enable-linger $USER`.
`tailscale setup` needs HTTPS certificates enabled on the tailnet (once per
tailnet, in the admin console). On Linux it also needs you to be the
tailscale operator (`sudo tailscale set --operator=$USER`). It prints these
fixes but never runs them. It never runs `tailscale serve reset`, which would
remove every other service on the host. `tailscale remove` runs
`tailscale serve --https=<port> off`, and only when that port serves this relay.

What is published is the port the running daemon listens on (`serve --port`
wins over the config), on `https_port`, or that same port when the config
sets none. When that HTTPS port already serves something else, `tailscale
setup` stops and suggests `--https <next port>`. A publication made that way
is found afterwards: without `--https`, `status`, `pair`, `doctor` and
`tailscale status|remove` take any HTTPS port that serves this relay's
listener as its publication. To keep the choice in the config, set
`https_port`.

On macOS, `service install` writes the LaunchAgent
`~/Library/LaunchAgents/com.github.nytafar.gjetr-relay.plist`. launchd starts
it when you log in and restarts it if it fails. Its PATH has no `~/.local/bin`,
but the relay looks for `hc` there by itself. The `tailscale` command does not
have to be on your PATH: the relay uses the one inside
`/Applications/Tailscale.app`. With the standalone Tailscale app from
tailscale.com, `tailscale setup` needs no sudo and no operator setting. The
Mac App Store build and the open-source `tailscaled` have not been tried.
`install.sh` downloads with `curl`, which sets no quarantine flag, so
Gatekeeper does not stop the binary.

### On Windows

Windows 10 and 11, with herdr-core installed natively (its `install.ps1`); no
WSL is involved.

- **The service** is a Task Scheduler task, `\gjetr-relay`, that starts at
  your logon and runs as you, unelevated, for as long as you are logged on:
  the counterpart of macOS's LaunchAgent. `service install` registers it for
  your account (no administrator rights), starts it at once, and restarts it
  after an update, stopping the running relay over its control socket first
  (`schtasks /End` would end only the task's own process and leave the relay
  running). A relay that is killed is not started again until your next logon
  or `service install`: Task Scheduler sees the task end cleanly. It runs the
  relay through `conhost.exe --headless`, the mode Windows' own
  pseudo-consoles use, so no console window opens. Its log
  is `%LOCALAPPDATA%\gjetr-relay\gjetr-relay.log` (moved to `.1` past 10 MB). Without a logon, as after a reboot before you
  sign in, the relay is not running.
- **Over SSH**, Windows' OpenSSH gives you an elevated session if you are an
  administrator. The task still runs unelevated, and `service install` from
  that session registers and starts it the same way; the task gives you full
  control of it, so a later `service install` from Obsidian, unelevated, can
  still replace it. Run the relay by hand
  with `gjetr-relay serve` only for a test: a relay started elevated starts
  hc elevated too.
- **hc** is found on the PATH, then in herdr-core's install folder
  `%LOCALAPPDATA%\Programs\herdr-core`, then in `~\.local\bin`, as
  `hc.exe` or `herdr-core.exe`. When no core runs, the first phone session's
  `hc connect` starts one; hc starts it to leave the session's job (below),
  so it keeps running after the session, as on Linux and macOS.
- **Tailscale**: the relay uses `tailscale` from the PATH, or
  `C:\Program Files\Tailscale\tailscale.exe`. Windows has no operator
  setting, so the relay checks none; if `serve` is refused, it says so.
- **Gjetr's checklist** runs on a Windows host from Obsidian on that machine,
  with the host as a local herdr-core runtime: it offers `install.ps1` in a
  PowerShell window. Over SSH the checklist expects a Linux or macOS host,
  as the plugin's other remote scripts do; for a Windows host reached over
  SSH, run the commands above there.

## CLI

Every command takes `--json`. With it, the command prints one JSON object on
stdout and exits 0. On failure it exits non-zero and prints
`{"error":{"code","message"}}`. `pair --wait` prints NDJSON, one line per event.

| Command | What it does |
|---|---|
| `serve [--port N] [--home <dir>] [--log <file>]` | Runs the daemon (the service runs this). `--home` is `$GJETR_RELAY_HOME` as a flag and `--log` appends the log to a file, both for the Windows task, which sets no environment and has no console |
| `status` | Whether the daemon runs, its version and port, hc, Tailscale, device and session counts |
| `pair --name <device> [--runtime <id>] [--host-label <l>] [--url <wss url>] [--vault-path <dir>] [--space <name>] [--wait [--watch-stdin]]` | Makes an invite and prints the `obsidian://gjetr-pair?…` link. `--vault-path` and `--space` go into the link, so a phone without the vault's synced settings knows where the vault is on this host and which space is its own. `--wait` blocks until a device pairs or the invite expires; stopping it (Ctrl-C) cancels the invite. `--watch-stdin` also stops it, with the `cancelled` error, when stdin closes: Gjetr passes it over `ssh -T`, where cancelling on the desktop reaches the command only as the end of its stdin. New in 1.0.0-beta.3 |
| `devices` | Lists devices, revoked ones included |
| `revoke <id>` | Revokes a device; its live sessions close with 4002 at once |
| `service install\|uninstall\|status` | The per-user service |
| `tailscale status\|setup\|remove [--https N]` | The Tailscale route |
| `doctor` | All of the above as one checklist |
| `version` | Version and protocols |

`GET /status` on the listener returns
`{"relay":"gjetr-relay","version":…,"protocols":[1,2]}` and no device or host
names, because anyone on the tailnet can read it.

## Files

Everything lives in `~/.config/gjetr-relay/`, on macOS too, and on Windows
in `%USERPROFILE%\.config\gjetr-relay\`, or in `$GJETR_RELAY_HOME` when that
is set:

- `relay.key` holds the relay's X25519 private key (32 bytes, mode 0600),
  made on the first `serve`. On Windows, where mode bits mean nothing, the
  key file and the folder the relay makes get a DACL of their own instead:
  you and SYSTEM, nothing inherited. `serve` makes a key that others can read
  private again, or refuses to start; `doctor` checks it. On Windows "others"
  is anyone but you, SYSTEM and the Administrators group, as root is not kept
  out by 0600 either. **If you lose it, you have to pair every device
  again**: phones know the relay by its public key, and the relay never
  replaces a key file it cannot read.
- `devices.json` lists each device's id, name, public key, paired-at,
  last-seen, revoked-at and the counter of its last accepted early block. Revoked devices stay on the list, so you can see
  why a phone was refused. The daemon reads the file before every handshake.
- `config.toml` is optional:

  ```toml
  port = 18765                 # loopback listener
  https_port = 18765           # tailscale serve port; defaults to port
  hc_path = "/path/to/hc"      # otherwise PATH, ~/.local/bin/hc, ~/.local/bin/herdr-core
  max_sessions = 8             # sockets of either protocol
  max_sessions_per_device = 4  # protocol 1; protocol 2 has one socket per device
  # Protocol 2:
  compression = true           # deflate bodies for phones that ask
  early = true                 # run the reads a first handshake message asks for
  codex = true                 # open Codex pipes to managed Codex App Servers
  ```

Invites live only in the running daemon's memory, so restarting the daemon
drops them. The CLI reaches the daemon over a control socket, mode 0600, that
answers only your own uid. On Linux the socket is
`$XDG_RUNTIME_DIR/gjetr-relay.sock`; on macOS, or with `GJETR_RELAY_HOME`, it
is `control.sock` in the config directory.

On Windows the control socket is the named pipe
`\\.\pipe\gjetr-relay-<your SID>` (with a suffix for a `GJETR_RELAY_HOME`).
Pipe names are one namespace for every user of the machine, so both ends
check each other:

- the pipe is yours: you own it and its DACL lets only you open it, nothing
  inherited; remote clients are refused;
- the daemon creates it as the name's first instance, so if anyone made a
  pipe of that name first, the daemon refuses to start;
- the daemon reads the client's request, then identifies the client (it
  impersonates it at identification level, which lets it read who the client
  is and nothing more) and refuses another user;
- the CLI refuses a pipe that another user owns before it sends anything.

On Windows, `service install` stops a running daemon with the control
socket's `stop`, which closes its sessions with 4020 as SIGTERM does on
Linux and macOS.

Logs go to stderr (journald, or `~/Library/Logs/gjetr-relay.log` on macOS;
on Windows the service's `--log`, `%LOCALAPPDATA%\gjetr-relay\gjetr-relay.log`).
They record connects, handshake results by device id, session start and end,
and revokes. They never record what passes through a session.

## Close codes

| Code | Meaning |
|---|---|
| 1000 | Normal end; also after a successful pairing |
| 4001 | Unknown device, or the handshake failed |
| 4002 | Device revoked |
| 4003 | Invite expired, used or unknown |
| 4010 | `hc connect` exited |
| 4011 | hc not found or failed to start |
| 4020 | Relay shutting down |
| 4029 | Too many sessions (8 in all, 4 per device) |
| 4030 | Replaced by a newer socket of the same device (protocol 2) |
| 4400 | Protocol error (an empty or text message, a message that does not decrypt, a handshake that did not finish within 10 s) |
| 1011 | The relay could not read its device list |

A request that offers neither `gjetr-relay.2` nor `gjetr-relay.1` fails the
WebSocket upgrade with HTTP 400.

Under protocol 2 a pipe has an end of its own, `pipe.closed` with one of
these codes (1000, 4010, 4011, or 4029 for a pipe past the four; for a Codex
pipe 4012, the App Server closed the connection, or 4013, refused, with a
`kind`), and the socket stays open.

## Residual risk

On the phone, Gjetr keeps the relay's address and public key, the device's
key pair and its device id in Obsidian's local storage. Any plugin in that
vault on that phone can read that storage, so any plugin there could copy the
device key and open sessions as that phone. WebCrypto's non-extractable keys
would prevent this, but X25519 support in WebCrypto varies across the Android
and iOS WebViews, so v1 accepts the risk. If you suspect a phone's key has
leaked, revoke the device (`gjetr-relay revoke <id>`) and pair again.

When a session ends, its `hc connect` ends too: on Linux and macOS its stdin
closes, then its process group gets SIGTERM after 2 s and SIGKILL after 5 s.
On Windows hc starts in a job object of its own, so whatever it starts is in
the job: stdin closes, and after 5 s the whole job is ended; when hc exits,
anything it left in the job is ended with it. A process that leaves the job
on purpose, as hc's core does when hc starts one, keeps running. Windows has
no SIGTERM to send a program without a console of the relay's.

A Codex pipe gives a paired phone the bytes of one App Server socket that
the relay found on its own core and checked itself. That is less than the
phone could already do through hc, which runs any command as you, but it is
a second way in: the path is never taken from the phone, the label only
picks among the folders the relay derives, and the socket must be yours in a
folder only you can write to. `codex = false` turns it off.

Revoking cuts the device's connections, not what it started. Terminals and
agents a device ran through hc keep running in the hc server; end them with
`hc` if the device is lost.

Handshakes in flight are capped per source (8) and in all (64), and failed
handshakes slow down only the source that failed. Behind `tailscale serve`
the source is the tailnet node, from the `X-Forwarded-For` header serve
sets. A local user connecting straight to the loopback listener can name any
source, but is on the host already.

## Development

```sh
cd relay
go vet ./... && go test ./...
```

The tests run the daemon on ephemeral loopback ports with a temporary config
directory, and use a fake `hc` (`internal/fakehc`, the test binary run under
another name, on every OS: one that echoes, one that exits, one that prints a
69 KB reply, one that ignores SIGTERM, one that leaves a child behind). Fakes
also stand in for `tailscale`, `systemctl`, `loginctl`, `launchctl` and
`schtasks`: the tests check the generated unit, plist and task text and the
exact command lines without running any of these. CI runs them on Linux,
macOS and Windows; on Windows, `GJETR_RELAY_TASK_TEST=1` also registers the
real `gjetr-relay` task, so set it only on a machine you can spare.
`install.ps1`'s tests run under Windows PowerShell, or `pwsh` elsewhere. `internal/client` is a Go client that runs both handshakes as the
phone does. `TestLiveHC` in `cmd/gjetr-relay` runs against a live relay and
the real `hc` only when its environment variables are set.
