/**
 * Installs Obsidian's Node host for every test file, as `src/entry.ts` does
 * in the app before either half loads: the tests import modules directly,
 * past the entry.
 */
import '../../src/obsidianNode';
