/**
 * Node's built-ins for `../nodeOnDemand.ts` where the code runs under plain
 * Node (a server), not in Obsidian. Loading this module installs the host;
 * `./transcripts-node.ts` imports it first, because `../timers.ts` asks for
 * `node:timers` when it loads.
 *
 * Never part of `main.js`: nothing the plugin's entry reaches imports this.
 * The modules come from `process.getBuiltinModule` (Node 22.3 and later), so
 * the same file loads as CommonJS, as an ES module and inside a bundle, where
 * there is no `require`.
 */
import { useNodeHost, type NodeHost } from '../nodeOnDemand';

type Builtin = (name: string) => unknown;

function builtin<T>(name: string): T {
	const get = typeof process === 'undefined' ? undefined : (process as { getBuiltinModule?: Builtin }).getBuiltinModule;
	const found = get?.(name);
	if (!found) throw new Error(`${name} is only available under Node`);
	return found as T;
}

export const NODE_HOST: NodeHost = {
	os: () => builtin('node:os'),
	path: () => builtin('node:path'),
	fs: () => builtin('node:fs'),
	fsPromises: () => builtin('node:fs/promises'),
	crypto: () => builtin('node:crypto'),
	childProcess: () => builtin('node:child_process'),
	net: () => builtin('node:net'),
	timers: () => builtin('node:timers'),
	microphoneAccess: () => null,
};

/** Makes plain Node the source of the built-ins. Loading this module already does. */
export function installNodeHost(): void {
	useNodeHost(NODE_HOST);
}

installNodeHost();
