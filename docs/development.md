# Development

```bash
npm install
npm run dev      # watch build to main.js
npm run build    # type-check + production build
npm test         # vitest, no herdr and no network
npx eslint src tests
```

## Installing into a vault

```bash
npm run install-dev -- /path/to/vault
```

This symlinks **only** `main.js`, `manifest.json` and `styles.css` into
`<vault>/.obsidian/plugins/gjetr/` and drops a `.hotreload` marker for the
[Hot-Reload](https://github.com/pjeby/hot-reload) plugin.

Never symlink the repository itself into the plugins folder. Obsidian enumerates
every file under it at startup, and the repo carries `node_modules` and `.git`,
tens of thousands of files, which hangs the vault on "Loading vault…".

## The embedded ghostty WebAssembly

We ship one file, so `ghostty-vt.wasm` has to live inside `main.js`. ghostty-web
0.4.0 already arranges that: it inlines the 423 045 byte module as a single
`data:application/wasm;base64,…` literal in its own dist bundle, and
`Ghostty.load()` with no argument always takes that path. Base64 costs 564 060
bytes of the bundle.

`esbuild.config.mjs` shrinks that at build time. An `onLoad` transform, scoped to
ghostty-web's dist file, rewrites the one data URL literal into a call returning
a `blob:` URL built from Brotli-decompressed bytes, and prepends a small decode
shim that calls `zlib.brotliDecompressSync`. Everything around the literal —
ghostty-web's `new URL(…, self.location)` and the `loadFromPath(href)` after it —
works unchanged, because a blob URL is fetchable in the renderer, so nothing in
`src/` knows about any of this. Brotli q11 then base64 costs 131 824 bytes:
`main.js` went from 1 076 177 to 644 292. Decompression happens once, on the
first `Ghostty.load()`, not per frame.

Compression is deterministic (q11, size hint) and memoised, so watch rebuilds do
not pay for it. If ghostty-web ever stops inlining exactly one data URL the
build **fails**, rather than quietly emitting an unpatched bundle — the version
is pinned, but a bump could move the literal. `tests/bundle.test.ts` builds into
a temp directory and checks the round trip against
`node_modules/ghostty-web/dist/ghostty-vt.wasm`; the release workflow greps
`main.js` for the shim's `herdr:wasm-brotli` marker and for the absence of plain
base64 wasm. The same test also pins `main.js`'s total size: `MAIN_JS_BASELINE_BYTES`
records the 644 292 bytes we shipped right after #63, and `MAIN_JS_CEILING_BYTES`
is about 15% above that; the test fails if the built bundle exceeds the ceiling
so a size regression shows up in diff review rather than only as a red test
(issue #64). A deliberate size change updates both constants in the same commit.

## Tests and smoke recipes

`tests/README.md` lists what is unit tested and the manual recipes for the parts
that need a canvas or a live herdr: the renderers, the terminal view, shift+enter,
a runtime over SSH. The Obsidian CLI (`obsidian plugin:reload id=gjetr`,
`obsidian dev:errors`, `obsidian eval code=…`) is the quickest way to check a
build in a running vault.

## Screenshots

The seven screenshots in `images/` (the README's and `docs/mobile.md`'s) are
taken by `npm run screenshots`, on Linux with herdr-core (`hc`), Claude Code,
Obsidian's `app.asar` with a system Electron, Go and ImageMagick. Build first
(`npm run build`): the run installs this checkout's `main.js`. A run takes about
five minutes, most of it the agents' own work, and uses Claude: two Opus and
five Sonnet sessions, each a short task.

It shows **tindved**, a made-up vault for an off-grid permaculture outpost:
efforts, a registry of plants, sensors and structures, ethnobotany and
biomimicry notes, weekly sensor digests, and four skills of its own in
`.claude/skills/`. The vault lives outside the repo, in the vault docs root
(`docs/agents/domain.md`) under `demo-vault/`; `--vault <dir>` points the run
elsewhere. Its theme and Obsidian settings are its `.obsidian/`.

What the run does:

1. Copies the vault to `~/tindved` (which must not exist) and installs the
   plugin with a herdr-core runtime named "Field station", so no host name shows.
2. Builds `relay/` and starts that relay on loopback port 18793, with its own
   folder; the phone pairs with it.
3. Adds a `tindved` space to herdr-core's `herdr-app` document and starts the
   agents in `scripts/screenshots/scenario.mjs` in it, one tab per group, each
   Claude Code in a vault folder, free to read, run and edit there (the vault
   is a copy), with no status line. Claude asks once per folder whether to
   trust it; the run answers yes, and Claude remembers that for later runs.
   It waits until each is done, idle, or blocked on its question; the
   working one is given more work before each shot that shows the list.
4. Starts Obsidian headless on that vault (CDP port 9347) and takes the shots in
   `scripts/screenshots/shots.mjs`: desktop at 1920×1080, then Obsidian's phone
   layout (`app.emulateMobile`) at 412×915 CSS px and scale 2.625, cropped to
   1080×2400. Each shot types into a prompt box and leaves its menu open: the
   `/` skill menu, an `@` file mention, the question card's own answer.
5. Removes everything it made: the terminals it started (by address, and only
   while they still have its names), its space, the relay, the vault copy,
   Obsidian's profile in `/tmp/gjetr-screens`, and the Claude transcripts of
   the vault's folders. A run that is interrupted cleans up too.

Options: `--theme "<name>"` shows another community theme, taken from the
vault's `.obsidian/themes/` or else `~/hvelv/.obsidian/themes/` (`--themes <dir>`
for another folder), and `--light` its light variant; with `--shots` on a kept
run they change the look without new agents. `--only <regex>` takes some shots; `--keep` leaves everything running,
then `--shots [--only …]` retakes on it and `--cleanup` removes it. A failed shot
saves what the window showed as `/tmp/gjetr-screens-failed/<shot>.png`. The agent names are an exception to the `oh-test-*` rule
(`AGENTS.md`); the run refuses to start when one of them is live already.

After a run, look at each image and update its alt text in the README and
`docs/mobile.md` from what it shows: the agents' answers differ every time.

## Releases

`.github/workflows/release.yml` builds on a bare version tag (e.g. `0.1.0`, no
`v` prefix — Obsidian's own contract, see `docs/agents/obsidian-plugin.md` and the official sample
plugin) matching `manifest.json`'s version, and ships exactly `main.js`,
`manifest.json` and `styles.css`. The build asserts the embedded, Brotli-compressed
WebAssembly is present and that no stray files are emitted.
