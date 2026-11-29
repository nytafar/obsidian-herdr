/**
 * Installs the plugin into a vault for development by symlinking ONLY the three
 * release artifacts.
 *
 * Do not symlink the repository root into `.obsidian/plugins/`. Obsidian
 * enumerates plugin folders at startup, and the repo carries `node_modules` and
 * `.git` — around 37,000 files — which stalls the vault on "Loading vault...".
 * Verified on 2026-09-06: the same vault opened normally once only the
 * artifacts were exposed.
 *
 * Usage: node scripts/install-dev.mjs <vault path>
 */
import { existsSync, lstatSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ARTIFACTS = ['main.js', 'manifest.json', 'styles.css'];
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const vault = process.argv[2];

if (!vault) {
	console.error('usage: node scripts/install-dev.mjs <vault path>');
	process.exit(1);
}
// The plugin id is `gjetr` (it was `herdr` through 0.5, a name taken in the
// community directory). The old folder is left alone: the plugin copies its
// settings from there on first load.
const target = join(resolve(vault), '.obsidian', 'plugins', 'gjetr');
const legacy = join(resolve(vault), '.obsidian', 'plugins', 'herdr');
// Only the three artifacts are replaced: the folder also holds the vault's
// settings (`data.json`), which a fresh folder would lose, and the plugin would
// then adopt the old `herdr` folder's settings in their place (it did, on the
// Mac, 2026-11-29). A folder that is itself a symlink, the old way of
// installing, is removed whole.
if (lstatSafe(target)?.isSymbolicLink()) rmSync(target, { force: true });
mkdirSync(target, { recursive: true });
for (const file of ARTIFACTS) {
	const link = join(target, file);
	if (existsSync(link) || lstatSafe(link)) rmSync(link, { force: true });
	symlinkSync(join(repo, file), link);
}
writeFileSync(join(target, '.hotreload'), '');
console.log(`linked ${ARTIFACTS.join(', ')} into ${target}`);
if (lstatSafe(join(legacy, 'manifest.json'))?.isSymbolicLink()) {
	// A dev install from before the rename links the same manifest, now id
	// `gjetr`, so Obsidian would see the plugin twice. Not removed here: its
	// data.json is what the first load under the new id copies.
	console.warn(
		`note: ${legacy} is an older dev install of this plugin. Load the plugin once so it copies the settings, then remove that folder.`,
	);
}

function lstatSafe(path) {
	try {
		return lstatSync(path);
	} catch {
		return null;
	}
}
