#!/usr/bin/env node
// Checks that a Codex binary's App Server still has everything Gjetr relies
// on (spec 0.12.0, §8.4): the methods, notifications, server requests,
// fields and enum values listed in src/codex/wireContract.ts.
//
//   npm run codex:schema-check -- --binary <path-to-codex> [--verbose]
//   npm run codex:schema-check -- --schema-dir <dir already generated> [--verbose]
//
// Runs `<binary> app-server generate-json-schema --experimental --out <tmp>`
// (which starts no server), checks the bundle, prints a diff-like report
// (`- ` for what is missing) and exits 1 if anything is missing.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createJiti } from 'jiti';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUNDLE = 'codex_app_server_protocol.schemas.json';

function usage(message) {
	if (message) console.error(message);
	console.error('usage: npm run codex:schema-check -- (--binary <codex> | --schema-dir <dir>) [--verbose]');
	process.exit(2);
}

const args = process.argv.slice(2);
let binary = null;
let schemaDir = null;
let verbose = false;
for (let at = 0; at < args.length; at++) {
	const arg = args[at];
	if (arg === '--binary') binary = args[++at] ?? usage('--binary needs a path');
	else if (arg === '--schema-dir') schemaDir = args[++at] ?? usage('--schema-dir needs a path');
	else if (arg === '--verbose') verbose = true;
	else usage(`unknown argument ${arg}`);
}
if (!binary === !schemaDir) usage('give one of --binary or --schema-dir');

const jiti = createJiti(import.meta.url);
const { WIRE_CONTRACT } = await jiti.import(path.join(ROOT, 'src/codex/wireContract.ts'));
const { checkContract, formatReport } = await jiti.import(path.join(ROOT, 'scripts/codex/schemaCheck.ts'));

let dir = schemaDir;
let scratch = null;
if (binary) {
	const version = execFileSync(binary, ['--version'], { encoding: 'utf8' }).trim();
	console.log(`${version} (${binary})`);
	scratch = mkdtempSync(path.join(tmpdir(), 'codex-schema-'));
	execFileSync(binary, ['app-server', 'generate-json-schema', '--experimental', '--out', scratch], {
		stdio: ['ignore', 'ignore', 'inherit'],
	});
	dir = scratch;
} else {
	console.log(`schema in ${dir}`);
}

let code = 0;
try {
	const root = JSON.parse(readFileSync(path.join(dir, BUNDLE), 'utf8'));
	const lines = checkContract(root, WIRE_CONTRACT);
	console.log(formatReport(lines, verbose));
	code = lines.some((line) => !line.ok) ? 1 : 0;
} finally {
	if (scratch) rmSync(scratch, { recursive: true, force: true });
}
process.exit(code);
