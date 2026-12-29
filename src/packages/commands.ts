/**
 * Package entry: what a `/` in a prompt box may offer, per agent. No Obsidian,
 * no Node. See `./README.md` for what a package is here.
 *
 * Claude's list is read from the files of the machine it runs on, through hc
 * (`HcCommandCatalog`, `readRemoteCatalog`); Codex's is its App Server's
 * `skills/list` (`codexSkills` reads the answer, `codexCatalog` lists it), and
 * `codexSlash` says what a prompt that names one is sent as. `matchCommands`
 * ranks a list for what has been typed.
 */
export { CATALOG_TTL_MS, entryBadge, matchCommands, normalizeCommandUsage, withCommandUsed, type CatalogEntry, type CommandCatalogSource, type CommandScope, type CommandUsage } from '../native/commandCatalog';
export { HcCommandCatalog, readRemoteCatalog, type HcExecRequester } from '../hc/commandCatalog';
export { codexCatalog, codexSlash, type CodexSlash } from '../codex/slashCommands';
export { parseSkillsListResult as codexSkills, skillsListParams as codexSkillsParams, type WireSkill } from '../codex/wire';
